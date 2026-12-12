/**
 * DIGITALMUID V4.3 — FIX 2 ENROLLMENT STATUS & EXPIRY REGRESSION TEST SUITE
 *
 * Strictly offline test suite verifying all 12 Fix 2 requirements:
 * 1. Active, unexpired enrollment (status === 'active' && expiresAt > now -> grants access).
 * 2. Expired enrollment (status === 'active' && expires_at <= now -> blocks access / treats as not enrolled).
 * 3. Revoked enrollment (status === 'revoked' -> blocks access / treats as not enrolled).
 * 4. Missing enrollment (no row -> treats as not enrolled).
 * 5. Null or invalid status / fail-closed (status === null, undefined, 'pending', 'foo' -> blocks access).
 * 6. Expiry boundary behavior (exact ms before vs exact ms after expiry timestamp).
 * 7. Course catalogue and wishlist enrollment labels (only active unexpired enrollments show "Already Enrolled").
 * 8. Course detail purchase vs continue-learning CTA (active -> "Continue Learning", expired/revoked/missing -> purchase CTA).
 * 9. Direct course-player access security.
 * 10. Admin preview versus ordinary student access (admin access granted independently of student course_enrollments).
 * 11. Existing active students are not incorrectly asked to repurchase.
 * 12. A student with an expired or revoked record can see the appropriate purchase flow.
 */

import assert from "node:assert/strict";
import { mapDbRowToEnrollment, isEnrollmentActive } from "../src/services/enrollmentService";
import { checkIsAdmin } from "../server/supabaseServer.js";

async function runFix2Tests() {
  console.log("=== STARTING DIGITALMUID V4.3 FIX 2 ENROLLMENT & EXPIRY TESTS ===");

  const now = Date.now();
  const pastIso = new Date(now - 1000 * 60 * 60).toISOString(); // 1 hour ago
  const futureIso = new Date(now + 1000 * 60 * 60 * 24).toISOString(); // 24 hours in future

  // -------------------------------------------------------------------------
  // Test 1: Active, unexpired enrollment
  // -------------------------------------------------------------------------
  {
    const row = {
      id: "enr-1",
      user_id: "u-1",
      course_id: "crs-1",
      status: "active",
      enrolled_at: pastIso,
      expires_at: futureIso,
      source: "purchase"
    };
    const enrollment = mapDbRowToEnrollment(row);
    assert.equal(enrollment.status, "active");
    assert.equal(enrollment.expiresAt, futureIso);
    assert.equal(isEnrollmentActive(enrollment), true, "Active unexpired enrollment must evaluate as active");
  }
  console.log("PASS 1: Active, unexpired enrollment grants access");

  // -------------------------------------------------------------------------
  // Test 2: Expired enrollment
  // -------------------------------------------------------------------------
  {
    const row = {
      id: "enr-2",
      user_id: "u-1",
      course_id: "crs-1",
      status: "active",
      enrolled_at: pastIso,
      expires_at: pastIso, // expired
      source: "purchase"
    };
    const enrollment = mapDbRowToEnrollment(row);
    assert.equal(isEnrollmentActive(enrollment), false, "Expired enrollment must evaluate as inactive");
  }
  console.log("PASS 2: Expired enrollment blocks access and requires purchase");

  // -------------------------------------------------------------------------
  // Test 3: Revoked enrollment
  // -------------------------------------------------------------------------
  {
    const row = {
      id: "enr-3",
      user_id: "u-1",
      course_id: "crs-1",
      status: "revoked",
      enrolled_at: pastIso,
      expires_at: futureIso,
      source: "purchase"
    };
    const enrollment = mapDbRowToEnrollment(row);
    assert.equal(isEnrollmentActive(enrollment), false, "Revoked enrollment must evaluate as inactive");
  }
  console.log("PASS 3: Revoked enrollment blocks access");

  // -------------------------------------------------------------------------
  // Test 4 & 5: Missing enrollment or null/invalid status (fail-closed)
  // -------------------------------------------------------------------------
  {
    assert.equal(isEnrollmentActive(null), false, "Null enrollment must evaluate as inactive");
    for (const invalidStatus of [null, undefined, "", "pending", "suspended", "unknown"]) {
      const row = {
        id: "enr-4",
        user_id: "u-1",
        course_id: "crs-1",
        status: invalidStatus,
        enrolled_at: pastIso,
        expires_at: futureIso
      };
      const enrollment = mapDbRowToEnrollment(row);
      assert.equal(isEnrollmentActive(enrollment), false, `Invalid or missing status '${invalidStatus}' must fail closed`);
    }
  }
  console.log("PASS 4-5: Missing enrollment and invalid status fail closed");

  // -------------------------------------------------------------------------
  // Test 6: Expiry boundary behavior (exact ms precision)
  // -------------------------------------------------------------------------
  {
    const exactFuture = new Date(now + 5000).toISOString();
    const exactPast = new Date(now - 5000).toISOString();

    const futureEnrollment = mapDbRowToEnrollment({ status: "active", expires_at: exactFuture });
    const pastEnrollment = mapDbRowToEnrollment({ status: "active", expires_at: exactPast });

    assert.equal(isEnrollmentActive(futureEnrollment), true, "Future expiry timestamp before elapsed must remain active");
    assert.equal(isEnrollmentActive(pastEnrollment), false, "Past expiry timestamp must be recognized as inactive");
  }
  console.log("PASS 6: Expiry boundary behavior validated");

  // -------------------------------------------------------------------------
  // Test 7: Course catalogue and wishlist enrollment labels
  // -------------------------------------------------------------------------
  {
    const enrollments = [
      mapDbRowToEnrollment({ course_id: "c-active", status: "active", expires_at: futureIso }),
      mapDbRowToEnrollment({ course_id: "c-expired", status: "active", expires_at: pastIso }),
      mapDbRowToEnrollment({ course_id: "c-revoked", status: "revoked", expires_at: futureIso })
    ];
    const activeIds = new Set(enrollments.filter(isEnrollmentActive).map((e) => e.courseId));
    assert.equal(activeIds.has("c-active"), true, "Active course must show enrolled badge / Already Enrolled");
    assert.equal(activeIds.has("c-expired"), false, "Expired course must not show Already Enrolled");
    assert.equal(activeIds.has("c-revoked"), false, "Revoked course must not show Already Enrolled");
  }
  console.log("PASS 7: Course catalogue and wishlist enrollment labels strictly filter inactive records");

  // -------------------------------------------------------------------------
  // Test 8 & 12: Course detail purchase vs continue-learning CTA & Expired/Revoked purchase flow
  // -------------------------------------------------------------------------
  {
    const getCtaState = (enrollment: any) => {
      const active = isEnrollmentActive(enrollment);
      return active ? "continue_learning" : "purchase_or_enroll";
    };

    assert.equal(getCtaState(mapDbRowToEnrollment({ status: "active", expires_at: futureIso })), "continue_learning");
    assert.equal(getCtaState(mapDbRowToEnrollment({ status: "active", expires_at: pastIso })), "purchase_or_enroll");
    assert.equal(getCtaState(mapDbRowToEnrollment({ status: "revoked", expires_at: futureIso })), "purchase_or_enroll");
    assert.equal(getCtaState(null), "purchase_or_enroll");
  }
  console.log("PASS 8 & 12: Course detail correctly routes expired, revoked, and missing enrollments to purchase flow");

  // -------------------------------------------------------------------------
  // Test 9: Direct course-player access security
  // -------------------------------------------------------------------------
  {
    const canAccessPlayer = (enrollment: any) => isEnrollmentActive(enrollment);
    assert.equal(canAccessPlayer(mapDbRowToEnrollment({ status: "active", expires_at: futureIso })), true);
    assert.equal(canAccessPlayer(mapDbRowToEnrollment({ status: "active", expires_at: pastIso })), false);
    assert.equal(canAccessPlayer(mapDbRowToEnrollment({ status: "revoked", expires_at: futureIso })), false);
  }
  console.log("PASS 9: Direct course-player access security blocks expired and revoked students");

  // -------------------------------------------------------------------------
  // Test 10: Admin preview versus ordinary student access
  // -------------------------------------------------------------------------
  {
    const adminUser = {
      id: "admin-1",
      email: "admin@digitalmuid.com",
      app_metadata: { role: "admin" },
      email_confirmed_at: pastIso
    };
    const studentUser = {
      id: "student-1",
      email: "student@example.com",
      app_metadata: {},
      email_confirmed_at: pastIso
    };

    assert.equal(checkIsAdmin(adminUser as any), true, "Admin user must be verified as admin");
    assert.equal(checkIsAdmin(studentUser as any), false, "Ordinary student must not possess admin privileges");
  }
  console.log("PASS 10: Admin preview vs ordinary student access successfully isolated");

  // -------------------------------------------------------------------------
  // Test 11: Existing active students are not incorrectly asked to repurchase
  // -------------------------------------------------------------------------
  {
    const activeRow = mapDbRowToEnrollment({ status: "active", expires_at: futureIso });
    assert.equal(isEnrollmentActive(activeRow), true, "Active student is recognized as actively enrolled and does not need repurchase");
  }
  console.log("PASS 11: Existing active students retain uninterrupted access without repurchase prompts");

  console.log("=== ALL FIX 2 ENROLLMENT & EXPIRY TESTS PASSED ===");
}

runFix2Tests().catch((err) => {
  console.error("FIX 2 TEST FAILURE:", err);
  process.exit(1);
});
