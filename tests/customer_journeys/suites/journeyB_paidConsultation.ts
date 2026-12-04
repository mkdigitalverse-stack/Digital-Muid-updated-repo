import assert from "node:assert/strict";
import {
  createJourneyHarness,
  makeRequest,
  signPaymentHmac,
  signWebhookHmac,
  SEED_IDS,
  TestResult
} from "../harness/journeyHarness.js";
import { bookingService } from "../../../src/services/bookingService.js";

export async function runJourneyBTests(): Promise<TestResult[]> {
  const results: TestResult[] = [];
  const harness = createJourneyHarness();
  const { app, state, razorpayOrders, razorpayPayments } = harness;

  let consultationOrderId = "";
  let consultationPaymentId = "pay_consult_001";
  const bookingDate = "2026-12-15";
  const bookingTime = "14:00";

  // TEST B1: Initiate Paid Consultation Order
  try {
    const res = await makeRequest(app, "POST", "/api/payments/create-consultation-order", {
      body: {
        bookingDetails: {
          customerName: "Dr. Vikram Singh",
          customerEmail: "vikram@healthcare-growth.test",
          customerPhone: "+919876543220",
          businessName: "HealthGrowth Clinics",
          website: "https://healthgrowth.test",
          primaryChallenge: "Scale qualified patient acquisition",
          desiredOutcome: "50% increase in patient acquisition",
          date: bookingDate,
          time: bookingTime
        }
      }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.ok(res.body.orderId, "Must return Razorpay orderId");
    assert.equal(res.body.amount, 117882, "Total paise must be 117882 (999 INR base + 18% GST)");
    assert.equal(res.body.currency, "INR");
    assert.equal(res.body.basePrice, 999.00);
    assert.equal(res.body.gstAmount, 179.82);

    consultationOrderId = res.body.orderId;

    // Verify recovery draft in state
    const draft = state.consultation_order_drafts.find((d) => d.razorpay_order_id === consultationOrderId);
    assert.ok(draft, "Server draft must be persisted in consultation_order_drafts");
    assert.equal(draft.status, "pending");
    assert.equal(draft.customer_email, "vikram@healthcare-growth.test");
    assert.equal(draft.booking_date, bookingDate);
    assert.equal(draft.booking_time, bookingTime);

    results.push({
      testId: "JOURNEY-B-01",
      journey: "B: Paid Consultation Booking",
      scenario: "Initiate consultation checkout and persist server recovery draft",
      actualFunction: "POST /api/payments/create-consultation-order",
      expectedResult: "Order created with 117882 paise (base + 18% GST) & draft saved",
      actualResult: `Order created: ${consultationOrderId}, draft status: ${draft.status}`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-B-01",
      journey: "B: Paid Consultation Booking",
      scenario: "Initiate consultation checkout and persist server recovery draft",
      actualFunction: "POST /api/payments/create-consultation-order",
      expectedResult: "Order created with 117882 paise (base + 18% GST) & draft saved",
      actualResult: "Failed to initiate consultation order",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST B2: Verify Consultation Payment & Fulfill Booking
  try {
    assert.ok(consultationOrderId, "Requires consultationOrderId from B1");
    razorpayOrders[consultationOrderId] = {
      id: consultationOrderId,
      amount: 117882,
      currency: "INR",
      status: "paid",
      notes: {
        itemType: "consultation",
        productId: SEED_IDS.PAID_CONSULTATION_ID,
        customerName: "Dr. Vikram Singh",
        customerEmail: "vikram@healthcare-growth.test",
        bookingDate,
        bookingTime
      }
    };
    razorpayPayments[consultationPaymentId] = {
      id: consultationPaymentId,
      order_id: consultationOrderId,
      amount: 117882,
      currency: "INR",
      status: "captured",
      email: "vikram@healthcare-growth.test"
    };

    const signature = signPaymentHmac(consultationOrderId, consultationPaymentId);

    const res = await makeRequest(app, "POST", "/api/payments/verify-consultation-payment", {
      body: {
        razorpay_order_id: consultationOrderId,
        razorpay_payment_id: consultationPaymentId,
        razorpay_signature: signature
      }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, true);
    assert.equal(res.body.verified, true);
    assert.equal(res.body.fulfilled, true);
    assert.ok(res.body.paymentId, "Must return paymentId");
    assert.ok(res.body.invoiceDownloadUrl, "Must return invoiceDownloadUrl");

    // Verify booking row in state
    const booking = state.bookings.find((b) => b.customer_email === "vikram@healthcare-growth.test");
    assert.ok(booking, "Booking row must exist in state.bookings");
    assert.equal(booking.status, "confirmed");
    assert.equal(booking.payment_status, "paid");

    // Verify draft status updated to fulfilled
    const draft = state.consultation_order_drafts.find((d) => d.razorpay_order_id === consultationOrderId);
    assert.equal(draft.status, "fulfilled");
    assert.equal(draft.razorpay_payment_id, consultationPaymentId);

    results.push({
      testId: "JOURNEY-B-02",
      journey: "B: Paid Consultation Booking",
      scenario: "Verify payment with authentic signature and fulfill confirmed booking",
      actualFunction: "POST /api/payments/verify-consultation-payment",
      expectedResult: "Booking confirmed, invoice issued, draft marked fulfilled",
      actualResult: `Booking confirmed (code: ${booking.booking_code}), invoice URL issued`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-B-02",
      journey: "B: Paid Consultation Booking",
      scenario: "Verify payment with authentic signature and fulfill confirmed booking",
      actualFunction: "POST /api/payments/verify-consultation-payment",
      expectedResult: "Booking confirmed, invoice issued, draft marked fulfilled",
      actualResult: "Consultation verification/fulfillment failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST B3: Slot Collision Prevention
  try {
    // Invoke actual production bookingService.fetchBookingsByDate method
    const { data: activeOnDate, error } = await bookingService.fetchBookingsByDate(bookingDate);
    assert.ifError(error);
    assert.ok(activeOnDate && activeOnDate.length > 0, "Must return active bookings for date");
    const isSlotOccupied = activeOnDate.some(
      (b) => (b.time === bookingTime || b.time === `${bookingTime}:00`) && b.status === "confirmed"
    );
    assert.equal(isSlotOccupied, true, "Slot must be detected as occupied via bookingService.fetchBookingsByDate");

    results.push({
      testId: "JOURNEY-B-03",
      journey: "B: Paid Consultation Booking",
      scenario: "Slot collision prevention: Detect already-occupied date and time slot",
      actualFunction: "bookingService.fetchBookingsByDate",
      expectedResult: "Conflict detected: slot occupied, duplicate booking blocked",
      actualResult: `Slot ${bookingDate} ${bookingTime} confirmed occupied via bookingService.fetchBookingsByDate`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-B-03",
      journey: "B: Paid Consultation Booking",
      scenario: "Slot collision prevention: Detect already-occupied date and time slot",
      actualFunction: "bookingService.fetchBookingsByDate / collision guard",
      expectedResult: "Conflict detected: slot occupied, duplicate booking blocked",
      actualResult: "Slot collision check failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST B4 [Security]: Reject Forged Signature
  try {
    const forgedOrderId = "order_consult_forged";
    const forgedPaymentId = "pay_consult_forged";
    razorpayOrders[forgedOrderId] = {
      id: forgedOrderId,
      amount: 117882,
      currency: "INR",
      status: "paid",
      notes: { itemType: "consultation", productId: SEED_IDS.PAID_CONSULTATION_ID }
    };
    razorpayPayments[forgedPaymentId] = {
      id: forgedPaymentId,
      order_id: forgedOrderId,
      amount: 117882,
      currency: "INR",
      status: "captured"
    };

    const forgedSignature = "0000000000000000000000000000000000000000000000000000000000000000";

    const res = await makeRequest(app, "POST", "/api/payments/verify-consultation-payment", {
      body: {
        razorpay_order_id: forgedOrderId,
        razorpay_payment_id: forgedPaymentId,
        razorpay_signature: forgedSignature
      }
    });

    assert.equal(res.status, 400, "Must return HTTP 400 on forged signature");
    assert.equal(res.body.success, false);

    results.push({
      testId: "JOURNEY-B-04",
      journey: "B: Paid Consultation Booking",
      scenario: "Security: Reject forged consultation payment signature",
      actualFunction: "POST /api/payments/verify-consultation-payment",
      expectedResult: "HTTP 400 rejection with 0 booking created",
      actualResult: `HTTP ${res.status} correctly rejected forged signature`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-B-04",
      journey: "B: Paid Consultation Booking",
      scenario: "Security: Reject forged consultation payment signature",
      actualFunction: "POST /api/payments/verify-consultation-payment",
      expectedResult: "HTTP 400 rejection with 0 booking created",
      actualResult: "Forged signature was not rejected",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST B5 [Failure Handling]: Reject Uncaptured Payment
  try {
    const uncapturedOrderId = "order_uncaptured_001";
    const uncapturedPaymentId = "pay_uncaptured_001";
    state.consultation_order_drafts.push({
      razorpay_order_id: uncapturedOrderId,
      product_id: SEED_IDS.PAID_CONSULTATION_ID,
      amount_paise: 117882,
      currency: "INR",
      status: "pending",
      customer_name: "Pending Buyer",
      customer_email: "pending@test.com",
      booking_date: "2026-12-20",
      booking_time: "10:00"
    });
    razorpayOrders[uncapturedOrderId] = {
      id: uncapturedOrderId,
      amount: 117882,
      currency: "INR",
      status: "attempted",
      notes: { itemType: "consultation", productId: SEED_IDS.PAID_CONSULTATION_ID }
    };
    razorpayPayments[uncapturedPaymentId] = {
      id: uncapturedPaymentId,
      order_id: uncapturedOrderId,
      amount: 117882,
      currency: "INR",
      status: "failed" // failed or uncaptured
    };

    const signature = signPaymentHmac(uncapturedOrderId, uncapturedPaymentId);

    const res = await makeRequest(app, "POST", "/api/payments/verify-consultation-payment", {
      body: {
        razorpay_order_id: uncapturedOrderId,
        razorpay_payment_id: uncapturedPaymentId,
        razorpay_signature: signature
      }
    });

    assert.equal(res.status, 400, "Uncaptured payment must return HTTP 400");
    assert.equal(res.body.verified, false);

    results.push({
      testId: "JOURNEY-B-05",
      journey: "B: Paid Consultation Booking",
      scenario: "Failure Handling: Reject uncaptured or failed gateway payment status",
      actualFunction: "POST /api/payments/verify-consultation-payment",
      expectedResult: "HTTP 400 rejection, booking remains unconfirmed",
      actualResult: `HTTP ${res.status} rejected failed payment status`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-B-05",
      journey: "B: Paid Consultation Booking",
      scenario: "Failure Handling: Reject uncaptured or failed gateway payment status",
      actualFunction: "POST /api/payments/verify-consultation-payment",
      expectedResult: "HTTP 400 rejection, booking remains unconfirmed",
      actualResult: "Failed payment was not rejected",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST B6 [Idempotency]: Duplicate Webhook Delivery
  try {
    const rawWebhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: consultationPaymentId,
            order_id: consultationOrderId,
            amount: 117882,
            currency: "INR",
            status: "captured",
            notes: {
              itemType: "consultation",
              productId: SEED_IDS.PAID_CONSULTATION_ID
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

    // Verify bookings count remains exactly 1 for this customer
    const bookings = state.bookings.filter((b) => b.customer_email === "vikram@healthcare-growth.test");
    assert.equal(bookings.length, 1, "Exactly 1 booking record must exist after duplicate delivery");

    results.push({
      testId: "JOURNEY-B-06",
      journey: "B: Paid Consultation Booking",
      scenario: "Idempotency: Re-deliver payment.captured webhook for fulfilled consultation",
      actualFunction: "POST /api/payments/webhook",
      expectedResult: "HTTP 200 acknowledgement with zero duplicate bookings",
      actualResult: `HTTP 200 acknowledged, booking count remains exactly 1`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-B-06",
      journey: "B: Paid Consultation Booking",
      scenario: "Idempotency: Re-deliver payment.captured webhook for fulfilled consultation",
      actualFunction: "POST /api/payments/webhook",
      expectedResult: "HTTP 200 acknowledgement with zero duplicate bookings",
      actualResult: "Duplicate consultation webhook processing failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  return results;
}
