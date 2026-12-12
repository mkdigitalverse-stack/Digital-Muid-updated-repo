/**
 * DIGITALMUID V4.3 — REAL POSTGRESQL PAYMENT FULFILLMENT, CONCURRENCY, CREDIT NOTE & REFUND TESTS
 * File: tests/postgres_payment_fulfillment_test.mjs
 *
 * Verifies against disposable PostgreSQL 17 service:
 *   1. Exact RPC signatures in information_schema.routines / pg_proc for:
 *      - public.fulfill_course_enrollment(uuid, uuid, numeric, text, text, text)
 *      - public.fulfill_consultation_payment(uuid, text, text, numeric, text, jsonb, uuid)
 *      - public.fulfill_resource_purchase(uuid, uuid, numeric, text, text, text, text, text, text, text)
 *      - public.record_credit_note_with_limit(text, text, numeric, text, uuid, text, timestamp with time zone)
 *   2. Explicit transaction role authorization tests:
 *      - BEGIN explicit transaction before SET LOCAL ROLE or SAVEPOINT
 *      - Verify current_user === 'authenticated' and prove authenticated is denied with SQLSTATE 42501
 *        for both fulfill_course_enrollment and record_credit_note_with_limit
 *      - Verify current_user === 'service_role' and prove service_role succeeds as service_role
 *        using dedicated unique identities (user 40000000-0000-4000-8000-000000000004, course 41000000-0000-4000-8000-000000000041)
 *      - Roll back role authorization tests safely
 *   3. Multi-client concurrent course enrollment test:
 *      - Uses unique, separate test identities (user 50000000-0000-4000-8000-000000000005, course 51000000-0000-4000-8000-000000000051)
 *        never touched by the service_role positive test
 *      - Seeds course & user rows and COMMITs setup before starting competing transactions so both independent clients see the committed seed
 *      - Uses two independent pg.Client connections coordinated by a genuine synchronization barrier
 *      - Asserts the expected result of BOTH concurrent calls (both fulfill with success === true; exactly one has already_fulfilled === false and one has already_fulfilled === true)
 *      - Verifies persisted state (exactly 1 payment row, 1 active course_enrollments row, enrolled_count === 1) and cleans up
 *   4. Consultation & Resource payment fulfillment and idempotent duplicate execution
 *   5. Credit note creation and full refund workflow tests via public.record_credit_note_with_limit:
 *      - Partial refund: GST 18% base/tax math, is_partial = true, remaining_balance deduction, payment status remains 'captured'
 *      - Exact idempotent duplicate refund retry: returns same credit_note_number, is_idempotent_duplicate = true, no extra balance deduction
 *      - Mismatched retry amount rejection (SQLSTATE P0001)
 *      - Cross-payment refund_id reuse rejection (SQLSTATE P0001)
 *      - Ownership hijack rejection (SQLSTATE P0001)
 *      - Over-refund / limit & overflow rejection (SQLSTATE P0001)
 *      - Full remaining balance refund: transitions public.payments.status to 'refunded', populates public.payments.credit_note_number, preserves original invoice_number, remaining_balance = 0.00, is_partial = false.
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

function createBarrier(parties, timeoutMs = 15000) {
  let count = 0;
  let settled = false;
  let resolveBarrier;
  let rejectBarrier;
  const promise = new Promise((resolve, reject) => {
    resolveBarrier = resolve;
    rejectBarrier = reject;
  });
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectBarrier(new Error(`Synchronization barrier timed out after ${timeoutMs}ms (${count}/${parties} workers arrived)`));
    }
  }, timeoutMs);
  if (typeof timer.unref === "function") timer.unref();

  return {
    wait: async () => {
      count += 1;
      if (count === parties && !settled) {
        settled = true;
        clearTimeout(timer);
        resolveBarrier();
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

async function runRealPaymentTests() {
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

  const setupClient = new Client({ connectionString: safety.connectionString });
  const client1 = new Client({ connectionString: safety.connectionString });
  const client2 = new Client({ connectionString: safety.connectionString });

  const CONCURRENCY_USER_ID = "50000000-0000-4000-8000-000000000005";
  const CONCURRENCY_COURSE_ID = "51000000-0000-4000-8000-000000000051";
  const CONCURRENCY_ORDER_ID = "order_concurrent_isolated_51";
  const CONCURRENCY_PAY_ID = "pay_concurrent_isolated_51";

  let setupCommitted = false;

  try {
    await setupClient.connect();
    await client1.connect();
    await client2.connect();

    const dbCheckResult = await setupClient.query("SELECT current_database() AS db_name;");
    validateDatabaseIdentity(dbCheckResult.rows[0]?.db_name, safety.expectedDbName);

    const verRes = await setupClient.query(`
      SELECT
        pg_catalog.version() AS full_version,
        pg_catalog.current_setting('server_version') AS server_version,
        (pg_catalog.current_setting('server_version_num')::integer / 10000) AS major_version;
    `);
    validateServerVersion17(verRes.rows?.[0]);

    const srvAddrRes = await setupClient.query("SELECT COALESCE(host(pg_catalog.inet_server_addr()), 'unix-socket') AS srv_addr;");
    validatePostgresServerIp(srvAddrRes.rows?.[0]?.srv_addr, dockerBridgeConfig);

    console.log("=== STARTING PAYMENT FULFILLMENT, CONCURRENCY, CREDIT NOTE & REFUND TESTS ===");

    // -------------------------------------------------------------------------
    // TEST 1: Verify exact canonical RPC signatures in pg_proc
    // -------------------------------------------------------------------------
    console.log("Running Test 1: Inspecting payment fulfillment & credit-note/refund RPC signatures...");
    const sigRes = await setupClient.query(`
      SELECT
        n.nspname || '.' || p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')' AS signature
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN (
          'fulfill_consultation_payment',
          'fulfill_course_enrollment',
          'fulfill_resource_purchase',
          'record_credit_note_with_limit'
        )
      ORDER BY p.proname ASC;
    `);

    const foundSignatures = sigRes.rows.map(r => r.signature);
    const expectedSignatures = [
      "public.fulfill_consultation_payment(uuid, text, text, numeric, text, jsonb, uuid)",
      "public.fulfill_course_enrollment(uuid, uuid, numeric, text, text, text)",
      "public.fulfill_resource_purchase(uuid, uuid, numeric, text, text, text, text, text, text, text)",
      "public.record_credit_note_with_limit(text, text, numeric, text, uuid, text, timestamp with time zone)"
    ];
    assert.deepEqual(foundSignatures, expectedSignatures, "All 4 exact payment & refund RPC signatures must exist in public schema");
    console.log("✅ Test 1 Passed.");

    // -------------------------------------------------------------------------
    // TEST 2: Explicit Transaction Role Authorization Tests (authenticated denied 42501, service_role succeeds)
    // -------------------------------------------------------------------------
    console.log("Running Test 2: Role authorization tests (explicit transaction, current_user verification, 42501 denial, service_role success)...");
    const SVC_POS_USER_ID = "40000000-0000-4000-8000-000000000004";
    const SVC_POS_COURSE_ID = "41000000-0000-4000-8000-000000000041";
    const SVC_POS_ORDER_ID = "order_svc_role_pos_41";
    const SVC_POS_PAY_ID = "pay_svc_role_pos_41";

    // 2A. Authenticated role denial test inside explicit transaction
    await setupClient.query("BEGIN;");
    try {
      await setupClient.query("SET LOCAL ROLE authenticated;");
      const roleCheckAuth = await setupClient.query("SELECT current_user AS cu;");
      assert.equal(roleCheckAuth.rows[0].cu, "authenticated", "current_user must be 'authenticated' after SET LOCAL ROLE authenticated");

      let courseFulfillDenied = false;
      await setupClient.query("SAVEPOINT sp_auth_course_denial;");
      try {
        await setupClient.query(`
          SELECT public.fulfill_course_enrollment(
            $1::uuid, $2::uuid, 100.00, 'INR', 'order_unauth_41', 'pay_unauth_41'
          );
        `, [SVC_POS_USER_ID, SVC_POS_COURSE_ID]);
      } catch (err) {
        if (err.code === "42501") {
          courseFulfillDenied = true;
        } else {
          throw err;
        }
      } finally {
        await setupClient.query("ROLLBACK TO SAVEPOINT sp_auth_course_denial;");
      }
      assert.ok(courseFulfillDenied, "authenticated role must be denied execution of fulfill_course_enrollment with SQLSTATE 42501");

      let creditNoteDenied = false;
      await setupClient.query("SAVEPOINT sp_auth_cn_denial;");
      try {
        await setupClient.query(`
          SELECT * FROM public.record_credit_note_with_limit('pay_unauth_41', 'rfnd_unauth_41', 50.00);
        `);
      } catch (err) {
        if (err.code === "42501") {
          creditNoteDenied = true;
        } else {
          throw err;
        }
      } finally {
        await setupClient.query("ROLLBACK TO SAVEPOINT sp_auth_cn_denial;");
      }
      assert.ok(creditNoteDenied, "authenticated role must be denied execution of record_credit_note_with_limit with SQLSTATE 42501");
    } finally {
      await setupClient.query("ROLLBACK;");
    }

    // 2B. service_role positive execution test inside explicit transaction with dedicated unique identity
    await setupClient.query("BEGIN;");
    try {
      // Seed dedicated course & necessary table privileges for service_role test inside transaction
      await setupClient.query(`
        INSERT INTO auth.users (id, email, raw_user_metadata, raw_user_meta_data)
        VALUES ($1, 'service_role_positive@example.test', '{"full_name": "Service Role Positive"}'::jsonb, '{"full_name": "Service Role Positive"}'::jsonb)
        ON CONFLICT (id) DO NOTHING;
      `, [SVC_POS_USER_ID]);

      await setupClient.query(`
        INSERT INTO public.courses (id, slug, title, status, price, currency)
        VALUES ($1, 'svc-role-positive-course-41', 'Service Role Positive Course', 'published', 750.00, 'INR')
        ON CONFLICT (id) DO NOTHING;
      `, [SVC_POS_COURSE_ID]);

      await setupClient.query("SET LOCAL ROLE service_role;");
      await setupClient.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      const roleCheckSvc = await setupClient.query("SELECT current_user AS cu;");
      assert.equal(roleCheckSvc.rows[0].cu, "service_role", "current_user must be exactly 'service_role' during service_role positive test");

      const svcFulfillRes = await setupClient.query(`
        SELECT public.fulfill_course_enrollment($1::uuid, $2::uuid, 750.00, 'INR', $3, $4) AS result;
      `, [SVC_POS_USER_ID, SVC_POS_COURSE_ID, SVC_POS_ORDER_ID, SVC_POS_PAY_ID]);

      const svcPayload = svcFulfillRes.rows[0].result;
      assert.equal(svcPayload.success, true, "service_role positive fulfillment must succeed");
      assert.equal(svcPayload.already_fulfilled, false, "First fulfillment for dedicated service_role identity must have already_fulfilled = false");

      // Re-verify current_user is still service_role
      const roleCheckSvcAfter = await setupClient.query("SELECT current_user AS cu;");
      assert.equal(roleCheckSvcAfter.rows[0].cu, "service_role", "current_user must remain 'service_role' after RPC execution");
    } finally {
      await setupClient.query("ROLLBACK;");
    }
    console.log("✅ Test 2 Passed.");

    // -------------------------------------------------------------------------
    // TEST 3: Real Multi-Client Concurrent Course Enrollment Execution
    //         (Unique separate identities, committed setup before competing calls,
    //          synchronization barrier, assertions on BOTH calls & persisted state)
    // -------------------------------------------------------------------------
    console.log("Running Test 3: Real multi-client course enrollment concurrency test with committed setup and synchronization barrier...");

    // Clean any prior remnants and commit setup so both client1 and client2 observe the seeded course & user
    await setupClient.query("BEGIN;");
    await setupClient.query("DELETE FROM public.course_enrollments WHERE user_id = $1 OR course_id = $2;", [CONCURRENCY_USER_ID, CONCURRENCY_COURSE_ID]);
    await setupClient.query("DELETE FROM public.payments WHERE razorpay_payment_id = $1 OR razorpay_order_id = $2;", [CONCURRENCY_PAY_ID, CONCURRENCY_ORDER_ID]);
    await setupClient.query("DELETE FROM public.courses WHERE id = $1;", [CONCURRENCY_COURSE_ID]);

    await setupClient.query(`
      INSERT INTO auth.users (id, email, raw_user_metadata, raw_user_meta_data)
      VALUES ($1, 'concurrency_student@example.test', '{"full_name": "Concurrency Student"}'::jsonb, '{"full_name": "Concurrency Student"}'::jsonb)
      ON CONFLICT (id) DO NOTHING;
    `, [CONCURRENCY_USER_ID]);

    await setupClient.query(`
      INSERT INTO public.courses (id, slug, title, status, price, currency, enrolled_count)
      VALUES ($1, 'test-concurrent-course-51', 'Test Concurrent Course 51', 'published', 500.00, 'INR', 0);
    `, [CONCURRENCY_COURSE_ID]);
    await setupClient.query("COMMIT;");
    setupCommitted = true;

    // Verify both independent clients see the committed course row before starting competing calls
    const c1Vis = await client1.query("SELECT id, price, status FROM public.courses WHERE id = $1;", [CONCURRENCY_COURSE_ID]);
    const c2Vis = await client2.query("SELECT id, price, status FROM public.courses WHERE id = $1;", [CONCURRENCY_COURSE_ID]);
    assert.equal(c1Vis.rows.length, 1, "Client 1 must see committed concurrency course seed");
    assert.equal(c2Vis.rows.length, 1, "Client 2 must see committed concurrency course seed");

    // Genuine synchronization barrier with timeout & failure abort coordinating two independent PostgreSQL clients
    const barrier = createBarrier(2, 15000);

    const runConcurrentWorker = async (pgClient) => {
      await pgClient.query("BEGIN;");
      try {
        await pgClient.query("SET LOCAL ROLE service_role;");
        await pgClient.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
        const cuRes = await pgClient.query("SELECT current_user AS cu;");
        assert.equal(cuRes.rows[0].cu, "service_role");

        await barrier.wait();

        const rpcRes = await pgClient.query(`
          SELECT public.fulfill_course_enrollment($1::uuid, $2::uuid, 500.00, 'INR', $3, $4) AS payload;
        `, [CONCURRENCY_USER_ID, CONCURRENCY_COURSE_ID, CONCURRENCY_ORDER_ID, CONCURRENCY_PAY_ID]);

        await pgClient.query("COMMIT;");
        return rpcRes.rows[0].payload;
      } catch (err) {
        barrier.abort(err);
        await pgClient.query("ROLLBACK;").catch(() => {});
        throw err;
      }
    };

    const [outcome1, outcome2] = await Promise.allSettled([
      runConcurrentWorker(client1),
      runConcurrentWorker(client2)
    ]);

    // Assert the expected result of BOTH concurrent calls
    assert.equal(outcome1.status, "fulfilled", `Worker 1 must fulfill without error, got: ${outcome1.reason?.message}`);
    assert.equal(outcome2.status, "fulfilled", `Worker 2 must fulfill without error, got: ${outcome2.reason?.message}`);

    const payload1 = outcome1.value;
    const payload2 = outcome2.value;

    assert.equal(payload1.success, true, "Worker 1 payload.success must be true");
    assert.equal(payload2.success, true, "Worker 2 payload.success must be true");
    assert.equal(payload1.payment_id, payload2.payment_id, "Both concurrent workers must resolve to the exact same payment UUID");
    assert.equal(payload1.enrollment_id, payload2.enrollment_id, "Both concurrent workers must resolve to the exact same enrollment UUID");

    // Because fulfill_course_enrollment acquires pg_advisory_xact_lock(hashtext('fulfill_course_enrollment'), hashtext(user_id || ':' || course_id)),
    // one worker performs the fresh insert (already_fulfilled: false) and the other observes the committed record (already_fulfilled: true).
    const alreadyFulfilledFlags = [payload1.already_fulfilled, payload2.already_fulfilled].sort();
    assert.deepEqual(
      alreadyFulfilledFlags,
      [false, true],
      `Expected one primary fulfillment (already_fulfilled=false) and one idempotent replay (already_fulfilled=true), got ${JSON.stringify(alreadyFulfilledFlags)}`
    );

    // Verify persisted state in database after both concurrent transactions committed
    const payCountRes = await setupClient.query(
      "SELECT id, user_id, item_type, item_id, amount, currency, status, invoice_number FROM public.payments WHERE razorpay_payment_id = $1;",
      [CONCURRENCY_PAY_ID]
    );
    assert.equal(payCountRes.rows.length, 1, "Exactly 1 payment record must be persisted after concurrent calls");
    assert.equal(payCountRes.rows[0].status, "captured", "Persisted payment status must be 'captured'");
    assert.equal(Number(payCountRes.rows[0].amount), 500.00, "Persisted payment amount must be 500.00");
    assert.ok(payCountRes.rows[0].invoice_number && payCountRes.rows[0].invoice_number.startsWith("DM/"), "Persisted payment must have an automatically generated GST invoice_number");

    const enrollmentRes = await setupClient.query(
      "SELECT id, user_id, course_id, status, enrollment_id FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;",
      [CONCURRENCY_USER_ID, CONCURRENCY_COURSE_ID]
    );
    assert.equal(enrollmentRes.rows.length, 1, "Exactly 1 course_enrollments record must be persisted");
    assert.equal(enrollmentRes.rows[0].status, "active", "Persisted enrollment status must be 'active'");
    assert.ok(enrollmentRes.rows[0].enrollment_id && enrollmentRes.rows[0].enrollment_id.startsWith("DM-ENR-"), "Persisted enrollment must have an automatically generated enrollment_id");

    const courseAfterRes = await setupClient.query(
      "SELECT enrolled_count FROM public.courses WHERE id = $1;",
      [CONCURRENCY_COURSE_ID]
    );
    assert.equal(Number(courseAfterRes.rows[0].enrolled_count), 1, "Course enrolled_count must be incremented exactly once to 1");
    console.log("✅ Test 3 Passed.");

    // -------------------------------------------------------------------------
    // TEST 4: Consultation & Resource Fulfillment + Idempotent Duplicate Verification
    // -------------------------------------------------------------------------
    console.log("Running Test 4: Consultation & Resource payment fulfillment and duplicate idempotency...");
    await setupClient.query("BEGIN;");
    try {
      const testUserId = "10000000-0000-4000-8000-000000000001";
      const testConsultationProductId = "31bbb9bf-ce10-4da4-a517-dfc673f9b875";
      const consultationOrderId = "order_consultation_v43_01";
      const consultationPayId = "pay_consultation_v43_01";

      const consultProdRes = await setupClient.query(
        "SELECT base_price, gst_rate FROM public.consultation_products WHERE id = $1;",
        [testConsultationProductId]
      );
      const basePrice = parseFloat(consultProdRes.rows[0]?.base_price || 499.00);
      const gstRate = parseFloat(consultProdRes.rows[0]?.gst_rate || 0.18);
      const expectedConsultTotal = Math.round((basePrice * (1 + gstRate)) * 100) / 100;

      const bookingDetails = JSON.stringify({
        customerName: "Aarav Sharma",
        customerEmail: "student1.synthetic@example.test",
        customerPhone: "9999999999",
        date: "2026-12-15",
        time: "10:00 AM",
        primaryChallenge: "Scaling architecture"
      });

      await setupClient.query("SET LOCAL ROLE service_role;");
      await setupClient.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      assert.equal((await setupClient.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");

      const acqRes = await setupClient.query(`
        SELECT public.acquire_consultation_reservation(
          $1,
          'primary_consultation',
          ('2026-12-15 10:00:00'::timestamp AT TIME ZONE 'Asia/Kolkata'),
          ('2026-12-15 10:45:00'::timestamp AT TIME ZONE 'Asia/Kolkata'),
          900
        ) AS payload;
      `, [consultationOrderId]);
      assert.equal(acqRes.rows[0].payload.success, true, "Consultation reservation must be acquired before fulfillment");
      const consultationRes = await setupClient.query(`
        SELECT public.fulfill_consultation_payment($1::uuid, $2, $3, $4, 'INR', $5::jsonb, $6::uuid) AS payload;
      `, [testUserId, consultationOrderId, consultationPayId, expectedConsultTotal, bookingDetails, testConsultationProductId]);

      const consultVal = consultationRes.rows[0].payload;
      assert.equal(consultVal.success, true, "Consultation fulfillment must succeed");
      assert.equal(consultVal.already_fulfilled, false, "First consultation fulfillment must not be marked already_fulfilled");

      const dupConsultRes = await setupClient.query(`
        SELECT public.fulfill_consultation_payment($1::uuid, $2, $3, $4, 'INR', $5::jsonb, $6::uuid) AS payload;
      `, [testUserId, consultationOrderId, consultationPayId, expectedConsultTotal, bookingDetails, testConsultationProductId]);
      assert.equal(dupConsultRes.rows[0].payload.success, true, "Duplicate consultation fulfillment must succeed idempotently");
      assert.equal(dupConsultRes.rows[0].payload.already_fulfilled, true, "Duplicate consultation fulfillment must return already_fulfilled = true");

      await setupClient.query("RESET ROLE;");
      await setupClient.query("SELECT set_config('request.jwt.claim.role', '', true);");
      const bkgRes = await setupClient.query("SELECT * FROM public.bookings WHERE payment_id = $1;", [consultationPayId]);
      assert.equal(bkgRes.rows.length, 1, "Exactly 1 booking record must exist");
      assert.equal(parseFloat(bkgRes.rows[0].total_amount), expectedConsultTotal);

      // Resource purchase fulfillment
      const testResourceId = "42000000-0000-4000-8000-000000000042";
      const resourceOrderId = "order_resource_v43_01";
      const resourcePayId = "pay_resource_v43_01";

      await setupClient.query(`
        INSERT INTO public.resources (id, slug, title, status, access_type, price, currency)
        VALUES ($1, 'test-resource-v43', 'Test Resource V43', 'published', 'paid', 236.00, 'INR')
        ON CONFLICT (id) DO NOTHING;
      `, [testResourceId]);

      await setupClient.query("SET LOCAL ROLE service_role;");
      await setupClient.query("SELECT set_config('request.jwt.claim.role', 'service_role', true);");
      assert.equal((await setupClient.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
      const resourceRes = await setupClient.query(`
        SELECT public.fulfill_resource_purchase($1::uuid, $2::uuid, 236.00, 'INR', $3, $4, 'Aarav Sharma', 'student1.synthetic@example.test', '9999999999', 'Test Resource V43') AS payload;
      `, [testUserId, testResourceId, resourceOrderId, resourcePayId]);

      assert.equal(resourceRes.rows[0].payload.success, true, "Resource purchase fulfillment must succeed");
      assert.equal(resourceRes.rows[0].payload.already_fulfilled, false, "First resource purchase must have already_fulfilled = false");

      const dupResRes = await setupClient.query(`
        SELECT public.fulfill_resource_purchase($1::uuid, $2::uuid, 236.00, 'INR', $3, $4, 'Aarav Sharma', 'student1.synthetic@example.test', '9999999999', 'Test Resource V43') AS payload;
      `, [testUserId, testResourceId, resourceOrderId, resourcePayId]);
      assert.equal(dupResRes.rows[0].payload.success, true, "Duplicate resource fulfillment must succeed idempotently");
      assert.equal(dupResRes.rows[0].payload.already_fulfilled, true, "Duplicate resource fulfillment must return already_fulfilled = true");

      // -----------------------------------------------------------------------
      // TEST 5: Credit Note Creation & Refund Workflow Coverage
      //         (public.record_credit_note_with_limit: partial refund, GST breakdown,
      //          idempotency, retry mismatch, cross-payment rejection, ownership check,
      //          over-refund limit, and full-balance refund transitioning payment status to 'refunded')
      // -----------------------------------------------------------------------
      console.log("Running Test 5: Credit note issuance & full refund workflow tests (record_credit_note_with_limit)...");

      const beforePayRes = await setupClient.query(
        "SELECT id, amount, status, invoice_number, credit_note_number FROM public.payments WHERE razorpay_payment_id = $1;",
        [resourcePayId]
      );
      assert.equal(beforePayRes.rows.length, 1);
      const originalInvoiceNumber = beforePayRes.rows[0].invoice_number;
      assert.ok(originalInvoiceNumber && originalInvoiceNumber.startsWith("DM/"), "Fulfilled resource payment must have an issued GST invoice_number");
      assert.equal(beforePayRes.rows[0].status, "captured", "Payment status before refund must be 'captured'");

      // 5A. Partial refund (118.00 of 236.00 INR) -> base_amount = 100.00, tax_amount = 18.00, remaining_balance = 118.00, is_partial = true
      const partialCnRes = await setupClient.query(`
        SELECT * FROM public.record_credit_note_with_limit(
          $1, 'rfnd_res_partial_01', 118.00, 'Partial educational resource adjustment', $2::uuid, 'INR', NOW()
        );
      `, [resourcePayId, testUserId]);
      assert.equal(partialCnRes.rows.length, 1);
      const partialCn = partialCnRes.rows[0];
      assert.ok(partialCn.credit_note_number.startsWith("CN/"), "Issued credit note number must match CN/<FY>/<seq>");
      assert.equal(partialCn.original_invoice_number, originalInvoiceNumber, "Credit note must link to original invoice number");
      assert.equal(Number(partialCn.amount), 118.00);
      assert.equal(Number(partialCn.base_amount), 100.00, "18% inclusive GST base amount of 118.00 must be 100.00");
      assert.equal(Number(partialCn.tax_amount), 18.00, "18% inclusive GST tax amount of 118.00 must be 18.00");
      assert.equal(partialCn.is_partial, true, "Partial refund must set is_partial = true");
      assert.equal(Number(partialCn.remaining_balance), 118.00, "Remaining balance after 118.00 refund on 236.00 payment must be 118.00");
      assert.equal(partialCn.is_idempotent_duplicate, false);

      // Verify payment status remains 'captured' after partial refund
      const midPayRes = await setupClient.query(
        "SELECT status, credit_note_number, invoice_number FROM public.payments WHERE razorpay_payment_id = $1;",
        [resourcePayId]
      );
      assert.equal(midPayRes.rows[0].status, "captured", "Partially refunded payment must remain in 'captured' status until full balance is refunded");

      // 5B. Idempotent duplicate call for same refund_id & amount
      const dupCnRes = await setupClient.query(`
        SELECT * FROM public.record_credit_note_with_limit(
          $1, 'rfnd_res_partial_01', 118.00, 'Partial educational resource adjustment', $2::uuid, 'INR', NOW()
        );
      `, [resourcePayId, testUserId]);
      const dupCn = dupCnRes.rows[0];
      assert.equal(dupCn.is_idempotent_duplicate, true, "Duplicate refund_id call must return is_idempotent_duplicate = true");
      assert.equal(dupCn.credit_note_number, partialCn.credit_note_number, "Duplicate refund_id call must return identical credit_note_number");
      assert.equal(Number(dupCn.remaining_balance), 118.00, "Duplicate refund_id call must not deduct balance a second time");

      // 5C. Reject mismatched amount on idempotent retry (SQLSTATE P0001)
      let mismatchCaught = false;
      await setupClient.query("SAVEPOINT sp_cn_mismatch;");
      try {
        await setupClient.query(`
          SELECT * FROM public.record_credit_note_with_limit(
            $1, 'rfnd_res_partial_01', 50.00, 'Mismatched retry amount', $2::uuid, 'INR', NOW()
          );
        `, [resourcePayId, testUserId]);
      } catch (err) {
        if (err.code === "P0001" && /Idempotent retry mismatch/i.test(err.message)) {
          mismatchCaught = true;
        } else {
          throw err;
        }
      } finally {
        await setupClient.query("ROLLBACK TO SAVEPOINT sp_cn_mismatch;");
      }
      assert.ok(mismatchCaught, "Mismatched retry amount for existing refund_id must fail closed with P0001");

      // 5C-2. Reject cross-payment refund_id reuse (SQLSTATE P0001)
      let crossPayCaught = false;
      await setupClient.query("SAVEPOINT sp_cn_cross_pay;");
      try {
        await setupClient.query(`
          SELECT * FROM public.record_credit_note_with_limit(
            $1, 'rfnd_res_partial_01', 118.00, 'Cross-payment refund_id reuse attempt', $2::uuid, 'INR', NOW()
          );
        `, [consultationPayId, testUserId]);
      } catch (err) {
        if (err.code === "P0001" && /already associated with another payment/i.test(err.message)) {
          crossPayCaught = true;
        } else {
          throw err;
        }
      } finally {
        await setupClient.query("ROLLBACK TO SAVEPOINT sp_cn_cross_pay;");
      }
      assert.ok(crossPayCaught, "Cross-payment refund_id reuse must fail closed with P0001");
      const crossPayCnRes = await setupClient.query(
        "SELECT COUNT(*)::int AS cnt FROM public.credit_notes WHERE payment_id = $1;",
        [consultationPayId]
      );
      assert.equal(crossPayCnRes.rows[0].cnt, 0, "Rejected cross-payment refund_id reuse must leave target consultation payment with 0 credit notes");

      // 5C-3. Reject ownership hijack via mismatched p_user_id argument (SQLSTATE P0001)
      const otherUserId = "10000000-0000-4000-8000-000000000002";
      let hijackCaught = false;
      await setupClient.query("SAVEPOINT sp_cn_ownership_hijack;");
      try {
        await setupClient.query(`
          SELECT * FROM public.record_credit_note_with_limit(
            $1, 'rfnd_res_hijack_01', 50.00, 'Ownership hijack attempt', $2::uuid, 'INR', NOW()
          );
        `, [resourcePayId, otherUserId]);
      } catch (err) {
        if (err.code === "P0001" && /Ownership mismatch/i.test(err.message)) {
          hijackCaught = true;
        } else {
          throw err;
        }
      } finally {
        await setupClient.query("ROLLBACK TO SAVEPOINT sp_cn_ownership_hijack;");
      }
      assert.ok(hijackCaught, "Ownership hijack with mismatched caller p_user_id must fail closed with P0001");
      const ownerVerifyRes = await setupClient.query(
        "SELECT user_id FROM public.payments WHERE razorpay_payment_id = $1;",
        [resourcePayId]
      );
      assert.equal(ownerVerifyRes.rows[0].user_id, testUserId, "Authoritative payment user_id must remain unchanged after rejected ownership hijack");
      const cnAfterHijack = await setupClient.query(
        "SELECT COUNT(*)::int AS cnt FROM public.credit_notes WHERE payment_id = $1;",
        [resourcePayId]
      );
      assert.equal(cnAfterHijack.rows[0].cnt, 1, "Rejected ownership hijack must not insert an extra credit note");

      // 5D. Reject over-refund exceeding remaining balance (118.01 > 118.00 remaining)
      let overRefundCaught = false;
      await setupClient.query("SAVEPOINT sp_cn_over;");
      try {
        await setupClient.query(`
          SELECT * FROM public.record_credit_note_with_limit(
            $1, 'rfnd_res_excessive', 118.01, 'Excessive refund attempt', $2::uuid, 'INR', NOW()
          );
        `, [resourcePayId, testUserId]);
      } catch (err) {
        if (err.code === "P0001" && /exceeds remaining eligible refundable balance/i.test(err.message)) {
          overRefundCaught = true;
        } else {
          throw err;
        }
      } finally {
        await setupClient.query("ROLLBACK TO SAVEPOINT sp_cn_over;");
      }
      assert.ok(overRefundCaught, "Over-refund exceeding remaining eligible balance must fail closed with P0001");

      // 5E. Full remaining balance refund (118.00 of remaining 118.00) -> transitions payment status to 'refunded'
      const finalCnRes = await setupClient.query(`
        SELECT * FROM public.record_credit_note_with_limit(
          $1, 'rfnd_res_final_02', 118.00, 'Final balance refund', $2::uuid, 'INR', NOW()
        );
      `, [resourcePayId, testUserId]);
      const finalCn = finalCnRes.rows[0];
      assert.equal(finalCn.is_idempotent_duplicate, false);
      assert.equal(finalCn.is_partial, false, "Final refund clearing remaining balance must have is_partial = false");
      assert.equal(Number(finalCn.remaining_balance), 0.00, "Remaining balance after full refund must be 0.00");
      assert.notEqual(finalCn.credit_note_number, partialCn.credit_note_number, "Second distinct refund must allocate a new sequential credit_note_number");

      // Verify persisted payment row transitioned to status = 'refunded', credit_note_number populated, and original invoice_number preserved
      const afterPayRes = await setupClient.query(
        "SELECT status, credit_note_number, invoice_number FROM public.payments WHERE razorpay_payment_id = $1;",
        [resourcePayId]
      );
      assert.equal(afterPayRes.rows[0].status, "refunded", "Full refund must transition public.payments.status to 'refunded'");
      assert.equal(afterPayRes.rows[0].credit_note_number, finalCn.credit_note_number, "Full refund must record credit_note_number on public.payments");
      assert.equal(afterPayRes.rows[0].invoice_number, originalInvoiceNumber, "Original invoice_number on public.payments must remain immutable after full refund");

      // Verify persisted credit_notes rows count and sum
      const cnRowsRes = await setupClient.query(
        "SELECT credit_note_number, refund_id, amount, base_amount, tax_amount, is_partial FROM public.credit_notes WHERE payment_id = $1 ORDER BY created_at ASC;",
        [resourcePayId]
      );
      assert.equal(cnRowsRes.rows.length, 2, "Exactly 2 persisted credit_notes rows must exist for the two-part refund");
      const totalRefunded = cnRowsRes.rows.reduce((acc, r) => acc + Number(r.amount), 0);
      assert.equal(totalRefunded, 236.00, "Cumulative refunded amount in public.credit_notes must equal 236.00");

      console.log("✅ Test 4 & Test 5 Passed.");
    } finally {
      await setupClient.query("ROLLBACK;");
    }

    console.log("✅ All payment fulfillment, role authorization, concurrency, credit note, and refund workflow tests passed.");
  } catch (err) {
    console.error("❌ Payment fulfillment / concurrency / refund test failed:", err.message);
    process.exitCode = 1;
  } finally {
    if (setupCommitted) {
      try {
        await setupClient.query("BEGIN;");
        await setupClient.query("DELETE FROM public.course_enrollments WHERE user_id = $1 OR course_id = $2;", [CONCURRENCY_USER_ID, CONCURRENCY_COURSE_ID]);
        await setupClient.query("DELETE FROM public.payments WHERE razorpay_payment_id = $1 OR razorpay_order_id = $2;", [CONCURRENCY_PAY_ID, CONCURRENCY_ORDER_ID]);
        await setupClient.query("DELETE FROM public.courses WHERE id = $1;", [CONCURRENCY_COURSE_ID]);
        await setupClient.query("DELETE FROM public.profiles WHERE id = $1;", [CONCURRENCY_USER_ID]);
        await setupClient.query("DELETE FROM auth.users WHERE id = $1;", [CONCURRENCY_USER_ID]);
        await setupClient.query("COMMIT;");
      } catch {}
    }
    await client1.end().catch(() => {});
    await client2.end().catch(() => {});
    await setupClient.end().catch(() => {});
  }
}

await runRealPaymentTests();
