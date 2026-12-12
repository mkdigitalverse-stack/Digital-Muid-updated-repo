/**
 * DIGITALMUID V4.3 — PHASE 1 VERIFICATION TEST SUITE
 *
 * Verifies:
 * 1. Production URL protection (preview *.run.app / ais-dev-* / ais-pre-* URLs never replace https://digitalmuid.in)
 * 2. Branded payment.failed Razorpay webhook email dispatch, verified sender, retry links, XSS escaping,
 *    staging sink routing, and strict duplicate/concurrent notification prevention (email_logs + lease lock)
 * 3. Removal of "Advisory & Strategy — Upcoming 1-on-1 Consultation" from StudentDashboardPage while
 *    preserving consultation pages, booking flows, routes, and activity feed.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

process.env.SKIP_SERVER_AUTOSTART = "1";
process.env.NODE_ENV = "test";
process.env.RAZORPAY_KEY_ID = "rzp_test_phase1_failed_mail";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_phase1_secret_998877";
process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_phase1_failed_mail_112233";
process.env.SUPABASE_URL = "http://127.0.0.1:54321";
process.env.VITE_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.offline_phase1_role";

import { handleRazorpayWebhook } from "../server/paymentWebhook.js";
import { setMockRazorpayClient } from "../server/razorpay.js";
import { setMockSupabaseServerClient } from "../server/supabaseServer.js";
import {
  resetEmailDedupCache,
  clearStagingEmailSink,
  getLatestStagingEmail
} from "../server/mailerService.js";
import {
  resolveAppBaseUrl,
  isPreviewAppHost
} from "../server/stagingSecurity.js";

const COURSE_UUID = "c1000000-0000-4000-8000-000000000101";
const USER_UUID = "a1000000-0000-4000-8000-000000000101";
const BUNDLE_UUID = "2d50e5e3-711d-4461-a70d-0ed54dd29f17";

function signWebhook(rawBody: string): string {
  return crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET!)
    .update(rawBody)
    .digest("hex");
}

function createHarness() {
  const rpcCalls: any[] = [];
  const state: Record<string, any[]> = {
    courses: [
      {
        id: COURSE_UUID,
        slug: "meta-ads-mastery",
        title: "Meta Ads Mastery Cohort",
        price: 1499,
        offer_price: 1,
        status: "published"
      }
    ],
    resources: [
      {
        id: BUNDLE_UUID,
        slug: "meta-ads-campaign-planner-bundle",
        title: "Meta Ads Campaign Planner Bundle",
        price: 499,
        status: "published"
      }
    ],
    payments: [],
    consultation_order_drafts: [],
    profiles: [{ id: USER_UUID, full_name: "Riya Kapoor" }],
    email_logs: []
  };

  function makeBuilder(table: string) {
    const filters: Array<{ col: string; val: any }> = [];
    const builder: any = {
      select() {
        return builder;
      },
      eq(col: string, val: any) {
        filters.push({ col, val });
        return builder;
      },
      maybeSingle: async () => {
        const rows = state[table] || [];
        const match = rows.find((r) => filters.every((f) => r[f.col] === f.val)) || null;
        return { data: match, error: null };
      },
      upsert: async (payload: any, opts?: any) => {
        const rows = state[table] || (state[table] = []);
        if (opts?.onConflict === "payment_id,template_type") {
          const idx = rows.findIndex(
            (r) => r.payment_id === payload.payment_id && r.template_type === payload.template_type
          );
          if (idx >= 0) {
            rows[idx] = { ...rows[idx], ...payload };
          } else {
            rows.push({ id: `log_${rows.length + 1}`, ...payload });
          }
        } else {
          rows.push({ id: `row_${rows.length + 1}`, ...payload });
        }
        return { data: payload, error: null };
      }
    };
    return builder;
  }

  const supabase = {
    auth: {
      admin: {
        async getUserById(uid: string) {
          if (uid === USER_UUID) {
            return {
              data: {
                user: {
                  id: USER_UUID,
                  email: "riya.student@example.com",
                  user_metadata: { full_name: "Riya Kapoor" }
                }
              },
              error: null
            };
          }
          return { data: { user: null }, error: null };
        }
      }
    },
    from(table: string) {
      return makeBuilder(table);
    },
    async rpc(fnName: string, args: any) {
      rpcCalls.push({ fnName, args });
      return { data: { success: true }, error: null };
    }
  };

  setMockSupabaseServerClient(supabase);
  setMockRazorpayClient({
    orders: {
      async fetch(id: string) {
        return { id, amount: 149900, currency: "INR", notes: {} };
      }
    },
    payments: {
      async fetch(id: string) {
        return { id, status: "failed" };
      }
    }
  });

  return { state, rpcCalls };
}

async function startWebhookTestServer() {
  const app = express();
  app.post(
    "/api/payments/webhook",
    express.raw({ type: "application/json" }),
    handleRazorpayWebhook
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

async function postSignedWebhook(
  baseUrl: string,
  payload: any,
  overrideSig?: string
): Promise<{ status: number; body: any }> {
  const raw = JSON.stringify(payload);
  const sig = overrideSig ?? signWebhook(raw);
  const res = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Razorpay-Signature": sig
    },
    body: raw
  });
  return { status: res.status, body: await res.json() };
}

let passed = 0;
let total = 0;

async function runTest(name: string, fn: () => Promise<void> | void) {
  total += 1;
  try {
    await fn();
    passed += 1;
    console.log(`PASS | ${name}`);
  } catch (err: any) {
    console.error(`FAIL | ${name}: ${err?.message || err}`);
    throw err;
  }
}

async function main() {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  const server = await startWebhookTestServer();

  try {
    await runTest("1. Production URL protection rejects preview Cloud Run / ais-dev / ais-pre hosts in non-staging", () => {
      assert.equal(isPreviewAppHost("ais-dev-abc123.asia-southeast1.run.app"), true);
      assert.equal(isPreviewAppHost("ais-pre-xyz987.a.run.app"), true);
      assert.equal(isPreviewAppHost("digitalmuid.in"), false);

      assert.equal(
        resolveAppBaseUrl({
          NODE_ENV: "production",
          APP_URL: "https://ais-dev-uqpte6ssshljw2b6whgzbc-780622117595.asia-southeast1.run.app"
        }),
        "https://digitalmuid.in"
      );
      assert.equal(
        resolveAppBaseUrl({
          NODE_ENV: "production",
          APP_URL: "https://ais-pre-prodpreview.a.run.app"
        }),
        "https://digitalmuid.in"
      );
      assert.equal(
        resolveAppBaseUrl({
          NODE_ENV: "production",
          APP_URL: "https://evil-clone.example.com"
        }),
        "https://digitalmuid.in"
      );
      assert.equal(
        resolveAppBaseUrl({
          NODE_ENV: "production",
          APP_URL: "https://digitalmuid.in"
        }),
        "https://digitalmuid.in"
      );
      assert.equal(
        resolveAppBaseUrl({
          NODE_ENV: "production",
          APP_ENV: "staging",
          APP_URL: "https://staging.digitalmuid.example"
        }),
        "https://staging.digitalmuid.example"
      );
    });

    await runTest("2. Invalid signature on payment.failed is rejected (HTTP 400, 0 emails, 0 RPCs)", async () => {
      const harness = createHarness();
      resetEmailDedupCache();
      let resendCalls = 0;
      process.env.RESEND_API_KEY = "re_test_mock_phase1";
      globalThis.fetch = (async (url: any, init?: any) => {
        if (String(url).includes("api.resend.com")) {
          resendCalls += 1;
          return new Response(JSON.stringify({ id: "msg_unexpected" }), { status: 200 });
        }
        return originalFetch(url, init);
      }) as typeof fetch;

      try {
        const res = await postSignedWebhook(
          server.baseUrl,
          {
            event: "payment.failed",
            payload: {
              payment: {
                entity: {
                  id: "pay_bad_sig_01",
                  order_id: "order_bad_sig_01",
                  amount: 149900,
                  currency: "INR",
                  status: "failed",
                  email: "attacker@example.com"
                }
              }
            }
          },
          "00".repeat(32)
        );
        assert.equal(res.status, 400);
        assert.equal(resendCalls, 0);
        assert.equal(harness.rpcCalls.length, 0);
      } finally {
        globalThis.fetch = originalFetch;
        delete process.env.RESEND_API_KEY;
      }
    });

    await runTest("3. Valid payment.failed sends branded email with verified sender, production retry link, support contact & 0 RPCs, and prevents duplicates", async () => {
      const harness = createHarness();
      resetEmailDedupCache();
      const sentPayloads: any[] = [];

      process.env.RESEND_API_KEY = "re_test_mock_phase1_send";
      // Inject a preview URL to verify email retry links NEVER leak preview URLs in non-staging
      process.env.APP_URL = "https://ais-dev-preview.asia-southeast1.run.app";

      globalThis.fetch = (async (url: any, init?: any) => {
        if (String(url).includes("api.resend.com")) {
          const parsed = JSON.parse(String(init?.body || "{}"));
          sentPayloads.push(parsed);
          return new Response(JSON.stringify({ id: `msg_failed_${sentPayloads.length}` }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return originalFetch(url, init);
      }) as typeof fetch;

      try {
        const webhookBody = {
          event: "payment.failed",
          payload: {
            payment: {
              entity: {
                id: "pay_failed_course_001",
                order_id: "order_failed_course_001",
                amount: 149900,
                currency: "INR",
                status: "failed",
                error_description: "Bank authentication timed out",
                notes: {
                  itemType: "course",
                  courseId: COURSE_UUID,
                  userId: USER_UUID
                }
              }
            }
          }
        };

        const res1 = await postSignedWebhook(server.baseUrl, webhookBody);
        assert.equal(res1.status, 200);
        assert.equal(res1.body.acknowledged, true);
        assert.equal(res1.body.fulfilled, false);
        assert.equal(res1.body.emailDelivered, true);
        assert.equal(harness.rpcCalls.length, 0);
        assert.equal(sentPayloads.length, 1);

        const mail = sentPayloads[0];
        assert.equal(mail.from, "DigitalMuid Support <support@digitalmuid.in>");
        assert.deepEqual(mail.to, ["riya.student@example.com"]);
        assert.ok(mail.html.includes("DIGITAL") && mail.html.includes("MUID"));
        assert.ok(mail.html.includes("Payment Failed"));
        assert.ok(mail.html.includes("Meta Ads Mastery Cohort"));
        assert.ok(mail.html.includes("1,499 INR"));
        assert.ok(mail.html.includes("pay_failed_course_001"));
        assert.ok(mail.html.includes("Bank authentication timed out"));
        assert.ok(mail.html.includes("https://digitalmuid.in/learn/meta-ads-mastery"));
        assert.equal(mail.html.includes("ais-dev-preview"), false, "Preview URL must never leak into email CTA");
        assert.ok(mail.html.includes("support@digitalmuid.in"));

        // Verify email_logs recorded sent status
        assert.equal(harness.state.email_logs.length, 1);
        assert.equal(harness.state.email_logs[0].template_type, "payment_failed");
        assert.equal(harness.state.email_logs[0].status, "sent");

        // Replay identical webhook: must send 0 duplicate emails
        const resReplay = await postSignedWebhook(server.baseUrl, webhookBody);
        assert.equal(resReplay.status, 200);
        assert.equal(resReplay.body.duplicatePrevented, true);
        assert.equal(sentPayloads.length, 1, "Replayed webhook must not send duplicate email");
      } finally {
        globalThis.fetch = originalFetch;
        delete process.env.RESEND_API_KEY;
        process.env.APP_URL = originalEnv.APP_URL;
      }
    });

    await runTest("4. Concurrent duplicate payment.failed webhooks dispatch only 1 email + resource bundle XSS sanitization", async () => {
      createHarness();
      resetEmailDedupCache();
      let sentCount = 0;
      let lastHtml = "";

      process.env.RESEND_API_KEY = "re_test_mock_phase1_concurrent";
      globalThis.fetch = (async (url: any, init?: any) => {
        if (String(url).includes("api.resend.com")) {
          // Small delay to overlap concurrent dispatches
          await new Promise((r) => setTimeout(r, 35));
          const parsed = JSON.parse(String(init?.body || "{}"));
          sentCount += 1;
          lastHtml = parsed.html;
          return new Response(JSON.stringify({ id: `msg_conc_${sentCount}` }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return originalFetch(url, init);
      }) as typeof fetch;

      try {
        const concurrentBody = {
          event: "payment.failed",
          payload: {
            payment: {
              entity: {
                id: "pay_failed_conc_002",
                order_id: "order_failed_conc_002",
                amount: 49900,
                currency: "INR",
                status: "failed",
                email: "bundle.buyer@example.com",
                error_description: "Declined <script>alert(1)</script>",
                notes: {
                  itemType: "resource",
                  resourceId: BUNDLE_UUID,
                  customerName: "<img src=x onerror=alert(2)>Ananya"
                }
              }
            }
          }
        };

        const [r1, r2] = await Promise.all([
          postSignedWebhook(server.baseUrl, concurrentBody),
          postSignedWebhook(server.baseUrl, concurrentBody)
        ]);

        assert.equal(r1.status, 200);
        assert.equal(r2.status, 200);
        assert.equal(sentCount, 1, "Concurrent duplicate payment.failed webhooks must send exactly 1 email");
        assert.ok(lastHtml.includes("https://digitalmuid.in/resources/bundle/meta-ads-campaign-planner-bundle"));
        assert.equal(lastHtml.includes("<script>"), false, "Script tag must be HTML-escaped");
        assert.equal(lastHtml.includes("<img src=x"), false, "HTML attributes must be escaped");
      } finally {
        globalThis.fetch = originalFetch;
        delete process.env.RESEND_API_KEY;
      }
    });

    await runTest("5. Already-fulfilled order skips payment.failed email & missing email fails gracefully without inventing email", async () => {
      const harness = createHarness();
      resetEmailDedupCache();
      let sentCount = 0;

      harness.state.payments.push({
        id: "pay_db_1",
        razorpay_order_id: "order_already_paid_003",
        status: "captured"
      });

      process.env.RESEND_API_KEY = "re_test_mock_phase1_skip";
      globalThis.fetch = (async (url: any, init?: any) => {
        if (String(url).includes("api.resend.com")) {
          sentCount += 1;
          return new Response(JSON.stringify({ id: "msg_should_not_send" }), { status: 200 });
        }
        return originalFetch(url, init);
      }) as typeof fetch;

      try {
        const resFulfilled = await postSignedWebhook(server.baseUrl, {
          event: "payment.failed",
          payload: {
            payment: {
              entity: {
                id: "pay_failed_old_003",
                order_id: "order_already_paid_003",
                amount: 149900,
                currency: "INR",
                status: "failed",
                email: "paid.user@example.com"
              }
            }
          }
        });
        assert.equal(resFulfilled.status, 200);
        assert.equal(resFulfilled.body.code, "ORDER_ALREADY_FULFILLED");
        assert.equal(sentCount, 0);

        const resNoEmail = await postSignedWebhook(server.baseUrl, {
          event: "payment.failed",
          payload: {
            payment: {
              entity: {
                id: "pay_failed_noemail_004",
                order_id: "order_failed_noemail_004",
                amount: 149900,
                currency: "INR",
                status: "failed"
              }
            }
          }
        });
        assert.equal(resNoEmail.status, 200);
        assert.equal(resNoEmail.body.code, "MISSING_CUSTOMER_EMAIL");
        assert.equal(resNoEmail.body.emailSkipped, true);
        assert.equal(sentCount, 0);
      } finally {
        globalThis.fetch = originalFetch;
        delete process.env.RESEND_API_KEY;
      }
    });

    await runTest("6. Staging isolation routes payment.failed email to staging sink using staging APP_URL with 0 Resend HTTP calls", async () => {
      createHarness();
      resetEmailDedupCache();
      clearStagingEmailSink();
      let resendCalls = 0;

      process.env.APP_ENV = "staging";
      process.env.APP_URL = "https://staging.digitalmuid.example";
      process.env.RESEND_API_KEY = "re_live_blocked_in_staging";
      globalThis.fetch = (async (url: any, init?: any) => {
        if (String(url).includes("api.resend.com")) {
          resendCalls += 1;
          throw new Error("Resend must never be called in staging!");
        }
        return originalFetch(url, init);
      }) as typeof fetch;

      try {
        const res = await postSignedWebhook(server.baseUrl, {
          event: "payment.failed",
          payload: {
            payment: {
              entity: {
                id: "pay_failed_staging_005",
                order_id: "order_failed_staging_005",
                amount: 100,
                currency: "INR",
                status: "failed",
                email: "staging.student@example.test",
                notes: {
                  itemType: "course",
                  courseId: COURSE_UUID
                }
              }
            }
          }
        });

        assert.equal(res.status, 200);
        assert.equal(res.body.emailDelivered, true);
        assert.equal(resendCalls, 0);

        const captured = getLatestStagingEmail();
        assert.ok(captured);
        assert.equal(captured.templateType, "payment_failed");
        assert.ok(captured.html.includes("https://staging.digitalmuid.example/learn/meta-ads-mastery"));
        assert.equal(captured.html.includes("https://digitalmuid.in"), false);
      } finally {
        globalThis.fetch = originalFetch;
        delete process.env.APP_ENV;
        delete process.env.RESEND_API_KEY;
        process.env.APP_URL = originalEnv.APP_URL;
        clearStagingEmailSink();
      }
    });

    await runTest("7. StudentDashboardPage removes Advisory & Strategy upcoming consultation promo while preserving Consultation pages & routes", () => {
      const dashboardSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/pages/StudentDashboardPage.tsx"),
        "utf8"
      );
      const appSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/App.tsx"),
        "utf8"
      );
      const consultationPageExists = fs.existsSync(
        path.resolve(process.cwd(), "src/pages/ConsultationPage.tsx")
      );
      const myConsultationsExists = fs.existsSync(
        path.resolve(process.cwd(), "src/pages/MyConsultationsPage.tsx")
      );

      assert.equal(dashboardSrc.includes("Advisory & Strategy"), false);
      assert.equal(dashboardSrc.includes("Upcoming 1-on-1 Consultation"), false);
      assert.equal(dashboardSrc.includes("nextUpcomingConsultation"), false);
      // Preserved dashboard activity feed consultation filter & booking pages
      assert.equal(dashboardSrc.includes("Consultations ({feedCounts.consultations})"), true);
      assert.equal(consultationPageExists, true);
      assert.equal(myConsultationsExists, true);
      assert.equal(appSrc.includes("/business-growth-consultation"), true);
      assert.equal(appSrc.includes("/my-consultations"), true);
    });
  } finally {
    await server.close();
    clearStagingEmailSink();
    resetEmailDedupCache();
  }

  console.log(`\n=== SUMMARY: ${passed}/${total} PASSED ===`);
  if (passed !== total) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
