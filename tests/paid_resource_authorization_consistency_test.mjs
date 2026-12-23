/**
 * DIGITALMUID V4.3 — PAID RESOURCE AUTHORIZATION CONSISTENCY TEST SUITE
 *
 * Tests the single shared authorization rule (`authorizePaidResourceTransaction`)
 * across:
 *   - POST /api/payments/verify-resource-payment
 *   - POST /api/payments/recover-lead
 *   - GET  /api/payments/verify-purchase-status
 *   - POST /api/payments/get-resource-download-url
 *   - GET/POST /api/payments/bundle-files
 *   - POST /api/payments/create-resource-order
 *   - fulfillResourcePurchase() in server/paymentFulfillment.js
 *
 * Strictly offline & isolated: no SQL, no Supabase production access, no Razorpay API calls.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import express from "express";

// Offline test secrets configured before importing server modules
process.env.NODE_ENV = "test";
process.env.RAZORPAY_KEY_ID = "rzp_test_consistency_key";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_consistency_secret_445566";
process.env.SUPABASE_URL = "http://127.0.0.1:54321";
process.env.VITE_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.offline_service_role";
process.env.RESOURCE_TOKEN_HMAC_SECRET = "offline_resource_hmac_secret_minimum_32_bytes_length_01";
process.env.ASSET_TOKEN_HMAC_SECRET = "offline_asset_hmac_secret_minimum_32_bytes_length_02";
process.env.INVOICE_TOKEN_HMAC_SECRET = "offline_invoice_hmac_secret_minimum_32_bytes_length_03";

// Ensure historical order IDs start UNSET to verify fail-closed default first
delete process.env.HISTORICAL_BUNDLE_ORDER_ID_PAY_TVIAF7LBAJQQS2;
delete process.env.HISTORICAL_BUNDLE_ORDER_ID_PAY_TTGRSHGFXL5WE7;

import paymentRoutes from "../server/paymentRoutes.js";
import { setMockRazorpayClient } from "../server/razorpay.js";
import { setMockSupabaseServerClient } from "../server/supabaseServer.js";
import {
  BUNDLE_RESOURCE_UUID,
  BUNDLE_RESOURCE_SLUG,
  AUTHORIZED_HISTORICAL_BUNDLE_PROMO_PAYMENTS,
  isAuthorizedHistoricalBundlePromoPayment,
  getAllowedResourcePaise,
  authorizePaidResourceTransaction,
  fulfillResourcePurchase
} from "../server/paymentFulfillment.js";
import { generateGuestResourceToken } from "../server/resourceToken.js";

const BUNDLE_ID = BUNDLE_RESOURCE_UUID;
const WORKBOOK_ID = "27ef2c04-4d4a-4dbe-a702-d4013b2542b9";
const FREE_RESOURCE_ID = "e1000000-0000-4000-8000-000000000099";

const HIST_1_PAYMENT_ID = "pay_TvIaF7lBajQqS2";
const HIST_1_USER_ID = "eb31b478-7f46-42b9-a6b7-861bb974cf04";
const HIST_1_TEST_ORDER_ID = "order_TvIa7bFk8diZtk";

const HIST_2_PAYMENT_ID = "pay_TtGrshgFXL5We7";
const HIST_2_USER_ID = "c7dc1a9c-3ce5-4aca-96c0-a3641b85de16";
const HIST_2_TEST_ORDER_ID = "order_TtGrWbg8gyMdFv";

const NEW_BUYER_ID = "30000000-0000-4000-8000-000000000003";
const WRONG_USER_ID = "40000000-0000-4000-8000-000000000004";
const STUDENT_USER_ID = "50000000-0000-4000-8000-000000000005";

const TOKEN_MAP = {
  "tok-hist-1": { id: HIST_1_USER_ID, email: "hist1@example.com", user_metadata: { role: "student" } },
  "tok-hist-2": { id: HIST_2_USER_ID, email: "hist2@example.com", user_metadata: { role: "student" } },
  "tok-new-buyer": { id: NEW_BUYER_ID, email: "buyer@example.com", user_metadata: { role: "student" } },
  "tok-wrong-user": { id: WRONG_USER_ID, email: "wrong@example.com", user_metadata: { role: "student" } },
  "tok-student": { id: STUDENT_USER_ID, email: "student@example.com", user_metadata: { role: "student" } }
};

function signPaymentHmac(orderId, paymentId) {
  return crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

function createQueryBuilder(tableName, state) {
  const filters = [];
  let pendingInsert = null;

  const matches = (row) => filters.every((fn) => fn(row));

  const builder = {
    select() { return builder; },
    eq(col, val) { filters.push((r) => r?.[col] === val); return builder; },
    in(col, vals) { filters.push((r) => Array.isArray(vals) && vals.includes(r?.[col])); return builder; },
    ilike(col, pattern) {
      const needle = String(pattern || "").replace(/%/g, "").toLowerCase();
      filters.push((r) => String(r?.[col] || "").toLowerCase().includes(needle));
      return builder;
    },
    limit() { return builder; },
    insert(payload) {
      pendingInsert = payload;
      const rows = state[tableName] || (state[tableName] = []);
      rows.push(payload);
      return builder;
    },
    async maybeSingle() {
      if (pendingInsert) return { data: pendingInsert, error: null };
      const rows = (state[tableName] || []).filter(matches);
      return { data: rows[0] || null, error: null };
    },
    then(resolve, reject) {
      const result = pendingInsert
        ? { data: pendingInsert, error: null }
        : { data: (state[tableName] || []).filter(matches), error: null };
      return Promise.resolve(result).then(resolve, reject);
    }
  };
  return builder;
}

function createHarness() {
  const rpcCalls = [];
  const state = {
    resources: [
      {
        id: BUNDLE_ID,
        slug: BUNDLE_RESOURCE_SLUG,
        title: "Meta Ads Campaign Planner Bundle",
        status: "published",
        access_type: "paid",
        price: 299,
        currency: "INR"
      },
      {
        id: WORKBOOK_ID,
        slug: "meta-ads-campaign-planner-workbook",
        title: "Meta Ads Campaign Planner Workbook",
        status: "published",
        access_type: "paid",
        price: 129,
        currency: "INR"
      },
      {
        id: FREE_RESOURCE_ID,
        slug: "free-meta-ads-guide",
        title: "Free Meta Ads Guide",
        status: "published",
        access_type: "free",
        price: 0,
        currency: "INR",
        file_url: "https://example.com/free-meta-ads-guide.pdf"
      }
    ],
    resource_purchases: [],
    payments: [],
    credit_notes: [],
    crm_leads: []
  };

  const mockSupabase = {
    auth: {
      async getUser(token) {
        const user = TOKEN_MAP[token];
        if (!user) return { data: { user: null }, error: new Error("Invalid token") };
        return { data: { user }, error: null };
      }
    },
    from(tableName) {
      return createQueryBuilder(tableName, state);
    },
    async rpc(fnName, args) {
      rpcCalls.push({ fnName, args });
      if (fnName === "fulfill_resource_purchase") {
        const purchase = {
          id: crypto.randomUUID(),
          user_id: args.p_user_id,
          resource_id: args.p_resource_id,
          amount: args.p_amount,
          currency: args.p_currency,
          razorpay_order_id: args.p_order_id,
          razorpay_payment_id: args.p_payment_id,
          customer_email: args.p_customer_email,
          customer_phone: args.p_customer_phone,
          status: "active"
        };
        const payment = {
          id: crypto.randomUUID(),
          user_id: args.p_user_id,
          item_type: "resource",
          item_id: args.p_resource_id,
          amount: args.p_amount,
          currency: args.p_currency,
          razorpay_order_id: args.p_order_id,
          razorpay_payment_id: args.p_payment_id,
          status: "captured",
          refund_amount: 0
        };
        state.resource_purchases.push(purchase);
        state.payments.push(payment);
        return {
          data: { success: true, already_fulfilled: false, purchase, payment },
          error: null
        };
      }
      return { data: null, error: new Error(`Unexpected RPC: ${fnName}`) };
    },
    storage: {
      from() {
        return {
          async createSignedUrl(objectPath) {
            return {
              data: { signedUrl: `https://storage.local.test/signed/${objectPath}` },
              error: null
            };
          }
        };
      }
    }
  };

  const orders = new Map();
  const payments = new Map();
  const mockRazorpay = {
    orders: {
      async create(opts) {
        const id = `order_Created_${Date.now()}`;
        const order = { id, ...opts };
        orders.set(id, order);
        return order;
      },
      async fetch(id) {
        if (!orders.has(id)) throw new Error(`Order not found: ${id}`);
        return orders.get(id);
      }
    },
    payments: {
      async fetch(id) {
        if (!payments.has(id)) throw new Error(`Payment not found: ${id}`);
        return payments.get(id);
      }
    }
  };

  setMockSupabaseServerClient(mockSupabase);
  setMockRazorpayClient(mockRazorpay);
  return { state, rpcCalls, orders, payments };
}

async function startServer() {
  const app = express();
  app.use(express.json());
  app.use("/api/payments", paymentRoutes);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/api/payments`;
  return { server, baseUrl };
}

async function reqJson(baseUrl, method, route, { body, token, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

async function runTests() {
  const results = [];
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      results.push({ name, status: "PASS" });
      console.log(`  PASS: ${name}`);
    } catch (err) {
      failed++;
      results.push({ name, status: "FAIL", error: err?.message || String(err) });
      console.error(`  FAIL: ${name} -> ${err?.message || err}`);
    }
  }

  const { server, baseUrl } = await startServer();

  try {
    console.log("=== PAID RESOURCE AUTHORIZATION CONSISTENCY TEST SUITE ===\n");

    // Pre-check: wrong order IDs fail closed by default
    await test("0. Incorrect historical order IDs fail closed", async () => {
      assert.equal(AUTHORIZED_HISTORICAL_BUNDLE_PROMO_PAYMENTS[HIST_1_PAYMENT_ID].orderId, HIST_1_TEST_ORDER_ID);
      assert.equal(AUTHORIZED_HISTORICAL_BUNDLE_PROMO_PAYMENTS[HIST_2_PAYMENT_ID].orderId, HIST_2_TEST_ORDER_ID);
      const decision = authorizePaidResourceTransaction({
        resourceId: BUNDLE_ID,
        expectedPaise: 29900,
        amountPaise: 100,
        currency: "INR",
        paymentId: HIST_1_PAYMENT_ID,
        orderId: "order_WrongOrder12345",
        userId: HIST_1_USER_ID,
        paymentStatus: "captured",
        purchaseStatus: "active"
      });
      assert.equal(decision.authorized, false);
      assert.equal(decision.reason, "AMOUNT_MISMATCH");
    });

    // Enable synthetic test-only order ID bindings ONLY for the offline suite
    process.env.HISTORICAL_BUNDLE_ORDER_ID_PAY_TVIAF7LBAJQQS2 = HIST_1_TEST_ORDER_ID;
    process.env.HISTORICAL_BUNDLE_ORDER_ID_PAY_TTGRSHGFXL5WE7 = HIST_2_TEST_ORDER_ID;

    // -------------------------------------------------------------------------
    // 1. Historical purchase 1 — authorized
    // -------------------------------------------------------------------------
    await test("1. Historical purchase 1 — authorized across all routes & fulfillment", async () => {
      const h = createHarness();
      h.state.resource_purchases.push({
        id: "pur_h1",
        user_id: HIST_1_USER_ID,
        resource_id: BUNDLE_ID,
        amount: 1,
        currency: "INR",
        razorpay_order_id: HIST_1_TEST_ORDER_ID,
        razorpay_payment_id: HIST_1_PAYMENT_ID,
        customer_email: "hist1@example.com",
        status: "active"
      });
      h.state.payments.push({
        id: "pay_row_h1",
        user_id: HIST_1_USER_ID,
        item_type: "resource",
        item_id: BUNDLE_ID,
        amount: 1,
        currency: "INR",
        razorpay_order_id: HIST_1_TEST_ORDER_ID,
        razorpay_payment_id: HIST_1_PAYMENT_ID,
        status: "captured",
        refund_amount: 0
      });
      h.orders.set(HIST_1_TEST_ORDER_ID, {
        id: HIST_1_TEST_ORDER_ID,
        amount: 100,
        currency: "INR",
        notes: { itemType: "resource", resourceId: BUNDLE_ID, userId: HIST_1_USER_ID, customerEmail: "hist1@example.com" }
      });
      h.payments.set(HIST_1_PAYMENT_ID, {
        id: HIST_1_PAYMENT_ID,
        order_id: HIST_1_TEST_ORDER_ID,
        amount: 100,
        currency: "INR",
        status: "captured",
        amount_refunded: 0
      });

      const statusRes = await reqJson(
        baseUrl, "GET",
        `/verify-purchase-status?resourceId=${BUNDLE_ID}&orderId=${HIST_1_TEST_ORDER_ID}&paymentId=${HIST_1_PAYMENT_ID}`,
        { token: "tok-hist-1" }
      );
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.json?.verified, true);

      const dlRes = await reqJson(baseUrl, "POST", "/get-resource-download-url", {
        token: "tok-hist-1",
        body: { resourceId: BUNDLE_ID, orderId: HIST_1_TEST_ORDER_ID, paymentId: HIST_1_PAYMENT_ID }
      });
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.json?.success, true);

      const bundleRes = await reqJson(baseUrl, "POST", "/get-bundle-files", {
        token: "tok-hist-1",
        body: { orderId: HIST_1_TEST_ORDER_ID, paymentId: HIST_1_PAYMENT_ID }
      });
      assert.equal(bundleRes.status, 200);
      assert.equal(bundleRes.json?.authorized, true);
      assert.equal(bundleRes.json?.files?.length, 4);

      const bundleOwnRes = await reqJson(baseUrl, "GET", "/bundle-files", { token: "tok-hist-1" });
      assert.equal(bundleOwnRes.status, 200);
      assert.equal(bundleOwnRes.json?.authorized, true);

      const verifyRes = await reqJson(baseUrl, "POST", "/verify-resource-payment", {
        token: "tok-hist-1",
        body: {
          razorpay_order_id: HIST_1_TEST_ORDER_ID,
          razorpay_payment_id: HIST_1_PAYMENT_ID,
          razorpay_signature: signPaymentHmac(HIST_1_TEST_ORDER_ID, HIST_1_PAYMENT_ID),
          resourceId: BUNDLE_ID,
          customerDetails: { email: "hist1@example.com", name: "Hist One" }
        }
      });
      assert.equal(verifyRes.status, 200);
      assert.equal(verifyRes.json?.fulfilled, true);

      const leadRes = await reqJson(baseUrl, "POST", "/recover-lead", {
        token: "tok-hist-1",
        body: {
          orderId: HIST_1_TEST_ORDER_ID,
          paymentId: HIST_1_PAYMENT_ID,
          resourceId: BUNDLE_ID,
          customerDetails: { email: "hist1@example.com", name: "Hist One" }
        }
      });
      assert.equal(leadRes.status, 200);
      assert.equal(leadRes.json?.payment_verified, true);
    });

    // -------------------------------------------------------------------------
    // 2. Historical purchase 2 — authorized
    // -------------------------------------------------------------------------
    await test("2. Historical purchase 2 — authorized across shared rule & bundle access", async () => {
      const h = createHarness();
      h.state.resource_purchases.push({
        id: "pur_h2",
        user_id: HIST_2_USER_ID,
        resource_id: BUNDLE_ID,
        amount: 1,
        currency: "INR",
        razorpay_order_id: HIST_2_TEST_ORDER_ID,
        razorpay_payment_id: HIST_2_PAYMENT_ID,
        customer_email: "hist2@example.com",
        status: "active"
      });
      h.state.payments.push({
        id: "pay_row_h2",
        user_id: HIST_2_USER_ID,
        item_type: "resource",
        item_id: BUNDLE_ID,
        amount: 1,
        currency: "INR",
        razorpay_order_id: HIST_2_TEST_ORDER_ID,
        razorpay_payment_id: HIST_2_PAYMENT_ID,
        status: "captured",
        refund_amount: 0
      });

      const decision = authorizePaidResourceTransaction({
        resourceId: BUNDLE_ID,
        expectedPaise: 29900,
        amountPaise: 100,
        currency: "INR",
        paymentId: HIST_2_PAYMENT_ID,
        orderId: HIST_2_TEST_ORDER_ID,
        userId: HIST_2_USER_ID,
        paymentStatus: "captured",
        purchaseStatus: "active"
      });
      assert.equal(decision.authorized, true);
      assert.equal(decision.isHistoricalPromo, true);

      const statusRes = await reqJson(baseUrl, "GET", `/verify-purchase-status?resourceId=${BUNDLE_ID}`, {
        token: "tok-hist-2"
      });
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.json?.verified, true);

      const bundleRes = await reqJson(baseUrl, "GET", "/bundle-files", { token: "tok-hist-2" });
      assert.equal(bundleRes.status, 200);
      assert.equal(bundleRes.json?.authorized, true);
      assert.equal(bundleRes.json?.files?.length, 4);

      const dlChildRes = await reqJson(baseUrl, "POST", "/get-resource-download-url", {
        token: "tok-hist-2",
        body: { resourceId: WORKBOOK_ID }
      });
      assert.equal(dlChildRes.status, 200);
      assert.equal(dlChildRes.json?.success, true);
    });

    // -------------------------------------------------------------------------
    // 3. New exact-price purchase — authorized
    // -------------------------------------------------------------------------
    await test("3. New exact-price purchase (₹299) — authorized across all routes", async () => {
      const h = createHarness();
      const orderId = "order_NewExact299";
      const paymentId = "pay_NewExact299";
      h.orders.set(orderId, {
        id: orderId,
        amount: 29900,
        currency: "INR",
        notes: { itemType: "resource", resourceId: BUNDLE_ID, userId: NEW_BUYER_ID, customerEmail: "buyer@example.com" }
      });
      h.payments.set(paymentId, {
        id: paymentId,
        order_id: orderId,
        amount: 29900,
        currency: "INR",
        status: "captured",
        amount_refunded: 0
      });

      const verifyRes = await reqJson(baseUrl, "POST", "/verify-resource-payment", {
        token: "tok-new-buyer",
        body: {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signPaymentHmac(orderId, paymentId),
          resourceId: BUNDLE_ID,
          customerDetails: { email: "buyer@example.com", name: "New Buyer" }
        }
      });
      assert.equal(verifyRes.status, 200);
      assert.equal(verifyRes.json?.fulfilled, true);

      const bundleRes = await reqJson(baseUrl, "GET", "/bundle-files", { token: "tok-new-buyer" });
      assert.equal(bundleRes.status, 200);
      assert.equal(bundleRes.json?.authorized, true);

      const dlRes = await reqJson(baseUrl, "POST", "/get-resource-download-url", {
        token: "tok-new-buyer",
        body: { resourceId: BUNDLE_ID, orderId, paymentId }
      });
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.json?.success, true);

      const statusRes = await reqJson(
        baseUrl, "GET",
        `/verify-purchase-status?resourceId=${BUNDLE_ID}&orderId=${orderId}&paymentId=${paymentId}`,
        { token: "tok-new-buyer" }
      );
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.json?.verified, true);
    });

    // -------------------------------------------------------------------------
    // 4. Unrelated ₹1 purchase — rejected (even if DB price is still ₹1)
    // -------------------------------------------------------------------------
    await test("4. Unrelated ₹1 purchase — rejected across all routes even when DB price is ₹1", async () => {
      const h = createHarness();
      h.state.resources[0].price = 1; // Simulate stale ₹1 DB row
      const orderId = "order_FakePromo001";
      const paymentId = "pay_FakePromo001";

      // Order creation must still quote ₹299 (29900 paise)
      const createRes = await reqJson(baseUrl, "POST", "/create-resource-order", {
        token: "tok-new-buyer",
        body: { resourceId: BUNDLE_ID, customerDetails: { email: "buyer@example.com" } }
      });
      assert.equal(createRes.status, 200);
      assert.equal(createRes.json?.amount, 29900);

      h.state.resource_purchases.push({
        id: "pur_fake_1",
        user_id: NEW_BUYER_ID,
        resource_id: BUNDLE_ID,
        amount: 1,
        currency: "INR",
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        status: "active"
      });
      h.state.payments.push({
        id: "pay_fake_1",
        user_id: NEW_BUYER_ID,
        item_type: "resource",
        item_id: BUNDLE_ID,
        amount: 1,
        currency: "INR",
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        status: "captured",
        refund_amount: 0
      });
      h.orders.set(orderId, {
        id: orderId,
        amount: 100,
        currency: "INR",
        notes: { itemType: "resource", resourceId: BUNDLE_ID, userId: NEW_BUYER_ID, customerEmail: "buyer@example.com" }
      });
      h.payments.set(paymentId, {
        id: paymentId,
        order_id: orderId,
        amount: 100,
        currency: "INR",
        status: "captured",
        amount_refunded: 0
      });

      const verifyRes = await reqJson(baseUrl, "POST", "/verify-resource-payment", {
        token: "tok-new-buyer",
        body: {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signPaymentHmac(orderId, paymentId),
          resourceId: BUNDLE_ID,
          customerDetails: { email: "buyer@example.com" }
        }
      });
      assert.equal(verifyRes.status, 400);

      const leadRes = await reqJson(baseUrl, "POST", "/recover-lead", {
        token: "tok-new-buyer",
        body: { orderId, paymentId, resourceId: BUNDLE_ID, customerDetails: { email: "buyer@example.com" } }
      });
      assert.equal(leadRes.status, 400);

      const statusRes = await reqJson(
        baseUrl, "GET",
        `/verify-purchase-status?resourceId=${BUNDLE_ID}&orderId=${orderId}&paymentId=${paymentId}`,
        { token: "tok-new-buyer" }
      );
      assert.equal(statusRes.json?.verified, false);

      const dlRes = await reqJson(baseUrl, "POST", "/get-resource-download-url", {
        token: "tok-new-buyer",
        body: { resourceId: BUNDLE_ID, orderId, paymentId }
      });
      assert.equal(dlRes.status, 403);
      assert.equal(dlRes.json?.downloadUrl, undefined);

      const bundleRes = await reqJson(baseUrl, "GET", "/bundle-files", { token: "tok-new-buyer" });
      assert.equal(bundleRes.status, 403);
      assert.equal(bundleRes.json?.files, undefined);

      const fulfillRes = await fulfillResourcePurchase({
        userId: NEW_BUYER_ID,
        resourceId: BUNDLE_ID,
        amount: 1,
        currency: "INR",
        orderId,
        paymentId
      });
      assert.equal(fulfillRes.success, false);
      assert.equal(fulfillRes.code, "AMOUNT_MISMATCH");
    });

    // -------------------------------------------------------------------------
    // 5. Arbitrary positive amount — rejected
    // -------------------------------------------------------------------------
    await test("5. Arbitrary positive amount (₹50) — rejected (no amount > 0 bypass)", async () => {
      const h = createHarness();
      const orderId = "order_Arbitrary50";
      const paymentId = "pay_Arbitrary50";
      h.state.resource_purchases.push({
        id: "pur_50",
        user_id: NEW_BUYER_ID,
        resource_id: BUNDLE_ID,
        amount: 50,
        currency: "INR",
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        status: "active"
      });
      h.state.payments.push({
        id: "pay_50",
        user_id: NEW_BUYER_ID,
        item_type: "resource",
        item_id: BUNDLE_ID,
        amount: 50,
        currency: "INR",
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        status: "captured",
        refund_amount: 0
      });

      const dlRes = await reqJson(baseUrl, "POST", "/get-resource-download-url", {
        token: "tok-new-buyer",
        body: { resourceId: BUNDLE_ID, orderId, paymentId }
      });
      assert.equal(dlRes.status, 403);

      const bundleRes = await reqJson(baseUrl, "POST", "/get-bundle-files", {
        token: "tok-new-buyer",
        body: { orderId, paymentId }
      });
      assert.equal(bundleRes.status, 403);

      const statusRes = await reqJson(
        baseUrl, "GET",
        `/verify-purchase-status?resourceId=${BUNDLE_ID}&orderId=${orderId}&paymentId=${paymentId}`,
        { token: "tok-new-buyer" }
      );
      assert.equal(statusRes.json?.verified, false);
    });

    // -------------------------------------------------------------------------
    // 6. Wrong user — rejected
    // -------------------------------------------------------------------------
    await test("6. Wrong user — rejected for historical purchase 1", async () => {
      const h = createHarness();
      h.state.resource_purchases.push({
        id: "pur_h1_wrong",
        user_id: HIST_1_USER_ID,
        resource_id: BUNDLE_ID,
        amount: 1,
        currency: "INR",
        razorpay_order_id: HIST_1_TEST_ORDER_ID,
        razorpay_payment_id: HIST_1_PAYMENT_ID,
        status: "active"
      });
      h.state.payments.push({
        id: "pay_h1_wrong",
        user_id: HIST_1_USER_ID,
        item_type: "resource",
        item_id: BUNDLE_ID,
        amount: 1,
        currency: "INR",
        razorpay_order_id: HIST_1_TEST_ORDER_ID,
        razorpay_payment_id: HIST_1_PAYMENT_ID,
        status: "captured",
        refund_amount: 0
      });

      assert.equal(
        isAuthorizedHistoricalBundlePromoPayment({
          resourceId: BUNDLE_ID,
          paymentId: HIST_1_PAYMENT_ID,
          orderId: HIST_1_TEST_ORDER_ID,
          userId: WRONG_USER_ID,
          currency: "INR",
          amountPaise: 100,
          paymentStatus: "captured",
          purchaseStatus: "active"
        }),
        false
      );

      const dlRes = await reqJson(baseUrl, "POST", "/get-resource-download-url", {
        token: "tok-wrong-user",
        body: { resourceId: BUNDLE_ID, orderId: HIST_1_TEST_ORDER_ID, paymentId: HIST_1_PAYMENT_ID }
      });
      assert.equal(dlRes.status, 403);

      const bundleRes = await reqJson(baseUrl, "POST", "/get-bundle-files", {
        token: "tok-wrong-user",
        body: { orderId: HIST_1_TEST_ORDER_ID, paymentId: HIST_1_PAYMENT_ID }
      });
      assert.equal(bundleRes.status, 403);

      const statusRes = await reqJson(
        baseUrl, "GET",
        `/verify-purchase-status?resourceId=${BUNDLE_ID}&orderId=${HIST_1_TEST_ORDER_ID}&paymentId=${HIST_1_PAYMENT_ID}`,
        { token: "tok-wrong-user" }
      );
      assert.equal(statusRes.status, 403);
    });

    // -------------------------------------------------------------------------
    // 7. Wrong order ID — rejected
    // -------------------------------------------------------------------------
    await test("7. Wrong order ID — rejected for historical purchase 1", async () => {
      const h = createHarness();
      const wrongOrderId = "order_WrongForHist1";
      h.state.resource_purchases.push({
        id: "pur_h1_bad_order",
        user_id: HIST_1_USER_ID,
        resource_id: BUNDLE_ID,
        amount: 1,
        currency: "INR",
        razorpay_order_id: wrongOrderId,
        razorpay_payment_id: HIST_1_PAYMENT_ID,
        status: "active"
      });
      h.orders.set(wrongOrderId, {
        id: wrongOrderId,
        amount: 100,
        currency: "INR",
        notes: { itemType: "resource", resourceId: BUNDLE_ID, userId: HIST_1_USER_ID }
      });
      h.payments.set(HIST_1_PAYMENT_ID, {
        id: HIST_1_PAYMENT_ID,
        order_id: wrongOrderId,
        amount: 100,
        currency: "INR",
        status: "captured",
        amount_refunded: 0
      });

      const decision = authorizePaidResourceTransaction({
        resourceId: BUNDLE_ID,
        expectedPaise: 29900,
        amountPaise: 100,
        currency: "INR",
        paymentId: HIST_1_PAYMENT_ID,
        orderId: wrongOrderId,
        userId: HIST_1_USER_ID,
        paymentStatus: "captured",
        purchaseStatus: "active"
      });
      assert.equal(decision.authorized, false);

      const bundleRes = await reqJson(baseUrl, "POST", "/get-bundle-files", {
        token: "tok-hist-1",
        body: { orderId: wrongOrderId, paymentId: HIST_1_PAYMENT_ID }
      });
      assert.equal(bundleRes.status, 403);

      const verifyRes = await reqJson(baseUrl, "POST", "/verify-resource-payment", {
        token: "tok-hist-1",
        body: {
          razorpay_order_id: wrongOrderId,
          razorpay_payment_id: HIST_1_PAYMENT_ID,
          razorpay_signature: signPaymentHmac(wrongOrderId, HIST_1_PAYMENT_ID),
          resourceId: BUNDLE_ID
        }
      });
      assert.equal(verifyRes.status, 400);
    });

    // -------------------------------------------------------------------------
    // 8. Uncaptured or refunded payment — rejected
    // -------------------------------------------------------------------------
    await test("8. Uncaptured or refunded payment — rejected", async () => {
      const h = createHarness();
      const orderId = "order_Refunded299";
      const paymentId = "pay_Refunded299";
      h.state.resource_purchases.push({
        id: "pur_ref",
        user_id: NEW_BUYER_ID,
        resource_id: BUNDLE_ID,
        amount: 299,
        currency: "INR",
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        status: "active"
      });
      h.state.payments.push({
        id: "pay_ref",
        user_id: NEW_BUYER_ID,
        item_type: "resource",
        item_id: BUNDLE_ID,
        amount: 299,
        currency: "INR",
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        status: "refunded",
        refund_amount: 299
      });

      const uncapturedDecision = authorizePaidResourceTransaction({
        resourceId: BUNDLE_ID,
        expectedPaise: 29900,
        amountPaise: 29900,
        currency: "INR",
        paymentId: "pay_Uncap",
        orderId: "order_Uncap",
        userId: NEW_BUYER_ID,
        paymentStatus: "authorized"
      });
      assert.equal(uncapturedDecision.authorized, false);
      assert.equal(uncapturedDecision.reason, "PAYMENT_NOT_CAPTURED");

      const refundedHistDecision = authorizePaidResourceTransaction({
        resourceId: BUNDLE_ID,
        expectedPaise: 29900,
        amountPaise: 100,
        currency: "INR",
        paymentId: HIST_1_PAYMENT_ID,
        orderId: HIST_1_TEST_ORDER_ID,
        userId: HIST_1_USER_ID,
        paymentStatus: "captured",
        purchaseStatus: "active",
        isRefunded: true
      });
      assert.equal(refundedHistDecision.authorized, false);
      assert.equal(refundedHistDecision.reason, "TRANSACTION_REVOKED");

      const dlRes = await reqJson(baseUrl, "POST", "/get-resource-download-url", {
        token: "tok-new-buyer",
        body: { resourceId: BUNDLE_ID, orderId, paymentId }
      });
      assert.equal(dlRes.status, 403);

      const bundleRes = await reqJson(baseUrl, "POST", "/get-bundle-files", {
        token: "tok-new-buyer",
        body: { orderId, paymentId }
      });
      assert.equal(bundleRes.status, 403);
    });

    // -------------------------------------------------------------------------
    // 9. Guest without valid signed token — rejected
    // -------------------------------------------------------------------------
    await test("9. Guest without valid signed token — rejected across all routes", async () => {
      const h = createHarness();
      const orderId = "order_GuestExact299";
      const paymentId = "pay_GuestExact299";
      h.state.resource_purchases.push({
        id: "pur_guest",
        user_id: null,
        resource_id: BUNDLE_ID,
        amount: 299,
        currency: "INR",
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        customer_email: "guest@example.com",
        status: "active"
      });
      h.state.payments.push({
        id: "pay_guest",
        user_id: null,
        item_type: "resource",
        item_id: BUNDLE_ID,
        amount: 299,
        currency: "INR",
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        status: "captured",
        refund_amount: 0
      });

      const statusRes = await reqJson(
        baseUrl, "GET",
        `/verify-purchase-status?resourceId=${BUNDLE_ID}&orderId=${orderId}&paymentId=${paymentId}`
      );
      assert.equal(statusRes.status, 403);

      const dlRes = await reqJson(baseUrl, "POST", "/get-resource-download-url", {
        body: { resourceId: BUNDLE_ID, orderId, paymentId }
      });
      assert.equal(dlRes.status, 403);

      const bundleRes = await reqJson(baseUrl, "POST", "/get-bundle-files", {
        body: { orderId, paymentId }
      });
      assert.equal(bundleRes.status, 403);

      const leadRes = await reqJson(baseUrl, "POST", "/recover-lead", {
        body: { orderId, paymentId, resourceId: BUNDLE_ID, customerDetails: { email: "guest@example.com" } }
      });
      assert.equal(leadRes.status, 403);

      // Control check: valid signed guest token DOES succeed
      const validToken = generateGuestResourceToken({
        paymentId,
        orderId,
        resourceId: BUNDLE_ID,
        email: "guest@example.com"
      });
      const okBundleRes = await reqJson(baseUrl, "POST", "/get-bundle-files", {
        body: { orderId, paymentId },
        headers: { "x-resource-access-token": validToken }
      });
      assert.equal(okBundleRes.status, 200);
      assert.equal(okBundleRes.json?.authorized, true);
    });

    // -------------------------------------------------------------------------
    // 10. Authenticated free-resource download — preserved
    // -------------------------------------------------------------------------
    await test("10. Authenticated free-resource download — preserved", async () => {
      createHarness();
      const dlRes = await reqJson(baseUrl, "POST", "/get-resource-download-url", {
        token: "tok-student",
        body: { resourceId: FREE_RESOURCE_ID }
      });
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.json?.success, true);
      assert.equal(dlRes.json?.accessType, "free");
      assert.equal(dlRes.json?.downloadUrl, "https://example.com/free-meta-ads-guide.pdf");
    });

    console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${results.length})`);
    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

runTests().catch((err) => {
  console.error("Fatal test harness error:", err);
  process.exit(1);
});
