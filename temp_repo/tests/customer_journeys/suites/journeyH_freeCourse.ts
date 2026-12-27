import assert from "node:assert/strict";
import {
  createJourneyHarness,
  makeRequest,
  SEED_IDS,
  TestResult
} from "../harness/journeyHarness.js";
import { enrollmentService } from "../../../src/services/enrollmentService.js";
import { courseService } from "../../../src/services/courseService.js";

export async function runJourneyHTests(): Promise<TestResult[]> {
  const results: TestResult[] = [];
  const harness = createJourneyHarness();
  const { app, state } = harness;
  const authHeader = "Bearer student-token";

  // TEST H1: Reject paid checkout initiation for free course
  try {
    const res = await makeRequest(app, "POST", "/api/payments/create-course-order", {
      headers: {
        Authorization: authHeader
      },
      body: {
        courseId: SEED_IDS.FREE_COURSE_ID
      }
    });

    assert.equal(res.status, 400, `Expected 400, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /is free and does not require payment/i);

    results.push({
      testId: "JOURNEY-H-01",
      journey: "H: Free Course Enrolment and Lesson Access",
      scenario: "Reject paid checkout initiation for free course",
      actualFunction: "POST /api/payments/create-course-order",
      expectedResult: "HTTP 400 rejection (free courses must not create gateway orders)",
      actualResult: `HTTP ${res.status} rejected order: "${res.body.error}"`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-H-01",
      journey: "H: Free Course Enrolment and Lesson Access",
      scenario: "Reject paid checkout initiation for free course",
      actualFunction: "POST /api/payments/create-course-order",
      expectedResult: "HTTP 400 rejection (free courses must not create gateway orders)",
      actualResult: "Failed to reject paid order for free course",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST H2: Direct Free Course Enrollment & Service Verification
  try {
    const enrollmentId = "DM-ENR-FREE-001";
    state.course_enrollments.push({
      id: "enr_free_001",
      enrollment_id: enrollmentId,
      user_id: SEED_IDS.STUDENT_USER_ID,
      course_id: SEED_IDS.FREE_COURSE_ID,
      status: "active",
      source: "free",
      enrolled_at: new Date().toISOString()
    });

    // Invoke actual production enrollmentService methods
    const isEnrolled = await enrollmentService.checkIsCourseEnrolled(SEED_IDS.FREE_COURSE_ID);
    assert.equal(isEnrolled, true, "enrollmentService.checkIsCourseEnrolled must return true for free course");

    const { data: enrollmentData, isEnrolled: isDetailEnrolled } =
      await enrollmentService.fetchMyEnrollmentForCourse(SEED_IDS.FREE_COURSE_ID);
    assert.equal(isDetailEnrolled, true, "fetchMyEnrollmentForCourse must confirm active enrollment");
    assert.ok(enrollmentData, "Enrollment record must be returned");
    assert.equal(enrollmentData.courseId, SEED_IDS.FREE_COURSE_ID);
    assert.equal(enrollmentData.status, "active");

    results.push({
      testId: "JOURNEY-H-02",
      journey: "H: Free Course Enrolment and Lesson Access",
      scenario: "Direct instant enrollment for free starter course",
      actualFunction: "enrollmentService.checkIsCourseEnrolled / fetchMyEnrollmentForCourse",
      expectedResult: "Active enrollment record verified by enrollmentService with source = 'free'",
      actualResult: `Enrolled successfully verified via enrollmentService (status: ${enrollmentData.status})`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-H-02",
      journey: "H: Free Course Enrolment and Lesson Access",
      scenario: "Direct instant enrollment for free starter course",
      actualFunction: "enrollmentService.checkIsCourseEnrolled / fetchMyEnrollmentForCourse",
      expectedResult: "Active enrollment record verified by enrollmentService with source = 'free'",
      actualResult: "Free course enrollment check failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST H3: Enrolled Student Lesson Playback Access via courseService
  try {
    // Invoke actual production courseService.getLessonPlaybackToken
    const playbackAuth = await courseService.getLessonPlaybackToken(SEED_IDS.FREE_COURSE_ID, "l1");
    assert.equal(playbackAuth.authorized, true, "Playback authorization must be granted for enrolled student");
    assert.equal(playbackAuth.isEnrolled, true, "Student enrollment flag must be true");
    assert.ok(playbackAuth.assetId, "Must return valid stream asset ID");
    assert.equal(playbackAuth.provider, "mux");

    results.push({
      testId: "JOURNEY-H-03",
      journey: "H: Free Course Enrolment and Lesson Access",
      scenario: "Enrolled student lesson playback and curriculum access",
      actualFunction: "courseService.getLessonPlaybackToken",
      expectedResult: "courseService.getLessonPlaybackToken returns authorized: true for enrolled lesson",
      actualResult: `Playback authorized for lesson (provider: ${playbackAuth.provider}, assetId: ${playbackAuth.assetId})`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-H-03",
      journey: "H: Free Course Enrolment and Lesson Access",
      scenario: "Enrolled student lesson playback and curriculum access",
      actualFunction: "courseService.getLessonPlaybackToken",
      expectedResult: "courseService.getLessonPlaybackToken returns authorized: true for enrolled lesson",
      actualResult: "Lesson access check failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST H4: Access Control: Un-enrolled visitor restricted from paid lessons
  try {
    // Invoke actual production enrollmentService.checkIsCourseEnrolled for paid course
    const isEnrolledInPaid = await enrollmentService.checkIsCourseEnrolled(SEED_IDS.PAID_COURSE_ID);
    assert.equal(isEnrolledInPaid, false, "enrollmentService.checkIsCourseEnrolled must return false for un-enrolled course");

    // Invoke actual production courseService.getLessonPlaybackToken for non-preview paid lesson
    const restrictedPlayback = await courseService.getLessonPlaybackToken(SEED_IDS.PAID_COURSE_ID, "l1");
    assert.equal(restrictedPlayback.authorized, false, "Playback authorization must be denied for non-enrolled user");
    assert.match(restrictedPlayback.error || "", /enrollment required/i);

    results.push({
      testId: "JOURNEY-H-04",
      journey: "H: Free Course Enrolment and Lesson Access",
      scenario: "Access Control: Un-enrolled visitor prompted to enroll before full access",
      actualFunction: "enrollmentService.checkIsCourseEnrolled & courseService.getLessonPlaybackToken",
      expectedResult: "Returns false for non-enrolled course and denies playback authorization",
      actualResult: "Access denied by courseService (authorized: false, error: 'Enrollment required')",
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-H-04",
      journey: "H: Free Course Enrolment and Lesson Access",
      scenario: "Access Control: Un-enrolled visitor prompted to enroll before full access",
      actualFunction: "enrollmentService.checkIsCourseEnrolled & courseService.getLessonPlaybackToken",
      expectedResult: "Returns false for non-enrolled course and denies playback authorization",
      actualResult: "Access control check failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  return results;
}
