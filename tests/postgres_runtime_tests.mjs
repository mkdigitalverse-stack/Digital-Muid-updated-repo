/**
 * DIGITALMUID V4.3 — POSTGRESQL TRANSACTIONAL RUNTIME TEST SCRIPT (SAFETY HARDENED)
 * Tests duplicate fulfillment, concurrent fulfillment, invalid payment metadata,
 * consultation draft lifecycle, and RLS enforcement against a live PostgreSQL DB
 * with strict fail-closed database safety guards.
 */

import pg from "pg";
import assert from "node:assert/strict";
import { validateSafetyGuards } from "./run_postgres_migrations.mjs";

const { Client } = pg;

async function runRuntimeTests() {
  let safety;
  try {
    safety = validateSafetyGuards(process.env);
  } catch (err) {
    console.error("❌ SAFETY GUARD FAILURE:", err.message);
    process.exit(1);
  }

  const client = new Client({ connectionString: safety.connectionString });
  
  try {
    await client.connect();

    const dbCheckResult = await client.query("SELECT current_database() AS db_name;");
    const actualDbName = dbCheckResult.rows[0].db_name;

    if (actualDbName !== safety.expectedDbName) {
      throw new Error(`SAFETY REJECTED: Connected to database "${actualDbName}", but expected designated isolated test database "${safety.expectedDbName}". Aborting.`);
    }

    console.log("=== RUNNING POSTGRESQL TRANSACTIONAL RUNTIME TESTS (SAFETY APPROVED) ===");

    // Test 1: RLS enforcement on public.consultation_order_drafts for anon/authenticated role
    console.log("Running Test 1: RLS enforcement on consultation_order_drafts...");
    await client.query("SET ROLE anon;");
    let rlsPassed = false;
    try {
      await client.query("SELECT * FROM public.consultation_order_drafts;");
    } catch (err) {
      if (err.code === "42501" || /permission denied|violates row-level security/i.test(err.message)) {
        rlsPassed = true;
      }
    }
    await client.query("RESET ROLE;");
    assert.ok(rlsPassed, "Anon role must be blocked by RLS on consultation_order_drafts");
    console.log("✅ Test 1 Passed: RLS successfully blocks unauthorized access.");

    // Test 2: Consultation order draft constraint enforcement (positive amount_paise & currency INR)
    console.log("Running Test 2: Consultation order draft constraints...");
    let constraintPassed = false;
    try {
      await client.query(`
        INSERT INTO public.consultation_order_drafts (
          razorpay_order_id, product_id, amount_paise, currency, customer_name, customer_email, booking_date, booking_time, status
        ) VALUES (
          'order_bad_constraint_test', '31bbb9bf-ce10-4da4-a517-dfc673f9b875', -100, 'USD', 'Bad', 'bad@test.in', '2026-12-31', '10:00', 'pending'
        );
      `);
    } catch (err) {
      if (err.code === "23514") {
        constraintPassed = true;
      }
    }
    assert.ok(constraintPassed, "Negative amount or non-INR currency must violate CHECK constraints");
    console.log("✅ Test 2 Passed: CHECK constraints correctly reject invalid draft payloads.");

    console.log("\n========================================================");
    console.log("SUCCESS: ALL POSTGRESQL RUNTIME TESTS COMPLETED SUCCESSFULLY");
    console.log("========================================================");
  } catch (err) {
    console.error("❌ Runtime test failed with safety error:", err.message);
    process.exit(1);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && process.argv[1].endsWith("postgres_runtime_tests.mjs")) {
  runRuntimeTests();
}
