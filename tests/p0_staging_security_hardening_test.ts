/**
 * DIGITALMUID V4.3 — LOCAL P0 SECURITY HARDENING OFFLINE VERIFICATION SUITE
 * File: tests/p0_staging_security_hardening_test.ts
 *
 * Runs 100% offline with ZERO database connections, ZERO SQL execution,
 * ZERO live Razorpay calls, and ZERO Resend network calls.
 *
 * Covers all 4 P0 hardening controls:
 *   1. Email Safety (Resend blocked, staging email sink HTML + attachments, APP_URL, fail-closed)
 *   2. Razorpay Safety (STAGING_PG_ADAPTER=true auto-safeguard, rzp_test_* only, fail-closed)
 *   3. Hosted Staging Access Safety (access gate, auth rate limiting, signup disabled by default,
 *      X-Robots-Tag, /robots.txt, GTM/Meta Pixel stripped, APP_ENV=staging, webhook HMAC intact)
 *   4. Database Role & DDL Safety (zero runtime DDL in pgStagingAdapter.js, idempotent bootstrap SQL)
 */

process.env.SKIP_SERVER_AUTOSTART = "1";

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

import {
  isStagingRuntime,
  resolveAppBaseUrl,
  validateStagingAppUrl,
  resetStagingAuthRateLimits,
  sanitizeHtmlForStaging,
  STAGING_ACCESS_COOKIE_NAME,
  validateStagingAccessCookieSecret,
  signStagingAccessCookie,
  verifyStagingAccessCookie,
  extractOptionalBearerAuthHeader
} from "../server/stagingSecurity.js";
import { assertSideEffectAllowed } from "../server/developmentSafetyGate.js";
import {
  isMailerConfigured,
  validateStagingEmailIsolation,
  setStagingEmailSinkTestHook,
  clearStagingEmailSink,
  resetEmailDedupCache,
  getLatestStagingEmail,
  sendCourseAccessEmail,
  sendConsultationConfirmationEmail,
  sendConsultationMeetingLinkEmail,
  sendResourceDeliveryEmail,
  sendFreeResourceLeadEmail,
  sendWebEnquiryConfirmationEmail,
  sendWelcomeRegistrationEmail
} from "../server/mailerService.js";
import {
  isStagingEnvironment,
  validateStagingRazorpayConfig,
  getRazorpayClient,
  getRazorpayKeyId,
  isRazorpayConfigured,
  verifyPaymentSignature,
  verifyWebhookSignature,
  _resetRazorpayInstanceForTesting
} from "../server/razorpay.js";
import {
  ALLOWED_PUBLIC_TABLES,
  DESIGNATED_ISOLATED_DB_NAME,
  signStagingJwt,
  closeSharedStagingPool,
  ensureColumnTypeMetadata,
  resetColumnTypeMetadataCache,
  runInServiceRoleTransaction,
  createPgSupabaseAdapter
} from "../server/pgStagingAdapter.js";
import { trackEvent } from "../src/utils/analytics.ts";
import { getClientRazorpayKeyId } from "../src/lib/razorpay.ts";

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, originalEnv);
  delete process.env.STAGING_PG_ADAPTER;
  delete process.env.STAGING;
  delete process.env.APP_ENV;
  delete process.env.APP_URL;
  delete process.env.ALLOW_STAGING_TEST_WRITES;
  delete process.env.STAGING_DATABASE_URL;
  delete process.env.STAGING_ALLOWED_DB_HOST;
  delete process.env.STAGING_ACCESS_USER;
  delete process.env.STAGING_ACCESS_PASSWORD;
  delete process.env.STAGING_ACCESS_COOKIE_SECRET;
  delete process.env.STAGING_ACCESS_COOKIE_TTL_SECONDS;
  delete process.env.STAGING_ACCESS_TOKEN;
  delete process.env.STAGING_ALLOWED_IPS;
  delete process.env.STAGING_ALLOW_PUBLIC_SIGNUP;
  delete process.env.STAGING_ALLOW_UNAUTHENTICATED_LOCALHOST;
  delete process.env.STAGING_REQUIRE_ACCESS_GATE;
  delete process.env.STAGING_AUTH_LOGIN_MAX_ATTEMPTS;
  delete process.env.STAGING_AUTH_SIGNUP_MAX_ATTEMPTS;
  delete process.env.STAGING_AUTH_RATE_WINDOW_MS;
  delete process.env.STAGING_EMAIL_SINK_DIR;
  delete process.env.STAGING_AUTH_HMAC_SECRET;
  delete process.env.RESEND_API_KEY;
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.VITE_RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
  clearStagingEmailSink();
  resetEmailDedupCache();
  resetStagingAuthRateLimits();
  resetColumnTypeMetadataCache();
  _resetRazorpayInstanceForTesting();
}

async function httpRequest(
  baseUrl: string,
  reqPath: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const url = new URL(reqPath, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: opts.method || "GET",
        headers: opts.headers || {}
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

let passed = 0;
function pass(label: string) {
  passed += 1;
  console.log(`  ✅ [${passed}] ${label}`);
}

async function runAllTests() {
  let resendFetchCount = 0;
  globalThis.fetch = (async (input: any, init?: any) => {
    const urlStr = typeof input === "string" ? input : String(input?.url || "");
    if (urlStr.includes("resend.com")) {
      resendFetchCount += 1;
      throw new Error(`CRITICAL VIOLATION: Resend network call attempted during offline test: ${urlStr}`);
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const tempDirs: string[] = [];

  try {
    // =========================================================================
    // P0-1: EMAIL SAFETY
    // =========================================================================
    console.log("\n=== SUITE 1: P0-1 EMAIL SAFETY ===");

    restoreEnv();
    process.env.STAGING_PG_ADAPTER = "true";
    process.env.RESEND_API_KEY = "re_live_should_never_be_called_999";
    process.env.APP_URL = "https://staging.digitalmuid.example";
    const sinkDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-staging-sink-"));
    tempDirs.push(sinkDir);
    process.env.STAGING_EMAIL_SINK_DIR = sinkDir;

    assert.equal(isStagingRuntime(), true);
    assert.equal(isMailerConfigured(), false, "isMailerConfigured must be false when STAGING_PG_ADAPTER=true");
    assert.equal(validateStagingEmailIsolation().valid, true, "Staging email isolation valid with staging APP_URL and writable sink dir");

    // Development safety gate must isolate email_dispatch even if ALLOW_STAGING_TEST_WRITES=true
    process.env.NODE_ENV = "test";
    process.env.ALLOW_STAGING_TEST_WRITES = "true";
    const gateDecision = assertSideEffectAllowed("email_dispatch");
    assert.equal(gateDecision.allowed, false);
    assert.equal(gateDecision.code, "STAGING_EMAIL_ISOLATED");
    pass("Resend client disabled and safety gate blocks outbound email_dispatch in staging");

    // Trigger all 7 email senders and verify staging sink captures HTML, attachments, and parameterized APP_URL
    process.env.INVOICE_TOKEN_HMAC_SECRET = "test_invoice_hmac_secret_32_bytes_minimum_001";
    process.env.RESOURCE_TOKEN_HMAC_SECRET = "test_resource_hmac_secret_32_bytes_minimum_001";

    const rCourse = await sendCourseAccessEmail({
      to: "student@example.test",
      studentName: "Staging Student",
      courseTitle: "Meta Ads Mastery",
      courseSlug: "meta-ads-mastery",
      amount: 4999,
      currency: "INR",
      orderId: "order_test_001",
      paymentId: "pay_test_001"
    });
    assert.equal(rCourse.success, true);
    assert.equal((rCourse as any).provider, "staging_sink");
    const courseRecord = getLatestStagingEmail();
    assert.ok(courseRecord);
    assert.ok(courseRecord.html.includes("https://staging.digitalmuid.example/learn/meta-ads-mastery"));
    assert.equal(courseRecord.html.includes("https://digitalmuid.in"), false, "No production apex URL in staging course email");
    assert.ok(courseRecord.attachments.length >= 1, "Course email must capture PDF invoice attachment");
    assert.match(courseRecord.attachments[0].filename, /\.pdf$/i);
    assert.ok(courseRecord.persistedFiles.length >= 3, "JSON, HTML, and attachment persisted in STAGING_EMAIL_SINK_DIR");
    pass("sendCourseAccessEmail routed to staging sink with HTML, PDF attachment, and APP_URL");

    const rConsult = await sendConsultationConfirmationEmail({
      to: "client@example.test",
      customerName: "Staging Client",
      bookingCode: "DM-BK-TEST01",
      bookingDate: "2026-12-20",
      bookingTime: "10:00",
      durationMinutes: 60,
      amount: 2999,
      baseAmount: 2541.53,
      gstAmount: 457.47,
      currency: "INR",
      orderId: "order_test_002",
      paymentId: "pay_test_002"
    });
    assert.equal(rConsult.success, true);
    assert.equal((rConsult as any).provider, "staging_sink");
    const consultRecord = getLatestStagingEmail();
    assert.ok(consultRecord);
    assert.ok(
      consultRecord.attachments.some((a: any) => /\.pdf$/i.test(a.filename)),
      "Consultation confirmation must capture PDF attachment"
    );
    assert.ok(
      consultRecord.attachments.some((a: any) => /\.ics$/i.test(a.filename)),
      "Consultation confirmation must capture .ics attachment"
    );
    assert.equal(consultRecord.html.includes("https://digitalmuid.in"), false);
    pass("sendConsultationConfirmationEmail routed to staging sink with PDF + .ics attachments and APP_URL");

    const rMeet = await sendConsultationMeetingLinkEmail({
      to: "client@example.test",
      customerName: "Staging Client",
      bookingId: "bk_test_001",
      bookingCode: "DM-BK-TEST01",
      bookingDate: "2026-12-20",
      bookingTime: "10:00",
      durationMinutes: 60,
      meetUrl: "https://meet.google.com/abc-defg-hij",
      orderId: "order_test_002",
      paymentId: "pay_test_002"
    });
    assert.equal(rMeet.success, true);
    assert.equal((rMeet as any).provider, "staging_sink");
    const meetRecord = getLatestStagingEmail();
    assert.ok(meetRecord && meetRecord.attachments.some((a: any) => /\.ics$/i.test(a.filename)));
    assert.ok(meetRecord.html.includes("https://meet.google.com/abc-defg-hij"));
    pass("sendConsultationMeetingLinkEmail routed to staging sink with .ics attachment");

    const rResource = await sendResourceDeliveryEmail({
      to: "buyer@example.test",
      customerName: "Staging Buyer",
      resourceTitle: "Meta Ads Workbook",
      resourceId: "res_test_001",
      resourceSlug: "meta-ads-campaign-planner-workbook",
      isGuest: true,
      amount: 499,
      currency: "INR",
      orderId: "order_test_003",
      paymentId: "pay_test_003"
    });
    assert.equal(rResource.success, true);
    assert.equal((rResource as any).provider, "staging_sink");
    const resourceRecord = getLatestStagingEmail();
    assert.ok(resourceRecord && resourceRecord.attachments.some((a: any) => /\.pdf$/i.test(a.filename)));
    assert.ok(resourceRecord.html.includes("https://staging.digitalmuid.example/"));
    assert.equal(resourceRecord.html.includes("https://digitalmuid.in"), false);
    pass("sendResourceDeliveryEmail routed to staging sink with PDF attachment and APP_URL");

    const rFreeLead = await sendFreeResourceLeadEmail({
      to: "lead@example.test",
      customerName: "Staging Lead",
      resourceTitle: "Free Audit Checklist",
      downloadUrl: "/downloads/checklist.pdf",
      leadId: "lead_test_001"
    });
    assert.equal(rFreeLead.success, true);
    assert.equal((rFreeLead as any).provider, "staging_sink");
    assert.equal(getLatestStagingEmail()?.html.includes("https://digitalmuid.in"), false);
    assert.ok(getLatestStagingEmail()?.html.includes("https://staging.digitalmuid.example/downloads/checklist.pdf"));
    pass("sendFreeResourceLeadEmail routed to staging sink with APP_URL");

    const rWebEnq = await sendWebEnquiryConfirmationEmail({
      to: "founder@example.test",
      customerName: "Staging Founder",
      businessName: "Staging Corp",
      projectType: "Web Architecture",
      referenceId: "ENQ-STG-01"
    });
    assert.equal(rWebEnq.success, true);
    assert.equal((rWebEnq as any).provider, "staging_sink");
    assert.ok(getLatestStagingEmail()?.html.includes("ENQ-STG-01"));
    pass("sendWebEnquiryConfirmationEmail routed to staging sink with captured HTML");

    const rWelcome = await sendWelcomeRegistrationEmail({
      to: "newuser@example.test",
      customerName: "New Staging User"
    });
    assert.equal(rWelcome.success, true);
    assert.equal((rWelcome as any).provider, "staging_sink");
    assert.ok(getLatestStagingEmail()?.html.includes("https://staging.digitalmuid.example/login"));
    assert.equal(getLatestStagingEmail()?.html.includes("https://digitalmuid.in"), false);
    pass("sendWelcomeRegistrationEmail routed to staging sink with APP_URL");

    // Verify APP_ENV=staging alone (without STAGING_PG_ADAPTER) also blocks Resend
    restoreEnv();
    process.env.APP_ENV = "staging";
    process.env.RESEND_API_KEY = "re_live_should_never_be_called_888";
    process.env.APP_URL = "https://staging2.digitalmuid.example";
    assert.equal(isMailerConfigured(), false);
    assert.equal(validateStagingEmailIsolation().valid, true);
    const rAppEnvOnly = await sendWelcomeRegistrationEmail({
      to: "envonly@example.test",
      customerName: "Env Staging User"
    });
    assert.equal(rAppEnvOnly.success, true);
    assert.equal((rAppEnvOnly as any).provider, "staging_sink");
    pass("APP_ENV=staging alone blocks Resend and captures in staging email sink");

    // Fail closed when APP_URL points to production apex digitalmuid.in in staging
    process.env.APP_URL = "https://digitalmuid.in";
    const urlCheck = validateStagingAppUrl();
    assert.equal(urlCheck.valid, false);
    const rFailApex = await sendWelcomeRegistrationEmail({
      to: "blocked@example.test",
      customerName: "Blocked User"
    });
    assert.equal(rFailApex.success, false);
    assert.equal((rFailApex as any).code, "STAGING_EMAIL_ISOLATION_FAILED");
    pass("Staging email fails closed when APP_URL targets production digitalmuid.in");

    // Fail closed when STAGING_EMAIL_SINK_DIR cannot be written (regular file passed as directory)
    const blockingFile = path.join(os.tmpdir(), `dm-not-a-dir-${Date.now()}.txt`);
    fs.writeFileSync(blockingFile, "not a directory", "utf8");
    try {
      process.env.APP_URL = "https://staging.digitalmuid.example";
      process.env.STAGING_EMAIL_SINK_DIR = blockingFile;
      const rSinkFail = await sendWelcomeRegistrationEmail({
        to: "sinkfail@example.test",
        customerName: "Sink Fail User"
      });
      assert.equal(rSinkFail.success, false);
      assert.ok(
        ["STAGING_EMAIL_ISOLATION_FAILED", "STAGING_EMAIL_SINK_FAILED"].includes((rSinkFail as any).code),
        `Expected fail-closed staging code, got ${(rSinkFail as any).code}`
      );
    } finally {
      delete process.env.STAGING_EMAIL_SINK_DIR;
      fs.unlinkSync(blockingFile);
    }

    // Fail closed if sink persistence hook throws mid-capture
    setStagingEmailSinkTestHook(() => {
      throw new Error("simulated sink write failure");
    });
    try {
      const rHookFail = await sendWelcomeRegistrationEmail({
        to: "hookfail@example.test",
        customerName: "Hook Fail User"
      });
      assert.equal(rHookFail.success, false);
      assert.equal((rHookFail as any).code, "STAGING_EMAIL_SINK_FAILED");
    } finally {
      setStagingEmailSinkTestHook(null);
    }
    pass("Staging email fails closed if STAGING_EMAIL_SINK_DIR or sink capture fails");

    // Non-staging production default preserved
    restoreEnv();
    process.env.NODE_ENV = "production";
    process.env.RESEND_API_KEY = "re_prod_example_key_123456";
    assert.equal(isStagingRuntime(), false);
    assert.equal(resolveAppBaseUrl(), "https://digitalmuid.in");
    assert.equal(isMailerConfigured(), true);
    assert.equal(resendFetchCount, 0, "ZERO Resend HTTP calls occurred across all email tests");
    pass("Non-staging production email configuration preserved with ZERO Resend network calls");

    // =========================================================================
    // P0-2: RAZORPAY SAFETY
    // =========================================================================
    console.log("\n=== SUITE 2: P0-2 RAZORPAY SAFETY ===");

    restoreEnv();
    process.env.NODE_ENV = "production";
    process.env.STAGING_PG_ADAPTER = "true";
    process.env.RAZORPAY_KEY_ID = "rzp_live_forbidden_in_staging";
    process.env.VITE_RAZORPAY_KEY_ID = "rzp_live_forbidden_in_staging";
    process.env.RAZORPAY_KEY_SECRET = "live_secret_must_fail_closed";

    assert.equal(isStagingEnvironment(), true, "STAGING_PG_ADAPTER=true must auto-activate Razorpay staging guard");
    assert.equal(validateStagingRazorpayConfig().valid, false);
    assert.equal(validateStagingRazorpayConfig().reason, "NON_TEST_KEY_REJECTED");
    assert.equal(isRazorpayConfigured(), false);
    assert.equal(getRazorpayKeyId(), null);
    assert.equal(getRazorpayClient(), null);

    // verifyPaymentSignature MUST fail closed even with a matching HMAC when live key is present in staging
    const forgedSig = crypto
      .createHmac("sha256", "live_secret_must_fail_closed")
      .update("order_123|pay_456")
      .digest("hex");
    assert.equal(
      verifyPaymentSignature("order_123", "pay_456", forgedSig),
      false,
      "verifyPaymentSignature must fail closed when staging Razorpay config is invalid"
    );
    pass("STAGING_PG_ADAPTER=true rejects rzp_live_* and fails closed in verifyPaymentSignature");

    // Reject placeholder keys/secrets in staging
    process.env.RAZORPAY_KEY_ID = "rzp_test_placeholder_key";
    process.env.VITE_RAZORPAY_KEY_ID = "rzp_test_placeholder_key";
    process.env.RAZORPAY_KEY_SECRET = "your_razorpay_key_secret_here";
    assert.equal(validateStagingRazorpayConfig().valid, false);
    assert.equal(validateStagingRazorpayConfig().reason, "INVALID_STAGING_KEY");
    assert.equal(getRazorpayClient(), null);
    pass("Staging Razorpay guard rejects placeholder key/secret values");

    // Accept valid matching rzp_test_* credentials
    process.env.RAZORPAY_KEY_ID = "rzp_test_validKey12345";
    process.env.VITE_RAZORPAY_KEY_ID = "rzp_test_validKey12345";
    process.env.RAZORPAY_KEY_SECRET = "staging_test_secret_987654";
    _resetRazorpayInstanceForTesting();
    assert.equal(validateStagingRazorpayConfig().valid, true);
    assert.equal(isRazorpayConfigured(), true);
    assert.equal(getRazorpayKeyId(), "rzp_test_validKey12345");
    assert.ok(getRazorpayClient());
    const validTestSig = crypto
      .createHmac("sha256", "staging_test_secret_987654")
      .update("order_test_1|pay_test_1")
      .digest("hex");
    assert.equal(verifyPaymentSignature("order_test_1", "pay_test_1", validTestSig), true);
    pass("Staging Razorpay accepts valid matching rzp_test_* credentials and verifies test signature");

    // Webhook signature verification remains strict
    process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_staging_strict_secret_123";
    const rawWebhookPayload = Buffer.from(JSON.stringify({ event: "payment.captured", payload: {} }), "utf8");
    const validWebhookSig = crypto
      .createHmac("sha256", "whsec_staging_strict_secret_123")
      .update(rawWebhookPayload)
      .digest("hex");
    assert.equal(verifyWebhookSignature(rawWebhookPayload, validWebhookSig), true);
    assert.equal(verifyWebhookSignature(rawWebhookPayload, "bad_sig_0000"), false);
    assert.equal(verifyWebhookSignature(rawWebhookPayload, ""), false);
    pass("Razorpay webhook HMAC verification remains strictly enforced");

    // 2.5 Frontend Razorpay runtime key precedence & live key rejection (src/lib/razorpay.ts)
    const prevWinRzp = (globalThis as any).window;
    try {
      // Staging prioritizes window.__ENV__ and accepts valid rzp_test_*
      (globalThis as any).window = {
        __ENV__: {
          APP_ENV: "staging",
          STAGING_PG_ADAPTER: true,
          VITE_RAZORPAY_KEY_ID: "rzp_test_runtimeKey12345"
        }
      };
      assert.equal(getClientRazorpayKeyId(), "rzp_test_runtimeKey12345");

      // Staging rejects rzp_live_*
      (globalThis as any).window.__ENV__.VITE_RAZORPAY_KEY_ID = "rzp_live_forbidden99999";
      assert.equal(getClientRazorpayKeyId(), null, "Frontend must reject rzp_live_* in staging");

      // Staging rejects non-rzp_test_* and placeholder keys
      (globalThis as any).window.__ENV__.VITE_RAZORPAY_KEY_ID = "rzp_other_invalid12345";
      assert.equal(getClientRazorpayKeyId(), null, "Frontend must reject non-rzp_test_* in staging");
      (globalThis as any).window.__ENV__.VITE_RAZORPAY_KEY_ID = "rzp_test_placeholder_key";
      assert.equal(getClientRazorpayKeyId(), null, "Frontend must reject placeholder rzp_test_* key in staging");

      // Staging with empty runtime key MUST return null (never fall back to build-time key)
      (globalThis as any).window.__ENV__.VITE_RAZORPAY_KEY_ID = "";
      assert.equal(getClientRazorpayKeyId(), null, "Frontend must never fall back to build-time key in staging");

      // STAGING_PG_ADAPTER=true alone also enforces staging Razorpay key rules
      (globalThis as any).window = {
        __ENV__: {
          STAGING_PG_ADAPTER: true,
          VITE_RAZORPAY_KEY_ID: "rzp_live_mustReject12345"
        }
      };
      assert.equal(getClientRazorpayKeyId(), null);

      // Production behavior remains unchanged
      (globalThis as any).window = {
        __ENV__: {
          APP_ENV: "production",
          VITE_RAZORPAY_KEY_ID: "rzp_live_prodRuntimeKey123"
        }
      };
      assert.equal(getClientRazorpayKeyId(), "rzp_live_prodRuntimeKey123");
    } finally {
      if (prevWinRzp === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWinRzp;
    }
    pass("Frontend getClientRazorpayKeyId prioritizes window.__ENV__, rejects rzp_live_*/non-test keys in staging, and preserves production");

    // =========================================================================
    // P0-3: HOSTED STAGING ACCESS SAFETY
    // =========================================================================
    console.log("\n=== SUITE 3: P0-3 HOSTED STAGING ACCESS SAFETY ===");

    restoreEnv();
    process.env.NODE_ENV = "production";
    process.env.STAGING_PG_ADAPTER = "true";
    // Syntactically valid dummy URL on closed port 1 so isStagingPgAdapterEnabled() is true
    // while guaranteeing ZERO database sockets are ever opened during offline tests.
    process.env.STAGING_DATABASE_URL = "postgresql://offline_mock:offline_mock@127.0.0.1:1/digitalmuid_v43_isolated_test";
    process.env.STAGING_ALLOWED_DB_HOST = "127.0.0.1";
    process.env.STAGING_AUTH_HMAC_SECRET = "staging_test_hmac_secret_with_at_least_32_characters_001";
    process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_staging_strict_secret_456";
    process.env.RAZORPAY_KEY_ID = "rzp_test_hostedKey1234";
    process.env.VITE_RAZORPAY_KEY_ID = "rzp_test_hostedKey1234";
    process.env.RAZORPAY_KEY_SECRET = "staging_hosted_secret_456789";

    const { createApp } = await import("../server.ts");
    const stagingApp = await createApp({ isProduction: true, distDir: process.cwd() });
    const stagingServer = await new Promise<http.Server>((resolve) => {
      const s = stagingApp.listen(0, "127.0.0.1", () => resolve(s));
    });
    const stagingAddr = stagingServer.address() as any;
    const stagingBaseUrl = `http://127.0.0.1:${stagingAddr.port}`;

    try {
      // 3.1 Unconfigured gate fails closed with 503 + X-Robots-Tag
      const rUnconfigured = await httpRequest(stagingBaseUrl, "/");
      assert.equal(rUnconfigured.status, 503, "Unconfigured staging gate must fail closed with 503");
      assert.match(String(rUnconfigured.headers["x-robots-tag"] || ""), /noindex.*nofollow/i);
      assert.equal(JSON.parse(rUnconfigured.body).code, "STAGING_ACCESS_GATE_UNCONFIGURED");
      pass("Unconfigured hosted staging access gate fails closed with HTTP 503 and X-Robots-Tag");

      // 3.2 /robots.txt is accessible to crawlers and disallows all indexing
      const rRobots = await httpRequest(stagingBaseUrl, "/robots.txt");
      assert.equal(rRobots.status, 200);
      assert.equal(rRobots.body.trim(), "User-agent: *\nDisallow: /");
      assert.match(String(rRobots.headers["x-robots-tag"] || ""), /noindex.*nofollow/i);
      pass("/robots.txt serves Disallow: / with X-Robots-Tag in staging");

      // 3.3 Weak (<24 char) access token fails closed with 503
      process.env.STAGING_ACCESS_TOKEN = "too-short";
      const rWeakToken = await httpRequest(stagingBaseUrl, "/");
      assert.equal(rWeakToken.status, 503);
      assert.equal(JSON.parse(rWeakToken.body).code, "STAGING_ACCESS_GATE_MISCONFIGURED");
      delete process.env.STAGING_ACCESS_TOKEN;
      pass("Weak STAGING_ACCESS_TOKEN (<24 chars) fails closed with HTTP 503");

      // 3.4 HTTP Basic Auth requires separate STAGING_ACCESS_COOKIE_SECRET (fails closed if missing or reused)
      process.env.STAGING_ACCESS_USER = "staging-qa";
      process.env.STAGING_ACCESS_PASSWORD = "StrongStagingGatePassword!2026";
      delete process.env.STAGING_ACCESS_COOKIE_SECRET;
      const rMissingCookieSecret = await httpRequest(stagingBaseUrl, "/");
      assert.equal(rMissingCookieSecret.status, 503);
      assert.equal(JSON.parse(rMissingCookieSecret.body).code, "STAGING_ACCESS_GATE_MISCONFIGURED");

      // Reject cookie secret identical to STAGING_AUTH_HMAC_SECRET
      process.env.STAGING_ACCESS_COOKIE_SECRET = process.env.STAGING_AUTH_HMAC_SECRET;
      assert.equal(validateStagingAccessCookieSecret().valid, false);
      assert.equal(validateStagingAccessCookieSecret().code, "REUSED_AUTH_HMAC_SECRET");
      const rReusedCookieSecret = await httpRequest(stagingBaseUrl, "/");
      assert.equal(rReusedCookieSecret.status, 503);
      assert.equal(JSON.parse(rReusedCookieSecret.body).code, "STAGING_ACCESS_GATE_MISCONFIGURED");

      // Configure distinct strong STAGING_ACCESS_COOKIE_SECRET (>= 32 chars)
      process.env.STAGING_ACCESS_COOKIE_SECRET = "separate_staging_access_cookie_secret_at_least_32_chars_009";
      assert.equal(validateStagingAccessCookieSecret().valid, true);
      pass("Basic Auth staging gate fails closed when STAGING_ACCESS_COOKIE_SECRET is missing or reuses STAGING_AUTH_HMAC_SECRET");

      const rNoAuth = await httpRequest(stagingBaseUrl, "/");
      assert.equal(rNoAuth.status, 401);
      assert.match(String(rNoAuth.headers["www-authenticate"] || ""), /^Basic /);

      const badBasic = "Basic " + Buffer.from("staging-qa:wrong-pass").toString("base64");
      const rBadAuth = await httpRequest(stagingBaseUrl, "/", { headers: { Authorization: badBasic } });
      assert.equal(rBadAuth.status, 401);

      const goodBasic = "Basic " + Buffer.from("staging-qa:StrongStagingGatePassword!2026").toString("base64");
      const rGoodAuth = await httpRequest(stagingBaseUrl, "/", { headers: { Authorization: goodBasic } });
      assert.equal(rGoodAuth.status, 200);
      assert.match(String(rGoodAuth.headers["x-robots-tag"] || ""), /noindex.*nofollow/i);

      // Verify Basic Auth establishes a signed HttpOnly, Secure, SameSite=Lax staging session cookie
      const setCookieRaw = Array.isArray(rGoodAuth.headers["set-cookie"])
        ? rGoodAuth.headers["set-cookie"][0]
        : String(rGoodAuth.headers["set-cookie"] || "");
      assert.ok(setCookieRaw.startsWith(`${STAGING_ACCESS_COOKIE_NAME}=`), "Basic Auth must set dm_staging_access cookie");
      assert.match(setCookieRaw, /;\s*HttpOnly\b/i, "Staging cookie must be HttpOnly");
      assert.match(setCookieRaw, /;\s*Secure\b/i, "Staging cookie must be Secure");
      assert.match(setCookieRaw, /;\s*SameSite=Lax\b/i, "Staging cookie must be SameSite=Lax");
      assert.match(setCookieRaw, /;\s*Max-Age=\d+/i, "Staging cookie must include expiration Max-Age");
      const stagingCookiePair = setCookieRaw.split(";")[0];
      const stagingCookieToken = stagingCookiePair.slice(`${STAGING_ACCESS_COOKIE_NAME}=`.length);
      assert.equal(verifyStagingAccessCookie(stagingCookieToken).valid, true);
      pass("HTTP Basic Auth gate blocks invalid credentials (401) and establishes signed HttpOnly Secure SameSite=Lax cookie");

      // Verify cookie expiration, tampering, and credential-rotation invalidation
      const expiredSigned = signStagingAccessCookie("staging-qa", process.env, {
        nowSec: Math.floor(Date.now() / 1000) - 7200,
        ttlSec: 60
      });
      assert.equal(verifyStagingAccessCookie(expiredSigned.token).valid, false);
      assert.equal(verifyStagingAccessCookie(expiredSigned.token).reason, "COOKIE_EXPIRED");
      const rExpiredCookie = await httpRequest(stagingBaseUrl, "/", {
        headers: { Cookie: `${STAGING_ACCESS_COOKIE_NAME}=${expiredSigned.token}` }
      });
      assert.equal(rExpiredCookie.status, 401);

      const tamperedCookie = `${stagingCookieToken.slice(0, -4)}AAAA`;
      assert.equal(verifyStagingAccessCookie(tamperedCookie).valid, false);
      const rTamperedCookie = await httpRequest(stagingBaseUrl, "/", {
        headers: { Cookie: `${STAGING_ACCESS_COOKIE_NAME}=${tamperedCookie}` }
      });
      assert.equal(rTamperedCookie.status, 401);

      const rotatedCheck = verifyStagingAccessCookie(stagingCookieToken, {
        ...process.env,
        STAGING_ACCESS_PASSWORD: "RotatedPassword!2027"
      });
      assert.equal(rotatedCheck.valid, false);
      assert.equal(rotatedCheck.reason, "CREDENTIAL_ROTATED");
      pass("Staging access cookie strictly rejects expired, tampered, and credential-rotated sessions");

      // 3.5 HTML sanitization, APP_ENV=staging, GTM/Meta Pixel removal, AND direct *.html path protection
      assert.ok(rGoodAuth.body.includes('"APP_ENV":"staging"'), "Frontend window.__ENV__ must receive APP_ENV=staging");
      assert.ok(rGoodAuth.body.includes('"DISABLE_ANALYTICS":true'), "Frontend window.__ENV__ must set DISABLE_ANALYTICS=true");
      assert.ok(rGoodAuth.body.includes('"STAGING_PG_ADAPTER":true'));
      assert.ok(rGoodAuth.body.includes('<meta name="robots" content="noindex, nofollow, noarchive" />'));
      assert.equal(rGoodAuth.body.includes("GTM-M6GRBJX"), false, "Production GTM ID must be stripped from staging HTML");
      assert.equal(rGoodAuth.body.includes("googletagmanager.com"), false, "GTM script URL must be stripped from staging HTML");
      assert.equal(rGoodAuth.body.includes("connect.facebook.net"), false, "Meta Pixel script must not appear in staging HTML");
      assert.ok(rGoodAuth.body.includes("RECOGNIZED_GUEST_TOKEN_KEYS"), "Pre-GTM guest token scrubber must remain intact");
      assert.ok(
        rGoodAuth.body.indexOf("window.__ENV__") < rGoodAuth.body.indexOf("RECOGNIZED_GUEST_TOKEN_KEYS"),
        "window.__ENV__ must be injected before head scripts"
      );

      for (const directHtmlPath of ["/index.html", "/contact/index.html", "/academy/index.html", "/INDEX.HTML"]) {
        const rDirectHtml = await httpRequest(stagingBaseUrl, directHtmlPath, {
          headers: { Cookie: stagingCookiePair }
        });
        assert.equal(rDirectHtml.status, 200, `${directHtmlPath} must return 200 with valid staging cookie`);
        assert.match(String(rDirectHtml.headers["x-robots-tag"] || ""), /noindex.*nofollow/i);
        assert.ok(rDirectHtml.body.includes('"APP_ENV":"staging"'), `${directHtmlPath} must inject APP_ENV=staging`);
        assert.ok(rDirectHtml.body.includes('"DISABLE_ANALYTICS":true'), `${directHtmlPath} must disable analytics`);
        assert.ok(
          rDirectHtml.body.includes('<meta name="robots" content="noindex, nofollow, noarchive" />'),
          `${directHtmlPath} must inject noindex meta tag`
        );
        assert.equal(rDirectHtml.body.includes("GTM-M6GRBJX"), false, `${directHtmlPath} must strip GTM-M6GRBJX`);
        assert.equal(rDirectHtml.body.includes("googletagmanager.com"), false, `${directHtmlPath} must strip GTM URL`);
        assert.equal(rDirectHtml.body.includes("connect.facebook.net"), false, `${directHtmlPath} must strip Meta Pixel`);
      }
      pass("Direct static HTML requests (/index.html, /contact/index.html, /academy/index.html, /INDEX.HTML) are fully sanitized in staging");

      // Verify sanitizeHtmlForStaging also strips Meta Pixel scripts/noscript blocks
      const metaPixelSample = `<html><head><script>!function(f,b,e,v,n,t,s){fbq('init','12345')}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');</script></head><body><noscript><img src="https://www.facebook.com/tr?id=12345&ev=PageView" /></noscript></body></html>`;
      const cleanedMeta = sanitizeHtmlForStaging(metaPixelSample);
      assert.equal(cleanedMeta.includes("connect.facebook.net"), false);
      assert.equal(cleanedMeta.includes("facebook.com/tr"), false);
      assert.equal(cleanedMeta.includes("fbq("), false);
      assert.ok(cleanedMeta.includes('name="robots" content="noindex, nofollow, noarchive"'));
      pass("sanitizeHtmlForStaging strips Meta Pixel scripts and noscript tracking pixels");

      // Client-side analytics.ts guard suppresses dataLayer pushes in staging
      const prevWindow = (globalThis as any).window;
      try {
        (globalThis as any).window = {
          __ENV__: { APP_ENV: "staging", DISABLE_ANALYTICS: true },
          dataLayer: [],
          location: { href: "https://staging.digitalmuid.example/" }
        };
        trackEvent("paid_resource_purchase_conversion", { resource_id: "r1" });
        assert.equal((globalThis as any).window.dataLayer.length, 0, "trackEvent must push zero events in staging");
      } finally {
        if (prevWindow === undefined) delete (globalThis as any).window;
        else (globalThis as any).window = prevWindow;
      }
      pass("Client-side analytics.ts suppresses window.dataLayer pushes in staging");

      // 3.5b Guest & Authenticated Bearer JWT requests behind Basic Auth / Signed Cookie staging gate
      const studentJwt = signStagingJwt({
        id: "11111111-1111-4111-8111-111111111111",
        email: "user@example.test",
        app_metadata: { role: "student" }
      });
      const adminJwt = signStagingJwt({
        id: "22222222-2222-4222-8222-222222222222",
        email: "admin@example.test",
        app_metadata: { role: "admin" }
      });

      // Bearer JWT WITHOUT staging gate cookie/Basic/token MUST still be rejected by staging gate (401)
      const rBearerNoGate = await httpRequest(stagingBaseUrl, "/api/staging/auth/user", {
        headers: { Authorization: `Bearer ${studentJwt}` }
      });
      assert.equal(rBearerNoGate.status, 401);
      assert.equal(JSON.parse(rBearerNoGate.body).code, "STAGING_ACCESS_REQUIRED");

      // Authenticated Bearer JWT WITH signed staging cookie succeeds (Bearer header preserved intact)
      const rBearerWithCookie = await httpRequest(stagingBaseUrl, "/api/staging/auth/user", {
        headers: {
          Cookie: stagingCookiePair,
          Authorization: `Bearer ${studentJwt}`
        }
      });
      assert.equal(rBearerWithCookie.status, 200);
      assert.equal(JSON.parse(rBearerWithCookie.body).data?.user?.email, "user@example.test");

      // Guest request WITH signed staging cookie (no Bearer) passes gate & reaches query/rpc/payment handlers as anon
      // (Using restricted table/RPC or missing body validates route execution BEFORE any DB socket is opened)
      const rGuestQueryViaCookie = await httpRequest(stagingBaseUrl, "/api/staging/query", {
        method: "POST",
        headers: { Cookie: stagingCookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ table: "email_logs", action: "select" })
      });
      assert.equal(rGuestQueryViaCookie.status, 400, "Guest query via cookie must pass auth as anon and fail on disallowed table (400), not 401");
      assert.equal(JSON.parse(rGuestQueryViaCookie.body).error?.code, "42P01");

      // Guest request WITH browser-cached Basic Auth header (no Bearer) ALSO succeeds as anon (Basic stripped cleanly)
      const rGuestRpcViaBasic = await httpRequest(stagingBaseUrl, "/api/staging/rpc", {
        method: "POST",
        headers: { Authorization: goodBasic, "Content-Type": "application/json" },
        body: JSON.stringify({ fnName: "fulfill_course_enrollment_atomic", args: {} })
      });
      assert.equal(rGuestRpcViaBasic.status, 403, "Guest RPC via Basic must pass gate as anon and enforce RPC allowlist (403), not 401");

      const rGuestPaymentViaBasic = await httpRequest(stagingBaseUrl, "/api/payments/create-resource-order", {
        method: "POST",
        headers: { Authorization: goodBasic, "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      assert.equal(rGuestPaymentViaBasic.status, 400, "Guest payment endpoint with Basic gate header must NOT fail with 401 JWT error");
      assert.match(rGuestPaymentViaBasic.body, /resourceId/i);

      // Invalid Bearer token WITH valid staging cookie MUST STILL BE REJECTED with 401 across every endpoint
      const rInvalidBearerQuery = await httpRequest(stagingBaseUrl, "/api/staging/query", {
        method: "POST",
        headers: {
          Cookie: stagingCookiePair,
          Authorization: "Bearer invalid.jwt.token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ table: "courses", action: "select" })
      });
      assert.equal(rInvalidBearerQuery.status, 401);
      assert.equal(JSON.parse(rInvalidBearerQuery.body).error?.code, "PGRST301");

      const rInvalidBearerRpc = await httpRequest(stagingBaseUrl, "/api/staging/rpc", {
        method: "POST",
        headers: {
          Cookie: stagingCookiePair,
          Authorization: "Bearer invalid.jwt.token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ fnName: "is_admin", args: {} })
      });
      assert.equal(rInvalidBearerRpc.status, 401);
      assert.equal(JSON.parse(rInvalidBearerRpc.body).error?.code, "PGRST301");

      const rInvalidBearerPayment = await httpRequest(stagingBaseUrl, "/api/payments/create-resource-order", {
        method: "POST",
        headers: {
          Cookie: stagingCookiePair,
          Authorization: "Bearer invalid.jwt.token",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({})
      });
      assert.equal(rInvalidBearerPayment.status, 401);
      assert.equal(JSON.parse(rInvalidBearerPayment.body).code, "INVALID_OR_EXPIRED_AUTH");

      // Direct unit check on extractOptionalBearerAuthHeader helper
      assert.equal(extractOptionalBearerAuthHeader("Basic abc123", { APP_ENV: "staging" }).present, false);
      assert.equal(extractOptionalBearerAuthHeader("Bearer bad.token", { APP_ENV: "staging" }).present, true);
      assert.equal(extractOptionalBearerAuthHeader("Basic abc123", { NODE_ENV: "production" }).present, true);
      pass("Guest requests, authenticated Bearer JWT requests, and invalid Bearer rejections all behave securely behind staging access cookie");

      // 3.6 Access Token & IP Allowlist checks
      process.env.STAGING_ACCESS_TOKEN = "staging_access_token_0123456789abcdef";
      const rTokenOk = await httpRequest(stagingBaseUrl, "/", {
        headers: { "X-Staging-Access-Token": "staging_access_token_0123456789abcdef" }
      });
      assert.equal(rTokenOk.status, 200);

      process.env.STAGING_ALLOWED_IPS = "198.51.100.42";
      const rIpBlocked = await httpRequest(stagingBaseUrl, "/", {
        headers: { Cookie: stagingCookiePair }
      });
      assert.equal(rIpBlocked.status, 403);
      assert.equal(JSON.parse(rIpBlocked.body).code, "STAGING_IP_FORBIDDEN");
      delete process.env.STAGING_ALLOWED_IPS;
      pass("X-Staging-Access-Token authentication and STAGING_ALLOWED_IPS enforcement verified");

      // 3.7 Razorpay Webhook bypasses Basic Auth gate while keeping strict HMAC verification
      const rWebhookNoSig = await httpRequest(stagingBaseUrl, "/api/payments/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "payment.captured" })
      });
      assert.equal(rWebhookNoSig.status, 400, "Webhook without signature must reach handler and be rejected with 400 (not 401 Basic Auth)");
      assert.match(rWebhookNoSig.body, /signature/i);
      pass("/api/payments/webhook bypasses staging Basic Auth gate and enforces strict HMAC signature check");

      // 3.8 Public signup disabled by default + rate limiting on signup & login
      resetStagingAuthRateLimits();
      process.env.STAGING_AUTH_SIGNUP_MAX_ATTEMPTS = "3";
      process.env.STAGING_AUTH_LOGIN_MAX_ATTEMPTS = "3";
      process.env.STAGING_AUTH_RATE_WINDOW_MS = "60000";

      for (let i = 1; i <= 3; i++) {
        const rSignup = await httpRequest(stagingBaseUrl, "/api/staging/auth/signup", {
          method: "POST",
          headers: {
            Cookie: stagingCookiePair,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ email: `tester${i}@example.test`, password: "Password123!" })
        });
        assert.equal(rSignup.status, 403, `Signup attempt ${i} must be rejected with 403 STAGING_SIGNUP_DISABLED`);
        assert.equal(JSON.parse(rSignup.body).error?.code, "STAGING_SIGNUP_DISABLED");
      }
      const rSignupLimited = await httpRequest(stagingBaseUrl, "/api/staging/auth/signup", {
        method: "POST",
        headers: {
          Cookie: stagingCookiePair,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ email: "tester4@example.test", password: "Password123!" })
      });
      assert.equal(rSignupLimited.status, 429, "4th signup attempt must trigger HTTP 429 rate limit");
      assert.ok(Number(rSignupLimited.headers["retry-after"]) >= 1);
      pass("/api/staging/auth/signup is disabled by default (403) and rate-limited (429 + Retry-After)");

      // Login rate limiting (empty password returns 400 before pool.connect(), so ZERO DB connections occur)
      for (let i = 1; i <= 3; i++) {
        const rLogin = await httpRequest(stagingBaseUrl, "/api/staging/auth/login", {
          method: "POST",
          headers: {
            Cookie: stagingCookiePair,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ email: "victim@example.test", password: "" })
        });
        assert.equal(rLogin.status, 400, `Login attempt ${i} rejected with 400 before any DB call`);
      }
      const rLoginLimited = await httpRequest(stagingBaseUrl, "/api/staging/auth/login", {
        method: "POST",
        headers: {
          Cookie: stagingCookiePair,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ email: "victim@example.test", password: "" })
      });
      assert.equal(rLoginLimited.status, 429, "4th login attempt must trigger HTTP 429 rate limit");
      assert.ok(Number(rLoginLimited.headers["retry-after"]) >= 1);
      assert.equal(JSON.parse(rLoginLimited.body).error?.code, "RATE_LIMIT_EXCEEDED");
      pass("/api/staging/auth/login enforces sliding-window rate limiting (429 + Retry-After)");

      // 3.9 Admin-only staging email sink inspection endpoint (/api/staging/emails) via signed cookie + Bearer JWT
      clearStagingEmailSink();
      const savedDummyDbUrl = process.env.STAGING_DATABASE_URL;
      delete process.env.STAGING_DATABASE_URL;
      await closeSharedStagingPool();
      process.env.APP_URL = "https://staging.digitalmuid.example";
      await sendWelcomeRegistrationEmail({ to: "inspect@example.test", customerName: "Inspect Me" });
      process.env.STAGING_DATABASE_URL = savedDummyDbUrl;

      const rEmailsNoJwt = await httpRequest(stagingBaseUrl, "/api/staging/emails", {
        headers: { Cookie: stagingCookiePair }
      });
      assert.equal(rEmailsNoJwt.status, 401);

      const rEmailsBasicOnly = await httpRequest(stagingBaseUrl, "/api/staging/emails", {
        headers: { Authorization: goodBasic }
      });
      assert.equal(rEmailsBasicOnly.status, 401, "Basic gate auth alone must NOT authorize /api/staging/emails");

      const rEmailsNonAdmin = await httpRequest(stagingBaseUrl, "/api/staging/emails", {
        headers: {
          Cookie: stagingCookiePair,
          Authorization: `Bearer ${studentJwt}`
        }
      });
      assert.equal(rEmailsNonAdmin.status, 403);

      const rEmailsAdmin = await httpRequest(stagingBaseUrl, "/api/staging/emails", {
        headers: {
          Cookie: stagingCookiePair,
          Authorization: `Bearer ${adminJwt}`
        }
      });
      assert.equal(rEmailsAdmin.status, 200);
      const emailListPayload = JSON.parse(rEmailsAdmin.body);
      assert.equal(emailListPayload.count, 1);
      assert.deepEqual(emailListPayload.emails[0].to, ["inspect@example.test"]);
      pass("GET /api/staging/emails works with signed staging cookie + admin Bearer JWT and rejects non-admin/missing Bearer");

      // 3.10 Health endpoint reports stagingEmailSinkActive
      const rHealth = await httpRequest(stagingBaseUrl, "/api/health");
      assert.ok([200, 503].includes(rHealth.status));
      const healthBody = JSON.parse(rHealth.body);
      assert.equal(healthBody.gateway.stagingEmailSinkActive, true);
      assert.equal(healthBody.gateway.emailConfigured, false);
      pass("/api/health reports stagingEmailSinkActive=true and emailConfigured=false in staging");
    } finally {
      await closeSharedStagingPool();
      await new Promise<void>((resolve) => stagingServer.close(() => resolve()));
    }

    // 3.11 Verify production mode remains completely unchanged when staging is disabled
    restoreEnv();
    process.env.NODE_ENV = "production";
    const prodApp = await createApp({ isProduction: true, distDir: process.cwd() });
    const prodServer = await new Promise<http.Server>((resolve) => {
      const s = prodApp.listen(0, "127.0.0.1", () => resolve(s));
    });
    const prodAddr = prodServer.address() as any;
    const prodBaseUrl = `http://127.0.0.1:${prodAddr.port}`;

    try {
      const rProdHome = await httpRequest(prodBaseUrl, "/");
      assert.equal(rProdHome.status, 200, "Production home page must not be gated");
      assert.equal(rProdHome.headers["x-robots-tag"], undefined, "Production must not emit noindex X-Robots-Tag");
      assert.ok(rProdHome.body.includes('"APP_ENV":"production"'));
      assert.ok(rProdHome.body.includes('"DISABLE_ANALYTICS":false'));
      assert.ok(rProdHome.body.includes("GTM-M6GRBJX"), "Production GTM must remain untouched");

      const rProdStagingEmails = await httpRequest(prodBaseUrl, "/api/staging/emails");
      assert.equal(rProdStagingEmails.status, 404);
      const rProdStagingLogin = await httpRequest(prodBaseUrl, "/api/staging/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "a@b.com", password: "test" })
      });
      assert.equal(rProdStagingLogin.status, 404);
      pass("Production runtime behavior and Supabase path remain unchanged when STAGING_PG_ADAPTER is disabled");
    } finally {
      await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    }

    // =========================================================================
    // P0-4: DATABASE ROLE AND DDL SAFETY
    // =========================================================================
    console.log("\n=== SUITE 4: P0-4 DATABASE ROLE AND DDL SAFETY ===");

    const adapterSrc = fs.readFileSync(path.resolve(process.cwd(), "server/pgStagingAdapter.js"), "utf8");
    const adapterCodeWithoutComments = adapterSrc
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    assert.equal(adapterSrc.includes("ensureCallerRlsTableGrants"), false, "ensureCallerRlsTableGrants must be removed");
    assert.equal(adapterSrc.includes("revokeCallerRlsTableGrants"), false, "revokeCallerRlsTableGrants must be removed");
    assert.equal(/\bDROP\s+POLICY\b/i.test(adapterCodeWithoutComments), false, "No runtime DROP POLICY in pgStagingAdapter.js");
    assert.equal(/\bCREATE\s+POLICY\b/i.test(adapterCodeWithoutComments), false, "No runtime CREATE POLICY in pgStagingAdapter.js");
    assert.equal(/\bGRANT\s+(?:SELECT|INSERT|UPDATE|DELETE|ALL|USAGE|EXECUTE)\b/i.test(adapterCodeWithoutComments), false, "No runtime GRANT DDL in pgStagingAdapter.js");
    assert.equal(/\bREVOKE\s+(?:SELECT|INSERT|UPDATE|DELETE|ALL|USAGE|EXECUTE)\b/i.test(adapterCodeWithoutComments), false, "No runtime REVOKE DDL in pgStagingAdapter.js");
    pass("server/pgStagingAdapter.js contains ZERO runtime DROP POLICY, CREATE POLICY, GRANT, or REVOKE DDL");

    const bootstrapSqlPath = path.resolve(process.cwd(), "supabase/staging_bootstrap.sql");
    assert.equal(fs.existsSync(bootstrapSqlPath), true, "supabase/staging_bootstrap.sql must exist");
    const bootstrapSql = fs.readFileSync(bootstrapSqlPath, "utf8");
    assert.ok(bootstrapSql.includes("v_db <> 'digitalmuid_v43_isolated_test'"), "Bootstrap SQL must fail closed on wrong DB");
    assert.ok(bootstrapSql.includes("supabase_auth_admin"), "Bootstrap SQL must refuse Supabase-managed databases");
    assert.ok(bootstrapSql.includes("NOSUPERUSER"), "Bootstrap SQL must create non-superuser roles");
    assert.ok(bootstrapSql.includes("WHEN insufficient_privilege"), "Bootstrap SQL must handle non-superuser BYPASSRLS gracefully");
    assert.ok(bootstrapSql.includes("Staging Service Role Full Access"), "Bootstrap SQL must install service_role RLS policies for FORCE RLS tables");
    assert.ok(bootstrapSql.includes("REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated"), "Bootstrap SQL must revoke caller access on internal/service-role-only tables");
    assert.ok(bootstrapSql.includes("digitalmuid_staging_app"), "Bootstrap SQL must document dedicated NOINHERIT runtime app role");
    assert.ok(bootstrapSql.includes("GRANT SELECT, INSERT, UPDATE ON TABLE auth.users TO service_role"), "Bootstrap SQL must grant exact auth.users DML (no DELETE) to service_role");
    assert.equal(/\bGRANT\s+[\s\S]*?\bON\s+ALL\s+(?:TABLES|SEQUENCES|FUNCTIONS)\s+IN\s+SCHEMA\s+public\b/i.test(bootstrapSql), false, "Bootstrap SQL must not use broad GRANT ON ALL TABLES/SEQUENCES/FUNCTIONS");
    assert.ok(bootstrapSql.includes("pg_catalog.pg_has_role(current_user,"), "Bootstrap SQL must scope grants to objects owned by executing role");
    assert.ok(bootstrapSql.includes("d.deptype = 'e'"), "Bootstrap SQL must skip extension-owned objects");

    // Verify all 5 sensitive table restrictions are preserved in bootstrap SQL
    const internalBlockMatch = bootstrapSql.match(/v_internal_tables\s+CONSTANT\s+TEXT\[\]\s*:=\s*ARRAY\[([\s\S]*?)\];/);
    assert.ok(internalBlockMatch, "v_internal_tables array must exist");
    for (const srvOnlyTable of ["consultation_order_drafts", "consultation_reservations", "email_logs"]) {
      assert.ok(internalBlockMatch[1].includes(`'${srvOnlyTable}'`), `${srvOnlyTable} must be in v_internal_tables (service_role only)`);
      assert.equal(ALLOWED_PUBLIC_TABLES.has(srvOnlyTable), false, `${srvOnlyTable} must be removed from ALLOWED_PUBLIC_TABLES`);
    }
    assert.equal(ALLOWED_PUBLIC_TABLES.size, 28, "ALLOWED_PUBLIC_TABLES must contain exact 28 caller-accessible tables");
    assert.equal(ALLOWED_PUBLIC_TABLES.has("availability_rules"), true, "availability_rules must be in ALLOWED_PUBLIC_TABLES");
    assert.equal(ALLOWED_PUBLIC_TABLES.has("site_settings"), true, "site_settings must be in ALLOWED_PUBLIC_TABLES");

    const broadLoopMatch = bootstrapSql.match(/AND\s+c\.relname\s+NOT\s+IN\s*\(([\s\S]*?)\)/);
    assert.ok(broadLoopMatch, "Broad caller GRANT loop exclusion list must exist");
    for (const excludedTable of [
      "payments",
      "credit_notes",
      "consultation_order_drafts",
      "consultation_reservations",
      "email_logs",
      "availability_rules",
      "site_settings"
    ]) {
      assert.ok(broadLoopMatch[1].includes(`'${excludedTable}'`), `${excludedTable} must be excluded from broad caller GRANT loop`);
    }

    assert.match(
      bootstrapSql,
      /REVOKE ALL ON TABLE public\.payments FROM PUBLIC, anon, authenticated;\s*GRANT SELECT ON TABLE public\.payments TO authenticated;/,
      "public.payments must preserve authenticated SELECT only; anon no access"
    );
    assert.match(
      bootstrapSql,
      /REVOKE ALL ON TABLE public\.credit_notes FROM PUBLIC, anon, authenticated;\s*GRANT SELECT ON TABLE public\.credit_notes TO authenticated;/,
      "public.credit_notes must preserve authenticated SELECT only; anon no access"
    );
    pass("All 5 sensitive table permissions preserved in staging_bootstrap.sql & ALLOWED_PUBLIC_TABLES (no broad GRANT reversals)");

    // Verify non-superuser reconciliation in tests/postgres_fixture.sql
    const fixtureSql = fs.readFileSync(path.resolve(process.cwd(), "tests/postgres_fixture.sql"), "utf8");
    assert.ok(fixtureSql.includes("WHEN insufficient_privilege"), "postgres_fixture.sql must handle non-superuser BYPASSRLS fallback");
    assert.ok(fixtureSql.includes("Caller role \"%\" has unsafe BYPASSRLS=true"), "postgres_fixture.sql must still fail closed if anon/authenticated has BYPASSRLS");
    pass("tests/postgres_fixture.sql reconciled with non-superuser BYPASSRLS fallback while enforcing strict caller invariants");

    // Verify NOINHERIT compatibility logic offline using a mock pool (ZERO real DB connections)
    function createOfflineNoInheritMockPool(dbName = DESIGNATED_ISOLATED_DB_NAME) {
      const executedQueries: string[] = [];
      let inTx = false;
      let activeRole = "digitalmuid_staging_app";
      let rolledBack = false;
      let committed = false;

      const mockClient = {
        async query(sql: string) {
          const clean = String(sql).trim();
          executedQueries.push(clean);
          if (clean === "BEGIN") {
            inTx = true;
            return { rows: [] };
          }
          if (clean === "COMMIT") {
            committed = true;
            inTx = false;
            activeRole = "digitalmuid_staging_app";
            return { rows: [] };
          }
          if (clean === "ROLLBACK") {
            rolledBack = true;
            inTx = false;
            activeRole = "digitalmuid_staging_app";
            return { rows: [] };
          }
          if (clean.includes("SELECT current_database()")) {
            return { rows: [{ db: dbName }] };
          }
          if (clean === "SET LOCAL ROLE service_role") {
            assert.equal(inTx, true, "SET LOCAL ROLE must execute inside BEGIN transaction");
            activeRole = "service_role";
            return { rows: [] };
          }
          if (clean.includes("information_schema.columns")) {
            // Simulate PostgreSQL NOINHERIT behavior: 0 rows unless SET LOCAL ROLE service_role is active
            if (activeRole !== "service_role") {
              return { rows: [] };
            }
            return {
              rows: [
                { table_name: "courses", column_name: "curriculum", data_type: "jsonb", udt_name: "jsonb" },
                { table_name: "courses", column_name: "tags", data_type: "ARRAY", udt_name: "_text" }
              ]
            };
          }
          if (clean.includes("FROM auth.users WHERE id = $1")) {
            if (activeRole !== "service_role") {
              throw new Error("permission denied for table users");
            }
            return {
              rows: [
                {
                  id: "22222222-2222-4222-8222-222222222222",
                  email: "admin@example.test",
                  email_confirmed_at: "2026-12-01T00:00:00Z",
                  raw_user_meta_data: { full_name: "Admin" },
                  raw_app_meta_data: { role: "admin" },
                  created_at: "2026-12-01T00:00:00Z"
                }
              ]
            };
          }
          return { rows: [] };
        },
        release() {}
      };

      return {
        async connect() {
          return mockClient;
        },
        getStats: () => ({ executedQueries, committed, rolledBack })
      };
    }

    resetColumnTypeMetadataCache();
    const noInheritPool = createOfflineNoInheritMockPool();
    const colMap = await ensureColumnTypeMetadata(noInheritPool as any);
    assert.equal(colMap.get("courses.curriculum"), "JSONB");
    assert.equal(colMap.get("courses.tags"), "ARRAY");
    const colStats = noInheritPool.getStats();
    assert.equal(colStats.committed, true);
    assert.ok(colStats.executedQueries.includes("SELECT current_database() AS db"));
    assert.ok(colStats.executedQueries.includes("SET LOCAL ROLE service_role"));
    assert.ok(
      colStats.executedQueries.indexOf("SET LOCAL ROLE service_role") <
        colStats.executedQueries.findIndex((q) => q.includes("information_schema.columns")),
      "SET LOCAL ROLE service_role must run before information_schema.columns introspection"
    );

    const adminLookupPool = createOfflineNoInheritMockPool();
    const mockAdapter = createPgSupabaseAdapter(adminLookupPool as any, { roleMode: "service_role" });
    const lookedUp = await mockAdapter.auth.admin.getUserById("22222222-2222-4222-8222-222222222222");
    assert.equal(lookedUp.error, null);
    assert.equal(lookedUp.data?.user?.email, "admin@example.test");
    assert.equal(adminLookupPool.getStats().committed, true);

    // Wrong database name MUST fail closed and roll back inside runInServiceRoleTransaction
    const wrongDbPool = createOfflineNoInheritMockPool("postgres_production_wrong");
    await assert.rejects(
      () => runInServiceRoleTransaction(wrongDbPool as any, async () => "should_not_run"),
      /SAFETY REJECTED/
    );
    assert.equal(wrongDbPool.getStats().rolledBack, true);
    pass("NOINHERIT service_role transaction flow (ensureColumnTypeMetadata, auth.admin.getUserById, DB target guard) verified offline");

    const bootstrapDocPath = path.resolve(process.cwd(), "docs/STAGING_DATABASE_BOOTSTRAP.md");
    assert.equal(fs.existsSync(bootstrapDocPath), true, "docs/STAGING_DATABASE_BOOTSTRAP.md must exist");
    const bootstrapDoc = fs.readFileSync(bootstrapDocPath, "utf8");
    assert.ok(bootstrapDoc.includes("NOINHERIT"));
    assert.ok(bootstrapDoc.includes("PgBouncer"));
    assert.ok(bootstrapDoc.includes("SET LOCAL ROLE"));
    assert.ok(bootstrapDoc.includes("BYPASSRLS"));
    pass("docs/STAGING_DATABASE_BOOTSTRAP.md documents PostgreSQL roles, ownership prerequisites, and connection pooling mode");

    // 5. Production Isolation & Fail-Closed Gate Regression Tests (Round 83)
    {
      const { evaluateDevelopmentSafety, isProductionSupabaseUrl, isLiveRazorpayKey } = await import("../server/developmentSafetyGate.js");
      
      // Test 1: Production reference detection
      assert.equal(isProductionSupabaseUrl("https://kpuxtsworzkueyffjaaz.supabase.co"), true);
      assert.equal(isProductionSupabaseUrl("https://qgynzdemkzkenkmgbopc.supabase.co"), false);
      assert.equal(isProductionSupabaseUrl("https://unconfigured-project.supabase.co"), false);
      assert.equal(isProductionSupabaseUrl(""), false);
      assert.equal(isProductionSupabaseUrl("name:%20VITE_SUPABASE_URL%0AValue%3A%20https%3A//kpuxtsworzkueyffjaaz.supabase.co"), true);

      // Test 2: Live Razorpay key detection
      assert.equal(isLiveRazorpayKey("rzp_live_abcdef12345"), true);
      assert.equal(isLiveRazorpayKey("rzp_test_abcdef12345"), false);

      // Test 3: Dev + production Supabase URL blocked for mutations
      const devBlocked = assertSideEffectAllowed("database_mutation", {
        NODE_ENV: "development",
        VITE_SUPABASE_URL: "https://kpuxtsworzkueyffjaaz.supabase.co"
      });
      assert.equal(devBlocked.allowed, false);
      assert.equal(devBlocked.code, "PRODUCTION_MUTATION_FORBIDDEN_IN_NON_PROD");

      // Test 4: Missing or invalid URL fails closed for mutations
      const missingUrlCheck = assertSideEffectAllowed("database_mutation", {
        NODE_ENV: "development",
        VITE_SUPABASE_URL: ""
      });
      // Without production URL, default assertSideEffectAllowed allows unless FORCE_DEV_SAFETY
      const forcedMissingCheck = assertSideEffectAllowed("database_mutation", {
        NODE_ENV: "development",
        VITE_SUPABASE_URL: "",
        FORCE_DEV_SAFETY: "true"
      });
      assert.equal(forcedMissingCheck.allowed, false);

      // Test 5: Production runtime with correct production URL allows operations
      const prodAllowed = assertSideEffectAllowed("database_mutation", {
        NODE_ENV: "production",
        VITE_SUPABASE_URL: "https://kpuxtsworzkueyffjaaz.supabase.co"
      });
      assert.equal(prodAllowed.allowed, true);

      pass("Production isolation and fail-closed safety gate regression tests verified successfully");
    }

    console.log(`\n=================================================================`);
    console.log(`SUCCESS: ALL ${passed} OFFLINE P0 SECURITY HARDENING ASSERTIONS PASSED`);
    console.log(`(0 database connections, 0 SQL executions, 0 Resend calls, 0 live Razorpay calls)`);
    console.log(`=================================================================`);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
}

runAllTests().catch((err) => {
  console.error("\n❌ P0 SECURITY HARDENING TEST FAILED:", err);
  process.exit(1);
});
