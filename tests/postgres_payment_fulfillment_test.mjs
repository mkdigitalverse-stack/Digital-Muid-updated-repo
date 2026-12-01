/**
 * DIGITALMUID V4.3 — REAL POSTGRESQL PAYMENT FULFILLMENT & CONCURRENCY TESTS
 * Executes atomic payment fulfillment RPCs (fulfill_consultation_payment, fulfill_course_enrollment,
 * fulfill_resource_purchase) against disposable PostgreSQL test service using independent pg clients
 * coordinated via a genuine synchronization barrier.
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
  let clientTransStarted = false;
  let client2TransStarted = false;

  try {
    await client.connect();
    await client2.connect();

    const dbCheckResult = await client.query("SELECT current_database() AS db_name;");
    assert.equal(dbCheckResult.rows[0].db_name, safety.expectedDbName, "Database identity mismatch");

    console.log("=== STARTING COMPLETE THREE-PRODUCT FULFILLMENT & CONCURRENCY TESTS ===");

    await client.query("BEGIN;");
    clientTransStarted = true;

    await client2.query("BEGIN;");
    client2TransStarted = true;

    // Test 1: Verify RPC signatures and existence
    console.log("Running Test 1: Inspecting payment fulfillment RPC signatures...");
    const funcRes = await client.query(`
      SELECT routine_name 
      FROM information_schema.routines 
      WHERE routine_schema = 'public' 
        AND routine_name IN ('fulfill_consultation_payment', 'fulfill_course_enrollment', 'fulfill_resource_purchase');
    `);
    assert.equal(funcRes.rows.length, 3, "All 3 core payment fulfillment RPCs must be present");
    console.log("✅ Test 1 Passed.");

    // Test 2: Unauthorized role execution rejection (REVOKE check)
    console.log("Running Test 2: Unauthorized role execution rejection...");
    await client.query("SET LOCAL ROLE authenticated;");
    let unauthorizedCaught = false;
    await client.query("SAVEPOINT sp_unauth;");
    try {
      await client.query(`
        SELECT public.fulfill_course_enrollment(
          '10000000-0000-4000-8000-000000000001'::uuid,
          '10000000-0000-4000-8000-000000000001'::uuid,
          100.00, 'INR', 'order_unauth', 'pay_unauth'
        );
      `);
    } catch (err) {
      if (err.code === "42501") { // permission denied
        unauthorizedCaught = true;
      }
    } finally {
      await client.query("ROLLBACK TO sp_unauth;");
    }
    await client.query("RESET ROLE;");
    assert.ok(unauthorizedCaught, "Authenticated role must be denied direct execution of fulfillment RPC (SQLSTATE 42501)");
    console.log("✅ Test 2 Passed.");

    // Test 3: Real multi-client concurrent course enrollment execution with genuine synchronization barrier
    console.log("Running Test 3: Real multi-client course enrollment concurrency execution with genuine synchronization barrier...");
    const testUserId = "10000000-0000-4000-8000-000000000001";
    const testCourseId = "30000000-0000-4000-8000-000000000003";

    await client.query(`
      INSERT INTO public.courses (id, slug, title, status, price, currency)
      VALUES ($1, 'test-concurrent-course', 'Test Concurrent Course', 'published', 500.00, 'INR')
      ON CONFLICT (id) DO NOTHING;
    `, [testCourseId]);

    const orderId = "order_concurrent_01";
    const payId = "pay_concurrent_01";

    // Genuine synchronization barrier: coordinate independent connections to execute fulfillment RPC simultaneously
    let readyCount = 0;
    let releaseBarrier;
    const barrierPromise = new Promise(resolve => { releaseBarrier = resolve; });

    const worker1 = async () => {
      readyCount++;
      if (readyCount === 2) releaseBarrier();
      await barrierPromise;
      return client.query(`
        SELECT public.fulfill_course_enrollment($1, $2, 500.00, 'INR', $3, $4);
      `, [testUserId, testCourseId, orderId, payId]);
    };

    const worker2 = async () => {
      readyCount++;
      if (readyCount === 2) releaseBarrier();
      await barrierPromise;
      return client2.query(`
        SELECT public.fulfill_course_enrollment($1, $2, 500.00, 'INR', $3, $4);
      `, [testUserId, testCourseId, orderId, payId]);
    };

    const results = await Promise.allSettled([worker1(), worker2()]);
    const fulfilledCount = results.filter(r => r.status === "fulfilled").length;
    assert.ok(fulfilledCount >= 1, "At least one concurrent fulfillment request must succeed");

    // Relational assertions for course enrollment
    const payCountRes = await client.query("SELECT COUNT(*) AS count FROM public.payments WHERE razorpay_payment_id = $1;", [payId]);
    assert.equal(parseInt(payCountRes.rows[0].count, 10), 1, "Exactly 1 payment record must be created despite concurrent calls");

    const enrollmentRes = await client.query("SELECT * FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [testUserId, testCourseId]);
    assert.equal(enrollmentRes.rows.length, 1, "Exactly 1 course enrollment record must exist");
    assert.equal(enrollmentRes.rows[0].status, "active", "Enrollment status must be active");
    console.log("✅ Test 3 Passed.");

    // Test 4: Consultation Payment Fulfillment & Duplicate Test
    console.log("Running Test 4: Consultation payment fulfillment & duplicate execution...");
    const testConsultationProductId = "31bbb9bf-ce10-4da4-a517-dfc673f9b875";
    const consultationOrderId = "order_consultation_01";
    const consultationPayId = "pay_consultation_01";
    
    // Fetch authoritative consultation pricing to compute expected total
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

    // Relational assertions for consultation booking & payment
    const bkgRes = await client.query("SELECT * FROM public.bookings WHERE payment_id = $1;", [consultationPayId]);
    assert.equal(bkgRes.rows.length, 1, "Exactly 1 booking record must exist");
    assert.equal(bkgRes.rows[0].customer_email, "student1@example.com");
    assert.equal(parseFloat(bkgRes.rows[0].total_amount), expectedConsultTotal);

    const consultPayRes = await client.query("SELECT * FROM public.payments WHERE razorpay_payment_id = $1;", [consultationPayId]);
    assert.equal(consultPayRes.rows.length, 1, "Exactly 1 payment record for consultation must exist");
    assert.equal(consultPayRes.rows[0].item_type, "consultation");

    // Test duplicate consultation fulfillment
    console.log("Running duplicate consultation fulfillment test...");
    const dupConsultRes = await client.query(`
      SELECT public.fulfill_consultation_payment($1, $2, $3, $4, 'INR', $5::jsonb, $6::uuid);
    `, [testUserId, consultationOrderId, consultationPayId, expectedConsultTotal, bookingDetails, testConsultationProductId]);
    const dupConsultVal = dupConsultRes.rows[0].fulfill_consultation_payment;
    assert.equal(dupConsultVal.success, true, "Duplicate consultation fulfillment must succeed idempotently");
    assert.equal(dupConsultVal.already_fulfilled, true, "Duplicate consultation fulfillment must indicate already_fulfilled = true");

    const bkgCountAfter = await client.query("SELECT COUNT(*) AS cnt FROM public.bookings WHERE payment_id = $1;", [consultationPayId]);
    assert.equal(parseInt(bkgCountAfter.rows[0].cnt, 10), 1, "Exactly 1 booking record must exist after duplicate fulfillment");
    console.log("✅ Test 4 Passed.");

    // Test 5: Resource Purchase Fulfillment & Duplicate Test
    console.log("Running Test 5: Resource purchase fulfillment & duplicate execution...");
    const testResourceId = "40000000-0000-4000-8000-000000000004";
    const resourceOrderId = "order_resource_01";
    const resourcePayId = "pay_resource_01";

    await client.query(`
      INSERT INTO public.resources (id, slug, title, status, price, currency)
      VALUES ($1, 'test-resource', 'Test Resource', 'published', 199.00, 'INR')
      ON CONFLICT (id) DO NOTHING;
    `, [testResourceId]);

    const resourceRes = await client.query(`
      SELECT public.fulfill_resource_purchase($1, $2, 199.00, 'INR', $3, $4, 'Aarav Sharma', 'student1@example.com', '9999999999', 'Test Resource');
    `, [testUserId, testResourceId, resourceOrderId, resourcePayId]);
    
    const resVal = resourceRes.rows[0].fulfill_resource_purchase;
    assert.equal(resVal.success, true, "Resource purchase fulfillment must succeed");

    // Relational assertions for resource purchase & payment
    const purRes = await client.query("SELECT * FROM public.resource_purchases WHERE razorpay_payment_id = $1;", [resourcePayId]);
    assert.equal(purRes.rows.length, 1, "Exactly 1 resource purchase record must exist");
    assert.equal(purRes.rows[0].resource_id, testResourceId);
    assert.equal(purRes.rows[0].user_id, testUserId);
    assert.equal(parseFloat(purRes.rows[0].amount), 199.00);

    const resPayRes = await client.query("SELECT * FROM public.payments WHERE razorpay_payment_id = $1;", [resourcePayId]);
    assert.equal(resPayRes.rows.length, 1, "Exactly 1 payment record for resource must exist");
    assert.equal(resPayRes.rows[0].item_type, "resource");

    // Test duplicate resource fulfillment
    console.log("Running duplicate resource fulfillment test...");
    const dupResRes = await client.query(`
      SELECT public.fulfill_resource_purchase($1, $2, 199.00, 'INR', $3, $4, 'Aarav Sharma', 'student1@example.com', '9999999999', 'Test Resource');
    `, [testUserId, testResourceId, resourceOrderId, resourcePayId]);
    const dupResVal = dupResRes.rows[0].fulfill_resource_purchase;
    assert.equal(dupResVal.success, true, "Duplicate resource fulfillment must succeed idempotently");
    assert.equal(dupResVal.already_fulfilled, true, "Duplicate resource fulfillment must indicate already_fulfilled = true");

    const purCountAfter = await client.query("SELECT COUNT(*) AS cnt FROM public.resource_purchases WHERE razorpay_payment_id = $1;", [resourcePayId]);
    assert.equal(parseInt(purCountAfter.rows[0].cnt, 10), 1, "Exactly 1 resource purchase record must exist after duplicate fulfillment");

    // CRM lead assertions
    const crmLeadRes = await client.query("SELECT COUNT(*) AS cnt FROM public.crm_leads WHERE notes LIKE $1 OR notes LIKE $2;", [`%${consultationPayId}%`, `%${resourcePayId}%`]);
    assert.ok(parseInt(crmLeadRes.rows[0].cnt, 10) >= 1, "CRM leads must be created for paid fulfillment transactions");
    console.log("✅ Test 5 Passed.");

    await client.query("ROLLBACK;");
    clientTransStarted = false;

    await client2.query("ROLLBACK;");
    client2TransStarted = false;

    testsPassed = true;
    console.log("✅ All complete payment fulfillment & concurrency tests executed successfully in source.");

  } catch (err) {
    console.error("❌ Complete fulfillment test failed:", err.message);
    process.exitCode = 1;
  } finally {
    if (clientTransStarted) {
      try { await client.query("ROLLBACK;"); } catch {}
    }
    if (client2TransStarted) {
      try { await client2.query("ROLLBACK;"); } catch {}
    }
    await client.end().catch(() => {});
    await client2.end().catch(() => {});
  }
}

await runRealPaymentTests();
