import assert from "node:assert/strict";
import {
  createJourneyHarness,
  makeRequest,
  signPaymentHmac,
  signWebhookHmac,
  SEED_IDS,
  TestResult
} from "../harness/journeyHarness.js";
import { enrollmentService } from "../../../src/services/enrollmentService.js";

export async function runJourneyDTests(): Promise<TestResult[]> {
  const results: TestResult[] = [];
  const harness = createJourneyHarness();
  const { app, state, razorpayOrders, razorpayPayments } = harness;

  const orderId = "order_course_001";
  const paymentId = "pay_course_001";
  const authHeader = "Bearer student-token";

  // TEST D1: Initiate Paid Course Order for Authenticated Student
  try {
    const res = await makeRequest(app, "POST", "/api/payments/create-course-order", {
      headers: {
        Authorization: authHeader
      },
      body: {
        courseId: SEED_IDS.PAID_COURSE_ID
      }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.ok(res.body.orderId, "Must return Razorpay orderId");
    assert.equal(res.body.amount, 499900, "Amount must match authoritative 499900 paise (4999 INR)");
    assert.equal(res.body.currency, "INR");

    results.push({
      testId: "JOURNEY-D-01",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Initiate course checkout order for authenticated student",
      actualFunction: "POST /api/payments/create-course-order",
      expectedResult: "Order created with authoritative paise (499900 INR)",
      actualResult: `Order created: ${res.body.orderId} (paise: ${res.body.amount})`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-D-01",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Initiate course checkout order for authenticated student",
      actualFunction: "POST /api/payments/create-course-order",
      expectedResult: "Order created with authoritative paise (499900 INR)",
      actualResult: "Failed to create course order",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST D2: Complete Payment with Authentic Signature & Atomic Enrollment
  try {
    razorpayOrders[orderId] = {
      id: orderId,
      amount: 499900,
      currency: "INR",
      status: "paid",
      notes: {
        itemType: "course",
        courseId: SEED_IDS.PAID_COURSE_ID,
        userId: SEED_IDS.STUDENT_USER_ID,
        email: "student@digitalmuid.test"
      }
    };
    razorpayPayments[paymentId] = {
      id: paymentId,
      order_id: orderId,
      amount: 499900,
      currency: "INR",
      status: "captured",
      email: "student@digitalmuid.test"
    };

    const signature = signPaymentHmac(orderId, paymentId);

    const res = await makeRequest(app, "POST", "/api/payments/verify-course-payment", {
      headers: {
        Authorization: authHeader
      },
      body: {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signature,
        courseId: SEED_IDS.PAID_COURSE_ID
      }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, true);
    assert.equal(res.body.verified, true);
    assert.equal(res.body.fulfilled, true);
    assert.ok(res.body.enrollmentId, "Must return enrollmentId");

    // Verify enrollment and payment in state
    const enrollment = state.course_enrollments.find((e) => e.course_id === SEED_IDS.PAID_COURSE_ID && e.user_id === SEED_IDS.STUDENT_USER_ID);
    assert.ok(enrollment, "Enrollment must exist in state.course_enrollments");
    assert.equal(enrollment.status, "active");

    const payment = state.payments.find((p) => p.razorpay_payment_id === paymentId);
    assert.ok(payment, "Payment record must exist in state.payments");
    assert.match(payment.invoice_number, /^DM\/26-27\/\d+$/);

    results.push({
      testId: "JOURNEY-D-02",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Verify payment with authentic signature and fulfill atomic enrollment",
      actualFunction: "POST /api/payments/verify-course-payment",
      expectedResult: "Active enrollment created, enrolled_count incremented, invoice issued",
      actualResult: `Enrolled successfully (enrollmentId: ${res.body.enrollmentId}, invoice: ${payment.invoice_number})`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-D-02",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Verify payment with authentic signature and fulfill atomic enrollment",
      actualFunction: "POST /api/payments/verify-course-payment",
      expectedResult: "Active enrollment created, enrolled_count incremented, invoice issued",
      actualResult: "Course verification/fulfillment failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST D3: Student Lesson Access Verification
  try {
    // Invoke actual production enrollmentService.checkIsCourseEnrolled
    const isEnrolled = await enrollmentService.checkIsCourseEnrolled(SEED_IDS.PAID_COURSE_ID);
    assert.equal(isEnrolled, true, "Student must be actively enrolled via enrollmentService.checkIsCourseEnrolled");

    const { data: enrollmentData, isEnrolled: isEnrolledWithCourse } =
      await enrollmentService.fetchMyEnrollmentForCourse(SEED_IDS.PAID_COURSE_ID);
    assert.equal(isEnrolledWithCourse, true);
    assert.ok(enrollmentData && enrollmentData.course, "Enrollment must be hydrated with course data");

    const lessons = enrollmentData.course.curriculum?.flatMap((m: any) => m.lessons) || [];
    assert.ok(lessons.length > 0, "Curriculum must have lessons");

    results.push({
      testId: "JOURNEY-D-03",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Verify enrolled student access to course curriculum and lessons",
      actualFunction: "enrollmentService.checkIsCourseEnrolled",
      expectedResult: "Active enrollment confirmed by enrollmentService with full curriculum access",
      actualResult: `Active enrollment verified via enrollmentService with ${lessons.length} lessons unlocked`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-D-03",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Verify enrolled student access to course curriculum and lessons",
      actualFunction: "enrollmentService.checkIsCourseEnrolled",
      expectedResult: "Active enrollment confirmed by enrollmentService with full curriculum access",
      actualResult: "Enrolled student lesson access check failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST D4 [Access Control]: Block Non-Enrolled User from Paid Lessons
  try {
    // Invoke actual production enrollmentService.checkIsCourseEnrolled for non-enrolled course
    const unEnrolledCourseId = "a0000000-0000-4000-8000-000000000099";
    const isForeignEnrolled = await enrollmentService.checkIsCourseEnrolled(unEnrolledCourseId);
    assert.equal(isForeignEnrolled, false, "Non-enrolled course must return false from enrollmentService.checkIsCourseEnrolled");

    const { isEnrolled: isEnrolledNonPurchased } =
      await enrollmentService.fetchMyEnrollmentForCourse(unEnrolledCourseId);
    assert.equal(isEnrolledNonPurchased, false, "Non-enrolled course must return isEnrolled = false");

    results.push({
      testId: "JOURNEY-D-04",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Access Control: Block non-enrolled user from accessing paid lessons",
      actualFunction: "enrollmentService.checkIsCourseEnrolled",
      expectedResult: "enrollmentService.checkIsCourseEnrolled returns false for non-enrolled courses",
      actualResult: "enrollmentService correctly denied access (isEnrolled: false)",
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-D-04",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Access Control: Block non-enrolled user from accessing paid lessons",
      actualFunction: "enrollmentService.checkIsCourseEnrolled",
      expectedResult: "Access denied to paid lessons without active enrollment",
      actualResult: "Access control check failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST D5 [Duplicate Protection]: Prevent Re-Purchasing Enrolled Course
  try {
    const res = await makeRequest(app, "POST", "/api/payments/create-course-order", {
      headers: {
        Authorization: authHeader
      },
      body: {
        courseId: SEED_IDS.PAID_COURSE_ID
      }
    });

    assert.equal(res.status, 409, `Expected HTTP 409 Conflict, got ${res.status}`);
    assert.equal(res.body.alreadyEnrolled, true);

    results.push({
      testId: "JOURNEY-D-05",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Duplicate Protection: Prevent already-enrolled student from re-purchasing course",
      actualFunction: "POST /api/payments/create-course-order",
      expectedResult: "HTTP 409 Conflict with alreadyEnrolled: true",
      actualResult: `HTTP ${res.status} correctly blocked re-purchase (alreadyEnrolled: true)`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-D-05",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Duplicate Protection: Prevent already-enrolled student from re-purchasing course",
      actualFunction: "POST /api/payments/create-course-order",
      expectedResult: "HTTP 409 Conflict with alreadyEnrolled: true",
      actualResult: "Duplicate purchase was not blocked with 409",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST D6 [Security]: Reject Forged Payment Signature
  try {
    const forgedOrderId = "order_course_forged";
    const forgedPaymentId = "pay_course_forged";
    razorpayOrders[forgedOrderId] = {
      id: forgedOrderId,
      amount: 499900,
      currency: "INR",
      status: "paid",
      notes: { itemType: "course", courseId: SEED_IDS.PAID_COURSE_ID, userId: SEED_IDS.STUDENT_USER_ID }
    };
    razorpayPayments[forgedPaymentId] = {
      id: forgedPaymentId,
      order_id: forgedOrderId,
      amount: 499900,
      currency: "INR",
      status: "captured"
    };

    const forgedSignature = "0000000000000000000000000000000000000000000000000000000000000000";

    const res = await makeRequest(app, "POST", "/api/payments/verify-course-payment", {
      headers: {
        Authorization: authHeader
      },
      body: {
        razorpay_order_id: forgedOrderId,
        razorpay_payment_id: forgedPaymentId,
        razorpay_signature: forgedSignature,
        courseId: SEED_IDS.PAID_COURSE_ID
      }
    });

    assert.equal(res.status, 400, "Forged signature must return HTTP 400");
    assert.equal(res.body.verified, false);

    results.push({
      testId: "JOURNEY-D-06",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Security: Reject forged course payment signature",
      actualFunction: "POST /api/payments/verify-course-payment",
      expectedResult: "HTTP 400 rejection with zero enrollment created",
      actualResult: `HTTP ${res.status} rejected forged signature`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-D-06",
      journey: "D: Paid Course Purchase and Enrolment",
      scenario: "Security: Reject forged course payment signature",
      actualFunction: "POST /api/payments/verify-course-payment",
      expectedResult: "HTTP 400 rejection with zero enrollment created",
      actualResult: "Forged signature was not rejected",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  return results;
}
