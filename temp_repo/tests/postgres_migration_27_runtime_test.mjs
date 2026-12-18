/**
 * DIGITALMUID V4.3 — MIGRATION 20261205000002 (REFUND ENTITLEMENT REVOCATION & COUPON RLS)
 * DEDICATED LIVE POSTGRESQL 17 RUNTIME VERIFICATION SUITE
 * File: tests/postgres_migration_27_runtime_test.mjs
 *
 * Verifies against an isolated disposable PostgreSQL 17 database (`digitalmuid_v43_isolated_test`):
 *   - Fail-closed database isolation guards & PostgreSQL 17 server version enforcement
 *   - Section A: Course entitlement revocation
 *       A1. Partial refund preserves active enrollment & leaves courses.enrolled_count unchanged
 *       A2. Full refund revokes matching purchased enrollment & decrements courses.enrolled_count exactly once
 *       A3. Replaying the same full refund_id is idempotent (no new credit note, no double decrement)
 *       A4. Post-full-refund extra refund attempt rejected fail-closed with SQLSTATE P0001
 *       A5. Only source = 'purchase' enrollment is revoked; admin_grant & cohort enrollments remain active
 *           (both for same user with matching order_id and for other users on the same course)
 *       A6. User A's refund never revokes User B's enrollment on the same course
 *   - Section B: Resource purchase revocation
 *       B1. Partial refund preserves active resource_purchases access
 *       B2. Full refund revokes matching owner's matching resource purchase only
 *       B3. Another user's purchase of the same resource remains active
 *       B4. Another purchase by the same user (different resource) remains active
 *       B5. UUID-invoked refund regression: invoking record_credit_note_with_limit with payments.id UUID
 *           revokes resource_purchases via canonical razorpay_payment_id even when order_id & item metadata are NULL
 *   - Section C: Consultation booking revocation
 *       C1. Partial refund preserves confirmed booking status
 *       C2. Full refund cancels eligible bookings in 'confirmed', 'rescheduled', and 'reschedule_pending'
 *       C3. Completed booking remains 'completed' even on full refund
 *       C4. Other user's confirmed booking remains unchanged
 *   - Section D: Cross-user ownership security
 *       D1. User A cannot refund User B's payment (SQLSTATE P0001 ownership mismatch)
 *       D2. User B's course enrollment, resource purchase, and consultation booking remain completely untouched
 *   - Section E: Multi-client refund concurrency (two independent pg.Client connections + barrier)
 *       E1. Two simultaneous requests with the SAME refund_id (idempotent single credit note, single revocation, single enrolled_count decrement)
 *       E2. Two simultaneous partial refunds whose combined amount exceeds payment total (one succeeds, one fails P0001, enrollment stays active)
 *       E3. Two simultaneous full-refund requests with DISTINCT refund_ids (one succeeds, one fails P0001, single revocation, single enrolled_count decrement, cohort untouched)
 *   - Section F: public.coupon_redemptions RLS & ACL enforcement with real PostgreSQL roles
 *       F0. Catalog verification of table grants, RLS enabled, policies, and public.is_admin()
 *       F1. anon role denied SELECT/INSERT/UPDATE/DELETE with SQLSTATE 42501
 *       F2. authenticated User A (non-admin): reads own rows, sees 0 of User B's rows, cannot INSERT (42501),
 *           UPDATE/DELETE affect 0 rows AND persisted data verified unchanged as superuser/owner
 *       F3. authenticated User B (non-admin): reads own rows, sees 0 of User A's rows
 *       F4. authenticated Admin (public.is_admin() = true): full SELECT/INSERT/UPDATE/DELETE verified against persisted state
 *       F5. service_role (with JWT subject set to User B): proves genuine BYPASSRLS full SELECT/INSERT/UPDATE/DELETE
 *       F6. Post-migration function ACL verification on record_credit_note_with_limit (anon/authenticated 42501, service_role allowed)
 */

import pg from "pg";
import assert from "node:assert/strict";
import {
  validateSafetyGuards,
  validateDatabaseIdentity,
  validateServerVersion17,
  validateDockerBridgeEnv,
  validatePostgresServerIp
} from "./run_postgres_migrations.mjs";

const { Client } = pg;

const USER_A = "70000000-0000-4000-8000-000000000001";
const USER_B = "70000000-0000-4000-8000-000000000002";
const USER_C = "70000000-0000-4000-8000-000000000003";
const USER_D = "70000000-0000-4000-8000-000000000004";
const ADMIN_USER = "70000000-0000-4000-8000-000000000099";

const CONC_USER_1 = "71000000-0000-4000-8000-000000000001";
const CONC_USER_COHORT = "71000000-0000-4000-8000-000000000002";

const CONC_COURSES = [
  "72000000-0000-4000-8000-000000000001",
  "72000000-0000-4000-8000-000000000002",
  "72000000-0000-4000-8000-000000000003"
];
const CONC_PAY_IDS = [
  "pay_m27_conc_same_01",
  "pay_m27_conc_over_02",
  "pay_m27_conc_full_03"
];
const CONC_ORD_IDS = [
  "ord_m27_conc_same_01",
  "ord_m27_conc_over_02",
  "ord_m27_conc_full_03"
];

function createBarrier(parties, timeoutMs = 15000) {
  let count = 0;
  let settled = false;
  let release;
  let rejectBarrier;
  const promise = new Promise((resolve, reject) => {
    release = resolve;
    rejectBarrier = reject;
  });
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectBarrier(new Error(`Refund concurrency barrier timed out after ${timeoutMs}ms (${count}/${parties} workers arrived)`));
    }
  }, timeoutMs);
  if (typeof timer.unref === "function") timer.unref();

  return {
    wait: async () => {
      count += 1;
      if (count === parties && !settled) {
        settled = true;
        clearTimeout(timer);
        release();
      }
      await promise;
    },
    abort: (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectBarrier(err instanceof Error ? err : new Error(String(err || "Barrier aborted")));
      }
    }
  };
}

async function seedUsers(client, users) {
  for (const [id, email, fullName] of users) {
    await client.query(
      `INSERT INTO auth.users (id, email, raw_user_metadata, raw_user_meta_data, raw_app_metadata, raw_app_meta_data)
       VALUES ($1, $2, $3::jsonb, $3::jsonb, '{}'::jsonb, '{}'::jsonb)
       ON CONFLICT (id) DO NOTHING;`,
      [id, email, JSON.stringify({ full_name: fullName })]
    );
  }
}

async function runMigration27RuntimeTests() {
  let safety;
  let dockerBridgeConfig;
  try {
    safety = validateSafetyGuards(process.env);
    dockerBridgeConfig = validateDockerBridgeEnv(process.env);
  } catch (err) {
    console.error("❌ SAFETY GUARD FAILURE:", err.message);
    process.exitCode = 1;
    return;
  }

  const client = new Client({ connectionString: safety.connectionString });
  const concClient1 = new Client({ connectionString: safety.connectionString });
  const concClient2 = new Client({ connectionString: safety.connectionString });

  let concurrencySeedCommitted = false;

  try {
    await client.connect();
    await concClient1.connect();
    await concClient2.connect();

    const dbRes = await client.query("SELECT current_database() AS db_name;");
    validateDatabaseIdentity(dbRes.rows[0]?.db_name, safety.expectedDbName);

    const verRes = await client.query(`
      SELECT
        pg_catalog.version() AS full_version,
        pg_catalog.current_setting('server_version') AS server_version,
        (pg_catalog.current_setting('server_version_num')::integer / 10000) AS major_version;
    `);
    const verifiedVersion = validateServerVersion17(verRes.rows?.[0]);

    const srvAddrRes = await client.query("SELECT COALESCE(host(pg_catalog.inet_server_addr()), 'unix-socket') AS srv_addr;");
    validatePostgresServerIp(srvAddrRes.rows?.[0]?.srv_addr, dockerBridgeConfig);

    console.log("=== STARTING MIGRATION 20261205000002 LIVE POSTGRESQL 17 RUNTIME SUITE ===");
    console.log(`Server verified: ${verifiedVersion.fullVersion}`);

    // =========================================================================
    // SECTION A: COURSE ENTITLEMENT REVOCATION & ADMIN_GRANT/COHORT PROTECTION
    // =========================================================================
    console.log("\n--- Section A: Course entitlement revocation & source protection ---");
    await client.query("BEGIN;");
    try {
      await seedUsers(client, [
        [USER_A, "m27_user_a@example.test", "M27 User A"],
        [USER_B, "m27_user_b@example.test", "M27 User B"],
        [USER_C, "m27_user_c@example.test", "M27 User C"],
        [USER_D, "m27_user_d@example.test", "M27 User D"]
      ]);

      const COURSE_MAIN = "73000000-0000-4000-8000-000000000001";
      const COURSE_ADMIN = "73000000-0000-4000-8000-000000000002";
      const COURSE_COHORT = "73000000-0000-4000-8000-000000000003";

      await client.query(`
        INSERT INTO public.courses (id, slug, title, status, price, currency, enrolled_count)
        VALUES
          ($1, 'm27-course-main', 'M27 Course Main', 'published', 1000.00, 'INR', 4),
          ($2, 'm27-course-admin', 'M27 Course Admin Grant', 'published', 1000.00, 'INR', 1),
          ($3, 'm27-course-cohort', 'M27 Course Cohort', 'published', 1000.00, 'INR', 1);
      `, [COURSE_MAIN, COURSE_ADMIN, COURSE_COHORT]);

      // Seed purchased enrollment for User A + purchased enrollment for User B + admin_grant (User C) + cohort (User D) on COURSE_MAIN
      // Also seed admin_grant & cohort enrollments for User A on separate courses sharing the SAME order_id (adversarial source-filter test)
      const orderA = "ord_m27_course_a_01";
      const payA = "pay_m27_course_a_01";
      const orderB = "ord_m27_course_b_01";
      const payB = "pay_m27_course_b_01";

      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      await client.query(`
        INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, razorpay_order_id, razorpay_payment_id, status)
        VALUES
          ($1, 'course', $3, 'M27 Course Main', 1000.00, 'INR', $4, $5, 'captured'),
          ($2, 'course', $3, 'M27 Course Main', 1000.00, 'INR', $6, $7, 'captured');
      `, [USER_A, USER_B, COURSE_MAIN, orderA, payA, orderB, payB]);
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

      await client.query(`
        INSERT INTO public.course_enrollments (user_id, course_id, status, source, order_id)
        VALUES
          ($1, $5, 'active', 'purchase',    $8),
          ($2, $5, 'active', 'purchase',    $9),
          ($3, $5, 'active', 'admin_grant', NULL),
          ($4, $5, 'active', 'cohort',      NULL),
          ($1, $6, 'active', 'admin_grant', $8),
          ($1, $7, 'active', 'cohort',      $8);
      `, [USER_A, USER_B, USER_C, USER_D, COURSE_MAIN, COURSE_ADMIN, COURSE_COHORT, orderA, orderB]);

      // A1. Partial refund (400.00 of 1000.00) must NOT revoke enrollment or decrement enrolled_count
      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
      const partRes = await client.query(`
        SELECT * FROM public.record_credit_note_with_limit($1, 'rfnd_m27_course_part_01', 400.00, 'Partial course refund', $2::uuid, 'INR', NOW());
      `, [payA, USER_A]);
      assert.equal(partRes.rows[0].is_partial, true);
      assert.equal(Number(partRes.rows[0].remaining_balance), 600.00);
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

      let enrA = await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [USER_A, COURSE_MAIN]);
      let cntMain = await client.query("SELECT enrolled_count FROM public.courses WHERE id = $1;", [COURSE_MAIN]);
      assert.equal(enrA.rows[0].status, "active", "A1: Partial refund must leave course enrollment active");
      assert.equal(Number(cntMain.rows[0].enrolled_count), 4, "A1: Partial refund must not decrement enrolled_count");

      // A2. Full remaining refund (600.00 of remaining 600.00) revokes ONLY User A's purchase & decrements enrolled_count once (4 -> 3)
      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
      const fullRes = await client.query(`
        SELECT * FROM public.record_credit_note_with_limit($1, 'rfnd_m27_course_full_02', 600.00, 'Final course refund', $2::uuid, 'INR', NOW());
      `, [payA, USER_A]);
      assert.equal(fullRes.rows[0].is_partial, false);
      assert.equal(Number(fullRes.rows[0].remaining_balance), 0.00);
      assert.equal(fullRes.rows[0].is_idempotent_duplicate, false);
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

      enrA = await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [USER_A, COURSE_MAIN]);
      const enrB = await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [USER_B, COURSE_MAIN]);
      const enrC = await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [USER_C, COURSE_MAIN]);
      const enrD = await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [USER_D, COURSE_MAIN]);
      const enrAAdmin = await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [USER_A, COURSE_ADMIN]);
      const enrACohort = await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [USER_A, COURSE_COHORT]);
      cntMain = await client.query("SELECT enrolled_count FROM public.courses WHERE id = $1;", [COURSE_MAIN]);
      const cntAdmin = await client.query("SELECT enrolled_count FROM public.courses WHERE id = $1;", [COURSE_ADMIN]);
      const cntCohort = await client.query("SELECT enrolled_count FROM public.courses WHERE id = $1;", [COURSE_COHORT]);

      assert.equal(enrA.rows[0].status, "revoked", "A2: Full refund must revoke User A's purchased course enrollment");
      assert.equal(Number(cntMain.rows[0].enrolled_count), 3, "A2: Full refund must decrement COURSE_MAIN enrolled_count exactly once (4 -> 3)");
      assert.equal(enrB.rows[0].status, "active", "A6: User B's purchased enrollment on same course must remain active");
      assert.equal(enrC.rows[0].status, "active", "A5: admin_grant enrollment on same course must remain active");
      assert.equal(enrD.rows[0].status, "active", "A5: cohort enrollment on same course must remain active");
      assert.equal(enrAAdmin.rows[0].status, "active", "A5: User A's admin_grant enrollment (even with matching order_id) must remain active");
      assert.equal(enrACohort.rows[0].status, "active", "A5: User A's cohort enrollment (even with matching order_id) must remain active");
      assert.equal(Number(cntAdmin.rows[0].enrolled_count), 1, "A5: admin_grant course enrolled_count must be untouched");
      assert.equal(Number(cntCohort.rows[0].enrolled_count), 1, "A5: cohort course enrolled_count must be untouched");

      // A3. Replaying the same full refund_id is idempotent (no new credit note, no double decrement)
      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
      const replayRes = await client.query(`
        SELECT * FROM public.record_credit_note_with_limit($1, 'rfnd_m27_course_full_02', 600.00, 'Final course refund', $2::uuid, 'INR', NOW());
      `, [payA, USER_A]);
      assert.equal(replayRes.rows[0].is_idempotent_duplicate, true);
      assert.equal(replayRes.rows[0].credit_note_number, fullRes.rows[0].credit_note_number);
      assert.equal(Number(replayRes.rows[0].remaining_balance), 0.00);
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

      const cnCnt = await client.query("SELECT COUNT(*)::int AS cnt FROM public.credit_notes WHERE payment_id = $1;", [payA]);
      cntMain = await client.query("SELECT enrolled_count FROM public.courses WHERE id = $1;", [COURSE_MAIN]);
      assert.equal(cnCnt.rows[0].cnt, 2, "A3: Replay must not insert a third credit note");
      assert.equal(Number(cntMain.rows[0].enrolled_count), 3, "A3: Replay must not decrement enrolled_count a second time");

      // A4. Post-full-refund extra refund attempt rejected fail-closed with P0001
      await client.query("SAVEPOINT sp_a4_extra;");
      let extraRejected = false;
      try {
        await client.query("SET LOCAL ROLE service_role;");
        await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
        assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
        await client.query(`
          SELECT * FROM public.record_credit_note_with_limit($1, 'rfnd_m27_course_extra_03', 1.00, 'Extra post-full refund', $2::uuid, 'INR', NOW());
        `, [payA, USER_A]);
      } catch (err) {
        if (err.code === "P0001" && /exceeds remaining eligible refundable balance/i.test(err.message)) {
          extraRejected = true;
        } else {
          throw err;
        }
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT sp_a4_extra;");
      }
      assert.ok(extraRejected, "A4: Post-full-refund extra refund must be rejected with P0001");
      console.log("✅ Section A Passed (Course revocation, enrolled_count, idempotency, limit, source & cross-user isolation).");
    } finally {
      await client.query("ROLLBACK;");
    }

    // =========================================================================
    // SECTION B: RESOURCE PURCHASE REVOCATION & UUID PAYMENT IDENTIFIER REGRESSION
    // =========================================================================
    console.log("\n--- Section B: Resource purchase revocation & UUID-lookup regression ---");
    await client.query("BEGIN;");
    try {
      await seedUsers(client, [
        [USER_A, "m27_user_a@example.test", "M27 User A"],
        [USER_B, "m27_user_b@example.test", "M27 User B"]
      ]);

      const RES_1 = "74000000-0000-4000-8000-000000000001";
      const RES_2 = "74000000-0000-4000-8000-000000000002";
      const RES_UUID_REG = "74000000-0000-4000-8000-000000000003";

      await client.query(`
        INSERT INTO public.resources (id, slug, title, status, access_type, price, currency)
        VALUES
          ($1, 'm27-res-1', 'M27 Resource 1', 'published', 'paid', 200.00, 'INR'),
          ($2, 'm27-res-2', 'M27 Resource 2', 'published', 'paid', 300.00, 'INR'),
          ($3, 'm27-res-3', 'M27 Resource UUID Reg', 'published', 'paid', 250.00, 'INR');
      `, [RES_1, RES_2, RES_UUID_REG]);

      // Fulfill via real RPC as service_role for User A (RES_1, RES_2) and User B (RES_1)
      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
      await client.query(
        "SELECT public.fulfill_resource_purchase($1::uuid, $2::uuid, 200.00, 'INR', 'ord_m27_res_a1', 'pay_m27_res_a1', 'User A', 'm27_user_a@example.test', '9999999901', 'M27 Resource 1');",
        [USER_A, RES_1]
      );
      await client.query(
        "SELECT public.fulfill_resource_purchase($1::uuid, $2::uuid, 300.00, 'INR', 'ord_m27_res_a2', 'pay_m27_res_a2', 'User A', 'm27_user_a@example.test', '9999999901', 'M27 Resource 2');",
        [USER_A, RES_2]
      );
      await client.query(
        "SELECT public.fulfill_resource_purchase($1::uuid, $2::uuid, 200.00, 'INR', 'ord_m27_res_b1', 'pay_m27_res_b1', 'User B', 'm27_user_b@example.test', '9999999902', 'M27 Resource 1');",
        [USER_B, RES_1]
      );

      // B1. Partial refund on pay_m27_res_a1 (100.00 / 200.00) preserves active access
      await client.query(
        "SELECT * FROM public.record_credit_note_with_limit('pay_m27_res_a1', 'rfnd_m27_res_part_01', 100.00, 'Partial resource refund', $1::uuid, 'INR', NOW());",
        [USER_A]
      );
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

      let rpA1 = await client.query("SELECT status FROM public.resource_purchases WHERE razorpay_payment_id = 'pay_m27_res_a1';");
      assert.equal(rpA1.rows[0].status, "active", "B1: Partial refund must preserve active resource purchase");

      // B2-B4. Full remaining refund (100.00) revokes ONLY User A's RES_1; User A's RES_2 & User B's RES_1 remain active
      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
      await client.query(
        "SELECT * FROM public.record_credit_note_with_limit('pay_m27_res_a1', 'rfnd_m27_res_full_02', 100.00, 'Full resource refund', $1::uuid, 'INR', NOW());",
        [USER_A]
      );
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

      rpA1 = await client.query("SELECT status FROM public.resource_purchases WHERE razorpay_payment_id = 'pay_m27_res_a1';");
      const rpA2 = await client.query("SELECT status FROM public.resource_purchases WHERE razorpay_payment_id = 'pay_m27_res_a2';");
      const rpB1 = await client.query("SELECT status FROM public.resource_purchases WHERE razorpay_payment_id = 'pay_m27_res_b1';");
      assert.equal(rpA1.rows[0].status, "revoked", "B2: Full refund must revoke User A's matching resource purchase");
      assert.equal(rpA2.rows[0].status, "active", "B4: Another resource purchase by User A must remain active");
      assert.equal(rpB1.rows[0].status, "active", "B3: User B's purchase of the same resource must remain active");

      // B5. Regression test: refund invoked with payments.id UUID when razorpay_order_id and item_id are NULL
      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      const uuidPayRow = await client.query(`
        INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, razorpay_order_id, razorpay_payment_id, status)
        VALUES ($1, 'resource', NULL, 'Legacy Resource Payment', 250.00, 'INR', NULL, 'pay_m27_res_uuid_reg', 'captured')
        RETURNING id;
      `, [USER_A]);
      const uuidPayId = uuidPayRow.rows[0].id;
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

      await client.query(`
        INSERT INTO public.resource_purchases (user_id, resource_id, razorpay_order_id, razorpay_payment_id, amount, currency, status)
        VALUES ($1, $2, NULL, 'pay_m27_res_uuid_reg', 250.00, 'INR', 'active');
      `, [USER_A, RES_UUID_REG]);

      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
      await client.query(
        "SELECT * FROM public.record_credit_note_with_limit($1, 'rfnd_m27_res_uuid_01', 250.00, 'UUID-invoked resource refund', $2::uuid, 'INR', NOW());",
        [uuidPayId, USER_A]
      );
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

      const rpUuid = await client.query("SELECT status FROM public.resource_purchases WHERE razorpay_payment_id = 'pay_m27_res_uuid_reg';");
      assert.equal(rpUuid.rows[0].status, "revoked", "B5: UUID-invoked full refund must revoke resource_purchases via canonical razorpay_payment_id");
      console.log("✅ Section B Passed (Resource revocation, owner/purchase isolation, and UUID payment lookup regression).");
    } finally {
      await client.query("ROLLBACK;");
    }

    // =========================================================================
    // SECTION C: CONSULTATION BOOKING REVOCATION
    // =========================================================================
    console.log("\n--- Section C: Consultation booking revocation across statuses ---");
    await client.query("BEGIN;");
    try {
      await seedUsers(client, [
        [USER_A, "m27_user_a@example.test", "M27 User A"],
        [USER_B, "m27_user_b@example.test", "M27 User B"]
      ]);

      const bookingCases = [
        { code: "BK-M27-CONF", status: "confirmed",          date: "2026-12-20", time: "10:00 AM", user: USER_A, ord: "ord_m27_bk_conf", pay: "pay_m27_bk_conf" },
        { code: "BK-M27-RESC", status: "rescheduled",        date: "2026-12-21", time: "10:00 AM", user: USER_A, ord: "ord_m27_bk_resc", pay: "pay_m27_bk_resc" },
        { code: "BK-M27-RPND", status: "reschedule_pending", date: "2026-12-22", time: "10:00 AM", user: USER_A, ord: "ord_m27_bk_rpnd", pay: "pay_m27_bk_rpnd" },
        { code: "BK-M27-COMP", status: "completed",          date: "2026-12-23", time: "10:00 AM", user: USER_A, ord: "ord_m27_bk_comp", pay: "pay_m27_bk_comp" },
        { code: "BK-M27-OTHR", status: "confirmed",          date: "2026-12-24", time: "10:00 AM", user: USER_B, ord: "ord_m27_bk_othr", pay: "pay_m27_bk_othr" }
      ];

      for (const b of bookingCases) {
        await client.query("SET LOCAL ROLE service_role;");
        await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
        await client.query(`
          INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, razorpay_order_id, razorpay_payment_id, status)
          VALUES ($1, 'consultation', NULL, 'Consultation Booking', 588.82, 'INR', $2, $3, 'captured');
        `, [b.user, b.ord, b.pay]);
        await client.query("RESET ROLE;");
        await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

        await client.query(`
          INSERT INTO public.bookings (
            booking_code, customer_name, customer_email, customer_phone,
            booking_date, booking_time, base_amount, gst_rate, gst_amount, total_amount,
            currency, payment_id, razorpay_order_id, status, user_id,
            slot_start, slot_end
          ) VALUES (
            $1, 'Test Customer', 'm27_user@example.test', '9999999999',
            $2::date, $3, 499.00, 0.18, 89.82, 588.82,
            'INR', $4, $5, $6, $7,
            (($2::text || ' 10:00:00')::timestamp AT TIME ZONE 'Asia/Kolkata'),
            (($2::text || ' 10:30:00')::timestamp AT TIME ZONE 'Asia/Kolkata')
          );
        `, [b.code, b.date, b.time, b.pay, b.ord, b.status, b.user]);
      }

      // C1. Partial refund on confirmed booking leaves status = 'confirmed'
      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
      await client.query(
        "SELECT * FROM public.record_credit_note_with_limit('pay_m27_bk_conf', 'rfnd_m27_bk_conf_part', 200.00, 'Partial consultation refund', $1::uuid, 'INR', NOW());",
        [USER_A]
      );
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

      let bkConf = await client.query("SELECT status FROM public.bookings WHERE booking_code = 'BK-M27-CONF';");
      assert.equal(bkConf.rows[0].status, "confirmed", "C1: Partial refund must NOT cancel confirmed booking");

      // C2. Full refunds cancel confirmed, rescheduled, and reschedule_pending bookings
      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
      await client.query(
        "SELECT * FROM public.record_credit_note_with_limit('pay_m27_bk_conf', 'rfnd_m27_bk_conf_full', 388.82, 'Full refund confirmed', $1::uuid, 'INR', NOW());",
        [USER_A]
      );
      await client.query(
        "SELECT * FROM public.record_credit_note_with_limit('pay_m27_bk_resc', 'rfnd_m27_bk_resc_full', 588.82, 'Full refund rescheduled', $1::uuid, 'INR', NOW());",
        [USER_A]
      );
      await client.query(
        "SELECT * FROM public.record_credit_note_with_limit('pay_m27_bk_rpnd', 'rfnd_m27_bk_rpnd_full', 588.82, 'Full refund reschedule_pending', $1::uuid, 'INR', NOW());",
        [USER_A]
      );
      // C3. Full refund on completed booking leaves status = 'completed'
      await client.query(
        "SELECT * FROM public.record_credit_note_with_limit('pay_m27_bk_comp', 'rfnd_m27_bk_comp_full', 588.82, 'Goodwill refund completed', $1::uuid, 'INR', NOW());",
        [USER_A]
      );
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

      const statusRes = await client.query(
        "SELECT booking_code, status FROM public.bookings WHERE booking_code IN ('BK-M27-CONF', 'BK-M27-RESC', 'BK-M27-RPND', 'BK-M27-COMP', 'BK-M27-OTHR');"
      );
      const bkMap = Object.fromEntries(statusRes.rows.map(r => [r.booking_code, r.status]));
      assert.equal(bkMap["BK-M27-CONF"], "cancelled", "C2: Full refund must cancel confirmed booking");
      assert.equal(bkMap["BK-M27-RESC"], "cancelled", "C2: Full refund must cancel rescheduled booking");
      assert.equal(bkMap["BK-M27-RPND"], "cancelled", "C2: Full refund must cancel reschedule_pending booking");
      assert.equal(bkMap["BK-M27-COMP"], "completed", "C3: Completed booking must remain unchanged on full refund");
      assert.equal(bkMap["BK-M27-OTHR"], "confirmed", "C4: Other user's confirmed booking must remain unchanged");
      console.log("✅ Section C Passed (Consultation booking revocation for eligible statuses, completed & cross-user protection).");
    } finally {
      await client.query("ROLLBACK;");
    }

    // =========================================================================
    // SECTION D: CROSS-USER OWNERSHIP SECURITY
    // =========================================================================
    console.log("\n--- Section D: Cross-user ownership rejection & zero-mutation proof ---");
    await client.query("BEGIN;");
    try {
      await seedUsers(client, [
        [USER_A, "m27_user_a@example.test", "M27 User A"],
        [USER_B, "m27_user_b@example.test", "M27 User B"]
      ]);

      const X_COURSE = "75000000-0000-4000-8000-000000000001";
      const X_RES = "75000000-0000-4000-8000-000000000002";

      await client.query(
        "INSERT INTO public.courses (id, slug, title, status, price, currency, enrolled_count) VALUES ($1, 'm27-x-course', 'M27 Cross Course', 'published', 800.00, 'INR', 1);",
        [X_COURSE]
      );
      await client.query(
        "INSERT INTO public.resources (id, slug, title, status, access_type, price, currency) VALUES ($1, 'm27-x-res', 'M27 Cross Res', 'published', 'paid', 300.00, 'INR');",
        [X_RES]
      );

      // Seed User B's course, resource, and consultation payments & entitlements
      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      await client.query(`
        INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, razorpay_order_id, razorpay_payment_id, status)
        VALUES
          ($1, 'course',       $2, 'M27 Cross Course',       800.00, 'INR', 'ord_x_b_course', 'pay_x_b_course', 'captured'),
          ($1, 'resource',     $3, 'M27 Cross Res',          300.00, 'INR', 'ord_x_b_res',    'pay_x_b_res',    'captured'),
          ($1, 'consultation', NULL, 'M27 Cross Consult',    588.82, 'INR', 'ord_x_b_bk',     'pay_x_b_bk',     'captured');
      `, [USER_B, X_COURSE, X_RES]);
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");

      await client.query(
        "INSERT INTO public.course_enrollments (user_id, course_id, status, source, order_id) VALUES ($1, $2, 'active', 'purchase', 'ord_x_b_course');",
        [USER_B, X_COURSE]
      );
      await client.query(
        "INSERT INTO public.resource_purchases (user_id, resource_id, razorpay_order_id, razorpay_payment_id, amount, currency, status) VALUES ($1, $2, 'ord_x_b_res', 'pay_x_b_res', 300.00, 'INR', 'active');",
        [USER_B, X_RES]
      );
      await client.query(`
        INSERT INTO public.bookings (
          booking_code, customer_name, customer_email, customer_phone,
          booking_date, booking_time, base_amount, gst_rate, gst_amount, total_amount,
          currency, payment_id, razorpay_order_id, status, user_id,
          slot_start, slot_end
        ) VALUES (
          'BK-M27-XB', 'User B', 'm27_user_b@example.test', '9999999902',
          '2026-12-28', '11:00 AM', 499.00, 0.18, 89.82, 588.82,
          'INR', 'pay_x_b_bk', 'ord_x_b_bk', 'confirmed', $1,
          ('2026-12-28 11:00:00'::timestamp AT TIME ZONE 'Asia/Kolkata'),
          ('2026-12-28 11:30:00'::timestamp AT TIME ZONE 'Asia/Kolkata')
        );
      `, [USER_B]);

      for (const [targetPay, rfndId, amt] of [
        ["pay_x_b_course", "rfnd_x_hijack_course", 800.00],
        ["pay_x_b_res", "rfnd_x_hijack_res", 300.00],
        ["pay_x_b_bk", "rfnd_x_hijack_bk", 588.82]
      ]) {
        await client.query("SAVEPOINT sp_x_hijack;");
        let hijackRejected = false;
        try {
          await client.query("SET LOCAL ROLE service_role;");
          await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
          assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
          await client.query(
            "SELECT * FROM public.record_credit_note_with_limit($1, $2, $3, 'Unauthorized hijack', $4::uuid, 'INR', NOW());",
            [targetPay, rfndId, amt, USER_A]
          );
        } catch (err) {
          if (err.code === "P0001" && /Ownership mismatch/i.test(err.message)) {
            hijackRejected = true;
          } else {
            throw err;
          }
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT sp_x_hijack;");
        }
        assert.ok(hijackRejected, `D1: User A passing p_user_id=USER_A for User B's ${targetPay} must fail with P0001`);
      }

      // Verify zero mutations to User B's payments, credit_notes, course_enrollments, resource_purchases, and bookings
      const bPayStatuses = await client.query(
        "SELECT status FROM public.payments WHERE razorpay_payment_id IN ('pay_x_b_course', 'pay_x_b_res', 'pay_x_b_bk');"
      );
      assert.ok(bPayStatuses.rows.every(r => r.status === "captured"), "D2: User B payments must remain captured");
      const bCnCount = await client.query(
        "SELECT COUNT(*)::int AS cnt FROM public.credit_notes WHERE payment_id IN ('pay_x_b_course', 'pay_x_b_res', 'pay_x_b_bk');"
      );
      assert.equal(bCnCount.rows[0].cnt, 0, "D2: Zero credit notes may be created on rejected cross-user refund");
      assert.equal((await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [USER_B, X_COURSE])).rows[0].status, "active");
      assert.equal(Number((await client.query("SELECT enrolled_count FROM public.courses WHERE id = $1;", [X_COURSE])).rows[0].enrolled_count), 1);
      assert.equal((await client.query("SELECT status FROM public.resource_purchases WHERE razorpay_payment_id = 'pay_x_b_res';")).rows[0].status, "active");
      assert.equal((await client.query("SELECT status FROM public.bookings WHERE booking_code = 'BK-M27-XB';")).rows[0].status, "confirmed");
      console.log("✅ Section D Passed (Cross-user refund hijack rejected with P0001 and zero mutations across all 3 entitlement types).");
    } finally {
      await client.query("ROLLBACK;");
    }

    // =========================================================================
    // SECTION E: MULTI-CLIENT REFUND CONCURRENCY (COMMITTED SEED + CLEANUP)
    // =========================================================================
    console.log("\n--- Section E: Multi-client refund concurrency (same refund_id, over-limit partials, competing full refunds) ---");
    await client.query("BEGIN;");
    await client.query("DELETE FROM public.credit_notes WHERE payment_id = ANY($1::text[]);", [CONC_PAY_IDS]);
    await client.query("DELETE FROM public.course_enrollments WHERE course_id = ANY($1::uuid[]);", [CONC_COURSES]);
    await client.query("DELETE FROM public.payments WHERE razorpay_payment_id = ANY($1::text[]);", [CONC_PAY_IDS]);
    await client.query("DELETE FROM public.courses WHERE id = ANY($1::uuid[]);", [CONC_COURSES]);
    await seedUsers(client, [
      [CONC_USER_1, "m27_conc_1@example.test", "M27 Conc Student"],
      [CONC_USER_COHORT, "m27_conc_cohort@example.test", "M27 Conc Cohort"]
    ]);

    for (let i = 0; i < 3; i++) {
      await client.query(
        `INSERT INTO public.courses (id, slug, title, status, price, currency, enrolled_count)
         VALUES ($1, $2, $3, 'published', 1000.00, 'INR', 2);`,
        [CONC_COURSES[i], `m27-conc-course-${i + 1}`, `M27 Concurrency Course ${i + 1}`]
      );
      await client.query("SET LOCAL ROLE service_role;");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      await client.query(
        `INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, razorpay_order_id, razorpay_payment_id, status)
         VALUES ($1, 'course', $2, $3, 1000.00, 'INR', $4, $5, 'captured');`,
        [CONC_USER_1, CONC_COURSES[i], `M27 Concurrency Course ${i + 1}`, CONC_ORD_IDS[i], CONC_PAY_IDS[i]]
      );
      await client.query("RESET ROLE;");
      await client.query("SELECT set_config('request.jwt.claim.role', '', true);");
      await client.query(
        `INSERT INTO public.course_enrollments (user_id, course_id, status, source, order_id)
         VALUES
           ($1, $3, 'active', 'purchase', $4),
           ($2, $3, 'active', 'cohort',   NULL);`,
        [CONC_USER_1, CONC_USER_COHORT, CONC_COURSES[i], CONC_ORD_IDS[i]]
      );
    }
    await client.query("COMMIT;");
    concurrencySeedCommitted = true;

    const runRefundWorker = async (pgClient, barrier, payId, rfndId, amount) => {
      await pgClient.query("BEGIN;");
      try {
        await pgClient.query("SET LOCAL ROLE service_role;");
        await pgClient.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
        assert.equal((await pgClient.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
        await barrier.wait();
        const res = await pgClient.query(
          "SELECT * FROM public.record_credit_note_with_limit($1, $2, $3, 'Concurrent refund test', $4::uuid, 'INR', NOW());",
          [payId, rfndId, amount, CONC_USER_1]
        );
        await pgClient.query("COMMIT;");
        return res.rows[0];
      } catch (err) {
        barrier.abort(err);
        await pgClient.query("ROLLBACK;").catch(() => {});
        throw err;
      }
    };

    // E1. Two simultaneous full-refund requests using the SAME refund_id
    const b1 = createBarrier(2);
    const [e1a, e1b] = await Promise.allSettled([
      runRefundWorker(concClient1, b1, CONC_PAY_IDS[0], "rfnd_m27_conc_same_01", 1000.00),
      runRefundWorker(concClient2, b1, CONC_PAY_IDS[0], "rfnd_m27_conc_same_01", 1000.00)
    ]);
    assert.equal(e1a.status, "fulfilled", `E1 worker 1 failed: ${e1a.reason?.message}`);
    assert.equal(e1b.status, "fulfilled", `E1 worker 2 failed: ${e1b.reason?.message}`);
    assert.equal(e1a.value.credit_note_number, e1b.value.credit_note_number, "E1: Both workers must resolve to identical credit_note_number");
    assert.deepEqual(
      [e1a.value.is_idempotent_duplicate, e1b.value.is_idempotent_duplicate].sort(),
      [false, true],
      "E1: Exactly one fresh creation and one idempotent replay required"
    );
    assert.equal((await client.query("SELECT COUNT(*)::int AS cnt FROM public.credit_notes WHERE payment_id = $1;", [CONC_PAY_IDS[0]])).rows[0].cnt, 1, "E1: Exactly 1 credit note persisted");
    assert.equal((await client.query("SELECT status FROM public.payments WHERE razorpay_payment_id = $1;", [CONC_PAY_IDS[0]])).rows[0].status, "refunded");
    assert.equal((await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [CONC_USER_1, CONC_COURSES[0]])).rows[0].status, "revoked");
    assert.equal((await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [CONC_USER_COHORT, CONC_COURSES[0]])).rows[0].status, "active");
    assert.equal(Number((await client.query("SELECT enrolled_count FROM public.courses WHERE id = $1;", [CONC_COURSES[0]])).rows[0].enrolled_count), 1, "E1: enrolled_count must decrement strictly once (2 -> 1)");

    // E2. Two simultaneous partial refunds (600.00 + 600.00 > 1000.00)
    const b2 = createBarrier(2);
    const [e2a, e2b] = await Promise.allSettled([
      runRefundWorker(concClient1, b2, CONC_PAY_IDS[1], "rfnd_m27_conc_over_a", 600.00),
      runRefundWorker(concClient2, b2, CONC_PAY_IDS[1], "rfnd_m27_conc_over_b", 600.00)
    ]);
    const e2Fulfilled = [e2a, e2b].filter(r => r.status === "fulfilled");
    const e2Rejected = [e2a, e2b].filter(r => r.status === "rejected");
    assert.equal(e2Fulfilled.length, 1, "E2: Exactly 1 of 2 conflicting 600+600 partial refunds must succeed");
    assert.equal(e2Rejected.length, 1, "E2: Exactly 1 of 2 conflicting 600+600 partial refunds must be rejected");
    assert.equal(e2Rejected[0].reason.code, "P0001", `E2: Rejected worker must fail with P0001, got ${e2Rejected[0].reason.code}`);
    assert.match(e2Rejected[0].reason.message, /exceeds remaining eligible refundable balance/i);
    assert.equal(Number((await client.query("SELECT COALESCE(SUM(amount), 0) AS total FROM public.credit_notes WHERE payment_id = $1;", [CONC_PAY_IDS[1]])).rows[0].total), 600.00, "E2: Ledger sum must be exactly 600.00");
    assert.equal((await client.query("SELECT status FROM public.payments WHERE razorpay_payment_id = $1;", [CONC_PAY_IDS[1]])).rows[0].status, "captured", "E2: Payment must remain captured");
    assert.equal((await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [CONC_USER_1, CONC_COURSES[1]])).rows[0].status, "active", "E2: Enrollment must remain active after partial refund");
    assert.equal(Number((await client.query("SELECT enrolled_count FROM public.courses WHERE id = $1;", [CONC_COURSES[1]])).rows[0].enrolled_count), 2, "E2: enrolled_count must remain 2");

    // E3. Two simultaneous full-refund requests with DISTINCT refund_ids
    const b3 = createBarrier(2);
    const [e3a, e3b] = await Promise.allSettled([
      runRefundWorker(concClient1, b3, CONC_PAY_IDS[2], "rfnd_m27_conc_full_a", 1000.00),
      runRefundWorker(concClient2, b3, CONC_PAY_IDS[2], "rfnd_m27_conc_full_b", 1000.00)
    ]);
    const e3Fulfilled = [e3a, e3b].filter(r => r.status === "fulfilled");
    const e3Rejected = [e3a, e3b].filter(r => r.status === "rejected");
    assert.equal(e3Fulfilled.length, 1, "E3: Exactly 1 competing full-refund request must succeed");
    assert.equal(e3Rejected.length, 1, "E3: Competing second full-refund request must fail closed");
    assert.equal(e3Rejected[0].reason.code, "P0001");
    assert.match(e3Rejected[0].reason.message, /exceeds remaining eligible refundable balance/i);
    assert.equal((await client.query("SELECT COUNT(*)::int AS cnt FROM public.credit_notes WHERE payment_id = $1;", [CONC_PAY_IDS[2]])).rows[0].cnt, 1, "E3: Exactly 1 credit note persisted");
    assert.equal((await client.query("SELECT status FROM public.payments WHERE razorpay_payment_id = $1;", [CONC_PAY_IDS[2]])).rows[0].status, "refunded");
    assert.equal((await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [CONC_USER_1, CONC_COURSES[2]])).rows[0].status, "revoked");
    assert.equal((await client.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [CONC_USER_COHORT, CONC_COURSES[2]])).rows[0].status, "active");
    assert.equal(Number((await client.query("SELECT enrolled_count FROM public.courses WHERE id = $1;", [CONC_COURSES[2]])).rows[0].enrolled_count), 1, "E3: enrolled_count must decrement strictly once (2 -> 1)");
    console.log("✅ Section E Passed (All 3 multi-client concurrent refund scenarios preserved financial & entitlement integrity).");

    // =========================================================================
    // SECTION F: COUPON REDEMPTIONS RLS, TABLE GRANTS & FUNCTION ACLS
    // =========================================================================
    console.log("\n--- Section F: public.coupon_redemptions RLS & ACL enforcement ---");
    await client.query("BEGIN;");
    try {
      await seedUsers(client, [
        [USER_A, "m27_user_a@example.test", "M27 User A"],
        [USER_B, "m27_user_b@example.test", "M27 User B"],
        [ADMIN_USER, "admin@digitalmuid.com", "M27 Admin"]
      ]);

      // F0. Verify catalog metadata: RLS enabled, exact policies, table privileges, and function ACLs
      const rlsFlag = await client.query(`
        SELECT c.relrowsecurity
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'coupon_redemptions';
      `);
      assert.equal(rlsFlag.rows[0]?.relrowsecurity, true, "F0: RLS must be enabled on public.coupon_redemptions");

      const policiesRes = await client.query(`
        SELECT policyname, cmd, roles, qual, with_check
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public' AND tablename = 'coupon_redemptions'
        ORDER BY policyname ASC;
      `);
      const policyNames = policiesRes.rows.map(r => r.policyname);
      assert.deepEqual(policyNames, ["Admin All Redemptions", "Users Read Own Redemptions"], "F0: Legacy 'Users Manage Own Redemptions' must be removed and replaced with exact 2 hardened policies");

      for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        const anonPriv = await client.query(`SELECT pg_catalog.has_table_privilege('anon', 'public.coupon_redemptions', '${priv}') AS p;`);
        assert.equal(anonPriv.rows[0].p, false, `F0: anon must NOT have ${priv} on public.coupon_redemptions`);
      }

      // F6. Post-migration function ACL check on record_credit_note_with_limit
      assert.equal((await client.query("SELECT pg_catalog.has_function_privilege('anon', 'public.record_credit_note_with_limit(text,text,numeric,text,uuid,text,timestamp with time zone)', 'EXECUTE') AS p;")).rows[0].p, false);
      assert.equal((await client.query("SELECT pg_catalog.has_function_privilege('authenticated', 'public.record_credit_note_with_limit(text,text,numeric,text,uuid,text,timestamp with time zone)', 'EXECUTE') AS p;")).rows[0].p, false);
      assert.equal((await client.query("SELECT pg_catalog.has_function_privilege('service_role', 'public.record_credit_note_with_limit(text,text,numeric,text,uuid,text,timestamp with time zone)', 'EXECUTE') AS p;")).rows[0].p, true);

      // Seed coupon and redemptions for User A and User B
      const COUPON_ID = "76000000-0000-4000-8000-000000000001";
      await client.query(`
        INSERT INTO public.coupons (id, code, discount_type, discount_value, status)
        VALUES ($1, 'M27SAVE20', 'percentage', 20.00, 'active');
      `, [COUPON_ID]);

      const redARow = await client.query(`
        INSERT INTO public.coupon_redemptions (coupon_id, user_id, order_id, discount_amount)
        VALUES ($1, $2, 'ord_m27_cpn_a', 100.00)
        RETURNING id;
      `, [COUPON_ID, USER_A]);
      const redAId = redARow.rows[0].id;

      const redBRow = await client.query(`
        INSERT INTO public.coupon_redemptions (coupon_id, user_id, order_id, discount_amount)
        VALUES ($1, $2, 'ord_m27_cpn_b', 150.00)
        RETURNING id;
      `, [COUPON_ID, USER_B]);
      const redBId = redBRow.rows[0].id;

      // F1. anon role: SELECT/INSERT/UPDATE/DELETE all denied with SQLSTATE 42501
      await client.query("SAVEPOINT sp_f1_anon;");
      await client.query("SET LOCAL ROLE anon;");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "anon");
      await client.query("SELECT set_config('request.jwt.claims', '', true);");
      await client.query("SELECT set_config('request.jwt.claim.sub', '', true);");
      await client.query("SELECT set_config('request.jwt.claim.role', 'anon', true);");

      for (const [label, sql, params] of [
        ["anon SELECT", "SELECT * FROM public.coupon_redemptions;", []],
        ["anon INSERT", "INSERT INTO public.coupon_redemptions (coupon_id, user_id, order_id, discount_amount) VALUES ($1, $2, 'ord_anon_atk', 50.00);", [COUPON_ID, USER_A]],
        ["anon UPDATE", "UPDATE public.coupon_redemptions SET discount_amount = 999.00 WHERE id = $1;", [redAId]],
        ["anon DELETE", "DELETE FROM public.coupon_redemptions WHERE id = $1;", [redAId]],
        ["anon EXEC record_credit_note_with_limit", "SELECT * FROM public.record_credit_note_with_limit('pay_anon_atk', 'rfnd_anon_atk', 10.00);", []]
      ]) {
        await client.query("SAVEPOINT sp_anon_op;");
        let denied = false;
        try {
          await client.query(sql, params);
        } catch (err) {
          if (err.code === "42501") denied = true;
          else throw err;
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT sp_anon_op;");
        }
        assert.ok(denied, `F1: ${label} must be denied with SQLSTATE 42501`);
      }
      await client.query("ROLLBACK TO SAVEPOINT sp_f1_anon;");

      // F2. authenticated User A (non-admin): read-only own rows, zero cross-user visibility, zero writes
      const userAJwt = JSON.stringify({ sub: USER_A, role: "authenticated", email: "m27_user_a@example.test", app_metadata: { role: "student" } });
      await client.query("SAVEPOINT sp_f2_user_a;");
      await client.query("SET LOCAL ROLE authenticated;");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "authenticated");
      await client.query("SELECT set_config('request.jwt.claims', $1, true);", [userAJwt]);
      await client.query("SELECT set_config('request.jwt.claim.sub', $1, true);", [USER_A]);
      await client.query("SELECT set_config('request.jwt.claim.role', 'authenticated', true);");

      assert.equal((await client.query("SELECT public.is_admin() AS is_admin;")).rows[0].is_admin, false, "F2: User A must not be admin");

      const aVisible = await client.query("SELECT id, user_id, discount_amount FROM public.coupon_redemptions;");
      assert.equal(aVisible.rows.length, 1, "F2: User A must see exactly 1 own coupon redemption");
      assert.equal(aVisible.rows[0].id, redAId);
      assert.equal((await client.query("SELECT COUNT(*)::int AS cnt FROM public.coupon_redemptions WHERE user_id = $1;", [USER_B])).rows[0].cnt, 0, "F2: User A must see 0 of User B's redemptions");

      // Student INSERT own user_id -> blocked by RLS (42501)
      await client.query("SAVEPOINT sp_a_ins_own;");
      let aInsOwnDenied = false;
      try {
        await client.query("INSERT INTO public.coupon_redemptions (coupon_id, user_id, order_id, discount_amount) VALUES ($1, $2, 'ord_a_forged_own', 99.00);", [COUPON_ID, USER_A]);
      } catch (err) {
        if (err.code === "42501") aInsOwnDenied = true;
        else throw err;
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT sp_a_ins_own;");
      }
      assert.ok(aInsOwnDenied, "F2: Non-admin student INSERT for own user_id must be denied by RLS with 42501");

      // Student INSERT User B's user_id -> blocked by RLS (42501)
      await client.query("SAVEPOINT sp_a_ins_other;");
      let aInsOtherDenied = false;
      try {
        await client.query("INSERT INTO public.coupon_redemptions (coupon_id, user_id, order_id, discount_amount) VALUES ($1, $2, 'ord_a_forged_b', 99.00);", [COUPON_ID, USER_B]);
      } catch (err) {
        if (err.code === "42501") aInsOtherDenied = true;
        else throw err;
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT sp_a_ins_other;");
      }
      assert.ok(aInsOtherDenied, "F2: Non-admin student INSERT for User B must be denied by RLS with 42501");

      // Student UPDATE & DELETE on own row and User B's row must affect 0 rows (and verify persisted DB state unchanged!)
      const updOwn = await client.query("UPDATE public.coupon_redemptions SET discount_amount = 999.00 WHERE id = $1;", [redAId]);
      const updOther = await client.query("UPDATE public.coupon_redemptions SET discount_amount = 999.00 WHERE id = $1;", [redBId]);
      const delOwn = await client.query("DELETE FROM public.coupon_redemptions WHERE id = $1;", [redAId]);
      const delOther = await client.query("DELETE FROM public.coupon_redemptions WHERE id = $1;", [redBId]);
      assert.equal(updOwn.rowCount, 0, "F2: Non-admin UPDATE on own redemption must affect 0 rows");
      assert.equal(updOther.rowCount, 0, "F2: Non-admin UPDATE on User B redemption must affect 0 rows");
      assert.equal(delOwn.rowCount, 0, "F2: Non-admin DELETE on own redemption must affect 0 rows");
      assert.equal(delOther.rowCount, 0, "F2: Non-admin DELETE on User B redemption must affect 0 rows");

      await client.query("RESET ROLE;");
      const verifyAfterStudent = await client.query("SELECT id, discount_amount FROM public.coupon_redemptions WHERE id IN ($1, $2);", [redAId, redBId]);
      assert.equal(verifyAfterStudent.rows.length, 2, "F2: Both rows must still exist after blocked student DELETE attempts");
      const verifyMap = Object.fromEntries(verifyAfterStudent.rows.map(r => [r.id, Number(r.discount_amount)]));
      assert.equal(verifyMap[redAId], 100.00, "F2: User A row discount_amount must remain 100.00 after blocked student UPDATE");
      assert.equal(verifyMap[redBId], 150.00, "F2: User B row discount_amount must remain 150.00 after blocked student UPDATE");
      await client.query("ROLLBACK TO SAVEPOINT sp_f2_user_a;");

      // F3. authenticated User B (non-admin): sees only User B's row, 0 of User A's
      const userBJwt = JSON.stringify({ sub: USER_B, role: "authenticated", email: "m27_user_b@example.test", app_metadata: { role: "student" } });
      await client.query("SAVEPOINT sp_f3_user_b;");
      await client.query("SET LOCAL ROLE authenticated;");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "authenticated");
      await client.query("SELECT set_config('request.jwt.claims', $1, true);", [userBJwt]);
      await client.query("SELECT set_config('request.jwt.claim.sub', $1, true);", [USER_B]);
      await client.query("SELECT set_config('request.jwt.claim.role', 'authenticated', true);");
      assert.equal((await client.query("SELECT public.is_admin() AS is_admin;")).rows[0].is_admin, false);
      const bVisible = await client.query("SELECT id FROM public.coupon_redemptions;");
      assert.equal(bVisible.rows.length, 1);
      assert.equal(bVisible.rows[0].id, redBId);
      assert.equal((await client.query("SELECT COUNT(*)::int AS cnt FROM public.coupon_redemptions WHERE user_id = $1;", [USER_A])).rows[0].cnt, 0);
      await client.query("ROLLBACK TO SAVEPOINT sp_f3_user_b;");

      // F4. authenticated Admin (public.is_admin() = true): full SELECT/INSERT/UPDATE/DELETE verified on real persisted rows
      const adminJwt = JSON.stringify({ sub: ADMIN_USER, role: "authenticated", email: "admin@digitalmuid.com", app_metadata: { role: "admin" } });
      await client.query("SAVEPOINT sp_f4_admin;");
      await client.query("SET LOCAL ROLE authenticated;");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "authenticated");
      await client.query("SELECT set_config('request.jwt.claims', $1, true);", [adminJwt]);
      await client.query("SELECT set_config('request.jwt.claim.sub', $1, true);", [ADMIN_USER]);
      await client.query("SELECT set_config('request.jwt.claim.role', 'authenticated', true);");
      assert.equal((await client.query("SELECT public.is_admin() AS is_admin;")).rows[0].is_admin, true, "F4: Admin JWT must evaluate public.is_admin() = true");

      const admSelect = await client.query("SELECT COUNT(*)::int AS cnt FROM public.coupon_redemptions WHERE id IN ($1, $2);", [redAId, redBId]);
      assert.equal(admSelect.rows[0].cnt, 2, "F4: Admin must see both User A and User B redemptions");

      const admIns = await client.query(
        "INSERT INTO public.coupon_redemptions (coupon_id, user_id, order_id, discount_amount) VALUES ($1, $2, 'ord_m27_admin_ins', 75.00) RETURNING id;",
        [COUPON_ID, USER_A]
      );
      const admInsId = admIns.rows[0].id;
      const admUpd = await client.query(
        "UPDATE public.coupon_redemptions SET discount_amount = 80.00 WHERE id = $1 RETURNING discount_amount;",
        [admInsId]
      );
      assert.equal(admUpd.rowCount, 1);
      assert.equal(Number(admUpd.rows[0].discount_amount), 80.00, "F4: Admin UPDATE must mutate discount_amount to 80.00");

      const admDel = await client.query("DELETE FROM public.coupon_redemptions WHERE id = $1;", [admInsId]);
      assert.equal(admDel.rowCount, 1, "F4: Admin DELETE must remove the inserted row");
      assert.equal((await client.query("SELECT COUNT(*)::int AS cnt FROM public.coupon_redemptions WHERE id = $1;", [admInsId])).rows[0].cnt, 0);
      await client.query("ROLLBACK TO SAVEPOINT sp_f4_admin;");

      // F5. service_role with JWT subject still set to User B (proves real BYPASSRLS)
      await client.query("SAVEPOINT sp_f5_svc;");
      await client.query("SET LOCAL ROLE service_role;");
      assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
      await client.query("SELECT set_config('request.jwt.claims', $1, true);", [userBJwt]);
      await client.query("SELECT set_config('request.jwt.claim.sub', $1, true);", [USER_B]);
      await client.query("SELECT set_config('request.jwt.claim.role', 'authenticated', true);");

      const svcSelect = await client.query("SELECT COUNT(*)::int AS cnt FROM public.coupon_redemptions WHERE id IN ($1, $2);", [redAId, redBId]);
      assert.equal(svcSelect.rows[0].cnt, 2, "F5: service_role must bypass RLS and see all users' redemptions");

      const svcIns = await client.query(
        "INSERT INTO public.coupon_redemptions (coupon_id, user_id, order_id, discount_amount) VALUES ($1, $2, 'ord_m27_svc_ins', 60.00) RETURNING id;",
        [COUPON_ID, USER_A]
      );
      const svcInsId = svcIns.rows[0].id;
      const svcUpd = await client.query("UPDATE public.coupon_redemptions SET discount_amount = 65.00 WHERE id = $1 RETURNING discount_amount;", [svcInsId]);
      assert.equal(Number(svcUpd.rows[0].discount_amount), 65.00);
      const svcDel = await client.query("DELETE FROM public.coupon_redemptions WHERE id = $1;", [svcInsId]);
      assert.equal(svcDel.rowCount, 1);
      await client.query("ROLLBACK TO SAVEPOINT sp_f5_svc;");

      console.log("✅ Section F Passed (coupon_redemptions RLS & ACLs verified across anon, User A, User B, Admin, and service_role).");
    } finally {
      await client.query("ROLLBACK;");
    }

    console.log("\n======================================================================");
    console.log("SUCCESS: ALL MIGRATION 20261205000002 POSTGRESQL 17 RUNTIME TESTS PASSED");
    console.log("======================================================================");
  } catch (err) {
    console.error("❌ Migration 20261205000002 runtime test failed:", err.message);
    process.exitCode = 1;
  } finally {
    if (concurrencySeedCommitted) {
      try {
        await client.query("BEGIN;");
        await client.query("DELETE FROM public.credit_notes WHERE payment_id = ANY($1::text[]);", [CONC_PAY_IDS]);
        await client.query("DELETE FROM public.course_enrollments WHERE course_id = ANY($1::uuid[]);", [CONC_COURSES]);
        await client.query("DELETE FROM public.payments WHERE razorpay_payment_id = ANY($1::text[]);", [CONC_PAY_IDS]);
        await client.query("DELETE FROM public.courses WHERE id = ANY($1::uuid[]);", [CONC_COURSES]);
        await client.query("DELETE FROM public.profiles WHERE id = ANY($1::uuid[]);", [[CONC_USER_1, CONC_USER_COHORT]]);
        await client.query("DELETE FROM auth.users WHERE id = ANY($1::uuid[]);", [[CONC_USER_1, CONC_USER_COHORT]]);
        await client.query("COMMIT;");
      } catch {}
    }
    await concClient1.end().catch(() => {});
    await concClient2.end().catch(() => {});
    await client.end().catch(() => {});
  }
}

await runMigration27RuntimeTests();
