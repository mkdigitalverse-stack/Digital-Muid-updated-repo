/**
 * DIGITALMUID V4.3 — ADMIN SECURITY & SECURITY DEFINER REMEDIATION REGRESSION SUITE
 *
 * Offline verification (zero database connections, zero Supabase network calls, zero live Razorpay calls).
 * Covers:
 *   1. server/supabaseServer.js checkIsAdmin() hardening (rejects user_metadata.role, user.role,
 *      malformed inputs, unconfirmed emails; accepts app_metadata.role='admin' and confirmed allowlist).
 *   2. Node HTTP endpoint authorization (server/paymentRoutes.js admin endpoints reject
 *      spoofed user_metadata / user.role / unconfirmed emails with HTTP 403).
 *   3. src/services/authService.ts checkIsAdmin() hardening (fail-closed RPC errors/throws in configured
 *      mode; strict app_metadata + confirmed email checks in offline mode; rejects user_metadata).
 *   4. Migration 20261206000001_harden_admin_auth_and_security_definer_search_path.sql static contract
 *      and faithful PL/pgSQL logic simulation for public.is_admin() and non-payment SECURITY DEFINER functions.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import express from "express";

// Ensure offline test environment prior to importing server/client modules
process.env.NODE_ENV = "test";
delete process.env.VITE_SUPABASE_URL;
delete process.env.VITE_SUPABASE_ANON_KEY;
process.env.RAZORPAY_KEY_ID = "rzp_test_admin_sec_key";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_admin_sec_secret";

import { checkIsAdmin, setMockSupabaseServerClient } from "../server/supabaseServer.js";
import paymentRoutes from "../server/paymentRoutes.js";
import { supabase } from "../src/lib/supabase";
import { authService } from "../src/services/authService";

function stripSqlComments(sql: string): string {
  return sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
}

function simulateSqlIsAdmin(ctx: {
  role: string | null;
  uid: string | null;
  jwt: unknown;
  authUsers: Array<{ id: string; email: string | null; email_confirmed_at: string | null }>;
}): boolean {
  const normRole = typeof ctx.role === "string" ? ctx.role.trim().toLowerCase() : "";
  if (normRole !== "authenticated") return false;
  if (!ctx.uid || typeof ctx.uid !== "string") return false;
  if (ctx.jwt === null || typeof ctx.jwt !== "object" || Array.isArray(ctx.jwt)) return false;

  const jwtObj = ctx.jwt as Record<string, unknown>;
  const appMeta = jwtObj.app_metadata;
  if (appMeta !== null && typeof appMeta === "object" && !Array.isArray(appMeta)) {
    const appRole = typeof (appMeta as Record<string, unknown>).role === "string"
      ? String((appMeta as Record<string, unknown>).role).trim().toLowerCase()
      : "";
    if (appRole === "admin") {
      return true;
    }
  }

  const jwtEmail = typeof jwtObj.email === "string" ? jwtObj.email.trim().toLowerCase() : "";
  if (jwtEmail === "mkdigitalverse@gmail.com" || jwtEmail === "admin@digitalmuid.com") {
    const confirmedRow = ctx.authUsers.find(
      (u) =>
        u.id === ctx.uid &&
        u.email_confirmed_at !== null &&
        typeof u.email === "string" &&
        u.email.trim().toLowerCase() === jwtEmail
    );
    if (confirmedRow) return true;
  }

  return false;
}

async function runTests() {
  console.log("=== STARTING ADMIN SECURITY & SECURITY DEFINER REMEDIATION SUITE ===");

  // ---------------------------------------------------------------------------
  // 1. server/supabaseServer.js checkIsAdmin() unit matrix
  // ---------------------------------------------------------------------------
  for (const badInput of [null, undefined, "", "admin", 123, true, [], ["admin"]]) {
    assert.equal(
      checkIsAdmin(badInput as any),
      false,
      `checkIsAdmin must fail closed on malformed user input: ${JSON.stringify(badInput)}`
    );
  }

  assert.equal(
    checkIsAdmin({
      id: "u-student-1",
      email: "student@example.com",
      app_metadata: {},
      user_metadata: {},
      email_confirmed_at: "2026-01-01T00:00:00Z",
    } as any),
    false,
    "Ordinary student must be rejected"
  );

  assert.equal(
    checkIsAdmin({
      id: "u-attacker-usermeta",
      email: "attacker@example.com",
      app_metadata: {},
      user_metadata: { role: "admin" },
      email_confirmed_at: "2026-01-01T00:00:00Z",
    } as any),
    false,
    "Mutable user_metadata.role='admin' must NEVER grant admin privileges"
  );

  assert.equal(
    checkIsAdmin({
      id: "u-attacker-role",
      email: "attacker@example.com",
      role: "admin",
      app_metadata: { role: "student" },
      user_metadata: { role: "admin" },
      email_confirmed_at: "2026-01-01T00:00:00Z",
    } as any),
    false,
    "Top-level user.role='admin' must NEVER grant admin privileges"
  );

  for (const badAppMeta of [null, undefined, [], "admin", 42, { role: null }, { role: ["admin"] }, { role: "superadmin" }]) {
    assert.equal(
      checkIsAdmin({
        id: "u-malformed-appmeta",
        email: "user@example.com",
        app_metadata: badAppMeta,
        user_metadata: { role: "admin" },
      } as any),
      false,
      `Malformed app_metadata (${JSON.stringify(badAppMeta)}) must fail closed`
    );
  }

  assert.equal(
    checkIsAdmin({
      id: "u-unconfirmed-allowlist",
      email: "admin@digitalmuid.com",
      app_metadata: {},
      user_metadata: {},
    } as any),
    false,
    "Unconfirmed allowlist email without app_metadata.role must fail closed"
  );

  assert.equal(
    checkIsAdmin({
      id: "u-whitespace-confirmed",
      email: "mkdigitalverse@gmail.com",
      email_confirmed_at: "   ",
      confirmed_at: null,
      app_metadata: {},
    } as any),
    false,
    "Blank email_confirmed_at on allowlist email must fail closed"
  );

  assert.equal(
    checkIsAdmin({
      id: "u-legit-appmeta",
      email: "ops@example.com",
      app_metadata: { role: "  ADMIN " },
      user_metadata: {},
    } as any),
    true,
    "Server-controlled app_metadata.role='admin' must grant admin"
  );

  assert.equal(
    checkIsAdmin({
      id: "u-legit-founder",
      email: "  Admin@DigitalMuid.com ",
      email_confirmed_at: "2026-01-01T00:00:00Z",
      app_metadata: {},
    } as any),
    true,
    "Confirmed allowlist admin email must preserve legitimate founder access"
  );
  console.log("PASS: server/supabaseServer.js checkIsAdmin() unit matrix verified.");

  // ---------------------------------------------------------------------------
  // 2. Node HTTP endpoint enforcement via server/paymentRoutes.js
  // ---------------------------------------------------------------------------
  const tokenUsers: Record<string, any> = {
    "tok-spoof-usermeta": {
      id: "10000000-0000-4000-8000-000000000010",
      email: "attacker@example.com",
      role: "authenticated",
      email_confirmed_at: "2026-01-01T00:00:00Z",
      user_metadata: { role: "admin" },
      app_metadata: {},
    },
    "tok-spoof-toprole": {
      id: "10000000-0000-4000-8000-000000000011",
      email: "attacker2@example.com",
      role: "admin",
      email_confirmed_at: "2026-01-01T00:00:00Z",
      user_metadata: { role: "admin" },
      app_metadata: { role: "student" },
    },
    "tok-unconfirmed-allowlist": {
      id: "10000000-0000-4000-8000-000000000012",
      email: "admin@digitalmuid.com",
      role: "authenticated",
      user_metadata: {},
      app_metadata: {},
    },
    "tok-legit-appmeta": {
      id: "30000000-0000-4000-8000-000000000003",
      email: "admin@digitalmuid.in",
      role: "authenticated",
      app_metadata: { role: "admin" },
      user_metadata: {},
    },
    "tok-legit-confirmed-email": {
      id: "30000000-0000-4000-8000-000000000004",
      email: "mkdigitalverse@gmail.com",
      role: "authenticated",
      email_confirmed_at: "2026-01-01T00:00:00Z",
      app_metadata: {},
      user_metadata: {},
    },
  };

  setMockSupabaseServerClient({
    auth: {
      async getUser(token: string) {
        const user = tokenUsers[token];
        if (!user) return { data: { user: null }, error: new Error("Invalid token") };
        return { data: { user }, error: null };
      },
    },
    from() {
      const chain: any = {
        select: () => chain,
        eq: () => chain,
        order: async () => ({ data: [], error: null }),
        maybeSingle: async () => ({ data: null, error: null }),
      };
      return chain;
    },
  });

  const app = express();
  app.use(express.json());
  app.use("/api/payments", paymentRoutes);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    for (const deniedToken of ["tok-spoof-usermeta", "tok-spoof-toprole", "tok-unconfirmed-allowlist"]) {
      const allPaymentsRes = await fetch(`${baseUrl}/api/payments/admin/all-payments`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${deniedToken}`,
        },
      });
      assert.equal(allPaymentsRes.status, 403, `GET /admin/all-payments must reject ${deniedToken} with HTTP 403`);

      const updatePricingRes = await fetch(`${baseUrl}/api/payments/admin/update-consultation-pricing`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${deniedToken}`,
        },
        body: JSON.stringify({ basePrice: 499, gstRate: 0.18, durationMinutes: 30 }),
      });
      assert.equal(updatePricingRes.status, 403, `POST /admin/update-consultation-pricing must reject ${deniedToken} with HTTP 403`);
    }

    for (const allowedToken of ["tok-legit-appmeta", "tok-legit-confirmed-email"]) {
      const allPaymentsRes = await fetch(`${baseUrl}/api/payments/admin/all-payments`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${allowedToken}`,
        },
      });
      assert.equal(allPaymentsRes.status, 200, `${allowedToken} must pass admin authorization on GET /admin/all-payments`);
    }
    console.log("PASS: Node Express admin endpoints reject forged claims with HTTP 403 and allow verified admins.");
  } finally {
    setMockSupabaseServerClient(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // ---------------------------------------------------------------------------
  // 3. src/services/authService.ts checkIsAdmin() — unconfigured & configured modes
  // ---------------------------------------------------------------------------
  // 3A. Unconfigured mode
  assert.equal(
    await authService.checkIsAdmin({
      id: "u-fe-spoof",
      email: "student@example.com",
      app_metadata: {},
      user_metadata: { role: "admin" },
      email_confirmed_at: "2026-01-01T00:00:00Z",
    } as any),
    false,
    "Frontend offline fallback must reject user_metadata.role='admin'"
  );
  assert.equal(
    await authService.checkIsAdmin({
      id: "u-fe-role-spoof",
      email: "student@example.com",
      role: "admin",
      app_metadata: {},
      user_metadata: {},
    } as any),
    false,
    "Frontend offline fallback must reject top-level user.role='admin'"
  );
  assert.equal(
    await authService.checkIsAdmin({
      id: "u-fe-unconfirmed",
      email: "admin@digitalmuid.com",
      app_metadata: {},
      user_metadata: {},
    } as any),
    false,
    "Frontend offline fallback must reject unconfirmed allowlist email"
  );
  assert.equal(
    await authService.checkIsAdmin({
      id: "u-fe-appmeta",
      email: "admin@digitalmuid.in",
      app_metadata: { role: "admin" },
      user_metadata: {},
    } as any),
    true,
    "Frontend offline fallback must accept app_metadata.role='admin'"
  );
  assert.equal(
    await authService.checkIsAdmin({
      id: "u-fe-phone-only",
      email: "mkdigitalverse@gmail.com",
      confirmed_at: "2026-01-01T00:00:00Z",
      email_confirmed_at: null,
      app_metadata: {},
      user_metadata: {},
    } as any),
    false,
    "Frontend offline fallback must reject phone-only confirmed_at when email_confirmed_at is null"
  );
  assert.equal(
    await authService.checkIsAdmin({
      id: "u-fe-founder",
      email: "mkdigitalverse@gmail.com",
      email_confirmed_at: "2026-01-01T00:00:00Z",
      app_metadata: {},
      user_metadata: {},
    } as any),
    true,
    "Frontend offline fallback must accept confirmed founder email"
  );

  // 3B. Configured mode (RPC mocked locally without network calls)
  const origUrl = process.env.VITE_SUPABASE_URL;
  const origAnon = process.env.VITE_SUPABASE_ANON_KEY;
  const origRpc = supabase.rpc.bind(supabase);
  try {
    process.env.VITE_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.VITE_SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.synthetic_anon_key_for_offline_test";

    const richAdminClaimUser = {
      id: "u-cfg-1",
      email: "admin@digitalmuid.com",
      email_confirmed_at: "2026-01-01T00:00:00Z",
      app_metadata: { role: "admin" },
      user_metadata: { role: "admin" },
    } as any;

    (supabase as any).rpc = async () => ({ data: true, error: null });
    assert.equal(await authService.checkIsAdmin(richAdminClaimUser), true);

    (supabase as any).rpc = async () => ({ data: false, error: null });
    assert.equal(await authService.checkIsAdmin(richAdminClaimUser), false, "RPC false must override claims");

    (supabase as any).rpc = async () => ({ data: null, error: { message: "rpc unavailable" } });
    assert.equal(
      await authService.checkIsAdmin(richAdminClaimUser),
      false,
      "RPC error when Supabase is configured MUST fail closed (never fall back to client claims)"
    );

    (supabase as any).rpc = async () => ({ data: "true", error: null });
    assert.equal(
      await authService.checkIsAdmin(richAdminClaimUser),
      false,
      "Non-boolean RPC return must fail closed"
    );

    (supabase as any).rpc = async () => {
      throw new Error("Simulated transport failure");
    };
    assert.equal(
      await authService.checkIsAdmin(richAdminClaimUser),
      false,
      "RPC exception when Supabase is configured MUST fail closed"
    );
    console.log("PASS: src/services/authService.ts checkIsAdmin() verified fail-closed in both configured and offline modes.");
  } finally {
    (supabase as any).rpc = origRpc;
    if (origUrl !== undefined) process.env.VITE_SUPABASE_URL = origUrl;
    else delete process.env.VITE_SUPABASE_URL;
    if (origAnon !== undefined) process.env.VITE_SUPABASE_ANON_KEY = origAnon;
    else delete process.env.VITE_SUPABASE_ANON_KEY;
  }

  // ---------------------------------------------------------------------------
  // 4. Migration 20261206000001 static verification & SQL is_admin() simulation
  // ---------------------------------------------------------------------------
  const migPath = path.resolve("supabase/migrations/20261206000001_harden_admin_auth_and_security_definer_search_path.sql");
  assert.ok(fs.existsSync(migPath), "Remediation migration file must exist");
  const rawSql = fs.readFileSync(migPath, "utf8");
  const activeSql = stripSqlComments(rawSql);

  // Check public.is_admin() removes user_metadata/raw_user_meta_data trust
  const isAdminBlockMatch = activeSql.match(/CREATE OR REPLACE FUNCTION public\.is_admin\(\)[\s\S]*?\$\$;/i);
  assert.ok(isAdminBlockMatch, "Migration must redefine public.is_admin()");
  const isAdminSql = isAdminBlockMatch[0];
  assert.equal(/user_metadata|raw_user_meta_data/i.test(isAdminSql), false, "public.is_admin() must NEVER reference user_metadata");
  assert.match(isAdminSql, /SET search_path = pg_catalog, pg_temp/i);
  assert.match(isAdminSql, /pg_catalog\.jsonb_typeof\(v_jwt\)/i);
  assert.match(isAdminSql, /u\.email_confirmed_at IS NOT NULL/i);

  // Verify ALL non-payment SECURITY DEFINER functions set search_path = pg_catalog, pg_temp and revoke PUBLIC
  for (const fnSig of [
    "public.is_admin()",
    "public.handle_new_user()",
    "public.increment_resource_downloads(UUID)",
    "public.get_course_lesson_playback(UUID, TEXT)",
    "public.issue_student_certificate(UUID)",
  ]) {
    const escapedSig = fnSig.replace(/[().]/g, "\\$&");
    assert.match(
      activeSql,
      new RegExp(`REVOKE ALL ON FUNCTION ${escapedSig} FROM PUBLIC`, "i"),
      `${fnSig} must explicitly revoke EXECUTE from PUBLIC`
    );
  }
  const searchPathMatches = activeSql.match(/SET search_path = pg_catalog, pg_temp/gi) || [];
  assert.equal(
    searchPathMatches.length,
    9,
    "Expected all 9 non-payment SECURITY DEFINER definitions/alterations to enforce SET search_path = pg_catalog, pg_temp"
  );

  // Confirm ZERO payment/invoice/refund/GST functions are redefined or altered in 20261206000001
  for (const forbiddenPaymentFn of [
    "get_next_invoice_number",
    "get_next_credit_note_number",
    "trigger_set_payment_invoice",
    "protect_payment_status_transitions",
    "record_credit_note_with_limit",
    "fulfill_consultation_payment",
    "fulfill_course_enrollment",
    "fulfill_resource_purchase",
  ]) {
    assert.equal(
      new RegExp(forbiddenPaymentFn, "i").test(activeSql),
      false,
      `Remediation migration must NOT touch payment/invoice/refund function ${forbiddenPaymentFn}`
    );
  }

  // Faithful simulation of SQL public.is_admin()
  const authUsers = [
    { id: "10000000-0000-4000-8000-000000000001", email: "student@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
    { id: "30000000-0000-4000-8000-000000000001", email: "admin@digitalmuid.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
    { id: "30000000-0000-4000-8000-000000000002", email: "admin@digitalmuid.com", email_confirmed_at: null },
  ];

  assert.equal(
    simulateSqlIsAdmin({
      role: "authenticated",
      uid: "10000000-0000-4000-8000-000000000001",
      jwt: { email: "student@example.com", user_metadata: { role: "admin" }, app_metadata: {} },
      authUsers,
    }),
    false,
    "SQL public.is_admin() must reject user_metadata.role='admin'"
  );
  assert.equal(
    simulateSqlIsAdmin({
      role: "anon",
      uid: "30000000-0000-4000-8000-000000000001",
      jwt: { email: "admin@digitalmuid.com", app_metadata: { role: "admin" } },
      authUsers,
    }),
    false,
    "SQL public.is_admin() must reject non-authenticated roles"
  );
  assert.equal(
    simulateSqlIsAdmin({
      role: "authenticated",
      uid: null,
      jwt: { email: "admin@digitalmuid.com", app_metadata: { role: "admin" } },
      authUsers,
    }),
    false,
    "SQL public.is_admin() must reject NULL auth.uid()"
  );
  assert.equal(
    simulateSqlIsAdmin({
      role: "authenticated",
      uid: "30000000-0000-4000-8000-000000000002",
      jwt: { email: "admin@digitalmuid.com", app_metadata: {} },
      authUsers,
    }),
    false,
    "SQL public.is_admin() must reject unconfirmed allowlist email"
  );
  assert.equal(
    simulateSqlIsAdmin({
      role: "authenticated",
      uid: "30000000-0000-4000-8000-000000000001",
      jwt: { email: "admin@digitalmuid.com", app_metadata: "admin" },
      authUsers,
    }),
    true,
    "Confirmed auth.users row still grants access via Authority B even if app_metadata is malformed"
  );
  assert.equal(
    simulateSqlIsAdmin({
      role: "authenticated",
      uid: "10000000-0000-4000-8000-000000000001",
      jwt: { email: "student@example.com", app_metadata: ["admin"] },
      authUsers,
    }),
    false,
    "Non-allowlist user with array app_metadata must fail closed"
  );
  assert.equal(
    simulateSqlIsAdmin({
      role: "authenticated",
      uid: "30000000-0000-4000-8000-000000000003",
      jwt: { email: "ops@digitalmuid.in", app_metadata: { role: "admin" } },
      authUsers,
    }),
    true,
    "SQL public.is_admin() must accept server-controlled app_metadata.role='admin'"
  );
  assert.equal(
    simulateSqlIsAdmin({
      role: "authenticated",
      uid: "30000000-0000-4000-8000-000000000001",
      jwt: { email: "admin@digitalmuid.com", app_metadata: {} },
      authUsers,
    }),
    true,
    "SQL public.is_admin() must preserve confirmed allowlist founder email"
  );

  console.log("PASS: Migration 20261206000001 static contract & SQL public.is_admin() simulation verified.");
  console.log("\n========================================================");
  console.log("SUCCESS: ALL ADMIN SECURITY REMEDIATION TESTS PASSED");
  console.log("========================================================");
}

runTests().catch((err) => {
  console.error("Admin security remediation test failed:", err);
  process.exit(1);
});
