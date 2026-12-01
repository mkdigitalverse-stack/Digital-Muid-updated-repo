/**
 * DIGITALMUID V4.3 — REAL POSTGRESQL PAYMENT FULFILLMENT & CONCURRENCY TESTS
 * Executes atomic payment fulfillment RPCs against disposable PostgreSQL test service using independent pg clients
 * coordinated via a genuine synchronization barrier, with correct parameter ordering, explicit service_role execution,
 * isolated test identities, committed setup with explicit cleanup, and credit note / refund limit tests.
 */

import pg from "pg";
import assert from "node:assert/strict";
import { validateSafetyGuards } from "./run_postgres_migrations.mjs";

const { Client } = pg;

async function runRealPaymentTests() {
  let safety;
  try {
    safety = validateSafetyGuards(process.env);
  } catch (err) {
    console.error("❌ SAFETY GUARD FAILURE:", err.message);
    process.exitCode = 1;
    return;
  }

  const client = new Client({ connectionString: safety.connectionString });
  const client2 = new Client({ connectionString: safety.connectionString });
  
  let testsPassed = false;

  try {
    await client.connect();
    await client2.connect();

    const dbCheckResult = await client.query("SELECT current_database() AS db_name;");
    assert.equal(dbCheckResult.rows[0].db_name, safety.expectedDbName, "Database identity mismatch");

    console.log("=== STARTING COMPLETE PAYMENT FULFILLMENT, CONCURRENCY & CREDIT NOTE TESTS ===");

    // 1. Seed test catalog items and commit setup explicitly so both independent clients can see them
    const testUserId = "10000000-0000-4000-8000-000000000001";
    const testCourseId = "30000000-0000-4000-8000-000000000003";
    const concCourseId = "30000000-0000-4000-8000-000000000033";
    const testConsultationProductId = "31bbb9bf-ce10-4da4-a517-dfc673f9b875";
    const testResourceId = "40000000-0000-4000-8000-000000000004";

    await client.query(`
      INSERT INTO public.courses (id, slug, title, status, price, currency)
      VALUES 
        ($1, 'test-course', 'Test Course', 'published', 500.00, 'INR'),
        ($2, 'test-concurrent-course', 'Test Concurrent Course', 'published', 500.00, 'INR')
      ON CONFLICT (id) DO UPDATE SET status = 'published', price = 500.00;

      INSERT INTO public.consultation_products (id, slug, title, status, base_price, gst_rate, currency)
      VALUES ($3, 'test-consultation', 'Test Consultation', 'published', 499.00, 0.18, 'INR')
      ON CONFLICT (id) DO UPDATE SET status = 'published', base_price = 499.00, gst_rate = 0.18;

      INSERT INTO public.resources (id, slug, title, status, access_type, price, currency)
      VALUES ($4, 'test-resource', 'Test Resource', 'published', 'paid', 199.00, 'INR')
      ON CONFLICT (id) DO UPDATE SET status = 'published', access_type = 'paid', price = 199.00;
    `, [testCourseId, concCourseId, testConsultationProductId, testResourceId]);

    // Test 1: Verify RPC signatures and existence
    console.log("Running Test 1: Inspecting payment fulfillment RPC signatures...");
    const funcRes = await client.query(`
      SELECT routine_name 
      FROM information_schema.routines 
      WHERE routine_schema = 'public' 
        AND routine_name IN ('fulfill_consultation_payment', 'fulfill_course_enrollment', 'fulfill_resource_purchase', 'record_credit_note_with_limit');
    `);
    assert.equal(funcRes.rows.length, 4, "All 4 core fulfillment & credit note RPCs must be present");
    console.log("✅ Test 1 Passed.");

    // Test 2: Unauthorized role execution rejection & service_role positive execution with explicit transaction and current_user verification
    console.log("Running Test 2: Role authorization testing (authenticated denied, service_role allowed)...");
    
    // Authenticated role test
    await client.query("BEGIN;");
    await client.query("SET LOCAL ROLE authenticated;");
    let cuRes = await client.query("SELECT current_user AS cu;");
    assert.equal(cuRes.rows[0].cu, "authenticated");

    let unauthorizedCaught = false;
    try {
      await client.query(`
        SELECT public.fulfill_course_enrollment(
          '10000000-0000-4000-8000-000000000001'::uuid,
          '30000000-0000-4000-8000-000000000003'::uuid,
          500.00, 'INR', 'order_unauth', 'pay_unauth'
        );
      `);
    } catch (err) {
      if (err.code === "42501") { // permission denied
        unauthorizedCaught = true;
      }
    } finally {
      await client.query("ROLLBACK;");
    }
    assert.ok(unauthorizedCaught, "Authenticated role must be denied direct execution of fulfillment RPC (SQLSTATE 42501)");

    // service_role positive test
    await client.query("BEGIN;");
    await client.query("SET LOCAL ROLE service_role;");
    cuRes = await client.query("SELECT current_user AS cu;");
    assert.equal(cuRes.rows[0].cu, "service_role");

    const serviceRoleRes = await client.query(`
      SELECT public.fulfill_course_enrollment(
        '10000000-0000-4000-8000-000000000001'::uuid,
        '30000000-0000-4000-8000-000000000003'::uuid,
        500.00, 'INR', 'order_service_test', 'pay_service_test'
      );
    `);
    assert.equal(serviceRoleRes.rows[0].fulfill_course_enrollment.success, true, "service_role must successfully execute fulfillment RPC");
    await client.query("ROLLBACK;");
    console.log("✅ Test 2 Passed.");

    // Test 3: Real multi-client concurrent course enrollment execution with genuine synchronization barrier & inspecting BOTH results
    console.log("Running Test 3: Real multi-client course enrollment concurrency execution with genuine synchronization barrier...");
    const concOrderId = "order_concurrent_01";
    const concPayId = "pay_concurrent_01";

    let readyCount = 0;
    let releaseBarrier;
    const barrierPromise = new Promise(resolve => { releaseBarrier = resolve; });

    const worker1 = async () => {
      readyCount++;
      if (readyCount === 2) releaseBarrier();
      await barrierPromise;
      return client.query(`
        SELECT public.fulfill_course_enrollment($1, $2, 500.00, 'INR', $3, $4);
      `, [testUserId, concCourseId, concOrderId, concPayId]);
    };

    const worker2 = async () => {
      readyCount++;
      if (readyCount === 2) releaseBarrier();
      await barrierPromise;
      return client2.query(`
        SELECT public.fulfill_course_enrollment($1, $2, 500.00, 'INR', $3, $4);
      `, [testUserId, concCourseId, concOrderId, concPayId]);
    };

    const results = await Promise.allSettled([worker1(), worker2()]);
    assert.equal(results[0].status, "fulfilled", "Worker 1 must fulfill");
    assert.equal(results[1].status, "fulfilled", "Worker 2 must fulfill");

    const val1 = results[0].value.rows[0].fulfill_course_enrollment;
    const val2 = results[1].value.rows[0].fulfill_course_enrollment;
    assert.equal(val1.success, true);
    assert.equal(val2.success, true);

    const payCountRes = await client.query("SELECT COUNT(*) AS count FROM public.payments WHERE razorpay_payment_id = $1;", [concPayId]);
    assert.equal(parseInt(payCountRes.rows[0].count, 10), 1, "Exactly 1 payment record must be created despite concurrent calls");

    const enrollmentRes = await client.query("SELECT * FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [testUserId, concCourseId]);
    assert.equal(enrollmentRes.rows.length, 1, "Exactly 1 course enrollment record must exist");
    assert.equal(enrollmentRes.rows[0].status, "active", "Enrollment status must be active");
    console.log("✅ Test 3 Passed.");

    // Test 4: Consultation Payment Fulfillment & Duplicate Test
    console.log("Running Test 4: Consultation payment fulfillment & duplicate execution...");
    const consultationOrderId = "order_consultation_01";
    const consultationPayId = "pay_consultation_01";
    
    const consultProdRes = await client.query("SELECT base_price, gst_rate FROM public.consultation_products WHERE id = $1;", [testConsultationProductId]);
    const basePrice = parseFloat(consultProdRes.rows[0]?.base_price || 499.00);
    const gstRate = parseFloat(consultProdRes.rows[0]?.gst_rate || 0.18);
    const expectedConsultTotal = Math.round((basePrice * (1 + gstRate)) * 100) / 100;

    const bookingDetails = JSON.stringify({
      customerName: "Aarav Sharma",
      customerEmail: "student1@example.com",
      customerPhone: "9999999999",
      date: "2026-12-01",
      time: "10:00 AM",
      primaryChallenge: "Scaling architecture"
    });

    const consultationRes = await client.query(`
      SELECT public.fulfill_consultation_payment($1, $2, $3, $4, 'INR', $5::jsonb, $6::uuid);
    `, [testUserId, consultationOrderId, consultationPayId, expectedConsultTotal, bookingDetails, testConsultationProductId]);
    
    const consultVal = consultationRes.rows[0].fulfill_consultation_payment;
    assert.equal(consultVal.success, true, "Consultation fulfillment must succeed");

    const bkgRes = await client.query("SELECT * FROM public.bookings WHERE payment_id = $1;", [consultationPayId]);
    assert.equal(bkgRes.rows.length, 1, "Exactly 1 booking record must exist");
    assert.equal(bkgRes.rows[0].customer_email, "student1@example.com");
    assert.equal(parseFloat(bkgRes.rows[0].total_amount), expectedConsultTotal);

    // Test duplicate consultation fulfillment
    const dupConsultRes = await client.query(`
      SELECT public.fulfill_consultation_payment($1, $2, $3, $4, 'INR', $5::jsonb, $6::uuid);
    `, [testUserId, consultationOrderId, consultationPayId, expectedConsultTotal, bookingDetails, testConsultationProductId]);
    const dupConsultVal = dupConsultRes.rows[0].fulfill_consultation_payment;
    assert.equal(dupConsultVal.success, true, "Duplicate consultation fulfillment must succeed idempotently");
    assert.equal(dupConsultVal.already_fulfilled, true, "Duplicate consultation fulfillment must indicate already_fulfilled = true");
    console.log("✅ Test 4 Passed.");

    // Test 5: Resource Purchase Fulfillment with correct argument order & Duplicate Test
    console.log("Running Test 5: Resource purchase fulfillment with corrected argument order & duplicate execution...");
    const resourceOrderId = "order_resource_01";
    const resourcePayId = "pay_resource_01";

    const resourceRes = await client.query(`
      SELECT public.fulfill_resource_purchase(
        $1::uuid,
        $2::uuid,
        199.00,
        'INR',
        $3,
        $4,
        p_customer_name => 'Aarav Sharma',
        p_customer_email => 'student1@example.com',
        p_customer_phone => '9999999999',
        p_resource_title => 'Test Resource'
      );
    `, [testUserId, testResourceId, resourceOrderId, resourcePayId]);
    
    const resVal = resourceRes.rows[0].fulfill_resource_purchase;
    assert.equal(resVal.success, true, "Resource purchase fulfillment must succeed");

    const purRes = await client.query("SELECT * FROM public.resource_purchases WHERE razorpay_payment_id = $1;", [resourcePayId]);
    assert.equal(purRes.rows.length, 1, "Exactly 1 resource purchase record must exist");

    // Test duplicate resource fulfillment
    const dupResRes = await client.query(`
      SELECT public.fulfill_resource_purchase(
        $1::uuid,
        $2::uuid,
        199.00,
        'INR',
        $3,
        $4,
        p_customer_name => 'Aarav Sharma',
        p_customer_email => 'student1@example.com',
        p_customer_phone => '9999999999',
        p_resource_title => 'Test Resource'
      );
    `, [testUserId, testResourceId, resourceOrderId, resourcePayId]);
    const dupResVal = dupResRes.rows[0].fulfill_resource_purchase;
    assert.equal(dupResVal.success, true, "Duplicate resource fulfillment must succeed idempotently");
    assert.equal(dupResVal.already_fulfilled, true, "Duplicate resource fulfillment must indicate already_fulfilled = true");
    console.log("✅ Test 5 Passed.");

    // Test 6: Credit Note & Refund Limit Testing using record_credit_note_with_limit()
    console.log("Running Test 6: Credit Note & Refund Limit testing...");
    const creditNoteRes = await client.query(`
      SELECT * FROM public.record_credit_note_with_limit(
        p_payment_id => $1,
        p_refund_id => 'rfnd_resource_01',
        p_refund_amount => 199.00,
        p_reason => 'Full resource refund',
        p_user_id => $2::uuid,
        p_currency => 'INR'
      );
    `, [resourcePayId, testUserId]);

    assert.equal(creditNoteRes.rows.length, 1, "Credit note must be successfully recorded");
    const cnRow = creditNoteRes.rows[0];
    assert.equal(parseFloat(cnRow.amount), 199.00);
    assert.equal(cnRow.is_idempotent_duplicate, false);

    // Test idempotent duplicate credit note recording
    const dupCreditNoteRes = await client.query(`
      SELECT * FROM public.record_credit_note_with_limit(
        p_payment_id => $1,
        p_refund_id => 'rfnd_resource_01',
        p_refund_amount => 199.00,
        p_reason => 'Full resource refund duplicate',
        p_user_id => $2::uuid,
        p_currency => 'INR'
      );
    `, [resourcePayId, testUserId]);
    assert.equal(dupCreditNoteRes.rows[0].is_idempotent_duplicate, true, "Duplicate credit note call must return is_idempotent_duplicate = true");

    // Test over-refund limit protection
    let overRefundCaught = false;
    await client.query("SAVEPOINT sp_over_refund;");
    try {
      await client.query(`
        SELECT * FROM public.record_credit_note_with_limit(
          p_payment_id => $1,
          p_refund_id => 'rfnd_resource_overflow',
          p_refund_amount => 500.00,
          p_reason => 'Overflow refund attempt',
          p_user_id => $2::uuid,
          p_currency => 'INR'
        );
      `, [resourcePayId, testUserId]);
    } catch (err) {
      if (/exceeds payment amount|refund limit/i.test(err.message)) {
        overRefundCaught = true;
      }
    } finally {
      await client.query("ROLLBACK TO sp_over_refund;");
    }
    assert.ok(overRefundCaught, "Over-refund amount exceeding payment total must be rejected");
    console.log("✅ Test 6 Passed.");

    testsPassed = true;
    console.log("✅ All complete payment fulfillment, concurrency & credit note tests executed successfully.");

  } catch (err) {
    console.error("❌ Test execution failed:", err.message);
    process.exitCode = 1;
  } finally {
    try {
      await client.query(`
        DELETE FROM public.credit_notes WHERE payment_id IN ('pay_resource_01');
        DELETE FROM public.resource_purchases WHERE razorpay_payment_id IN ('pay_resource_01');
        DELETE FROM public.bookings WHERE payment_id IN ('pay_consultation_01');
        DELETE FROM public.course_enrollments WHERE course_id IN ('30000000-0000-4000-8000-000000000003', '30000000-0000-4000-8000-000000000033');
        DELETE FROM public.payments WHERE razorpay_payment_id IN ('pay_service_test', 'pay_concurrent_01', 'pay_consultation_01', 'pay_resource_01');
        DELETE FROM public.courses WHERE id IN ('30000000-0000-4000-8000-000000000003', '30000000-0000-4000-8000-000000000033');
        DELETE FROM public.consultation_products WHERE id = '31bbb9bf-ce10-4da4-a517-dfc673f9b875';
        DELETE FROM public.resources WHERE id = '40000000-0000-4000-8000-000000000004';
      `);
    } catch (cleanupErr) {
      console.error("⚠️ Cleanup warning:", cleanupErr.message);
    }

    await client.end().catch(() => {});
    await client2.end().catch(() => {});
  }
}

await runRealPaymentTests();
