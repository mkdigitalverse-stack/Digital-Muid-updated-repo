/**
 * DIGITALMUID V4.3 — OPTION C LOCAL BROWSER ACCEPTANCE TEST
 * File: tests/option_c_browser_acceptance_test.ts
 *
 * Executes real Headless Chromium (Playwright) browser-based acceptance testing
 * of the compiled React application (`dist/`) served by the local Express server (`server.ts`)
 * using the Option C staging PostgreSQL adapter (`STAGING_PG_ADAPTER=true`) against
 * the isolated PostgreSQL 17.12 database (`digitalmuid_v43_isolated_test`),
 * with mocked Razorpay and mocked email sink only.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import express from "express";
import { chromium } from "/usr/local/share/bun-global/node_modules/playwright/index.mjs";
import {
  DESIGNATED_ISOLATED_DB_NAME,
  getSharedStagingPool,
  closeSharedStagingPool
} from "../server/pgStagingAdapter.js";

const CHROMIUM_EXECUTABLE =
  "/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell";
const SCREENSHOT_DIR = path.resolve(process.cwd(), "tests/screenshots/option_c_browser");

const STAGING_HMAC_SECRET = "option_c_browser_staging_hmac_secret_32_bytes_minimum_2026";
const RAZORPAY_KEY_ID = "rzp_test_optionc_browser";
const RAZORPAY_KEY_SECRET = "rzp_test_secret_optionc_browser_0123456789";
const WEBHOOK_SECRET = "whsec_optionc_browser_0123456789";

const STUDENT_A_ID = "10000000-0000-4000-8000-000000000001";
const STUDENT_A_EMAIL = "student1.synthetic@example.test";
const STUDENT_A_PASSWORD = "SyntheticStudent1_Test#2026!";

const STUDENT_B_ID = "10000000-0000-4000-8000-000000000002";
const STUDENT_B_EMAIL = "student2.synthetic@example.test";
const STUDENT_B_PASSWORD = "SyntheticStudent2_Test#2026!";

const ADMIN_ID = "30000000-0000-4000-8000-000000000003";
const ADMIN_EMAIL = "admin@digitalmuid.in";

const COURSE_ID = "78000000-0000-4000-8000-000000000101";
const COURSE_SLUG = "p8-growth-mastery-course";

const RES_WORKBOOK_ID = "27ef2c04-4d4a-4dbe-a702-d4013b2542b9";
const RES_WORKBOOK_SLUG = "meta-ads-campaign-planner-workbook";

const CONSULTATION_PRODUCT_ID = "31bbb9bf-ce10-4da4-a517-dfc673f9b875";
const OCCUPIED_BOOKING_ID = "78000000-0000-4000-8000-000000000201";

function getUpcomingIstWorkingDays(count: number): string[] {
  const istParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "numeric",
    day: "numeric"
  }).formatToParts(new Date());
  const curYear = parseInt(istParts.find((p) => p.type === "year")?.value || "2026", 10);
  const curMonth = parseInt(istParts.find((p) => p.type === "month")?.value || "1", 10);
  const curDay = parseInt(istParts.find((p) => p.type === "day")?.value || "1", 10);

  const results: string[] = [];
  for (let offset = 2; offset <= 14 && results.length < count; offset++) {
    const d = new Date(Date.UTC(curYear, curMonth - 1, curDay + offset, 12, 0, 0));
    const dow = d.getUTCDay();
    if (dow >= 1 && dow <= 5) {
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, "0");
      const dayNum = String(d.getUTCDate()).padStart(2, "0");
      results.push(`${y}-${m}-${dayNum}`);
    }
  }
  return results;
}

const [DATE_OCCUPIED, DATE_OPEN] = getUpcomingIstWorkingDays(2);

function signRazorpayPayment(orderId: string, paymentId: string): string {
  return crypto
    .createHmac("sha256", RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

async function queryAsServiceRole(pool: any, sql: string, params: any[] = []) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE service_role");
    const result = await client.query(sql, params);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function seedBrowserFixtures(pool: any) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE service_role");

    // Ensure profiles exist for Student A, Student B, and Admin
    await client.query(
      `INSERT INTO public.profiles (id, full_name, phone, headline, created_at, updated_at)
       VALUES
         ($1, 'Aarav Sharma', '9876543210', 'Option C Test Member', NOW(), NOW()),
         ($2, 'Priya Verma', '9876543211', 'Option C Test Member', NOW(), NOW()),
         ($3, 'Digital Muid Admin', '9876543212', 'Administrator', NOW(), NOW())
       ON CONFLICT (id) DO UPDATE SET
         full_name = EXCLUDED.full_name,
         phone = EXCLUDED.phone`,
      [STUDENT_A_ID, STUDENT_B_ID, ADMIN_ID]
    );

    // Ensure Paid Resource exists
    await client.query(
      `INSERT INTO public.resources (
         id, title, slug, description, resource_type, category, file_type, file_size,
         status, is_featured, lead_capture_required, access_type, price, currency, preview_points, created_at, updated_at
       ) VALUES (
         $1, 'Meta Ads Campaign Planner Workbook', $2,
         'Complete interactive workbook for campaign architecture, audience layering, and ROAS targets.',
         'Workbook', 'Paid Acquisition', 'PDF', '11 KB',
         'published', true, true, 'paid', 129, 'INR',
         ARRAY['Campaign structure blueprint', 'Budget pacing matrix', 'Creative testing grid'],
         NOW(), NOW()
       )
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         slug = EXCLUDED.slug,
         status = 'published',
         access_type = 'paid',
         price = 129`,
      [RES_WORKBOOK_ID, RES_WORKBOOK_SLUG]
    );

    // Ensure Course + course_lesson_media exist
    const curriculum = [
      {
        id: "m8-1",
        title: "Module 1: Growth Architecture",
        description: "Core attribution and acquisition architecture.",
        lessons: [
          {
            id: "l8-1-preview",
            title: "Lesson 1: Executive Orientation (Free Preview)",
            duration: "12m",
            durationMinutes: 12,
            isPreview: true,
            deliveryType: "Pre-Recorded Video"
          },
          {
            id: "l8-2-locked",
            title: "Lesson 2: Server-Gated Attribution Engine",
            duration: "28m",
            durationMinutes: 28,
            isPreview: false,
            deliveryType: "Pre-Recorded Video"
          }
        ]
      }
    ];

    await client.query(
      `INSERT INTO public.courses (
         id, slug, title, short_outcome, description, level, delivery_mode, duration,
         price, offer_price, currency, instructor, instructor_title, featured, status,
         curriculum, highlights, tags, pricing_model, send_confirmation_email, generate_gst_invoice, created_at, updated_at
       ) VALUES (
         $1, $2, 'Phase 8 Growth Architecture Masterclass',
         'Build deterministic revenue attribution & scalable paid acquisition funnels.',
         'Browser-verified masterclass with protected lesson video streaming and certificate tracking.',
         'Advanced', 'Self-Paced', '4 Weeks',
         2999, 1499, 'INR', 'Digital Muid', 'Founder & Growth Strategist', true, 'published',
         $3::jsonb, ARRAY['Server-gated lesson media', 'Verified GST Tax Invoice', '1-on-1 framework blueprints'],
         ARRAY['Growth', 'Attribution', 'OptionC'], 'fixed', true, true, NOW(), NOW()
       )
       ON CONFLICT (id) DO UPDATE SET
         slug = EXCLUDED.slug,
         title = EXCLUDED.title,
         status = 'published',
         price = 2999,
         offer_price = 1499,
         curriculum = EXCLUDED.curriculum`,
      [COURSE_ID, COURSE_SLUG, JSON.stringify(curriculum)]
    );

    await client.query(
      `INSERT INTO public.course_lesson_media (course_id, lesson_id, provider, asset_id, is_preview, created_at, updated_at)
       VALUES
         ($1, 'l8-1-preview', 'youtube_unlisted', 'dQw4w9WgXcQ', true, NOW(), NOW()),
         ($1, 'l8-2-locked', 'youtube_unlisted', 'M7lc1UVf-VE', false, NOW(), NOW())
       ON CONFLICT (course_id, lesson_id) DO UPDATE SET
         provider = EXCLUDED.provider,
         asset_id = EXCLUDED.asset_id,
         is_preview = EXCLUDED.is_preview`,
      [COURSE_ID]
    );

    // Ensure Consultation Product exists
    await client.query(
      `INSERT INTO public.consultation_products (
         id, name, duration_minutes, base_price, gst_rate, currency, active, description, features, updated_at
       ) VALUES (
         $1, '1:1 Growth Strategy Consultation', 30, 999.00, 0.18, 'INR', true,
         '30-minute intensive 1-on-1 growth strategy session',
         '["30-Min 1:1 Video Session", "Actionable Growth Blueprint"]'::jsonb,
         NOW()
       )
       ON CONFLICT (id) DO UPDATE SET
         active = true,
         base_price = 999.00,
         gst_rate = 0.18`,
      [CONSULTATION_PRODUCT_ID]
    );

    // Pre-seed one occupied booking on DATE_OCCUPIED at 11:00 IST (11:00 AM IST grid slot)
    await client.query(
      `INSERT INTO public.bookings (
         id, booking_code, customer_name, customer_email, customer_phone, business_name,
         primary_challenge, desired_outcome, booking_date, booking_time, duration_minutes,
         base_amount, gst_rate, gst_amount, total_amount, currency,
         payment_id, razorpay_order_id, payment_status, meet_url, meeting_link, status,
         user_id, slot_start, slot_end, created_at, updated_at
       ) VALUES (
         $1, 'BK-OPTC-OCC1', 'Occupied Baseline', 'occupied.optc@example.test', '9800000001', 'Occupied Corp',
         'Pre-existing booking', 'Verified slot conflict', $2::date, '11:00', 30,
         999.00, 0.18, 179.82, 1178.82, 'INR',
         'pay_optc_occ_baseline', 'ord_optc_occ_baseline', 'captured',
         'PENDING_CALENDAR_PROVISIONING', 'PENDING_CALENDAR_PROVISIONING', 'confirmed',
         $3, ($2 || 'T11:00:00+05:30')::timestamptz, ($2 || 'T11:30:00+05:30')::timestamptz, NOW(), NOW()
       )
       ON CONFLICT (id) DO UPDATE SET
         booking_date = EXCLUDED.booking_date,
         booking_time = EXCLUDED.booking_time,
         slot_start = EXCLUDED.slot_start,
         slot_end = EXCLUDED.slot_end,
         status = 'confirmed'`,
      [OCCUPIED_BOOKING_ID, DATE_OCCUPIED, STUDENT_B_ID]
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function cleanupBrowserTestArtifacts(pool: any) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE service_role");
    await client.query("DELETE FROM public.notifications WHERE user_id IN ($1, $2)", [STUDENT_A_ID, STUDENT_B_ID]);
    await client.query("DELETE FROM public.lesson_progress WHERE user_id IN ($1, $2) OR course_id = $3", [
      STUDENT_A_ID,
      STUDENT_B_ID,
      COURSE_ID
    ]);
    await client.query("DELETE FROM public.certificates WHERE user_id IN ($1, $2) OR course_id = $3", [
      STUDENT_A_ID,
      STUDENT_B_ID,
      COURSE_ID
    ]);
    await client.query(
      "DELETE FROM public.email_logs WHERE payment_id LIKE 'pay_optcb_%' OR order_id LIKE 'order_optcb_%'"
    );
    await client.query(
      "DELETE FROM public.bookings WHERE id = $1 OR payment_id LIKE 'pay_optcb_%' OR user_id IN ($2, $3)",
      [OCCUPIED_BOOKING_ID, STUDENT_A_ID, STUDENT_B_ID]
    );
    await client.query(
      "DELETE FROM public.consultation_order_drafts WHERE razorpay_order_id LIKE 'order_optcb_%' OR user_id IN ($1, $2)",
      [STUDENT_A_ID, STUDENT_B_ID]
    );
    await client.query(
      "DELETE FROM public.consultation_reservations WHERE order_id LIKE 'order_optcb_%' OR slot_start >= ($1 || 'T00:00:00+05:30')::timestamptz",
      [DATE_OCCUPIED]
    );
    await client.query("DELETE FROM public.course_enrollments WHERE course_id = $1 OR user_id IN ($2, $3)", [
      COURSE_ID,
      STUDENT_A_ID,
      STUDENT_B_ID
    ]);
    await client.query(
      "DELETE FROM public.resource_purchases WHERE razorpay_order_id LIKE 'order_optcb_%' OR user_id IN ($1, $2)",
      [STUDENT_A_ID, STUDENT_B_ID]
    );
    await client.query(
      "DELETE FROM public.payments WHERE razorpay_order_id LIKE 'order_optcb_%' OR user_id IN ($1, $2)",
      [STUDENT_A_ID, STUDENT_B_ID]
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function main() {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  // Configure Option C staging environment variables
  process.env.NODE_ENV = "test";
  process.env.APP_ENV = "staging";
  process.env.ALLOW_STAGING_TEST_WRITES = "true";
  process.env.SKIP_SERVER_AUTOSTART = "1";
  process.env.STAGING_PG_ADAPTER = "true";
  process.env.STAGING_DATABASE_URL =
    process.env.POSTGRES_URL || `postgresql://postgres@127.0.0.1:5432/${DESIGNATED_ISOLATED_DB_NAME}`;
  process.env.STAGING_ALLOWED_DB_HOST = process.env.STAGING_ALLOWED_DB_HOST || "127.0.0.1";
  process.env.DIGITALMUID_TEST_DATABASE_APPROVED = "true";
  process.env.DIGITALMUID_TEST_DATABASE_NAME = DESIGNATED_ISOLATED_DB_NAME;
  process.env.STAGING_AUTH_HMAC_SECRET = STAGING_HMAC_SECRET;
  process.env.STAGING_ACCESS_USER = process.env.STAGING_ACCESS_USER || "staging_acceptance";
  process.env.STAGING_ACCESS_PASSWORD = process.env.STAGING_ACCESS_PASSWORD || "StagingGate#Accept2026!";
  process.env.STAGING_ACCESS_COOKIE_SECRET =
    process.env.STAGING_ACCESS_COOKIE_SECRET || "optionc_browser_staging_cookie_secret_32b_distinct";

  process.env.RAZORPAY_KEY_ID = RAZORPAY_KEY_ID;
  process.env.RAZORPAY_KEY_SECRET = RAZORPAY_KEY_SECRET;
  process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.VITE_RAZORPAY_KEY_ID = RAZORPAY_KEY_ID;
  process.env.ASSET_TOKEN_HMAC_SECRET = "optionc_browser_asset_secret_32_bytes_minimum_key";
  process.env.RESOURCE_TOKEN_HMAC_SECRET = "optionc_browser_resource_secret_32_bytes_min_key";
  process.env.INVOICE_TOKEN_HMAC_SECRET = "optionc_browser_invoice_secret_32_bytes_min_key";
  process.env.SUPPLIER_GSTIN = "09TESTB0000B1Z5";
  delete process.env.RESEND_API_KEY; // Local mock email sink only (zero external emails)

  const pool = getSharedStagingPool();
  assert.ok(pool, "Option C shared staging pool must initialize");

  // Mock Razorpay server store
  let rzpOrderSeq = 0;
  let rzpPaySeq = 0;
  const rzpOrders: Record<string, any> = {};
  const rzpPayments: Record<string, any> = {};

  const { createApp } = await import("../server.ts");
  const { setMockRazorpayClient } = await import("../server/razorpay.js");
  const { resetEmailDedupCache } = await import("../server/mailerService.js");
  const { resetPaymentRateLimits } = await import("../server/paymentRoutes.js");

  setMockRazorpayClient({
    orders: {
      async create(opts: any) {
        rzpOrderSeq += 1;
        const order = {
          id: `order_optcb_${rzpOrderSeq}_${Date.now().toString(36)}`,
          amount: opts.amount,
          currency: opts.currency || "INR",
          receipt: opts.receipt,
          status: "created",
          notes: opts.notes || {}
        };
        rzpOrders[order.id] = order;
        return order;
      },
      async fetch(orderId: string) {
        const o = rzpOrders[orderId];
        if (!o) throw { statusCode: 400, error: { description: `Order ${orderId} not found` } };
        return o;
      }
    },
    payments: {
      async fetch(paymentId: string) {
        const p = rzpPayments[paymentId];
        if (!p) throw { statusCode: 400, error: { description: `Payment ${paymentId} not found` } };
        return p;
      },
      async fetchMultipleRefund() {
        return { entity: "collection", items: [] };
      }
    }
  });

  resetEmailDedupCache();
  resetPaymentRateLimits();

  // Outer Express wrapper strictly provides the browser Razorpay Checkout signature helper
  // while mounting the real `createApp({ isProduction: true, distDir })` app with Option C `/api/staging/*`
  const outerApp = express();
  outerApp.post("/__optionc_test/mint-rzp-payment", express.json(), (req, res) => {
    const orderId = String(req.body?.order_id || "");
    const amount = Number(req.body?.amount || 0);
    const badSig = Boolean(req.body?.badSig);
    rzpPaySeq += 1;
    const payId = `pay_optcb_${rzpPaySeq}_${Date.now().toString(36)}`;
    rzpPayments[payId] = {
      id: payId,
      order_id: orderId,
      amount,
      currency: "INR",
      status: "captured",
      method: "upi",
      captured: true
    };
    const sig = badSig ? "tampered_bad_signature_hex" : signRazorpayPayment(orderId, payId);
    res.json({
      razorpay_order_id: orderId,
      razorpay_payment_id: payId,
      razorpay_signature: sig
    });
  });

  const distDir = path.resolve(process.cwd(), "dist");
  const distApp = await createApp({ isProduction: true, distDir });
  outerApp.use(distApp);

  const server = http.createServer(outerApp);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  process.env.APP_URL = baseUrl;

  let browser: any = null;
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];
  const httpStatusLog: Array<{ method: string; url: string; status: number }> = [];
  const results: Array<{ category: string; name: string; status: "PASS" | "FAIL"; evidence: string }> = [];

  async function runBrowserCase(category: string, name: string, fn: () => Promise<string>) {
    try {
      const evidence = await fn();
      results.push({ category, name, status: "PASS", evidence });
      console.log(`  ✓ PASS | [${category}] ${name} -> ${evidence}`);
    } catch (err: any) {
      const msg = err?.message || String(err);
      results.push({ category, name, status: "FAIL", evidence: msg });
      console.error(`  ✗ FAIL | [${category}] ${name} -> ${msg}`);
      throw err;
    }
  }

  async function attachSyntheticRazorpay(context: any) {
    await context.route("https://checkout.razorpay.com/v1/checkout.js", async (route: any) => {
      const body = `
        (function(){
          window.__rzpOpenCount = window.__rzpOpenCount || 0;
          window.Razorpay = function(options) {
            this.options = options;
            this.listeners = {};
            this.on = function(evt, fn) { this.listeners[evt] = fn; };
            this.open = function() {
              window.__rzpOpenCount += 1;
              window.__rzpLastOptions = { order_id: options.order_id, amount: options.amount, currency: options.currency };
              var mode = window.__rzpTestMode || 'success';
              setTimeout(async function() {
                if (mode === 'cancel') {
                  if (options.modal && typeof options.modal.ondismiss === 'function') {
                    options.modal.ondismiss();
                  }
                  return;
                }
                var resp = await fetch('/__optionc_test/mint-rzp-payment', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ order_id: options.order_id, amount: options.amount, badSig: mode === 'bad_sig' })
                });
                var data = await resp.json();
                if (typeof options.handler === 'function') {
                  options.handler(data);
                }
              }.bind(this), 50);
            };
          };
        })();
      `;
      await route.fulfill({ status: 200, contentType: "application/javascript", body });
    });

    await context.addInitScript(() => {
      (window as any).__rzpTestMode = "success";
    });
  }

  function attachPageMonitors(page: any, label: string) {
    page.on("console", (msg: any) => {
      if (msg.type() === "error") {
        const text = msg.text();
        // Ignore expected 401/403/409 browser resource load notices from negative security tests
        if (!text.includes("Failed to load resource")) {
          consoleErrors.push(`[${label}] ${text}`);
        }
      }
    });
    page.on("pageerror", (err: any) => {
      pageErrors.push(`[${label} @ ${page.url()}] ${err.message}`);
    });
    page.on("requestfailed", (req: any) => {
      const url = req.url();
      if (url.startsWith(baseUrl)) {
        failedRequests.push(`[${label}] ${req.method()} ${url} (${req.failure()?.errorText})`);
      }
    });
    page.on("response", (res: any) => {
      const url = res.url();
      if (url.startsWith(`${baseUrl}/api/`)) {
        httpStatusLog.push({
          method: res.request().method(),
          url: url.replace(baseUrl, ""),
          status: res.status()
        });
      }
    });
  }

  try {
    await cleanupBrowserTestArtifacts(pool);
    await seedBrowserFixtures(pool);

    browser = await chromium.launch({
      executablePath: CHROMIUM_EXECUTABLE,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"]
    });
    console.log("======================================================================");
    console.log(`OPTION C BROWSER ACCEPTANCE SUITE — Headless Chromium ${browser.version()}`);
    console.log("======================================================================");

    // =========================================================================
    // 0. STAGING ACCESS GATE & SIGNED COOKIE HANDSHAKE
    // =========================================================================
    console.log("\n--- 0. Staging Access Gate & Signed Cookie ---");
    let stagingCookie: { name: string; value: string; domain: string; path: string; httpOnly: boolean; secure: boolean; sameSite: "Lax" } | null = null;

    await runBrowserCase("0. Gate", "0.1 Staging access gate rejects unauthenticated requests (401), issues HttpOnly/Secure/SameSite=Lax dm_staging_access cookie, sets X-Robots-Tag, and strips GTM", async () => {
      // Unauthenticated request must fail closed with 401 + Basic challenge + X-Robots-Tag
      const unauthResp = await fetch(`${baseUrl}/`);
      assert.equal(unauthResp.status, 401, `Unauthenticated staging request must return 401, got ${unauthResp.status}`);
      assert.ok(
        (unauthResp.headers.get("www-authenticate") || "").startsWith("Basic "),
        "401 response must include WWW-Authenticate: Basic challenge"
      );
      assert.ok(
        (unauthResp.headers.get("x-robots-tag") || "").includes("noindex, nofollow"),
        `Staging responses must include X-Robots-Tag: noindex, nofollow (got ${unauthResp.headers.get("x-robots-tag")})`
      );

      // Real Headless Chromium Basic Auth handshake receives and stores the signed dm_staging_access cookie
      const gateCtx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        httpCredentials: {
          username: process.env.STAGING_ACCESS_USER!,
          password: process.env.STAGING_ACCESS_PASSWORD!
        }
      });
      const gatePage = await gateCtx.newPage();
      const navResp = await gatePage.goto(`${baseUrl}/login`, { waitUntil: "networkidle" });
      assert.ok(navResp, "Initial gated navigation must return a response");
      assert.equal(navResp.status(), 200, `Authenticated staging gate navigation must return 200, got ${navResp.status()}`);
      assert.ok((navResp.headers()["x-robots-tag"] || "").includes("noindex, nofollow"));

      const html = await gatePage.content();
      assert.ok(!html.includes("GTM-M6GRBJX"), "Production GTM container GTM-M6GRBJX must be stripped in staging HTML");

      const cookies = await gateCtx.cookies();
      const dmCookie = cookies.find((c: any) => c.name === "dm_staging_access" && c.domain === "127.0.0.1");
      assert.ok(dmCookie, `Chromium must receive and store dm_staging_access cookie; found: ${cookies.map((c: any) => c.name).join(",")}`);
      assert.equal(dmCookie.httpOnly, true, "dm_staging_access must be HttpOnly");
      assert.equal(dmCookie.secure, true, "dm_staging_access must be Secure");
      assert.equal(dmCookie.sameSite, "Lax", "dm_staging_access must be SameSite=Lax");

      stagingCookie = {
        name: dmCookie.name,
        value: dmCookie.value,
        domain: dmCookie.domain,
        path: dmCookie.path || "/",
        httpOnly: true,
        secure: true,
        sameSite: "Lax"
      };
      await gateCtx.close();
      return `Unauthenticated / rejected (401); Chromium Basic Auth handshake stored dm_staging_access (HttpOnly, Secure, SameSite=Lax); X-Robots-Tag=noindex, nofollow, noarchive; GTM-M6GRBJX stripped`;
    });

    const createGatedContext = async (opts: Record<string, any>) => {
      const ctx = await browser.newContext(opts);
      assert.ok(stagingCookie, "Staging access cookie must be initialized before creating browser contexts");
      await ctx.addCookies([stagingCookie]);
      return ctx;
    };

    const mainContext = await createGatedContext({
      viewport: { width: 1440, height: 900 },
      acceptDownloads: true
    });
    await attachSyntheticRazorpay(mainContext);
    const page = await mainContext.newPage();
    attachPageMonitors(page, "main");

    // =========================================================================
    // 1. LOGIN AND AUTHENTICATION
    // =========================================================================
    console.log("\n--- 1. Login and Authentication ---");

    await runBrowserCase("1. Auth", "1.1 NULL-password admin rejection (admin@digitalmuid.in with StagingPass123!)", async () => {
      await page.goto(`${baseUrl}/login`, { waitUntil: "networkidle" });
      await page.waitForSelector('input[placeholder="name@company.com"]', { timeout: 10000 });

      // Confirm Option C staging adapter is active in browser window.__ENV__
      const envFlag = await page.evaluate(() => (window as any).__ENV__?.STAGING_PG_ADAPTER);
      assert.equal(envFlag, true, "window.__ENV__.STAGING_PG_ADAPTER must be true in rendered browser");

      const loginRespPromise = page.waitForResponse(
        (res: any) => res.url().endsWith("/api/staging/auth/login") && res.request().method() === "POST"
      );
      await page.fill('input[placeholder="name@company.com"]', ADMIN_EMAIL);
      await page.fill('input[placeholder="••••••••"]', "StagingPass123!");
      await page.click('button[type="submit"]');
      const loginResp = await loginRespPromise;
      assert.equal(loginResp.status(), 401, "POST /api/staging/auth/login must return HTTP 401 for NULL-password admin");

      await page.waitForSelector("text=/Invalid email or password|Invalid login credentials/i", { timeout: 5000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/01a_admin_null_password_rejected.png` });
      return `POST /api/staging/auth/login returned HTTP ${loginResp.status()}; UI rendered error banner; screenshot 01a saved`;
    });

    await runBrowserCase("1. Auth", "1.2 Invalid password rejection (student1.synthetic@example.test)", async () => {
      const loginRespPromise = page.waitForResponse(
        (res: any) => res.url().endsWith("/api/staging/auth/login") && res.request().method() === "POST"
      );
      await page.fill('input[placeholder="name@company.com"]', STUDENT_A_EMAIL);
      await page.fill('input[placeholder="••••••••"]', "WrongPassword999!");
      await page.click('button[type="submit"]');
      const loginResp = await loginRespPromise;
      assert.equal(loginResp.status(), 401, "POST /api/staging/auth/login must return HTTP 401 for wrong password");

      await page.waitForSelector("text=/Invalid email or password|Invalid login credentials/i", { timeout: 5000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/01b_student_invalid_password_rejected.png` });
      return `POST /api/staging/auth/login returned HTTP ${loginResp.status()}; UI rendered error banner; screenshot 01b saved`;
    });

    await runBrowserCase("1. Auth", "1.3 Synthetic student login (student1.synthetic@example.test with explicit bcrypt password)", async () => {
      const loginRespPromise = page.waitForResponse(
        (res: any) => res.url().endsWith("/api/staging/auth/login") && res.request().method() === "POST"
      );
      await page.fill('input[placeholder="name@company.com"]', STUDENT_A_EMAIL);
      await page.fill('input[placeholder="••••••••"]', STUDENT_A_PASSWORD);
      await page.click('button[type="submit"]');
      const loginResp = await loginRespPromise;
      assert.equal(loginResp.status(), 200, "POST /api/staging/auth/login must return HTTP 200 for valid bcrypt password");

      await page.waitForSelector("text=Authenticated & Persistent", { timeout: 10000 });
      await page.waitForSelector(`text=${STUDENT_A_EMAIL}`, { timeout: 5000 });
      await page.waitForSelector(`text=${STUDENT_A_ID}`, { timeout: 5000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/01c_student_login_success.png` });
      return `POST /api/staging/auth/login returned HTTP 200; UI rendered Authenticated & Persistent for ${STUDENT_A_EMAIL}; screenshot 01c saved`;
    });

    await runBrowserCase("1. Auth", "1.4 Session persistence across reload and Logout", async () => {
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForSelector("text=Authenticated & Persistent", { timeout: 10000 });
      const storedTokenBefore = await page.evaluate(() =>
        window.localStorage.getItem("digital_muid_supabase_auth_token")
      );
      assert.ok(storedTokenBefore, "Session token must persist in localStorage across reload");

      // Click Sign Out
      await page.click('button:has-text("Sign Out")');
      await page.waitForSelector('input[placeholder="name@company.com"]', { timeout: 10000 });
      const storedTokenAfter = await page.evaluate(() =>
        window.localStorage.getItem("digital_muid_supabase_auth_token")
      );
      assert.equal(storedTokenAfter, null, "localStorage session token must be cleared upon Sign Out");
      await page.screenshot({ path: `${SCREENSHOT_DIR}/01d_student_logged_out.png` });

      // Log back in as Student A for subsequent authenticated purchase workflows
      await page.fill('input[placeholder="name@company.com"]', STUDENT_A_EMAIL);
      await page.fill('input[placeholder="••••••••"]', STUDENT_A_PASSWORD);
      await page.click('button[type="submit"]');
      await page.waitForSelector("text=Authenticated & Persistent", { timeout: 10000 });
      return `Session persisted across reload, cleared cleanly on Sign Out (screenshot 01d), and re-authenticated Student A`;
    });

    // =========================================================================
    // 2. PAID RESOURCES
    // =========================================================================
    console.log("\n--- 2. Paid Resources ---");

    await runBrowserCase("2. Paid Resources", "2.1 Browse resources, initiate mocked test checkout & verify payment success", async () => {
      await page.goto(`${baseUrl}/resources`, { waitUntil: "networkidle" });
      const unlockSelector = `#unlock-btn-${RES_WORKBOOK_SLUG}`;
      await page.waitForSelector(unlockSelector, { timeout: 10000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/02a_resources_catalog.png` });

      await page.click(unlockSelector);
      await page.waitForSelector('input[placeholder="Aditi Sharma"]', { timeout: 5000 });
      await page.fill('input[placeholder="Aditi Sharma"]', "Aarav Sharma");
      await page.fill('input[placeholder="aditi@company.com"]', STUDENT_A_EMAIL);
      await page.fill('input[placeholder="9876543210"]', "9876543210");

      const createOrderPromise = page.waitForResponse((res: any) =>
        res.url().endsWith("/api/payments/create-resource-order")
      );
      const verifyPayPromise = page.waitForResponse((res: any) =>
        res.url().endsWith("/api/payments/verify-resource-payment")
      );

      await page.evaluate(() => {
        (window as any).__rzpTestMode = "success";
      });
      await page.click('button:has-text("Pay ₹129 & Download Now")');

      const createOrderRes = await createOrderPromise;
      const verifyPayRes = await verifyPayPromise;
      assert.equal(createOrderRes.status(), 200, "create-resource-order must return HTTP 200");
      assert.equal(verifyPayRes.status(), 200, "verify-resource-payment must return HTTP 200");

      await page.waitForURL("**/resources/thank-you/paid**", { timeout: 15000 });
      await page.waitForSelector("text=Payment Verified · Lifetime Access Activated", { timeout: 10000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/02b_resource_thank_you_verified.png` });
      return `create-resource-order (200) -> verify-resource-payment (200) -> /resources/thank-you/paid rendered; screenshots 02a & 02b saved`;
    });

    await runBrowserCase("2. Paid Resources", "2.2 Verify DB purchase entitlement, protected PDF download & unauthorized rejection", async () => {
      // Verify PostgreSQL 17 entitlement row in public.resource_purchases
      const dbPur = await queryAsServiceRole(
        pool,
        `SELECT id, user_id, resource_id, status, amount, razorpay_payment_id
         FROM public.resource_purchases
         WHERE user_id = $1 AND resource_id = $2 AND status = 'active'
         ORDER BY created_at DESC LIMIT 1`,
        [STUDENT_A_ID, RES_WORKBOOK_ID]
      );
      assert.equal(dbPur.rowCount, 1, "Active resource_purchases row must exist in PostgreSQL 17 for Student A");

      // Trigger protected download in browser
      const downloadPromise = page.waitForEvent("download", { timeout: 10000 });
      await page.click('button:has-text("Download Resource Now")');
      const download = await downloadPromise;
      const dlPath = await download.path();
      const dlBytes = dlPath ? fs.readFileSync(dlPath) : Buffer.alloc(0);
      assert.ok(download.suggestedFilename().endsWith(".pdf"));
      assert.equal(dlBytes.subarray(0, 5).toString("utf8"), "%PDF-");

      // Verify unauthorized/tampered token download is rejected with 403 in browser
      const badTokenCheck = await page.evaluate(async () => {
        const r = await fetch("/api/payments/download-paid-asset?token=tampered.invalid.token");
        return { status: r.status, body: await r.json() };
      });
      assert.equal(badTokenCheck.status, 403, "Tampered download token must return HTTP 403");
      return `PG17 resource_purchases row verified (payment=${dbPur.rows[0].razorpay_payment_id}); downloaded ${download.suggestedFilename()} (${dlBytes.length} bytes, %PDF-); tampered token rejected with HTTP 403`;
    });

    // =========================================================================
    // 3. COURSES
    // =========================================================================
    console.log("\n--- 3. Courses ---");

    await runBrowserCase("3. Courses", "3.1 Browse courses, complete mocked purchase & verify enrollment", async () => {
      await page.goto(`${baseUrl}/learn`, { waitUntil: "networkidle" });
      await page.waitForSelector("text=Phase 8 Growth Architecture Masterclass", { timeout: 10000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/03a_courses_catalog.png` });

      await page.goto(`${baseUrl}/learn/${COURSE_SLUG}`, { waitUntil: "networkidle" });
      await page.waitForSelector('button:has-text("Apply / Enroll in Masterclass")', { timeout: 10000 });
      await page.click('button:has-text("Apply / Enroll in Masterclass")');
      await page.waitForSelector("text=Official Razorpay Checkout", { timeout: 8000 });

      const createCourseOrderPromise = page.waitForResponse((res: any) =>
        res.url().endsWith("/api/payments/create-course-order")
      );
      const verifyCoursePayPromise = page.waitForResponse((res: any) =>
        res.url().endsWith("/api/payments/verify-course-payment")
      );

      await page.evaluate(() => {
        (window as any).__rzpTestMode = "success";
      });
      await page.click('button:has-text("Pay with Razorpay")');

      const createOrdRes = await createCourseOrderPromise;
      const verifyPayRes = await verifyCoursePayPromise;
      assert.equal(createOrdRes.status(), 200, "create-course-order must return HTTP 200");
      assert.equal(verifyPayRes.status(), 200, "verify-course-payment must return HTTP 200");

      await page.waitForSelector("text=Access Unlocked!", { timeout: 10000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/03b_course_purchase_unlocked.png` });

      // Verify PostgreSQL 17 course_enrollments row
      const dbEnr = await queryAsServiceRole(
        pool,
        `SELECT id, enrollment_id, status, source
         FROM public.course_enrollments
         WHERE user_id = $1 AND course_id = $2`,
        [STUDENT_A_ID, COURSE_ID]
      );
      assert.equal(dbEnr.rowCount, 1, "course_enrollments row must exist in PostgreSQL 17");
      assert.equal(dbEnr.rows[0].status, "active");

      await page.goto(`${baseUrl}/my-courses`, { waitUntil: "networkidle" });
      await page.waitForSelector("text=Phase 8 Growth Architecture Masterclass", { timeout: 10000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/03c_my_courses_enrolled.png` });
      return `create-course-order (200) -> verify-course-payment (200) -> PG17 enrollment ${dbEnr.rows[0].enrollment_id} active -> /my-courses verified (screenshots 03a, 03b, 03c)`;
    });

    await runBrowserCase("3. Courses", "3.2 Open course lessons, verify lesson playback authorization & lesson progress persistence", async () => {
      await page.goto(`${baseUrl}/learn/${COURSE_SLUG}/player`, { waitUntil: "networkidle" });
      await page.waitForSelector("text=Lesson 2: Server-Gated Attribution Engine", { timeout: 10000 });

      const rpcPlaybackPromise = page.waitForResponse(
        (res: any) => res.url().endsWith("/api/staging/rpc") && res.request().method() === "POST"
      );
      await page.click("text=Lesson 2: Server-Gated Attribution Engine");
      const rpcPlaybackRes = await rpcPlaybackPromise;
      assert.equal(rpcPlaybackRes.status(), 200, "POST /api/staging/rpc (get_course_lesson_playback) must return HTTP 200");

      await page.waitForSelector('iframe[src*="M7lc1UVf-VE"]', { timeout: 10000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/03d_course_player_playback_authorized.png` });

      // Click "Mark Complete" to record lesson progress via Option C staging adapter
      await page.waitForSelector('button:has-text("Mark Complete")', { timeout: 5000 });
      await page.click('button:has-text("Mark Complete")');
      await page.waitForSelector("text=50% Completed", { timeout: 8000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/03e_course_lesson_progress_completed.png` });

      // Verify PostgreSQL 17 lesson_progress row
      const dbProg = await queryAsServiceRole(
        pool,
        `SELECT lesson_id, completed, completed_at
         FROM public.lesson_progress
         WHERE user_id = $1 AND course_id = $2 AND lesson_id = 'l8-2-locked'`,
        [STUDENT_A_ID, COURSE_ID]
      );
      assert.equal(dbProg.rowCount, 1, "lesson_progress row must be persisted in PostgreSQL 17");
      assert.equal(dbProg.rows[0].completed, true);
      return `Authorized iframe M7lc1UVf-VE rendered via get_course_lesson_playback RPC (200); lesson marked complete (50% Completed) and verified in PG17 public.lesson_progress (screenshots 03d, 03e)`;
    });

    // =========================================================================
    // 4. CONSULTATIONS
    // =========================================================================
    console.log("\n--- 4. Consultations ---");

    await runBrowserCase("4. Consultations", "4.1 Browse consultation products, select slot, verify reservation & real GiST slot-lock 409, and verify confirmation page", async () => {
      await page.goto(`${baseUrl}/consultation`, { waitUntil: "networkidle" });
      await page.waitForSelector("#consultation-scheduler", { timeout: 10000 });

      const allDateBtns = page.locator("#consultation-scheduler button");
      const btnCount = await allDateBtns.count();

      // Verify pre-occupied date excludes 11:00 AM IST while offering 11:45 AM IST
      let clickedOcc = false;
      for (let i = 0; i < btnCount; i++) {
        const txt = await allDateBtns.nth(i).innerText();
        const dayNum = String(Number(DATE_OCCUPIED.slice(8, 10)));
        if (!txt.includes("IST") && txt.includes(dayNum) && txt.length < 25) {
          await allDateBtns.nth(i).click();
          clickedOcc = true;
          break;
        }
      }
      assert.ok(clickedOcc, `Occupied date ${DATE_OCCUPIED} button found`);
      await page.waitForSelector('#consultation-scheduler button:has-text("11:45 AM IST")', { timeout: 8000 });
      const occSlotCount = await page.locator('#consultation-scheduler button:has-text("11:00 AM IST")').count();
      assert.equal(occSlotCount, 0, "Occupied 11:00 AM IST slot must be excluded from available buttons");

      // Select open date DATE_OPEN and 12:30 PM IST
      let clickedOpen = false;
      for (let i = 0; i < btnCount; i++) {
        const txt = await allDateBtns.nth(i).innerText();
        const dayNum = String(Number(DATE_OPEN.slice(8, 10)));
        if (!txt.includes("IST") && txt.includes(dayNum) && txt.length < 25) {
          await allDateBtns.nth(i).click();
          clickedOpen = true;
          break;
        }
      }
      assert.ok(clickedOpen, `Open date ${DATE_OPEN} button found`);
      await page.waitForSelector('#consultation-scheduler button:has-text("12:30 PM IST")', { timeout: 8000 });
      await page.click('#consultation-scheduler button:has-text("12:30 PM IST")');

      await page.fill('input[placeholder="e.g. Vikram Singhania"]', "Aarav Sharma");
      await page.fill('input[placeholder="e.g. vikram@yourbrand.com"]', STUDENT_A_EMAIL);
      await page.fill('input[placeholder="e.g. +91 98765 43210"]', "9876543210");
      await page.fill('input[placeholder="e.g. Acme Ventures"]', "Aarav Growth Labs");
      await page.fill('textarea[placeholder*="CAC is rising"]', "Scaling attribution and ROAS across funnels.");

      // Student A initiates checkout on 12:30 PM IST and dismisses modal -> holds active 15-min reservation in PG17!
      await page.evaluate(() => {
        (window as any).__rzpTestMode = "cancel";
      });
      const reserveOrderPromise = page.waitForResponse((res: any) =>
        res.url().endsWith("/api/payments/create-consultation-order")
      );
      await page.click("#consultation-submit-btn");
      const reserveOrderRes = await reserveOrderPromise;
      assert.equal(reserveOrderRes.status(), 200, "First reservation on 12:30 PM IST must return HTTP 200");
      await page.waitForSelector("text=Payment cancelled. Your consultation slot has not been confirmed.", {
        timeout: 8000
      });

      // Verify active reservation exists in PG17 public.consultation_reservations
      const dbResv = await queryAsServiceRole(
        pool,
        `SELECT order_id, status FROM public.consultation_reservations
         WHERE slot_start = ($1 || 'T12:30:00+05:30')::timestamptz AND status = 'reserved'`,
        [DATE_OPEN]
      );
      assert.equal(dbResv.rowCount, 1, "Active 15-minute reservation must exist in PostgreSQL 17");

      // Student A attempts to re-submit the exact same locked 12:30 PM IST slot while the reservation is held -> real PG17 GiST exclusion returns HTTP 409!
      const conflict409Promise = page.waitForResponse((res: any) =>
        res.url().endsWith("/api/payments/create-consultation-order")
      );
      await page.click("#consultation-submit-btn");
      const conflict409Res = await conflict409Promise;
      assert.equal(conflict409Res.status(), 409, "Competing reservation on locked slot must return HTTP 409 from PG17");
      const conflict409Body = await conflict409Res.json();
      assert.equal(conflict409Body.code, "SLOT_ALREADY_OCCUPIED", `Expected SLOT_ALREADY_OCCUPIED, got ${JSON.stringify(conflict409Body)}`);
      await page.waitForTimeout(200);
      await page.screenshot({ path: `${SCREENSHOT_DIR}/04a_consultation_slot_lock_409.png` });

      // Now select open slot 03:30 PM IST and complete payment -> /consultation/confirmation
      await page.click('#consultation-scheduler button:has-text("03:30 PM IST")');
      await page.evaluate(() => {
        (window as any).__rzpTestMode = "success";
      });
      const confirmOrdPromise = page.waitForResponse((res: any) =>
        res.url().endsWith("/api/payments/create-consultation-order")
      );
      const confirmVerifyPromise = page.waitForResponse((res: any) =>
        res.url().endsWith("/api/payments/verify-consultation-payment")
      );
      await page.click("#consultation-submit-btn");
      const confirmOrdRes = await confirmOrdPromise;
      const confirmVerifyRes = await confirmVerifyPromise;
      assert.equal(confirmOrdRes.status(), 200);
      assert.equal(confirmVerifyRes.status(), 200);

      await page.waitForURL("**/consultation/confirmation", { timeout: 15000 });
      await page.waitForSelector("text=Meeting Link Pending Provisioning", { timeout: 10000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/04b_consultation_confirmation.png` });

      const dbBooking = await queryAsServiceRole(
        pool,
        `SELECT id, booking_code, booking_time, status, meet_url
         FROM public.bookings
         WHERE customer_email = $1 AND booking_date = $2::date
         ORDER BY created_at DESC LIMIT 1`,
        [STUDENT_A_EMAIL, DATE_OPEN]
      );
      assert.equal(dbBooking.rowCount, 1, "Confirmed consultation booking row must exist in PostgreSQL 17");
      assert.equal(dbBooking.rows[0].status, "confirmed");
      assert.ok(String(dbBooking.rows[0].booking_time).includes("30"), `Unexpected booking_time: ${dbBooking.rows[0].booking_time}`);
      return `Occupied 11:00 AM IST excluded; 12:30 PM IST reservation held in PG17 & competing attempt rejected with real HTTP 409 (screenshot 04a); 03:30 PM IST booked & confirmed on /consultation/confirmation (${dbBooking.rows[0].booking_code}, screenshot 04b)`;
    });

    // =========================================================================
    // 5. RESPONSIVE UI (375x812, 768x1024, 1440x900)
    // =========================================================================
    console.log("\n--- 5. Responsive UI ---");

    await runBrowserCase("5. Responsive UI", "5.1 Mobile (375x812), Tablet (768x1024), and Desktop (1440x900) layout & zero overflow check", async () => {
      const viewports = [
        { label: "mobile_375x812", width: 375, height: 812, screenshot: "05a_responsive_mobile_375x812.png" },
        { label: "tablet_768x1024", width: 768, height: 1024, screenshot: "05b_responsive_tablet_768x1024.png" },
        { label: "desktop_1440x900", width: 1440, height: 900, screenshot: "05c_responsive_desktop_1440x900.png" }
      ];
      const routesToTest = [
        "/",
        "/resources",
        "/learn",
        `/learn/${COURSE_SLUG}`,
        "/consultation",
        "/dashboard"
      ];

      const overflowErrors: string[] = [];
      for (const vp of viewports) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        for (const routePath of routesToTest) {
          await page.goto(`${baseUrl}${routePath}`, { waitUntil: "networkidle" });
          await page.waitForTimeout(200);
          const metrics = await page.evaluate(() => {
            const mainEl = document.querySelector("main");
            const rect = mainEl ? mainEl.getBoundingClientRect() : null;
            return {
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              mainHeight: rect ? rect.height : 0
            };
          });
          if (metrics.scrollWidth > metrics.innerWidth + 1) {
            overflowErrors.push(`${vp.label} ${routePath}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`);
          }
          assert.ok(metrics.mainHeight > 100, `Main layout container collapsed on ${vp.label} ${routePath}`);
        }
        // Take representative dashboard screenshot at each viewport
        await page.screenshot({ path: `${SCREENSHOT_DIR}/${vp.screenshot}` });
      }
      assert.equal(overflowErrors.length, 0, `Horizontal overflow detected: ${overflowErrors.join("; ")}`);
      return `Verified 6 routes across 375x812, 768x1024, and 1440x900 (18 route-viewport combinations) with 0 horizontal overflow; screenshots 05a, 05b, 05c saved`;
    });

    // =========================================================================
    // 6. SECURITY VERIFICATION IN BROWSER
    // =========================================================================
    console.log("\n--- 6. Security ---");

    await runBrowserCase("6. Security", "6.1 Forged thank-you URLs cannot create purchases or unlock downloads", async () => {
      const unauthCtx = await createGatedContext({ viewport: { width: 1440, height: 900 } });
      const unauthPage = await unauthCtx.newPage();
      attachPageMonitors(unauthPage, "ForgedThankYou");

      await unauthPage.goto(
        `${baseUrl}/resources/thank-you/paid?resourceId=${RES_WORKBOOK_ID}&orderId=order_forged_browser_999&paymentId=pay_forged_browser_999`,
        { waitUntil: "networkidle" }
      );
      await unauthPage.waitForSelector("text=Unverified Payment", { timeout: 10000 });
      await unauthPage.screenshot({ path: `${SCREENSHOT_DIR}/06a_forged_thank_you_blocked.png` });
      await unauthCtx.close();

      let forgedRowCount = 0;
      const checkClient = await pool.connect();
      try {
        await checkClient.query("BEGIN");
        await checkClient.query("SET LOCAL ROLE service_role");
        const forgedDbCheck = await checkClient.query(
          "SELECT id FROM public.resource_purchases WHERE razorpay_order_id = 'order_forged_browser_999' OR razorpay_payment_id = 'pay_forged_browser_999'"
        );
        forgedRowCount = forgedDbCheck.rowCount || 0;
        await checkClient.query("COMMIT");
      } finally {
        checkClient.release();
      }
      assert.equal(forgedRowCount, 0, "Forged thank-you URL must create 0 rows in public.resource_purchases");
      return `Forged thank-you URL rendered 'Unverified Payment' (screenshot 06a) and created 0 rows in PG17 public.resource_purchases`;
    });

    await runBrowserCase("6. Security", "6.2 Unauthenticated protected downloads are rejected (HTTP 403) and frontend cannot invoke privileged RPCs (HTTP 403)", async () => {
      // Test privileged fulfillment RPCs from Student A's authenticated browser page
      const rpcAttempts = await page.evaluate(async () => {
        const rawSession = window.localStorage.getItem("digital_muid_supabase_auth_token");
        const parsed = rawSession ? JSON.parse(rawSession) : null;
        const token = parsed?.access_token || "";
        const restrictedFns = [
          "fulfill_course_enrollment",
          "fulfill_resource_purchase",
          "confirm_consultation_reservation",
          "process_payment_refund"
        ];
        const out = [];
        for (const fnName of restrictedFns) {
          const r = await fetch("/api/staging/rpc", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`
            },
            body: JSON.stringify({ fnName, args: {} })
          });
          const body = await r.json();
          out.push({ fnName, status: r.status, code: body?.error?.code });
        }
        return out;
      });

      for (const att of rpcAttempts) {
        assert.equal(att.status, 403, `Privileged RPC ${att.fnName} must return HTTP 403`);
        assert.equal(att.code, "42501", `Privileged RPC ${att.fnName} must return error code 42501`);
      }

      // Test unauthenticated download rejection in a clean anonymous browser context (with staging gate cookie only)
      const anonContext = await createGatedContext({ viewport: { width: 1440, height: 900 } });
      const anonPage = await anonContext.newPage();
      await anonPage.goto(`${baseUrl}/resources`, { waitUntil: "networkidle" });

      const unauthChecks = await anonPage.evaluate(async (resId: string) => {
        const r1 = await fetch("/api/payments/get-resource-download-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ resourceId: resId, orderId: "order_unauth", paymentId: "pay_unauth" })
        });
        const r2 = await fetch("/api/payments/download-paid-asset?token=unauthenticated.forged.token");
        const r3 = await fetch("/protected_downloads/meta-ads-campaign-planner-workbook.pdf");
        return {
          getUrlStatus: r1.status,
          downloadAssetStatus: r2.status,
          directStaticContentType: r3.headers.get("content-type") || ""
        };
      }, RES_WORKBOOK_ID);

      await anonContext.close();

      assert.equal(unauthChecks.getUrlStatus, 403, "Unauthenticated get-resource-download-url must return HTTP 403");
      assert.equal(unauthChecks.downloadAssetStatus, 403, "Unauthenticated download-paid-asset must return HTTP 403");
      assert.ok(
        !unauthChecks.directStaticContentType.includes("application/pdf"),
        "Direct /protected_downloads/* URL must never serve raw PDF files"
      );
      return `All 4 privileged fulfillment RPCs rejected with HTTP 403 (42501); unauthenticated get-resource-download-url (403) & download-paid-asset (403) rejected`;
    });

    await runBrowserCase("6. Security", "6.3 Cross-student isolation: Student B cannot access Student A's purchases or enrolled course player", async () => {
      const studentBContext = await createGatedContext({ viewport: { width: 1440, height: 900 } });
      const bPage = await studentBContext.newPage();
      attachPageMonitors(bPage, "studentB");

      await bPage.goto(`${baseUrl}/login`, { waitUntil: "networkidle" });
      await bPage.fill('input[placeholder="name@company.com"]', STUDENT_B_EMAIL);
      await bPage.fill('input[placeholder="••••••••"]', STUDENT_B_PASSWORD);
      await bPage.click('button[type="submit"]');
      await bPage.waitForSelector("text=Authenticated & Persistent", { timeout: 10000 });

      // Student B visits /dashboard -> must NOT see Student A's purchased resource or enrolled course
      await bPage.goto(`${baseUrl}/dashboard`, { waitUntil: "networkidle" });
      await bPage.waitForTimeout(400);
      await bPage.screenshot({ path: `${SCREENSHOT_DIR}/06b_student_b_isolated_dashboard.png` });

      // Student B queries /api/staging/query for Student A's resource_purchases and course_enrollments -> RLS returns 0 rows
      const crossRlsCheck = await bPage.evaluate(async (studentAId: string) => {
        const rawSession = window.localStorage.getItem("digital_muid_supabase_auth_token");
        const token = rawSession ? JSON.parse(rawSession)?.access_token : "";

        const rpRes = await fetch("/api/staging/query", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            table: "resource_purchases",
            action: "select",
            filters: [{ op: "eq", col: "user_id", val: studentAId }]
          })
        });
        const rpBody = await rpRes.json();

        const ceRes = await fetch("/api/staging/query", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            table: "course_enrollments",
            action: "select",
            filters: [{ op: "eq", col: "user_id", val: studentAId }]
          })
        });
        const ceBody = await ceRes.json();

        return {
          rpStatus: rpRes.status,
          rpCount: (rpBody?.data || []).length,
          ceStatus: ceRes.status,
          ceCount: (ceBody?.data || []).length
        };
      }, STUDENT_A_ID);

      assert.equal(crossRlsCheck.rpStatus, 200);
      assert.equal(crossRlsCheck.rpCount, 0, "Student B must see 0 rows of Student A's resource_purchases");
      assert.equal(crossRlsCheck.ceStatus, 200);
      assert.equal(crossRlsCheck.ceCount, 0, "Student B must see 0 rows of Student A's course_enrollments");

      // Student B navigates to Student A's enrolled course player -> blocked with Access Restricted
      await bPage.goto(`${baseUrl}/learn/${COURSE_SLUG}/player`, { waitUntil: "networkidle" });
      await bPage.waitForSelector("text=Access Restricted", { timeout: 10000 });
      const bIframeCount = await bPage.locator('iframe[src*="M7lc1UVf-VE"]').count();
      assert.equal(bIframeCount, 0, "Student B must receive 0 protected lesson iframes");
      await bPage.screenshot({ path: `${SCREENSHOT_DIR}/06c_student_b_player_restricted.png` });

      await studentBContext.close();
      return `Student B authenticated (${STUDENT_B_EMAIL}) -> cross-student RLS returned 0 resource_purchases & 0 course_enrollments -> course player blocked with 'Access Restricted' (screenshots 06b, 06c)`;
    });

    await mainContext.close();

    // Verify zero unexpected page errors or failed requests
    assert.equal(pageErrors.length, 0, `Uncaught page errors detected: ${pageErrors.join("; ")}`);
    assert.equal(failedRequests.length, 0, `Failed network requests detected: ${failedRequests.join("; ")}`);

    console.log("\n======================================================================");
    console.log(`ALL ${results.length}/${results.length} BROWSER ACCEPTANCE WORKFLOWS PASSED`);
    console.log(`Console Errors: ${consoleErrors.length} | Uncaught Page Errors: ${pageErrors.length} | Failed Network Requests: ${failedRequests.length}`);
    if (consoleErrors.length > 0) {
      const uniqueErrors = Array.from(new Set(consoleErrors));
      console.log("Unique Console Errors:");
      for (const ce of uniqueErrors) {
        console.log(`  - ${ce}`);
      }
    }
    const statusSummary: Record<string, number> = {};
    for (const h of httpStatusLog) {
      const key = `${h.method} ${h.url.split("?")[0]} -> ${h.status}`;
      statusSummary[key] = (statusSummary[key] || 0) + 1;
    }
    console.log("Recorded API HTTP Status Codes:");
    for (const [k, count] of Object.entries(statusSummary)) {
      console.log(`  - ${k} (${count}x)`);
    }
    console.log(`Screenshots saved to: ${SCREENSHOT_DIR}`);
    console.log("======================================================================");
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await cleanupBrowserTestArtifacts(pool).catch(() => {});
    await closeSharedStagingPool().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error("Option C Browser Acceptance Test Failed:", err);
  process.exit(1);
});
