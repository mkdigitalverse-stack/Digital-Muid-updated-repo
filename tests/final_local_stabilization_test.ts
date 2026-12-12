/**
 * DIGITALMUID V4.3 — FINAL LOCAL STABILIZATION VERIFICATION SUITE
 *
 * Verifies all 4 stabilization fixes:
 *   1. P0 — PostgreSQL pool reliability (idleTimeoutMillis=20000, connectionTimeoutMillis=10000,
 *           safe 'error' event listener preventing Node.js crash on dropped idle connections,
 *           strict TLS & database identity checks preserved).
 *   2. P1 — Availability configuration & site_settings (migrations, UUID/TEXT compatibility,
 *           admin save/load, RLS & least-privilege enforcement on digitalmuid_v43_isolated_test
 *           via NOINHERIT digitalmuid_staging_app role).
 *   3. P1 — Consultation booking security (server-side validation for past dates, insufficient
 *           notice, excessive advance dates, non-working days, blocked dates, blocked slots,
 *           off-hours, break periods, invalid slot intervals; paymentRateLimiter; atomic lock
 *           BEFORE Razorpay order creation with 0 orphaned Razorpay orders on 409 & hold release on 502).
 *   4. P2 — Staging invoice safety (STAGING TEST — NOT A VALID TAX INVOICE watermark in staging
 *           invoice & credit note PDFs, rejection of real production GSTINs in staging,
 *           100% unchanged production configuration & output).
 *
 * SAFETY: Connects ONLY to local isolated 127.0.0.1:5432/digitalmuid_v43_isolated_test.
 *         Never contacts Supabase, Neon, Hostinger, Razorpay live, or Resend.
 */

import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import express from "express";

import {
  STAGING_POOL_CONFIG,
  ALLOWED_PUBLIC_TABLES,
  DESIGNATED_ISOLATED_DB_NAME,
  isFatalPgConnectionError,
  runInServiceRoleTransaction,
  createPgSupabaseAdapter,
  validateStagingDatabaseConfig,
  getSharedStagingPool,
  getSharedStagingServiceAdapter,
  getCallerScopedStagingAdapter,
  closeSharedStagingPool,
  signStagingJwt
} from "../server/pgStagingAdapter.js";
import {
  STAGING_INVOICE_WATERMARK,
  isSyntheticTestGstin,
  getAuthoritativeSupplierGstInfo,
  SupplierGstConfigurationError,
  buildAuthoritativeInvoiceModel,
  buildAuthoritativeCreditNoteModel,
  generateAuthoritativeInvoicePdf,
  generateAuthoritativeCreditNotePdf,
  SUPPLIER_ESTABLISHMENTS,
  SUPPLIER_CONFIG
} from "../server/invoiceService.js";
import paymentRoutes, {
  validateConsultationSlotAgainstRules,
  resetPaymentRateLimits
} from "../server/paymentRoutes.js";
import { setMockSupabaseServerClient } from "../server/supabaseServer.js";
import { setMockRazorpayClient } from "../server/razorpay.js";

const APP_ROLE_DB_URL =
  "postgresql://digitalmuid_staging_app:local_staging_app_pw_2026@127.0.0.1:5432/digitalmuid_v43_isolated_test";
const TEST_HMAC_SECRET = "stabilization_test_hmac_secret_value_at_least_32_chars";

let passed = 0;
function pass(label: string) {
  passed += 1;
  console.log(`  ✅ [${passed}] ${label}`);
}

function getNextWeekday(offsetDays: number, fromMs = Date.now()): string {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const d = new Date(fromMs + IST_OFFSET_MS + offsetDays * 24 * 60 * 60 * 1000);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return d.toISOString().slice(0, 10);
}

function getNextWeekend(offsetDays = 1, fromMs = Date.now()): string {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const d = new Date(fromMs + IST_OFFSET_MS + offsetDays * 24 * 60 * 60 * 1000);
  while (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) {
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return d.toISOString().slice(0, 10);
}

async function postJson(baseUrl: string, pathname: string, body: any, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, body: json };
}

async function runSuite() {
  const savedEnv = { ...process.env };
  let server: http.Server | null = null;
  let adminUserId: string | null = null;
  let studentUserId: string | null = null;

  try {
    // =========================================================================
    // SUITE 1: P0 — POSTGRESQL POOL RELIABILITY
    // =========================================================================
    console.log("\n=== SUITE 1: P0 POSTGRESQL POOL RELIABILITY ===");

    assert.equal(STAGING_POOL_CONFIG.idleTimeoutMillis, 20000);
    assert.equal(STAGING_POOL_CONFIG.connectionTimeoutMillis, 10000);
    assert.equal(STAGING_POOL_CONFIG.max, 10);
    pass("STAGING_POOL_CONFIG enforces idleTimeoutMillis=20000 and connectionTimeoutMillis=10000");

    // Preserve strict TLS & database identity checks
    const remoteValid = validateStagingDatabaseConfig({
      STAGING_PG_ADAPTER: "true",
      STAGING_DATABASE_URL: "postgresql://u:p@ep-cool-staging.us-east-2.aws.neon.tech:5432/digitalmuid_v43_isolated_test?sslmode=verify-full",
      STAGING_ALLOWED_DB_HOST: "ep-cool-staging.us-east-2.aws.neon.tech"
    });
    assert.equal(remoteValid.valid, true);
    assert.deepEqual(remoteValid.ssl, { rejectUnauthorized: true });

    const remoteInsecure = validateStagingDatabaseConfig({
      STAGING_PG_ADAPTER: "true",
      STAGING_DATABASE_URL: "postgresql://u:p@ep-cool-staging.us-east-2.aws.neon.tech:5432/digitalmuid_v43_isolated_test?sslmode=disable",
      STAGING_ALLOWED_DB_HOST: "ep-cool-staging.us-east-2.aws.neon.tech"
    });
    assert.equal(remoteInsecure.valid, false);

    const wrongDb = validateStagingDatabaseConfig({
      STAGING_PG_ADAPTER: "true",
      STAGING_DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/production_db"
    });
    assert.equal(wrongDb.valid, false);
    pass("Strict TLS (rejectUnauthorized: true) and database identity checks remain fail-closed");

    // Configure live local isolated staging pool with NOINHERIT digitalmuid_staging_app role
    process.env.STAGING_PG_ADAPTER = "true";
    process.env.STAGING_DATABASE_URL = APP_ROLE_DB_URL;
    process.env.STAGING_AUTH_HMAC_SECRET = TEST_HMAC_SECRET;
    process.env.DIGITALMUID_TEST_DATABASE_NAME = "digitalmuid_v43_isolated_test";

    await closeSharedStagingPool();
    const pool = getSharedStagingPool(process.env);
    assert.ok(pool, "Shared staging pool must initialize for isolated test DB");
    assert.equal(pool.options.idleTimeoutMillis, 20000);
    assert.equal(pool.options.connectionTimeoutMillis, 10000);
    assert.ok(pool.listenerCount("error") >= 1, "Pool must attach a safe error listener");

    // Simulate a dropped idle connection error — must NOT crash Node.js
    pool.emit(
      "error",
      Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" })
    );
    const liveCheck = await pool.query("SELECT current_database() AS db, current_user AS usr");
    assert.equal(liveCheck.rows[0].db, "digitalmuid_v43_isolated_test");
    assert.equal(liveCheck.rows[0].usr, "digitalmuid_staging_app");
    pass("Dropped idle connection pool 'error' event handled safely without crashing Node.js, and subsequent queries succeed");

    // P2: Fatal vs nonfatal PostgreSQL connection error classification & client.release(err) eviction
    for (const fatalErr of [
      Object.assign(new Error("connection failure"), { code: "08006" }),
      Object.assign(new Error("connection exception"), { code: "08000" }),
      Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" }),
      Object.assign(new Error("crash shutdown"), { code: "57P02" }),
      Object.assign(new Error("cannot connect now"), { code: "57P03" }),
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
      new Error("Connection terminated unexpectedly")
    ]) {
      assert.equal(isFatalPgConnectionError(fatalErr), true, `Expected fatal classification for ${fatalErr.message}`);
    }
    for (const nonFatalErr of [
      Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" }),
      Object.assign(new Error("permission denied for table bookings"), { code: "42501" }),
      Object.assign(new Error("invalid input syntax for type uuid"), { code: "22P02" }),
      Object.assign(new Error("foreign key violation"), { code: "23503" }),
      Object.assign(new Error("custom business rule error"), { code: "P0001" })
    ]) {
      assert.equal(isFatalPgConnectionError(nonFatalErr), false, `Expected nonfatal classification for ${nonFatalErr.message}`);
    }

    function createInstrumentedMockPool(mode: "ok" | "fatal" | "nonfatal") {
      const checkouts: Array<{ releaseCalls: any[]; executedSql: string[] }> = [];
      return {
        pool: {
          async connect() {
            const record = { releaseCalls: [] as any[], executedSql: [] as string[] };
            checkouts.push(record);
            return {
              async query(sql: string) {
                record.executedSql.push(sql);
                if (sql.includes("SELECT current_database()")) {
                  return { rows: [{ db: DESIGNATED_ISOLATED_DB_NAME }] };
                }
                if (sql.includes("information_schema.columns")) {
                  return { rows: [] };
                }
                if (
                  sql.startsWith("SELECT * FROM public.") ||
                  sql.startsWith('SELECT "id"') ||
                  sql.includes("public.\"is_admin\"")
                ) {
                  if (mode === "fatal") {
                    throw Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
                  }
                  if (mode === "nonfatal") {
                    throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
                  }
                  return { rows: [{ id: "ok" }] };
                }
                return { rows: [] };
              },
              release(err?: any) {
                record.releaseCalls.push(err);
              }
            };
          }
        },
        checkouts
      };
    }

    // (a) runInServiceRoleTransaction: fatal evicts client once; nonfatal rolls back and releases cleanly; ok commits and releases cleanly
    const txFatal = createInstrumentedMockPool("fatal");
    await assert.rejects(
      () => runInServiceRoleTransaction(txFatal.pool as any, async (c: any) => c.query("SELECT * FROM public.courses")),
      /terminating connection/
    );
    assert.equal(txFatal.checkouts.length, 1);
    assert.equal(txFatal.checkouts[0].releaseCalls.length, 1, "Fatal tx error must release client exactly once (no double release)");
    assert.equal(txFatal.checkouts[0].releaseCalls[0]?.code, "57P01", "Fatal tx error must pass error to client.release(err)");
    assert.equal(txFatal.checkouts[0].executedSql.includes("ROLLBACK"), false, "Dead socket must not attempt ROLLBACK");

    const txNonFatal = createInstrumentedMockPool("nonfatal");
    await assert.rejects(
      () => runInServiceRoleTransaction(txNonFatal.pool as any, async (c: any) => c.query("SELECT * FROM public.courses")),
      /duplicate key/
    );
    assert.equal(txNonFatal.checkouts.length, 1);
    assert.equal(txNonFatal.checkouts[0].releaseCalls.length, 1, "Nonfatal tx error must release client exactly once");
    assert.equal(txNonFatal.checkouts[0].releaseCalls[0], undefined, "Healthy client on nonfatal SQL error must release WITHOUT error");
    assert.equal(txNonFatal.checkouts[0].executedSql.includes("ROLLBACK"), true, "Nonfatal SQL error must execute ROLLBACK");

    const txOk = createInstrumentedMockPool("ok");
    await runInServiceRoleTransaction(txOk.pool as any, async (c: any) => c.query("SELECT * FROM public.courses"));
    assert.equal(txOk.checkouts.length, 1);
    assert.equal(txOk.checkouts[0].releaseCalls.length, 1);
    assert.equal(txOk.checkouts[0].releaseCalls[0], undefined);
    assert.equal(txOk.checkouts[0].executedSql.includes("COMMIT"), true);

    // (b) executeQuery & rpc fatal/nonfatal eviction checks
    const qFatal = createInstrumentedMockPool("fatal");
    const qFatalRes: any = await (createPgSupabaseAdapter(qFatal.pool as any, { roleMode: "service_role" })
      .from("courses")
      .select("*") as any);
    assert.equal(qFatalRes.error?.code, "57P01");
    assert.ok(qFatal.checkouts.every((c) => c.releaseCalls.length === 1), "Every checked-out client must be released exactly once");
    const qFatalQueryCheckout = qFatal.checkouts.find((c) => c.executedSql.some((s) => s.includes('public."courses"')));
    assert.ok(qFatalQueryCheckout, "Expected checkout executing SELECT on public.courses");
    assert.equal(qFatalQueryCheckout.releaseCalls[0]?.code, "57P01", "Broken executeQuery client must be evicted via release(err)");
    assert.equal(qFatalQueryCheckout.executedSql.includes("ROLLBACK"), false);

    const qNonFatal = createInstrumentedMockPool("nonfatal");
    const qNonFatalRes: any = await (createPgSupabaseAdapter(qNonFatal.pool as any, { roleMode: "service_role" })
      .from("courses")
      .select("*") as any);
    assert.equal(qNonFatalRes.error?.code, "23505");
    assert.ok(qNonFatal.checkouts.every((c) => c.releaseCalls.length === 1), "Every checked-out client must be released exactly once");
    const qNonFatalQueryCheckout = qNonFatal.checkouts.find((c) => c.executedSql.some((s) => s.includes('public."courses"')));
    assert.ok(qNonFatalQueryCheckout, "Expected checkout executing SELECT on public.courses");
    assert.equal(qNonFatalQueryCheckout.releaseCalls[0], undefined, "Healthy client on nonfatal executeQuery error must release cleanly");
    assert.equal(qNonFatalQueryCheckout.executedSql.includes("ROLLBACK"), true);

    const rpcFatal = createInstrumentedMockPool("fatal");
    const rpcFatalRes = await createPgSupabaseAdapter(rpcFatal.pool as any, { roleMode: "service_role" })
      .rpc("is_admin", {});
    assert.equal(rpcFatalRes.error?.code, "57P01");
    assert.ok(rpcFatal.checkouts.every((c) => c.releaseCalls.length === 1), "Every checked-out RPC client must be released exactly once");
    const rpcFatalQueryCheckout = rpcFatal.checkouts.find((c) => c.executedSql.some((s) => s.includes('public."is_admin"')));
    assert.ok(rpcFatalQueryCheckout, "Expected checkout executing RPC public.is_admin");
    assert.equal(rpcFatalQueryCheckout.releaseCalls[0]?.code, "57P01");
    pass("Fatal connection errors evict broken clients once via client.release(err) while nonfatal SQL errors roll back and release healthy clients cleanly");

    // =========================================================================
    // SUITE 2: P1 — AVAILABILITY CONFIGURATION & SITE SETTINGS (LIVE PG 17)
    // =========================================================================
    console.log("\n=== SUITE 2: P1 AVAILABILITY_RULES & SITE_SETTINGS ===");

    assert.equal(ALLOWED_PUBLIC_TABLES.has("availability_rules"), true);
    assert.equal(ALLOWED_PUBLIC_TABLES.has("site_settings"), true);
    for (const restricted of [
      "_migrations_ledger",
      "invoice_series",
      "credit_note_series",
      "email_dispatch_logs",
      "consultation_order_drafts",
      "consultation_reservations",
      "email_logs"
    ]) {
      assert.equal(ALLOWED_PUBLIC_TABLES.has(restricted), false);
    }
    pass("ALLOWED_PUBLIC_TABLES includes availability_rules & site_settings while excluding all 7 internal/service-role-only tables");

    const serviceAdapter = getSharedStagingServiceAdapter(process.env);
    assert.ok(serviceAdapter, "Service adapter must be available");

    // Sign admin (app_metadata.role='admin') and non-admin student JWTs for live RLS verification
    adminUserId = crypto.randomUUID();
    studentUserId = crypto.randomUUID();
    const suffix = Date.now();
    const adminEmail = `stab.admin.${suffix}@staging.test`;
    const studentEmail = `stab.student.${suffix}@staging.test`;

    const adminToken = signStagingJwt(
      { id: adminUserId, email: adminEmail, app_metadata: { role: "admin" } },
      process.env
    );
    const studentToken = signStagingJwt(
      { id: studentUserId, email: studentEmail, app_metadata: { role: "student" } },
      process.env
    );

    const anonAdapter = getCallerScopedStagingAdapter(null, process.env);
    const studentAdapter = getCallerScopedStagingAdapter(studentToken, process.env);
    const adminAdapter = getCallerScopedStagingAdapter(adminToken, process.env);

    // Anon SELECT allowed, anon UPDATE denied
    const anonReadRules = await anonAdapter.from("availability_rules").select("*").limit(1).maybeSingle();
    assert.equal(anonReadRules.error, null);
    assert.ok(anonReadRules.data, "anon must read seeded availability_rules row");
    const originalRules = { ...anonReadRules.data };

    const anonWriteRules = await anonAdapter
      .from("availability_rules")
      .update({ min_notice_hours: 1 })
      .eq("id", originalRules.id)
      .select()
      .maybeSingle();
    assert.ok(anonWriteRules.error, "anon UPDATE on availability_rules must be denied");

    const anonReadSettings = await anonAdapter.from("site_settings").select("*").limit(1).maybeSingle();
    assert.equal(anonReadSettings.error, null);
    assert.ok(anonReadSettings.data, "anon must read seeded site_settings row");
    const originalSettings = { ...anonReadSettings.data };

    const anonWriteSettings = await anonAdapter
      .from("site_settings")
      .update({ location_city: "Hacked" })
      .eq("id", originalSettings.id)
      .select()
      .maybeSingle();
    assert.ok(anonWriteSettings.error, "anon UPDATE on site_settings must be denied");
    pass("anon caller has SELECT-only access on availability_rules and site_settings (writes rejected)");

    // Non-admin authenticated student UPDATE blocked by public.is_admin() RLS
    const studentWriteRules = await studentAdapter
      .from("availability_rules")
      .update({ min_notice_hours: 1 })
      .eq("id", originalRules.id)
      .select()
      .maybeSingle();
    assert.equal(studentWriteRules.data, null, "Non-admin student UPDATE on availability_rules must update 0 rows under RLS");

    const studentWriteSettings = await studentAdapter
      .from("site_settings")
      .update({ location_city: "Student Hack" })
      .eq("id", originalSettings.id)
      .select()
      .maybeSingle();
    assert.equal(studentWriteSettings.data, null, "Non-admin student UPDATE on site_settings must update 0 rows under RLS");
    pass("Authenticated non-admin student is blocked from modifying availability_rules and site_settings by is_admin() RLS");

    // Admin save & reload on availability_rules (arrays + jsonb + UUID/TEXT id)
    const testBlockedDate = getNextWeekday(14);
    const adminSaveRules = await adminAdapter
      .from("availability_rules")
      .update({
        working_days: [1, 2, 3, 4, 5],
        start_time: "11:00",
        end_time: "19:30",
        slot_duration_minutes: 30,
        buffer_minutes: 15,
        break_periods: [{ start: "14:00", end: "15:00", name: "Strategic Break" }],
        blocked_dates: [testBlockedDate],
        blocked_slots: [{ date: getNextWeekday(10), time: "12:30", reason: "Board Call" }],
        min_notice_hours: 6,
        max_advance_days: 21
      })
      .eq("id", originalRules.id)
      .select()
      .single();
    assert.equal(adminSaveRules.error, null);
    assert.equal(adminSaveRules.data.end_time, "19:30");
    assert.equal(adminSaveRules.data.min_notice_hours, 6);
    assert.equal(adminSaveRules.data.max_advance_days, 21);
    assert.deepEqual(adminSaveRules.data.blocked_dates, [testBlockedDate]);
    assert.equal(adminSaveRules.data.blocked_slots.length, 1);

    // Restore original availability_rules
    const restoreRules = await adminAdapter
      .from("availability_rules")
      .update({
        working_days: originalRules.working_days,
        start_time: originalRules.start_time,
        end_time: originalRules.end_time,
        slot_duration_minutes: originalRules.slot_duration_minutes,
        buffer_minutes: originalRules.buffer_minutes,
        break_periods: originalRules.break_periods,
        blocked_dates: originalRules.blocked_dates,
        blocked_slots: originalRules.blocked_slots,
        min_notice_hours: originalRules.min_notice_hours,
        max_advance_days: originalRules.max_advance_days
      })
      .eq("id", originalRules.id)
      .select()
      .single();
    assert.equal(restoreRules.error, null);

    // Admin save & reload on site_settings
    const adminSaveSettings = await adminAdapter
      .from("site_settings")
      .update({ location_city: "Lucknow, UP (Staging Verified)" })
      .eq("id", originalSettings.id)
      .select()
      .single();
    assert.equal(adminSaveSettings.error, null);
    assert.equal(adminSaveSettings.data.location_city, "Lucknow, UP (Staging Verified)");

    await adminAdapter
      .from("site_settings")
      .update({ location_city: originalSettings.location_city })
      .eq("id", originalSettings.id)
      .select()
      .maybeSingle();
    pass("Admin saves and reloads availability_rules (JSONB + ARRAY + TEXT/UUID ID) and site_settings cleanly");

    // =========================================================================
    // SUITE 3: P1 — CONSULTATION BOOKING SECURITY (SERVER ROUTE + RULES)
    // =========================================================================
    console.log("\n=== SUITE 3: P1 CONSULTATION BOOKING SECURITY ===");

    // Deterministic unit checks on validateConsultationSlotAgainstRules
    // Anchor time: Wednesday 2026-12-16 09:00:00 IST (03:30:00 UTC)
    const fixedNowMs = Date.parse("2026-12-16T09:00:00+05:30");
    const customRules = {
      working_days: [1, 2, 3, 4, 5],
      start_time: "11:00",
      end_time: "20:00",
      slot_duration_minutes: 30,
      buffer_minutes: 15,
      break_periods: [{ start: "14:00", end: "15:00", name: "Lunch" }],
      blocked_dates: ["2026-12-21"],
      blocked_slots: [{ date: "2026-12-22", time: "12:30" }],
      min_notice_hours: 4,
      max_advance_days: 30
    };

    assert.equal(validateConsultationSlotAgainstRules("2026-12-15", "11:00", customRules, fixedNowMs).code, "CONSULTATION_SLOT_IN_PAST");
    assert.equal(validateConsultationSlotAgainstRules("2026-12-16", "11:00", customRules, fixedNowMs).code, "CONSULTATION_INSUFFICIENT_NOTICE"); // 2h < 4h
    assert.equal(validateConsultationSlotAgainstRules("2027-02-15", "11:00", customRules, fixedNowMs).code, "CONSULTATION_MAX_ADVANCE_EXCEEDED"); // > 30d
    assert.equal(validateConsultationSlotAgainstRules("2026-12-19", "11:00", customRules, fixedNowMs).code, "CONSULTATION_NON_WORKING_DAY"); // Saturday
    assert.equal(validateConsultationSlotAgainstRules("2026-12-21", "11:00", customRules, fixedNowMs).code, "CONSULTATION_DATE_BLOCKED");
    assert.equal(validateConsultationSlotAgainstRules("2026-12-22", "12:30", customRules, fixedNowMs).code, "CONSULTATION_SLOT_BLOCKED");
    assert.equal(validateConsultationSlotAgainstRules("2026-12-22", "12:30 PM IST", customRules, fixedNowMs).code, "CONSULTATION_SLOT_BLOCKED");
    assert.equal(validateConsultationSlotAgainstRules("2026-12-22", "09:00", customRules, fixedNowMs).code, "CONSULTATION_OUTSIDE_HOURS");
    assert.equal(validateConsultationSlotAgainstRules("2026-12-22", "20:00", customRules, fixedNowMs).code, "CONSULTATION_OUTSIDE_HOURS");
    assert.equal(validateConsultationSlotAgainstRules("2026-12-22", "14:00", customRules, fixedNowMs).code, "CONSULTATION_BREAK_PERIOD");
    assert.equal(validateConsultationSlotAgainstRules("2026-12-22", "14:45", customRules, fixedNowMs).code, "CONSULTATION_BREAK_PERIOD");
    assert.equal(validateConsultationSlotAgainstRules("2026-12-22", "11:15", customRules, fixedNowMs).code, "CONSULTATION_INVALID_SLOT_INTERVAL");
    assert.equal(validateConsultationSlotAgainstRules("2026-12-22", "16:00", customRules, fixedNowMs).code, "CONSULTATION_INVALID_SLOT_INTERVAL");
    assert.equal(validateConsultationSlotAgainstRules("2026-12-22", "11:00", customRules, fixedNowMs).valid, true);
    assert.equal(validateConsultationSlotAgainstRules("2026-12-22", "03:30 PM IST", customRules, fixedNowMs).valid, true);
    pass("validateConsultationSlotAgainstRules strictly rejects all 9 invalid booking conditions and accepts valid grid slots");

    // Full Express route test with spy Razorpay client + in-memory mock DB to verify
    // HTTP status codes, ZERO orphaned Razorpay orders on 409, hold release on 502, and rate limiting
    const validFutureDate = getNextWeekday(5);
    const blockedFutureDate = getNextWeekday(8);
    const blockedSlotDate = getNextWeekday(9);
    const weekendFutureDate = getNextWeekend(1);
    const farFutureDate = getNextWeekday(45);
    const pastDate = "2020-01-15";

    const mockReservations: any[] = [];
    const mockDrafts: any[] = [];
    const mockBookings: any[] = [
      {
        id: "bkg_existing_fmt",
        booking_date: validFutureDate,
        booking_time: "11:45 AM IST",
        duration_minutes: 30,
        status: "confirmed"
      }
    ];
    const mockAvailability = [
      {
        id: "233d74ce-6146-4c40-b1ac-716fb0d1489d",
        working_days: [1, 2, 3, 4, 5],
        start_time: "11:00",
        end_time: "20:00",
        slot_duration_minutes: 30,
        buffer_minutes: 15,
        break_periods: [{ start: "14:00", end: "15:00", name: "Strategic Break" }],
        blocked_dates: [blockedFutureDate],
        blocked_slots: [{ date: blockedSlotDate, time: "15:30" }],
        min_notice_hours: 4,
        max_advance_days: 30
      }
    ];
    const mockProducts = [
      {
        id: "31bbb9bf-ce10-4da4-a517-dfc673f9b875",
        name: "Business Growth Consultation",
        duration_minutes: 30,
        base_price: 999,
        gst_rate: 0.18,
        currency: "INR",
        active: true
      }
    ];

    const tables: Record<string, any[]> = {
      availability_rules: mockAvailability,
      consultation_products: mockProducts,
      bookings: mockBookings,
      consultation_reservations: mockReservations,
      consultation_order_drafts: mockDrafts
    };

    // Injected failure hooks for fail-closed DB & post-order failure testing
    let availabilityLookupError: any = null;
    let availabilityLookupThrow: any = null;
    let failNextReservationRebind = false;
    let failNextDraftPersist = false;
    let lastRazorpayOrderOptions: any = null;

    const mockDb: any = {
      from(table: string) {
        const filters: any[] = [];
        let op = "select";
        let payload: any = null;
        const exec = async () => {
          if (table === "availability_rules") {
            if (availabilityLookupThrow) {
              const err = availabilityLookupThrow;
              throw err;
            }
            if (availabilityLookupError) {
              return { data: null, error: availabilityLookupError };
            }
          }
          const rows = tables[table] || [];
          const matches = (row: any) =>
            filters.every((f) => {
              if (f.type === "eq") return row[f.col] === f.val;
              if (f.type === "in") return Array.isArray(f.val) && f.val.includes(row[f.col]);
              return true;
            });
          if (op === "update") {
            if (table === "consultation_reservations" && payload?.order_id && failNextReservationRebind) {
              failNextReservationRebind = false;
              return { data: null, error: { code: "08006", message: "simulated rebind connection drop" } };
            }
            const matched = rows.filter(matches);
            for (const m of matched) Object.assign(m, payload);
            return { data: matched, error: null };
          }
          if (op === "upsert") {
            if (table === "consultation_order_drafts" && failNextDraftPersist) {
              failNextDraftPersist = false;
              return { data: null, error: { code: "57014", message: "simulated draft write timeout" } };
            }
            const existing = rows.find((r) => r.razorpay_order_id === payload.razorpay_order_id);
            if (existing) Object.assign(existing, payload);
            else rows.push({ ...payload });
            return { data: [payload], error: null };
          }
          return { data: rows.filter(matches), error: null };
        };
        const b: any = {
          select() { return b; },
          eq(col: string, val: any) { filters.push({ type: "eq", col, val }); return b; },
          in(col: string, val: any) { filters.push({ type: "in", col, val }); return b; },
          limit() { return b; },
          update(p: any) { op = "update"; payload = p; return b; },
          upsert(p: any) { op = "upsert"; payload = p; return b; },
          async maybeSingle() {
            const r = await exec();
            if (r.error) return { data: null, error: r.error };
            return { data: r.data[0] || null, error: null };
          },
          async single() {
            const r = await exec();
            if (r.error) return { data: null, error: r.error };
            return { data: r.data[0] || null, error: null };
          },
          then(res: any, rej: any) { return exec().then(res, rej); }
        };
        return b;
      },
      async rpc(fnName: string, args: any) {
        if (fnName === "acquire_consultation_reservation") {
          const s = Date.parse(args.p_slot_start);
          const e = Date.parse(args.p_slot_end);
          const overlap = mockReservations.find(
            (r) => r.status === "reserved" && Date.parse(r.slot_start) < e && Date.parse(r.slot_end) > s
          );
          if (overlap) {
            return { data: { success: false, code: "SLOT_ALREADY_OCCUPIED", error: "Slot reserved" }, error: null };
          }
          const row = {
            id: `res_${mockReservations.length + 1}`,
            order_id: args.p_order_id,
            consultation_id: args.p_consultation_id,
            slot_start: args.p_slot_start,
            slot_end: args.p_slot_end,
            status: "reserved"
          };
          mockReservations.push(row);
          return { data: { success: true, id: row.id, order_id: row.order_id }, error: null };
        }
        return { data: null, error: { message: `Unknown rpc ${fnName}` } };
      }
    };

    let razorpayCreateCount = 0;
    let failNextRazorpayCreate = false;
    const spyRazorpay = {
      orders: {
        async create(opts: any) {
          razorpayCreateCount += 1;
          lastRazorpayOrderOptions = opts;
          if (failNextRazorpayCreate) {
            failNextRazorpayCreate = false;
            throw new Error("Simulated Razorpay 502 outage");
          }
          return {
            id: `order_stab_${razorpayCreateCount}`,
            amount: opts.amount,
            currency: opts.currency,
            status: "created"
          };
        }
      }
    };

    setMockSupabaseServerClient(mockDb);
    process.env.RAZORPAY_KEY_ID = "rzp_test_stabilization123";
    process.env.VITE_RAZORPAY_KEY_ID = "rzp_test_stabilization123";
    process.env.RAZORPAY_KEY_SECRET = "rzp_test_stabilization_secret_2026";
    setMockRazorpayClient(spyRazorpay);
    resetPaymentRateLimits();

    const app = express();
    app.use(express.json());
    app.use("/api/payments", paymentRoutes);
    server = app.listen(0);
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const mkReq = (date: string, time: string) =>
      postJson(baseUrl, "/api/payments/create-consultation-order", {
        bookingDetails: {
          customerName: "Stability Tester",
          customerEmail: "stab@brand.in",
          date,
          time
        }
      });

    // Reject invalid dates/times with ZERO Razorpay order creations
    assert.equal((await mkReq(pastDate, "11:00")).body.code, "CONSULTATION_SLOT_IN_PAST");
    assert.equal((await mkReq(farFutureDate, "11:00")).body.code, "CONSULTATION_MAX_ADVANCE_EXCEEDED");
    assert.equal((await mkReq(weekendFutureDate, "11:00")).body.code, "CONSULTATION_NON_WORKING_DAY");
    assert.equal((await mkReq(blockedFutureDate, "11:00")).body.code, "CONSULTATION_DATE_BLOCKED");
    assert.equal((await mkReq(blockedSlotDate, "15:30")).body.code, "CONSULTATION_SLOT_BLOCKED");
    assert.equal((await mkReq(validFutureDate, "09:00")).body.code, "CONSULTATION_OUTSIDE_HOURS");
    assert.equal((await mkReq(validFutureDate, "14:00")).body.code, "CONSULTATION_BREAK_PERIOD");
    assert.equal((await mkReq(validFutureDate, "16:00")).body.code, "CONSULTATION_INVALID_SLOT_INTERVAL");
    // Format-normalized pre-order conflict ("11:45" matches existing "11:45 AM IST")
    const fmtConflict = await mkReq(validFutureDate, "11:45");
    assert.equal(fmtConflict.status, 409);
    assert.equal(fmtConflict.body.code, "SLOT_ALREADY_OCCUPIED");
    assert.equal(razorpayCreateCount, 0, "Zero Razorpay orders may be created for rejected/conflicting bookings");
    pass("POST /api/payments/create-consultation-order rejects all invalid rules and format-mismatched booking conflicts with 0 Razorpay orders");

    // Reservation lock BEFORE Razorpay order:
    // 1. First valid request creates 1 Razorpay order and rebinds hold_* -> order_stab_1
    const okRes = await mkReq(validFutureDate, "11:00");
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.orderId, "order_stab_1");
    assert.equal(razorpayCreateCount, 1);
    assert.equal(mockReservations[0].order_id, "order_stab_1", "Provisional hold must be rebound to actual Razorpay order ID");
    assert.equal(mockReservations[0].status, "reserved");

    // 2. Competing request for SAME slot fails with 409 BEFORE calling Razorpay -> 0 orphaned Razorpay orders!
    const collideRes = await mkReq(validFutureDate, "11:00");
    assert.equal(collideRes.status, 409);
    assert.equal(collideRes.body.code, "SLOT_ALREADY_OCCUPIED");
    assert.equal(razorpayCreateCount, 1, "Competing slot request must NOT create an orphaned Razorpay order");
    pass("Lock-before-order prevents orphaned Razorpay orders on 409 SLOT_ALREADY_OCCUPIED and rebinds hold to exact orderId");

    // 3. If Razorpay order creation fails (502), provisional hold is released so retry succeeds!
    failNextRazorpayCreate = true;
    const rzpFailRes = await mkReq(validFutureDate, "12:30");
    assert.equal(rzpFailRes.status, 502);
    assert.equal(mockReservations.find((r) => r.order_id.startsWith("hold_"))?.status, "released");

    const retryOkRes = await mkReq(validFutureDate, "12:30");
    assert.equal(retryOkRes.status, 200);
    pass("Provisional slot hold is immediately released when Razorpay orders.create fails, allowing clean retry");

    // 3b. P2 Fail-closed availability_rules database failure tests (Scenarios I: timeout, J: permission, K: connection)
    const rzpBeforeDbFails = razorpayCreateCount;
    const resvBeforeDbFails = mockReservations.length;
    const draftsBeforeDbFails = mockDrafts.length;
    const unrelatedResvStatusBefore = mockReservations[0]?.status;

    const failClosedScenarios = [
      {
        label: "I. Database timeout (returned error 57014)",
        err: { code: "57014", message: "canceling statement due to statement timeout on availability_rules" },
        throwErr: null
      },
      {
        label: "J. Database permission error (42501)",
        err: { code: "42501", message: "permission denied for table availability_rules" },
        throwErr: null
      },
      {
        label: "K1. Database connection failure (08006)",
        err: { code: "08006", message: "connection failure: server closed the connection unexpectedly" },
        throwErr: null
      },
      {
        label: "K2. Database connection thrown exception (ECONNRESET)",
        err: null,
        throwErr: Object.assign(new Error("read ECONNRESET on availability_rules socket"), { code: "ECONNRESET" })
      }
    ];

    for (const sc of failClosedScenarios) {
      availabilityLookupError = sc.err;
      availabilityLookupThrow = sc.throwErr;
      const failRes = await mkReq(validFutureDate, "15:30");
      availabilityLookupError = null;
      availabilityLookupThrow = null;

      assert.equal(failRes.status, 503, `${sc.label} must fail closed with HTTP 503`);
      assert.equal(failRes.body.code, "AVAILABILITY_RULES_UNAVAILABLE", `${sc.label} code mismatch`);
      assert.equal(failRes.body.orderId, undefined, `${sc.label} must not return an orderId`);
      const bodyStr = JSON.stringify(failRes.body);
      for (const secretLeak of ["57014", "42501", "08006", "ECONNRESET", "permission denied", "statement timeout", "availability_rules"]) {
        assert.equal(bodyStr.includes(secretLeak), false, `${sc.label} leaked DB internals ("${secretLeak}") in HTTP response`);
      }
    }
    assert.equal(razorpayCreateCount, rzpBeforeDbFails, "Fail-closed availability DB failures must trigger ZERO Razorpay order calls");
    assert.equal(mockReservations.length, resvBeforeDbFails, "Fail-closed availability DB failures must create ZERO reservations");
    assert.equal(mockDrafts.length, draftsBeforeDbFails, "Fail-closed availability DB failures must create ZERO drafts");
    assert.equal(mockReservations[0]?.status, unrelatedResvStatusBefore, "Unrelated existing reservations must remain untouched");
    pass("Fail-closed availability_rules lookup returns HTTP 503 on timeout (I), permission error (J), and connection failure (K) with 0 Razorpay/reservation/draft calls and 0 DB detail leaks");

    // 3c. P2 Consultation duration consistency (60-minute product vs 30-minute slot grid + 15-minute buffer)
    // Unit verification on validateConsultationSlotAgainstRules with serviceDurationMinutes=60
    assert.equal(
      validateConsultationSlotAgainstRules("2026-12-22", "13:15", customRules, fixedNowMs, { serviceDurationMinutes: 30 }).valid,
      true,
      "13:15 for 30m (13:15-13:45) fits before 14:00-15:00 break"
    );
    assert.equal(
      validateConsultationSlotAgainstRules("2026-12-22", "13:15", customRules, fixedNowMs, { serviceDurationMinutes: 60 }).code,
      "CONSULTATION_BREAK_PERIOD",
      "13:15 for 60m (13:15-14:15) must be rejected because service window overlaps 14:00-15:00 break"
    );
    assert.equal(
      validateConsultationSlotAgainstRules("2026-12-22", "19:15", customRules, fixedNowMs, { serviceDurationMinutes: 30 }).valid,
      true,
      "19:15 for 30m (19:15-19:45) fits inside 11:00-20:00 hours"
    );
    assert.equal(
      validateConsultationSlotAgainstRules("2026-12-22", "19:15", customRules, fixedNowMs, { serviceDurationMinutes: 60 }).code,
      "CONSULTATION_OUTSIDE_HOURS",
      "19:15 for 60m (19:15-20:15) must be rejected because service end exceeds 20:00 business hours"
    );
    assert.equal(
      validateConsultationSlotAgainstRules("2026-12-22", "11:45", customRules, fixedNowMs, { serviceDurationMinutes: 60 }).code,
      "CONSULTATION_SLOT_BLOCKED",
      "11:45 for 60m (11:45-12:45) must be rejected when 12:30 slot is blocked"
    );

    // Route-level verification with 60-minute product
    const origProductDuration = mockProducts[0].duration_minutes;
    const altFutureDate = getNextWeekday(6);
    mockProducts[0].duration_minutes = 60;
    try {
      const rzpBefore60 = razorpayCreateCount;
      const breakOverlap60 = await mkReq(altFutureDate, "13:15");
      assert.equal(breakOverlap60.status, 400);
      assert.equal(breakOverlap60.body.code, "CONSULTATION_BREAK_PERIOD");

      const offHours60 = await mkReq(altFutureDate, "19:15");
      assert.equal(offHours60.status, 400);
      assert.equal(offHours60.body.code, "CONSULTATION_OUTSIDE_HOURS");
      assert.equal(razorpayCreateCount, rzpBefore60, "Rejected 60-min bookings must create 0 Razorpay orders");

      const valid60 = await mkReq(altFutureDate, "15:30");
      assert.equal(valid60.status, 200);
      assert.equal(valid60.body.durationMinutes, 60);
      assert.equal(lastRazorpayOrderOptions?.notes?.durationMinutes, "60");
      assert.equal(lastRazorpayOrderOptions?.notes?.slotGridDurationMinutes, "30");
      const resv60 = mockReservations.find((r) => r.order_id === valid60.body.orderId);
      assert.ok(resv60, "60-minute reservation must exist");
      assert.equal(
        (Date.parse(resv60.slot_end) - Date.parse(resv60.slot_start)) / 60000,
        60,
        "Reserved slot_end - slot_start must equal authoritative 60-minute product duration"
      );

      // Adjacent grid start at 16:15 (45m after 15:30) overlaps the 60m [15:30, 16:30) reservation -> 409!
      const overlap60 = await mkReq(altFutureDate, "16:15");
      assert.equal(overlap60.status, 409);
      assert.equal(overlap60.body.code, "SLOT_ALREADY_OCCUPIED");
    } finally {
      mockProducts[0].duration_minutes = origProductDuration;
    }
    pass("Consultation duration consistency enforces slot-grid cadence and authoritative product duration (60m vs 30m grid) across validation, overlap, reservation slot_end, and Razorpay metadata");

    // 3d. P3-C Post-Razorpay local persistence failure: hold released & orderId NEVER exposed to client
    failNextReservationRebind = true;
    const rebindFailRes = await mkReq(altFutureDate, "17:00");
    assert.equal(rebindFailRes.status, 503);
    assert.equal(rebindFailRes.body.code, "RESERVATION_ACQUISITION_FAILED");
    assert.equal(rebindFailRes.body.orderId, undefined, "orderId must NOT be exposed on rebind failure");
    assert.equal(
      mockReservations.some((r) => r.status === "reserved" && r.slot_start.includes("T11:30:00")),
      false,
      "Provisional hold must be released when rebind fails"
    );

    failNextDraftPersist = true;
    const draftFailRes = await mkReq(altFutureDate, "17:00");
    assert.equal(draftFailRes.status, 503);
    assert.equal(draftFailRes.body.code, "CONSULTATION_DRAFT_PERSISTENCE_FAILED");
    assert.equal(draftFailRes.body.orderId, undefined, "orderId must NOT be exposed on draft persistence failure");
    assert.equal(
      mockReservations.some((r) => r.status === "reserved" && r.slot_start.includes("T11:30:00")),
      false,
      "Rebound hold must be released when draft persistence fails"
    );

    // Retry on the same 17:00 slot succeeds cleanly after holds were released
    const postFailRetry = await mkReq(altFutureDate, "17:00");
    assert.equal(postFailRetry.status, 200);
    pass("Post-Razorpay rebind and draft persistence failures return HTTP 503, withhold orderId from client, release slot hold, and permit clean retry");

    // 4. Rate limiting on POST /api/payments/create-consultation-order
    resetPaymentRateLimits();
    let hit429 = false;
    let retryAfterHeader: string | null = null;
    for (let i = 0; i < 32; i++) {
      const r = await mkReq(pastDate, "11:00");
      if (r.status === 429) {
        hit429 = true;
        retryAfterHeader = r.headers.get("retry-after");
        assert.equal(r.body.code, "RATE_LIMIT_EXCEEDED");
        break;
      }
    }
    assert.equal(hit429, true, "POST /api/payments/create-consultation-order must enforce paymentRateLimiter (429)");
    assert.ok(Number(retryAfterHeader) >= 1, "429 response must include Retry-After header");
    pass("POST /api/payments/create-consultation-order enforces paymentRateLimiter (HTTP 429 + Retry-After)");

    // =========================================================================
    // SUITE 4: P2 & P3-A — STAGING INVOICE SAFETY & TIGHTENED SYNTHETIC GSTIN
    // =========================================================================
    console.log("\n=== SUITE 4: P2 STAGING INVOICE SAFETY ===");

    assert.equal(isSyntheticTestGstin("09TESTB0000B1Z5"), true);
    assert.equal(isSyntheticTestGstin("07TESTA0000A1Z5"), true);
    assert.equal(isSyntheticTestGstin("09STAGE0000A1Z5"), true);
    assert.equal(isSyntheticTestGstin("09DEMOA0000A1Z5"), true);
    assert.equal(isSyntheticTestGstin("09AABCU9603R1ZM"), false, "Real production UP GSTIN must NOT be treated as synthetic");
    assert.equal(isSyntheticTestGstin("27AAACD1234F1Z2"), false, "Real production MH GSTIN must NOT be treated as synthetic");
    assert.equal(
      isSyntheticTestGstin("09TESTB1234B1Z5"),
      false,
      "GSTIN with TEST alpha but non-0000 PAN serial must be rejected to prevent theoretical real-PAN false positives"
    );
    assert.equal(
      isSyntheticTestGstin("09AABCU0000R1ZM"),
      false,
      "GSTIN with 0000 serial but without explicit synthetic marker must be rejected"
    );

    // Staging mode: reject real production GSTIN
    process.env.STAGING_PG_ADAPTER = "true";
    process.env.APP_ENV = "staging";
    delete process.env.SUPPLIER_GSTIN_UP;
    delete process.env.SUPPLIER_GSTIN_DL;
    process.env.SUPPLIER_GSTIN = "09AABCU9603R1ZM";

    assert.throws(
      () => getAuthoritativeSupplierGstInfo(),
      (err: any) =>
        err instanceof SupplierGstConfigurationError && /SAFETY REJECTED/i.test(err.message),
      "Real production GSTIN must fail closed in staging runtime"
    );
    pass("Staging runtime rejects real production supplier GSTIN fail-closed with SupplierGstConfigurationError");

    // Staging mode: accept synthetic test GSTIN and watermark both Invoice & Credit Note PDFs
    process.env.SUPPLIER_GSTIN = "09TESTB0000B1Z5";
    const stagingInvModel = buildAuthoritativeInvoiceModel({
      invoiceNumber: "DM-2026-27-9001",
      paymentId: "pay_staging_9001",
      orderId: "order_staging_9001",
      customerName: "Staging Buyer",
      customerEmail: "buyer@staging.test",
      amount: 1178.82,
      itemType: "consultation",
      itemTitle: "Business Growth Consultation"
    });
    assert.equal(stagingInvModel.isStagingTestDocument, true);
    assert.equal(stagingInvModel.stagingWatermark, STAGING_INVOICE_WATERMARK);

    const stagingInvPdf = generateAuthoritativeInvoicePdf(stagingInvModel);
    const stagingInvText = stagingInvPdf.toString("utf-8");
    assert.ok(stagingInvText.startsWith("%PDF-1.4"));
    assert.ok(stagingInvText.includes("%%EOF"));
    assert.ok(stagingInvText.includes(STAGING_INVOICE_WATERMARK), "Staging invoice PDF must include exact watermark text");
    assert.ok(stagingInvText.includes("STAGING TEST \\227 NOT A VALID TAX INVOICE"), "Staging invoice PDF must draw WinAnsi watermark");

    const stagingCnModel = buildAuthoritativeCreditNoteModel({
      creditNoteNumber: "CN-2026-27-9001",
      originalInvoiceNumber: "DM-2026-27-9001",
      paymentId: "pay_staging_9001",
      orderId: "order_staging_9001",
      refundId: "rfnd_staging_9001",
      customerName: "Staging Buyer",
      amount: 1178.82
    });
    assert.equal(stagingCnModel.isStagingTestDocument, true);
    const stagingCnPdf = generateAuthoritativeCreditNotePdf(stagingCnModel);
    const stagingCnText = stagingCnPdf.toString("utf-8");
    assert.ok(stagingCnText.includes(STAGING_INVOICE_WATERMARK), "Staging credit note PDF must include exact watermark text");
    pass("Staging invoice & credit note PDFs include 'STAGING TEST — NOT A VALID TAX INVOICE' watermark and valid PDF 1.4 structure");

    // Production mode: real GSTIN allowed, ZERO staging watermark, SUPPLIER_ESTABLISHMENTS unchanged
    process.env.STAGING_PG_ADAPTER = "false";
    process.env.APP_ENV = "production";
    process.env.SUPPLIER_GSTIN = "09AABCU9603R1ZM";

    assert.equal(SUPPLIER_ESTABLISHMENTS.UP_HQ.stateCode, "09");
    assert.equal(SUPPLIER_ESTABLISHMENTS.DL_BRANCH.stateCode, "07");
    assert.equal(SUPPLIER_CONFIG.legalName, "DigitalMuid Technologies Pvt Ltd");

    const prodSupplier = getAuthoritativeSupplierGstInfo("UP_HQ");
    assert.equal(prodSupplier.gstin, "09AABCU9603R1ZM");
    const prodInvModel = buildAuthoritativeInvoiceModel({
      invoiceNumber: "DM-2026-27-0001",
      paymentId: "pay_prod_0001",
      orderId: "order_prod_0001",
      customerName: "Production Customer",
      customerEmail: "customer@example.com",
      amount: 1178.82,
      itemType: "consultation"
    });
    assert.equal("isStagingTestDocument" in prodInvModel, false, "Production model must remain unchanged");
    assert.equal("stagingWatermark" in prodInvModel, false, "Production model must not include stagingWatermark");
    const prodInvPdfText = generateAuthoritativeInvoicePdf(prodInvModel).toString("utf-8");
    assert.equal(prodInvPdfText.includes("STAGING TEST"), false, "Production invoice PDF must NEVER contain staging watermark");
    pass("Production invoice configuration and PDF output remain 100% unchanged when staging is disabled");

    console.log(`\n=============================================================`);
    console.log(`FINAL LOCAL STABILIZATION SUITE: ${passed}/${passed} TESTS PASSED`);
    console.log(`=============================================================`);
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    setMockSupabaseServerClient(null);
    setMockRazorpayClient(null);
    resetPaymentRateLimits();

    // Clean up temporary synthetic users from isolated test database
    if (adminUserId || studentUserId) {
      try {
        process.env.STAGING_PG_ADAPTER = "true";
        process.env.STAGING_DATABASE_URL = APP_ROLE_DB_URL;
        const cleanupPool = getSharedStagingPool(process.env);
        if (cleanupPool) {
          const ids = [adminUserId, studentUserId].filter(Boolean);
          await cleanupPool.query("BEGIN");
          await cleanupPool.query("SET LOCAL ROLE service_role");
          await cleanupPool.query("DELETE FROM public.profiles WHERE id = ANY($1::uuid[])", [ids]);
          await cleanupPool.query("COMMIT");
        }
      } catch (_) {}
    }

    await closeSharedStagingPool();
    // Restore env
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  }
}

runSuite().catch((err) => {
  console.error("❌ FINAL LOCAL STABILIZATION SUITE FAILED:", err);
  process.exit(1);
});
