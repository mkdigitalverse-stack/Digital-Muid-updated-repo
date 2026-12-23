import {
  verifyWebhookSignature,
  isWebhookConfigured,
  getRazorpayClient
} from "./razorpay.js";
import {
  getSupabaseServerClient,
  isValidUUID
} from "./supabaseServer.js";
import {
  fulfillCourseEnrollment,
  fulfillConsultationPayment,
  fulfillResourcePurchase,
  getAuthoritativeResourcePricing,
  calculateAuthoritativeCoursePrice,
  toPaiseStrict,
  parseGstRateStrict,
  syncConsultationDraftFulfilled,
  authorizePaidResourceTransaction
} from "./paymentFulfillment.js";
import {
  isResourceTokenSecretConfigured
} from "./resourceToken.js";
import {
  sendPaymentFailedEmail,
  hasAlreadySent
} from "./mailerService.js";

/**
 * Handles incoming Razorpay webhook notifications.
 *
 * Security & Verification Protocol (Phase 2K-E & V4.3 Webhook Recovery Hardening):
 * 1. Requires exact raw request body buffer.
 * 2. Validates X-Razorpay-Signature using HMAC SHA256 over raw request bytes.
 * 3. Uses crypto.timingSafeEqual to prevent timing attacks.
 * 4. Recognizes payment.captured, payment.failed, order.paid, and arbitrary valid events safely.
 * 5. Never trusts webhook notes alone as authoritative payment evidence; always resolves
 *    authoritative payment and order records directly from Razorpay API (including resolving
 *    paymentId via razorpay.orders.fetchPayments(orderId) when order.paid omits payload.payment.entity)
 *    and validates published catalog pricing, INR currency, and exact integer-paise amounts.
 * 6. Executes atomic, idempotent fulfillment for courses, resources (guest + authenticated),
 *    and consultations (using server-side consultation_order_drafts intake records).
 * 7. Transient failure safety: returns HTTP 503 (retryable: true) when Razorpay fetch fails,
 *    Supabase is unavailable, a consultation draft is not yet visible, or email delivery fails,
 *    ensuring valid captured payments are retried by Razorpay and never permanently lost.
 */
export async function handleRazorpayWebhook(req, res) {
  try {
    const signature = req.headers["x-razorpay-signature"];

    if (!signature) {
      console.warn("[Razorpay Webhook] Missing X-Razorpay-Signature header.");
      return res.status(400).json({
        success: false,
        error: "Missing webhook signature header."
      });
    }

    if (!isWebhookConfigured()) {
      console.warn("[Razorpay Webhook] RAZORPAY_WEBHOOK_SECRET is not configured on the server.");
      return res.status(503).json({
        success: false,
        error: "Webhook verification secret is not configured on server."
      });
    }

    // Extract unaltered raw body bytes (STRICT: require raw Buffer; zero JSON.stringify fallback)
    let rawBody;
    if (Buffer.isBuffer(req.body)) {
      rawBody = req.body;
    } else if (req.rawBody && Buffer.isBuffer(req.rawBody)) {
      rawBody = req.rawBody;
    } else if (typeof req.rawBody === "string") {
      rawBody = Buffer.from(req.rawBody, "utf8");
    } else if (typeof req.body === "string") {
      rawBody = Buffer.from(req.body, "utf8");
    } else {
      rawBody = Buffer.alloc(0);
    }

    if (rawBody.length === 0) {
      console.warn("[Razorpay Webhook] Rejected request: original raw body bytes are unavailable or empty.");
      return res.status(400).json({
        success: false,
        error: "Original raw request body bytes required for cryptographic signature verification."
      });
    }

    // Cryptographic signature verification with timing-safe comparison
    const isValid = verifyWebhookSignature(rawBody, signature);

    if (!isValid) {
      console.warn("[Razorpay Webhook] Invalid webhook signature rejected.");
      return res.status(400).json({
        success: false,
        error: "Invalid webhook signature."
      });
    }

    // Safely parse verified JSON body
    let payload;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch (parseErr) {
      console.warn("[Razorpay Webhook] Failed to parse verified JSON body:", parseErr?.message);
      return res.status(400).json({
        success: false,
        error: "Malformed JSON in signed webhook body."
      });
    }

    const event = payload?.event || "unknown";
    const paymentEntity = payload?.payload?.payment?.entity;
    const orderEntity = payload?.payload?.order?.entity;
    const orderId = paymentEntity?.order_id || orderEntity?.id || null;
    const paymentId = paymentEntity?.id || null;

    switch (event) {
      case "payment.captured":
      case "order.paid": {
        console.log(
          `[Razorpay Webhook] Cryptographically verified event: ${event} (orderId: ${orderId}, paymentId: ${paymentId})`
        );

        let fulfillmentOutcome = { fulfilled: false, already_fulfilled: false, emailDelivered: false };
        const cleanOrderId = String(orderId || "").trim();
        let cleanPaymentId = String(paymentId || "").trim();

        if (!cleanOrderId) {
          console.warn(
            `[Razorpay Webhook] Missing required orderId for ${event}.`
          );
          return res.status(200).json({
            status: "received",
            event,
            acknowledged: true,
            fulfilled: false,
            alreadyFulfilled: false,
            code: "MISSING_ORDER_ID"
          });
        }

        const razorpay = getRazorpayClient();
        const supabaseServer = getSupabaseServerClient();

        if (!razorpay || !supabaseServer) {
          console.warn(
            "[Razorpay Webhook] Razorpay client or Supabase service-role client unavailable for authoritative webhook verification."
          );
          return res.status(503).json({
            success: false,
            status: "retry_required",
            event,
            acknowledged: false,
            retryable: true,
            fulfilled: false,
            alreadyFulfilled: false,
            code: "DEPENDENCY_UNAVAILABLE",
            error: "Razorpay client or Supabase service-role client temporarily unavailable."
          });
        }

        try {
          // 0. If paymentId is not embedded in the event (e.g. realistic order.paid payload with only payload.order.entity),
          // resolve the authoritative captured payment ID from Razorpay Orders Payments API.
          if (!cleanPaymentId) {
            if (typeof razorpay.orders?.fetchPayments !== "function") {
              console.warn(
                `[Razorpay Webhook] Cannot resolve paymentId for ${event} (${cleanOrderId}): razorpay.orders.fetchPayments is unavailable.`
              );
              return res.status(503).json({
                success: false,
                status: "retry_required",
                event,
                acknowledged: false,
                retryable: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "GATEWAY_FETCH_PAYMENTS_UNAVAILABLE",
                error: "Gateway order payments lookup is temporarily unavailable."
              });
            }

            let orderPaymentsResp;
            try {
              orderPaymentsResp = await razorpay.orders.fetchPayments(cleanOrderId);
            } catch (fetchPayErr) {
              console.warn(
                `[Razorpay Webhook] Failed to fetch payments for order ${cleanOrderId}:`,
                fetchPayErr?.message || fetchPayErr
              );
              return res.status(503).json({
                success: false,
                status: "retry_required",
                event,
                acknowledged: false,
                retryable: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "GATEWAY_FETCH_FAILED",
                error: "Temporary failure fetching order payments from Razorpay."
              });
            }

            const paymentItems = Array.isArray(orderPaymentsResp?.items)
              ? orderPaymentsResp.items
              : Array.isArray(orderPaymentsResp)
              ? orderPaymentsResp
              : [];

            const capturedPayments = paymentItems.filter(
              (p) =>
                p &&
                typeof p.id === "string" &&
                p.id.trim() !== "" &&
                String(p.status || "").trim().toLowerCase() === "captured" &&
                (!p.order_id || String(p.order_id).trim() === cleanOrderId)
            );

            if (capturedPayments.length === 0) {
              console.warn(
                `[Razorpay Webhook] No captured payment found yet via fetchPayments for order ${cleanOrderId}; requesting webhook retry.`
              );
              return res.status(503).json({
                success: false,
                status: "retry_required",
                event,
                acknowledged: false,
                retryable: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "ORDER_PAYMENT_NOT_YET_VISIBLE",
                error: "Captured payment for order.paid is not yet visible on gateway."
              });
            }

            const targetOrderPaise = Number(orderEntity?.amount_paid || orderEntity?.amount || 0);
            const matchedPayment =
              (Number.isSafeInteger(targetOrderPaise) && targetOrderPaise > 0
                ? capturedPayments.find((p) => Number(p.amount) === targetOrderPaise)
                : null) || capturedPayments[0];

            cleanPaymentId = String(matchedPayment.id).trim();
          }

          // 1. Resolve authoritative Razorpay payment and order directly from gateway (never trust webhook payload notes alone)
          let gatewayPayment;
          let gatewayOrder;
          try {
            [gatewayPayment, gatewayOrder] = await Promise.all([
              razorpay.payments.fetch(cleanPaymentId),
              razorpay.orders.fetch(cleanOrderId)
            ]);
          } catch (gatewayFetchErr) {
            console.warn(
              "[Razorpay Webhook] Authoritative gateway payment/order fetch failed:",
              gatewayFetchErr?.message || gatewayFetchErr
            );
            return res.status(503).json({
              success: false,
              status: "retry_required",
              event,
              acknowledged: false,
              retryable: true,
              fulfilled: false,
              alreadyFulfilled: false,
              code: "GATEWAY_FETCH_FAILED",
              error: "Temporary failure fetching authoritative payment or order from Razorpay."
            });
          }

          if (!gatewayPayment || !gatewayOrder) {
            console.warn("[Razorpay Webhook] Authoritative payment or order was not returned by Razorpay.");
            return res.status(503).json({
              success: false,
              status: "retry_required",
              event,
              acknowledged: false,
              retryable: true,
              fulfilled: false,
              alreadyFulfilled: false,
              code: "GATEWAY_FETCH_FAILED",
              error: "Authoritative payment or order was empty from Razorpay."
            });
          }

          // 2. Verify captured status, order linkage, INR currency, and exact integer-paise consistency
          const paymentStatus = String(gatewayPayment.status || "").trim().toLowerCase();
          if (paymentStatus !== "captured") {
            console.warn(
              `[Razorpay Webhook] Rejected non-captured gateway payment status (${gatewayPayment.status}) for payment ${cleanPaymentId}.`
            );
            return res.status(200).json({
              status: "received",
              event,
              acknowledged: true,
              fulfilled: false,
              alreadyFulfilled: false,
              code: "PAYMENT_NOT_CAPTURED"
            });
          }

          if (
            String(gatewayPayment.id || "").trim() !== cleanPaymentId ||
            String(gatewayPayment.order_id || "").trim() !== cleanOrderId ||
            String(gatewayOrder.id || "").trim() !== cleanOrderId
          ) {
            console.warn(
              `[Razorpay Webhook] Order/payment binding mismatch: payment.order_id=${gatewayPayment.order_id}, order.id=${gatewayOrder.id}, expected=${cleanOrderId}`
            );
            return res.status(200).json({
              status: "received",
              event,
              acknowledged: true,
              fulfilled: false,
              alreadyFulfilled: false,
              code: "ORDER_PAYMENT_MISMATCH"
            });
          }

          const payCurrency = String(gatewayPayment.currency || "").trim().toUpperCase();
          const ordCurrency = String(gatewayOrder.currency || "").trim().toUpperCase();
          if (payCurrency !== "INR" || ordCurrency !== "INR") {
            console.warn(
              `[Razorpay Webhook] Rejected non-INR currency: payment=${payCurrency}, order=${ordCurrency}`
            );
            return res.status(200).json({
              status: "received",
              event,
              acknowledged: true,
              fulfilled: false,
              alreadyFulfilled: false,
              code: "INVALID_CURRENCY"
            });
          }

          const payAmountPaise = Number(gatewayPayment.amount);
          const ordAmountPaise = Number(gatewayOrder.amount);
          if (
            !Number.isSafeInteger(payAmountPaise) ||
            !Number.isSafeInteger(ordAmountPaise) ||
            payAmountPaise <= 0 ||
            payAmountPaise !== ordAmountPaise
          ) {
            console.warn(
              `[Razorpay Webhook] Gateway payment/order paise mismatch: paid=${payAmountPaise}, order=${ordAmountPaise}`
            );
            return res.status(200).json({
              status: "received",
              event,
              acknowledged: true,
              fulfilled: false,
              alreadyFulfilled: false,
              code: "GATEWAY_AMOUNT_MISMATCH"
            });
          }

          const orderNotes =
            gatewayOrder.notes && typeof gatewayOrder.notes === "object"
              ? gatewayOrder.notes
              : {};
          const itemType = String(orderNotes.itemType || "").trim().toLowerCase();

          // ============================================================================
          // PATH A: COURSE WEBHOOK HARDENING (Task 3)
          // ============================================================================
          if (itemType === "course") {
            const courseId = String(orderNotes.courseId || "").trim();
            const userId = String(orderNotes.userId || "").trim();

            if (!isValidUUID(courseId) || !isValidUUID(userId)) {
              console.warn(
                `[Razorpay Webhook] Course webhook missing valid UUIDs: courseId=${courseId}, userId=${userId}`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "INVALID_COURSE_OR_USER_ID"
              });
            }

            const { data: courseRecord, error: courseErr } = await supabaseServer
              .from("courses")
              .select("id, title, price, offer_price, offer_expires_at, currency, status")
              .eq("id", courseId)
              .maybeSingle();

            if (courseErr) {
              console.warn(
                `[Razorpay Webhook] Transient Supabase error querying course (${courseId}):`,
                courseErr.message || courseErr
              );
              return res.status(503).json({
                success: false,
                status: "retry_required",
                event,
                acknowledged: false,
                retryable: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "DATABASE_UNAVAILABLE",
                error: "Database temporarily unavailable while querying course catalog."
              });
            }

            if (
              !courseRecord ||
              String(courseRecord.status || "").trim().toLowerCase() !== "published"
            ) {
              console.warn(
                `[Razorpay Webhook] Rejected course webhook: course (${courseId}) not found or not published.`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "COURSE_UNAVAILABLE"
              });
            }

            const { effectivePrice, currency: courseCurrency, isOfferValid, pricingError } =
              calculateAuthoritativeCoursePrice(courseRecord);
            const expectedCurrency = String(courseCurrency || "INR").trim().toUpperCase();
            const expectedAmountInPaise = pricingError ? null : toPaiseStrict(effectivePrice);

            if (
              pricingError ||
              expectedCurrency !== "INR" ||
              !expectedAmountInPaise ||
              expectedAmountInPaise <= 0 ||
              payAmountPaise !== expectedAmountInPaise ||
              ordAmountPaise !== expectedAmountInPaise
            ) {
              console.warn(
                `[Razorpay Webhook] Course paise, currency, or pricing mismatch for ${courseId}: paid=${payAmountPaise}, order=${ordAmountPaise}, expected=${expectedAmountInPaise}, currency=${expectedCurrency}, isOfferValid=${isOfferValid}, pricingError=${pricingError || "none"}`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "AMOUNT_MISMATCH"
              });
            }

            fulfillmentOutcome = await fulfillCourseEnrollment({
              userId,
              courseId: courseRecord.id,
              amount: expectedAmountInPaise / 100,
              currency: expectedCurrency,
              orderId: cleanOrderId,
              paymentId: cleanPaymentId
            });
          }
          // ============================================================================
          // PATH B: GUEST & AUTHENTICATED RESOURCE WEBHOOK RECOVERY (Task 1 & Finding 1)
          // ============================================================================
          else if (itemType === "resource") {
            const noteResourceId = String(
              orderNotes.resourceId || orderNotes.resource_id || ""
            ).trim();

            if (!noteResourceId) {
              console.warn("[Razorpay Webhook] Resource webhook order notes missing resourceId.");
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "MISSING_RESOURCE_ID"
              });
            }

            let resourceRecord = null;
            if (isValidUUID(noteResourceId)) {
              const { data: byId, error: byIdErr } = await supabaseServer
                .from("resources")
                .select("*")
                .eq("id", noteResourceId)
                .maybeSingle();
              if (byIdErr) {
                console.warn(
                  `[Razorpay Webhook] Transient Supabase error querying resource by ID (${noteResourceId}):`,
                  byIdErr.message || byIdErr
                );
                return res.status(503).json({
                  success: false,
                  status: "retry_required",
                  event,
                  acknowledged: false,
                  retryable: true,
                  fulfilled: false,
                  alreadyFulfilled: false,
                  code: "DATABASE_UNAVAILABLE",
                  error: "Database temporarily unavailable while querying resource catalog."
                });
              }
              if (byId) resourceRecord = byId;
            }
            if (!resourceRecord) {
              const { data: bySlug, error: bySlugErr } = await supabaseServer
                .from("resources")
                .select("*")
                .eq("slug", noteResourceId)
                .maybeSingle();
              if (bySlugErr) {
                console.warn(
                  `[Razorpay Webhook] Transient Supabase error querying resource by slug (${noteResourceId}):`,
                  bySlugErr.message || bySlugErr
                );
                return res.status(503).json({
                  success: false,
                  status: "retry_required",
                  event,
                  acknowledged: false,
                  retryable: true,
                  fulfilled: false,
                  alreadyFulfilled: false,
                  code: "DATABASE_UNAVAILABLE",
                  error: "Database temporarily unavailable while querying resource catalog."
                });
              }
              if (bySlug) resourceRecord = bySlug;
            }

            if (
              !resourceRecord ||
              String(resourceRecord.status || "").trim().toLowerCase() !== "published"
            ) {
              console.warn(
                `[Razorpay Webhook] Rejected resource webhook: resource (${noteResourceId}) not found or not published.`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "RESOURCE_UNAVAILABLE"
              });
            }

            const canonicalResourceId = String(resourceRecord.id || "").trim();
            const canonicalResourceSlug = String(resourceRecord.slug || "").trim();
            if (
              !isValidUUID(canonicalResourceId) ||
              (noteResourceId !== canonicalResourceId &&
                (!canonicalResourceSlug || noteResourceId !== canonicalResourceSlug))
            ) {
              console.warn(
                `[Razorpay Webhook] Resource identity mismatch: note=${noteResourceId}, canonical=${canonicalResourceId}`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "RESOURCE_IDENTITY_MISMATCH"
              });
            }

            const rawNoteUserId = String(orderNotes.userId || "").trim();
            if (rawNoteUserId && !isValidUUID(rawNoteUserId)) {
              console.warn(
                `[Razorpay Webhook] Rejected resource webhook with invalid userId in order notes: ${rawNoteUserId}`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "INVALID_USER_ID"
              });
            }
            const attributedUserId = rawNoteUserId || null;

            const pricing = getAuthoritativeResourcePricing(canonicalResourceId, resourceRecord);
            const authDecision = authorizePaidResourceTransaction({
              resourceId: canonicalResourceId,
              resourceRecord,
              pricing,
              amountPaise: payAmountPaise,
              currency: gatewayPayment.currency || "INR",
              paymentId: cleanPaymentId,
              orderId: cleanOrderId,
              userId: attributedUserId,
              paymentStatus: "captured"
            });

            if (!authDecision.authorized) {
              console.warn(
                `[Razorpay Webhook] Resource authorization rejected for ${canonicalResourceId} (payment ${cleanPaymentId}, order ${cleanOrderId}): reason=${authDecision.reason}, paid=${payAmountPaise}`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: authDecision.reason || "AMOUNT_MISMATCH"
              });
            }

            const authoritativeAmount = authDecision.amountPaise / 100;

            const customerEmail = String(
              orderNotes.customerEmail || gatewayPayment.email || ""
            )
              .trim()
              .toLowerCase();
            const customerName =
              String(orderNotes.customerName || "Valued Customer").trim() || "Valued Customer";
            const customerPhone = String(
              orderNotes.customerPhone || gatewayPayment.contact || ""
            ).trim();

            if (!attributedUserId) {
              if (!isResourceTokenSecretConfigured()) {
                console.warn(
                  "[Razorpay Webhook] Cannot recover guest resource purchase: resource token secret is not configured."
                );
                return res.status(503).json({
                  success: false,
                  status: "retry_required",
                  event,
                  acknowledged: false,
                  retryable: true,
                  fulfilled: false,
                  alreadyFulfilled: false,
                  code: "RESOURCE_TOKEN_SECRET_MISSING",
                  error: "Guest resource token secret is not configured on the server."
                });
              }
              if (!customerEmail || !customerEmail.includes("@")) {
                console.warn(
                  "[Razorpay Webhook] Cannot recover guest resource purchase without valid buyer email."
                );
                return res.status(200).json({
                  status: "received",
                  event,
                  acknowledged: true,
                  fulfilled: false,
                  alreadyFulfilled: false,
                  code: "MISSING_CUSTOMER_EMAIL"
                });
              }
            }

            const resolvedResourceTitle =
              resourceRecord.title ||
              resourceRecord.name ||
              String(orderNotes.resourceTitle || "").trim() ||
              "Digital Resource";

            // fulfillResourcePurchase() executes in strict order:
            // 1. Authoritative catalog & paise validation
            // 2. Atomic fulfill_resource_purchase RPC
            // 3. tryGenerateGuestResourceToken() (if guest)
            // 4. sendResourceDeliveryEmail() with that exact signed resourceAccessToken
            fulfillmentOutcome = await fulfillResourcePurchase({
              userId: attributedUserId,
              resourceId: canonicalResourceId,
              amount: authoritativeAmount,
              currency: "INR",
              orderId: cleanOrderId,
              paymentId: cleanPaymentId,
              customerName,
              customerEmail: customerEmail || null,
              customerPhone: customerPhone || null,
              resourceTitle: resolvedResourceTitle
            });
          }
          // ============================================================================
          // PATH C: CONSULTATION WEBHOOK RECOVERY via server-side draft (Task 2 & Finding 2/3)
          // ============================================================================
          else if (itemType === "consultation") {
            const { data: draftRecord, error: draftErr } = await supabaseServer
              .from("consultation_order_drafts")
              .select("*")
              .eq("razorpay_order_id", cleanOrderId)
              .maybeSingle();

            if (draftErr) {
              console.warn(
                `[Razorpay Webhook] Transient Supabase error querying consultation_order_drafts for order ${cleanOrderId}:`,
                draftErr.message || draftErr
              );
              return res.status(503).json({
                success: false,
                status: "retry_required",
                event,
                acknowledged: false,
                retryable: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "DATABASE_UNAVAILABLE",
                error: "Database temporarily unavailable while querying consultation order draft."
              });
            }

            // Fail closed (0 RPC calls) AND return HTTP 503 retryable if the consultation draft is missing or not yet visible
            if (!draftRecord) {
              console.warn(
                `[Razorpay Webhook] Consultation webhook fail-closed (retryable): missing consultation_order_drafts record for order ${cleanOrderId}.`
              );
              return res.status(503).json({
                success: false,
                status: "retry_required",
                event,
                acknowledged: false,
                retryable: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "CONSULTATION_DRAFT_NOT_FOUND",
                error: "Consultation order draft not yet visible; failing closed and requesting webhook retry."
              });
            }

            const draftStatus = String(draftRecord.status || "").trim().toLowerCase();
            const draftPaymentId = draftRecord.razorpay_payment_id
              ? String(draftRecord.razorpay_payment_id).trim()
              : "";
            if (draftStatus === "fulfilled") {
              if (draftPaymentId && draftPaymentId !== cleanPaymentId) {
                console.warn(
                  `[Razorpay Webhook] Consultation draft payment conflict for order ${cleanOrderId}: draftPayment=${draftPaymentId}, incoming=${cleanPaymentId}`
                );
                return res.status(200).json({
                  status: "received",
                  event,
                  acknowledged: true,
                  fulfilled: false,
                  alreadyFulfilled: false,
                  code: "DRAFT_PAYMENT_CONFLICT"
                });
              }
            } else if (draftStatus !== "pending") {
              console.warn(
                `[Razorpay Webhook] Consultation draft for order ${cleanOrderId} has non-fulfillable status=${draftStatus || "missing"}.`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "INVALID_DRAFT_STATUS"
              });
            }

            const draftCurrency = String(draftRecord.currency || "").trim().toUpperCase();
            if (draftCurrency !== "INR") {
              console.warn(
                `[Razorpay Webhook] Consultation draft for order ${cleanOrderId} has non-INR currency=${draftCurrency || "missing"}.`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "INVALID_CURRENCY"
              });
            }

            const draftProductId = String(draftRecord.product_id || "").trim();
            const noteProductId = String(orderNotes.productId || "").trim();
            if (
              !isValidUUID(draftProductId) ||
              (noteProductId && noteProductId !== draftProductId)
            ) {
              console.warn(
                `[Razorpay Webhook] Consultation draft product mismatch: draft=${draftProductId}, note=${noteProductId}`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "PRODUCT_MISMATCH"
              });
            }

            const draftUserId = draftRecord.user_id
              ? String(draftRecord.user_id).trim()
              : "";
            const noteUserId = String(orderNotes.userId || "").trim();
            if (
              (draftUserId && !isValidUUID(draftUserId)) ||
              (noteUserId && !isValidUUID(noteUserId)) ||
              (draftUserId && noteUserId && draftUserId !== noteUserId)
            ) {
              console.warn(
                `[Razorpay Webhook] Consultation draft userId mismatch: draft=${draftUserId}, note=${noteUserId}`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "USER_ID_MISMATCH"
              });
            }

            const draftEmail = String(draftRecord.customer_email || "")
              .trim()
              .toLowerCase();
            const draftName = String(draftRecord.customer_name || "").trim();
            const draftDate = String(draftRecord.booking_date || "").trim();
            const draftTime = String(draftRecord.booking_time || "").trim();
            if (!draftEmail || !draftEmail.includes("@") || !draftName || !draftDate || !draftTime) {
              console.warn(
                `[Razorpay Webhook] Consultation draft for order ${cleanOrderId} is missing mandatory intake fields.`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "INVALID_DRAFT_INTAKE"
              });
            }

            const { data: productRecord, error: productErr } = await supabaseServer
              .from("consultation_products")
              .select("*")
              .eq("id", draftProductId)
              .eq("active", true)
              .maybeSingle();

            if (productErr) {
              console.warn(
                `[Razorpay Webhook] Transient Supabase error querying consultation_products (${draftProductId}):`,
                productErr.message || productErr
              );
              return res.status(503).json({
                success: false,
                status: "retry_required",
                event,
                acknowledged: false,
                retryable: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "DATABASE_UNAVAILABLE",
                error: "Database temporarily unavailable while querying consultation product."
              });
            }

            if (!productRecord) {
              console.warn(
                `[Razorpay Webhook] Consultation product (${draftProductId}) inactive or missing.`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "PRODUCT_UNAVAILABLE"
              });
            }

            const basePaise = toPaiseStrict(productRecord.base_price);
            const gstRate = parseGstRateStrict(productRecord.gst_rate, 0.18);
            const catalogCurrency = String(productRecord.currency || "INR")
              .trim()
              .toUpperCase();
            if (
              !basePaise ||
              gstRate === null ||
              catalogCurrency !== "INR"
            ) {
              console.warn(
                `[Razorpay Webhook] Invalid consultation product pricing configuration for ${draftProductId}.`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "INVALID_PRODUCT_PRICING"
              });
            }

            const gstPaise = Math.round(basePaise * gstRate);
            const expectedAmountInPaise = basePaise + gstPaise;
            const draftAmountPaise = Number(draftRecord.amount_paise);

            if (
              !Number.isSafeInteger(expectedAmountInPaise) ||
              expectedAmountInPaise <= 0 ||
              !Number.isSafeInteger(draftAmountPaise) ||
              draftAmountPaise <= 0 ||
              payAmountPaise !== expectedAmountInPaise ||
              ordAmountPaise !== expectedAmountInPaise ||
              draftAmountPaise !== expectedAmountInPaise ||
              payAmountPaise !== draftAmountPaise
            ) {
              console.warn(
                `[Razorpay Webhook] Consultation paise mismatch: paid=${payAmountPaise}, order=${ordAmountPaise}, draft=${draftAmountPaise}, expected=${expectedAmountInPaise}`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: "AMOUNT_MISMATCH"
              });
            }

            const bookingDetails = {
              customerName: draftName,
              customerEmail: draftEmail,
              customerPhone: draftRecord.customer_phone || "",
              businessName: draftRecord.business_name || "",
              website: draftRecord.website || "",
              linkedin: draftRecord.linkedin || "",
              primaryChallenge: draftRecord.primary_challenge || "",
              desiredOutcome: draftRecord.desired_outcome || "",
              date: draftDate,
              time: draftTime
            };

            fulfillmentOutcome = await fulfillConsultationPayment({
              userId: draftUserId || noteUserId || null,
              bookingDetails,
              orderId: cleanOrderId,
              paymentId: cleanPaymentId,
              amount: expectedAmountInPaise / 100,
              currency: "INR",
              productId: productRecord.id
            });

            if (fulfillmentOutcome.fulfilled) {
              const syncResult = await syncConsultationDraftFulfilled(supabaseServer, {
                orderId: cleanOrderId,
                paymentId: cleanPaymentId,
                existingFulfilledAt: draftRecord.fulfilled_at || null
              });
              fulfillmentOutcome.draftSynced = Boolean(syncResult.synced);
              if (!syncResult.synced) {
                console.warn(
                  `[Razorpay Webhook] Non-fatal notice synchronizing consultation_order_drafts status for order ${cleanOrderId} (code=${syncResult.code}):`,
                  syncResult.error || "draft row not updated"
                );
              }
            }
          } else {
            console.warn(
              `[Razorpay Webhook] Unrecognized or missing order itemType (${itemType || "empty"}) for order ${cleanOrderId}; skipping fulfillment.`
            );
            return res.status(200).json({
              status: "received",
              event,
              acknowledged: true,
              fulfilled: false,
              alreadyFulfilled: false,
              code: "UNRECOGNIZED_ITEM_TYPE"
            });
          }

          console.log(
            `[Razorpay Webhook] Fulfillment result for payment ${cleanPaymentId} (itemType=${itemType || "unknown"}): fulfilled=${fulfillmentOutcome.fulfilled}, already_fulfilled=${fulfillmentOutcome.already_fulfilled}, emailDelivered=${fulfillmentOutcome.emailDelivered}`
          );

          // 3. Evaluate transient fulfillment or email delivery failures -> return HTTP 503 for safe gateway retry
          if (!fulfillmentOutcome.fulfilled) {
            const isRetryableFulfillment = Boolean(
              fulfillmentOutcome.retryable ||
              [
                "DATABASE_ERROR",
                "RPC_EXECUTION_FAILED",
                "RPC_UNAVAILABLE",
                "MIGRATION_PENDING",
                "SERVICE_KEY_MISSING",
                "UNEXPECTED_ERROR"
              ].includes(String(fulfillmentOutcome.code || ""))
            );

            if (isRetryableFulfillment) {
              return res.status(503).json({
                success: false,
                status: "retry_required",
                event,
                acknowledged: false,
                retryable: true,
                fulfilled: false,
                alreadyFulfilled: false,
                code: fulfillmentOutcome.code || "FULFILLMENT_RETRY_REQUIRED",
                error: fulfillmentOutcome.error || "Temporary database or RPC failure during webhook fulfillment."
              });
            }

            return res.status(200).json({
              status: "received",
              event,
              acknowledged: true,
              fulfilled: false,
              alreadyFulfilled: false,
              code: fulfillmentOutcome.code || "FULFILLMENT_REJECTED"
            });
          }

          if (fulfillmentOutcome.emailDelivered === false) {
            if (fulfillmentOutcome.emailRetryable === false) {
              console.error(
                `[Razorpay Webhook] ALERT: Payment ${cleanPaymentId} fulfilled in DB, but transactional email encountered a PERMANENT failure (${fulfillmentOutcome.emailError || "unknown"}). Durable recovery record saved in email_logs; acknowledging webhook (HTTP 200) to prevent endless retries.`
              );
              return res.status(200).json({
                status: "received",
                event,
                acknowledged: true,
                fulfilled: true,
                alreadyFulfilled: Boolean(fulfillmentOutcome.already_fulfilled),
                emailDelivered: false,
                emailRetryable: false,
                emailPermanentFailure: true,
                emailRecoveryRecorded: Boolean(fulfillmentOutcome.emailRecoveryRecorded ?? true),
                code: "EMAIL_PERMANENT_FAILURE_LOGGED",
                error: fulfillmentOutcome.emailError || "Permanent email failure recorded in email_logs for manual/out-of-band recovery."
              });
            }

            console.warn(
              `[Razorpay Webhook] Payment ${cleanPaymentId} fulfilled in DB, but transactional email failed transiently (${fulfillmentOutcome.emailError || "unknown"}); returning 503 for idempotent email retry.`
            );
            return res.status(503).json({
              success: false,
              status: "retry_required",
              event,
              acknowledged: false,
              retryable: true,
              fulfilled: true,
              alreadyFulfilled: Boolean(fulfillmentOutcome.already_fulfilled),
              emailDelivered: false,
              code: "EMAIL_DELIVERY_FAILED",
              error: fulfillmentOutcome.emailError || "Transactional email delivery failed; webhook retry required."
            });
          }
        } catch (fErr) {
          console.error("[Razorpay Webhook] Error executing webhook fulfillment:", fErr?.message || fErr);
          const alreadyFulfilledAfterError = Boolean(fulfillmentOutcome?.fulfilled);
          return res.status(alreadyFulfilledAfterError ? 200 : 503).json({
            success: alreadyFulfilledAfterError,
            status: alreadyFulfilledAfterError ? "received" : "retry_required",
            event,
            acknowledged: alreadyFulfilledAfterError,
            retryable: !alreadyFulfilledAfterError,
            fulfilled: alreadyFulfilledAfterError,
            alreadyFulfilled: Boolean(fulfillmentOutcome?.already_fulfilled),
            code: alreadyFulfilledAfterError ? "POST_FULFILLMENT_NONFATAL_ERROR" : "WEBHOOK_EXECUTION_ERROR",
            error: alreadyFulfilledAfterError
              ? "Payment fulfilled; a non-fatal post-fulfillment step encountered an error."
              : "Unexpected transient error executing webhook fulfillment."
          });
        }

        return res.status(200).json({
          status: "received",
          event,
          acknowledged: true,
          fulfilled: Boolean(fulfillmentOutcome.fulfilled),
          alreadyFulfilled: Boolean(fulfillmentOutcome.already_fulfilled),
          emailDelivered: Boolean(fulfillmentOutcome.emailDelivered),
          ...(typeof fulfillmentOutcome.draftSynced === "boolean"
            ? { draftSynced: fulfillmentOutcome.draftSynced }
            : {})
        });
      }

      case "refund.processed": {
        const refundEntity = payload?.payload?.refund?.entity;
        const refPaymentId = refundEntity?.payment_id || paymentId;
        const refId = refundEntity?.id || null;
        const refAmountPaise = Number(refundEntity?.amount || 0);
        const refCurrency = String(refundEntity?.currency || "INR").trim().toUpperCase();

        console.log(
          `[Razorpay Webhook] Cryptographically verified event: refund.processed (paymentId: ${refPaymentId}, refundId: ${refId}, amount: ${refAmountPaise})`
        );

        if (!refPaymentId || !refId || !Number.isSafeInteger(refAmountPaise) || refAmountPaise <= 0) {
          console.warn("[Razorpay Webhook] refund.processed missing mandatory paymentId, refundId, or positive amount.");
          return res.status(200).json({
            status: "received",
            event,
            acknowledged: true,
            processed: false,
            code: "INVALID_REFUND_PAYLOAD"
          });
        }

        const supabaseServer = getSupabaseServerClient();
        if (!supabaseServer) {
          return res.status(503).json({
            success: false,
            status: "retry_required",
            event,
            acknowledged: false,
            retryable: true,
            code: "DEPENDENCY_UNAVAILABLE",
            error: "Supabase service-role client unavailable for refund webhook processing."
          });
        }

        try {
          const { data: existingCn, error: cnErr } = await supabaseServer
            .from("credit_notes")
            .select("id, credit_note_number")
            .eq("refund_id", refId)
            .maybeSingle();

          if (cnErr) {
            console.warn("[Razorpay Webhook] Transient error checking existing credit note for refund:", cnErr.message);
            return res.status(503).json({
              success: false,
              status: "retry_required",
              event,
              acknowledged: false,
              retryable: true,
              code: "DATABASE_UNAVAILABLE",
              error: "Transient database error verifying refund idempotency."
            });
          }

          if (existingCn) {
            console.log(`[Razorpay Webhook] Refund ${refId} already processed (credit note ${existingCn.credit_note_number}). Idempotent acknowledgment.`);
            return res.status(200).json({
              status: "received",
              event,
              acknowledged: true,
              processed: true,
              alreadyProcessed: true,
              creditNoteNumber: existingCn.credit_note_number
            });
          }

          const { data: rpcRows, error: rpcErr } = await supabaseServer.rpc("record_credit_note_with_limit", {
            p_payment_id: refPaymentId,
            p_refund_id: refId,
            p_refund_amount: refAmountPaise / 100,
            p_reason: "Gateway refund.processed webhook event",
            p_currency: refCurrency
          });

          if (rpcErr) {
            console.error("[Razorpay Webhook] record_credit_note_with_limit RPC error on refund.processed:", rpcErr.message);
            const isRetryable = /transient|timeout|connection|lock/i.test(rpcErr.message);
            return res.status(isRetryable ? 503 : 200).json({
              success: !isRetryable,
              status: isRetryable ? "retry_required" : "received",
              event,
              acknowledged: true,
              retryable: isRetryable,
              processed: false,
              code: "CREDIT_NOTE_RPC_FAILED",
              error: rpcErr.message
            });
          }

          const cnRow = Array.isArray(rpcRows) && rpcRows.length > 0 ? rpcRows[0] : null;
          console.log(`[Razorpay Webhook] Successfully recorded credit note for refund ${refId}:`, cnRow?.credit_note_number);

          return res.status(200).json({
            status: "received",
            event,
            acknowledged: true,
            processed: true,
            creditNoteNumber: cnRow?.credit_note_number || null
          });
        } catch (refErr) {
          console.error("[Razorpay Webhook] Unexpected error processing refund.processed:", refErr?.message || refErr);
          return res.status(503).json({
            success: false,
            status: "retry_required",
            event,
            acknowledged: false,
            retryable: true,
            code: "REFUND_PROCESSING_ERROR",
            error: refErr?.message || "Unexpected error processing refund webhook."
          });
        }
      }

      case "refund.failed": {
        const refundEntity = payload?.payload?.refund?.entity;
        console.log(
          `[Razorpay Webhook] Cryptographically verified event: refund.failed (paymentId: ${refundEntity?.payment_id || paymentId}, refundId: ${refundEntity?.id || "unknown"})`
        );
        return res.status(200).json({
          status: "received",
          event: "refund.failed",
          acknowledged: true,
          processed: false
        });
      }

      case "payment.failed": {
        const cleanOrderId = String(orderId || "").trim();
        const cleanPaymentId = String(paymentId || "").trim();
        console.log(
          `[Razorpay Webhook] Cryptographically verified event: payment.failed (orderId: ${cleanOrderId || "none"}, paymentId: ${cleanPaymentId || "none"})`
        );

        const rawPaymentStatus = String(paymentEntity?.status || "").trim().toLowerCase();
        if (rawPaymentStatus === "captured") {
          return res.status(200).json({
            status: "received",
            event: "payment.failed",
            acknowledged: true,
            fulfilled: false,
            emailDelivered: false,
            emailSkipped: true,
            code: "IGNORED_CAPTURED_STATUS"
          });
        }

        if (!cleanPaymentId && !cleanOrderId) {
          return res.status(200).json({
            status: "received",
            event: "payment.failed",
            acknowledged: true,
            fulfilled: false,
            emailDelivered: false,
            emailSkipped: true,
            code: "MISSING_PAYMENT_REFERENCE"
          });
        }

        const dedupPaymentKey = cleanPaymentId || `failed_${cleanOrderId}`;
        if (await hasAlreadySent(dedupPaymentKey, "payment_failed")) {
          return res.status(200).json({
            status: "received",
            event: "payment.failed",
            acknowledged: true,
            fulfilled: false,
            emailDelivered: true,
            duplicatePrevented: true
          });
        }

        const supabaseServer = getSupabaseServerClient();
        const razorpay = getRazorpayClient();

        // Check if this order was already fulfilled/captured (out-of-order or earlier retry succeeded)
        if (supabaseServer && cleanOrderId) {
          try {
            const { data: existingPaid, error: orderCheckErr } = await supabaseServer
              .from("payments")
              .select("id, status")
              .eq("razorpay_order_id", cleanOrderId)
              .maybeSingle();
            if (orderCheckErr && orderCheckErr.code !== "PGRST205") {
              console.warn(
                "[Razorpay Webhook] Database unavailable checking order status on payment.failed:",
                orderCheckErr?.message || orderCheckErr
              );
              return res.status(503).json({
                success: false,
                status: "retry_required",
                event: "payment.failed",
                acknowledged: false,
                retryable: true,
                fulfilled: false,
                emailDelivered: false,
                code: "DATABASE_UNAVAILABLE",
                error: "Temporary database error while checking order payment status."
              });
            }
            const paidStatus = String(existingPaid?.status || "").trim().toLowerCase();
            if (["captured", "paid", "fulfilled", "completed"].includes(paidStatus)) {
              return res.status(200).json({
                status: "received",
                event: "payment.failed",
                acknowledged: true,
                fulfilled: false,
                alreadyFulfilled: true,
                emailDelivered: false,
                emailSkipped: true,
                code: "ORDER_ALREADY_FULFILLED"
              });
            }
          } catch (orderCheckErr) {
            if (orderCheckErr?.code !== "PGRST205") {
              console.warn(
                "[Razorpay Webhook] Database exception checking order status on payment.failed:",
                orderCheckErr?.message || orderCheckErr
              );
              return res.status(503).json({
                success: false,
                status: "retry_required",
                event: "payment.failed",
                acknowledged: false,
                retryable: true,
                fulfilled: false,
                emailDelivered: false,
                code: "DATABASE_UNAVAILABLE",
                error: "Temporary database exception while checking order payment status."
              });
            }
          }
        }

        // Gather metadata from signed webhook payload, optionally enriched by gateway order & Supabase
        let mergedNotes = {
          ...(orderEntity?.notes && typeof orderEntity.notes === "object" ? orderEntity.notes : {}),
          ...(paymentEntity?.notes && typeof paymentEntity.notes === "object" ? paymentEntity.notes : {})
        };
        let gatewayOrder = orderEntity || null;

        if (razorpay && cleanOrderId && (!mergedNotes.itemType || !mergedNotes.customerEmail)) {
          try {
            const fetchedOrder = await razorpay.orders.fetch(cleanOrderId);
            if (fetchedOrder && typeof fetchedOrder === "object") {
              gatewayOrder = fetchedOrder;
              if (fetchedOrder.notes && typeof fetchedOrder.notes === "object") {
                mergedNotes = { ...fetchedOrder.notes, ...mergedNotes };
              }
            }
          } catch (fetchErr) {
            console.warn("[Razorpay Webhook] Non-fatal gateway order fetch error on payment.failed:", fetchErr?.message || fetchErr);
          }
        }

        const itemTypeRaw = String(mergedNotes.itemType || "").trim().toLowerCase();
        let itemType = itemTypeRaw || (mergedNotes.courseId ? "course" : mergedNotes.resourceId ? "resource" : "course");
        let itemTitle = String(
          mergedNotes.courseTitle ||
          mergedNotes.resourceTitle ||
          mergedNotes.serviceName ||
          (itemType === "consultation" ? "1-on-1 Growth Consultation" : "DigitalMuid Program")
        ).trim();
        let itemSlug = String(mergedNotes.courseSlug || mergedNotes.resourceSlug || "").trim();
        let itemId = String(mergedNotes.courseId || mergedNotes.resourceId || mergedNotes.productId || "").trim();

        let recipientEmail = String(paymentEntity?.email || mergedNotes.customerEmail || "").trim().toLowerCase();
        let customerName = String(mergedNotes.customerName || "").trim() || "Valued Customer";

        if (supabaseServer) {
          // Resolve authoritative course/resource metadata & missing customer email safely
          if (itemType === "course" && mergedNotes.courseId) {
            try {
              const rawCid = String(mergedNotes.courseId).trim();
              const courseQuery = isValidUUID(rawCid)
                ? supabaseServer.from("courses").select("id, slug, title").eq("id", rawCid).maybeSingle()
                : supabaseServer.from("courses").select("id, slug, title").eq("slug", rawCid).maybeSingle();
              const { data: courseRec } = await courseQuery;
              if (courseRec) {
                itemId = courseRec.id || itemId;
                itemSlug = courseRec.slug || itemSlug;
                itemTitle = courseRec.title || itemTitle;
              }
            } catch {
              // Non-fatal fallback to note title
            }
          } else if (itemType === "resource" && mergedNotes.resourceId) {
            try {
              const rawRid = String(mergedNotes.resourceId).trim();
              const resQuery = isValidUUID(rawRid)
                ? supabaseServer.from("resources").select("id, slug, title, name").eq("id", rawRid).maybeSingle()
                : supabaseServer.from("resources").select("id, slug, title, name").eq("slug", rawRid).maybeSingle();
              const { data: resRec } = await resQuery;
              if (resRec) {
                itemId = resRec.id || itemId;
                itemSlug = resRec.slug || itemSlug;
                itemTitle = resRec.title || resRec.name || itemTitle;
              }
            } catch {
              // Non-fatal fallback to note title
            }
          } else if (itemType === "consultation" && cleanOrderId) {
            try {
              const { data: draftRec } = await supabaseServer
                .from("consultation_order_drafts")
                .select("customer_email, customer_name, service_name")
                .eq("razorpay_order_id", cleanOrderId)
                .maybeSingle();
              if (draftRec) {
                if (!recipientEmail && draftRec.customer_email) {
                  recipientEmail = String(draftRec.customer_email).trim().toLowerCase();
                }
                if (customerName === "Valued Customer" && draftRec.customer_name) {
                  customerName = String(draftRec.customer_name).trim();
                }
                if (draftRec.service_name) {
                  itemTitle = draftRec.service_name;
                }
              }
            } catch {
              // Non-fatal fallback
            }
          }

          const noteUserId = String(mergedNotes.userId || "").trim();
          if (noteUserId && isValidUUID(noteUserId) && (!recipientEmail || customerName === "Valued Customer")) {
            try {
              const [authRes, profRes] = await Promise.allSettled([
                supabaseServer.auth?.admin?.getUserById ? supabaseServer.auth.admin.getUserById(noteUserId) : Promise.resolve(null),
                supabaseServer.from("profiles").select("full_name").eq("id", noteUserId).maybeSingle()
              ]);
              if (!recipientEmail && authRes.status === "fulfilled" && authRes.value?.data?.user?.email) {
                recipientEmail = String(authRes.value.data.user.email).trim().toLowerCase();
              }
              if (customerName === "Valued Customer") {
                if (profRes.status === "fulfilled" && profRes.value?.data?.full_name) {
                  customerName = String(profRes.value.data.full_name).trim();
                } else if (authRes.status === "fulfilled" && authRes.value?.data?.user?.user_metadata?.full_name) {
                  customerName = String(authRes.value.data.user.user_metadata.full_name).trim();
                }
              }
            } catch {
              // Non-fatal fallback
            }
          }
        }

        if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
          console.warn(
            `[Razorpay Webhook] Skipped failed-payment email for payment ${dedupPaymentKey}: verified recipient email unavailable.`
          );
          return res.status(200).json({
            status: "received",
            event: "payment.failed",
            acknowledged: true,
            fulfilled: false,
            emailDelivered: false,
            emailSkipped: true,
            code: "MISSING_CUSTOMER_EMAIL"
          });
        }

        const rawAmountPaise = Number(paymentEntity?.amount ?? gatewayOrder?.amount ?? 0);
        const amountRupees =
          Number.isSafeInteger(rawAmountPaise) && rawAmountPaise > 0
            ? rawAmountPaise / 100
            : null;
        const failureCurrency =
          String(paymentEntity?.currency || gatewayOrder?.currency || "INR").trim().toUpperCase() || "INR";
        const failureReason = String(
          paymentEntity?.error_description ||
          paymentEntity?.error_reason ||
          ""
        ).trim();

        const mailRes = await sendPaymentFailedEmail({
          to: recipientEmail,
          customerName,
          itemTitle,
          itemType,
          itemSlug,
          itemId,
          amount: amountRupees,
          currency: failureCurrency,
          orderId: cleanOrderId,
          paymentId: cleanPaymentId,
          failureReason
        });

        if (!mailRes?.success && mailRes?.retryable !== false) {
          return res.status(503).json({
            success: false,
            status: "retry_required",
            event: "payment.failed",
            acknowledged: false,
            retryable: true,
            fulfilled: false,
            emailDelivered: false,
            code: mailRes?.code || "EMAIL_DISPATCH_FAILED",
            error: mailRes?.error || "Transient error dispatching failed-payment notification."
          });
        }

        return res.status(200).json({
          status: "received",
          event: "payment.failed",
          acknowledged: true,
          fulfilled: false,
          emailDelivered: Boolean(mailRes?.success && !mailRes?.skipped),
          ...(mailRes?.skipped ? { emailSkipped: true, reason: mailRes.reason } : {}),
          ...(mailRes?.duplicatePrevented ? { duplicatePrevented: true } : {}),
          ...(!mailRes?.success && mailRes?.code ? { code: mailRes.code } : {})
        });
      }

      default:
        console.log(
          `[Razorpay Webhook] Cryptographically verified unhandled event: ${event} (acknowledged safely)`
        );
        return res.status(200).json({
          status: "received",
          event: event,
          acknowledged: true
        });
    }
  } catch (err) {
    console.error("[Razorpay Webhook] Unexpected internal error handling webhook:", err?.message || err);
    return res.status(500).json({
      success: false,
      error: "Internal error processing webhook."
    });
  }
}
