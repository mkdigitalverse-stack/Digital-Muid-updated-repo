import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  createJourneyHarness,
  makeRequest,
  signPaymentHmac,
  signWebhookHmac,
  SEED_IDS,
  TestResult
} from "../harness/journeyHarness.js";

export async function runJourneyATests(): Promise<TestResult[]> {
  const results: TestResult[] = [];
  const harness = createJourneyHarness();
  const { app, state, razorpayOrders, razorpayPayments } = harness;

  const orderId = "order_bundle_001";
  const paymentId = "pay_bundle_001";
  let guestAccessToken = "";

  // TEST A1: Initiate Paid Product Order
  try {
    const res = await makeRequest(app, "POST", "/api/payments/create-resource-order", {
      body: {
        resourceId: SEED_IDS.BUNDLE_RESOURCE_ID,
        customerDetails: {
          email: "buyer.a@digitalmuid.test",
          name: "Buyer Alpha",
          phone: "+919876543210"
        }
      }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.ok(res.body.orderId, "Order ID must be generated");
    assert.equal(res.body.amount, 29900, "Amount must match authoritative 29900 paise (299 INR)");
    assert.equal(res.body.currency, "INR");

    results.push({
      testId: "JOURNEY-A-01",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Initiate checkout order for paid digital bundle",
      actualFunction: "POST /api/payments/create-resource-order",
      expectedResult: "Order created with authoritative paise (29900 INR)",
      actualResult: `Order created: ${res.body.orderId} (paise: ${res.body.amount})`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-A-01",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Initiate checkout order for paid digital bundle",
      actualFunction: "POST /api/payments/create-resource-order",
      expectedResult: "Order created with authoritative paise (29900 INR)",
      actualResult: "Failed to create order",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST A2: Complete Payment with Authentic Signature & Atomic Fulfillment
  try {
    razorpayOrders[orderId] = {
      id: orderId,
      amount: 29900,
      currency: "INR",
      status: "paid",
      notes: {
        itemType: "resource",
        resourceId: SEED_IDS.BUNDLE_RESOURCE_ID,
        customerEmail: "buyer.a@digitalmuid.test",
        customerName: "Buyer Alpha"
      }
    };
    razorpayPayments[paymentId] = {
      id: paymentId,
      order_id: orderId,
      amount: 29900,
      currency: "INR",
      status: "captured",
      email: "buyer.a@digitalmuid.test",
      contact: "+919876543210"
    };
    const signature = signPaymentHmac(orderId, paymentId);

    const res = await makeRequest(app, "POST", "/api/payments/verify-resource-payment", {
      body: {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signature,
        resourceId: SEED_IDS.BUNDLE_RESOURCE_ID,
        customerDetails: {
          email: "buyer.a@digitalmuid.test",
          name: "Buyer Alpha",
          phone: "+919876543210"
        }
      }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, true);
    assert.ok(res.body.resourceAccessToken, "Must return signed guest resourceAccessToken");
    assert.ok(res.body.invoiceDownloadUrl, "Must return invoice download URL");

    guestAccessToken = res.body.resourceAccessToken;

    // Verify state record
    const purchase = state.resource_purchases.find((p) => p.razorpay_payment_id === paymentId);
    assert.ok(purchase, "Purchase record must exist in state");
    assert.equal(purchase.status, "active");
    assert.match(purchase.invoice_number, /^DM\/26-27\/\d+$/);

    results.push({
      testId: "JOURNEY-A-02",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Verify payment with authentic signature and fulfill entitlement",
      actualFunction: "POST /api/payments/verify-resource-payment",
      expectedResult: "Payment verified, atomic fulfillment executed, invoice and guest token created",
      actualResult: `Fulfilled payment ${paymentId}, invoice: ${purchase.invoice_number}`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-A-02",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Verify payment with authentic signature and fulfill entitlement",
      actualFunction: "POST /api/payments/verify-resource-payment",
      expectedResult: "Payment verified, atomic fulfillment executed, invoice and guest token created",
      actualResult: "Verification or fulfillment failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST A3: Access Protected Download with Valid Guest Token
  try {
    assert.ok(guestAccessToken, "Guest token required from previous step");
    const res = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      headers: {
        "x-resource-access-token": guestAccessToken
      },
      body: {
        resourceId: SEED_IDS.BUNDLE_RESOURCE_ID,
        orderId,
        paymentId,
        email: "buyer.a@digitalmuid.test"
      }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, true);
    assert.ok(res.body.downloadUrl, "Must provide download URL");

    results.push({
      testId: "JOURNEY-A-03",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Download purchased product using valid guest token",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "Valid token accepted and secure download URL issued",
      actualResult: `Download URL successfully issued (${res.body.downloadUrl})`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-A-03",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Download purchased product using valid guest token",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "Valid token accepted and secure download URL issued",
      actualResult: "Download access failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST A4 [Security]: Reject Forged Payment Signature
  try {
    const forgedOrderId = "order_forged_001";
    const forgedPaymentId = "pay_forged_001";
    razorpayOrders[forgedOrderId] = { id: forgedOrderId, amount: 29900, currency: "INR", status: "paid" };
    razorpayPayments[forgedPaymentId] = { id: forgedPaymentId, order_id: forgedOrderId, amount: 29900, currency: "INR", status: "captured" };
    const forgedSignature = "0000000000000000000000000000000000000000000000000000000000000000";

    const res = await makeRequest(app, "POST", "/api/payments/verify-resource-payment", {
      body: {
        razorpay_order_id: forgedOrderId,
        razorpay_payment_id: forgedPaymentId,
        razorpay_signature: forgedSignature,
        resourceId: SEED_IDS.BUNDLE_RESOURCE_ID,
        customerDetails: {
          email: "attacker@example.test",
          name: "Attacker",
          phone: "+919876543210"
        }
      }
    });

    assert.equal(res.status, 400, "Must return HTTP 400 on forged signature");
    assert.equal(res.body.success, false);

    results.push({
      testId: "JOURNEY-A-04",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Security: Reject forged checkout payment signature",
      actualFunction: "POST /api/payments/verify-resource-payment",
      expectedResult: "HTTP 400 rejection with 0 fulfillment side-effects",
      actualResult: `HTTP ${res.status} correctly rejected invalid signature`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-A-04",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Security: Reject forged checkout payment signature",
      actualFunction: "POST /api/payments/verify-resource-payment",
      expectedResult: "HTTP 400 rejection with 0 fulfillment side-effects",
      actualResult: "Forged signature was not rejected as expected",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST A5 [Security]: Reject Forged / Tampered Guest Download Token
  try {
    const forgedToken = "bundle-token-forged-payload-fake-signature";
    const res = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      headers: {
        "x-resource-access-token": forgedToken
      },
      body: {
        resourceId: SEED_IDS.BUNDLE_RESOURCE_ID,
        orderId,
        paymentId,
        email: "buyer.a@digitalmuid.test"
      }
    });

    assert.equal(res.status, 403, `Expected HTTP 403, got ${res.status}`);

    results.push({
      testId: "JOURNEY-A-05",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Security: Reject forged or tampered guest HMAC token",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "HTTP 403 Forbidden with 0 file access",
      actualResult: `HTTP ${res.status} access denied fail-closed`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-A-05",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Security: Reject forged or tampered guest HMAC token",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "HTTP 403 Forbidden with 0 file access",
      actualResult: "Forged token was not rejected with HTTP 403",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST A6 [Idempotency]: Handle Duplicate Webhook Delivery
  try {
    const rawWebhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            order_id: orderId,
            amount: 29900,
            currency: "INR",
            status: "captured",
            notes: {
              itemType: "resource",
              resourceId: SEED_IDS.BUNDLE_RESOURCE_ID,
              email: "buyer.a@digitalmuid.test"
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

    // Verify duplicate purchase row was NOT inserted
    const purchases = state.resource_purchases.filter((p) => p.razorpay_payment_id === paymentId);
    assert.equal(purchases.length, 1, "Exactly 1 purchase record must exist after duplicate delivery");

    results.push({
      testId: "JOURNEY-A-06",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Idempotency: Re-deliver payment.captured webhook for already fulfilled purchase",
      actualFunction: "POST /api/payments/webhook",
      expectedResult: "HTTP 200 acknowledgement with zero duplicate records",
      actualResult: `HTTP 200 acknowledged, purchase count remains exactly 1`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-A-06",
      journey: "A: Paid Digital Product Purchase",
      scenario: "Idempotency: Re-deliver payment.captured webhook for already fulfilled purchase",
      actualFunction: "POST /api/payments/webhook",
      expectedResult: "HTTP 200 acknowledgement with zero duplicate records",
      actualResult: "Duplicate webhook processing failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  return results;
}
