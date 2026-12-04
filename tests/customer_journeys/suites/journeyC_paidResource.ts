import assert from "node:assert/strict";
import {
  createJourneyHarness,
  makeRequest,
  signPaymentHmac,
  signWebhookHmac,
  SEED_IDS,
  TestResult
} from "../harness/journeyHarness.js";

export async function runJourneyCTests(): Promise<TestResult[]> {
  const results: TestResult[] = [];
  const harness = createJourneyHarness();
  const { app, state, razorpayOrders, razorpayPayments } = harness;

  const orderId = "order_res_single_001";
  const paymentId = "pay_res_single_001";
  let guestAccessToken = "";

  // TEST C1: Initiate Single Paid Resource Order
  try {
    const res = await makeRequest(app, "POST", "/api/payments/create-resource-order", {
      body: {
        resourceId: SEED_IDS.PAID_RESOURCE_ID,
        customerDetails: {
          email: "single.buyer@digitalmuid.test",
          name: "Single Buyer",
          phone: "+919876543230"
        }
      }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.ok(res.body.orderId, "Must generate orderId");
    assert.equal(res.body.amount, 12900, "Must match 12900 paise (129 INR)");
    assert.equal(res.body.currency, "INR");

    results.push({
      testId: "JOURNEY-C-01",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Initiate single paid resource checkout order",
      actualFunction: "POST /api/payments/create-resource-order",
      expectedResult: "Order created with authoritative paise (12900 INR)",
      actualResult: `Order created: ${res.body.orderId} (paise: ${res.body.amount})`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-C-01",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Initiate single paid resource checkout order",
      actualFunction: "POST /api/payments/create-resource-order",
      expectedResult: "Order created with authoritative paise (12900 INR)",
      actualResult: "Failed to create single resource order",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST C2: Verify Payment & Fulfill Resource
  try {
    razorpayOrders[orderId] = {
      id: orderId,
      amount: 12900,
      currency: "INR",
      status: "paid",
      notes: {
        itemType: "resource",
        resourceId: SEED_IDS.PAID_RESOURCE_ID,
        customerEmail: "single.buyer@digitalmuid.test",
        customerName: "Single Buyer"
      }
    };
    razorpayPayments[paymentId] = {
      id: paymentId,
      order_id: orderId,
      amount: 12900,
      currency: "INR",
      status: "captured",
      email: "single.buyer@digitalmuid.test"
    };

    const signature = signPaymentHmac(orderId, paymentId);

    const res = await makeRequest(app, "POST", "/api/payments/verify-resource-payment", {
      body: {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signature,
        resourceId: SEED_IDS.PAID_RESOURCE_ID,
        customerDetails: {
          email: "single.buyer@digitalmuid.test",
          name: "Single Buyer",
          phone: "+919876543230"
        }
      }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, true);
    assert.ok(res.body.resourceAccessToken, "Must return signed guest resourceAccessToken");
    guestAccessToken = res.body.resourceAccessToken;

    const purchase = state.resource_purchases.find((p) => p.razorpay_payment_id === paymentId);
    assert.ok(purchase, "Purchase must be saved in state.resource_purchases");
    assert.equal(purchase.status, "active");

    results.push({
      testId: "JOURNEY-C-02",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Verify payment with authentic signature and mint guest token",
      actualFunction: "POST /api/payments/verify-resource-payment",
      expectedResult: "Payment verified, atomic fulfillment executed, guest token issued",
      actualResult: `Purchase fulfilled, guest access token minted`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-C-02",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Verify payment with authentic signature and mint guest token",
      actualFunction: "POST /api/payments/verify-resource-payment",
      expectedResult: "Payment verified, atomic fulfillment executed, guest token issued",
      actualResult: "Resource verification/fulfillment failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST C3: Download Resource via Valid Guest Token
  try {
    assert.ok(guestAccessToken, "Requires guestAccessToken from C2");
    const res = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      headers: {
        "x-resource-access-token": guestAccessToken
      },
      body: {
        resourceId: SEED_IDS.PAID_RESOURCE_ID,
        orderId,
        paymentId,
        email: "single.buyer@digitalmuid.test"
      }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, true);
    assert.ok(res.body.downloadUrl, "Must return download URL");

    results.push({
      testId: "JOURNEY-C-03",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Download single paid resource using cryptographically signed guest token",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "Secure storage download URL issued for verified guest",
      actualResult: `Download URL successfully returned (${res.body.downloadUrl})`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-C-03",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Download single paid resource using cryptographically signed guest token",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "Secure storage download URL issued for verified guest",
      actualResult: "Download request failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST C4 [Security]: Reject Token Tampering or Cross-Resource Hijacking
  try {
    // Attempting to use the single resource token on the bundle resource ID
    const res = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      headers: {
        "x-resource-access-token": guestAccessToken
      },
      body: {
        resourceId: SEED_IDS.BUNDLE_RESOURCE_ID, // Cross-resource attempt!
        orderId,
        paymentId,
        email: "single.buyer@digitalmuid.test"
      }
    });

    assert.equal(res.status, 403, `Expected HTTP 403 Forbidden on cross-resource tamper, got ${res.status}`);

    results.push({
      testId: "JOURNEY-C-04",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Security: Reject cross-resource token hijacking attempt",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "HTTP 403 Forbidden with zero unauthorized asset access",
      actualResult: `HTTP ${res.status} correctly rejected mismatched resourceId`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-C-04",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Security: Reject cross-resource token hijacking attempt",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "HTTP 403 Forbidden with zero unauthorized asset access",
      actualResult: "Cross-resource hijacking was not rejected as expected",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST C5 [Security]: Reject Amount Mismatch
  try {
    const mismatchOrderId = "order_mismatch_001";
    const mismatchPaymentId = "pay_mismatch_001";
    // Gateway order had 9900 paise instead of authoritative 12900 paise
    razorpayOrders[mismatchOrderId] = {
      id: mismatchOrderId,
      amount: 9900,
      currency: "INR",
      status: "paid",
      notes: { itemType: "resource", resourceId: SEED_IDS.PAID_RESOURCE_ID }
    };
    razorpayPayments[mismatchPaymentId] = {
      id: mismatchPaymentId,
      order_id: mismatchOrderId,
      amount: 9900,
      currency: "INR",
      status: "captured"
    };

    const signature = signPaymentHmac(mismatchOrderId, mismatchPaymentId);

    const res = await makeRequest(app, "POST", "/api/payments/verify-resource-payment", {
      body: {
        razorpay_order_id: mismatchOrderId,
        razorpay_payment_id: mismatchPaymentId,
        razorpay_signature: signature,
        resourceId: SEED_IDS.PAID_RESOURCE_ID,
        customerDetails: {
          email: "mismatch@test.com",
          name: "Mismatch Buyer"
        }
      }
    });

    assert.equal(res.status, 400, "Amount mismatch must return HTTP 400");
    assert.equal(res.body.verified, false);

    results.push({
      testId: "JOURNEY-C-05",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Security: Reject payment amount mismatch against catalog price",
      actualFunction: "POST /api/payments/verify-resource-payment",
      expectedResult: "HTTP 400 rejection when paid amount does not match catalog",
      actualResult: `HTTP ${res.status} rejected amount mismatch (9900 vs 12900 paise)`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-C-05",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Security: Reject payment amount mismatch against catalog price",
      actualFunction: "POST /api/payments/verify-resource-payment",
      expectedResult: "HTTP 400 rejection when paid amount does not match catalog",
      actualResult: "Amount mismatch was not rejected",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST C6 [Idempotency]: Duplicate Webhook Delivery
  try {
    const rawWebhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            order_id: orderId,
            amount: 12900,
            currency: "INR",
            status: "captured",
            notes: {
              itemType: "resource",
              resourceId: SEED_IDS.PAID_RESOURCE_ID,
              email: "single.buyer@digitalmuid.test"
            }
          }
        }
      }
    });

    const signature = signWebhookHmac(rawWebhookPayload);
    const res = await makeRequest(app, "POST", "/api/payments/webhook", {
      headers: {
        "x-razorpay-signature": signature,
        "content-type": "application/json"
      },
      rawBody: rawWebhookPayload
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.acknowledged, true);

    const purchases = state.resource_purchases.filter((p) => p.razorpay_payment_id === paymentId);
    assert.equal(purchases.length, 1, "Exactly 1 purchase record must exist after duplicate webhook");

    results.push({
      testId: "JOURNEY-C-06",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Idempotency: Re-deliver payment.captured webhook for fulfilled resource",
      actualFunction: "POST /api/payments/webhook",
      expectedResult: "HTTP 200 acknowledgement with zero duplicate records",
      actualResult: `HTTP 200 acknowledged, purchase count remains exactly 1`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-C-06",
      journey: "C: Paid Resource Purchase and Download",
      scenario: "Idempotency: Re-deliver payment.captured webhook for fulfilled resource",
      actualFunction: "POST /api/payments/webhook",
      expectedResult: "HTTP 200 acknowledgement with zero duplicate records",
      actualResult: "Duplicate webhook delivery failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  return results;
}
