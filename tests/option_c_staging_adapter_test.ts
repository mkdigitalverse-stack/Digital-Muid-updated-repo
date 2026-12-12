/**
 * DIGITALMUID V4.3 — OPTION C ISOLATED STAGING ADAPTER, SECURITY REMEDIATION (P0 + P1), RLS & E2E SUITE
 * File: tests/option_c_staging_adapter_test.ts
 *
 * Verifies all Option C P0 + P1 remediation requirements and all 12 verification checks against
 * the live isolated PostgreSQL 17 database (`digitalmuid_v43_isolated_test`) and live Express server:
 *   1. P0-1: Hardcoded StagingPass123! fallback removed; admin login with StagingPass123! fails (401);
 *      NULL/empty encrypted_password always fails (401); synthetic student bcrypt (cost 10) login succeeds.
 *   2. P0-2: Explicit database host allowlist (`localhost`/`127.0.0.1` for local; remote requires exact
 *      `STAGING_ALLOWED_DB_HOST` match; rejects missing/mismatched/wildcard/IP/alias/Supabase hosts).
 *   3. P0-3: TLS certificate verification enforced (`ssl: { rejectUnauthorized: true }`) on non-loopback
 *      connections; insecure SSL parameters (`sslmode=disable`, `no-verify`, `allow`, `prefer`, `ssl=false`) fail closed.
 *   4. P1-4: Hardened JWT claim validation (`sub` canonical UUID, `role === "authenticated"`,
 *      `aud === "authenticated"`, `iss === "digitalmuid-staging-v43"`, signature, expiration).
 *   5. P1-2: Schema-aware JSONB vs PostgreSQL ARRAY serialization verified with real PostgreSQL 17 writes
 *      and reads across `courses` (`curriculum` JSONB + `highlights`/`tags` text[] + `related_articles` uuid[]),
 *      `consultation_products` (`features` JSONB), and `frameworks` (`framework_content` JSONB with stages &
 *      visual_metadata + `tags` text[] + `related_articles` uuid[]).
 *   6. P1-1 + Stabilization: Exact 27-table allowlist across 34 public tables (`availability_rules`,
 *      `site_settings`, `course_lesson_media`, `email_automations`, `bump_offers` allowed; all 7
 *      restricted internal/service-role-only tables and nonexistent tables rejected).
 *   7. P1-3a: `resource_purchases` RLS policies + `availability_rules` & `site_settings` least-privilege RLS.
 *   8. P1-3b: `crm_leads` RLS policies: `anon` and `authenticated` can insert leads, while `SELECT`, `UPDATE`,
 *      and `DELETE` are blocked for `anon` and non-admin `authenticated` users and permitted for admin.
 *   9. Paid resource purchase + protected PDF download.
 *  10. Course purchase + enrollment.
 *  11. Consultation booking + concurrent GiST slot lock (409 on competing reservation).
 *  12. Webhook idempotency, synthetic GST invoice generation, and refund revocation (403 after refund).
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ALLOWED_PUBLIC_TABLES,
  DESIGNATED_ISOLATED_DB_NAME,
  STAGING_JWT_AUDIENCE,
  STAGING_JWT_ISSUER,
  validateStagingDatabaseConfig,
  isStagingPgAdapterEnabled,
  signStagingJwt,
  verifyStagingJwt,
  serializeParamForColumn,
  createPgSupabaseAdapter,
  getSharedStagingPool,
  closeSharedStagingPool
} from "../server/pgStagingAdapter.js";
import { setMockRazorpayClient } from "../server/razorpay.js";

const STAGING_TEST_SECRET = "option_c_staging_hmac_secret_32_bytes_minimum_key_2026";
const STAGING_GATE_TOKEN = "option_c_staging_access_gate_token_min_32_bytes_2026";
const WEBHOOK_SECRET = "whsec_option_c_isolated_test_secret";
const RAZORPAY_KEY_SECRET = "rzp_test_secret_option_c_isolated";

const STUDENT_A_PASSWORD = "SyntheticStudent1_Test#2026!";
const STUDENT_B_PASSWORD = "SyntheticStudent2_Test#2026!";

const STUDENT_A = {
  id: "10000000-0000-4000-8000-000000000001",
  email: "student1.synthetic@example.test",
  user_metadata: { full_name: "Aarav Sharma" },
  app_metadata: {}
};

const STUDENT_B = {
  id: "10000000-0000-4000-8000-000000000002",
  email: "student2.synthetic@example.test",
  user_metadata: { full_name: "Priya Verma" },
  app_metadata: {}
};

const ADMIN_USER = {
  id: "30000000-0000-4000-8000-000000000003",
  email: "admin@digitalmuid.in",
  user_metadata: { role: "admin" },
  app_metadata: { role: "admin" }
};

function signPaymentHmac(orderId: string, paymentId: string): string {
  return crypto
    .createHmac("sha256", RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

function signWebhookBody(rawBody: string): string {
  return crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(rawBody)
    .digest("hex");
}

function mintCustomJwt(payloadObj: Record<string, any>, secret = STAGING_TEST_SECRET): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "HS256", typ: "JWT", kid: STAGING_JWT_ISSUER })
  ).toString("base64url");
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const sig = crypto.createHmac("sha256", secret).update(signingInput, "utf8").digest("base64url");
  return `${signingInput}.${sig}`;
}

async function httpReq(
  baseUrl: string,
  method: string,
  pathStr: string,
  options: { body?: any; rawBody?: string; headers?: Record<string, string>; skipStagingGate?: boolean } = {}
) {
  const url = `${baseUrl}${pathStr}`;
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (
    !options.skipStagingGate &&
    process.env.STAGING_PG_ADAPTER === "true" &&
    process.env.STAGING_ACCESS_TOKEN &&
    !pathStr.startsWith("/api/payments/webhook") &&
    !headers["X-Staging-Access-Token"]
  ) {
    headers["X-Staging-Access-Token"] = process.env.STAGING_ACCESS_TOKEN;
  }
  let reqBody: string | undefined;
  if (options.rawBody !== undefined) {
    reqBody = options.rawBody;
    if (!headers["Content-Type"]) headers["Content-Type"] = "application/json";
  } else if (options.body !== undefined) {
    reqBody = JSON.stringify(options.body);
    if (!headers["Content-Type"]) headers["Content-Type"] = "application/json";
  }

  const res = await fetch(url, { method, headers, body: reqBody });
  const contentType = res.headers.get("content-type") || "";
  const arrayBuf = await res.arrayBuffer();
  const buf = Buffer.from(arrayBuf);
  const text = buf.toString("utf8");
  let json: any = null;
  if (contentType.includes("application/json")) {
    try {
      json = JSON.parse(text);
    } catch {}
  }
  return { status: res.status, headers: res.headers, buf, text, body: json };
}

async function runOptionCTests() {
  let passed = 0;
  function recordPass(name: string) {
    passed += 1;
    console.log(`  ✓ PASS [${passed}]: ${name}`);
  }

  console.log("======================================================================");
  console.log("DIGITALMUID V4.3 — OPTION C SECURITY REMEDIATION (P0 + P1) TEST SUITE");
  console.log("======================================================================");

  // ---------------------------------------------------------------------------
  // SECTION 1: P0-2 & P0-3 — Database Host Allowlist & TLS Certificate Verification
  // ---------------------------------------------------------------------------
  console.log("\n--- Section 1: P0-2 & P0-3 Database Host Allowlist & TLS Enforcement ---");

  assert.equal(isStagingPgAdapterEnabled({}), false, "Disabled when env is empty");
  assert.equal(
    isStagingPgAdapterEnabled({
      STAGING_PG_ADAPTER: "false",
      STAGING_DATABASE_URL: `postgresql://postgres@127.0.0.1:5432/${DESIGNATED_ISOLATED_DB_NAME}`
    }),
    false,
    "Disabled when STAGING_PG_ADAPTER is false"
  );
  assert.equal(
    isStagingPgAdapterEnabled({
      STAGING_PG_ADAPTER: "true",
      STAGING_DATABASE_URL: "postgresql://postgres@127.0.0.1:5432/production_db"
    }),
    false,
    "Rejects non-designated database names"
  );

  // Local loopback (127.0.0.1 and localhost) permitted for isolated local testing
  const local127Cfg = validateStagingDatabaseConfig({
    STAGING_PG_ADAPTER: "true",
    STAGING_DATABASE_URL: `postgresql://postgres@127.0.0.1:5432/${DESIGNATED_ISOLATED_DB_NAME}`
  });
  assert.equal(local127Cfg.valid, true);
  assert.equal(local127Cfg.isLoopback, true);
  assert.equal(local127Cfg.ssl, false);

  const localhostCfg = validateStagingDatabaseConfig({
    STAGING_PG_ADAPTER: "true",
    STAGING_DATABASE_URL: `postgresql://postgres@localhost:5432/${DESIGNATED_ISOLATED_DB_NAME}`
  });
  assert.equal(localhostCfg.valid, true);
  assert.equal(localhostCfg.isLoopback, true);
  recordPass("P0-2: Loopback hosts (127.0.0.1 and localhost) with exact DB name are permitted for isolated testing");

  // Remote host WITHOUT STAGING_ALLOWED_DB_HOST must fail closed
  const remoteNoAllowHost = validateStagingDatabaseConfig({
    STAGING_PG_ADAPTER: "true",
    STAGING_DATABASE_URL: `postgresql://user:pass@ep-staging-v43.us-east-2.aws.neon.tech:5432/${DESIGNATED_ISOLATED_DB_NAME}`
  });
  assert.equal(remoteNoAllowHost.valid, false);
  assert.match(remoteNoAllowHost.reason || "", /STAGING_ALLOWED_DB_HOST/i);

  // Remote host WITH mismatched STAGING_ALLOWED_DB_HOST must fail closed
  const remoteMismatchHost = validateStagingDatabaseConfig({
    STAGING_PG_ADAPTER: "true",
    STAGING_DATABASE_URL: `postgresql://user:pass@ep-unexpected.us-east-2.aws.neon.tech:5432/${DESIGNATED_ISOLATED_DB_NAME}`,
    STAGING_ALLOWED_DB_HOST: "ep-staging-v43.us-east-2.aws.neon.tech"
  });
  assert.equal(remoteMismatchHost.valid, false);

  // Wildcard STAGING_ALLOWED_DB_HOST must fail closed
  const remoteWildcardHost = validateStagingDatabaseConfig({
    STAGING_PG_ADAPTER: "true",
    STAGING_DATABASE_URL: `postgresql://user:pass@ep-staging-v43.us-east-2.aws.neon.tech:5432/${DESIGNATED_ISOLATED_DB_NAME}`,
    STAGING_ALLOWED_DB_HOST: "*.us-east-2.aws.neon.tech"
  });
  assert.equal(remoteWildcardHost.valid, false);

  // Raw IP address, loopback alias (127.0.0.2, 0.0.0.0, [::1]), and single-label alias must fail closed
  for (const badHost of ["203.0.113.42", "127.0.0.2", "0.0.0.0", "[::1]", "internal-postgres-alias"]) {
    const cfg = validateStagingDatabaseConfig({
      STAGING_PG_ADAPTER: "true",
      STAGING_DATABASE_URL: `postgresql://user:pass@${badHost}:5432/${DESIGNATED_ISOLATED_DB_NAME}`,
      STAGING_ALLOWED_DB_HOST: badHost
    });
    assert.equal(cfg.valid, false, `Host "${badHost}" must be rejected`);
  }

  // Supabase hostnames must fail closed even if STAGING_ALLOWED_DB_HOST is set to match
  for (const sbHost of [
    "db.kpuxtsworzkueyffjaaz.supabase.co",
    "aws-0-ap-south-1.pooler.supabase.com",
    "project.supabase.in"
  ]) {
    const cfg = validateStagingDatabaseConfig({
      STAGING_PG_ADAPTER: "true",
      STAGING_DATABASE_URL: `postgresql://user:pass@${sbHost}:5432/${DESIGNATED_ISOLATED_DB_NAME}`,
      STAGING_ALLOWED_DB_HOST: sbHost
    });
    assert.equal(cfg.valid, false, `Supabase host "${sbHost}" must be rejected`);
  }
  recordPass("P0-2: Remote URLs without exact STAGING_ALLOWED_DB_HOST, wildcards, raw IPs, aliases, and Supabase hosts fail closed");

  // P0-3: Insecure SSL modes must fail closed
  const remoteAllowedHost = "ep-staging-v43.us-east-2.aws.neon.tech";
  for (const insecureQuery of [
    "sslmode=disable",
    "sslmode=no-verify",
    "sslmode=allow",
    "sslmode=prefer",
    "ssl=false",
    "ssl=0",
    "ssl=no",
    "sslcert=disable"
  ]) {
    const cfg = validateStagingDatabaseConfig({
      STAGING_PG_ADAPTER: "true",
      STAGING_DATABASE_URL: `postgresql://user:pass@${remoteAllowedHost}:5432/${DESIGNATED_ISOLATED_DB_NAME}?${insecureQuery}`,
      STAGING_ALLOWED_DB_HOST: remoteAllowedHost
    });
    assert.equal(cfg.valid, false, `Insecure parameter "${insecureQuery}" must fail closed`);
  }

  // Valid remote staging URL enforces ssl: { rejectUnauthorized: true } and strips sslmode query param
  const validRemoteCfg = validateStagingDatabaseConfig({
    STAGING_PG_ADAPTER: "true",
    STAGING_DATABASE_URL: `postgresql://user:pass@${remoteAllowedHost}:5432/${DESIGNATED_ISOLATED_DB_NAME}?sslmode=require`,
    STAGING_ALLOWED_DB_HOST: remoteAllowedHost
  });
  assert.equal(validRemoteCfg.valid, true);
  assert.equal(validRemoteCfg.isLoopback, false);
  assert.deepEqual(validRemoteCfg.ssl, { rejectUnauthorized: true });
  assert.ok(
    !validRemoteCfg.connectionString?.includes("sslmode="),
    "Sanitized connectionString must strip sslmode so pg-connection-string cannot override rejectUnauthorized: true"
  );
  recordPass("P0-3: Insecure SSL modes fail closed; non-loopback connections enforce ssl: { rejectUnauthorized: true }");

  // ---------------------------------------------------------------------------
  // SECTION 2: P1-4 — Hardened JWT Claim Validation
  // ---------------------------------------------------------------------------
  console.log("\n--- Section 2: P1-4 Hardened HMAC-SHA256 JWT Claim Validation ---");
  process.env.STAGING_AUTH_HMAC_SECRET = STAGING_TEST_SECRET;

  const validToken = signStagingJwt(STUDENT_A, { expiresInSeconds: 3600 });
  const verifiedValid = verifyStagingJwt(validToken);
  assert.equal(verifiedValid.valid, true);
  assert.equal(verifiedValid.user?.id, STUDENT_A.id);
  assert.equal(verifiedValid.user?.email, STUDENT_A.email);
  assert.equal(verifiedValid.claims?.iss, STAGING_JWT_ISSUER);
  assert.equal(verifiedValid.claims?.aud, STAGING_JWT_AUDIENCE);
  assert.equal(verifiedValid.claims?.role, "authenticated");
  recordPass("P1-4: Valid HMAC-SHA256 JWT includes iss='digitalmuid-staging-v43', aud='authenticated', role='authenticated', and canonical UUID sub");

  // Expired JWT
  const expiredToken = signStagingJwt(STUDENT_A, { expiresInSeconds: -10 });
  assert.equal(verifyStagingJwt(expiredToken).valid, false);

  // Tampered payload
  const parts = validToken.split(".");
  const forgedPayload = Buffer.from(
    JSON.stringify({
      iss: STAGING_JWT_ISSUER,
      sub: STUDENT_B.id,
      aud: STAGING_JWT_AUDIENCE,
      email: STUDENT_B.email,
      role: "authenticated",
      exp: Math.floor(Date.now() / 1000) + 3600
    })
  ).toString("base64url");
  assert.equal(verifyStagingJwt(`${parts[0]}.${forgedPayload}.${parts[2]}`).valid, false);

  // Wrong signing secret
  const wrongSecretToken = signStagingJwt(STUDENT_A, { expiresInSeconds: 3600 }, {
    STAGING_AUTH_HMAC_SECRET: "wrong_secret_key_that_is_at_least_32_bytes_long_999999"
  });
  assert.equal(verifyStagingJwt(wrongSecretToken).valid, false);

  // Invalid `sub` (non-UUID)
  const badSubJwt = mintCustomJwt({
    iss: STAGING_JWT_ISSUER,
    sub: "not-a-valid-uuid-string",
    aud: STAGING_JWT_AUDIENCE,
    role: "authenticated",
    email: STUDENT_A.email,
    exp: Math.floor(Date.now() / 1000) + 3600
  });
  const badSubRes = verifyStagingJwt(badSubJwt);
  assert.equal(badSubRes.valid, false);
  assert.match(badSubRes.error || "", /sub/i);

  // Invalid `role` (`service_role`, `admin`, `anon`)
  for (const badRole of ["service_role", "admin", "anon", ""]) {
    const jwt = mintCustomJwt({
      iss: STAGING_JWT_ISSUER,
      sub: STUDENT_A.id,
      aud: STAGING_JWT_AUDIENCE,
      role: badRole,
      email: STUDENT_A.email,
      exp: Math.floor(Date.now() / 1000) + 3600
    });
    const res = verifyStagingJwt(jwt);
    assert.equal(res.valid, false);
    assert.match(res.error || "", /role/i);
  }

  // Invalid `aud`
  for (const badAud of ["anon", "service_role", "public", ""]) {
    const jwt = mintCustomJwt({
      iss: STAGING_JWT_ISSUER,
      sub: STUDENT_A.id,
      aud: badAud,
      role: "authenticated",
      email: STUDENT_A.email,
      exp: Math.floor(Date.now() / 1000) + 3600
    });
    const res = verifyStagingJwt(jwt);
    assert.equal(res.valid, false);
    assert.match(res.error || "", /aud/i);
  }

  // Invalid `iss`
  for (const badIss of ["supabase", "https://digitalmuid.in", "wrong-issuer", ""]) {
    const jwt = mintCustomJwt({
      iss: badIss,
      sub: STUDENT_A.id,
      aud: STAGING_JWT_AUDIENCE,
      role: "authenticated",
      email: STUDENT_A.email,
      exp: Math.floor(Date.now() / 1000) + 3600
    });
    const res = verifyStagingJwt(jwt);
    assert.equal(res.valid, false);
    assert.match(res.error || "", /iss/i);
  }
  recordPass("P1-4: JWTs with invalid sub, role, aud, iss, signature, or expiration all fail closed");

  // ---------------------------------------------------------------------------
  // SECTION 3: P1-1, P1-2 & Query Builder Features against PostgreSQL 17
  // ---------------------------------------------------------------------------
  console.log("\n--- Section 3: P1-1 Table Allowlist, P1-2 JSONB/ARRAY Serialization & Query Builder ---");
  process.env.STAGING_PG_ADAPTER = "true";
  process.env.STAGING_DATABASE_URL =
    process.env.POSTGRES_URL || `postgresql://postgres@127.0.0.1:5432/${DESIGNATED_ISOLATED_DB_NAME}`;
  process.env.DIGITALMUID_TEST_DATABASE_APPROVED = "true";
  process.env.DIGITALMUID_TEST_DATABASE_NAME = DESIGNATED_ISOLATED_DB_NAME;

  const pool = getSharedStagingPool();
  assert.ok(pool, "Shared staging pool must initialize");
  const serviceAdapter: any = createPgSupabaseAdapter(pool, { roleMode: "service_role" });

  // 3A. Verify stabilized 34-table public schema, 27-table allowlist, and 7 restricted tables
  const pgTablesRes = await pool.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);
  const allPublicTables = pgTablesRes.rows.map((r: any) => r.table_name);
  assert.equal(allPublicTables.length, 34, "Isolated PostgreSQL 17 must have 34 migrated public tables (33 migrations)");
  assert.equal(ALLOWED_PUBLIC_TABLES.size, 27, "ALLOWED_PUBLIC_TABLES must contain exact 27 caller-accessible tables");

  for (const tbl of ALLOWED_PUBLIC_TABLES) {
    assert.ok(allPublicTables.includes(tbl), `Allowed table "${tbl}" must exist in PostgreSQL 17 public schema`);
  }
  const EXPECTED_RESTRICTED_TABLES = [
    "_migrations_ledger",
    "consultation_order_drafts",
    "consultation_reservations",
    "credit_note_series",
    "email_dispatch_logs",
    "email_logs",
    "invoice_series"
  ];
  const excludedTables = allPublicTables.filter((t: string) => !ALLOWED_PUBLIC_TABLES.has(t)).sort();
  assert.deepEqual(
    excludedTables,
    EXPECTED_RESTRICTED_TABLES,
    "Exact 7 internal/service-role-only tables must be excluded from ALLOWED_PUBLIC_TABLES"
  );
  assert.ok(ALLOWED_PUBLIC_TABLES.has("availability_rules"));
  assert.ok(ALLOWED_PUBLIC_TABLES.has("site_settings"));
  assert.ok(ALLOWED_PUBLIC_TABLES.has("course_lesson_media"));
  assert.ok(ALLOWED_PUBLIC_TABLES.has("email_automations"));
  assert.ok(ALLOWED_PUBLIC_TABLES.has("bump_offers"));
  for (const restrictedTbl of EXPECTED_RESTRICTED_TABLES) {
    assert.ok(!ALLOWED_PUBLIC_TABLES.has(restrictedTbl), `Restricted table "${restrictedTbl}" must NOT be in ALLOWED_PUBLIC_TABLES`);
  }
  assert.ok(!ALLOWED_PUBLIC_TABLES.has("lesson_media_assets"));
  assert.ok(!ALLOWED_PUBLIC_TABLES.has("crm_automations"));
  assert.ok(!ALLOWED_PUBLIC_TABLES.has("newsletter_subscribers"));

  // Confirm service_role adapter maintains isolated server-side access to restricted operational tables
  for (const serviceOnlyTbl of ["consultation_order_drafts", "consultation_reservations", "email_logs"]) {
    const svcRes = await serviceAdapter.from(serviceOnlyTbl).select("*").limit(1);
    assert.equal(svcRes.error, null, `service_role must retain isolated access to ${serviceOnlyTbl}: ${JSON.stringify(svcRes.error)}`);
  }
  recordPass(
    "P1-1: ALLOWED_PUBLIC_TABLES contains exact 27 caller tables (incl. availability_rules & site_settings), excludes all 7 restricted tables + nonexistent tables, and preserves service_role isolation"
  );

  // 3B. P1-2: Real PostgreSQL 17 write/read verification for JSONB vs ARRAY columns
  // across `courses`, `consultation_products`, and `frameworks`
  const jsonbTestCourseId = "77200000-0000-4000-8000-000000000001";
  const jsonbTestConsultId = "77200000-0000-4000-8000-000000000002";
  const jsonbTestFrameworkId = "77200000-0000-4000-8000-000000000003";
  const sampleArticleUuid = "77200000-0000-4000-8000-000000000099";

  try {
    // (1) courses: `curriculum` (JSONB array of objects) + `highlights` (text[]) + `tags` (text[]) + `related_articles` (uuid[])
    const curriculumArray = [
      {
        moduleId: "mod-1",
        title: "Foundation of Meta Ads",
        lessons: [
          { id: "les-1", title: "Pixel & CAPI Setup", duration: "18:00" },
          { id: "les-2", title: "Campaign Budget Optimization", duration: "24:00" }
        ]
      }
    ];
    const courseInsertRes = await serviceAdapter
      .from("courses")
      .upsert(
        {
          id: jsonbTestCourseId,
          slug: "p1-2-jsonb-array-course-test",
          title: "P1-2 JSONB & Array Verification Course",
          short_outcome: "Verify JSONB vs text[]/uuid[]",
          description: "Testing unstringified JS array on JSONB curriculum",
          level: "Advanced",
          delivery_mode: "Self-Paced",
          duration: "4 Hours",
          price: 1499,
          currency: "INR",
          instructor: "Digital Muid",
          status: "draft",
          curriculum: curriculumArray, // Raw JS Array targeting JSONB column!
          highlights: ["CAPI Setup", "ROAS Scaling"], // Raw JS Array targeting text[] column!
          tags: ["Meta Ads", "Performance Marketing"], // Raw JS Array targeting text[] column!
          related_articles: [sampleArticleUuid] // Raw JS Array targeting uuid[] column!
        },
        { onConflict: "id" }
      )
      .select("*")
      .single();

    assert.equal(courseInsertRes.error, null, `Course JSONB insert failed: ${JSON.stringify(courseInsertRes.error)}`);
    assert.deepEqual(courseInsertRes.data.curriculum, curriculumArray);
    assert.deepEqual(courseInsertRes.data.highlights, ["CAPI Setup", "ROAS Scaling"]);
    assert.deepEqual(courseInsertRes.data.tags, ["Meta Ads", "Performance Marketing"]);
    assert.deepEqual(courseInsertRes.data.related_articles, [sampleArticleUuid]);

    // Update courses.curriculum with an updated JS array
    const updatedCurriculum = [
      ...curriculumArray,
      { moduleId: "mod-2", title: "Creative Testing Systems", lessons: [] }
    ];
    const courseUpdateRes = await serviceAdapter
      .from("courses")
      .update({ curriculum: updatedCurriculum, tags: ["Meta Ads", "Creative Strategy"] })
      .eq("id", jsonbTestCourseId)
      .select("curriculum, tags")
      .single();
    assert.equal(courseUpdateRes.error, null, `Course JSONB update failed: ${JSON.stringify(courseUpdateRes.error)}`);
    assert.deepEqual(courseUpdateRes.data.curriculum, updatedCurriculum);
    assert.deepEqual(courseUpdateRes.data.tags, ["Meta Ads", "Creative Strategy"]);

    // (2) consultation_products: `features` (JSONB array)
    const featuresArray = [
      "1-on-1 Live Video Consultation (30 Mins)",
      "Full Ad Account Diagnostic Audit",
      "90-Day Actionable Scaling Roadmap"
    ];
    const consultUpsertRes = await serviceAdapter
      .from("consultation_products")
      .upsert(
        {
          id: jsonbTestConsultId,
          name: "P1-2 JSONB Consultation Product",
          duration_minutes: 30,
          base_price: 999,
          gst_rate: 0.18,
          currency: "INR",
          active: true,
          description: "Testing JS array on JSONB features column",
          features: featuresArray // Raw JS Array targeting JSONB column!
        },
        { onConflict: "id" }
      )
      .select("*")
      .single();
    assert.equal(
      consultUpsertRes.error,
      null,
      `Consultation JSONB upsert failed: ${JSON.stringify(consultUpsertRes.error)}`
    );
    assert.deepEqual(consultUpsertRes.data.features, featuresArray);

    const updatedFeatures = [...featuresArray, "Recording & Follow-up Summary Included"];
    const consultUpdateRes = await serviceAdapter
      .from("consultation_products")
      .update({ features: updatedFeatures })
      .eq("id", jsonbTestConsultId)
      .select("features")
      .single();
    assert.equal(consultUpdateRes.error, null);
    assert.deepEqual(consultUpdateRes.data.features, updatedFeatures);

    // (3) frameworks: `framework_content` (JSONB storing stages & visual_metadata) + `tags` (text[]) + `related_articles` (uuid[])
    const frameworkStagesPayload = [
      {
        step: 1,
        number: "01",
        title: "Signal Architecture",
        shortDescription: "Establish first-party conversion tracking",
        content: "Configure server-side events with deduplication.",
        keyActions: ["Deploy CAPI", "Verify Event Match Quality >= 8.5"],
        outcome: "Clean attribution signal",
        visual_metadata: { diagramType: "stack", colorAccent: "#2457D6", icon: "activity" }
      },
      {
        step: 2,
        number: "02",
        title: "Creative Velocity Loop",
        shortDescription: "High-cadence structured creative testing",
        content: "Isolate hook, hold, and CTA variables weekly.",
        keyActions: ["Launch 3:2:2 sandbox", "Graduate winners to scaling campaign"],
        outcome: "Predictable CPA reduction",
        visual_metadata: { diagramType: "loop", colorAccent: "#FF6B00", icon: "zap" }
      }
    ];

    const fwInsertRes = await serviceAdapter
      .from("frameworks")
      .upsert(
        {
          id: jsonbTestFrameworkId,
          title: "P1-2 Growth Architecture Framework",
          slug: "p1-2-growth-architecture-framework",
          subtitle: "End-to-end JSONB stages and visual metadata verification",
          description: "Verifies JSONB array/object vs UUID[] and TEXT[] columns on public.frameworks",
          category: "Digital Growth",
          author: "Digital Muid",
          problem_statement: "Unstructured ad spend",
          solution_statement: "Systematic signal + creative testing",
          framework_content: frameworkStagesPayload, // Raw JS Array of stage objects with visual_metadata targeting JSONB!
          related_articles: [sampleArticleUuid], // Raw JS Array targeting UUID[]!
          tags: ["Growth Systems", "Meta CAPI"], // Raw JS Array targeting TEXT[]!
          status: "published"
        },
        { onConflict: "id" }
      )
      .select("*")
      .single();

    assert.equal(fwInsertRes.error, null, `Framework JSONB insert failed: ${JSON.stringify(fwInsertRes.error)}`);
    assert.deepEqual(fwInsertRes.data.framework_content, frameworkStagesPayload);
    assert.deepEqual(fwInsertRes.data.related_articles, [sampleArticleUuid]);
    assert.deepEqual(fwInsertRes.data.tags, ["Growth Systems", "Meta CAPI"]);

    // Also update frameworks.framework_content with a structured { stages, visual_metadata } object & updated stage array
    const updatedFrameworkVisualAndStages = [
      ...frameworkStagesPayload,
      {
        step: 3,
        number: "03",
        title: "Profitability Guardrails",
        shortDescription: "Automated kill/scale rules",
        content: "Enforce contribution margin floors.",
        keyActions: ["Set automated rules"],
        outcome: "Protected net margin",
        visual_metadata: { diagramType: "funnel", colorAccent: "#10B981", layout: "grid" }
      }
    ];
    const fwUpdateRes = await serviceAdapter
      .from("frameworks")
      .update({
        framework_content: updatedFrameworkVisualAndStages,
        tags: ["Growth Systems", "Meta CAPI", "Unit Economics"]
      })
      .eq("id", jsonbTestFrameworkId)
      .select("framework_content, tags")
      .single();
    assert.equal(fwUpdateRes.error, null, `Framework JSONB update failed: ${JSON.stringify(fwUpdateRes.error)}`);
    assert.deepEqual(fwUpdateRes.data.framework_content, updatedFrameworkVisualAndStages);
    assert.deepEqual(fwUpdateRes.data.tags, ["Growth Systems", "Meta CAPI", "Unit Economics"]);

    // Also verify serializeParamForColumn explicitly handles `frameworks.stages` and `frameworks.visual_metadata`
    assert.equal(
      serializeParamForColumn("frameworks", "stages", frameworkStagesPayload),
      JSON.stringify(frameworkStagesPayload)
    );
    assert.equal(
      serializeParamForColumn("frameworks", "visual_metadata", { diagramType: "stack", theme: "blueprint" }),
      JSON.stringify({ diagramType: "stack", theme: "blueprint" })
    );
    assert.deepEqual(serializeParamForColumn("frameworks", "tags", ["TagA", "TagB"]), ["TagA", "TagB"]);
    recordPass(
      "P1-2: Real PostgreSQL 17 writes & reads verified for JSONB (courses.curriculum, consultation_products.features, frameworks.framework_content/stages/visual_metadata) and native ARRAY (text[], uuid[]) columns"
    );
  } finally {
    await serviceAdapter.from("courses").delete().eq("id", jsonbTestCourseId);
    await serviceAdapter.from("consultation_products").delete().eq("id", jsonbTestConsultId);
    await serviceAdapter.from("frameworks").delete().eq("id", jsonbTestFrameworkId);
  }

  // 3C. auth.admin.getUserById, chained .order(), parameterized .or(), and exact count/head
  const adminUserLookup = await serviceAdapter.auth.admin.getUserById(STUDENT_A.id);
  assert.equal(adminUserLookup.error, null);
  assert.equal(adminUserLookup.data?.user?.id, STUDENT_A.id);
  assert.equal(adminUserLookup.data?.user?.email, STUDENT_A.email);
  recordPass("auth.admin.getUserById resolves user record and metadata from auth.users");

  const testCouponId = "99000000-0000-4000-8000-000000000001";
  const testRedemption1 = "99000000-0000-4000-8000-000000000011";
  const testRedemption2 = "99000000-0000-4000-8000-000000000012";
  const testBooking1 = "bkg_optc_test_01";
  const testBooking2 = "bkg_optc_test_02";

  try {
    await serviceAdapter.from("coupons").upsert(
      {
        id: testCouponId,
        code: "OPTC50",
        discount_type: "percentage",
        discount_value: 50,
        status: "active"
      },
      { onConflict: "id" }
    );

    await serviceAdapter.from("coupon_redemptions").upsert(
      [
        {
          id: testRedemption1,
          coupon_id: testCouponId,
          user_id: STUDENT_A.id,
          order_id: "order_optc_red_1",
          discount_amount: 100
        },
        {
          id: testRedemption2,
          coupon_id: testCouponId,
          user_id: STUDENT_A.id,
          order_id: "order_optc_red_2",
          discount_amount: 100
        }
      ],
      { onConflict: "id" }
    );

    const countHeadRes = await serviceAdapter
      .from("coupon_redemptions")
      .select("id", { count: "exact", head: true })
      .eq("coupon_id", testCouponId)
      .eq("user_id", STUDENT_A.id);

    assert.equal(countHeadRes.error, null);
    assert.equal(countHeadRes.data, null);
    assert.equal(countHeadRes.count, 2);
    recordPass(".select('id', { count: 'exact', head: true }) returns exact count and null head data");

    await serviceAdapter.from("bookings").upsert(
      [
        {
          id: testBooking1,
          booking_code: "DM-OPTC-01",
          customer_name: "Aarav Sharma",
          customer_email: "student1.synthetic@example.test",
          customer_phone: "+919876543210",
          booking_date: "2027-04-15",
          booking_time: "10:00",
          slot_start: "2027-04-15T04:30:00Z",
          slot_end: "2027-04-15T05:30:00Z",
          user_id: STUDENT_A.id,
          status: "confirmed"
        },
        {
          id: testBooking2,
          booking_code: "DM-OPTC-02",
          customer_name: "Aarav Guest Match",
          customer_email: "STUDENT1.SYNTHETIC@EXAMPLE.TEST",
          customer_phone: "+919876543210",
          booking_date: "2027-04-15",
          booking_time: "14:00",
          slot_start: "2027-04-15T08:30:00Z",
          slot_end: "2027-04-15T09:30:00Z",
          user_id: null,
          status: "confirmed"
        }
      ],
      { onConflict: "id" }
    );

    const orAndMultiOrderRes = await serviceAdapter
      .from("bookings")
      .select("id, booking_date, booking_time")
      .or(`user_id.eq.${STUDENT_A.id},customer_email.ilike.${STUDENT_A.email}`)
      .order("booking_date", { ascending: false })
      .order("booking_time", { ascending: false });

    assert.equal(orAndMultiOrderRes.error, null);
    const matchingIds = (orAndMultiOrderRes.data || []).map((r: any) => r.id);
    const idx1 = matchingIds.indexOf(testBooking2);
    const idx2 = matchingIds.indexOf(testBooking1);
    assert.ok(idx1 !== -1 && idx2 !== -1 && idx1 < idx2);
    recordPass("Parameterized .or() filter and multiple chained .order() clauses execute accurately");

    const sqliOrRes = await serviceAdapter
      .from("bookings")
      .select("id")
      .or("id;DROP TABLE bookings--.eq.123");
    assert.ok(sqliOrRes.error);
    recordPass("SQL injection attempt inside .or() column identifier is rejected fail-closed");

    // ---------------------------------------------------------------------------
    // SECTION 4: Live Express Staging Router, P0-1 Auth, P1-1 Allowlist, P1-3 RLS & E2E Workflows
    // ---------------------------------------------------------------------------
    console.log("\n--- Section 4: Live Express Server, P0-1 Login Hardening, P1-3 RLS & E2E Workflows ---");

    process.env.SKIP_SERVER_AUTOSTART = "1";
    process.env.NODE_ENV = "test";
    process.env.APP_ENV = "staging";
    process.env.ALLOW_STAGING_TEST_WRITES = "true";
    process.env.VITE_RAZORPAY_KEY_ID = "rzp_test_optionc_isolated";
    process.env.RAZORPAY_KEY_ID = "rzp_test_optionc_isolated";
    process.env.RAZORPAY_KEY_SECRET = RAZORPAY_KEY_SECRET;
    process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.ASSET_TOKEN_HMAC_SECRET = "optionc_asset_token_hmac_secret_32_bytes_min";
    process.env.RESOURCE_TOKEN_HMAC_SECRET = "optionc_resource_token_hmac_secret_32_bytes";
    process.env.INVOICE_TOKEN_HMAC_SECRET = "optionc_invoice_token_hmac_secret_32_bytes";
    process.env.SUPPLIER_GSTIN = "09TESTB0000B1Z5";
    process.env.STAGING_ACCESS_TOKEN = STAGING_GATE_TOKEN;
    delete process.env.STAGING_ACCESS_USER;
    delete process.env.STAGING_ACCESS_PASSWORD;
    delete process.env.RESEND_API_KEY;

    let orderCounter = 0;
    const rzpOrders: Record<string, any> = {};
    const rzpPayments: Record<string, any> = {};
    const rzpRefundsByPayment: Record<string, any[]> = {};

    setMockRazorpayClient({
      orders: {
        async create(opts: any) {
          orderCounter += 1;
          const ord = {
            id: `order_optc_${orderCounter}_${Date.now()}`,
            amount: opts.amount,
            currency: opts.currency || "INR",
            receipt: opts.receipt,
            notes: opts.notes || {},
            status: "created"
          };
          rzpOrders[ord.id] = ord;
          return ord;
        },
        async fetch(orderId: string) {
          return rzpOrders[orderId] || null;
        }
      },
      payments: {
        async fetch(paymentId: string) {
          return rzpPayments[paymentId] || null;
        },
        async fetchMultipleRefund(paymentId: string) {
          return { items: rzpRefundsByPayment[paymentId] || [] };
        }
      }
    });

    const { createApp } = await import("../server.ts");
    const app = await createApp({ isProduction: true });
    const server = await new Promise<any>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    process.env.APP_URL = baseUrl;

    try {
      // 4.1 Production mode with STAGING_PG_ADAPTER disabled returns 404 on /api/staging/*
      process.env.STAGING_PG_ADAPTER = "false";
      process.env.APP_ENV = "production";
      const disabledProbe = await httpReq(baseUrl, "POST", "/api/staging/query", {
        skipStagingGate: true,
        body: { table: "courses", action: "select" }
      });
      assert.equal(disabledProbe.status, 404);
      const disabledHtml = await httpReq(baseUrl, "GET", "/", { skipStagingGate: true });
      assert.equal(disabledHtml.status, 200);
      assert.ok(
        !disabledHtml.text.includes('"STAGING_PG_ADAPTER"'),
        "Production window.__ENV__ must not inject STAGING_PG_ADAPTER"
      );
      assert.ok(disabledHtml.text.includes('"APP_ENV":"production"'));
      assert.ok(disabledHtml.text.includes('"DISABLE_ANALYTICS":false'));
      recordPass("Production mode (STAGING_PG_ADAPTER=false) blocks /api/staging/* with 404 and leaves window.__ENV__ in production mode");

      process.env.APP_ENV = "staging";
      process.env.STAGING_PG_ADAPTER = "true";

      // 4.2 HTML env injection never leaks STAGING_DATABASE_URL or STAGING_AUTH_HMAC_SECRET
      const stagingHtml = await httpReq(baseUrl, "GET", "/");
      assert.equal(stagingHtml.status, 200);
      assert.ok(stagingHtml.text.includes('"STAGING_PG_ADAPTER":true'));
      assert.ok(!stagingHtml.text.includes(STAGING_TEST_SECRET));
      assert.ok(!stagingHtml.text.includes(DESIGNATED_ISOLATED_DB_NAME));
      recordPass("Staging HTML injection sets STAGING_PG_ADAPTER:true and leaks zero database URLs or HMAC secrets");

      // 4.3 Verification Item 1 (P0-1): Admin login with StagingPass123! fails (401); NULL/empty password fails (401)
      const adminFallbackAttempt = await httpReq(baseUrl, "POST", "/api/staging/auth/login", {
        body: { email: ADMIN_USER.email, password: "StagingPass123!" }
      });
      assert.equal(
        adminFallbackAttempt.status,
        401,
        "Admin account with NULL encrypted_password MUST fail login with StagingPass123! (401)"
      );

      // Student A login with old fallback StagingPass123! must also fail (401)
      const studentOldFallbackAttempt = await httpReq(baseUrl, "POST", "/api/staging/auth/login", {
        body: { email: STUDENT_A.email, password: "StagingPass123!" }
      });
      assert.equal(
        studentOldFallbackAttempt.status,
        401,
        "Student account must reject StagingPass123! fallback password (401)"
      );

      // Student A & Student B login with their explicit cost-10 bcrypt passwords succeed (200)
      const goodLoginA = await httpReq(baseUrl, "POST", "/api/staging/auth/login", {
        body: { email: STUDENT_A.email, password: STUDENT_A_PASSWORD }
      });
      assert.equal(goodLoginA.status, 200);
      const tokenA = goodLoginA.body?.data?.session?.access_token;
      assert.ok(tokenA);

      const goodLoginB = await httpReq(baseUrl, "POST", "/api/staging/auth/login", {
        body: { email: STUDENT_B.email, password: STUDENT_B_PASSWORD }
      });
      assert.equal(goodLoginB.status, 200);
      const tokenB = goodLoginB.body?.data?.session?.access_token;
      assert.ok(tokenB);

      const tokenAdmin = signStagingJwt(ADMIN_USER, { expiresInSeconds: 3600 });

      const userVerifyRes = await httpReq(baseUrl, "GET", "/api/staging/auth/user", {
        headers: { Authorization: `Bearer ${tokenA}` }
      });
      assert.equal(userVerifyRes.status, 200);
      assert.equal(userVerifyRes.body?.data?.user?.id, STUDENT_A.id);
      recordPass(
        "Verification Item 1 (P0-1): Admin login with StagingPass123! fails (401); student fallback fails (401); explicit bcrypt login succeeds (200)"
      );

      // 4.4 Verification Item 6 (P1-1): HTTP endpoint table allowlist checks
      for (const allowedTbl of [
        "availability_rules",
        "site_settings",
        "course_lesson_media",
        "email_automations",
        "bump_offers"
      ]) {
        const res = await httpReq(baseUrl, "POST", "/api/staging/query", {
          headers: { Authorization: `Bearer ${tokenAdmin}` },
          body: { table: allowedTbl, action: "select", limitVal: 1 }
        });
        assert.equal(res.status, 200, `Table "${allowedTbl}" must be allowed by /api/staging/query`);
        assert.equal(res.body?.error, null, `Table "${allowedTbl}" query failed: ${JSON.stringify(res.body?.error)}`);
      }

      for (const disallowedTbl of [
        "_migrations_ledger",
        "invoice_series",
        "credit_note_series",
        "email_dispatch_logs",
        "consultation_order_drafts",
        "consultation_reservations",
        "email_logs",
        "lesson_media_assets",
        "crm_automations",
        "newsletter_subscribers"
      ]) {
        const res = await httpReq(baseUrl, "POST", "/api/staging/query", {
          headers: { Authorization: `Bearer ${tokenAdmin}` },
          body: { table: disallowedTbl, action: "select" }
        });
        assert.equal(res.status, 400, `Table "${disallowedTbl}" must be rejected with HTTP 400`);
        assert.equal(res.body?.error?.code, "42P01");
      }
      recordPass(
        "Verification Item 6 (P1-1): /api/staging/query allows availability_rules, site_settings, course_lesson_media, email_automations, bump_offers and rejects all 7 restricted + nonexistent tables"
      );

      // 4.4b Explicit HTTP RLS & least-privilege verification for availability_rules and site_settings
      const anonAvailRead = await httpReq(baseUrl, "POST", "/api/staging/query", {
        body: { table: "availability_rules", action: "select", limitVal: 1, expectMode: "maybeSingle" }
      });
      assert.equal(anonAvailRead.status, 200);
      assert.equal(anonAvailRead.body?.error, null);
      assert.ok(anonAvailRead.body?.data?.id, "anon must be able to SELECT seeded availability_rules");
      const origAvail = anonAvailRead.body.data;

      const anonAvailUpdate = await httpReq(baseUrl, "POST", "/api/staging/query", {
        body: {
          table: "availability_rules",
          action: "update",
          payload: { min_notice_hours: 1 },
          filters: [{ op: "eq", col: "id", val: origAvail.id }]
        }
      });
      assert.ok(anonAvailUpdate.body?.error, "anon UPDATE on availability_rules must be rejected");

      const anonSettingsRead = await httpReq(baseUrl, "POST", "/api/staging/query", {
        body: { table: "site_settings", action: "select", limitVal: 1, expectMode: "maybeSingle" }
      });
      assert.equal(anonSettingsRead.status, 200);
      assert.equal(anonSettingsRead.body?.error, null);
      assert.ok(anonSettingsRead.body?.data?.id, "anon must be able to SELECT seeded site_settings");
      const origSettings = anonSettingsRead.body.data;

      const anonSettingsUpdate = await httpReq(baseUrl, "POST", "/api/staging/query", {
        body: {
          table: "site_settings",
          action: "update",
          payload: { location_city: "Unauthorized Anon City" },
          filters: [{ op: "eq", col: "id", val: origSettings.id }]
        }
      });
      assert.ok(anonSettingsUpdate.body?.error, "anon UPDATE on site_settings must be rejected");

      const studentAvailUpdate = await httpReq(baseUrl, "POST", "/api/staging/query", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: {
          table: "availability_rules",
          action: "update",
          returning: true,
          payload: { min_notice_hours: 1 },
          filters: [{ op: "eq", col: "id", val: origAvail.id }]
        }
      });
      assert.equal((studentAvailUpdate.body?.data || []).length, 0, "Non-admin student UPDATE on availability_rules must affect 0 rows under RLS");

      const studentSettingsUpdate = await httpReq(baseUrl, "POST", "/api/staging/query", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: {
          table: "site_settings",
          action: "update",
          returning: true,
          payload: { location_city: "Unauthorized Student City" },
          filters: [{ op: "eq", col: "id", val: origSettings.id }]
        }
      });
      assert.equal((studentSettingsUpdate.body?.data || []).length, 0, "Non-admin student UPDATE on site_settings must affect 0 rows under RLS");

      try {
        const adminAvailUpdate = await httpReq(baseUrl, "POST", "/api/staging/query", {
          headers: { Authorization: `Bearer ${tokenAdmin}` },
          body: {
            table: "availability_rules",
            action: "update",
            returning: true,
            payload: { min_notice_hours: 6 },
            filters: [{ op: "eq", col: "id", val: origAvail.id }],
            expectMode: "single"
          }
        });
        assert.equal(adminAvailUpdate.status, 200);
        assert.equal(adminAvailUpdate.body?.error, null);
        assert.equal(adminAvailUpdate.body?.data?.min_notice_hours, 6);

        const adminSettingsUpdate = await httpReq(baseUrl, "POST", "/api/staging/query", {
          headers: { Authorization: `Bearer ${tokenAdmin}` },
          body: {
            table: "site_settings",
            action: "update",
            returning: true,
            payload: { location_city: "Lucknow, UP (Admin Verified)" },
            filters: [{ op: "eq", col: "id", val: origSettings.id }],
            expectMode: "single"
          }
        });
        assert.equal(adminSettingsUpdate.status, 200);
        assert.equal(adminSettingsUpdate.body?.error, null);
        assert.equal(adminSettingsUpdate.body?.data?.location_city, "Lucknow, UP (Admin Verified)");
      } finally {
        await serviceAdapter
          .from("availability_rules")
          .update({ min_notice_hours: origAvail.min_notice_hours })
          .eq("id", origAvail.id);
        await serviceAdapter
          .from("site_settings")
          .update({ location_city: origSettings.location_city })
          .eq("id", origSettings.id);
      }
      recordPass(
        "Verification Item 6b: availability_rules & site_settings enforce anon SELECT-only, block non-admin authenticated writes via RLS, and permit admin updates"
      );

      // 4.5 Verification Item 8 (P1-3): `crm_leads` RLS policies (public insert allowed; unauthorized read/update/delete blocked)
      const anonLeadId = `lead_optc_anon_${Date.now()}`;
      const authLeadId = `lead_optc_auth_${Date.now()}`;
      try {
        // (a) `anon` inserts a lead into `crm_leads` (without .select() / returning: false, matching leadService.createLead)
        const anonLeadInsert = await httpReq(baseUrl, "POST", "/api/staging/query", {
          body: {
            table: "crm_leads",
            action: "insert",
            returning: false,
            payload: {
              id: anonLeadId,
              name: "Anon Website Visitor",
              email: "anon.visitor@example.test",
              phone: "+919800000001",
              source: "Website",
              interest: "Growth Audit",
              status: "New"
            }
          }
        });
        assert.equal(anonLeadInsert.status, 200);
        assert.equal(anonLeadInsert.body?.error, null, `Anon lead insert failed: ${JSON.stringify(anonLeadInsert.body?.error)}`);

        // (b) Non-admin authenticated Student A inserts a lead into `crm_leads`
        const authLeadInsert = await httpReq(baseUrl, "POST", "/api/staging/query", {
          headers: { Authorization: `Bearer ${tokenA}` },
          body: {
            table: "crm_leads",
            action: "insert",
            returning: false,
            payload: {
              id: authLeadId,
              name: "Aarav Sharma Lead",
              email: STUDENT_A.email,
              phone: "+919800000002",
              source: "Contact Form",
              interest: "Consultation",
              status: "New"
            }
          }
        });
        assert.equal(authLeadInsert.status, 200);
        assert.equal(authLeadInsert.body?.error, null, `Authenticated lead insert failed: ${JSON.stringify(authLeadInsert.body?.error)}`);

        // (c) `anon` cannot SELECT, UPDATE, or DELETE from `crm_leads`
        const anonLeadSelect = await httpReq(baseUrl, "POST", "/api/staging/query", {
          body: { table: "crm_leads", action: "select" }
        });
        assert.ok(anonLeadSelect.body?.error, "Anon must be blocked from reading crm_leads");

        const anonLeadUpdate = await httpReq(baseUrl, "POST", "/api/staging/query", {
          body: {
            table: "crm_leads",
            action: "update",
            payload: { status: "Converted" },
            filters: [{ op: "eq", col: "id", val: anonLeadId }]
          }
        });
        assert.ok(anonLeadUpdate.body?.error, "Anon must be blocked from updating crm_leads");

        const anonLeadDelete = await httpReq(baseUrl, "POST", "/api/staging/query", {
          body: {
            table: "crm_leads",
            action: "delete",
            filters: [{ op: "eq", col: "id", val: anonLeadId }]
          }
        });
        assert.ok(anonLeadDelete.body?.error, "Anon must be blocked from deleting crm_leads");

        // (d) Non-admin authenticated Student A cannot SELECT, UPDATE, or DELETE from `crm_leads`
        const studentLeadSelect = await httpReq(baseUrl, "POST", "/api/staging/query", {
          headers: { Authorization: `Bearer ${tokenA}` },
          body: { table: "crm_leads", action: "select" }
        });
        assert.equal(studentLeadSelect.status, 200);
        assert.equal(
          (studentLeadSelect.body?.data || []).length,
          0,
          "Non-admin authenticated user must see 0 rows in crm_leads"
        );

        const studentLeadUpdate = await httpReq(baseUrl, "POST", "/api/staging/query", {
          headers: { Authorization: `Bearer ${tokenA}` },
          body: {
            table: "crm_leads",
            action: "update",
            payload: { status: "Hacked" },
            filters: [{ op: "eq", col: "id", val: anonLeadId }]
          }
        });
        assert.equal((studentLeadUpdate.body?.data || []).length, 0, "Non-admin update on crm_leads must affect 0 rows");

        const studentLeadDelete = await httpReq(baseUrl, "POST", "/api/staging/query", {
          headers: { Authorization: `Bearer ${tokenA}` },
          body: {
            table: "crm_leads",
            action: "delete",
            filters: [{ op: "eq", col: "id", val: anonLeadId }]
          }
        });
        assert.equal((studentLeadDelete.body?.data || []).length, 0, "Non-admin delete on crm_leads must affect 0 rows");

        // (e) Admin CAN read, update, and delete from `crm_leads`
        const adminLeadSelect = await httpReq(baseUrl, "POST", "/api/staging/query", {
          headers: { Authorization: `Bearer ${tokenAdmin}` },
          body: {
            table: "crm_leads",
            action: "select",
            filters: [{ op: "in", col: "id", val: [anonLeadId, authLeadId] }]
          }
        });
        assert.equal(adminLeadSelect.status, 200);
        assert.equal((adminLeadSelect.body?.data || []).length, 2, "Admin must be able to read both inserted crm_leads rows");

        const adminLeadUpdate = await httpReq(baseUrl, "POST", "/api/staging/query", {
          headers: { Authorization: `Bearer ${tokenAdmin}` },
          body: {
            table: "crm_leads",
            action: "update",
            returning: true,
            payload: { status: "Contacted" },
            filters: [{ op: "eq", col: "id", val: anonLeadId }]
          }
        });
        assert.equal(adminLeadUpdate.body?.error, null);
        assert.equal(adminLeadUpdate.body?.data?.[0]?.status, "Contacted");
        recordPass(
          "Verification Item 8 (P1-3): crm_leads allows public/authenticated INSERT while blocking non-admin SELECT/UPDATE/DELETE and permitting Admin full CRUD"
        );
      } finally {
        await serviceAdapter.from("crm_leads").delete().in("id", [anonLeadId, authLeadId]);
      }

      // 4.6 Student Bookmarks RLS & Privileged RPC Block
      await serviceAdapter.from("student_bookmarks").delete().eq("user_id", STUDENT_A.id);

      const bmInsertA = await httpReq(baseUrl, "POST", "/api/staging/query", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: {
          table: "student_bookmarks",
          action: "insert",
          payload: {
            user_id: STUDENT_A.id,
            content_type: "resource",
            content_id: "27ef2c04-4d4a-4dbe-a702-d4013b2542b9"
          }
        }
      });
      assert.equal(bmInsertA.status, 200);
      assert.equal(bmInsertA.body?.error, null);

      const bmSpoofInsert = await httpReq(baseUrl, "POST", "/api/staging/query", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: {
          table: "student_bookmarks",
          action: "insert",
          payload: {
            user_id: STUDENT_B.id,
            content_type: "resource",
            content_id: "27ef2c04-4d4a-4dbe-a702-d4013b2542b9"
          }
        }
      });
      assert.ok(bmSpoofInsert.body?.error);
      assert.equal(bmSpoofInsert.body?.error?.code, "42501");

      const bmSelectB = await httpReq(baseUrl, "POST", "/api/staging/query", {
        headers: { Authorization: `Bearer ${tokenB}` },
        body: {
          table: "student_bookmarks",
          action: "select",
          filters: [{ op: "eq", col: "user_id", val: STUDENT_A.id }]
        }
      });
      assert.equal(bmSelectB.status, 200);
      assert.equal((bmSelectB.body?.data || []).length, 0);

      const blockedRpc = await httpReq(baseUrl, "POST", "/api/staging/rpc", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { fnName: "fulfill_course_enrollment", args: {} }
      });
      assert.equal(blockedRpc.status, 403);
      assert.equal(blockedRpc.body?.error?.code, "42501");
      recordPass("Caller-role enforcement on student_bookmarks and privileged RPC block verified");

      // 4.7 React Frontend Transport (src/lib/supabase.ts) End-to-End Verification
      const memStorage = new Map<string, string>();
      (globalThis as any).window = {
        __ENV__: { STAGING_PG_ADAPTER: true },
        localStorage: {
          getItem: (k: string) => memStorage.get(k) ?? null,
          setItem: (k: string, v: string) => memStorage.set(k, v),
          removeItem: (k: string) => memStorage.delete(k)
        }
      };
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: any, init?: any) => {
        const urlStr = typeof input === "string" ? input : input.url;
        const target = urlStr.startsWith("/") ? `${baseUrl}${urlStr}` : urlStr;
        const nextHeaders = new Headers(init?.headers || {});
        if (process.env.STAGING_ACCESS_TOKEN && !nextHeaders.has("X-Staging-Access-Token")) {
          nextHeaders.set("X-Staging-Access-Token", process.env.STAGING_ACCESS_TOKEN);
        }
        return origFetch(target, { ...(init || {}), headers: nextHeaders });
      }) as typeof fetch;

      try {
        const { supabase, isSupabaseConfigured } = await import("../src/lib/supabase.ts");
        assert.equal(isSupabaseConfigured(), true);

        const feLogin = await supabase.auth.signInWithPassword({
          email: STUDENT_A.email,
          password: STUDENT_A_PASSWORD
        });
        assert.equal(feLogin.error, null);
        assert.equal(feLogin.data?.user?.id, STUDENT_A.id);

        const feBookmarks = await supabase
          .from("student_bookmarks")
          .select("id, user_id, content_type")
          .eq("user_id", STUDENT_A.id);
        assert.equal(feBookmarks.error, null);
        assert.equal((feBookmarks.data || []).length, 1);

        await supabase.auth.signOut();
        recordPass("React frontend transport (src/lib/supabase.ts Proxy) authenticates with explicit bcrypt credentials and queries RLS tables");
      } finally {
        globalThis.fetch = origFetch;
        delete (globalThis as any).window;
      }

      // -------------------------------------------------------------------------
      // WORKFLOW 1, 5, 6 & Verification Item 7: Paid Resource Purchase -> RLS on resource_purchases -> Protected PDF -> GST Invoice -> Refund Revocation
      // -------------------------------------------------------------------------
      const resWorkbookId = "27ef2c04-4d4a-4dbe-a702-d4013b2542b9";
      const testCourseId = "77100000-0000-4000-8000-000000000091";
      const studentBResourcePurchaseId = "77300000-0000-4000-8000-000000000088";

      const cleanupWorkflowRows = async () => {
        await serviceAdapter.from("student_bookmarks").delete().eq("user_id", STUDENT_A.id);
        await serviceAdapter.from("bookings").delete().ilike("payment_id", "pay_optc_%");
        await serviceAdapter.from("consultation_reservations").delete().ilike("order_id", "order_optc_%");
        await serviceAdapter.from("consultation_order_drafts").delete().ilike("razorpay_order_id", "order_optc_%");
        await serviceAdapter.from("course_enrollments").delete().eq("course_id", testCourseId);
        await serviceAdapter.from("courses").delete().eq("id", testCourseId);
        await serviceAdapter.from("resource_purchases").delete().in("user_id", [STUDENT_A.id, STUDENT_B.id]);
        await serviceAdapter.from("credit_notes").delete().ilike("payment_id", "pay_optc_%");
        await serviceAdapter.from("email_logs").delete().ilike("payment_id", "pay_optc_%");
        await serviceAdapter.from("payments").delete().ilike("razorpay_payment_id", "pay_optc_%");
      };

      await cleanupWorkflowRows();

      const resSeed = await serviceAdapter.from("resources").upsert(
        {
          id: resWorkbookId,
          title: "The Meta Ads Campaign Planner Workbook",
          slug: "meta-ads-campaign-planner-workbook",
          description: "Workbook",
          resource_type: "workbook",
          category: "Paid Ads",
          author: "Muid",
          file_type: "PDF",
          status: "published",
          access_type: "paid",
          price: 129.0,
          currency: "INR"
        },
        { onConflict: "id" }
      );
      assert.equal(resSeed.error, null);

      const createResOrder = await httpReq(baseUrl, "POST", "/api/payments/create-resource-order", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: {
          resourceId: resWorkbookId,
          customerDetails: {
            name: "Aarav Sharma",
            email: STUDENT_A.email,
            phone: "+919876543210",
            billingState: "Uttar Pradesh (09)"
          }
        }
      });
      assert.equal(createResOrder.status, 200);
      const resOrderId = createResOrder.body.orderId;
      const resPayId = `pay_optc_res_${Date.now()}`;
      rzpPayments[resPayId] = {
        id: resPayId,
        order_id: resOrderId,
        amount: 12900,
        currency: "INR",
        status: "captured",
        notes: { resourceId: resWorkbookId, userId: STUDENT_A.id }
      };

      const verifyResPay = await httpReq(baseUrl, "POST", "/api/payments/verify-resource-payment", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: {
          razorpay_order_id: resOrderId,
          razorpay_payment_id: resPayId,
          razorpay_signature: signPaymentHmac(resOrderId, resPayId),
          resourceId: resWorkbookId,
          customerDetails: {
            name: "Aarav Sharma",
            email: STUDENT_A.email,
            phone: "+919876543210",
            billingState: "Uttar Pradesh (09)"
          }
        }
      });
      assert.equal(verifyResPay.status, 200);
      assert.equal(verifyResPay.body.verified, true);

      // Verification Item 7 (P1-3): Verify RLS on `resource_purchases`
      // Seed a separate resource_purchases record for Student B to test cross-student isolation
      await serviceAdapter.from("resource_purchases").upsert(
        {
          id: studentBResourcePurchaseId,
          user_id: STUDENT_B.id,
          resource_id: resWorkbookId,
          customer_name: "Priya Verma",
          customer_email: STUDENT_B.email,
          razorpay_order_id: "order_optc_student_b",
          razorpay_payment_id: "pay_optc_student_b",
          amount: 129.0,
          currency: "INR",
          status: "active"
        },
        { onConflict: "id" }
      );

      // Student A queries resource_purchases without filter — RLS must return ONLY Student A's purchase(s)
      const rpQueryA = await httpReq(baseUrl, "POST", "/api/staging/query", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { table: "resource_purchases", action: "select" }
      });
      assert.equal(rpQueryA.status, 200);
      assert.equal(rpQueryA.body?.error, null);
      assert.ok((rpQueryA.body?.data || []).length >= 1, "Student A must see their own resource_purchases row");
      assert.ok(
        (rpQueryA.body?.data || []).every((row: any) => row.user_id === STUDENT_A.id),
        "Student A must NEVER see Student B's resource_purchases row"
      );

      // Student B queries resource_purchases filtered by Student A's user_id — must return 0 rows
      const rpCrossQueryB = await httpReq(baseUrl, "POST", "/api/staging/query", {
        headers: { Authorization: `Bearer ${tokenB}` },
        body: {
          table: "resource_purchases",
          action: "select",
          filters: [{ op: "eq", col: "user_id", val: STUDENT_A.id }]
        }
      });
      assert.equal(rpCrossQueryB.status, 200);
      assert.equal(
        (rpCrossQueryB.body?.data || []).length,
        0,
        "Student B must see 0 rows when querying Student A's resource_purchases"
      );

      // `anon` queries resource_purchases — must be blocked (permission denied / 0 rows)
      const rpQueryAnon = await httpReq(baseUrl, "POST", "/api/staging/query", {
        body: { table: "resource_purchases", action: "select" }
      });
      assert.ok(
        rpQueryAnon.body?.error || (rpQueryAnon.body?.data || []).length === 0,
        "Anon must not read any resource_purchases rows"
      );

      // Admin queries resource_purchases — sees both Student A's and Student B's rows
      const rpQueryAdmin = await httpReq(baseUrl, "POST", "/api/staging/query", {
        headers: { Authorization: `Bearer ${tokenAdmin}` },
        body: { table: "resource_purchases", action: "select" }
      });
      assert.equal(rpQueryAdmin.status, 200);
      const adminUserIds = new Set((rpQueryAdmin.body?.data || []).map((r: any) => r.user_id));
      assert.ok(adminUserIds.has(STUDENT_A.id) && adminUserIds.has(STUDENT_B.id), "Admin must see all resource_purchases");
      recordPass(
        "Verification Item 7 (P1-3): resource_purchases RLS allows student to read own rows, blocks cross-student reads, blocks anon, and allows admin"
      );

      // Verification Item 9: Protected PDF download
      const dlMetaRes = await httpReq(baseUrl, "POST", "/api/payments/get-resource-download-url", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { resourceId: resWorkbookId, orderId: resOrderId, paymentId: resPayId }
      });
      assert.equal(dlMetaRes.status, 200);
      assert.ok(dlMetaRes.body.downloadUrl?.includes("/api/payments/download-paid-asset?token="));

      const dlPath =
        new URL(dlMetaRes.body.downloadUrl, baseUrl).pathname +
        new URL(dlMetaRes.body.downloadUrl, baseUrl).search;
      const dlRes = await httpReq(baseUrl, "GET", dlPath);
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.buf.subarray(0, 5).toString("utf8"), "%PDF-");
      recordPass("Verification Item 9: Paid resource purchase, entitlement creation, and protected %PDF- download succeeded");

      // Verification Item 12a: Synthetic GST Invoice generation (Intra-State UP 09 -> CGST + SGST)
      const invJson = await httpReq(
        baseUrl,
        "GET",
        `/api/payments/invoice/${resPayId}?format=json&state_code=09`,
        {
          headers: { Authorization: `Bearer ${tokenA}` }
        }
      );
      assert.equal(invJson.status, 200);
      assert.equal(invJson.body?.invoice?.supplyType, "INTRA_STATE");
      assert.ok(
        invJson.body?.invoice?.cgstAmount > 0 &&
          invJson.body?.invoice?.sgstAmount > 0 &&
          invJson.body?.invoice?.igstAmount === 0
      );

      const invPdf = await httpReq(baseUrl, "GET", `/api/payments/invoice/${resPayId}`, {
        headers: { Authorization: `Bearer ${tokenA}` }
      });
      assert.equal(invPdf.status, 200);
      assert.equal(invPdf.buf.subarray(0, 5).toString("utf8"), "%PDF-");

      // Verification Item 12b: Refund Webhook Idempotency & Entitlement Revocation (403 after refund)
      const rfndId = `rfnd_optc_${Date.now()}`;
      rzpRefundsByPayment[resPayId] = [
        {
          id: rfndId,
          payment_id: resPayId,
          amount: 12900,
          currency: "INR",
          status: "processed"
        }
      ];
      rzpPayments[resPayId].amount_refunded = 12900;
      rzpPayments[resPayId].status = "refunded";

      const refundWebhookPayload = JSON.stringify({
        event: "refund.processed",
        payload: {
          refund: { entity: rzpRefundsByPayment[resPayId][0] },
          payment: { entity: rzpPayments[resPayId] }
        }
      });

      const refundWhRes1 = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: refundWebhookPayload,
        headers: { "x-razorpay-signature": signWebhookBody(refundWebhookPayload) }
      });
      assert.equal(refundWhRes1.status, 200);

      // Replay exact same refund webhook to verify idempotency
      const refundWhRes2 = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: refundWebhookPayload,
        headers: { "x-razorpay-signature": signWebhookBody(refundWebhookPayload) }
      });
      assert.equal(refundWhRes2.status, 200);

      const creditNotesForRefund = await serviceAdapter
        .from("credit_notes")
        .select("id, credit_note_number, refund_id")
        .eq("refund_id", rfndId);
      assert.equal(
        (creditNotesForRefund.data || []).length,
        1,
        "Duplicate refund webhook delivery must be idempotent and create exactly 1 credit note"
      );

      const revokedPurRow = await serviceAdapter
        .from("resource_purchases")
        .select("status")
        .eq("razorpay_payment_id", resPayId)
        .maybeSingle();
      assert.equal(revokedPurRow.data?.status, "revoked");

      const revokedAccess = await httpReq(baseUrl, "POST", "/api/payments/get-resource-download-url", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { resourceId: resWorkbookId, orderId: resOrderId, paymentId: resPayId }
      });
      assert.equal(revokedAccess.status, 403);
      recordPass(
        "Verification Item 12: Webhook idempotency, synthetic GST invoice (%PDF- & CGST+SGST), and refund revocation (403 after refund) verified"
      );

      // -------------------------------------------------------------------------
      // Verification Item 10: Course Purchase & Enrollment
      // -------------------------------------------------------------------------
      const courseSeed = await serviceAdapter.from("courses").upsert(
        {
          id: testCourseId,
          slug: "option-c-meta-ads-mastery",
          title: "Option C Meta Ads Mastery",
          short_outcome: "Scale profitably",
          description: "Masterclass",
          level: "Intermediate",
          delivery_mode: "Self-Paced",
          duration: "6 Hours",
          price: 1999.0,
          currency: "INR",
          instructor: "Muid",
          status: "published",
          enrolled_count: 0,
          curriculum: [{ moduleId: "m1", title: "Module 1", lessons: [] }],
          highlights: ["Live Q&A"],
          tags: ["Meta Ads"]
        },
        { onConflict: "id" }
      );
      assert.equal(courseSeed.error, null);

      const createCourseOrder = await httpReq(baseUrl, "POST", "/api/payments/create-course-order", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: { courseId: testCourseId }
      });
      assert.equal(createCourseOrder.status, 200);
      const courseOrderId = createCourseOrder.body.orderId;
      const coursePayId = `pay_optc_crs_${Date.now()}`;
      rzpPayments[coursePayId] = {
        id: coursePayId,
        order_id: courseOrderId,
        amount: createCourseOrder.body.amount,
        currency: "INR",
        status: "captured",
        notes: { itemType: "course", courseId: testCourseId, userId: STUDENT_A.id }
      };

      const verifyCoursePay = await httpReq(baseUrl, "POST", "/api/payments/verify-course-payment", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: {
          razorpay_order_id: courseOrderId,
          razorpay_payment_id: coursePayId,
          razorpay_signature: signPaymentHmac(courseOrderId, coursePayId),
          courseId: testCourseId
        }
      });
      assert.equal(verifyCoursePay.status, 200);
      assert.equal(verifyCoursePay.body.verified, true);

      const enrollQueryA = await httpReq(baseUrl, "POST", "/api/staging/query", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: {
          table: "course_enrollments",
          action: "select",
          filters: [{ op: "eq", col: "course_id", val: testCourseId }],
          expectMode: "maybeSingle"
        }
      });
      assert.equal(enrollQueryA.status, 200);
      assert.equal(enrollQueryA.body?.data?.user_id, STUDENT_A.id);
      assert.equal(enrollQueryA.body?.data?.status, "active");
      recordPass("Verification Item 10: Course purchase, atomic enrollment RPC, and Student A RLS query verified");

      // -------------------------------------------------------------------------
      // Verification Item 11: Consultation Booking & Concurrent Slot Locking (409 on competing reservation)
      // -------------------------------------------------------------------------
      const consultProductId = "31bbb9bf-ce10-4da4-a517-dfc673f9b875";
      const consultSeed = await serviceAdapter.from("consultation_products").upsert(
        {
          id: consultProductId,
          name: "1:1 Growth Strategy Consultation",
          duration_minutes: 30,
          base_price: 999.0,
          gst_rate: 0.18,
          currency: "INR",
          active: true,
          description: "30-minute strategy session",
          features: ["30-Min Strategy Call", "Action Plan"]
        },
        { onConflict: "id" }
      );
      assert.equal(consultSeed.error, null);

      // Compute a valid upcoming weekday within max_advance_days (30 days)
      const futureSlot = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      while (futureSlot.getUTCDay() === 0 || futureSlot.getUTCDay() === 6) {
        futureSlot.setUTCDate(futureSlot.getUTCDate() + 1);
      }
      const slotDate = futureSlot.toISOString().slice(0, 10);
      const slotTime = "11:00";

      const createConOrder1 = await httpReq(baseUrl, "POST", "/api/payments/create-consultation-order", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: {
          bookingDetails: {
            customerName: "Aarav Sharma",
            customerEmail: STUDENT_A.email,
            customerPhone: "+919876543210",
            businessName: "Aarav Digital",
            primaryChallenge: "Scaling Meta Ads",
            desiredOutcome: "3x ROAS",
            date: slotDate,
            time: slotTime
          }
        }
      });
      assert.equal(createConOrder1.status, 200);

      const competingConOrder = await httpReq(baseUrl, "POST", "/api/payments/create-consultation-order", {
        headers: { Authorization: `Bearer ${tokenB}` },
        body: {
          bookingDetails: {
            customerName: "Priya Verma",
            customerEmail: STUDENT_B.email,
            customerPhone: "+919876543211",
            businessName: "Priya Media",
            primaryChallenge: "Funnel conversion",
            desiredOutcome: "Lead gen",
            date: slotDate,
            time: slotTime
          }
        }
      });
      assert.equal(competingConOrder.status, 409, "Competing consultation slot reservation must return 409 Conflict");

      const conOrderId = createConOrder1.body.orderId;
      const conPayId = `pay_optc_con_${Date.now()}`;
      rzpPayments[conPayId] = {
        id: conPayId,
        order_id: conOrderId,
        amount: createConOrder1.body.amount,
        currency: "INR",
        status: "captured",
        email: STUDENT_A.email
      };
      const verifyConPay = await httpReq(baseUrl, "POST", "/api/payments/verify-consultation-payment", {
        headers: { Authorization: `Bearer ${tokenA}` },
        body: {
          razorpay_order_id: conOrderId,
          razorpay_payment_id: conPayId,
          razorpay_signature: signPaymentHmac(conOrderId, conPayId)
        }
      });
      assert.equal(verifyConPay.status, 200);
      assert.equal(verifyConPay.body.fulfilled, true);
      recordPass(
        "Verification Item 11: Consultation booking, GiST slot locking (409 on competing reservation), and fulfillment verified"
      );

      await cleanupWorkflowRows();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await serviceAdapter.from("coupon_redemptions").delete().eq("coupon_id", testCouponId);
    await serviceAdapter.from("coupons").delete().eq("id", testCouponId);
    await serviceAdapter.from("bookings").delete().in("id", [testBooking1, testBooking2]);
    await closeSharedStagingPool();
  }

  // ---------------------------------------------------------------------------
  // SECTION 5: Static Asset Secret Leak Scan (dist/assets/*)
  // ---------------------------------------------------------------------------
  console.log("\n--- Section 5: Frontend Build Artifact Security Scan ---");
  const distAssetsDir = path.resolve(process.cwd(), "dist/assets");
  if (fs.existsSync(distAssetsDir)) {
    const assetFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
    for (const file of assetFiles) {
      const content = fs.readFileSync(path.join(distAssetsDir, file), "utf8");
      assert.ok(!content.includes(STAGING_TEST_SECRET), `Secret leaked in ${file}`);
      assert.ok(!content.includes("STAGING_AUTH_HMAC_SECRET"), `Secret env var name leaked in ${file}`);
      assert.ok(!content.includes("STAGING_DATABASE_URL"), `Database URL env var name leaked in ${file}`);
      assert.ok(!content.includes("STAGING_ALLOWED_DB_HOST"), `Allowed DB host env var leaked in ${file}`);
      assert.ok(!content.includes(DESIGNATED_ISOLATED_DB_NAME), `Isolated DB name leaked in ${file}`);
    }
    recordPass("Frontend compiled JS assets contain zero references to STAGING_DATABASE_URL, STAGING_ALLOWED_DB_HOST, or STAGING_AUTH_HMAC_SECRET");
  }

  console.log("\n======================================================================");
  console.log(`SUCCESS: ALL ${passed}/${passed} OPTION C SECURITY REMEDIATION TESTS PASSED`);
  console.log("======================================================================");
}

runOptionCTests().catch((err) => {
  console.error("Option C test suite failed:", err);
  process.exit(1);
});
