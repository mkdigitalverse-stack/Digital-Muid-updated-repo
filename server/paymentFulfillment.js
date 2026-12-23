import { getSupabaseServerClient, isValidUUID } from "./supabaseServer.js";
import {
  sendCourseAccessEmail,
  sendConsultationConfirmationEmail,
  sendResourceDeliveryEmail,
  hasAlreadySent,
  classifyEmailDeliveryFailure,
  recordEmailFailureRecoveryAlert
} from "./mailerService.js";
import { assertSideEffectAllowed } from "./developmentSafetyGate.js";
import {
  tryGenerateGuestResourceToken
} from "./resourceToken.js";
import { getRazorpayClient } from "./razorpay.js";

/**
 * Strictly converts a rupee amount into integer paise.
 * Rejects null/undefined/boolean/empty strings, non-finite values, zero/negative values,
 * sub-paise precision (> 2 decimal places), and unsafe integer overflow.
 *
 * @param {number|string|null|undefined} amount
 * @returns {number|null}
 */
export function toPaiseStrict(amount) {
  if (amount === null || amount === undefined || typeof amount === "boolean" || String(amount).trim() === "") {
    return null;
  }
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }
  const scaled = num * 100;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded) || rounded <= 0 || Math.abs(scaled - rounded) > 1e-6) {
    return null;
  }
  return rounded;
}

/**
 * Strictly parses and validates a GST rate as a finite number in [0, 1].
 * Rejects booleans, empty strings, NaN, Infinity, negative numbers, and values > 1.
 *
 * @param {number|string|null|undefined} rawRate
 * @param {number|null} [defaultRate=0.18]
 * @returns {number|null}
 */
export function parseGstRateStrict(rawRate, defaultRate = 0.18) {
  if (rawRate === null || rawRate === undefined) {
    return defaultRate;
  }
  if (typeof rawRate === "boolean") {
    return null;
  }
  if (typeof rawRate === "string" && rawRate.trim() === "") {
    return null;
  }
  const num = Number(rawRate);
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    return null;
  }
  return num;
}

/**
 * Conditionally and idempotently synchronizes a consultation_order_drafts row to 'fulfilled'.
 * Safe under concurrent browser-verification and webhook requests:
 * - Updates only rows currently in status='pending' and checks both error and affected rows.
 * - If 0 rows were affected, inspects the current row to confirm whether a concurrent request
 *   already synchronized it with the exact same payment ID.
 * - Never throws, so an already-fulfilled payment is never reported as failed.
 *
 * @param {any} supabaseClient
 * @param {{ orderId: string, paymentId: string, nowIso?: string, existingFulfilledAt?: string | null }} params
 */
export async function syncConsultationDraftFulfilled(
  supabaseClient,
  { orderId, paymentId, nowIso = new Date().toISOString(), existingFulfilledAt = null }
) {
  const cleanOrderId = String(orderId || "").trim();
  const cleanPaymentId = String(paymentId || "").trim();
  if (!supabaseClient || !cleanOrderId || !cleanPaymentId) {
    return {
      synced: false,
      affectedRows: 0,
      alreadySynced: false,
      error: "Missing client, orderId, or paymentId for consultation draft synchronization."
    };
  }

  try {
    const { data: updatedRows, error: updateErr } = await supabaseClient
      .from("consultation_order_drafts")
      .update({
        status: "fulfilled",
        razorpay_payment_id: cleanPaymentId,
        fulfilled_at: existingFulfilledAt || nowIso,
        updated_at: nowIso
      })
      .eq("razorpay_order_id", cleanOrderId)
      .eq("status", "pending")
      .select("razorpay_order_id, status, razorpay_payment_id, fulfilled_at");

    if (updateErr) {
      console.warn(
        `[Consultation Draft Sync] Error updating draft for order ${cleanOrderId}:`,
        updateErr.message || updateErr
      );
      return {
        synced: false,
        affectedRows: 0,
        alreadySynced: false,
        error: updateErr.message || String(updateErr)
      };
    }

    const affectedRows = Array.isArray(updatedRows)
      ? updatedRows.length
      : updatedRows
      ? 1
      : 0;

    if (affectedRows > 0) {
      return {
        synced: true,
        affectedRows,
        alreadySynced: false,
        status: "fulfilled"
      };
    }

    // 0 affected rows: inspect current row to distinguish concurrent idempotent sync vs real conflict/missing row
    const { data: currentDraft, error: lookupErr } = await supabaseClient
      .from("consultation_order_drafts")
      .select("razorpay_order_id, status, razorpay_payment_id, fulfilled_at")
      .eq("razorpay_order_id", cleanOrderId)
      .maybeSingle();

    if (lookupErr) {
      console.warn(
        `[Consultation Draft Sync] Read-back error after 0-row update for order ${cleanOrderId}:`,
        lookupErr.message || lookupErr
      );
      return {
        synced: false,
        affectedRows: 0,
        alreadySynced: false,
        error: lookupErr.message || String(lookupErr)
      };
    }

    if (!currentDraft) {
      console.warn(
        `[Consultation Draft Sync] 0 affected rows: draft missing for order ${cleanOrderId}.`
      );
      return {
        synced: false,
        affectedRows: 0,
        alreadySynced: false,
        notFound: true,
        error: "Consultation order draft not found during post-fulfillment synchronization."
      };
    }

    const currentStatus = String(currentDraft.status || "").trim().toLowerCase();
    const currentPaymentId = String(currentDraft.razorpay_payment_id || "").trim();

    if (currentStatus === "fulfilled" && currentPaymentId === cleanPaymentId) {
      return {
        synced: true,
        affectedRows: 0,
        alreadySynced: true,
        status: "fulfilled"
      };
    }

    console.warn(
      `[Consultation Draft Sync] Concurrent status/payment mismatch for order ${cleanOrderId}: status=${currentStatus}, paymentId=${currentPaymentId || "null"}, expected=${cleanPaymentId}`
    );
    return {
      synced: false,
      affectedRows: 0,
      alreadySynced: false,
      conflict: true,
      currentStatus,
      currentPaymentId: currentPaymentId || null,
      error: `Draft status (${currentStatus}) or payment (${currentPaymentId || "none"}) did not allow transition to fulfilled.`
    };
  } catch (err) {
    console.warn(
      `[Consultation Draft Sync] Exception synchronizing draft for order ${cleanOrderId}:`,
      err?.message || err
    );
    return {
      synced: false,
      affectedRows: 0,
      alreadySynced: false,
      error: err?.message || String(err)
    };
  }
}

/**
 * Strictly classifies PostgreSQL / PostgREST RPC failures without conflating
 * missing-function migrations with overload ambiguity, transient unavailability,
 * or constraint violations.
 */
export function classifyRpcExecutionFailure(err, expectedRpcName, migrationHint, wasThrown = false) {
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err?.error?.description || "").trim();
  const status = Number(err?.status || err?.statusCode || 0);

  if (msg.startsWith(`Unknown RPC: ${expectedRpcName}`)) {
    return {
      success: false,
      fulfilled: false,
      retryable: true,
      code: "MIGRATION_PENDING",
      error: `Fulfillment RPC '${expectedRpcName}' does not exist in database. Migration ${migrationHint} must be applied.`
    };
  }

  if (code === "42883") {
    return {
      success: false,
      fulfilled: false,
      retryable: true,
      code: "MIGRATION_PENDING",
      error: `Fulfillment RPC '${expectedRpcName}' is missing (SQLSTATE 42883). Migration ${migrationHint} must be applied.`
    };
  }

  if (code === "PGRST202") {
    if (/candidate|ambiguous|overload/i.test(msg)) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        code: "RPC_SCHEMA_ERROR",
        error: msg || `Ambiguous RPC overload schema error calling '${expectedRpcName}'.`
      };
    }
    return {
      success: false,
      fulfilled: false,
      retryable: true,
      code: "MIGRATION_PENDING",
      error: `Fulfillment RPC '${expectedRpcName}' is not present in schema cache (PGRST202). Migration ${migrationHint} must be applied.`
    };
  }

  const isTransientTransport =
    wasThrown ||
    status >= 500 ||
    /^(08|40001|40P01|53|57014|57P01|57P02|57P03|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)/i.test(code) ||
    /fetch failed|network|timeout|timed out|econnrefused|econnreset|etimedout|socket hang up|service unavailable|bad gateway|gateway timeout|remaining connection slots|too many connections|connection failure/i.test(msg);

  if (isTransientTransport) {
    return {
      success: false,
      fulfilled: false,
      retryable: true,
      code: "RPC_UNAVAILABLE",
      error: msg || `Transient database/network unavailability calling '${expectedRpcName}'.`
    };
  }

  return {
    success: false,
    fulfilled: false,
    retryable: false,
    code: code || "RPC_ERROR",
    error: msg || `Database RPC execution failed for '${expectedRpcName}'.`
  };
}

// ==============================================================================
// AUTHORITATIVE PAID RESOURCES CATALOG & PRICING
// Guarantees authoritative fail-closed pricing even if DB schema cache lacks columns
// ==============================================================================
export const BUNDLE_RESOURCE_UUID = "2d50e5e3-711d-4461-a70d-0ed54dd29f17";
export const BUNDLE_RESOURCE_SLUG = "meta-ads-campaign-planner-bundle";

/**
 * Explicit server-side compatibility allowlist for already-recorded historical ₹1
 * promotional purchases of the Meta Ads Campaign Planner Bundle.
 *
 * Authorization requires an exact match of:
 * - paymentId
 * - orderId (configured inline or via the entry's orderIdEnv env var; fails closed if unset)
 * - canonical bundle resourceId
 * - owner userId
 * - currency ("INR")
 * - amountPaise (100)
 * - captured payment / active purchase status and unrefunded state
 *
 * New or unrelated ₹1 transactions are strictly rejected.
 */
export const AUTHORIZED_HISTORICAL_BUNDLE_PROMO_PAYMENTS = Object.freeze({
  pay_TvIaF7lBajQqS2: Object.freeze({
    paymentId: "pay_TvIaF7lBajQqS2",
    orderId: "order_TvIa7bFk8diZtk",
    orderIdEnv: "HISTORICAL_BUNDLE_ORDER_ID_PAY_TVIAF7LBAJQQS2",
    resourceId: BUNDLE_RESOURCE_UUID,
    amountPaise: 100,
    currency: "INR",
    userId: "eb31b478-7f46-42b9-a6b7-861bb974cf04"
  }),
  pay_TtGrshgFXL5We7: Object.freeze({
    paymentId: "pay_TtGrshgFXL5We7",
    orderId: "order_TtGrWbg8gyMdFv",
    orderIdEnv: "HISTORICAL_BUNDLE_ORDER_ID_PAY_TTGRSHGFXL5WE7",
    resourceId: BUNDLE_RESOURCE_UUID,
    amountPaise: 100,
    currency: "INR",
    userId: "c7dc1a9c-3ce5-4aca-96c0-a3641b85de16"
  })
});

function resolveHistoricalPromoOrderId(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (typeof entry.orderId === "string" && entry.orderId.trim()) {
    return entry.orderId.trim();
  }
  if (typeof entry.orderIdEnv === "string" && entry.orderIdEnv.trim()) {
    const fromEnv = process.env[entry.orderIdEnv.trim()];
    if (typeof fromEnv === "string" && fromEnv.trim()) {
      return fromEnv.trim();
    }
  }
  return "";
}

export function isBundleResourceIdentifier(idOrSlug, resourceRecord = null) {
  const clean = String(idOrSlug || "").trim();
  return (
    clean === BUNDLE_RESOURCE_UUID ||
    clean === BUNDLE_RESOURCE_SLUG ||
    resourceRecord?.id === BUNDLE_RESOURCE_UUID ||
    resourceRecord?.slug === BUNDLE_RESOURCE_SLUG
  );
}

export function isAuthorizedHistoricalBundlePromoPayment({
  resourceId,
  resourceRecord = null,
  paymentId = null,
  orderId = null,
  userId = null,
  currency = null,
  amountPaise = 100,
  paymentStatus = undefined,
  purchaseStatus = undefined,
  isRefunded = false,
  historicalAllowlist = AUTHORIZED_HISTORICAL_BUNDLE_PROMO_PAYMENTS
} = {}) {
  if (isRefunded === true) {
    return false;
  }

  if (!isBundleResourceIdentifier(resourceId, resourceRecord)) {
    return false;
  }

  const cleanResourceId = String(resourceId || "").trim();
  if (cleanResourceId && cleanResourceId !== BUNDLE_RESOURCE_UUID && cleanResourceId !== BUNDLE_RESOURCE_SLUG) {
    return false;
  }

  const cleanCurrency = String(currency || "").trim().toUpperCase();
  if (cleanCurrency !== "INR") {
    return false;
  }

  const cleanPaymentId = String(paymentId || "").trim();
  if (!cleanPaymentId || !historicalAllowlist || typeof historicalAllowlist !== "object") {
    return false;
  }

  const entry = Object.prototype.hasOwnProperty.call(historicalAllowlist, cleanPaymentId)
    ? historicalAllowlist[cleanPaymentId]
    : null;
  if (
    !entry ||
    entry.resourceId !== BUNDLE_RESOURCE_UUID ||
    entry.amountPaise !== 100 ||
    String(entry.currency || "INR").trim().toUpperCase() !== "INR"
  ) {
    return false;
  }

  const parsedAmountPaise = Number(amountPaise);
  if (!Number.isSafeInteger(parsedAmountPaise) || parsedAmountPaise !== entry.amountPaise) {
    return false;
  }

  // Exact Razorpay order ID binding — fail closed when unconfigured, missing, or mismatched.
  const expectedOrderId = resolveHistoricalPromoOrderId(entry);
  const cleanOrderId = String(orderId || "").trim();
  if (!expectedOrderId || !cleanOrderId || cleanOrderId !== expectedOrderId) {
    return false;
  }

  const cleanUserId = String(userId || "").trim();
  if (!entry.userId || !cleanUserId || cleanUserId !== entry.userId) {
    return false;
  }

  const hasPaymentStatus = paymentStatus !== undefined && paymentStatus !== null;
  const hasPurchaseStatus = purchaseStatus !== undefined && purchaseStatus !== null;
  if (!hasPaymentStatus && !hasPurchaseStatus) {
    return false;
  }
  if (hasPaymentStatus && String(paymentStatus).trim().toLowerCase() !== "captured") {
    return false;
  }
  if (hasPurchaseStatus && String(purchaseStatus).trim().toLowerCase() !== "active") {
    return false;
  }

  return true;
}

export function getAllowedResourcePaise(
  pricing,
  idOrSlug,
  resourceRecord = null,
  {
    paymentId = null,
    orderId = null,
    userId = null,
    currency = "INR",
    paymentStatus = undefined,
    purchaseStatus = undefined,
    isRefunded = false,
    historicalAllowlist = AUTHORIZED_HISTORICAL_BUNDLE_PROMO_PAYMENTS
  } = {}
) {
  const basePaise = toPaiseStrict(pricing?.price);
  if (
    !basePaise ||
    pricing?.accessType !== "paid" ||
    String(pricing?.currency || "").trim().toUpperCase() !== "INR"
  ) {
    return [];
  }

  const isBundle = isBundleResourceIdentifier(idOrSlug, resourceRecord);
  const isEligibleHistoricalPromo =
    isBundle &&
    isAuthorizedHistoricalBundlePromoPayment({
      resourceId: idOrSlug,
      resourceRecord,
      paymentId,
      orderId,
      userId,
      currency,
      amountPaise: 100,
      paymentStatus,
      purchaseStatus,
      isRefunded,
      historicalAllowlist
    });

  // Never permit unlimited future ₹1 bundle transactions even if DB price is still ₹1.
  if (isBundle && basePaise === 100 && !isEligibleHistoricalPromo) {
    return [29900];
  }

  const allowed = [basePaise];
  if (isEligibleHistoricalPromo && !allowed.includes(100)) {
    allowed.push(100);
  }
  return allowed;
}

/**
 * Single shared paid-resource authorization rule across all payment, recovery,
 * status, download, bundle-access, and fulfillment paths.
 *
 * - Rejects generic positive amounts (`amount > 0`).
 * - Requires exact current authoritative INR price (integer paise) for all non-allowlisted transactions.
 * - Allows ₹1 (100 paise) only for explicitly allowlisted historical bundle purchases matching
 *   exact paymentId, orderId, canonical bundle resourceId, userId, INR currency,
 *   captured/active status, and unrefunded state.
 */
export function authorizePaidResourceTransaction({
  resourceId,
  resourceRecord = null,
  pricing = null,
  expectedPaise = null,
  amountPaise = null,
  amount = null,
  currency = null,
  paymentId = null,
  orderId = null,
  userId = null,
  paymentStatus = undefined,
  purchaseStatus = undefined,
  orderAmountPaise = undefined,
  orderCurrency = undefined,
  isRefunded = false,
  historicalAllowlist = AUTHORIZED_HISTORICAL_BUNDLE_PROMO_PAYMENTS
} = {}) {
  if (isRefunded === true) {
    return { authorized: false, reason: "TRANSACTION_REVOKED", allowedPaise: [] };
  }

  const effectiveCurrency = String(currency ?? "").trim().toUpperCase();
  if (effectiveCurrency !== "INR") {
    return { authorized: false, reason: "INVALID_CURRENCY", allowedPaise: [] };
  }

  if (orderCurrency !== undefined && orderCurrency !== null) {
    if (String(orderCurrency).trim().toUpperCase() !== "INR") {
      return { authorized: false, reason: "ORDER_CURRENCY_MISMATCH", allowedPaise: [] };
    }
  }

  const effectivePricing =
    pricing ||
    (expectedPaise !== null && expectedPaise !== undefined && Number.isSafeInteger(Number(expectedPaise)) && Number(expectedPaise) > 0
      ? { accessType: "paid", price: Number(expectedPaise) / 100, currency: "INR" }
      : null);

  if (
    !effectivePricing ||
    effectivePricing.accessType !== "paid" ||
    String(effectivePricing.currency || "").trim().toUpperCase() !== "INR"
  ) {
    return { authorized: false, reason: "INVALID_RESOURCE_PRICING", allowedPaise: [] };
  }

  const hasPaymentStatus = paymentStatus !== undefined && paymentStatus !== null;
  const hasPurchaseStatus = purchaseStatus !== undefined && purchaseStatus !== null;
  if (!hasPaymentStatus && !hasPurchaseStatus) {
    return { authorized: false, reason: "MISSING_STATUS", allowedPaise: [] };
  }
  if (hasPaymentStatus && String(paymentStatus).trim().toLowerCase() !== "captured") {
    return { authorized: false, reason: "PAYMENT_NOT_CAPTURED", allowedPaise: [] };
  }
  if (hasPurchaseStatus && String(purchaseStatus).trim().toLowerCase() !== "active") {
    return { authorized: false, reason: "PURCHASE_NOT_ACTIVE", allowedPaise: [] };
  }

  const parsedAmountPaise =
    amountPaise !== null && amountPaise !== undefined
      ? Number(amountPaise)
      : toPaiseStrict(amount);

  if (!Number.isSafeInteger(parsedAmountPaise) || parsedAmountPaise <= 0) {
    return { authorized: false, reason: "INVALID_AMOUNT", allowedPaise: [] };
  }

  if (orderAmountPaise !== undefined && orderAmountPaise !== null) {
    const parsedOrderPaise = Number(orderAmountPaise);
    if (!Number.isSafeInteger(parsedOrderPaise) || parsedOrderPaise !== parsedAmountPaise) {
      return { authorized: false, reason: "ORDER_AMOUNT_MISMATCH", allowedPaise: [] };
    }
  }

  const basePaise =
    expectedPaise !== null && expectedPaise !== undefined
      ? Number(expectedPaise)
      : toPaiseStrict(effectivePricing.price);
  if (!Number.isSafeInteger(basePaise) || basePaise <= 0) {
    return { authorized: false, reason: "INVALID_RESOURCE_PRICING", allowedPaise: [] };
  }

  const isBundle = isBundleResourceIdentifier(resourceId, resourceRecord);
  const isHistoricalPromo =
    isBundle &&
    isAuthorizedHistoricalBundlePromoPayment({
      resourceId,
      resourceRecord,
      paymentId,
      orderId,
      userId,
      currency: effectiveCurrency,
      amountPaise: parsedAmountPaise,
      paymentStatus,
      purchaseStatus,
      isRefunded,
      historicalAllowlist
    });

  const regularPaise = isBundle && basePaise === 100 ? 29900 : basePaise;
  const allowedPaise = [regularPaise];
  if (isHistoricalPromo && !allowedPaise.includes(100)) {
    allowedPaise.push(100);
  }

  if (!allowedPaise.includes(parsedAmountPaise)) {
    return { authorized: false, reason: "AMOUNT_MISMATCH", allowedPaise };
  }

  return {
    authorized: true,
    isHistoricalPromo,
    amountPaise: parsedAmountPaise,
    allowedPaise,
    reason: isHistoricalPromo ? "AUTHORIZED_HISTORICAL_PROMO" : "AUTHORIZED_EXACT_PRICE"
  };
}

export const AUTHORITATIVE_PAID_RESOURCES = {
  // Bundle (All 4 tools)
  "2d50e5e3-711d-4461-a70d-0ed54dd29f17": { price: 299, accessType: "paid", currency: "INR" },
  "meta-ads-campaign-planner-bundle": { price: 299, accessType: "paid", currency: "INR" },
  // Deliverable 1: The Meta Ads Campaign Planner Workbook
  "27ef2c04-4d4a-4dbe-a702-d4013b2542b9": { price: 129, accessType: "paid", currency: "INR" },
  "meta-ads-campaign-planner-workbook": { price: 129, accessType: "paid", currency: "INR" },
  // Deliverable 2: Interactive Ad Budget & Break-Even Calculator
  "fafe5ffc-3323-4761-9d22-50a2588f6326": { price: 79, accessType: "paid", currency: "INR" },
  "the-ad-budget-breat-even-calculate": { price: 79, accessType: "paid", currency: "INR" },
  "the-ad-budget-break-even-calculator": { price: 79, accessType: "paid", currency: "INR" },
  // Deliverable 3: 10 High-Converting Meta Ads Copy Frameworks
  "004d374c-d872-4bfe-bf54-8083504e9174": { price: 79, accessType: "paid", currency: "INR" },
  "10-high-converting-meta-ads-copy-frameworks": { price: 79, accessType: "paid", currency: "INR" },
  // Deliverable 4: Pre-Launch & Tracking Audit Checklist
  "6867ecdd-2797-40f0-bdc8-ead20600ac6c": { price: 79, accessType: "paid", currency: "INR" },
  "pre-launch-tracking-audit-checklist": { price: 79, accessType: "paid", currency: "INR" }
};

export function getAuthoritativeResourcePricing(idOrSlug, resourceRecord = null) {
  const clean = String(idOrSlug || "").trim();
  const known = AUTHORITATIVE_PAID_RESOURCES[clean] ||
    (resourceRecord?.id && AUTHORITATIVE_PAID_RESOURCES[resourceRecord.id]) ||
    (resourceRecord?.slug && AUTHORITATIVE_PAID_RESOURCES[resourceRecord.slug]);

  if (!resourceRecord) {
    return {
      accessType: "unverified",
      price: 0,
      currency: "INR"
    };
  }

  const recordStatus = String(resourceRecord.status || "").trim().toLowerCase();
  if (recordStatus !== "published") {
    return {
      accessType: "unavailable",
      price: 0,
      currency: "INR"
    };
  }

  const dbCurrency = String(resourceRecord?.currency || "INR").trim().toUpperCase();
  if (resourceRecord?.currency && dbCurrency !== "INR") {
    return {
      accessType: "unverified",
      price: 0,
      currency: dbCurrency
    };
  }

  const dbAccessType = resourceRecord?.access_type ?? resourceRecord?.accessType;
  const normalizedDbAccessType = dbAccessType != null ? String(dbAccessType).trim().toLowerCase() : null;
  const rawDbPrice = resourceRecord?.price;
  const numericDbPrice = rawDbPrice != null ? Number(rawDbPrice) : NaN;
  const strictDbPaise = normalizedDbAccessType === "paid" ? toPaiseStrict(rawDbPrice) : null;

  if (normalizedDbAccessType === "paid") {
    if (!strictDbPaise) {
      return {
        accessType: "unverified",
        price: 0,
        currency: "INR"
      };
    }
    return {
      accessType: "paid",
      price: strictDbPaise / 100,
      currency: "INR"
    };
  }

  if (normalizedDbAccessType === "free") {
    return {
      accessType: "free",
      price: 0,
      currency: "INR"
    };
  }

  // Fallback for legacy DB rows where access_type column has not been migrated or is NULL
  if (normalizedDbAccessType == null) {
    if (known) {
      return {
        accessType: "paid",
        price: known.price,
        currency: known.currency || "INR"
      };
    }
    if (numericDbPrice === 0) {
      return {
        accessType: "free",
        price: 0,
        currency: "INR"
      };
    }
  }

  return {
    accessType: "unverified",
    price: 0,
    currency: "INR"
  };
}

/**
 * Strictly parses a non-negative rupee amount with max 2 decimal places.
 * Returns null when absent/empty, NaN when malformed/negative/overflow/>2 decimals.
 *
 * @param {number|string|null|undefined} rawVal
 * @returns {number|null}
 */
function parseStrictCourseRupees(rawVal) {
  if (rawVal === null || rawVal === undefined) {
    return null;
  }
  if (typeof rawVal === "boolean") {
    return NaN;
  }
  if (typeof rawVal === "string" && rawVal.trim() === "") {
    return null;
  }
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num < 0 || num > 99999999.99) {
    return NaN;
  }
  const scaled = num * 100;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded) || Math.abs(scaled - rounded) > 1e-6) {
    return NaN;
  }
  return rounded / 100;
}

/**
 * Parses an offer_expires_at value into epoch milliseconds.
 * Date-only YYYY-MM-DD strings resolve to end-of-day IST (23:59:59.999+05:30).
 * Returns null if absent/empty, NaN if malformed.
 *
 * @param {string|Date|null|undefined} rawExpiry
 * @returns {number|null}
 */
function parseCourseOfferExpiryMs(rawExpiry) {
  if (rawExpiry === null || rawExpiry === undefined) {
    return null;
  }
  if (rawExpiry instanceof Date) {
    const ms = rawExpiry.getTime();
    return Number.isFinite(ms) ? ms : NaN;
  }
  if (typeof rawExpiry !== "string") {
    return NaN;
  }
  const trimmed = rawExpiry.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [yStr, mStr, dStr] = trimmed.split("-");
    const y = Number(yStr);
    const m = Number(mStr);
    const d = Number(dStr);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (
      !Number.isInteger(y) ||
      !Number.isInteger(m) ||
      !Number.isInteger(d) ||
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() + 1 !== m ||
      dt.getUTCDate() !== d
    ) {
      return NaN;
    }
    return Date.parse(`${trimmed}T23:59:59.999+05:30`);
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : NaN;
}

/**
 * Calculates the authoritative effective course price according to standard business logic:
 * - Strictly validates base price, offer price (max 2 decimals, <= base price), and offer expiry.
 * - If offer_price exists, is valid (>= 0 and <= price), and offer_expires_at is null or future,
 *   effectivePrice = offer_price (including ₹0 free offers, which block paid order creation).
 * - Otherwise uses base price.
 *
 * @param {object} course - Row from public.courses
 * @param {number} [nowMs=Date.now()]
 * @returns {{ effectivePrice: number, basePrice: number, offerPrice: number | null, currency: string, isOfferValid: boolean, isFree: boolean, pricingError: string | null }}
 */
export function calculateAuthoritativeCoursePrice(course, nowMs = Date.now()) {
  const currency = String(course?.currency || "INR").trim().toUpperCase() || "INR";
  const rawBase = course?.price;
  const parsedBase = parseStrictCourseRupees(rawBase);

  if (parsedBase === null || Number.isNaN(parsedBase)) {
    return {
      effectivePrice: 0,
      basePrice: 0,
      offerPrice: null,
      currency,
      isOfferValid: false,
      isFree: false,
      pricingError: "Invalid course pricing configuration (standard price must be non-negative INR with max 2 decimals)."
    };
  }

  const rawOffer = course?.offer_price !== undefined ? course.offer_price : course?.offerPrice;
  const parsedOffer = parseStrictCourseRupees(rawOffer);

  if (Number.isNaN(parsedOffer)) {
    return {
      effectivePrice: 0,
      basePrice: parsedBase,
      offerPrice: null,
      currency,
      isOfferValid: false,
      isFree: false,
      pricingError: "Invalid course offer price configuration (must be non-negative INR with max 2 decimals)."
    };
  }

  if (parsedOffer !== null && parsedOffer > parsedBase) {
    return {
      effectivePrice: 0,
      basePrice: parsedBase,
      offerPrice: parsedOffer,
      currency,
      isOfferValid: false,
      isFree: false,
      pricingError: "Invalid course offer price configuration (offer price cannot exceed standard price)."
    };
  }

  const rawExpiry =
    course?.offer_expires_at !== undefined ? course.offer_expires_at : course?.offerExpiresAt;
  const offerExpiresAtMs = parseCourseOfferExpiryMs(rawExpiry);

  if (Number.isNaN(offerExpiresAtMs)) {
    return {
      effectivePrice: 0,
      basePrice: parsedBase,
      offerPrice: parsedOffer,
      currency,
      isOfferValid: false,
      isFree: false,
      pricingError: "Invalid course offer expiry date configuration."
    };
  }

  const isOfferNotExpired = offerExpiresAtMs === null || offerExpiresAtMs > nowMs;
  const hasActiveOfferRecord = parsedOffer !== null && isOfferNotExpired;
  const isOfferValid = hasActiveOfferRecord && parsedOffer < parsedBase;
  const effectivePrice = hasActiveOfferRecord ? parsedOffer : parsedBase;
  const isFree = effectivePrice === 0;

  return {
    effectivePrice,
    basePrice: parsedBase,
    offerPrice: parsedOffer,
    currency,
    isOfferValid,
    isFree,
    pricingError: null
  };
}

/**
 * Executes the secure PostgreSQL SECURITY DEFINER RPC public.fulfill_course_enrollment()
 * to atomically:
 * 1. Insert/confirm payment in public.payments with authoritative price and currency.
 * 2. Create or reactivate enrollment in public.course_enrollments.
 * 3. Create student notification in public.notifications.
 * 4. Remove fulfilled course from student wishlist in public.student_course_wishlist (Phase 4B).
 *
 * Security & Idempotency:
 * - Requires SUPABASE_SERVICE_ROLE_KEY to invoke the RPC (which is revoked from PUBLIC/anon/authenticated).
 * - Guaranteed idempotent: subsequent calls with identical razorpay_payment_id return existing records.
 *
 * @param {object} params
 * @param {string} params.userId - UUID of authenticated student
 * @param {string} params.courseId - UUID of course
 * @param {number} params.amount - Authoritative price in Rupees (not paise)
 * @param {string} params.currency - Authoritative currency (e.g. 'INR')
 * @param {string} params.orderId - Razorpay order ID (e.g. 'order_...')
 * @param {string} params.paymentId - Razorpay payment ID (e.g. 'pay_...')
 * @returns {Promise<{ success: boolean, fulfilled?: boolean, already_fulfilled?: boolean, payment_id?: string, enrollment_id?: string, course_slug?: string, course_title?: string, error?: string, code?: string }>}
 */
export async function fulfillCourseEnrollment({
  userId,
  courseId,
  amount,
  currency,
  orderId,
  paymentId,
  studentEmail: directStudentEmail = null,
  studentName: directStudentName = null
}) {
  try {
    // 0. Development safety check: prevent database mutations in non-production targeting prod
    const sideEffectCheck = assertSideEffectAllowed("database_mutation");
    if (!sideEffectCheck.allowed) {
      return {
        success: false,
        fulfilled: false,
        code: sideEffectCheck.code,
        error: `CRITICAL SAFETY VIOLATION: Course fulfillment blocked in development: ${sideEffectCheck.reason}`
      };
    }

    // 1. Parameter validations
    if (!userId || !isValidUUID(userId)) {
      return {
        success: false,
        error: "A valid student userId (UUID) is required for fulfillment.",
        code: "INVALID_USER_ID"
      };
    }

    if (!courseId || !isValidUUID(courseId)) {
      return {
        success: false,
        error: "A valid courseId (UUID) is required for fulfillment.",
        code: "INVALID_COURSE_ID"
      };
    }

    if (!orderId || typeof orderId !== "string" || !orderId.trim()) {
      return {
        success: false,
        error: "A valid Razorpay orderId is required for fulfillment.",
        code: "INVALID_ORDER_ID"
      };
    }

    if (!paymentId || typeof paymentId !== "string" || !paymentId.trim()) {
      return {
        success: false,
        error: "A valid Razorpay paymentId is required for fulfillment.",
        code: "INVALID_PAYMENT_ID"
      };
    }

    const strictAmountPaise = toPaiseStrict(amount);
    if (!strictAmountPaise) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        error: "A valid positive numeric INR amount (max 2 decimals) is required for fulfillment.",
        code: "INVALID_AMOUNT"
      };
    }

    if (!currency || typeof currency !== "string") {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        error: "A valid currency code is required for fulfillment.",
        code: "INVALID_CURRENCY"
      };
    }

    // 2. Obtain privileged Supabase Service Role client
    const supabaseServer = getSupabaseServerClient();
    if (!supabaseServer) {
      console.warn(
        "[Payment Fulfillment] SUPABASE_SERVICE_ROLE_KEY is not configured on the server. Database fulfillment requires server role credentials."
      );
      return {
        success: false,
        fulfilled: false,
        retryable: true,
        error: "Server-side Supabase Service Role key is not configured.",
        code: "SERVICE_KEY_MISSING"
      };
    }

    // 3. Invoke atomic PostgreSQL RPC (fail closed on any RPC failure)
    let rpcResult;
    try {
      rpcResult = await supabaseServer.rpc("fulfill_course_enrollment", {
        p_user_id: userId.trim(),
        p_course_id: courseId.trim(),
        p_amount: strictAmountPaise / 100,
        p_currency: currency.trim().toUpperCase(),
        p_order_id: orderId.trim(),
        p_payment_id: paymentId.trim()
      });
    } catch (rpcCallErr) {
      const classified = classifyRpcExecutionFailure(
        rpcCallErr,
        "fulfill_course_enrollment",
        "20260921000001_atomic_course_payment_fulfillment.sql",
        true
      );
      console.error("[Payment Fulfillment] RPC fulfill_course_enrollment threw:", classified);
      return classified;
    }

    const { data, error } = rpcResult || {};

    if (error) {
      const classified = classifyRpcExecutionFailure(
        error,
        "fulfill_course_enrollment",
        "20260921000001_atomic_course_payment_fulfillment.sql",
        false
      );
      console.error("[Payment Fulfillment] RPC fulfill_course_enrollment error:", classified);
      return classified;
    }

    if (!data || typeof data !== "object" || data.success !== true) {
      console.warn("[Payment Fulfillment] RPC returned non-success result:", data);
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        error: data?.error || "Fulfillment could not be completed.",
        code: data?.code || "FULFILLMENT_REJECTED"
      };
    }

    console.log(
      `[Payment Fulfillment] Success: payment_id=${data.payment_id}, enrollment_id=${data.enrollment_id}, user=${userId}, course=${courseId}, already_fulfilled=${data.already_fulfilled}`
    );

    // Dispatch course access and authoritative PDF invoice email
    let emailDelivered = false;
    let emailError = null;
    let emailRetryable = false;
    let emailPermanentFailure = false;
    let emailRecoveryRecorded = false;
    await (async () => {
      const cleanPaymentId = paymentId.trim();
      try {
        // Check if already sent to prevent duplicate email dispatches
        if (await hasAlreadySent(cleanPaymentId, "course_access")) {
          console.log(`[Payment Fulfillment] Course confirmation email already sent for payment ${cleanPaymentId}, skipping.`);
          emailDelivered = true;
          return;
        }

        let studentEmail = directStudentEmail && typeof directStudentEmail === "string" && directStudentEmail.includes("@")
          ? directStudentEmail.trim().toLowerCase()
          : null;
        let studentName = directStudentName && typeof directStudentName === "string" && directStudentName.trim()
          ? directStudentName.trim()
          : "Student Member";

        if (!studentEmail && supabaseServer) {
          const [userRes, profileRes] = await Promise.allSettled([
            supabaseServer.auth.admin.getUserById(userId),
            supabaseServer.from("profiles").select("full_name").eq("id", userId).maybeSingle()
          ]);

          if (userRes.status === "fulfilled" && userRes.value?.data?.user?.email) {
            studentEmail = userRes.value.data.user.email;
          }
          if (studentName === "Student Member") {
            if (profileRes.status === "fulfilled" && profileRes.value?.data?.full_name) {
              studentName = profileRes.value.data.full_name;
            } else if (userRes.status === "fulfilled" && userRes.value?.data?.user?.user_metadata?.full_name) {
              studentName = userRes.value.data.user.user_metadata.full_name;
            }
          }
        }

        if (studentEmail) {
          const mailRes = await sendCourseAccessEmail({
            to: studentEmail,
            studentName,
            courseTitle: data.course_title || "Course Masterclass",
            courseSlug: data.course_slug || "",
            amount: Number(data.amount) || amount,
            currency: data.currency || currency,
            orderId: orderId.trim(),
            paymentId: cleanPaymentId
          });
          emailDelivered = Boolean(mailRes?.success);
          if (!emailDelivered) {
            emailError = mailRes?.error || "Course access email delivery failed.";
            emailRetryable = mailRes?.retryable !== false;
            emailPermanentFailure = mailRes?.retryable === false;
            emailRecoveryRecorded = Boolean(mailRes?.recoveryRecorded);
          }
        } else {
          console.warn(`[Payment Fulfillment] Could not resolve student email for user ${userId}; course access email skipped.`);
          emailDelivered = false;
          emailError = "Could not resolve student email for course access delivery.";
          emailRetryable = false;
          emailPermanentFailure = true;
          try {
            const alertRes = await recordEmailFailureRecoveryAlert({
              paymentId: cleanPaymentId,
              orderId: orderId.trim(),
              recipientEmail: "unknown",
              templateType: "course_access",
              errorMessage: emailError,
              retryable: false,
              errorCode: "MISSING_RECIPIENT_EMAIL",
              metadata: { userId, courseId, courseTitle: data.course_title || "Course Masterclass", amount: Number(data.amount) || amount }
            });
            emailRecoveryRecorded = Boolean(alertRes?.recorded);
          } catch (alertErr) {
            emailRecoveryRecorded = false;
            console.warn("[Payment Fulfillment] Non-fatal recovery-log failure (payment remains fulfilled):", alertErr?.message || alertErr);
          }
        }
      } catch (mailErr) {
        const classified = classifyEmailDeliveryFailure(mailErr);
        console.warn("[Payment Fulfillment] Notice dispatching course access email:", mailErr?.message || mailErr);
        emailDelivered = false;
        emailError = mailErr?.message || "Unexpected error dispatching course access email.";
        emailRetryable = classified.retryable;
        emailPermanentFailure = !classified.retryable;
        try {
          const alertRes = await recordEmailFailureRecoveryAlert({
            paymentId: cleanPaymentId,
            orderId: orderId.trim(),
            recipientEmail: directStudentEmail || "unknown",
            templateType: "course_access",
            errorMessage: emailError,
            retryable: classified.retryable,
            errorCode: classified.errorCode,
            metadata: { userId, courseId }
          });
          emailRecoveryRecorded = Boolean(alertRes?.recorded);
        } catch (alertErr) {
          emailRecoveryRecorded = false;
          console.warn("[Payment Fulfillment] Non-fatal recovery-log failure (payment remains fulfilled):", alertErr?.message || alertErr);
        }
      }
    })();

    return {
      success: true,
      fulfilled: true,
      already_fulfilled: Boolean(data.already_fulfilled),
      emailDelivered,
      emailError,
      emailRetryable,
      emailPermanentFailure,
      emailRecoveryRecorded,
      payment_id: data.payment_id,
      enrollment_id: data.enrollment_id,
      course_slug: data.course_slug,
      course_title: data.course_title,
      amount: data.amount,
      currency: data.currency,
      message: data.message
    };
  } catch (err) {
    console.error("[Payment Fulfillment] Unexpected error during fulfillment:", err);
    return {
      success: false,
      fulfilled: false,
      retryable: true,
      error: err?.message || "An unexpected error occurred during fulfillment.",
      code: "UNEXPECTED_ERROR"
    };
  }
}

/**
 * Fulfills a verified consultation booking payment:
 * 1. Checks if a payment record with this razorpay_payment_id already exists in public.payments (idempotency check).
 * 2. Checks if a booking with this payment_id or razorpay_order_id already exists in public.bookings.
 * 3. If already fulfilled, returns the existing booking and payment records without duplicating.
 * 4. Inserts a confirmed booking in public.bookings with real payment_id and razorpay_order_id.
 * 5. Inserts a payment ledger record in public.payments with item_type='consultation'.
 * 6. Inserts a corresponding CRM Lead in public.leads.
 *
 * @param {object} params
 * @param {string|null} params.userId - UUID of authenticated student if signed in
 * @param {object} params.bookingDetails - Consultation intake brief data
 * @param {string} params.orderId - Razorpay order ID (e.g. 'order_...')
 * @param {string} params.paymentId - Razorpay payment ID (e.g. 'pay_...')
 * @returns {Promise<{ success: boolean, fulfilled?: boolean, already_fulfilled?: boolean, booking?: object, payment?: object, error?: string }>}
 */
export async function fulfillConsultationPayment({
  userId,
  bookingDetails,
  orderId,
  paymentId,
  productId,
  amount,
  currency
}) {
  try {
    // 0. Development safety check: prevent database mutations in non-production targeting prod
    const sideEffectCheck = assertSideEffectAllowed("database_mutation");
    if (!sideEffectCheck.allowed) {
      return {
        success: false,
        fulfilled: false,
        code: sideEffectCheck.code,
        error: `CRITICAL SAFETY VIOLATION: Consultation fulfillment blocked in development: ${sideEffectCheck.reason}`
      };
    }

    const supabaseServer = getSupabaseServerClient();
    if (!supabaseServer) {
      return {
        success: false,
        fulfilled: false,
        retryable: true,
        error: "Server-side Supabase Service Role client is not configured.",
        code: "SERVICE_KEY_MISSING"
      };
    }

    const cleanPaymentId = String(paymentId || "").trim();
    const cleanOrderId = String(orderId || "").trim();

    if (!cleanOrderId || !cleanPaymentId) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        error: "Both orderId and paymentId are required for consultation fulfillment.",
        code: "MISSING_IDENTIFIERS"
      };
    }

    const hasExplicitProductId = productId !== undefined && productId !== null && String(productId).trim() !== "";
    if (hasExplicitProductId && !isValidUUID(String(productId).trim())) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        error: "Invalid consultation product ID format.",
        code: "INVALID_PRODUCT_ID"
      };
    }

    const targetProductId = hasExplicitProductId
      ? String(productId).trim()
      : "31bbb9bf-ce10-4da4-a517-dfc673f9b875";

    // 1. Resolve authoritative product pricing strictly (fail closed if missing/inactive)
    const { data: product, error: productError } = await supabaseServer
      .from("consultation_products")
      .select("*")
      .eq("id", targetProductId)
      .eq("active", true)
      .maybeSingle();

    if (productError) {
      return {
        success: false,
        fulfilled: false,
        retryable: true,
        error: productError.message || "Failed to query authoritative consultation product pricing.",
        code: "DATABASE_ERROR"
      };
    }

    if (!product) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        error: `Consultation product (${targetProductId}) is inactive or not found. Fulfillment rejected.`,
        code: "PRODUCT_UNAVAILABLE"
      };
    }

    const basePaise = toPaiseStrict(product?.base_price);
    const gstRate = parseGstRateStrict(product?.gst_rate, 0.18);
    if (!basePaise || gstRate === null) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        error: "Invalid consultation product pricing configuration. Fulfillment rejected.",
        code: "INVALID_PRODUCT_PRICING"
      };
    }

    const gstPaise = Math.round(basePaise * gstRate);
    const totalAmountInPaise = basePaise + gstPaise;
    if (!Number.isSafeInteger(gstPaise) || !Number.isSafeInteger(totalAmountInPaise) || totalAmountInPaise <= 0) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        error: "Consultation pricing calculation overflow. Fulfillment rejected.",
        code: "INVALID_PRODUCT_PRICING"
      };
    }

    const baseAmount = basePaise / 100;
    const gstAmount = gstPaise / 100;
    const totalAmount = totalAmountInPaise / 100;
    const providedAmountInPaise = toPaiseStrict(amount);
    const effectiveCurrency = String(currency || product?.currency || "").trim().toUpperCase();

    if (!effectiveCurrency || effectiveCurrency !== "INR") {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        error: "Invalid or missing currency: Consultation transactions must be denominated in INR.",
        code: "INVALID_CURRENCY"
      };
    }

    if (!providedAmountInPaise || providedAmountInPaise !== totalAmountInPaise) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        error: `Amount mismatch: payment amount (${amount}) does not equal authoritative consultation total (${totalAmount}).`,
        code: "AMOUNT_MISMATCH"
      };
    }

    const effectiveAmount = totalAmount;
    const durationMinutes = Number(product?.duration_minutes) || 30;

    // 2. Validate mandatory intake brief parameters before RPC execution
    const normalizedCustomerEmail = String(
      bookingDetails?.customerEmail || bookingDetails?.customer_email || ""
    ).trim().toLowerCase();
    const rawBookingDate = String(
      bookingDetails?.date || bookingDetails?.bookingDate || bookingDetails?.booking_date || ""
    ).trim();
    const normalizedBookingTime = String(
      bookingDetails?.time || bookingDetails?.bookingTime || bookingDetails?.booking_time || ""
    ).trim();
    const isValidBookingDate = Boolean(rawBookingDate) && !Number.isNaN(Date.parse(rawBookingDate));

    if (!normalizedCustomerEmail || !isValidBookingDate || !normalizedBookingTime) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        error: "Missing or invalid required intake brief data: customerEmail, valid date, and time slot are mandatory.",
        code: "INVALID_INTAKE"
      };
    }

    // 3. Resolve user_id strictly from explicit authenticated user or matching profile
    let resolvedUserId = isValidUUID(userId) ? userId : null;
    if (!resolvedUserId && normalizedCustomerEmail) {
      try {
        const { data: profile } = await supabaseServer
          .from("profiles")
          .select("id")
          .eq("email", normalizedCustomerEmail)
          .maybeSingle();
        if (profile?.id && isValidUUID(profile.id)) {
          resolvedUserId = profile.id;
        }
      } catch {}
    }

    // 4. Prepare intake brief payload (NEVER embed order_total_amount client/gateway snapshot)
    const bookingCode = `DM-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const meetUrl = bookingDetails?.meetUrl || "PENDING_CALENDAR_PROVISIONING";

    const intakeDetails = {
      customerName: String(bookingDetails?.customerName || bookingDetails?.customer_name || "").trim(),
      customerEmail: normalizedCustomerEmail,
      customerPhone: String(bookingDetails?.customerPhone || bookingDetails?.customer_phone || "").trim(),
      businessName: String(bookingDetails?.businessName || bookingDetails?.business_name || "").trim(),
      primaryChallenge: String(bookingDetails?.primaryChallenge || bookingDetails?.primary_challenge || "").trim(),
      desiredOutcome: String(bookingDetails?.desiredOutcome || bookingDetails?.desired_outcome || "").trim(),
      website: bookingDetails?.website ? String(bookingDetails.website).trim() : null,
      linkedin: bookingDetails?.linkedin ? String(bookingDetails.linkedin).trim() : null,
      date: rawBookingDate,
      time: normalizedBookingTime,
      booking_code: bookingCode,
      meet_url: meetUrl
    };

    // 5. ATOMIC DATABASE TRANSACTION VIA RPC ONLY — FAIL CLOSED (NO JS DUAL-WRITE FALLBACK)
    let rpcResult;
    try {
      rpcResult = await supabaseServer.rpc("fulfill_consultation_payment", {
        p_user_id: resolvedUserId,
        p_order_id: cleanOrderId,
        p_payment_id: cleanPaymentId,
        p_amount: effectiveAmount,
        p_currency: effectiveCurrency,
        p_booking_details: intakeDetails,
        p_product_id: product.id
      });
    } catch (rpcCallErr) {
      const classified = classifyRpcExecutionFailure(
        rpcCallErr,
        "fulfill_consultation_payment",
        "20261116000001_harden_consultation_rpc_amount_validation.sql",
        true
      );
      console.error("[Consultation Fulfillment] Atomic RPC threw (failing closed):", classified);
      return classified;
    }

    const { data: rpcData, error: rpcErr } = rpcResult || {};

    if (rpcErr) {
      const classified = classifyRpcExecutionFailure(
        rpcErr,
        "fulfill_consultation_payment",
        "20261116000001_harden_consultation_rpc_amount_validation.sql",
        false
      );
      console.error("[Consultation Fulfillment] Atomic RPC failed (failing closed):", classified);
      return classified;
    }

    if (!rpcData || typeof rpcData !== "object" || rpcData.success !== true) {
      console.error("[Consultation Fulfillment] Atomic RPC rejected fulfillment:", rpcData?.error);
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        code: rpcData?.code || "FULFILLMENT_REJECTED",
        error: rpcData?.error || "Payment fulfillment rejected by database transaction guard."
      };
    }

    // Dispatches confirmation email if not already sent, even if booking was previously recorded
    let emailDelivered = false;
    let emailError = null;
    let emailRetryable = false;
    let emailPermanentFailure = false;
    let emailRecoveryRecorded = false;
    await (async () => {
      try {
        if (await hasAlreadySent(cleanPaymentId, "consultation_confirmation")) {
          console.log(`[Consultation Fulfillment] Consultation confirmation already sent for ${cleanPaymentId}, skipping.`);
          emailDelivered = true;
          return;
        }

        if (intakeDetails.customerEmail) {
          const mailRes = await sendConsultationConfirmationEmail({
            to: intakeDetails.customerEmail,
            customerName: intakeDetails.customerName || "Valued Client",
            bookingCode: rpcData.booking?.booking_code || bookingCode,
            bookingDate: rpcData.booking?.booking_date || intakeDetails.date,
            bookingTime: rpcData.booking?.booking_time || intakeDetails.time,
            durationMinutes,
            meetUrl: rpcData.booking?.meeting_link || rpcData.booking?.meet_url || meetUrl,
            primaryChallenge: intakeDetails.primaryChallenge || "Business Growth Strategy",
            amount: totalAmount,
            currency: effectiveCurrency,
            baseAmount,
            gstAmount,
            orderId: cleanOrderId,
            paymentId: cleanPaymentId
          });
          emailDelivered = Boolean(mailRes?.success);
          if (!emailDelivered) {
            emailError = mailRes?.error || "Consultation confirmation email delivery failed.";
            emailRetryable = mailRes?.retryable !== false;
            emailPermanentFailure = mailRes?.retryable === false;
            emailRecoveryRecorded = Boolean(mailRes?.recoveryRecorded);
          }
        }
      } catch (mailErr) {
        const classified = classifyEmailDeliveryFailure(mailErr);
        console.warn("[Consultation Fulfillment] Notice dispatching consultation email:", mailErr?.message || mailErr);
        emailDelivered = false;
        emailError = mailErr?.message || "Unexpected error dispatching consultation confirmation email.";
        emailRetryable = classified.retryable;
        emailPermanentFailure = !classified.retryable;
        try {
          const alertRes = await recordEmailFailureRecoveryAlert({
            paymentId: cleanPaymentId,
            orderId: cleanOrderId,
            recipientEmail: intakeDetails.customerEmail || "unknown",
            templateType: "consultation_confirmation",
            errorMessage: emailError,
            retryable: classified.retryable,
            errorCode: classified.errorCode,
            metadata: { bookingCode: rpcData.booking?.booking_code || bookingCode, amount: totalAmount }
          });
          emailRecoveryRecorded = Boolean(alertRes?.recorded);
        } catch (alertErr) {
          emailRecoveryRecorded = false;
          console.warn("[Consultation Fulfillment] Non-fatal recovery-log failure (payment remains fulfilled):", alertErr?.message || alertErr);
        }
      }
    })();

    return {
      success: true,
      fulfilled: true,
      already_fulfilled: Boolean(rpcData.already_fulfilled),
      emailDelivered,
      emailError,
      emailRetryable,
      emailPermanentFailure,
      emailRecoveryRecorded,
      healed_ledger: Boolean(rpcData.healed_ledger),
      healed_booking: Boolean(rpcData.healed_booking),
      slot_conflict: Boolean(rpcData.slot_conflict),
      booking: rpcData.booking,
      payment: rpcData.payment,
      orderId: cleanOrderId,
      paymentId: cleanPaymentId
    };
  } catch (err) {
    console.error("[Consultation Fulfillment] Unexpected error:", err);
    return {
      success: false,
      fulfilled: false,
      retryable: true,
      code: "UNEXPECTED_ERROR",
      error: err?.message || "An unexpected error occurred during consultation fulfillment."
    };
  }
}

/**
 * Fulfills a verified resource purchase:
 * 1. Checks if a payment record with this razorpay_payment_id already exists in public.payments (idempotency check).
 * 2. Checks if a purchase with this razorpay_payment_id already exists in public.resource_purchases.
 * 3. If already fulfilled, returns the existing purchase and payment records without duplicating.
 * 4. Inserts a verified purchase record in public.resource_purchases.
 * 5. Inserts a payment ledger record in public.payments with item_type='resource'.
 * 6. Inserts a corresponding CRM Lead in public.leads.
 *
 * @param {object} params
 * @param {string|null} params.userId - UUID of authenticated student if signed in
 * @param {string} params.resourceId - Resource ID/UUID
 * @param {number} params.amount - Authoritative price in Rupees
 * @param {string} params.currency - Authoritative currency
 * @param {string} params.orderId - Razorpay order ID (e.g. 'order_...')
 * @param {string} params.paymentId - Razorpay payment ID (e.g. 'pay_...')
 * @param {string} [params.customerName] - Customer full name
 * @param {string} [params.customerEmail] - Customer email address
 * @param {string} [params.customerPhone] - Customer phone / WhatsApp
 * @param {string} [params.resourceTitle] - Resource title snapshot
 * @returns {Promise<{ success: boolean, fulfilled?: boolean, already_fulfilled?: boolean, purchase?: object, payment?: object, error?: string }>}
 */
export async function fulfillResourcePurchase({
  userId,
  resourceId,
  amount,
  currency,
  orderId,
  paymentId,
  customerName,
  customerEmail,
  customerPhone,
  resourceTitle
}) {
  try {
    // 0. Development safety check: prevent database mutations in non-production targeting prod
    const sideEffectCheck = assertSideEffectAllowed("database_mutation");
    if (!sideEffectCheck.allowed) {
      return {
        success: false,
        fulfilled: false,
        code: sideEffectCheck.code,
        error: `CRITICAL SAFETY VIOLATION: Resource fulfillment blocked in development: ${sideEffectCheck.reason}`
      };
    }

    const supabaseServer = getSupabaseServerClient();
    if (!supabaseServer) {
      return {
        success: false,
        fulfilled: false,
        retryable: true,
        code: "SERVICE_KEY_MISSING",
        error: "Server-side Supabase Service Role key is not configured."
      };
    }

    const cleanPaymentId = String(paymentId || "").trim();
    const cleanOrderId = String(orderId || "").trim();
    const cleanResourceId = String(resourceId || "").trim();
    const finalCurrency = String(currency || "").trim().toUpperCase();

    if (!cleanOrderId || !cleanPaymentId || !cleanResourceId) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        code: "INVALID_PARAMETERS",
        error: "Valid orderId, paymentId, and resourceId are required for resource fulfillment."
      };
    }

    if (finalCurrency !== "INR") {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        code: "INVALID_CURRENCY",
        error: `Unsupported currency '${finalCurrency || "missing"}'. Only INR resource payments are accepted.`
      };
    }

    const providedAmountInPaise = toPaiseStrict(amount);
    if (!providedAmountInPaise) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        code: "INVALID_AMOUNT",
        error: "A positive INR payment amount (max 2 decimals) is required for resource fulfillment."
      };
    }

    const hasExplicitUserId = userId !== undefined && userId !== null && String(userId).trim() !== "";
    if (hasExplicitUserId && !isValidUUID(String(userId).trim())) {
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        code: "INVALID_USER_ID",
        error: "Invalid userId UUID format."
      };
    }
    const providedUserId = hasExplicitUserId ? String(userId).trim() : null;

    // 1. Authoritative resource catalog, published status, and pricing verification
    const resourceQuery = supabaseServer.from("resources").select("*");
    const { data: resourceRecord, error: resourceError } = isValidUUID(cleanResourceId)
      ? await resourceQuery.eq("id", cleanResourceId).maybeSingle()
      : await resourceQuery.eq("slug", cleanResourceId).maybeSingle();

    if (resourceError) {
      return {
        success: false,
        fulfilled: false,
        retryable: true,
        code: "DATABASE_ERROR",
        error: resourceError.message || "Failed to query authoritative resource catalog record."
      };
    }

    if (!resourceRecord) {
      return {
        success: false,
        fulfilled: false,
        code: "RESOURCE_NOT_FOUND",
        error: "Resource record was not found in authoritative catalog."
      };
    }

    if (String(resourceRecord.status || "").trim().toLowerCase() !== "published") {
      return {
        success: false,
        fulfilled: false,
        code: "RESOURCE_UNAVAILABLE",
        error: "Resource is not published and cannot be fulfilled."
      };
    }

    const canonicalResourceId = String(resourceRecord.id || "").trim();
    if (!isValidUUID(canonicalResourceId)) {
      return {
        success: false,
        fulfilled: false,
        code: "INVALID_RESOURCE_ID",
        error: "Authoritative resource record does not contain a valid UUID."
      };
    }

    const pricing = getAuthoritativeResourcePricing(canonicalResourceId, resourceRecord);
    const resolvedUserId = providedUserId; // Never mutate guest user_id: null into arbitrary auth users during fulfillment
    const authDecision = authorizePaidResourceTransaction({
      resourceId: canonicalResourceId,
      resourceRecord,
      pricing,
      amountPaise: providedAmountInPaise,
      currency: finalCurrency,
      paymentId: cleanPaymentId,
      orderId: cleanOrderId,
      userId: resolvedUserId,
      paymentStatus: "captured"
    });

    if (
      pricing.accessType !== "paid" ||
      String(pricing.currency || "").toUpperCase() !== "INR" ||
      authDecision.reason === "INVALID_RESOURCE_PRICING"
    ) {
      return {
        success: false,
        fulfilled: false,
        code: "INVALID_RESOURCE_PRICING",
        error: "Resource is not configured as an active paid INR product."
      };
    }

    if (!authDecision.authorized) {
      const expectedPaise = authDecision.allowedPaise?.[0] || toPaiseStrict(pricing.price) || 0;
      return {
        success: false,
        fulfilled: false,
        code: "AMOUNT_MISMATCH",
        error: `Amount mismatch: expected ₹${expectedPaise / 100} INR (${expectedPaise} paise), received ${providedAmountInPaise} paise.`
      };
    }

    const authoritativeAmount = authDecision.amountPaise / 100;

    const effectiveResourceTitle = resourceTitle || resourceRecord.title || resourceRecord.name || "Digital Resource Toolkit";

    const normalizedCustomerEmail = customerEmail ? String(customerEmail).trim().toLowerCase() : null;
    const cleanedCustomerName = customerName ? String(customerName).trim() : null;
    const cleanedCustomerPhone = customerPhone ? String(customerPhone).trim() : null;

    // 2. Atomic PostgreSQL RPC execution ONLY — FAIL CLOSED (NO JS DUAL-WRITE FALLBACK)
    let rpcResult;
    try {
      rpcResult = await supabaseServer.rpc("fulfill_resource_purchase", {
        p_user_id: resolvedUserId,
        p_resource_id: canonicalResourceId,
        p_amount: authoritativeAmount,
        p_currency: "INR",
        p_order_id: cleanOrderId,
        p_payment_id: cleanPaymentId,
        p_customer_name: cleanedCustomerName,
        p_customer_email: normalizedCustomerEmail,
        p_customer_phone: cleanedCustomerPhone,
        p_resource_title: effectiveResourceTitle
      });
    } catch (rpcCallErr) {
      const classified = classifyRpcExecutionFailure(
        rpcCallErr,
        "fulfill_resource_purchase",
        "20261116000003_atomic_resource_payment_fulfillment.sql",
        true
      );
      console.error("[Resource Fulfillment] Atomic RPC threw (failing closed):", classified);
      return classified;
    }

    const { data: rpcData, error: rpcErr } = rpcResult || {};

    if (rpcErr) {
      const classified = classifyRpcExecutionFailure(
        rpcErr,
        "fulfill_resource_purchase",
        "20261116000003_atomic_resource_payment_fulfillment.sql",
        false
      );
      console.error("[Resource Fulfillment] Atomic RPC failed (failing closed):", classified);
      return classified;
    }

    if (!rpcData || typeof rpcData !== "object" || rpcData.success !== true) {
      console.error("[Resource Fulfillment] Atomic RPC rejected fulfillment:", rpcData?.error);
      return {
        success: false,
        fulfilled: false,
        retryable: false,
        code: rpcData?.code || "FULFILLMENT_REJECTED",
        error: rpcData?.error || "Resource purchase fulfillment rejected by database transaction guard."
      };
    }

    // 3. Strictly AFTER atomic resource fulfillment RPC succeeds:
    // Resolve effective buyer attribution and generate signed guest token BEFORE dispatching delivery email.
    const targetPurchase = rpcData.purchase || null;
    const targetPayment = rpcData.payment || null;
    const toEmail =
      normalizedCustomerEmail ||
      (targetPurchase?.customer_email ? String(targetPurchase.customer_email).trim().toLowerCase() : null);
    const toPhone = cleanedCustomerPhone || targetPurchase?.customer_phone || "";
    const effectiveUserId = resolvedUserId || targetPurchase?.user_id || targetPayment?.user_id || null;

    let guestResourceAccessToken = null;
    if (!effectiveUserId) {
      const tokenOutcome = tryGenerateGuestResourceToken({
        paymentId: cleanPaymentId,
        orderId: cleanOrderId,
        resourceId: canonicalResourceId,
        email: toEmail || "",
        phone: toPhone || ""
      });
      if (tokenOutcome?.ok && tokenOutcome?.token) {
        guestResourceAccessToken = tokenOutcome.token;
      } else {
        console.warn(
          `[Resource Fulfillment] Guest resource token generation failed after RPC fulfillment for ${cleanPaymentId}: ${tokenOutcome?.error || "unknown"}`
        );
      }
    }

    // 4. Dispatch delivery email with the exact signed guest resourceAccessToken (never send a guest email without a signed link)
    let emailDelivered = false;
    let emailError = null;
    let emailRetryable = false;
    let emailPermanentFailure = false;
    let emailRecoveryRecorded = false;
    try {
      if (await hasAlreadySent(cleanPaymentId, "resource_delivery")) {
        console.log(`[Resource Fulfillment] Delivery email already sent for ${cleanPaymentId}, skipping.`);
        emailDelivered = true;
      } else if (!effectiveUserId && !guestResourceAccessToken) {
        emailDelivered = false;
        emailError = "Guest resource access token could not be generated; refusing to dispatch guest email without signed download link.";
        emailRetryable = true;
        emailPermanentFailure = false;
        console.error(`[Resource Fulfillment] ${emailError}`);
        try {
          const alertRes = await recordEmailFailureRecoveryAlert({
            paymentId: cleanPaymentId,
            orderId: cleanOrderId,
            recipientEmail: toEmail || "unknown",
            templateType: "resource_delivery",
            errorMessage: emailError,
            retryable: true,
            errorCode: "GUEST_TOKEN_MISSING",
            metadata: { resourceId: canonicalResourceId, resourceTitle: effectiveResourceTitle, amount: authoritativeAmount }
          });
          emailRecoveryRecorded = Boolean(alertRes?.recorded);
        } catch (alertErr) {
          emailRecoveryRecorded = false;
          console.warn("[Resource Fulfillment] Non-fatal recovery-log failure (payment remains fulfilled):", alertErr?.message || alertErr);
        }
      } else if (toEmail) {
        const mailRes = await sendResourceDeliveryEmail({
          to: toEmail,
          customerName: cleanedCustomerName || targetPurchase?.customer_name || "Valued Customer",
          customerPhone: toPhone,
          resourceTitle: targetPayment?.item_title || effectiveResourceTitle,
          resourceId: canonicalResourceId,
          resourceSlug: resourceRecord?.slug || null,
          userId: effectiveUserId,
          isGuest: !effectiveUserId,
          amount: authoritativeAmount,
          currency: "INR",
          orderId: cleanOrderId,
          paymentId: cleanPaymentId,
          resourceAccessToken: !effectiveUserId ? guestResourceAccessToken : null
        });
        emailDelivered = Boolean(mailRes?.success);
        if (!emailDelivered) {
          emailError = mailRes?.error || "Resource delivery email dispatch failed.";
          emailRetryable = mailRes?.retryable !== false;
          emailPermanentFailure = mailRes?.retryable === false;
          emailRecoveryRecorded = Boolean(mailRes?.recoveryRecorded);
        }
      } else {
        emailDelivered = false;
        emailError = "Customer email is missing; resource delivery email could not be sent.";
        emailRetryable = false;
        emailPermanentFailure = true;
        try {
          const alertRes = await recordEmailFailureRecoveryAlert({
            paymentId: cleanPaymentId,
            orderId: cleanOrderId,
            recipientEmail: "unknown",
            templateType: "resource_delivery",
            errorMessage: emailError,
            retryable: false,
            errorCode: "MISSING_RECIPIENT_EMAIL",
            metadata: { resourceId: canonicalResourceId, resourceTitle: effectiveResourceTitle, amount: authoritativeAmount }
          });
          emailRecoveryRecorded = Boolean(alertRes?.recorded);
        } catch (alertErr) {
          emailRecoveryRecorded = false;
          console.warn("[Resource Fulfillment] Non-fatal recovery-log failure (payment remains fulfilled):", alertErr?.message || alertErr);
        }
      }
    } catch (mailErr) {
      const classified = classifyEmailDeliveryFailure(mailErr);
      console.warn("[Resource Fulfillment] Notice dispatching resource email:", mailErr?.message || mailErr);
      emailDelivered = false;
      emailError = mailErr?.message || "Unexpected error dispatching resource delivery email.";
      emailRetryable = classified.retryable;
      emailPermanentFailure = !classified.retryable;
      try {
        const alertRes = await recordEmailFailureRecoveryAlert({
          paymentId: cleanPaymentId,
          orderId: cleanOrderId,
          recipientEmail: toEmail || "unknown",
          templateType: "resource_delivery",
          errorMessage: emailError,
          retryable: classified.retryable,
          errorCode: classified.errorCode,
          metadata: { resourceId: canonicalResourceId, resourceTitle: effectiveResourceTitle }
        });
        emailRecoveryRecorded = Boolean(alertRes?.recorded);
      } catch (alertErr) {
        emailRecoveryRecorded = false;
        console.warn("[Resource Fulfillment] Non-fatal recovery-log failure (payment remains fulfilled):", alertErr?.message || alertErr);
      }
    }

    return {
      success: true,
      fulfilled: true,
      already_fulfilled: Boolean(rpcData.already_fulfilled),
      emailDelivered,
      emailError,
      emailRetryable,
      emailPermanentFailure,
      emailRecoveryRecorded,
      resourceAccessToken: guestResourceAccessToken,
      healed_ledger: Boolean(rpcData.healed_ledger),
      healed_purchase: Boolean(rpcData.healed_purchase),
      purchase: rpcData.purchase || null,
      payment: rpcData.payment || null,
      lead_status: rpcData.lead_status || (rpcData.already_fulfilled ? "already_exists" : "saved"),
      lead_id: rpcData.lead_id || null,
      resourceId: canonicalResourceId,
      orderId: cleanOrderId,
      paymentId: cleanPaymentId,
      resolvedUserId
    };
  } catch (err) {
    console.error("[Resource Fulfillment] Unexpected error:", err);
    return {
      success: false,
      fulfilled: false,
      retryable: true,
      code: "UNEXPECTED_ERROR",
      error: err?.message || "An unexpected error occurred during resource fulfillment."
    };
  }
}

/**
 * Authoritative, idempotent reconciliation for a server-side consultation order draft
 * (`public.consultation_order_drafts`).
 *
 * Invariants:
 * 1. Never marks a draft 'fulfilled' without authoritative evidence:
 *    - Either BOTH a verified payment row in `public.payments` (status IN ('captured', 'paid'),
 *      item_type = 'consultation', currency = 'INR', exact paise match) AND a confirmed booking
 *      row in `public.bookings` (matching order_id, payment_id, and total_amount) already exist, OR
 *    - An authoritative captured INR payment on Razorpay (`orders.fetch`, `orders.fetchPayments`,
 *      `payments.fetch`) matching the authoritative product catalog paise price is verified and
 *      atomically fulfilled via `fulfillConsultationPayment()`.
 * 2. Never marks a draft 'expired' without authoritative evidence:
 *    - Requires zero matching payment/booking in the database, AND
 *    - Authoritative Razorpay `orders.fetch` and `orders.fetchPayments` must both succeed and
 *      confirm the order is not 'paid' and has ZERO 'captured' or 'authorized' (in-flight) payments, AND
 *    - Draft age (`nowMs - Date.parse(draft.created_at)`) must be >= `minExpiryAgeMs` (default 24 hours).
 * 3. Safe and idempotent across repeated invocations.
 *
 * @param {{ orderId?: string, minExpiryAgeMs?: number, nowMs?: number }} [params]
 */
export async function reconcileConsultationOrderDraft({
  orderId = "",
  minExpiryAgeMs = 24 * 60 * 60 * 1000,
  nowMs = Date.now()
} = {}) {
  const cleanOrderId = String(orderId || "").trim();
  if (!cleanOrderId) {
    return {
      success: false,
      retryable: false,
      code: "INVALID_ORDER_ID",
      error: "A valid razorpay_order_id is required for consultation draft reconciliation."
    };
  }

  const supabaseServer = getSupabaseServerClient();
  if (!supabaseServer) {
    return {
      success: false,
      retryable: true,
      code: "SERVICE_KEY_MISSING",
      error: "Supabase service-role client is unavailable."
    };
  }

  const { data: draftRecord, error: draftErr } = await supabaseServer
    .from("consultation_order_drafts")
    .select("*")
    .eq("razorpay_order_id", cleanOrderId)
    .maybeSingle();

  if (draftErr) {
    return {
      success: false,
      retryable: true,
      code: "DATABASE_UNAVAILABLE",
      error: draftErr.message || "Failed to query consultation_order_drafts."
    };
  }

  if (!draftRecord) {
    return {
      success: false,
      retryable: false,
      code: "CONSULTATION_DRAFT_NOT_FOUND",
      error: `No consultation_order_drafts row found for ${cleanOrderId}.`
    };
  }

  const currentStatus = String(draftRecord.status || "").trim().toLowerCase();
  if (currentStatus === "expired" || currentStatus === "cancelled") {
    return {
      success: true,
      alreadyReconciled: true,
      action: "noop_terminal",
      status: currentStatus,
      orderId: cleanOrderId
    };
  }

  const draftProductId = String(draftRecord.product_id || "").trim();
  if (!isValidUUID(draftProductId)) {
    return {
      success: false,
      retryable: false,
      code: "INVALID_PRODUCT_ID",
      error: "Consultation draft contains an invalid product_id."
    };
  }

  const { data: productRecord, error: productErr } = await supabaseServer
    .from("consultation_products")
    .select("*")
    .eq("id", draftProductId)
    .eq("active", true)
    .maybeSingle();

  if (productErr) {
    return {
      success: false,
      retryable: true,
      code: "DATABASE_UNAVAILABLE",
      error: productErr.message || "Failed to query consultation_products."
    };
  }

  if (!productRecord) {
    return {
      success: false,
      retryable: false,
      code: "PRODUCT_UNAVAILABLE",
      error: `Consultation product (${draftProductId}) is inactive or not found.`
    };
  }

  const basePaise = toPaiseStrict(productRecord.base_price);
  const gstRate = parseGstRateStrict(productRecord.gst_rate, 0.18);
  const catalogCurrency = String(productRecord.currency || "INR").trim().toUpperCase();
  if (!basePaise || gstRate === null || catalogCurrency !== "INR") {
    return {
      success: false,
      retryable: false,
      code: "INVALID_PRODUCT_PRICING",
      error: "Invalid consultation product pricing or GST rate configuration."
    };
  }
  const gstPaise = Math.round(basePaise * gstRate);
  const expectedAmountInPaise = basePaise + gstPaise;
  const draftAmountPaise = Number(draftRecord.amount_paise);

  if (
    !Number.isSafeInteger(expectedAmountInPaise) ||
    expectedAmountInPaise <= 0 ||
    !Number.isSafeInteger(draftAmountPaise) ||
    draftAmountPaise !== expectedAmountInPaise
  ) {
    return {
      success: false,
      retryable: false,
      code: "AMOUNT_MISMATCH",
      error: "Consultation draft amount_paise does not match authoritative consultation product price."
    };
  }

  // 1. Check authoritative database records (public.payments & public.bookings)
  const [payLookup, bkgLookup] = await Promise.all([
    supabaseServer
      .from("payments")
      .select("*")
      .eq("razorpay_order_id", cleanOrderId)
      .maybeSingle(),
    supabaseServer
      .from("bookings")
      .select("*")
      .eq("razorpay_order_id", cleanOrderId)
      .maybeSingle()
  ]);

  if (payLookup.error || bkgLookup.error) {
    return {
      success: false,
      retryable: true,
      code: "DATABASE_UNAVAILABLE",
      error: (payLookup.error || bkgLookup.error)?.message || "Failed to inspect payments/bookings during reconciliation."
    };
  }

  const existingPayment = payLookup.data || null;
  const existingBooking = bkgLookup.data || null;

  const hasVerifiedDbPayment = Boolean(
    existingPayment &&
      String(existingPayment.razorpay_order_id || "").trim() === cleanOrderId &&
      String(existingPayment.razorpay_payment_id || "").trim() !== "" &&
      String(existingPayment.item_type || "").trim().toLowerCase() === "consultation" &&
      String(existingPayment.currency || "").trim().toUpperCase() === "INR" &&
      ["captured", "paid"].includes(String(existingPayment.status || "").trim().toLowerCase()) &&
      toPaiseStrict(existingPayment.amount) === expectedAmountInPaise
  );

  const hasVerifiedDbBooking = Boolean(
    existingBooking &&
      String(existingBooking.razorpay_order_id || "").trim() === cleanOrderId &&
      String(existingBooking.payment_id || "").trim() !== "" &&
      ["confirmed", "reschedule_pending", "rescheduled", "completed"].includes(
        String(existingBooking.status || "").trim().toLowerCase()
      ) &&
      toPaiseStrict(existingBooking.total_amount ?? existingBooking.amount) === expectedAmountInPaise
  );

  if (
    hasVerifiedDbPayment &&
    hasVerifiedDbBooking &&
    String(existingPayment.razorpay_payment_id).trim() === String(existingBooking.payment_id).trim()
  ) {
    const verifiedPaymentId = String(existingPayment.razorpay_payment_id).trim();
    if (
      currentStatus === "fulfilled" &&
      String(draftRecord.razorpay_payment_id || "").trim() === verifiedPaymentId
    ) {
      return {
        success: true,
        alreadyReconciled: true,
        action: "noop_already_fulfilled",
        status: "fulfilled",
        orderId: cleanOrderId,
        paymentId: verifiedPaymentId
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    const syncRes = await syncConsultationDraftFulfilled(supabaseServer, {
      orderId: cleanOrderId,
      paymentId: verifiedPaymentId,
      nowIso,
      existingFulfilledAt: draftRecord.fulfilled_at || null
    });

    if (!syncRes.synced) {
      return {
        success: false,
        retryable: !syncRes.conflict,
        code: syncRes.conflict ? "DRAFT_SYNC_CONFLICT" : "DATABASE_UNAVAILABLE",
        error: syncRes.error || "Failed to update consultation_order_drafts status."
      };
    }

    return {
      success: true,
      alreadyReconciled: Boolean(syncRes.alreadySynced),
      action: syncRes.alreadySynced ? "noop_already_fulfilled" : "synchronized_fulfilled_from_db",
      status: "fulfilled",
      orderId: cleanOrderId,
      paymentId: verifiedPaymentId
    };
  }

  // 2. Query authoritative Razorpay gateway before fulfilling or expiring
  const razorpay = getRazorpayClient();
  if (!razorpay || typeof razorpay.orders?.fetch !== "function" || typeof razorpay.orders?.fetchPayments !== "function") {
    return {
      success: false,
      retryable: true,
      code: "GATEWAY_UNAVAILABLE",
      error: "Razorpay client is unavailable for authoritative reconciliation."
    };
  }

  let gatewayOrder;
  let orderPaymentsResp;
  try {
    [gatewayOrder, orderPaymentsResp] = await Promise.all([
      razorpay.orders.fetch(cleanOrderId),
      razorpay.orders.fetchPayments(cleanOrderId)
    ]);
  } catch (gwErr) {
    return {
      success: false,
      retryable: true,
      code: "GATEWAY_FETCH_FAILED",
      error: gwErr?.message || "Transient failure fetching order/payments from Razorpay during reconciliation."
    };
  }

  if (!gatewayOrder || String(gatewayOrder.id || "").trim() !== cleanOrderId) {
    return {
      success: false,
      retryable: true,
      code: "GATEWAY_FETCH_FAILED",
      error: "Authoritative order could not be verified on Razorpay."
    };
  }

  const paymentItems = Array.isArray(orderPaymentsResp?.items)
    ? orderPaymentsResp.items
    : Array.isArray(orderPaymentsResp)
    ? orderPaymentsResp
    : [];

  const capturedCandidate = paymentItems.find(
    (p) =>
      p &&
      typeof p.id === "string" &&
      p.id.trim() !== "" &&
      String(p.status || "").trim().toLowerCase() === "captured" &&
      (!p.order_id || String(p.order_id).trim() === cleanOrderId) &&
      Number(p.amount) === expectedAmountInPaise
  );

  if (capturedCandidate) {
    let authoritativePayment = capturedCandidate;
    if (typeof razorpay.payments?.fetch === "function") {
      try {
        authoritativePayment = await razorpay.payments.fetch(String(capturedCandidate.id).trim());
      } catch (payFetchErr) {
        return {
          success: false,
          retryable: true,
          code: "GATEWAY_FETCH_FAILED",
          error: payFetchErr?.message || "Failed to fetch captured payment entity during reconciliation."
        };
      }
    }

    if (
      !authoritativePayment ||
      String(authoritativePayment.status || "").trim().toLowerCase() !== "captured" ||
      String(authoritativePayment.order_id || "").trim() !== cleanOrderId ||
      String(authoritativePayment.currency || "").trim().toUpperCase() !== "INR" ||
      Number(authoritativePayment.amount) !== expectedAmountInPaise ||
      Number(gatewayOrder.amount) !== expectedAmountInPaise
    ) {
      return {
        success: false,
        retryable: false,
        code: "GATEWAY_INVARIANT_MISMATCH",
        error: "Gateway payment failed authoritative status/order/currency/amount validation."
      };
    }

    const cleanPaymentId = String(authoritativePayment.id).trim();
    const fulfillment = await fulfillConsultationPayment({
      userId: draftRecord.user_id || null,
      bookingDetails: {
        customerName: draftRecord.customer_name,
        customerEmail: draftRecord.customer_email,
        customerPhone: draftRecord.customer_phone || "",
        businessName: draftRecord.business_name || "",
        website: draftRecord.website || "",
        linkedin: draftRecord.linkedin || "",
        primaryChallenge: draftRecord.primary_challenge || "",
        desiredOutcome: draftRecord.desired_outcome || "",
        date: draftRecord.booking_date,
        time: draftRecord.booking_time
      },
      orderId: cleanOrderId,
      paymentId: cleanPaymentId,
      productId: productRecord.id,
      amount: expectedAmountInPaise / 100,
      currency: "INR"
    });

    if (!fulfillment.fulfilled) {
      return {
        success: false,
        retryable: Boolean(fulfillment.retryable),
        code: fulfillment.code || "FULFILLMENT_FAILED",
        error: fulfillment.error || "Consultation fulfillment failed during reconciliation."
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    const syncRes = await syncConsultationDraftFulfilled(supabaseServer, {
      orderId: cleanOrderId,
      paymentId: cleanPaymentId,
      nowIso,
      existingFulfilledAt: draftRecord.fulfilled_at || null
    });

    return {
      success: true,
      alreadyReconciled: Boolean(fulfillment.already_fulfilled),
      action: "fulfilled_from_gateway",
      status: "fulfilled",
      draftSynced: Boolean(syncRes.synced),
      ...(syncRes.error ? { draftSyncError: syncRes.error } : {}),
      orderId: cleanOrderId,
      paymentId: cleanPaymentId
    };
  }

  // 3. Check if any payment is in-flight ('authorized' / 'created') or order is marked 'paid' on gateway
  const hasInFlightPayment = paymentItems.some((p) =>
    ["captured", "authorized"].includes(String(p?.status || "").trim().toLowerCase())
  );
  const gatewayOrderStatus = String(gatewayOrder.status || "").trim().toLowerCase();

  if (hasInFlightPayment || gatewayOrderStatus === "paid" || existingPayment || existingBooking) {
    return {
      success: true,
      alreadyReconciled: false,
      action: "still_pending_in_flight",
      status: currentStatus || "pending",
      orderId: cleanOrderId
    };
  }

  // 4. Only mark 'expired' if authoritative gateway confirms unpaid/no-in-flight AND draft age >= minExpiryAgeMs
  const createdAtMs = draftRecord.created_at ? Date.parse(draftRecord.created_at) : NaN;
  const draftAgeMs = Number.isFinite(createdAtMs) ? nowMs - createdAtMs : 0;

  if (draftAgeMs >= minExpiryAgeMs) {
    const nowIso = new Date(nowMs).toISOString();
    const { data: expiredRows, error: expErr } = await supabaseServer
      .from("consultation_order_drafts")
      .update({
        status: "expired",
        updated_at: nowIso
      })
      .eq("razorpay_order_id", cleanOrderId)
      .eq("status", "pending")
      .select("razorpay_order_id, status");

    if (expErr) {
      return {
        success: false,
        retryable: true,
        code: "DATABASE_UNAVAILABLE",
        error: expErr.message || "Failed to update expired status on consultation_order_drafts."
      };
    }

    const affectedRows = Array.isArray(expiredRows)
      ? expiredRows.length
      : expiredRows
      ? 1
      : 0;
    if (affectedRows === 0) {
      const { data: refreshed } = await supabaseServer
        .from("consultation_order_drafts")
        .select("status")
        .eq("razorpay_order_id", cleanOrderId)
        .maybeSingle();
      const refreshedStatus = String(refreshed?.status || currentStatus || "pending").trim().toLowerCase();
      return {
        success: true,
        alreadyReconciled: true,
        action: refreshedStatus === "fulfilled" ? "noop_already_fulfilled" : "noop_terminal",
        status: refreshedStatus,
        orderId: cleanOrderId
      };
    }

    return {
      success: true,
      alreadyReconciled: false,
      action: "marked_expired",
      status: "expired",
      orderId: cleanOrderId
    };
  }

  return {
    success: true,
    alreadyReconciled: false,
    action: "still_pending",
    status: currentStatus || "pending",
    orderId: cleanOrderId
  };
}

/**
 * Calculates authoritative product price based on pricing model (fixed, discounted, pwyw).
 */
export function calculateAuthoritativeProductPrice(product, customPrice = null) {
  if (!product) return { price: 0, model: "fixed" };
  const model = String(product.pricing_model || "fixed").trim().toLowerCase();
  const basePrice = Number(product.price) || 0;
  const offerPrice = product.offer_price != null ? Number(product.offer_price) : null;
  const offerExpiresAt = product.offer_expires_at ? new Date(product.offer_expires_at).getTime() : null;
  const isOfferActive = offerPrice != null && offerPrice >= 0 && (!offerExpiresAt || Date.now() <= offerExpiresAt);

  if (model === "pwyw") {
    const minPrice = Number(product.min_price) || 1;
    const suggestedPrice = Number(product.suggested_price) || basePrice || minPrice;
    const cleanCustom = customPrice != null ? Number(customPrice) : null;
    const effective = cleanCustom != null && Number.isFinite(cleanCustom) && cleanCustom >= minPrice ? cleanCustom : suggestedPrice;
    return {
      price: effective,
      model: "pwyw",
      minPrice,
      suggestedPrice
    };
  }

  if (model === "discounted" && isOfferActive) {
    return {
      price: offerPrice,
      model: "discounted",
      originalPrice: basePrice,
      discountPercentage: basePrice > 0 ? Math.round(((basePrice - offerPrice) / basePrice) * 100) : 0
    };
  }

  return {
    price: basePrice,
    model: "fixed"
  };
}

/**
 * Validates and calculates discount for a coupon code.
 */
export async function validateAndApplyCoupon({
  dbClient,
  couponCode,
  subtotal,
  productId,
  userId
}) {
  const cleanCode = String(couponCode || "").trim().toUpperCase();
  if (!cleanCode || !dbClient) {
    return { valid: false, discount: 0, error: "Invalid coupon code." };
  }

  try {
    const { data: coupon, error } = await dbClient
      .from("coupons")
      .select("*")
      .eq("code", cleanCode)
      .eq("status", "active")
      .maybeSingle();

    if (error || !coupon) {
      return { valid: false, discount: 0, error: "Coupon code not found or inactive." };
    }

    // Check expiry
    if (coupon.expiry_date && Date.now() > new Date(coupon.expiry_date).getTime()) {
      return { valid: false, discount: 0, error: "Coupon has expired." };
    }
    if (coupon.start_date && Date.now() < new Date(coupon.start_date).getTime()) {
      return { valid: false, discount: 0, error: "Coupon is not yet active." };
    }

    // Check min order amount
    const minOrder = Number(coupon.min_order_amount) || 0;
    if (subtotal < minOrder) {
      return { valid: false, discount: 0, error: `Minimum order amount of ₹${minOrder} required for this coupon.` };
    }

    // Check applicable products
    const applicable = Array.isArray(coupon.applicable_products) ? coupon.applicable_products : [];
    if (applicable.length > 0 && productId && !applicable.includes(String(productId))) {
      return { valid: false, discount: 0, error: "This coupon is not valid for the selected product." };
    }

    // Check total redemption limit
    if (coupon.total_redemption_limit != null && (Number(coupon.redemption_count) || 0) >= coupon.total_redemption_limit) {
      return { valid: false, discount: 0, error: "Coupon redemption limit has been reached." };
    }

    // Check per-customer limit
    if (userId && coupon.per_customer_limit != null) {
      const { count } = await dbClient
        .from("coupon_redemptions")
        .select("id", { count: "exact", head: true })
        .eq("coupon_id", coupon.id)
        .eq("user_id", userId);

      if ((count || 0) >= coupon.per_customer_limit) {
        return { valid: false, discount: 0, error: "You have already reached the redemption limit for this coupon." };
      }
    }

    // Calculate discount amount
    let discount = 0;
    const discountValue = Number(coupon.discount_value) || 0;
    if (coupon.discount_type === "percentage") {
      discount = (subtotal * discountValue) / 100;
    } else {
      discount = discountValue;
    }

    if (coupon.max_discount != null && discount > Number(coupon.max_discount)) {
      discount = Number(coupon.max_discount);
    }

    if (discount > subtotal) {
      discount = subtotal;
    }

    return {
      valid: true,
      couponId: coupon.id,
      code: coupon.code,
      discountType: coupon.discount_type,
      discountValue: coupon.discount_value,
      discountAmount: Math.round(discount * 100) / 100
    };
  } catch (err) {
    console.error("[Coupon Validation] Error:", err);
    return { valid: false, discount: 0, error: "Failed to validate coupon." };
  }
}


