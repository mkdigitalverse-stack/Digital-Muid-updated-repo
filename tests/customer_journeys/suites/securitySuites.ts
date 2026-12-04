import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  createJourneyHarness,
  makeRequest,
  signWebhookHmac,
  SEED_IDS,
  TestResult
} from "../harness/journeyHarness.js";
import { generateGuestResourceToken } from "../../../server/resourceToken.js";

export async function runSecurityTests(): Promise<TestResult[]> {
  const results: TestResult[] = [];
  const harness = createJourneyHarness();
  const { app, state, razorpayOrders, razorpayPayments } = harness;

  // =========================================================================
  // TEST SEC-01: Invalid Razorpay Webhook Signature Rejection
  // =========================================================================
  try {
    const orderId = "order_wh_sec01_forged";
    const paymentId = "pay_wh_sec01_forged";
    razorpayOrders[orderId] = {
      id: orderId,
      amount: 499900,
      currency: "INR",
      status: "paid",
      notes: { itemType: "course", courseId: SEED_IDS.PAID_COURSE_ID, userId: SEED_IDS.STUDENT_USER_ID }
    };
    razorpayPayments[paymentId] = {
      id: paymentId,
      order_id: orderId,
      amount: 499900,
      currency: "INR",
      status: "captured"
    };

    const initialPaymentsCount = state.payments.length;
    const initialEnrollmentsCount = state.course_enrollments.length;

    const rawBody = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            order_id: orderId,
            amount: 499900,
            currency: "INR",
            status: "captured",
            notes: { itemType: "course", courseId: SEED_IDS.PAID_COURSE_ID, userId: SEED_IDS.STUDENT_USER_ID }
          }
        }
      }
    });

    const forgedSignature = "0000000000000000000000000000000000000000000000000000000000000000";

    const res = await makeRequest(app, "POST", "/api/payments/webhook", {
      headers: {
        "x-razorpay-signature": forgedSignature
      },
      rawBody
    });

    assert.equal(res.status, 400, `Expected HTTP 400, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /invalid webhook signature/i);
    assert.equal(state.payments.length, initialPaymentsCount, "Zero payment records must be created for forged webhook");
    assert.equal(state.course_enrollments.length, initialEnrollmentsCount, "Zero course enrollments must be created for forged webhook");

    results.push({
      testId: "SEC-01",
      journey: "Security: Webhook Integrity & Nonce Enforcement",
      scenario: "Invalid Razorpay webhook signature sent to actual webhook HTTP route",
      actualFunction: "POST /api/payments/webhook",
      expectedResult: "HTTP 400 rejection and zero fulfillment records in database",
      actualResult: `HTTP ${res.status} rejected forged signature ("${res.body.error}") with 0 enrollments created`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "SEC-01",
      journey: "Security: Webhook Integrity & Nonce Enforcement",
      scenario: "Invalid Razorpay webhook signature sent to actual webhook HTTP route",
      actualFunction: "POST /api/payments/webhook",
      expectedResult: "HTTP 400 rejection and zero fulfillment records in database",
      actualResult: "Forged webhook signature was not rejected with HTTP 400",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // =========================================================================
  // TEST SEC-02: Expired Guest Resource Access Token Rejection
  // =========================================================================
  try {
    const expiredOrderId = "order_guest_expired_001";
    const expiredPaymentId = "pay_guest_expired_001";

    state.payments.push({
      id: crypto.randomUUID(),
      razorpay_payment_id: expiredPaymentId,
      razorpay_order_id: expiredOrderId,
      item_id: SEED_IDS.PAID_RESOURCE_ID,
      item_type: "resource",
      user_id: null,
      amount: 129,
      currency: "INR",
      status: "captured",
      invoice_number: "DM/26-27/8888"
    });

    state.resource_purchases.push({
      id: crypto.randomUUID(),
      razorpay_payment_id: expiredPaymentId,
      razorpay_order_id: expiredOrderId,
      resource_id: SEED_IDS.PAID_RESOURCE_ID,
      user_id: null,
      amount: 129,
      currency: "INR",
      status: "active",
      customer_email: SEED_IDS.GUEST_USER_EMAIL,
      invoice_number: "DM/26-27/8888"
    });

    // Mint token with timestamp 35 days in past (exceeds 30-day token lifetime)
    const thirtyFiveDaysAgo = Date.now() - 35 * 24 * 60 * 60 * 1000;
    const expiredGuestToken = generateGuestResourceToken({
      paymentId: expiredPaymentId,
      orderId: expiredOrderId,
      resourceId: SEED_IDS.PAID_RESOURCE_ID,
      email: SEED_IDS.GUEST_USER_EMAIL,
      phone: "",
      nowMs: thirtyFiveDaysAgo
    });

    const res = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      headers: {
        "x-resource-access-token": expiredGuestToken
      },
      body: {
        resourceId: SEED_IDS.PAID_RESOURCE_ID,
        orderId: expiredOrderId,
        paymentId: expiredPaymentId,
        email: SEED_IDS.GUEST_USER_EMAIL
      }
    });

    assert.equal(res.status, 403, `Expected HTTP 403, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /unauthorized|forbidden|expired/i);

    results.push({
      testId: "SEC-02",
      journey: "Security: Guest Token Lifecycle & Expiration",
      scenario: "Expired guest resource access token rejected on download endpoint",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "HTTP 403 Forbidden rejection when token exp timestamp has elapsed",
      actualResult: `HTTP ${res.status} forbidden rejection ("${res.body.error}")`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "SEC-02",
      journey: "Security: Guest Token Lifecycle & Expiration",
      scenario: "Expired guest resource access token rejected on download endpoint",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "HTTP 403 Forbidden rejection when token exp timestamp has elapsed",
      actualResult: "Expired guest token was not rejected with HTTP 403",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // =========================================================================
  // TEST SEC-03: Missing and Malformed Guest Access Tokens
  // =========================================================================
  try {
    const guestOrderId = "order_guest_tok_002";
    const guestPaymentId = "pay_guest_tok_002";

    state.payments.push({
      id: crypto.randomUUID(),
      razorpay_payment_id: guestPaymentId,
      razorpay_order_id: guestOrderId,
      item_id: SEED_IDS.PAID_RESOURCE_ID,
      item_type: "resource",
      user_id: null,
      amount: 129,
      currency: "INR",
      status: "captured",
      invoice_number: "DM/26-27/8889"
    });

    state.resource_purchases.push({
      id: crypto.randomUUID(),
      razorpay_payment_id: guestPaymentId,
      razorpay_order_id: guestOrderId,
      resource_id: SEED_IDS.PAID_RESOURCE_ID,
      user_id: null,
      amount: 129,
      currency: "INR",
      status: "active",
      customer_email: SEED_IDS.GUEST_USER_EMAIL,
      invoice_number: "DM/26-27/8889"
    });

    // 1. Missing token
    const resMissing = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      body: {
        resourceId: SEED_IDS.PAID_RESOURCE_ID,
        orderId: guestOrderId,
        paymentId: guestPaymentId,
        email: SEED_IDS.GUEST_USER_EMAIL
      }
    });

    assert.equal(resMissing.status, 403, `Expected HTTP 403 for missing token, got ${resMissing.status}`);
    assert.equal(resMissing.body.success, false);

    // 2. Malformed token (garbage signature)
    const resMalformed = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      headers: {
        "x-resource-access-token": "badpayload.badsignature12345"
      },
      body: {
        resourceId: SEED_IDS.PAID_RESOURCE_ID,
        orderId: guestOrderId,
        paymentId: guestPaymentId,
        email: SEED_IDS.GUEST_USER_EMAIL
      }
    });

    assert.equal(resMalformed.status, 403, `Expected HTTP 403 for malformed token, got ${resMalformed.status}`);
    assert.equal(resMalformed.body.success, false);

    results.push({
      testId: "SEC-03",
      journey: "Security: Guest Token Validation & Tamper Resistance",
      scenario: "Missing and malformed guest access tokens rejected with HTTP 403",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "HTTP 403 Forbidden rejection for missing or malformed tokens",
      actualResult: `HTTP 403 correctly returned for both missing and malformed tokens`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "SEC-03",
      journey: "Security: Guest Token Validation & Tamper Resistance",
      scenario: "Missing and malformed guest access tokens rejected with HTTP 403",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "HTTP 403 Forbidden rejection for missing or malformed tokens",
      actualResult: "Missing/malformed guest token test failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // =========================================================================
  // TEST SEC-04: Duplicate Webhook Delivery After Already Fulfilled Payment
  // =========================================================================
  try {
    const dupOrderId = "order_wh_dup_001";
    const dupPaymentId = "pay_wh_dup_001";

    razorpayOrders[dupOrderId] = {
      id: dupOrderId,
      amount: 499900,
      currency: "INR",
      status: "paid",
      notes: { itemType: "course", courseId: SEED_IDS.PAID_COURSE_ID, userId: SEED_IDS.STUDENT_USER_ID }
    };
    razorpayPayments[dupPaymentId] = {
      id: dupPaymentId,
      order_id: dupOrderId,
      amount: 499900,
      currency: "INR",
      status: "captured"
    };

    const webhookBody = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: dupPaymentId,
            order_id: dupOrderId,
            amount: 499900,
            currency: "INR",
            status: "captured",
            notes: { itemType: "course", courseId: SEED_IDS.PAID_COURSE_ID, userId: SEED_IDS.STUDENT_USER_ID }
          }
        }
      }
    });

    const authenticSignature = signWebhookHmac(webhookBody);

    // Initial delivery: fulfills payment
    const resInitial = await makeRequest(app, "POST", "/api/payments/webhook", {
      headers: {
        "x-razorpay-signature": authenticSignature
      },
      rawBody: webhookBody
    });

    assert.equal(resInitial.status, 200, "Initial webhook must succeed with HTTP 200");
    const paymentCountAfterInitial = state.payments.length;
    const enrollmentCountAfterInitial = state.course_enrollments.length;
    const initialPayment = state.payments.find((p) => p.razorpay_payment_id === dupPaymentId);
    assert.ok(initialPayment, "Initial payment record must exist");
    const initialInvoiceNumber = initialPayment.invoice_number;

    // Duplicate redelivery: must acknowledge without duplicate entitlement or invoice
    const resDuplicate = await makeRequest(app, "POST", "/api/payments/webhook", {
      headers: {
        "x-razorpay-signature": authenticSignature
      },
      rawBody: webhookBody
    });

    assert.equal(resDuplicate.status, 200, "Duplicate webhook must be acknowledged with HTTP 200");
    assert.equal(
      state.payments.length,
      paymentCountAfterInitial,
      "Duplicate webhook delivery must not create extra payment record"
    );
    assert.equal(
      state.course_enrollments.length,
      enrollmentCountAfterInitial,
      "Duplicate webhook delivery must not create extra enrollment record"
    );

    const reCheckedPayment = state.payments.find((p) => p.razorpay_payment_id === dupPaymentId);
    assert.equal(
      reCheckedPayment?.invoice_number,
      initialInvoiceNumber,
      "Invoice number must remain stable without duplicate invoice issuance"
    );

    results.push({
      testId: "SEC-04",
      journey: "Security: Idempotent Webhook Re-delivery & Ledger Stability",
      scenario: "Duplicate webhook after an already fulfilled payment creates no duplicate records",
      actualFunction: "POST /api/payments/webhook",
      expectedResult: "HTTP 200 acknowledgment with zero additional payments, enrollments, or invoices",
      actualResult: `HTTP 200 acknowledged duplicate; payments (${state.payments.length}) & enrollments (${state.course_enrollments.length}) unchanged`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "SEC-04",
      journey: "Security: Idempotent Webhook Re-delivery & Ledger Stability",
      scenario: "Duplicate webhook after an already fulfilled payment creates no duplicate records",
      actualFunction: "POST /api/payments/webhook",
      expectedResult: "HTTP 200 acknowledgment with zero additional payments, enrollments, or invoices",
      actualResult: "Duplicate webhook caused ledger inconsistency or failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // =========================================================================
  // TEST SEC-05: Unpublished Resource Download & Purchase Rejection
  // =========================================================================
  try {
    const draftResourceId = "d0000000-0000-4000-8000-000000000099";
    state.resources.push({
      id: draftResourceId,
      title: "Unreleased Growth Playbook (Internal Draft)",
      slug: "unreleased-growth-playbook-draft",
      status: "draft",
      access_type: "paid",
      type: "paid",
      is_free: false,
      price: 499.0,
      currency: "INR",
      download_count: 0,
      storage_path: "resources/draft_playbook.pdf",
      download_url: "https://storage.digitalmuid.test/resources/draft_playbook.pdf"
    });

    // 1. Direct download attempt must be rejected with HTTP 403
    const resDownload = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      body: {
        resourceId: draftResourceId
      }
    });

    assert.equal(resDownload.status, 403, `Expected HTTP 403 for draft download, got ${resDownload.status}`);
    assert.equal(resDownload.body.success, false);

    // 2. Order creation attempt for draft resource must be rejected with HTTP 400
    const resOrder = await makeRequest(app, "POST", "/api/payments/create-resource-order", {
      body: {
        resourceId: draftResourceId,
        customerDetails: {
          name: "Test Visitor",
          email: "visitor@test.com",
          phone: "+919876543210"
        }
      }
    });

    assert.equal(resOrder.status, 400, `Expected HTTP 400 for draft resource order, got ${resOrder.status}`);
    assert.equal(resOrder.body.success, false);
    assert.match(resOrder.body.error, /not published and cannot be purchased|not currently available/i);

    results.push({
      testId: "SEC-05",
      journey: "Security: Unpublished Resource Protection",
      scenario: "Unpublished resource download and checkout attempts cleanly rejected",
      actualFunction: "POST /api/payments/get-resource-download-url & create-resource-order",
      expectedResult: "Download rejected with HTTP 403 and checkout rejected with HTTP 400",
      actualResult: `Download returned HTTP ${resDownload.status} (403) and order creation returned HTTP ${resOrder.status} (400)`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "SEC-05",
      journey: "Security: Unpublished Resource Protection",
      scenario: "Unpublished resource download and checkout attempts cleanly rejected",
      actualFunction: "POST /api/payments/get-resource-download-url & create-resource-order",
      expectedResult: "Download rejected with HTTP 403 and checkout rejected with HTTP 400",
      actualResult: "Draft resource access was not rejected",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  return results;
}
