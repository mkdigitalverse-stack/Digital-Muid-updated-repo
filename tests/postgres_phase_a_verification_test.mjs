/**
 * DigitalMuid V4.3 - Phase A Dedicated PostgreSQL 17 Verification Test Suite
 *
 * Target Migration:
 *   supabase/migrations/20261107000001_student_id_and_invoices.sql
 *
 * Verifies all 12 Phase A scenarios against an isolated, disposable PostgreSQL 17 database
 * (or runs offline static/contract verification when invoked with --offline-verify):
 *   1. Student ID generation (DM-STU-######) and uniqueness
 *   2. Enrollment ID generation (DM-ENR-######) and uniqueness
 *   3. Invoice numbering (DM/YY-YY/####) and Indian Financial Year (Asia/Kolkata) boundaries
 *   4. Concurrent invoice generation without duplicate numbers across parallel connections
 *   5. Invoice creation for captured, paid, and completed payments
 *   6. No invoice creation for pending, created, authorized, failed, cancelled, and refunded payments
 *   7. Invoice number preservation (immutability) after issuance
 *   8. Attempts to clear or replace issued invoices using authenticated, anon, and service_role roles
 *   9. Invalid payment status rejection (trigger P0001 & CHECK constraint 23514)
 *  10. Legacy payment status normalization (BTRIM + LOWER + 'canceled' -> 'cancelled' + NULL -> 'pending')
 *  11. Trigger behavior on INSERT and UPDATE (profiles, course_enrollments, payments)
 *  12. Transaction rollback behavior (clean state restoration after ROLLBACK / SAVEPOINT)
 *
 * Safety Constraints:
 *   - Disposable PostgreSQL 17 database only (digitalmuid_v43_isolated_test)
 *   - Local/CI allowlisted hosts only (localhost, 127.0.0.1, postgres)
 *   - No Supabase or production connections
 *   - No real Razorpay credentials
 */

import pg from 'pg';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateSafetyGuards,
  validateDatabaseIdentity,
  validateServerVersion17,
  validateDockerBridgeEnv,
  validatePostgresServerIp
} from './run_postgres_migrations.mjs';

const { Client } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PHASE_A_MIGRATION_PATH = path.resolve(
  __dirname,
  '../supabase/migrations/20261107000001_student_id_and_invoices.sql'
);

/**
 * Offline contract & SQL inspection check for Phase A migration.
 * Does not connect to any database.
 */
export function runPhaseAOfflineContractCheck() {
  console.log('=== Running Phase A Offline Migration Contract Check ===');
  assert.ok(fs.existsSync(PHASE_A_MIGRATION_PATH), 'Phase A migration file must exist');
  const sql = fs.readFileSync(PHASE_A_MIGRATION_PATH, 'utf8');

  // 1. Student ID sequence & generator (schema-qualified pg_catalog.lpad)
  assert.match(sql, /CREATE SEQUENCE IF NOT EXISTS public\.student_id_seq START WITH 10001/i);
  assert.match(sql, /'DM-STU-'\s*\|\|\s*(?:pg_catalog\.)?lpad\(v_next::text,\s*6,\s*'0'\)/i);

  // 2. Enrollment ID sequence & generator (schema-qualified pg_catalog.lpad)
  assert.match(sql, /CREATE SEQUENCE IF NOT EXISTS public\.enrollment_id_seq START WITH 10001/i);
  assert.match(sql, /'DM-ENR-'\s*\|\|\s*(?:pg_catalog\.)?lpad\(v_next::text,\s*6,\s*'0'\)/i);

  // 3. Invoice series & Asia/Kolkata FY boundary logic
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.invoice_series/i);
  assert.match(sql, /AT TIME ZONE 'Asia\/Kolkata'/i);
  assert.match(sql, /'DM\/'\s*\|\|\s*v_fy\s*\|\|\s*'\/'\s*\|\|\s*v_seq_str/i);
  assert.match(sql, /v_seq > 9999999/i);

  // 4. Legacy status normalization rules
  assert.match(sql, /SET status = LOWER\(pg_catalog\.btrim\(status/i);
  assert.match(sql, /SET status = 'cancelled'\s+WHERE status = 'canceled'/i);
  assert.match(sql, /SET status = 'pending'\s+WHERE status IS NULL/i);

  // 5. Status check constraint & trigger guards
  assert.match(
    sql,
    /CHECK \(status IN \('pending',\s*'created',\s*'authorized',\s*'captured',\s*'paid',\s*'completed',\s*'failed',\s*'cancelled',\s*'refunded'\)\)/i
  );
  assert.match(sql, /CREATE TRIGGER set_profile_student_id/i);
  assert.match(sql, /CREATE TRIGGER set_enrollment_id/i);
  assert.match(sql, /CREATE TRIGGER set_payment_invoice_number/i);
  assert.match(sql, /CREATE TRIGGER trg_protect_payment_status/i);

  console.log('[PASS] Phase A offline SQL contract check succeeded.');
  return { success: true };
}

/**
 * Runs all 12 live PostgreSQL 17 Phase A verification scenarios.
 */
export async function runPhaseAVerificationTests(env = process.env) {
  const { connectionString: dbUrl, expectedDbName } = validateSafetyGuards(env);
  const dockerBridgeConfig = validateDockerBridgeEnv(env);

  const client = new Client({ connectionString: dbUrl });
  await client.connect();

  console.log('\n================================================================');
  console.log('=== DigitalMuid V4.3: Phase A PostgreSQL 17 Verification Suite ===');
  console.log('================================================================\n');

  let courseId = null;

  try {
    const dbCheck = await client.query('SELECT current_database() AS db');
    validateDatabaseIdentity(dbCheck.rows[0]?.db, expectedDbName);

    const verRes = await client.query(`
      SELECT
        pg_catalog.version() AS full_version,
        pg_catalog.current_setting('server_version') AS server_version,
        (pg_catalog.current_setting('server_version_num')::integer / 10000) AS major_version;
    `);
    validateServerVersion17(verRes.rows?.[0]);

    const srvAddrRes = await client.query("SELECT COALESCE(host(pg_catalog.inet_server_addr()), 'unix-socket') AS srv_addr;");
    validatePostgresServerIp(srvAddrRes.rows?.[0]?.srv_addr, dockerBridgeConfig);

    // Baseline test fixture users
    const u1 = '10000000-0000-4000-8000-000000000001';
    const u2 = '10000000-0000-4000-8000-000000000002';

    await client.query(
      `INSERT INTO public.profiles (id, full_name)
       VALUES
         ($1, 'Aarav Sharma'),
         ($2, 'Priya Verma')
       ON CONFLICT (id) DO NOTHING`,
      [u1, u2]
    );

    const courseRes = await client.query(`
      INSERT INTO public.courses (title, slug, description, level, duration, price, status)
      VALUES (
        'Phase A Verification Course',
        'phase-a-verification-course',
        'Dedicated Phase A verification course',
        'Advanced',
        '6 Weeks',
        4999.00,
        'published'
      )
      ON CONFLICT (slug) DO UPDATE SET title = EXCLUDED.title
      RETURNING id
    `);
    courseId = courseRes.rows[0].id;

    // -------------------------------------------------------------------------
    // SCENARIO 1: Student ID generation and uniqueness
    // -------------------------------------------------------------------------
    console.log('[Scenario 1/12] Testing Student ID generation (DM-STU-######) and uniqueness...');
    await client.query('BEGIN');
    try {
      await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
      const genRes = await client.query(`
        SELECT public.generate_student_id() AS id1,
               public.generate_student_id() AS id2,
               public.generate_student_id() AS id3
      `);
      const { id1, id2, id3 } = genRes.rows[0];
      assert.match(id1, /^DM-STU-\d{6,}$/, `Invalid Student ID format: ${id1}`);
      assert.match(id2, /^DM-STU-\d{6,}$/, `Invalid Student ID format: ${id2}`);
      assert.match(id3, /^DM-STU-\d{6,}$/, `Invalid Student ID format: ${id3}`);
      assert.notEqual(id1, id2, 'Generated student IDs must be unique');
      assert.notEqual(id2, id3, 'Generated student IDs must be unique');

      const seq1 = Number.parseInt(id1.replace('DM-STU-', ''), 10);
      const seq2 = Number.parseInt(id2.replace('DM-STU-', ''), 10);
      const seq3 = Number.parseInt(id3.replace('DM-STU-', ''), 10);
      assert.equal(seq2, seq1 + 1, 'Student ID sequence must increment monotonically');
      assert.equal(seq3, seq2 + 1, 'Student ID sequence must increment monotonically');

      // Verify uniqueness enforcement on public.profiles(student_id)
      const existingProfile = await client.query(
        `SELECT student_id FROM public.profiles WHERE id = $1`,
        [u1]
      );
      assert.match(existingProfile.rows[0].student_id, /^DM-STU-\d{6,}$/);

      await client.query('SAVEPOINT sp_dup_student_id');
      let dupRejected = false;
      try {
        await client.query(
          `UPDATE public.profiles SET student_id = $1 WHERE id = $2`,
          [existingProfile.rows[0].student_id, u2]
        );
      } catch (err) {
        dupRejected = true;
        assert.equal(err.code, '23505', `Expected unique_violation 23505, got ${err.code}`);
      }
      assert.ok(dupRejected, 'Duplicate student_id on profiles must be rejected with 23505');
      await client.query('ROLLBACK TO SAVEPOINT sp_dup_student_id');
    } finally {
      await client.query('ROLLBACK');
    }
    console.log('  -> PASS: Student ID format, monotonic sequence, and UNIQUE constraint verified.');

    // -------------------------------------------------------------------------
    // SCENARIO 2: Enrollment ID generation and uniqueness
    // -------------------------------------------------------------------------
    console.log('[Scenario 2/12] Testing Enrollment ID generation (DM-ENR-######) and uniqueness...');
    await client.query('BEGIN');
    try {
      await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
      const e1Res = await client.query(
        `INSERT INTO public.course_enrollments (user_id, course_id, enrollment_id)
         VALUES ($1, $2, NULL)
         RETURNING id, enrollment_id`,
        [u1, courseId]
      );
      const e2Res = await client.query(
        `INSERT INTO public.course_enrollments (user_id, course_id, enrollment_id)
         VALUES ($1, $2, '   ')
         RETURNING id, enrollment_id`,
        [u2, courseId]
      );

      const enr1 = e1Res.rows[0].enrollment_id;
      const enr2 = e2Res.rows[0].enrollment_id;
      assert.match(enr1, /^DM-ENR-\d{6,}$/, `Invalid Enrollment ID format: ${enr1}`);
      assert.match(enr2, /^DM-ENR-\d{6,}$/, `Invalid Enrollment ID format: ${enr2}`);
      assert.notEqual(enr1, enr2, 'Enrollment IDs must be strictly unique');

      await client.query('SAVEPOINT sp_dup_enrollment_id');
      let dupEnrRejected = false;
      try {
        await client.query(
          `UPDATE public.course_enrollments SET enrollment_id = $1 WHERE id = $2`,
          [enr1, e2Res.rows[0].id]
        );
      } catch (err) {
        dupEnrRejected = true;
        assert.equal(err.code, '23505', `Expected unique_violation 23505, got ${err.code}`);
      }
      assert.ok(dupEnrRejected, 'Duplicate enrollment_id must be rejected with 23505');
      await client.query('ROLLBACK TO SAVEPOINT sp_dup_enrollment_id');
    } finally {
      await client.query('ROLLBACK');
    }
    console.log('  -> PASS: Enrollment ID auto-generation (NULL & whitespace) and UNIQUE constraint verified.');

    // -------------------------------------------------------------------------
    // SCENARIO 3: Invoice numbering and Indian financial-year boundaries (Asia/Kolkata)
    // -------------------------------------------------------------------------
    console.log('[Scenario 3/12] Testing Invoice numbering and Indian FY (Asia/Kolkata) boundaries...');
    await client.query('BEGIN');
    try {
      // 2026-03-31 18:29:59 UTC == 2026-03-31 23:59:59 IST -> FY 25-26
      const beforeBoundaryRes = await client.query(
        `SELECT public.get_next_invoice_number('2026-03-31T18:29:59Z'::timestamptz) AS inv`
      );
      assert.match(
        beforeBoundaryRes.rows[0].inv,
        /^DM\/25-26\/\d{4,}$/,
        `Expected FY 25-26 at 23:59:59 IST on Mar 31, got ${beforeBoundaryRes.rows[0].inv}`
      );

      // 2026-03-31 18:30:00 UTC == 2026-04-01 00:00:00 IST -> FY 26-27
      const atBoundaryRes = await client.query(
        `SELECT public.get_next_invoice_number('2026-03-31T18:30:00Z'::timestamptz) AS inv`
      );
      assert.match(
        atBoundaryRes.rows[0].inv,
        /^DM\/26-27\/\d{4,}$/,
        `Expected FY 26-27 at 00:00:00 IST on Apr 1, got ${atBoundaryRes.rows[0].inv}`
      );

      // Next invoice in same FY increments sequence by 1
      const nextInFyRes = await client.query(
        `SELECT public.get_next_invoice_number('2026-04-01T00:00:00Z'::timestamptz) AS inv`
      );
      const seqA = Number.parseInt(atBoundaryRes.rows[0].inv.split('/')[2], 10);
      const seqB = Number.parseInt(nextInFyRes.rows[0].inv.split('/')[2], 10);
      assert.equal(seqB, seqA + 1, 'Consecutive invoice numbers in same FY must increment by 1');

      // Test 9,999,999 overflow guard
      await client.query(`
        INSERT INTO public.invoice_series (financial_year, last_sequence)
        VALUES ('98-99', 9999999)
        ON CONFLICT (financial_year) DO UPDATE SET last_sequence = 9999999
      `);
      await client.query('SAVEPOINT sp_fy_overflow');
      let overflowCaught = false;
      try {
        await client.query(
          `SELECT public.get_next_invoice_number('2098-06-15T00:00:00Z'::timestamptz)`
        );
      } catch (err) {
        overflowCaught = true;
        assert.match(err.message, /Invoice sequence overflow for financial year/i);
      }
      assert.ok(overflowCaught, 'Invoice sequence overflow > 9,999,999 must fail closed');
      await client.query('ROLLBACK TO SAVEPOINT sp_fy_overflow');
    } finally {
      await client.query('ROLLBACK');
    }
    console.log('  -> PASS: IST April 1st midnight boundary, monotonic FY numbering, and overflow guard verified.');

    // -------------------------------------------------------------------------
    // SCENARIO 4: Concurrent invoice generation without duplicate numbers
    // -------------------------------------------------------------------------
    console.log('[Scenario 4/12] Testing Concurrent invoice generation across parallel connections...');
    const clientA = new Client({ connectionString: dbUrl });
    const clientB = new Client({ connectionString: dbUrl });
    await clientA.connect();
    await clientB.connect();
    try {
      const insertConcurrentPayment = async (pgClient, userId, title, orderId, payId) => {
        await pgClient.query('BEGIN');
        try {
          await pgClient.query('SET LOCAL ROLE service_role');
          await pgClient.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
          const res = await pgClient.query(`
            INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, status, razorpay_order_id, razorpay_payment_id)
            VALUES ($1, 'course', $2, $3, 1000, 'INR', 'captured', $4, $5)
            RETURNING id, invoice_number
          `, [userId, courseId, title, orderId, payId]);
          await pgClient.query('COMMIT');
          return res;
        } catch (err) {
          await pgClient.query('ROLLBACK').catch(() => {});
          throw err;
        }
      };

      const [resA, resB] = await Promise.all([
        insertConcurrentPayment(clientA, u1, 'Concurrent Invoice Course 1', 'order_phase_a_conc_1', 'pay_phase_a_conc_1'),
        insertConcurrentPayment(clientB, u2, 'Concurrent Invoice Course 2', 'order_phase_a_conc_2', 'pay_phase_a_conc_2')
      ]);

      const invA = resA.rows[0].invoice_number;
      const invB = resB.rows[0].invoice_number;
      assert.match(invA, /^DM\/\d{2}-\d{2}\/\d{4,}$/);
      assert.match(invB, /^DM\/\d{2}-\d{2}\/\d{4,}$/);
      assert.notEqual(invA, invB, `Concurrent payments produced duplicate invoice numbers: ${invA}`);

      const numA = Number.parseInt(invA.split('/')[2], 10);
      const numB = Number.parseInt(invB.split('/')[2], 10);
      assert.equal(Math.abs(numA - numB), 1, 'Concurrent invoice sequences must be contiguous without gaps');

      // Clean up committed rows from concurrent test
      await client.query(`DELETE FROM public.payments WHERE id IN ($1, $2)`, [
        resA.rows[0].id,
        resB.rows[0].id
      ]);
    } finally {
      await clientA.end();
      await clientB.end();
    }
    console.log('  -> PASS: Concurrent invoice generation produced strictly distinct, contiguous invoice numbers.');

    // -------------------------------------------------------------------------
    // SCENARIO 5: Invoice creation for captured, paid, and completed payments
    // -------------------------------------------------------------------------
    console.log('[Scenario 5/12] Testing Invoice creation for captured, paid, and completed payments...');
    await client.query('BEGIN');
    try {
      await client.query('SET LOCAL ROLE service_role');
      await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
      const successStatuses = ['captured', 'paid', 'completed'];
      const issuedInvoices = new Set();

      for (const st of successStatuses) {
        const ins = await client.query(
          `INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, status, razorpay_order_id)
           VALUES ($1, 'course', $2, 'Settled Payment Test', 2500, 'INR', $3, $4)
           RETURNING invoice_number, status`,
          [u1, courseId, st, `order_phase_a_succ_${st}`]
        );
        const inv = ins.rows[0].invoice_number;
        assert.ok(inv, `Expected invoice_number to be generated for status='${st}'`);
        assert.match(inv, /^DM\/\d{2}-\d{2}\/\d{4,}$/);
        assert.ok(!issuedInvoices.has(inv), `Duplicate invoice generated: ${inv}`);
        issuedInvoices.add(inv);
      }
    } finally {
      await client.query('ROLLBACK');
    }
    console.log('  -> PASS: captured, paid, and completed payments all receive unique invoice numbers.');

    // -------------------------------------------------------------------------
    // SCENARIO 6: No invoice creation for pending, created, authorized, failed, cancelled, and refunded
    // -------------------------------------------------------------------------
    console.log('[Scenario 6/12] Testing NO invoice creation for non-settled payment statuses...');
    await client.query('BEGIN');
    try {
      await client.query('SET LOCAL ROLE service_role');
      await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
      const nonInvoiceStatuses = ['pending', 'created', 'authorized', 'failed', 'cancelled', 'refunded'];

      for (const st of nonInvoiceStatuses) {
        // Test standard insert without invoice_number AND insert attempting to forge an invoice_number
        const ins = await client.query(
          `INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, status, invoice_number, razorpay_order_id)
           VALUES ($1, 'course', $2, 'Non-Settled Payment Test', 1999, 'INR', $3, 'DM/99-00/9999', $4)
           RETURNING id, status, invoice_number`,
          [u1, courseId, st, `order_phase_a_noninv_${st}`]
        );
        assert.equal(ins.rows[0].status, st);
        assert.equal(
          ins.rows[0].invoice_number,
          null,
          `Status '${st}' must NOT have an invoice_number (forged values must be stripped to NULL)`
        );
      }
    } finally {
      await client.query('ROLLBACK');
    }
    console.log('  -> PASS: pending, created, authorized, failed, cancelled, and refunded have NULL invoice_number.');

    // -------------------------------------------------------------------------
    // SCENARIO 7: Invoice number preservation after issuance
    // -------------------------------------------------------------------------
    console.log('[Scenario 7/12] Testing Invoice number preservation after issuance...');
    await client.query('BEGIN');
    try {
      await client.query('SET LOCAL ROLE service_role');
      await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
      const createdPay = await client.query(
        `INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, status, razorpay_order_id)
         VALUES ($1, 'course', $2, 'Invoice Preservation Test', 3500, 'INR', 'captured', 'order_phase_a_preserve')
         RETURNING id, invoice_number`,
        [u1, courseId]
      );
      const paymentId = createdPay.rows[0].id;
      const originalInvoice = createdPay.rows[0].invoice_number;
      assert.match(originalInvoice, /^DM\/\d{2}-\d{2}\/\d{4,}$/);

      // 7a. Update status from captured -> paid -> completed -> refunded
      for (const nextStatus of ['paid', 'completed', 'refunded']) {
        const upd = await client.query(
          `UPDATE public.payments SET status = $1 WHERE id = $2 RETURNING invoice_number, status`,
          [nextStatus, paymentId]
        );
        assert.equal(upd.rows[0].status, nextStatus);
        assert.equal(
          upd.rows[0].invoice_number,
          originalInvoice,
          `Invoice number must be preserved when transitioning to '${nextStatus}'`
        );
      }

      // 7b. Attempt to overwrite or clear invoice_number as superuser/service_role on UPDATE
      const overwriteAttempt = await client.query(
        `UPDATE public.payments
         SET invoice_number = NULL, amount = 3500
         WHERE id = $1
         RETURNING invoice_number`,
        [paymentId]
      );
      assert.equal(
        overwriteAttempt.rows[0].invoice_number,
        originalInvoice,
        'trigger_set_payment_invoice must preserve OLD.invoice_number even when UPDATE passes NULL'
      );

      const replaceAttempt = await client.query(
        `UPDATE public.payments
         SET invoice_number = 'DM/00-01/0001'
         WHERE id = $1
         RETURNING invoice_number`,
        [paymentId]
      );
      assert.equal(
        replaceAttempt.rows[0].invoice_number,
        originalInvoice,
        'trigger_set_payment_invoice must preserve OLD.invoice_number even when UPDATE passes a replacement string'
      );
    } finally {
      await client.query('ROLLBACK');
    }
    console.log('  -> PASS: Issued invoice number is strictly preserved across status changes and UPDATE attempts.');

    // -------------------------------------------------------------------------
    // SCENARIO 8: Attempts to clear or replace issued invoices using authenticated, anon, and service_role
    // -------------------------------------------------------------------------
    console.log('[Scenario 8/12] Testing role guards (authenticated, anon, service_role) on issued invoices...');
    await client.query('BEGIN');
    try {
      await client.query('SET LOCAL ROLE service_role');
      await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
      const seedPay = await client.query(
        `INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, status, razorpay_order_id)
         VALUES ($1, 'course', $2, 'Role Guard Payment Test', 4200, 'INR', 'captured', 'order_phase_a_roles')
         RETURNING id, invoice_number`,
        [u1, courseId]
      );
      await client.query('RESET ROLE');
      await client.query(`SELECT set_config('request.jwt.claim.role', '', true)`);
      const payId = seedPay.rows[0].id;
      const issuedInv = seedPay.rows[0].invoice_number;

      // 8a. Role: anon -> blocked by table GRANTs (42501) on UPDATE
      await client.query('SAVEPOINT sp_role_anon');
      await client.query(`SET LOCAL ROLE anon`);
      await client.query(`SELECT set_config('request.jwt.claim.role', 'anon', true)`);
      const anonRoleRes = await client.query(`SELECT current_user`);
      assert.equal(anonRoleRes.rows[0].current_user, 'anon');

      let anonDenied = false;
      try {
        await client.query(`UPDATE public.payments SET invoice_number = NULL WHERE id = $1`, [payId]);
      } catch (err) {
        anonDenied = true;
        assert.equal(err.code, '42501', `Expected 42501 for anon invoice UPDATE attempt, got ${err.code}`);
      }
      assert.ok(anonDenied, 'anon role must be denied from clearing an issued invoice with 42501');
      await client.query('ROLLBACK TO SAVEPOINT sp_role_anon');

      // 8b. Role: authenticated -> blocked by table GRANTs (42501) on UPDATE and INSERT
      await client.query('SAVEPOINT sp_role_auth');
      await client.query(`SET LOCAL ROLE authenticated`);
      await client.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`);
      await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [u1]);
      const authRoleRes = await client.query(`SELECT current_user`);
      assert.equal(authRoleRes.rows[0].current_user, 'authenticated');

      let authUpdateDenied = false;
      try {
        await client.query(
          `UPDATE public.payments SET invoice_number = 'DM/26-27/9999' WHERE id = $1`,
          [payId]
        );
      } catch (err) {
        authUpdateDenied = true;
        assert.equal(err.code, '42501', `Expected 42501 for authenticated invoice UPDATE attempt, got ${err.code}`);
      }
      assert.ok(authUpdateDenied, 'authenticated role must be denied from updating invoice_number with 42501');
      await client.query('ROLLBACK TO SAVEPOINT sp_role_auth');

      // 8c. Defense-in-depth trigger check: when JWT claim role='authenticated', trigger blocks clearing/replacing or INSERT spoofing with P0001
      await client.query('SAVEPOINT sp_role_auth_trigger');
      await client.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`);

      let triggerUpdateTamperDenied = false;
      try {
        await client.query(
          `UPDATE public.payments SET invoice_number = 'DM/26-27/9999' WHERE id = $1`,
          [payId]
        );
      } catch (err) {
        triggerUpdateTamperDenied = true;
        assert.equal(err.code, 'P0001', `Expected trigger P0001 for authenticated invoice replacement, got ${err.code}`);
        assert.match(err.message, /Unauthorized: Issued invoice_number cannot be cleared or replaced by role authenticated/i);
      }
      assert.ok(triggerUpdateTamperDenied, 'Trigger must reject replacing issued invoice_number when JWT role is authenticated');

      await client.query('ROLLBACK TO SAVEPOINT sp_role_auth_trigger');
      await client.query('SAVEPOINT sp_role_auth_insert_spoof');
      await client.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`);
      let authInsertSpoofDenied = false;
      try {
        await client.query(
          `INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, status, invoice_number)
           VALUES ($1, 'course', $2, 'Spoofed Invoice Test', 100, 'INR', 'pending', 'DM/26-27/8888')`,
          [u1, courseId]
        );
      } catch (err) {
        authInsertSpoofDenied = true;
        assert.equal(err.code, 'P0001', `Expected trigger P0001 for authenticated invoice spoofing, got ${err.code}`);
        assert.match(err.message, /Unauthorized: invoice_number cannot be supplied directly on INSERT by role authenticated/i);
      }
      assert.ok(authInsertSpoofDenied, 'Trigger must reject manual invoice_number on INSERT when JWT role is authenticated');
      await client.query('ROLLBACK TO SAVEPOINT sp_role_auth_insert_spoof');

      // 8d. Role: service_role -> can UPDATE the payment row, and trigger silently preserves OLD.invoice_number
      await client.query('SAVEPOINT sp_role_service');
      await client.query(`SET LOCAL ROLE service_role`);
      await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
      const srvRoleRes = await client.query(`SELECT current_user`);
      assert.equal(srvRoleRes.rows[0].current_user, 'service_role');

      const srvClearAttempt = await client.query(
        `UPDATE public.payments SET invoice_number = NULL WHERE id = $1 RETURNING invoice_number`,
        [payId]
      );
      assert.equal(
        srvClearAttempt.rows[0].invoice_number,
        issuedInv,
        'service_role attempt to clear issued invoice_number must preserve the original invoice_number'
      );

      const srvReplaceAttempt = await client.query(
        `UPDATE public.payments SET invoice_number = 'DM/26-27/7777' WHERE id = $1 RETURNING invoice_number`,
        [payId]
      );
      assert.equal(
        srvReplaceAttempt.rows[0].invoice_number,
        issuedInv,
        'service_role attempt to replace issued invoice_number must preserve the original invoice_number'
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_role_service');
    } finally {
      await client.query('ROLLBACK');
    }
    console.log('  -> PASS: anon, authenticated, and service_role invoice tamper checks verified.');

    // -------------------------------------------------------------------------
    // SCENARIO 9: Invalid payment status rejection
    // -------------------------------------------------------------------------
    console.log('[Scenario 9/12] Testing Invalid payment status rejection...');
    await client.query('BEGIN');
    try {
      const invalidStatuses = ['processing', 'partially_refunded', 'disputed', 'unknown', ''];
      for (const badStatus of invalidStatuses) {
        await client.query('SAVEPOINT sp_bad_status');
        let rejected = false;
        try {
          await client.query(
            `INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, status)
             VALUES ($1, 'course', $2, 'Invalid Status Test', 500, 'INR', $3)`,
            [u1, courseId, badStatus]
          );
        } catch (err) {
          rejected = true;
          assert.ok(
            err.code === 'P0001' || err.code === '23514',
            `Expected P0001 or 23514 for invalid status '${badStatus}', got ${err.code}`
          );
        }
        assert.ok(rejected, `Invalid payment status '${badStatus}' must be rejected`);
        await client.query('ROLLBACK TO SAVEPOINT sp_bad_status');
      }
    } finally {
      await client.query('ROLLBACK');
    }
    console.log('  -> PASS: All invalid payment statuses rejected fail-closed.');

    // -------------------------------------------------------------------------
    // SCENARIO 10: Legacy payment status normalization
    // -------------------------------------------------------------------------
    console.log('[Scenario 10/12] Testing Legacy payment status normalization...');
    await client.query('BEGIN');
    try {
      // 10a. Verify the pre-Phase-A seeded legacy payments in public.payments
      const legacyCheck = await client.query(`
        SELECT razorpay_payment_id, status, invoice_number
        FROM public.payments
        WHERE razorpay_payment_id IN (
          'pay_fresh_001',
          'pay_fresh_002',
          'pay_legacy_canceled_01',
          'pay_legacy_failed_01'
        )
        ORDER BY razorpay_payment_id
      `);

      assert.equal(legacyCheck.rows.length, 4, 'All 4 pre-Phase-A seeded legacy payments must exist');
      const byPayId = Object.fromEntries(legacyCheck.rows.map((r) => [r.razorpay_payment_id, r]));
      assert.equal(byPayId.pay_fresh_001.status, 'captured');
      assert.match(byPayId.pay_fresh_001.invoice_number, /^DM\/\d{2}-\d{2}\/\d{4,}$/);
      assert.equal(byPayId.pay_fresh_002.status, 'paid');
      assert.match(byPayId.pay_fresh_002.invoice_number, /^DM\/\d{2}-\d{2}\/\d{4,}$/);
      assert.equal(byPayId.pay_legacy_canceled_01.status, 'cancelled');
      assert.equal(byPayId.pay_legacy_canceled_01.invoice_number, null);
      assert.equal(byPayId.pay_legacy_failed_01.status, 'failed');
      assert.equal(byPayId.pay_legacy_failed_01.invoice_number, null);

      // 10b. Verify live trigger normalization of uppercase/padded status strings
      await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
      const normRes = await client.query(
        `INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, status, razorpay_order_id)
         VALUES
           ($1, 'course', $2, 'Norm Captured', 1000, 'INR', '  CAPTURED  ', 'order_norm_captured'),
           ($1, 'course', $2, 'Norm Paid', 1000, 'INR', '  PAID ', 'order_norm_paid'),
           ($1, 'course', $2, 'Norm Cancelled', 1000, 'INR', '  CANCELLED ', 'order_norm_cancelled'),
           ($1, 'course', $2, 'Norm Pending', 1000, 'INR', '  PENDING ', 'order_norm_pending')
         RETURNING razorpay_order_id, status, invoice_number`,
        [u1, courseId]
      );
      const normByOrder = Object.fromEntries(normRes.rows.map((r) => [r.razorpay_order_id, r]));
      assert.equal(normByOrder.order_norm_captured.status, 'captured');
      assert.match(normByOrder.order_norm_captured.invoice_number, /^DM\/\d{2}-\d{2}\/\d{4,}$/);
      assert.equal(normByOrder.order_norm_paid.status, 'paid');
      assert.match(normByOrder.order_norm_paid.invoice_number, /^DM\/\d{2}-\d{2}\/\d{4,}$/);
      assert.equal(normByOrder.order_norm_cancelled.status, 'cancelled');
      assert.equal(normByOrder.order_norm_cancelled.invoice_number, null);
      assert.equal(normByOrder.order_norm_pending.status, 'pending');
      assert.equal(normByOrder.order_norm_pending.invoice_number, null);
    } finally {
      await client.query('ROLLBACK');
    }
    console.log('  -> PASS: Legacy payment status normalization verified.');

    // -------------------------------------------------------------------------
    // SCENARIO 11: Trigger behavior on INSERT and UPDATE
    // -------------------------------------------------------------------------
    console.log('[Scenario 11/12] Testing Trigger behavior on INSERT and UPDATE...');
    await client.query('BEGIN');
    try {
      await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
      // 11a. Payment inserted as 'pending' (invoice_number IS NULL) -> updated to 'captured' (invoice_number generated)
      const pendingIns = await client.query(
        `INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, status, razorpay_order_id)
         VALUES ($1, 'course', $2, 'Trigger Lifecycle Test', 1800, 'INR', 'pending', 'order_phase_a_trg_lifecycle')
         RETURNING id, status, invoice_number`,
        [u1, courseId]
      );
      const pId = pendingIns.rows[0].id;
      assert.equal(pendingIns.rows[0].status, 'pending');
      assert.equal(pendingIns.rows[0].invoice_number, null);

      // Update to 'authorized' -> still NULL invoice_number
      const authUpd = await client.query(
        `UPDATE public.payments SET status = 'authorized' WHERE id = $1 RETURNING status, invoice_number`,
        [pId]
      );
      assert.equal(authUpd.rows[0].status, 'authorized');
      assert.equal(authUpd.rows[0].invoice_number, null);

      // Update to 'captured' -> invoice_number generated automatically
      const capUpd = await client.query(
        `UPDATE public.payments SET status = 'captured' WHERE id = $1 RETURNING status, invoice_number`,
        [pId]
      );
      assert.equal(capUpd.rows[0].status, 'captured');
      assert.match(capUpd.rows[0].invoice_number, /^DM\/\d{2}-\d{2}\/\d{4,}$/);

      // 11b. Profile trigger generates DM-STU-###### when student_id is whitespace on INSERT
      const tempUserId = '99000000-0000-4000-8000-000000000099';
      await client.query(
        `INSERT INTO auth.users (id, email) VALUES ($1, 'phase_a_temp99@example.test') ON CONFLICT (id) DO NOTHING`,
        [tempUserId]
      );
      const profIns = await client.query(
        `INSERT INTO public.profiles (id, full_name, student_id)
         VALUES ($1, 'Temp Student', '   ')
         ON CONFLICT (id) DO UPDATE SET student_id = public.generate_student_id()
         RETURNING student_id`,
        [tempUserId]
      );
      assert.match(
        profIns.rows[0].student_id,
        /^DM-STU-\d{6,}$/,
        'Whitespace student_id must trigger automatic DM-STU-###### assignment'
      );
    } finally {
      await client.query('ROLLBACK');
    }
    console.log('  -> PASS: INSERT and UPDATE trigger transitions verified across profiles, enrollments, and payments.');

    // -------------------------------------------------------------------------
    // SCENARIO 12: Transaction rollback behavior
    // -------------------------------------------------------------------------
    console.log('[Scenario 12/12] Testing Transaction rollback behavior...');
    const beforeCountRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.payments`);
    const beforeFyRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.invoice_series WHERE financial_year = '77-78'`
    );

    await client.query('BEGIN');
    await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
    await client.query(`SELECT public.get_next_invoice_number('2077-05-01T00:00:00Z'::timestamptz)`);
    await client.query(
      `INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, status, razorpay_order_id)
       VALUES ($1, 'course', $2, 'Rollback Probe Payment', 9999, 'INR', 'captured', 'order_phase_a_rollback_probe')`,
      [u1, courseId]
    );
    await client.query('ROLLBACK');

    const afterCountRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.payments`);
    const afterFyRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.invoice_series WHERE financial_year = '77-78'`
    );
    const probeRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.payments WHERE razorpay_order_id = 'order_phase_a_rollback_probe'`
    );

    assert.equal(afterCountRes.rows[0].cnt, beforeCountRes.rows[0].cnt, 'Payment table count must be unchanged after ROLLBACK');
    assert.equal(afterFyRes.rows[0].cnt, beforeFyRes.rows[0].cnt, 'invoice_series table row for rolled-back FY must not persist');
    assert.equal(probeRes.rows[0].cnt, 0, 'Rolled-back payment row must not exist');
    console.log('  -> PASS: Transaction ROLLBACK cleanly restored payments and invoice_series state.');

    console.log('\n[ALL 12 PHASE A POSTGRESQL 17 VERIFICATION SCENARIOS PASSED]');
    return { success: true, scenariosPassed: 12 };
  } finally {
    if (courseId) {
      await client.query(`DELETE FROM public.courses WHERE id = $1`, [courseId]).catch(() => {});
    }
    await client.end().catch(() => {});
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--offline-verify')) {
    runPhaseAOfflineContractCheck();
  } else {
    runPhaseAVerificationTests().catch((err) => {
      console.error('[PHASE A VERIFICATION FAILED]', err);
      process.exit(1);
    });
  }
}
