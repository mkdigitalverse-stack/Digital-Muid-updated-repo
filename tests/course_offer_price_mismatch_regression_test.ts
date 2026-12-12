/**
 * DIGITALMUID V4.3 — COURSE OFFER PRICE MISMATCH ISOLATED REGRESSION SUITE
 *
 * Verifies end-to-end pricing parity across:
 * - Frontend pricing evaluator (`evaluateCoursePricing`, `formatCoursePriceDisplay`, date normalization)
 * - Supabase payload mapper (`mapCourseToDbPayload` explicit NULL clearing & IST EOD normalization)
 * - Backend authoritative price calculation (`calculateAuthoritativeCoursePrice`)
 * - Order creation (`POST /api/payments/create-course-order` & exact paise sent to `razorpay.orders.create`)
 * - Payment verification (`POST /api/payments/verify-course-payment`)
 * - Webhook fulfillment (`POST /api/payments/webhook`)
 *
 * Covers all 6 required scenarios plus tamper-resistance and round-trip persistence checks.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import http from "node:http";

process.env.NODE_ENV = "test";
process.env.RAZORPAY_KEY_ID = "rzp_test_course_offer_key";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_course_offer_secret_884422";
process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_course_offer_secret_773311";
process.env.SUPABASE_URL = "http://127.0.0.1:54321";
process.env.VITE_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.offline_service_role";

import paymentRoutes from "../server/paymentRoutes.js";
import { handleRazorpayWebhook } from "../server/paymentWebhook.js";
import { setMockRazorpayClient } from "../server/razorpay.js";
import { setMockSupabaseServerClient } from "../server/supabaseServer.js";
import { calculateAuthoritativeCoursePrice } from "../server/paymentFulfillment.js";
import {
  evaluateCoursePricing,
  formatCoursePriceDisplay,
  formatOfferExpiryForDateInput,
  normalizeOfferExpiryInputToIso
} from "../src/utils/coursePricing.ts";
import { mapCourseToDbPayload } from "../src/services/courseService.ts";

const USER_1_ID = "10000000-0000-4000-8000-000000000001";
const COURSE_BASE_UUID = "c0000000-0000-4000-8000-000000000201";

function signPaymentHmac(orderId: string, paymentId: string): string {
  return crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET!)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

function signWebhookHmac(rawBody: string): string {
  return crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET!)
    .update(rawBody)
    .digest("hex");
}

function createHarness() {
  const rpcCalls: Array<{ fnName: string; args: any }> = [];
  const ordersCreateCalls: any[] = [];

  const state = {
    courses: [
      {
        id: COURSE_BASE_UUID,
        title: "DigitalMuid Performance Ads Cohort",
        slug: "performance-ads-cohort",
        price: 1499,
        offer_price: 1 as number | string | null,
        offer_expires_at: null as string | null,
        currency: "INR",
        status: "published",
        enrolled_count: 0,
        max_seats: 100
      }
    ],
    course_enrollments: [] as any[],
    enrollments: [] as any[],
    payments: [] as any[],
    leads: [] as any[],
    email_logs: [] as any[]
  };

  const authUsers: Record<string, any> = {
    "jwt-user-1": {
      id: USER_1_ID,
      email: "student1@example.com",
      email_confirmed_at: "2026-01-10T00:00:00Z",
      user_metadata: { full_name: "Aarav Sharma" },
      app_metadata: {}
    }
  };

  const razorpayOrders: Record<string, any> = {};
  const razorpayPayments: Record<string, any> = {};

  function makeQuery(table: string) {
    const filters: Array<{ type: string; col?: string; val?: any }> = [];
    let isCountHead = false;

    const builder: any = {
      select(_cols?: string, opts?: any) {
        if (opts?.count === "exact" && opts?.head) {
          isCountHead = true;
        }
        return builder;
      },
      eq(col: string, val: any) {
        filters.push({ type: "eq", col, val });
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      insert() {
        return builder;
      },
      update() {
        return builder;
      },
      upsert() {
        return builder;
      },
      async maybeSingle() {
        const res = await exec();
        return { data: res.data?.[0] || null, error: null };
      },
      async single() {
        const res = await exec();
        return { data: res.data?.[0] || null, error: null };
      },
      then(resolve: any, reject: any) {
        return exec().then(resolve, reject);
      }
    };

    async function exec() {
      const rows = ((state as any)[table] || []) as any[];
      const matched = rows.filter((row) =>
        filters.every((f) => (f.type === "eq" ? row[f.col!] === f.val : true))
      );
      if (isCountHead) {
        return { data: null, count: matched.length, error: null };
      }
      return { data: matched, error: null };
    }

    return builder;
  }

  const supabaseClient = {
    auth: {
      async getUser(jwt: string) {
        const u = authUsers[jwt];
        return u
          ? { data: { user: u }, error: null }
          : { data: { user: null }, error: { message: "Invalid JWT" } };
      },
      admin: {
        async getUserById(uid: string) {
          const u = Object.values(authUsers).find((user: any) => user.id === uid);
          return u
            ? { data: { user: u }, error: null }
            : { data: { user: null }, error: { message: "User not found" } };
        }
      }
    },
    from(table: string) {
      return makeQuery(table);
    },
    async rpc(fnName: string, args: any) {
      rpcCalls.push({ fnName, args });

      if (fnName === "fulfill_course_enrollment") {
        const course = state.courses.find((c) => c.id === args.p_course_id);
        if (!course) {
          return { data: { success: false, error: "Course not found", code: "COURSE_NOT_FOUND" }, error: null };
        }
        const calc = calculateAuthoritativeCoursePrice(course);
        if (calc.pricingError || Number(args.p_amount) !== calc.effectivePrice) {
          return { data: { success: false, error: "Course amount mismatch", code: "AMOUNT_MISMATCH" }, error: null };
        }
        const existingPayment = state.payments.find((p) => p.razorpay_payment_id === args.p_payment_id);
        const existingEnrollment = state.course_enrollments.find(
          (e) => e.user_id === args.p_user_id && e.course_id === args.p_course_id
        );
        if (existingPayment && existingEnrollment) {
          return {
            data: {
              success: true,
              already_fulfilled: true,
              payment_id: existingPayment.id,
              enrollment_id: existingEnrollment.id,
              course_slug: course.slug,
              course_title: course.title,
              amount: args.p_amount,
              currency: args.p_currency
            },
            error: null
          };
        }

        const enrollment = existingEnrollment || {
          id: `enr_${state.course_enrollments.length + 1}`,
          user_id: args.p_user_id,
          course_id: args.p_course_id,
          status: "active",
          payment_status: "paid",
          razorpay_payment_id: args.p_payment_id,
          razorpay_order_id: args.p_order_id
        };
        if (!existingEnrollment) state.course_enrollments.push(enrollment);

        const payment = existingPayment || {
          id: `pay_${state.payments.length + 1}`,
          user_id: args.p_user_id,
          course_id: args.p_course_id,
          item_type: "course",
          item_id: args.p_course_id,
          item_title: course.title,
          amount: args.p_amount,
          currency: args.p_currency,
          razorpay_order_id: args.p_order_id,
          razorpay_payment_id: args.p_payment_id,
          status: "captured"
        };
        if (!existingPayment) state.payments.push(payment);

        return {
          data: {
            success: true,
            already_fulfilled: false,
            payment_id: payment.id,
            enrollment_id: enrollment.id,
            course_slug: course.slug,
            course_title: course.title,
            amount: args.p_amount,
            currency: args.p_currency
          },
          error: null
        };
      }

      return { data: null, error: { message: `Unhandled RPC ${fnName}` } };
    }
  };

  const razorpayMock = {
    orders: {
      async create(opts: any) {
        ordersCreateCalls.push(structuredClone(opts));
        const id = `order_mock_${ordersCreateCalls.length}`;
        const order = { id, status: "created", ...opts };
        razorpayOrders[id] = order;
        return order;
      },
      async fetch(orderId: string) {
        const o = razorpayOrders[orderId];
        if (!o) throw new Error(`Order ${orderId} not found`);
        return o;
      },
      async fetchPayments(orderId: string) {
        const items = Object.values(razorpayPayments).filter((p: any) => p.order_id === orderId);
        return { entity: "collection", count: items.length, items };
      }
    },
    payments: {
      async fetch(paymentId: string) {
        const p = razorpayPayments[paymentId];
        if (!p) throw new Error(`Payment ${paymentId} not found`);
        return p;
      }
    }
  };

  return {
    state,
    rpcCalls,
    ordersCreateCalls,
    razorpayOrders,
    razorpayPayments,
    supabaseClient,
    razorpayMock
  };
}

async function startTestServer() {
  const app = express();
  app.post("/api/payments/webhook", express.raw({ type: "application/json" }), handleRazorpayWebhook);
  app.use(express.json());
  app.use("/api/payments", paymentRoutes);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

async function postJson(baseUrl: string, path: string, body: any, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

async function postWebhook(baseUrl: string, payloadObj: any) {
  const rawBody = JSON.stringify(payloadObj);
  const res = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": signWebhookHmac(rawBody)
    },
    body: rawBody
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

async function runTests() {
  console.log("=== DIGITALMUID V4.3 COURSE OFFER PRICE MISMATCH REGRESSION SUITE ===\n");
  let passed = 0;
  let total = 0;

  async function test(name: string, fn: () => Promise<void> | void) {
    total++;
    try {
      await fn();
      passed++;
      console.log(`✅ [PASS] ${name}`);
    } catch (err: any) {
      console.error(`❌ [FAIL] ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }

  const futureExpiry = new Date(Date.now() + 7 * 86400 * 1000).toISOString();
  const pastExpiry = "2026-09-18T00:00:00+00:00";

  // ---------------------------------------------------------------------------
  // 1. Frontend & Backend Parity Across All 6 Required Matrix Scenarios
  // ---------------------------------------------------------------------------
  await test("Parity 1: Standard ₹1,499 + Active Offer ₹1 -> effectivePrice=1, paise=100", () => {
    for (const expiry of [null, futureExpiry]) {
      const serverRes = calculateAuthoritativeCoursePrice({
        price: 1499,
        offer_price: 1,
        offer_expires_at: expiry,
        currency: "INR"
      });
      const uiRes = evaluateCoursePricing({
        price: 1499,
        offerPrice: 1,
        offerExpiresAt: expiry,
        currency: "INR"
      });
      assert.equal(serverRes.pricingError, null);
      assert.equal(uiRes.pricingError, null);
      assert.equal(serverRes.effectivePrice, 1);
      assert.equal(uiRes.effectivePrice, 1);
      assert.equal(uiRes.amountInPaise, 100);
      assert.equal(serverRes.isOfferValid, true);
      assert.equal(uiRes.isOfferValid, true);
      assert.equal(formatCoursePriceDisplay(uiRes.effectivePrice), "₹1");
    }
  });

  await test("Parity 2: Standard ₹1,499 + Active Offer ₹499 -> effectivePrice=499, paise=49900", () => {
    const serverRes = calculateAuthoritativeCoursePrice({
      price: 1499,
      offer_price: 499,
      offer_expires_at: futureExpiry,
      currency: "INR"
    });
    const uiRes = evaluateCoursePricing({
      price: 1499,
      offerPrice: 499,
      offerExpiresAt: futureExpiry,
      currency: "INR"
    });
    assert.equal(serverRes.pricingError, null);
    assert.equal(uiRes.pricingError, null);
    assert.equal(serverRes.effectivePrice, 499);
    assert.equal(uiRes.effectivePrice, 499);
    assert.equal(uiRes.amountInPaise, 49900);
    assert.equal(serverRes.isOfferValid, true);
    assert.equal(uiRes.isOfferValid, true);
    assert.equal(formatCoursePriceDisplay(uiRes.effectivePrice), "₹499");
  });

  await test("Parity 3: Standard ₹1,499 + No Offer -> effectivePrice=1499, paise=149900", () => {
    for (const offerVal of [null, undefined]) {
      const serverRes = calculateAuthoritativeCoursePrice({
        price: 1499,
        offer_price: offerVal,
        offer_expires_at: null,
        currency: "INR"
      });
      const uiRes = evaluateCoursePricing({
        price: 1499,
        offerPrice: offerVal,
        offerExpiresAt: null,
        currency: "INR"
      });
      assert.equal(serverRes.pricingError, null);
      assert.equal(uiRes.pricingError, null);
      assert.equal(serverRes.effectivePrice, 1499);
      assert.equal(uiRes.effectivePrice, 1499);
      assert.equal(uiRes.amountInPaise, 149900);
      assert.equal(serverRes.isOfferValid, false);
      assert.equal(uiRes.isOfferValid, false);
      assert.equal(formatCoursePriceDisplay(uiRes.effectivePrice), "₹1,499");
    }
  });

  await test("Parity 4: Standard ₹1,499 + Expired Offer ₹1 -> both UI & server revert to ₹1,499 (149900 paise)", () => {
    const serverRes = calculateAuthoritativeCoursePrice({
      price: 1499,
      offer_price: 1,
      offer_expires_at: pastExpiry,
      currency: "INR"
    });
    const uiRes = evaluateCoursePricing({
      price: 1499,
      offerPrice: 1,
      offerExpiresAt: pastExpiry,
      currency: "INR"
    });
    assert.equal(serverRes.pricingError, null);
    assert.equal(uiRes.pricingError, null);
    assert.equal(serverRes.effectivePrice, 1499);
    assert.equal(uiRes.effectivePrice, 1499);
    assert.equal(uiRes.amountInPaise, 149900);
    assert.equal(serverRes.isOfferValid, false);
    assert.equal(uiRes.isOfferValid, false);
    assert.equal(uiRes.isOfferExpired, true);
    assert.equal(formatCoursePriceDisplay(uiRes.effectivePrice), "₹1,499");
  });

  await test("Parity 5: Standard ₹1,499 + Offer ₹0 -> active offer resolves to Free (0 paise); expired reverts to ₹1,499", () => {
    const activeFreeServer = calculateAuthoritativeCoursePrice({
      price: 1499,
      offer_price: 0,
      offer_expires_at: futureExpiry,
      currency: "INR"
    });
    const activeFreeUi = evaluateCoursePricing({
      price: 1499,
      offerPrice: 0,
      offerExpiresAt: futureExpiry,
      currency: "INR"
    });
    assert.equal(activeFreeServer.pricingError, null);
    assert.equal(activeFreeUi.pricingError, null);
    assert.equal(activeFreeServer.effectivePrice, 0);
    assert.equal(activeFreeServer.isFree, true);
    assert.equal(activeFreeServer.isOfferValid, true);
    assert.equal(activeFreeUi.effectivePrice, 0);
    assert.equal(activeFreeUi.isFree, true);
    assert.equal(activeFreeUi.amountInPaise, 0);
    assert.equal(formatCoursePriceDisplay(activeFreeUi.effectivePrice), "Free");

    const expiredFreeServer = calculateAuthoritativeCoursePrice({
      price: 1499,
      offer_price: 0,
      offer_expires_at: pastExpiry,
      currency: "INR"
    });
    const expiredFreeUi = evaluateCoursePricing({
      price: 1499,
      offerPrice: 0,
      offerExpiresAt: pastExpiry,
      currency: "INR"
    });
    assert.equal(expiredFreeServer.effectivePrice, 1499);
    assert.equal(expiredFreeServer.isFree, false);
    assert.equal(expiredFreeUi.effectivePrice, 1499);
    assert.equal(expiredFreeUi.amountInPaise, 149900);
  });

  await test("Parity 6: Standard ₹1,499 + Invalid Offers -> fail closed with pricingError on both UI & server", () => {
    const invalidCases: Array<Record<string, any>> = [
      { price: 1499, offer_price: -1, offer_expires_at: null },
      { price: 1499, offer_price: -10.5, offer_expires_at: futureExpiry },
      { price: 1499, offer_price: Number.NaN, offer_expires_at: null },
      { price: 1499, offer_price: "abc", offer_expires_at: null },
      { price: 1499, offer_price: 1.999, offer_expires_at: null },
      { price: 1499, offer_price: 2000, offer_expires_at: null }, // > base price
      { price: 1499, offer_price: true, offer_expires_at: null },
      { price: 1499, offer_price: 1, offer_expires_at: "not-a-valid-date" },
      { price: 1499, offer_price: 1, offer_expires_at: "2026-02-30" }
    ];

    for (const c of invalidCases) {
      const serverRes = calculateAuthoritativeCoursePrice({ ...c, currency: "INR" });
      const uiRes = evaluateCoursePricing({
        price: c.price,
        offerPrice: c.offer_price,
        offerExpiresAt: c.offer_expires_at,
        currency: "INR"
      });
      assert.ok(serverRes.pricingError, `Server must reject invalid offer config: ${JSON.stringify(c)}`);
      assert.ok(uiRes.pricingError, `UI must reject invalid offer config: ${JSON.stringify(c)}`);
      assert.equal(uiRes.amountInPaise, 0);
    }
  });

  // ---------------------------------------------------------------------------
  // 2. IST Date-Only Expiry & Explicit NULL Clearing in Course Payload Mapper
  // ---------------------------------------------------------------------------
  await test("Admin Date & NULL Persistence: YYYY-MM-DD normalizes to IST EOD and clearing fields emits explicit NULL", () => {
    const normalized = normalizeOfferExpiryInputToIso("2026-12-11");
    assert.equal(normalized, "2026-12-11T18:29:59.999Z");
    assert.equal(formatOfferExpiryForDateInput(normalized), "2026-12-11");

    // 23:59:00 IST on 2026-12-11 must still be active
    const duringSelectedDayMs = Date.parse("2026-12-11T23:59:00+05:30");
    const afterSelectedDayMs = Date.parse("2026-12-12T00:00:01+05:30");

    const activeAtNight = calculateAuthoritativeCoursePrice(
      { price: 1499, offer_price: 1, offer_expires_at: "2026-12-11", currency: "INR" },
      duringSelectedDayMs
    );
    assert.equal(activeAtNight.effectivePrice, 1);
    assert.equal(activeAtNight.isOfferValid, true);

    const expiredNextDay = calculateAuthoritativeCoursePrice(
      { price: 1499, offer_price: 1, offer_expires_at: "2026-12-11", currency: "INR" },
      afterSelectedDayMs
    );
    assert.equal(expiredNextDay.effectivePrice, 1499);
    assert.equal(expiredNextDay.isOfferValid, false);

    // Clearing offerPrice & offerExpiresAt in Admin editor must serialize explicit null keys
    const clearedPayload = mapCourseToDbPayload({
      price: 1499,
      offerPrice: null,
      offerExpiresAt: null
    });
    assert.equal(Object.prototype.hasOwnProperty.call(clearedPayload, "offer_price"), true);
    assert.equal(clearedPayload.offer_price, null);
    assert.equal(Object.prototype.hasOwnProperty.call(clearedPayload, "offer_expires_at"), true);
    assert.equal(clearedPayload.offer_expires_at, null);

    // Setting date-only offerExpiresAt normalizes cleanly
    const activePayload = mapCourseToDbPayload({
      price: 1499,
      offerPrice: 1,
      offerExpiresAt: "2026-12-11"
    });
    assert.equal(activePayload.offer_price, 1);
    assert.equal(activePayload.offer_expires_at, "2026-12-11T18:29:59.999Z");
  });

  // ---------------------------------------------------------------------------
  // 3. HTTP Route & Razorpay Gateway Integration Tests
  // ---------------------------------------------------------------------------
  const harness = createHarness();
  setMockSupabaseServerClient(harness.supabaseClient as any);
  setMockRazorpayClient(harness.razorpayMock as any);
  const server = await startTestServer();

  try {
    const course = harness.state.courses[0];

    await test("Route 1: Standard ₹1,499 + Active Offer ₹1 -> razorpay.orders.create receives amount=100 paise", async () => {
      course.price = 1499;
      course.offer_price = 1;
      course.offer_expires_at = futureExpiry;

      const beforeCalls = harness.ordersCreateCalls.length;
      const res = await postJson(
        server.baseUrl,
        "/api/payments/create-course-order",
        { courseId: COURSE_BASE_UUID },
        { Authorization: "Bearer jwt-user-1" }
      );

      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.amount, 100);
      assert.equal(res.body.currency, "INR");
      assert.equal(res.body.effectivePrice, 1);
      assert.equal(res.body.basePrice, 1499);
      assert.equal(res.body.isOfferValid, true);
      assert.equal(harness.ordersCreateCalls.length, beforeCalls + 1);
      assert.equal(harness.ordersCreateCalls[beforeCalls].amount, 100);
      assert.equal(harness.ordersCreateCalls[beforeCalls].currency, "INR");
    });

    await test("Route 2: Standard ₹1,499 + Active Offer ₹499 -> razorpay.orders.create receives amount=49900 paise", async () => {
      course.price = 1499;
      course.offer_price = 499;
      course.offer_expires_at = futureExpiry;

      const beforeCalls = harness.ordersCreateCalls.length;
      const res = await postJson(
        server.baseUrl,
        "/api/payments/create-course-order",
        { courseId: COURSE_BASE_UUID },
        { Authorization: "Bearer jwt-user-1" }
      );

      assert.equal(res.status, 200);
      assert.equal(res.body.amount, 49900);
      assert.equal(res.body.effectivePrice, 499);
      assert.equal(harness.ordersCreateCalls.length, beforeCalls + 1);
      assert.equal(harness.ordersCreateCalls[beforeCalls].amount, 49900);
    });

    await test("Route 3: Standard ₹1,499 + No Offer -> razorpay.orders.create receives amount=149900 paise", async () => {
      course.price = 1499;
      course.offer_price = null;
      course.offer_expires_at = null;

      const beforeCalls = harness.ordersCreateCalls.length;
      const res = await postJson(
        server.baseUrl,
        "/api/payments/create-course-order",
        { courseId: COURSE_BASE_UUID },
        { Authorization: "Bearer jwt-user-1" }
      );

      assert.equal(res.status, 200);
      assert.equal(res.body.amount, 149900);
      assert.equal(res.body.effectivePrice, 1499);
      assert.equal(res.body.isOfferValid, false);
      assert.equal(harness.ordersCreateCalls.length, beforeCalls + 1);
      assert.equal(harness.ordersCreateCalls[beforeCalls].amount, 149900);
    });

    await test("Route 4: Standard ₹1,499 + Expired Offer ₹1 -> razorpay.orders.create receives amount=149900 paise", async () => {
      course.price = 1499;
      course.offer_price = 1;
      course.offer_expires_at = pastExpiry;

      const beforeCalls = harness.ordersCreateCalls.length;
      const res = await postJson(
        server.baseUrl,
        "/api/payments/create-course-order",
        { courseId: COURSE_BASE_UUID },
        { Authorization: "Bearer jwt-user-1" }
      );

      assert.equal(res.status, 200);
      assert.equal(res.body.amount, 149900);
      assert.equal(res.body.effectivePrice, 1499);
      assert.equal(res.body.isOfferValid, false);
      assert.equal(harness.ordersCreateCalls.length, beforeCalls + 1);
      assert.equal(harness.ordersCreateCalls[beforeCalls].amount, 149900);
    });

    await test("Route 5: Standard ₹1,499 + Active Offer ₹0 -> HTTP 400 free course, 0 Razorpay orders created", async () => {
      course.price = 1499;
      course.offer_price = 0;
      course.offer_expires_at = futureExpiry;

      const beforeCalls = harness.ordersCreateCalls.length;
      const res = await postJson(
        server.baseUrl,
        "/api/payments/create-course-order",
        { courseId: COURSE_BASE_UUID },
        { Authorization: "Bearer jwt-user-1" }
      );

      assert.equal(res.status, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /free/i);
      assert.equal(harness.ordersCreateCalls.length, beforeCalls);
    });

    await test("Route 6: Standard ₹1,499 + Invalid Offers -> HTTP 400 fail-closed, 0 Razorpay orders & 0 RPC calls", async () => {
      const invalidConfigs: Array<{ offer_price: any; offer_expires_at: string | null }> = [
        { offer_price: -5, offer_expires_at: null },
        { offer_price: 1.999, offer_expires_at: null },
        { offer_price: 2500, offer_expires_at: null },
        { offer_price: "not_a_number", offer_expires_at: null },
        { offer_price: 1, offer_expires_at: "invalid-expiry-date" }
      ];

      for (const cfg of invalidConfigs) {
        course.price = 1499;
        course.offer_price = cfg.offer_price;
        course.offer_expires_at = cfg.offer_expires_at;

        const beforeOrders = harness.ordersCreateCalls.length;
        const beforeRpcs = harness.rpcCalls.length;

        const res = await postJson(
          server.baseUrl,
          "/api/payments/create-course-order",
          { courseId: COURSE_BASE_UUID },
          { Authorization: "Bearer jwt-user-1" }
        );

        assert.equal(res.status, 400);
        assert.equal(res.body.success, false);
        assert.equal(harness.ordersCreateCalls.length, beforeOrders);
        assert.equal(harness.rpcCalls.length, beforeRpcs);
      }
    });

    await test("Tamper Test: Client-supplied amount/price/offerPrice overrides in request body are ignored", async () => {
      course.price = 1499;
      course.offer_price = null;
      course.offer_expires_at = null;

      const beforeOrders = harness.ordersCreateCalls.length;
      const tamperLowRes = await postJson(
        server.baseUrl,
        "/api/payments/create-course-order",
        {
          courseId: COURSE_BASE_UUID,
          amount: 1,
          amountInPaise: 100,
          price: 1,
          offerPrice: 1,
          offer_price: 1,
          effectivePrice: 1
        },
        { Authorization: "Bearer jwt-user-1" }
      );
      assert.equal(tamperLowRes.status, 200);
      assert.equal(tamperLowRes.body.amount, 149900);
      assert.equal(harness.ordersCreateCalls[beforeOrders].amount, 149900);

      // Reverse tamper: course is ₹1 offer, client sends ₹1,499 override
      course.offer_price = 1;
      course.offer_expires_at = futureExpiry;
      const beforeOrders2 = harness.ordersCreateCalls.length;
      const tamperHighRes = await postJson(
        server.baseUrl,
        "/api/payments/create-course-order",
        {
          courseId: COURSE_BASE_UUID,
          amount: 149900,
          price: 1499,
          effectivePrice: 1499
        },
        { Authorization: "Bearer jwt-user-1" }
      );
      assert.equal(tamperHighRes.status, 200);
      assert.equal(tamperHighRes.body.amount, 100);
      assert.equal(harness.ordersCreateCalls[beforeOrders2].amount, 100);
    });

    await test("Verify & Fulfillment 1: ₹1 offer order/payment (100 paise) verifies HMAC + amount and fulfills p_amount=1", async () => {
      course.price = 1499;
      course.offer_price = 1;
      course.offer_expires_at = null;
      harness.state.course_enrollments = [];
      harness.state.payments = [];

      const orderId = "order_offer_1_ok";
      const paymentId = "pay_offer_1_ok";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 100,
        currency: "INR",
        status: "paid",
        notes: { itemType: "course", courseId: COURSE_BASE_UUID, userId: USER_1_ID }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 100,
        currency: "INR",
        status: "captured"
      };

      const beforeRpcs = harness.rpcCalls.length;
      const res = await postJson(
        server.baseUrl,
        "/api/payments/verify-course-payment",
        {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signPaymentHmac(orderId, paymentId),
          courseId: COURSE_BASE_UUID
        },
        { Authorization: "Bearer jwt-user-1" }
      );

      assert.equal(res.status, 200);
      assert.equal(res.body.verified, true);
      assert.equal(res.body.fulfilled, true);
      assert.equal(harness.rpcCalls.length, beforeRpcs + 1);
      assert.equal(harness.rpcCalls[beforeRpcs].fnName, "fulfill_course_enrollment");
      assert.equal(harness.rpcCalls[beforeRpcs].args.p_amount, 1);
    });

    await test("Verify Mismatch Guard: rejects ₹1,499 payment for ₹1 offer and ₹1 payment for ₹1,499 course with 0 RPC calls", async () => {
      // Case A: Course active offer is ₹1, gateway paid ₹1,499
      course.price = 1499;
      course.offer_price = 1;
      course.offer_expires_at = null;

      const orderA = "order_mismatch_a";
      const payA = "pay_mismatch_a";
      harness.razorpayOrders[orderA] = {
        id: orderA,
        amount: 149900,
        currency: "INR",
        status: "paid",
        notes: { itemType: "course", courseId: COURSE_BASE_UUID, userId: USER_1_ID }
      };
      harness.razorpayPayments[payA] = {
        id: payA,
        order_id: orderA,
        amount: 149900,
        currency: "INR",
        status: "captured"
      };

      const rpcsBeforeA = harness.rpcCalls.length;
      const resA = await postJson(
        server.baseUrl,
        "/api/payments/verify-course-payment",
        {
          razorpay_order_id: orderA,
          razorpay_payment_id: payA,
          razorpay_signature: signPaymentHmac(orderA, payA),
          courseId: COURSE_BASE_UUID
        },
        { Authorization: "Bearer jwt-user-1" }
      );
      assert.equal(resA.status, 400);
      assert.equal(harness.rpcCalls.length, rpcsBeforeA);

      // Case B: Offer expired (effective ₹1,499), gateway only paid ₹1
      course.offer_expires_at = pastExpiry;
      const orderB = "order_mismatch_b";
      const payB = "pay_mismatch_b";
      harness.razorpayOrders[orderB] = {
        id: orderB,
        amount: 100,
        currency: "INR",
        status: "paid",
        notes: { itemType: "course", courseId: COURSE_BASE_UUID, userId: USER_1_ID }
      };
      harness.razorpayPayments[payB] = {
        id: payB,
        order_id: orderB,
        amount: 100,
        currency: "INR",
        status: "captured"
      };

      const rpcsBeforeB = harness.rpcCalls.length;
      const resB = await postJson(
        server.baseUrl,
        "/api/payments/verify-course-payment",
        {
          razorpay_order_id: orderB,
          razorpay_payment_id: payB,
          razorpay_signature: signPaymentHmac(orderB, payB),
          courseId: COURSE_BASE_UUID
        },
        { Authorization: "Bearer jwt-user-1" }
      );
      assert.equal(resB.status, 400);
      assert.equal(harness.rpcCalls.length, rpcsBeforeB);

      // Case C: Invalid offer price configuration fails closed on verify
      course.offer_price = -10;
      course.offer_expires_at = null;
      const rpcsBeforeC = harness.rpcCalls.length;
      const resC = await postJson(
        server.baseUrl,
        "/api/payments/verify-course-payment",
        {
          razorpay_order_id: orderB,
          razorpay_payment_id: payB,
          razorpay_signature: signPaymentHmac(orderB, payB),
          courseId: COURSE_BASE_UUID
        },
        { Authorization: "Bearer jwt-user-1" }
      );
      assert.equal(resC.status, 400);
      assert.equal(harness.rpcCalls.length, rpcsBeforeC);
    });

    await test("Webhook Parity: ₹1 (100 paise) payment.captured fulfills p_amount=1; mismatched/invalid fails closed", async () => {
      course.price = 1499;
      course.offer_price = 1;
      course.offer_expires_at = futureExpiry;
      harness.state.course_enrollments = [];
      harness.state.payments = [];

      const orderOk = "order_wh_offer_1";
      const payOk = "pay_wh_offer_1";
      harness.razorpayOrders[orderOk] = {
        id: orderOk,
        amount: 100,
        currency: "INR",
        notes: { itemType: "course", courseId: COURSE_BASE_UUID, userId: USER_1_ID }
      };
      harness.razorpayPayments[payOk] = {
        id: payOk,
        order_id: orderOk,
        amount: 100,
        currency: "INR",
        status: "captured",
        notes: { itemType: "course", courseId: COURSE_BASE_UUID, userId: USER_1_ID }
      };

      const rpcsBeforeOk = harness.rpcCalls.length;
      const whOk = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: harness.razorpayPayments[payOk] } }
      });
      assert.equal(whOk.status, 200);
      assert.equal(whOk.body.fulfilled, true);
      assert.equal(harness.rpcCalls.length, rpcsBeforeOk + 1);
      assert.equal(harness.rpcCalls[rpcsBeforeOk].args.p_amount, 1);

      // Mismatched 149900 webhook payment vs ₹1 offer -> rejected with 0 RPC calls
      const orderBad = "order_wh_mismatch_1499";
      const payBad = "pay_wh_mismatch_1499";
      harness.razorpayOrders[orderBad] = {
        id: orderBad,
        amount: 149900,
        currency: "INR",
        notes: { itemType: "course", courseId: COURSE_BASE_UUID, userId: USER_1_ID }
      };
      harness.razorpayPayments[payBad] = {
        id: payBad,
        order_id: orderBad,
        amount: 149900,
        currency: "INR",
        status: "captured",
        notes: { itemType: "course", courseId: COURSE_BASE_UUID, userId: USER_1_ID }
      };

      const rpcsBeforeBad = harness.rpcCalls.length;
      const whBad = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: harness.razorpayPayments[payBad] } }
      });
      assert.equal(whBad.status, 200);
      assert.equal(whBad.body.fulfilled, false);
      assert.equal(whBad.body.code, "AMOUNT_MISMATCH");
      assert.equal(harness.rpcCalls.length, rpcsBeforeBad);

      // Invalid offer configuration on webhook -> fail closed, 0 RPC calls
      course.offer_price = 2500;
      const rpcsBeforeInvalid = harness.rpcCalls.length;
      const whInvalid = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: harness.razorpayPayments[payBad] } }
      });
      assert.equal(whInvalid.status, 200);
      assert.equal(whInvalid.body.fulfilled, false);
      assert.equal(whInvalid.body.code, "AMOUNT_MISMATCH");
      assert.equal(harness.rpcCalls.length, rpcsBeforeInvalid);
    });
  } finally {
    await server.close();
  }

  console.log(`\n=== SUMMARY: ${passed}/${total} PASSED ===`);
  if (passed !== total) {
    process.exit(1);
  }
}

runTests();
