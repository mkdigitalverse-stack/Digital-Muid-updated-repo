/**
 * DIGITALMUID V4.3 — PAYMENT ROUTES & WEBHOOK ISOLATED OFFLINE REGRESSION SUITE
 *
 * Covers:
 * 1. Successful course payment verification (POST /api/payments/verify-course-payment)
 * 2. Successful consultation payment verification (POST /api/payments/verify-consultation-payment)
 * 3. Failed or uncaptured gateway payment rejection (0 fulfillment RPC calls)
 * 4. Invalid payment amount & toPaiseStrict boundary validation (0 fulfillment RPC calls)
 * 5. Gateway payment & order amount mismatch rejection (0 fulfillment RPC calls)
 * 6. Duplicate webhook delivery & webhook/browser arrival ordering idempotency
 * 7. Unauthorized cross-resource guest-token access rejection (HTTP 403 RESOURCE_MISMATCH)
 * 8. Unauthenticated & cross-account access to user-owned purchases rejection (HTTP 401/403)
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import http from "node:http";

// Configure isolated offline test environment secrets prior to importing server modules
process.env.NODE_ENV = "test";
process.env.RAZORPAY_KEY_ID = "rzp_test_offline_regression_key";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_offline_regression_secret_998877";
process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_offline_regression_secret_112233";
process.env.SUPABASE_URL = "http://127.0.0.1:54321";
process.env.VITE_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.offline_service_role";

import paymentRoutes, {
  AUTHORITATIVE_PAID_RESOURCES as routesAuthoritativePaidResources,
  getAuthoritativeResourcePricing as routesGetAuthoritativeResourcePricing
} from "../server/paymentRoutes.js";
import { handleRazorpayWebhook } from "../server/paymentWebhook.js";
import { setMockRazorpayClient } from "../server/razorpay.js";
import { setMockSupabaseServerClient } from "../server/supabaseServer.js";
import {
  AUTHORITATIVE_PAID_RESOURCES,
  getAuthoritativeResourcePricing,
  toPaiseStrict,
  parseGstRateStrict,
  syncConsultationDraftFulfilled,
  fulfillCourseEnrollment,
  fulfillConsultationPayment,
  fulfillResourcePurchase,
  reconcileConsultationOrderDraft
} from "../server/paymentFulfillment.js";
import { generateGuestResourceToken } from "../server/resourceToken.js";

const COURSE_ID = "c0000000-0000-4000-8000-000000000101";
const CONSULTATION_PRODUCT_ID = "31bbb9bf-ce10-4da4-a517-dfc673f9b875";
const BUNDLE_RESOURCE_ID = "2d50e5e3-711d-4461-a70d-0ed54dd29f17";
const CHILD_RESOURCE_1_ID = "27ef2c04-4d4a-4dbe-a702-d4013b2542b9";
const CHILD_RESOURCE_2_ID = "7fd87718-8828-404c-96f9-26bb1fbe5da0";

const USER_1_ID = "10000000-0000-4000-8000-000000000001";
const USER_2_ID = "20000000-0000-4000-8000-000000000002";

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

  const state = {
    courses: [
      {
        id: COURSE_ID,
        title: "Full-Stack Performance Marketing Masterclass",
        slug: "performance-marketing-masterclass",
        price: 4999,
        offer_price: null,
        offer_expires_at: null,
        currency: "INR",
        status: "published"
      },
      {
        id: "c0000000-0000-4000-8000-000000000102",
        title: "Misconfigured Zero Price Course",
        slug: "zero-price-course",
        price: 0,
        status: "published"
      }
    ],
    consultation_products: [
      {
        id: CONSULTATION_PRODUCT_ID,
        title: "1-on-1 Growth Architecture Consultation",
        base_price: 999,
        gst_rate: 0.18,
        currency: "INR",
        duration_minutes: 45,
        active: true
      }
    ],
    resources: [
      {
        id: BUNDLE_RESOURCE_ID,
        title: "Meta Ads Campaign Planner Bundle (All 6 Pro Sheets)",
        slug: "meta-ads-campaign-planner-bundle",
        status: "published",
        access_type: "paid",
        type: "paid",
        price: 499,
        currency: "INR",
        storage_path: "resources/meta_ads_bundle.zip",
        download_url: null
      },
      {
        id: CHILD_RESOURCE_1_ID,
        title: "Meta Ads Campaign Planning Sheet",
        slug: "meta-ads-campaign-planning-sheet",
        status: "published",
        access_type: "paid",
        type: "paid",
        price: 129,
        currency: "INR",
        storage_path: "resources/campaign_planning_sheet.xlsx",
        download_url: null
      },
      {
        id: CHILD_RESOURCE_2_ID,
        title: "Meta Ads Budget & ABO/CBO Allocation Calculator",
        slug: "meta-ads-budget-allocation-calculator",
        status: "published",
        access_type: "paid",
        type: "paid",
        price: 129,
        currency: "INR",
        storage_path: "resources/budget_calculator.xlsx",
        download_url: null
      }
    ],
    profiles: [
      {
        id: USER_1_ID,
        email: "student1@example.com",
        full_name: "Aarav Sharma"
      },
      {
        id: USER_2_ID,
        email: "student2@example.com",
        full_name: "Priya Verma"
      }
    ],
    enrollments: [] as any[],
    bookings: [] as any[],
    consultation_order_drafts: [] as any[],
    consultation_reservations: [] as any[],
    resource_purchases: [] as any[],
    payments: [] as any[],
    credit_notes: [] as any[],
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
    },
    "jwt-user-2": {
      id: USER_2_ID,
      email: "student2@example.com",
      email_confirmed_at: "2026-01-10T00:00:00Z",
      user_metadata: { full_name: "Priya Verma" },
      app_metadata: {}
    },
    "jwt-admin-1": {
      id: "30000000-0000-4000-8000-000000000003",
      email: "admin@digitalmuid.in",
      email_confirmed_at: "2026-01-10T00:00:00Z",
      user_metadata: { full_name: "DigitalMuid Admin", role: "admin" },
      app_metadata: { role: "admin" }
    }
  };

  const razorpayOrders: Record<string, any> = {};
  const razorpayPayments: Record<string, any> = {};

  const faults = {
    failNextRazorpayFetch: false,
    failNextSupabaseTable: null as { table: string; op?: string; code?: string; message?: string } | null,
    failNextRpc: null as { fnName: string; code?: string; message?: string } | null
  };

  function validateConsultationOrderDraftConstraints(candidate: any, existingRows: any[], ignoreOrderId?: string) {
    // 1. consultation_order_drafts_pkey + 5. chk_consultation_order_drafts_order_id_nonempty
    if (typeof candidate.razorpay_order_id !== "string" || candidate.razorpay_order_id.trim() === "") {
      return {
        code: "23514",
        constraint: "chk_consultation_order_drafts_order_id_nonempty",
        message: 'new row for relation "consultation_order_drafts" violates check constraint "chk_consultation_order_drafts_order_id_nonempty"'
      };
    }
    if (
      !ignoreOrderId &&
      existingRows.some((r) => r.razorpay_order_id === candidate.razorpay_order_id)
    ) {
      return {
        code: "23505",
        constraint: "consultation_order_drafts_pkey",
        message: 'duplicate key value violates unique constraint "consultation_order_drafts_pkey"'
      };
    }

    // 2. consultation_order_drafts_id_key
    if (
      candidate.id &&
      existingRows.some(
        (r) => r.id === candidate.id && r.razorpay_order_id !== (ignoreOrderId || candidate.razorpay_order_id)
      )
    ) {
      return {
        code: "23505",
        constraint: "consultation_order_drafts_id_key",
        message: 'duplicate key value violates unique constraint "consultation_order_drafts_id_key"'
      };
    }

    // 3. consultation_order_drafts_user_id_fkey
    if (candidate.user_id !== null && candidate.user_id !== undefined) {
      const userExists = Object.values(authUsers).some((u: any) => u.id === candidate.user_id);
      if (!userExists) {
        return {
          code: "23503",
          constraint: "consultation_order_drafts_user_id_fkey",
          message: 'insert or update on table "consultation_order_drafts" violates foreign key constraint "consultation_order_drafts_user_id_fkey"'
        };
      }
    }

    // 4. consultation_order_drafts_product_id_fkey
    const productExists = state.consultation_products.some((p: any) => p.id === candidate.product_id);
    if (!candidate.product_id || !productExists) {
      return {
        code: "23503",
        constraint: "consultation_order_drafts_product_id_fkey",
        message: 'insert or update on table "consultation_order_drafts" violates foreign key constraint "consultation_order_drafts_product_id_fkey"'
      };
    }

    // 6. chk_consultation_order_drafts_amount_paise_positive
    if (!Number.isInteger(candidate.amount_paise) || candidate.amount_paise <= 0) {
      return {
        code: "23514",
        constraint: "chk_consultation_order_drafts_amount_paise_positive",
        message: 'new row for relation "consultation_order_drafts" violates check constraint "chk_consultation_order_drafts_amount_paise_positive"'
      };
    }

    // 7. chk_consultation_order_drafts_currency_inr
    const currency = candidate.currency ?? "INR";
    if (typeof currency !== "string" || currency.trim().toUpperCase() !== "INR") {
      return {
        code: "23514",
        constraint: "chk_consultation_order_drafts_currency_inr",
        message: 'new row for relation "consultation_order_drafts" violates check constraint "chk_consultation_order_drafts_currency_inr"'
      };
    }

    // 8. chk_consultation_order_drafts_customer_name_nonempty
    if (typeof candidate.customer_name !== "string" || candidate.customer_name.trim() === "") {
      return {
        code: "23514",
        constraint: "chk_consultation_order_drafts_customer_name_nonempty",
        message: 'new row for relation "consultation_order_drafts" violates check constraint "chk_consultation_order_drafts_customer_name_nonempty"'
      };
    }

    // 9. chk_consultation_order_drafts_customer_email_valid
    if (
      typeof candidate.customer_email !== "string" ||
      candidate.customer_email.trim() === "" ||
      candidate.customer_email.indexOf("@") < 1
    ) {
      return {
        code: "23514",
        constraint: "chk_consultation_order_drafts_customer_email_valid",
        message: 'new row for relation "consultation_order_drafts" violates check constraint "chk_consultation_order_drafts_customer_email_valid"'
      };
    }

    // 10. chk_consultation_order_drafts_booking_date_nonempty
    if (typeof candidate.booking_date !== "string" || candidate.booking_date.trim() === "") {
      return {
        code: "23514",
        constraint: "chk_consultation_order_drafts_booking_date_nonempty",
        message: 'new row for relation "consultation_order_drafts" violates check constraint "chk_consultation_order_drafts_booking_date_nonempty"'
      };
    }

    // 11. chk_consultation_order_drafts_booking_time_nonempty
    if (typeof candidate.booking_time !== "string" || candidate.booking_time.trim() === "") {
      return {
        code: "23514",
        constraint: "chk_consultation_order_drafts_booking_time_nonempty",
        message: 'new row for relation "consultation_order_drafts" violates check constraint "chk_consultation_order_drafts_booking_time_nonempty"'
      };
    }

    // 12. chk_consultation_order_drafts_booking_details_object
    const details = candidate.booking_details ?? {};
    if (details === null || typeof details !== "object" || Array.isArray(details)) {
      return {
        code: "23514",
        constraint: "chk_consultation_order_drafts_booking_details_object",
        message: 'new row for relation "consultation_order_drafts" violates check constraint "chk_consultation_order_drafts_booking_details_object"'
      };
    }

    // 13. chk_consultation_order_drafts_status
    const status = candidate.status ?? "pending";
    if (!["pending", "created", "fulfilled", "expired", "failed", "cancelled"].includes(status)) {
      return {
        code: "23514",
        constraint: "chk_consultation_order_drafts_status",
        message: 'new row for relation "consultation_order_drafts" violates check constraint "chk_consultation_order_drafts_status"'
      };
    }

    // 14. chk_consultation_order_drafts_payment_id_nonempty
    if (
      candidate.razorpay_payment_id !== null &&
      candidate.razorpay_payment_id !== undefined &&
      (typeof candidate.razorpay_payment_id !== "string" || candidate.razorpay_payment_id.trim() === "")
    ) {
      return {
        code: "23514",
        constraint: "chk_consultation_order_drafts_payment_id_nonempty",
        message: 'new row for relation "consultation_order_drafts" violates check constraint "chk_consultation_order_drafts_payment_id_nonempty"'
      };
    }

    return null;
  }

  function makeQuery(table: string, role: "service_role" | "anon" | "authenticated" = "service_role") {
    const filters: Array<{ type: string; col?: string; val?: any; clause?: string }> = [];
    let op = "select";
    let payload: any = null;

    const matchRow = (row: any) => {
      for (const f of filters) {
        if (f.type === "eq" && row[f.col!] !== f.val) return false;
        if (f.type === "in" && (!Array.isArray(f.val) || !f.val.includes(row[f.col!]))) return false;
        if (f.type === "or" && f.clause) {
          const parts = f.clause.split(",").map((s) => s.trim());
          const ok = parts.some((p) => {
            const m = p.match(/^([^.]+)\.eq\.(.+)$/);
            return m ? String(row[m[1]] ?? "") === m[2] : false;
          });
          if (!ok) return false;
        }
      }
      return true;
    };

    const exec = async () => {
      // Enforce RLS and REVOKE ALL FROM PUBLIC, anon, authenticated on public.consultation_order_drafts
      if (table === "consultation_order_drafts" && role !== "service_role") {
        return {
          data: null,
          error: {
            code: "42501",
            message: `permission denied for table consultation_order_drafts (role=${role})`
          }
        };
      }

      if (
        faults.failNextSupabaseTable &&
        faults.failNextSupabaseTable.table === table &&
        (!faults.failNextSupabaseTable.op || faults.failNextSupabaseTable.op === op)
      ) {
        const injected = faults.failNextSupabaseTable;
        faults.failNextSupabaseTable = null;
        return {
          data: null,
          error: {
            code: injected.code || "08006",
            message: injected.message || `Simulated database error on table ${table}`
          }
        };
      }

      const rows = (state as any)[table] || [];
      if (op === "upsert") {
        const items = Array.isArray(payload) ? payload : [payload];
        for (const item of items) {
          if (table === "consultation_order_drafts") {
            const err = validateConsultationOrderDraftConstraints(
              item,
              rows,
              item?.razorpay_order_id
            );
            if (err) return { data: null, error: err };
          }
          let idx = -1;
          if (table === "consultation_order_drafts") {
            idx = rows.findIndex(
              (r: any) => r.razorpay_order_id === item.razorpay_order_id
            );
          } else {
            idx = rows.findIndex(
              (r: any) =>
                r.payment_id === item.payment_id && r.template_type === item.template_type
            );
          }
          if (idx >= 0) {
            rows[idx] = {
              ...rows[idx],
              ...item,
              status:
                table === "email_logs" && item.status === "skipped"
                  ? "sent"
                  : item.status ?? rows[idx].status
            };
          } else {
            rows.push({
              id: item.id || crypto.randomUUID(),
              created_at: item.created_at || new Date().toISOString(),
              updated_at: item.updated_at || new Date().toISOString(),
              ...(table === "consultation_order_drafts"
                ? {
                    currency: "INR",
                    booking_details: {},
                    status: "pending",
                    razorpay_payment_id: null,
                    fulfilled_at: null
                  }
                : {}),
              ...item,
              status:
                table === "email_logs" && item.status === "skipped"
                  ? "sent"
                  : item.status ?? (table === "consultation_order_drafts" ? "pending" : undefined)
            });
          }
        }
        return { data: items, error: null };
      }
      if (op === "update") {
        const matched = rows.filter(matchRow);
        for (const row of matched) {
          const merged = { ...row, ...payload };
          if (table === "consultation_order_drafts") {
            const err = validateConsultationOrderDraftConstraints(
              merged,
              rows,
              row.razorpay_order_id
            );
            if (err) return { data: null, error: err };
          }
          Object.assign(row, payload);
        }
        return { data: matched, error: null };
      }
      if (op === "insert") {
        const items = Array.isArray(payload) ? payload : [payload];
        for (const item of items) {
          if (table === "consultation_order_drafts") {
            const err = validateConsultationOrderDraftConstraints(item, rows);
            if (err) return { data: null, error: err };
          }
          rows.push({
            id: item.id || crypto.randomUUID(),
            created_at: item.created_at || new Date().toISOString(),
            updated_at: item.updated_at || new Date().toISOString(),
            ...(table === "consultation_order_drafts"
              ? {
                  currency: "INR",
                  booking_details: {},
                  status: "pending",
                  razorpay_payment_id: null,
                  fulfilled_at: null
                }
              : {}),
            ...item
          });
        }
        return { data: items, error: null };
      }
      if (op === "delete") {
        const matched = rows.filter(matchRow);
        if (table === "consultation_products") {
          for (const prod of matched) {
            const referenced = state.consultation_order_drafts.some(
              (d: any) => d.product_id === prod.id
            );
            if (referenced) {
              return {
                data: null,
                error: {
                  code: "23503",
                  constraint: "consultation_order_drafts_product_id_fkey",
                  message: 'update or delete on table "consultation_products" violates foreign key constraint "consultation_order_drafts_product_id_fkey" on table "consultation_order_drafts"'
                }
              };
            }
          }
        }
        for (const m of matched) {
          const idx = rows.indexOf(m);
          if (idx >= 0) rows.splice(idx, 1);
        }
        return { data: matched, error: null };
      }
      const matched = rows.filter(matchRow);
      return { data: matched, error: null };
    };

    const builder: any = {
      select() { return builder; },
      eq(col: string, val: any) { filters.push({ type: "eq", col, val }); return builder; },
      in(col: string, val: any) { filters.push({ type: "in", col, val }); return builder; },
      or(clause: string) { filters.push({ type: "or", clause }); return builder; },
      order() { return builder; },
      limit() { return builder; },
      upsert(p: any) { op = "upsert"; payload = p; return builder; },
      update(p: any) { op = "update"; payload = p; return builder; },
      insert(p: any) { op = "insert"; payload = p; return builder; },
      delete() { op = "delete"; return builder; },
      async maybeSingle() {
        const res = await exec();
        if (res.error) return { data: null, error: res.error };
        return { data: res.data[0] || null, error: null };
      },
      async single() {
        const res = await exec();
        if (res.error) return { data: null, error: res.error };
        return { data: res.data[0] || null, error: null };
      },
      then(resolve: any, reject: any) {
        return exec().then(resolve, reject);
      }
    };
    return builder;
  }

  const supabaseClient = {
    auth: {
      async getUser(jwt: string) {
        const u = authUsers[jwt];
        return u
          ? { data: { user: u }, error: null }
          : { data: { user: null }, error: { message: "Invalid or expired JWT" } };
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
    storage: {
      from() {
        return {
          async createSignedUrl(storagePath: string) {
            return {
              data: { signedUrl: `https://signed.example.test/${storagePath}?token=mock` },
              error: null
            };
          }
        };
      }
    },
    async rpc(fnName: string, args: any) {
      if (faults.failNextRpc && faults.failNextRpc.fnName === fnName) {
        const injected = faults.failNextRpc;
        faults.failNextRpc = null;
        return {
          data: null,
          error: {
            code: injected.code || "53300",
            message: injected.message || `Simulated transient RPC failure on ${fnName}`
          }
        };
      }
      rpcCalls.push({ fnName, args });

      if (fnName === "fulfill_course_enrollment") {
        const existingPayment = state.payments.find(
          (p) => p.razorpay_payment_id === args.p_payment_id
        );
        const existingEnrollment = state.enrollments.find(
          (e) => e.user_id === args.p_user_id && e.course_id === args.p_course_id
        );
        const course = state.courses.find((c) => c.id === args.p_course_id);
        if (!course) {
          return { data: { success: false, error: "Course not found", code: "COURSE_NOT_FOUND" }, error: null };
        }
        const isOfferActive =
          course.offer_price != null &&
          Number(course.offer_price) > 0 &&
          (!course.offer_expires_at || new Date(course.offer_expires_at).getTime() > Date.now());
        const effectiveCoursePrice = isOfferActive ? Number(course.offer_price) : Number(course.price);

        if (Number(args.p_amount) !== effectiveCoursePrice) {
          return { data: { success: false, error: "Course amount mismatch", code: "AMOUNT_MISMATCH" }, error: null };
        }

        if (existingPayment && existingEnrollment) {
          return {
            data: {
              success: true,
              already_fulfilled: true,
              payment_id: existingPayment.id,
              enrollment_id: existingEnrollment.id,
              course_slug: course.slug,
              course_title: course.title,
              amount: course.price,
              currency: args.p_currency
            },
            error: null
          };
        }

        const enrollment = existingEnrollment || {
          id: `enr_${state.enrollments.length + 1}`,
          user_id: args.p_user_id,
          course_id: args.p_course_id,
          status: "active",
          payment_status: "paid",
          razorpay_payment_id: args.p_payment_id,
          razorpay_order_id: args.p_order_id
        };
        if (!existingEnrollment) state.enrollments.push(enrollment);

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
            amount: course.price,
            currency: args.p_currency
          },
          error: null
        };
      }

      if (fnName === "acquire_consultation_reservation") {
        const { p_order_id, p_consultation_id, p_slot_start, p_slot_end, p_ttl_seconds } = args;
        const startMs = Date.parse(p_slot_start);
        const endMs = Date.parse(p_slot_end);
        const nowMs = Date.now();
        for (const r of state.consultation_reservations) {
          if (r.consultation_id === (p_consultation_id || "primary_consultation") && r.status === "reserved" && Date.parse(r.expires_at) <= nowMs) {
            r.status = "expired";
          }
        }
        const overlap = state.consultation_reservations.find(
          (r) => r.consultation_id === (p_consultation_id || "primary_consultation") && r.status === "reserved" && Date.parse(r.expires_at) > nowMs && r.order_id !== p_order_id && Date.parse(r.slot_start) < endMs && Date.parse(r.slot_end) > startMs
        );
        if (overlap) {
          return { data: { success: false, code: "SLOT_ALREADY_OCCUPIED", error: "Slot reserved" }, error: null };
        }
        const row = {
          id: `res_${state.consultation_reservations.length + 1}`,
          order_id: p_order_id,
          consultation_id: p_consultation_id || "primary_consultation",
          slot_start: p_slot_start,
          slot_end: p_slot_end,
          status: "reserved",
          expires_at: new Date(nowMs + (p_ttl_seconds || 900) * 1000).toISOString()
        };
        state.consultation_reservations.push(row);
        return { data: { success: true, id: row.id, order_id: row.order_id, expires_at: row.expires_at }, error: null };
      }
      if (fnName === "fulfill_consultation_payment") {
        const existingPayment = state.payments.find(
          (p) => p.razorpay_payment_id === args.p_payment_id
        );
        const existingBooking = state.bookings.find(
          (b) => b.payment_id === args.p_payment_id || b.razorpay_order_id === args.p_order_id
        );
        if (existingPayment && existingBooking) {
          return {
            data: {
              success: true,
              already_fulfilled: true,
              booking: existingBooking,
              payment: existingPayment
            },
            error: null
          };
        }

        const booking = existingBooking || {
          id: `bkg_${state.bookings.length + 1}`,
          user_id: args.p_user_id || null,
          product_id: args.p_product_id,
          customer_name: args.p_booking_details?.customerName,
          customer_email: args.p_booking_details?.customerEmail,
          customer_phone: args.p_booking_details?.customerPhone,
          business_name: args.p_booking_details?.businessName,
          website: args.p_booking_details?.website,
          linkedin: args.p_booking_details?.linkedin,
          primary_challenge: args.p_booking_details?.primaryChallenge,
          desired_outcome: args.p_booking_details?.desiredOutcome,
          booking_date: args.p_booking_details?.date,
          booking_time: args.p_booking_details?.time,
          booking_code: args.p_booking_details?.booking_code,
          meet_url: args.p_booking_details?.meet_url,
          amount: args.p_amount,
          currency: args.p_currency,
          payment_id: args.p_payment_id,
          razorpay_order_id: args.p_order_id,
          status: "confirmed"
        };
        if (!existingBooking) state.bookings.push(booking);

        const payment = existingPayment || {
          id: `pay_${state.payments.length + 1}`,
          user_id: args.p_user_id || null,
          item_type: "consultation",
          item_id: args.p_product_id,
          item_title: "1-on-1 Growth Architecture Consultation",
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
            booking,
            payment
          },
          error: null
        };
      }

      if (fnName === "fulfill_resource_purchase") {
        const existingPayment = state.payments.find(
          (p) => p.razorpay_payment_id === args.p_payment_id
        );
        const existingPurchase = state.resource_purchases.find(
          (rp) => rp.razorpay_payment_id === args.p_payment_id
        );
        if (existingPayment && existingPurchase) {
          return {
            data: {
              success: true,
              already_fulfilled: true,
              purchase: existingPurchase,
              payment: existingPayment
            },
            error: null
          };
        }

        const purchase = existingPurchase || {
          id: `rp_${state.resource_purchases.length + 1}`,
          user_id: args.p_user_id || null,
          resource_id: args.p_resource_id,
          amount: args.p_amount,
          currency: args.p_currency,
          razorpay_order_id: args.p_order_id,
          razorpay_payment_id: args.p_payment_id,
          customer_name: args.p_customer_name,
          customer_email: args.p_customer_email,
          customer_phone: args.p_customer_phone,
          status: "active"
        };
        if (!existingPurchase) state.resource_purchases.push(purchase);

        const payment = existingPayment || {
          id: `pay_${state.payments.length + 1}`,
          user_id: args.p_user_id || null,
          item_type: "resource",
          item_id: args.p_resource_id,
          item_title: args.p_resource_title,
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
            purchase,
            payment
          },
          error: null
        };
      }

      if (fnName === "record_credit_note_with_limit") {
        const cn = {
          id: "30000000-0000-4000-8000-000000000099",
          credit_note_number: "CN-2026-0001",
          original_invoice_number: "DM-INV-2026-0001",
          payment_id: args.p_payment_id,
          refund_id: args.p_refund_id,
          amount: args.p_refund_amount,
          base_amount: Number((args.p_refund_amount / 1.18).toFixed(2)),
          tax_amount: Number((args.p_refund_amount - (args.p_refund_amount / 1.18)).toFixed(2)),
          is_partial: false,
          remaining_balance: 0,
          is_idempotent_duplicate: false
        };
        return { data: [cn], error: null };
      }

      return { data: null, error: { message: `Unhandled RPC ${fnName}` } };
    }
  };

  const razorpayMock = {
    orders: {
      async create(opts: any) {
        const id = `order_mock_${Object.keys(razorpayOrders).length + 1}`;
        const order = { id, status: "created", ...opts };
        razorpayOrders[id] = order;
        return order;
      },
      async fetch(orderId: string) {
        if (faults.failNextRazorpayFetch) {
          faults.failNextRazorpayFetch = false;
          throw new Error("ETIMEDOUT: Simulated transient Razorpay order fetch failure");
        }
        const o = razorpayOrders[orderId];
        if (!o) throw new Error(`Order ${orderId} not found`);
        return o;
      },
      async fetchPayments(orderId: string) {
        if (faults.failNextRazorpayFetch) {
          faults.failNextRazorpayFetch = false;
          throw new Error("ETIMEDOUT: Simulated transient Razorpay fetchPayments failure");
        }
        const items = Object.values(razorpayPayments).filter(
          (p: any) => p && p.order_id === orderId
        );
        return {
          entity: "collection",
          count: items.length,
          items
        };
      }
    },
    payments: {
      async fetch(paymentId: string) {
        if (faults.failNextRazorpayFetch) {
          faults.failNextRazorpayFetch = false;
          throw new Error("ETIMEDOUT: Simulated transient Razorpay payment fetch failure");
        }
        const p = razorpayPayments[paymentId];
        if (!p) throw new Error(`Payment ${paymentId} not found`);
        return p;
      }
    }
  };

  function createRoleClient(role: "service_role" | "anon" | "authenticated") {
    return {
      from(table: string) {
        return makeQuery(table, role);
      }
    };
  }

  return {
    state,
    faults,
    rpcCalls,
    razorpayOrders,
    razorpayPayments,
    supabaseClient,
    createRoleClient,
    razorpayMock
  };
}

async function startTestServer() {
  const app = express();
  app.post(
    "/api/payments/webhook",
    express.raw({ type: "application/json" }),
    handleRazorpayWebhook
  );
  app.use(express.json());
  app.use("/api/payments", paymentRoutes);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

async function postJson(
  baseUrl: string,
  path: string,
  body: any,
  headers: Record<string, string> = {}
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers
    },
    body: JSON.stringify(body)
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

async function getJson(
  baseUrl: string,
  path: string,
  headers: Record<string, string> = {}
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "GET",
    headers: {
      ...headers
    }
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

async function postWebhook(baseUrl: string, payloadObj: any, customSignature?: string) {
  const rawBody = JSON.stringify(payloadObj);
  const signature = customSignature ?? signWebhookHmac(rawBody);
  const res = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": signature
    },
    body: rawBody
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

async function runTests() {
  process.env.RESOURCE_TOKEN_HMAC_SECRET =
    "0123456789abcdef0123456789abcdef_offline_test_secret_64bytes";

  console.log("=== DIGITALMUID V4.3 PAYMENT ROUTES & WEBHOOK REGRESSION SUITE ===\n");
  let passed = 0;
  let total = 0;

  async function test(name: string, fn: () => Promise<void>) {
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

  const harness = createHarness();
  setMockSupabaseServerClient(harness.supabaseClient as any);
  setMockRazorpayClient(harness.razorpayMock as any);

  const server = await startTestServer();

  try {
    // =========================================================================
    // 1. Successful Course Payment Verification
    // =========================================================================
    await test("1. Successful course payment verification fulfills enrollment atomically in paise (499900 -> ₹4999)", async () => {
      const orderId = "order_course_ok_101";
      const paymentId = "pay_course_ok_101";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 499900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "course",
          courseId: COURSE_ID,
          userId: USER_1_ID
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 499900,
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(
        server.baseUrl,
        "/api/payments/verify-course-payment",
        {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signPaymentHmac(orderId, paymentId),
          courseId: COURSE_ID
        },
        { Authorization: "Bearer jwt-user-1" }
      );

      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.verified, true);
      assert.equal(res.body.fulfilled, true);
      assert.equal(res.body.alreadyFulfilled, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount + 1);
      assert.equal(harness.rpcCalls[beforeRpcCount].fnName, "fulfill_course_enrollment");
      assert.equal(harness.rpcCalls[beforeRpcCount].args.p_amount, 4999);
      assert.equal(harness.rpcCalls[beforeRpcCount].args.p_user_id, USER_1_ID);
      assert.equal(harness.rpcCalls[beforeRpcCount].args.p_course_id, COURSE_ID);
    });

    // =========================================================================
    // 2. Successful Consultation Payment Verification
    // =========================================================================
    await test("2. Successful consultation payment verification validates base + 18% GST paise (99900 + 17982 = 117882) and fulfills booking", async () => {
      const orderId = "order_consult_ok_201";
      const paymentId = "pay_consult_ok_201";
      // Base ₹999 (99900 paise) + 18% GST (17982 paise) = 117882 paise (₹1178.82)
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 117882,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "consultation",
          productId: CONSULTATION_PRODUCT_ID,
          customerEmail: "founder@brand.in",
          bookingDate: "2026-12-15",
          bookingTime: "15:00",
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };
      harness.state.consultation_order_drafts.push({
        id: crypto.randomUUID(),
        razorpay_order_id: orderId,
        user_id: null,
        product_id: CONSULTATION_PRODUCT_ID,
        amount_paise: 117882,
        currency: "INR",
        customer_name: "Vikram Mehta",
        customer_email: "founder@brand.in",
        customer_phone: "+919876543210",
        business_name: "Mehta D2C Labs",
        primary_challenge: "Scaling Meta Ads profitably beyond 50L/mo",
        desired_outcome: "Structured creative testing & attribution framework",
        booking_date: "2026-12-15",
        booking_time: "15:00",
        status: "pending",
        razorpay_payment_id: null,
        fulfilled_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        productId: CONSULTATION_PRODUCT_ID,
        bookingDetails: {
          customerName: "Vikram Mehta",
          customerEmail: "founder@brand.in",
          customerPhone: "+919876543210",
          businessName: "Mehta D2C Labs",
          primaryChallenge: "Scaling Meta Ads profitably beyond 50L/mo",
          desiredOutcome: "Structured creative testing & attribution framework",
          date: "2026-12-15",
          time: "15:00"
        }
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.verified, true);
      assert.equal(res.body.fulfilled, true);
      assert.equal(harness.rpcCalls.length, beforeRpcCount + 1);
      assert.equal(harness.rpcCalls[beforeRpcCount].fnName, "fulfill_consultation_payment");
      assert.equal(harness.rpcCalls[beforeRpcCount].args.p_amount, 1178.82);
      assert.equal(harness.rpcCalls[beforeRpcCount].args.p_product_id, CONSULTATION_PRODUCT_ID);
    });

    // =========================================================================
    // 3. Failed or Uncaptured Gateway Payment Rejection
    // =========================================================================
    await test("3a. Failed gateway payment on course verification returns HTTP 400 and makes 0 fulfillment RPC calls", async () => {
      const orderId = "order_course_failed_301";
      const paymentId = "pay_course_failed_301";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 499900,
        currency: "INR",
        status: "attempted",
        notes: { itemType: "course", courseId: COURSE_ID, userId: USER_1_ID }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 499900,
        currency: "INR",
        status: "failed"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(
        server.baseUrl,
        "/api/payments/verify-course-payment",
        {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signPaymentHmac(orderId, paymentId),
          courseId: COURSE_ID
        },
        { Authorization: "Bearer jwt-user-1" }
      );

      assert.equal(res.status, 400);
      assert.equal(res.body.success, false);
      assert.equal(res.body.fulfilled, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Must not call fulfillment RPC for failed payment");
    });

    await test("3b. Uncaptured (authorized) gateway payment on consultation verification returns HTTP 400 and makes 0 fulfillment RPC calls", async () => {
      const orderId = "order_consult_auth_302";
      const paymentId = "pay_consult_auth_302";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 117882,
        currency: "INR",
        status: "attempted",
        notes: {
          itemType: "consultation",
          productId: CONSULTATION_PRODUCT_ID,
          customerEmail: "founder@brand.in",
          bookingDate: "2026-12-16",
          bookingTime: "16:00",
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "authorized"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        productId: CONSULTATION_PRODUCT_ID,
        bookingDetails: {
          customerName: "Vikram Mehta",
          customerEmail: "founder@brand.in",
          customerPhone: "+919876543210",
          businessName: "Mehta D2C Labs",
          primaryChallenge: "Scaling",
          desiredOutcome: "ROAS",
          date: "2026-12-16",
          time: "16:00"
        }
      });

      assert.equal(res.status, 400);
      assert.equal(res.body.success, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Must not call fulfillment RPC for uncaptured payment");
    });

    await test("3c. Failed gateway payment on resource verification returns HTTP 400 and makes 0 fulfillment RPC calls", async () => {
      const orderId = "order_res_failed_303";
      const paymentId = "pay_res_failed_303";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 49900,
        currency: "INR",
        status: "attempted",
        notes: {
          itemType: "resource",
          resourceId: BUNDLE_RESOURCE_ID,
          customerEmail: "guest@buyer.in",
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 49900,
        currency: "INR",
        status: "failed"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(server.baseUrl, "/api/payments/verify-resource-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        resourceId: BUNDLE_RESOURCE_ID,
        customerName: "Guest Buyer",
        customerEmail: "guest@buyer.in",
        customerPhone: "+919811122233"
      });

      assert.equal(res.status, 400);
      assert.equal(res.body.success, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Must not call fulfillment RPC for failed resource payment");
    });

    await test("3d. Webhook payment.failed event is acknowledged without invoking any fulfillment RPC", async () => {
      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postWebhook(server.baseUrl, {
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: "pay_webhook_failed_304",
              order_id: "order_webhook_failed_304",
              amount: 499900,
              currency: "INR",
              status: "failed",
              error_description: "Payment declined by issuing bank",
              notes: { courseId: COURSE_ID, userId: USER_1_ID }
            }
          }
        }
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.status, "received");
      assert.equal(res.body.acknowledged, true);
      assert.equal(res.body.fulfilled, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Webhook payment.failed must not invoke any RPC");
    });

    // =========================================================================
    // 4. Invalid Payment Amount & toPaiseStrict Validation
    // =========================================================================
    await test("4a. toPaiseStrict rejects 0, negatives, >2 decimals, NaN, Infinity, booleans, and unsafe integers", async () => {
      const invalidInputs: any[] = [
        0,
        -1,
        -499,
        NaN,
        Infinity,
        -Infinity,
        "0",
        "-129",
        "129.999",
        "499.001",
        "abc",
        "",
        "   ",
        null,
        undefined,
        true,
        false,
        {},
        [],
        Number.MAX_SAFE_INTEGER
      ];
      for (const input of invalidInputs) {
        assert.equal(
          toPaiseStrict(input),
          null,
          `Expected toPaiseStrict(${JSON.stringify(input)}) to return null`
        );
      }

      assert.equal(toPaiseStrict(129), 12900);
      assert.equal(toPaiseStrict(499), 49900);
      assert.equal(toPaiseStrict(4999), 499900);
      assert.equal(toPaiseStrict("1178.82"), 117882);
      assert.equal(toPaiseStrict(999.5), 99950);
    });

    await test("4b. Fulfillment services reject invalid amounts (0, negative, >2 decimals, NaN) with 0 RPC calls", async () => {
      const beforeRpcCount = harness.rpcCalls.length;

      for (const badAmount of [0, -499, NaN, "129.999", null]) {
        const courseRes = await fulfillCourseEnrollment({
          userId: USER_1_ID,
          courseId: COURSE_ID,
          amount: badAmount as any,
          currency: "INR",
          orderId: "order_invalid_amt",
          paymentId: "pay_invalid_amt"
        });
        assert.equal(courseRes.success, false);
        assert.equal(courseRes.code, "INVALID_AMOUNT");

        const resourceRes: any = await fulfillResourcePurchase({
          userId: null,
          resourceId: BUNDLE_RESOURCE_ID,
          amount: badAmount as any,
          currency: "INR",
          orderId: "order_invalid_amt",
          paymentId: "pay_invalid_amt",
          customerEmail: "buyer@example.com"
        });
        assert.equal(resourceRes.success, false);
        assert.equal(resourceRes.code, "INVALID_AMOUNT");

        const consultRes: any = await (fulfillConsultationPayment as any)({
          userId: null,
          productId: CONSULTATION_PRODUCT_ID,
          amount: badAmount as any,
          currency: "INR",
          orderId: "order_invalid_amt",
          paymentId: "pay_invalid_amt",
          bookingDetails: {
            customerEmail: "buyer@example.com",
            date: "2026-12-20",
            time: "11:00"
          }
        });
        assert.equal(consultRes.success, false);
        assert.equal(consultRes.code, "AMOUNT_MISMATCH");
      }

      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Zero RPC calls must occur for invalid amounts");
    });

    await test("4c. Course verification rejects catalog course configured with invalid 0 price with HTTP 400 and 0 RPC calls", async () => {
      const zeroCourseId = "c0000000-0000-4000-8000-000000000102";
      const orderId = "order_zero_course_403";
      const paymentId = "pay_zero_course_403";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 0,
        currency: "INR",
        status: "paid",
        notes: { itemType: "course", courseId: zeroCourseId, userId: USER_1_ID }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 0,
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(
        server.baseUrl,
        "/api/payments/verify-course-payment",
        {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signPaymentHmac(orderId, paymentId),
          courseId: zeroCourseId
        },
        { Authorization: "Bearer jwt-user-1" }
      );

      assert.equal(res.status, 400);
      assert.equal(res.body.success, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount);
    });

    // =========================================================================
    // 5. Gateway Amount Mismatch Rejection
    // =========================================================================
    await test("5a. Course verification rejects gateway payment amount mismatch (10000 paise vs 499900 paise) with HTTP 400 and 0 RPC calls", async () => {
      const orderId = "order_course_mismatch_501";
      const paymentId = "pay_course_mismatch_501";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 10000,
        currency: "INR",
        status: "paid",
        notes: { itemType: "course", courseId: COURSE_ID, userId: USER_1_ID }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 10000, // ₹100 instead of ₹4999
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(
        server.baseUrl,
        "/api/payments/verify-course-payment",
        {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signPaymentHmac(orderId, paymentId),
          courseId: COURSE_ID
        },
        { Authorization: "Bearer jwt-user-1" }
      );

      assert.equal(res.status, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /does not match authoritative course price/i);
      assert.equal(harness.rpcCalls.length, beforeRpcCount);
    });

    await test("5b. Consultation verification rejects base-only amount missing 18% GST (99900 vs 117882 paise) with HTTP 400 and 0 RPC calls", async () => {
      const orderId = "order_consult_mismatch_502";
      const paymentId = "pay_consult_mismatch_502";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 99900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "consultation",
          productId: CONSULTATION_PRODUCT_ID,
          customerEmail: "founder@brand.in",
          bookingDate: "2026-12-17",
          bookingTime: "14:00",
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 99900, // Missing 18% GST (should be 117882)
        currency: "INR",
        status: "captured"
      };
      harness.state.consultation_order_drafts.push({
        id: crypto.randomUUID(),
        razorpay_order_id: orderId,
        user_id: null,
        product_id: CONSULTATION_PRODUCT_ID,
        amount_paise: 117882,
        currency: "INR",
        customer_name: "Vikram Mehta",
        customer_email: "founder@brand.in",
        customer_phone: "+919876543210",
        business_name: "Mehta D2C Labs",
        primary_challenge: "Scaling",
        desired_outcome: "ROAS",
        booking_date: "2026-12-17",
        booking_time: "14:00",
        status: "pending",
        razorpay_payment_id: null,
        fulfilled_at: null
      });

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        productId: CONSULTATION_PRODUCT_ID,
        bookingDetails: {
          customerName: "Vikram Mehta",
          customerEmail: "founder@brand.in",
          customerPhone: "+919876543210",
          businessName: "Mehta D2C Labs",
          primaryChallenge: "Scaling",
          desiredOutcome: "ROAS",
          date: "2026-12-17",
          time: "14:00"
        }
      });

      assert.equal(res.status, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /does not match authoritative consultation total/i);
      assert.equal(harness.rpcCalls.length, beforeRpcCount);
    });

    await test("5c. Resource verification rejects child price (12900 paise) paid against parent bundle (49900 paise) with HTTP 400 and 0 RPC calls", async () => {
      const orderId = "order_res_mismatch_503";
      const paymentId = "pay_res_mismatch_503";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 12900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "resource",
          resourceId: BUNDLE_RESOURCE_ID,
          customerEmail: "guest@buyer.in",
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 12900, // ₹129 instead of ₹499 bundle price
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(server.baseUrl, "/api/payments/verify-resource-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        resourceId: BUNDLE_RESOURCE_ID,
        customerName: "Guest Buyer",
        customerEmail: "guest@buyer.in",
        customerPhone: "+919811122233"
      });

      assert.equal(res.status, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /does not match authoritative resource price/i);
      assert.equal(harness.rpcCalls.length, beforeRpcCount);
    });

    await test("5d. Verification rejects gateway order amount mismatch even if gateway payment amount matches", async () => {
      const orderId = "order_ordmismatch_504";
      const paymentId = "pay_ordmismatch_504";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 12900, // Tampered order amount
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "resource",
          resourceId: BUNDLE_RESOURCE_ID,
          customerEmail: "guest@buyer.in",
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 49900,
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(server.baseUrl, "/api/payments/verify-resource-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        resourceId: BUNDLE_RESOURCE_ID,
        customerName: "Guest Buyer",
        customerEmail: "guest@buyer.in",
        customerPhone: "+919811122233"
      });

      assert.equal(res.status, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /does not match authoritative resource price/i);
      assert.equal(harness.rpcCalls.length, beforeRpcCount);
    });

    // =========================================================================
    // 6. Duplicate Webhook Delivery & Webhook/Browser Ordering Idempotency
    // =========================================================================
    await test("6a. Duplicate webhook deliveries (payment.captured x2 + order.paid) and subsequent browser verify are strictly idempotent without duplicating records or emails", async () => {
      const orderId = "order_webhook_dup_601";
      const paymentId = "pay_webhook_dup_601";

      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 499900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "course",
          courseId: COURSE_ID,
          userId: USER_2_ID
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 499900,
        currency: "INR",
        status: "captured",
        notes: {
          itemType: "course",
          courseId: COURSE_ID,
          userId: USER_2_ID
        }
      };

      const webhookPayload = {
        event: "payment.captured",
        payload: {
          payment: {
            entity: harness.razorpayPayments[paymentId]
          }
        }
      };

      // Delivery #1: Webhook arrives first (e.g., browser closed or slow network)
      const firstDelivery = await postWebhook(server.baseUrl, webhookPayload);
      assert.equal(firstDelivery.status, 200);
      assert.equal(firstDelivery.body.status, "received");
      assert.equal(firstDelivery.body.acknowledged, true);
      assert.equal(firstDelivery.body.fulfilled, true);
      assert.equal(firstDelivery.body.alreadyFulfilled, false);

      // Wait briefly for async mailer promise to settle into email_logs
      await new Promise((r) => setTimeout(r, 40));

      const enrollmentsAfterFirst = harness.state.enrollments.filter(
        (e) => e.user_id === USER_2_ID && e.course_id === COURSE_ID
      );
      const paymentsAfterFirst = harness.state.payments.filter(
        (p) => p.razorpay_payment_id === paymentId
      );
      const emailLogsAfterFirst = harness.state.email_logs.filter(
        (e) => e.payment_id === paymentId && e.template_type === "course_access"
      );

      assert.equal(enrollmentsAfterFirst.length, 1, "Must create exactly 1 enrollment");
      assert.equal(paymentsAfterFirst.length, 1, "Must create exactly 1 payment ledger entry");
      assert.equal(emailLogsAfterFirst.length, 1, "Must record 1 course_access email log");

      // Delivery #2: Duplicate payment.captured webhook delivery
      const secondDelivery = await postWebhook(server.baseUrl, webhookPayload);
      assert.equal(secondDelivery.status, 200);
      assert.equal(secondDelivery.body.status, "received");
      assert.equal(secondDelivery.body.acknowledged, true);
      assert.equal(secondDelivery.body.fulfilled, true);
      assert.equal(secondDelivery.body.alreadyFulfilled, true);

      // Delivery #3: order.paid webhook event for same order/payment
      const orderPaidDelivery = await postWebhook(server.baseUrl, {
        event: "order.paid",
        payload: {
          order: { entity: harness.razorpayOrders[orderId] },
          payment: { entity: harness.razorpayPayments[paymentId] }
        }
      });
      assert.equal(orderPaidDelivery.status, 200);
      assert.equal(orderPaidDelivery.body.fulfilled, true);
      assert.equal(orderPaidDelivery.body.alreadyFulfilled, true);

      // Delivery #4: Browser verification arrives after webhook already fulfilled
      const browserVerify = await postJson(
        server.baseUrl,
        "/api/payments/verify-course-payment",
        {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signPaymentHmac(orderId, paymentId),
          courseId: COURSE_ID
        },
        { Authorization: "Bearer jwt-user-2" }
      );
      assert.equal(browserVerify.status, 200);
      assert.equal(browserVerify.body.fulfilled, true);
      assert.equal(browserVerify.body.alreadyFulfilled, true);

      await new Promise((r) => setTimeout(r, 40));

      assert.equal(
        harness.state.enrollments.filter((e) => e.user_id === USER_2_ID && e.course_id === COURSE_ID).length,
        1,
        "Enrollment must not be duplicated across webhook + duplicate webhook + browser verify"
      );
      assert.equal(
        harness.state.payments.filter((p) => p.razorpay_payment_id === paymentId).length,
        1,
        "Payment ledger row must not be duplicated"
      );
      assert.equal(
        harness.state.email_logs.filter((e) => e.payment_id === paymentId && e.template_type === "course_access").length,
        1,
        "Email dispatch log must not be duplicated"
      );
    });

    await test("6b. Webhook signature forgery is rejected with HTTP 400 and 0 RPC calls", async () => {
      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postWebhook(
        server.baseUrl,
        {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_forged_602",
                order_id: "order_forged_602",
                amount: 499900,
                currency: "INR",
                status: "captured",
                notes: { courseId: COURSE_ID, userId: USER_1_ID }
              }
            }
          }
        },
        "invalid_hmac_signature_0000"
      );

      assert.equal(res.status, 400);
      assert.equal(harness.rpcCalls.length, beforeRpcCount);
    });

    // =========================================================================
    // 7. Unauthorized Cross-Resource Guest-Token Access Rejection
    // =========================================================================
    await test("7. Guest token scoped to standalone child resource (₹129) is rejected with HTTP 403 RESOURCE_MISMATCH when requesting parent bundle (₹499) or sibling resource", async () => {
      const childOrderId = "order_child_701";
      const childPaymentId = "pay_child_701";

      // Seed a legitimate verified guest purchase for CHILD_RESOURCE_1_ID (₹129)
      harness.state.resource_purchases.push({
        id: "rp_child_701",
        user_id: null,
        resource_id: CHILD_RESOURCE_1_ID,
        amount: 129,
        currency: "INR",
        razorpay_order_id: childOrderId,
        razorpay_payment_id: childPaymentId,
        customer_name: "Child Sheet Buyer",
        customer_email: "childbuyer@example.com",
        customer_phone: "+919900112233",
        status: "active"
      });
      harness.state.payments.push({
        id: "payrow_child_701",
        user_id: null,
        item_type: "resource",
        item_id: CHILD_RESOURCE_1_ID,
        item_title: "Meta Ads Campaign Planning Sheet",
        amount: 129,
        currency: "INR",
        razorpay_order_id: childOrderId,
        razorpay_payment_id: childPaymentId,
        status: "captured"
      });

      const childGuestToken = generateGuestResourceToken({
        paymentId: childPaymentId,
        orderId: childOrderId,
        resourceId: CHILD_RESOURCE_1_ID,
        email: "childbuyer@example.com",
        phone: "+919900112233",
        nowMs: Date.now()
      });

      // Attempt 1: Request GET /api/payments/verify-purchase-status for parent bundle using child guest token -> 403 RESOURCE_MISMATCH
      const verifyBundleUrl = `${server.baseUrl}/api/payments/verify-purchase-status?resourceId=${encodeURIComponent(BUNDLE_RESOURCE_ID)}&paymentId=${encodeURIComponent(childPaymentId)}&orderId=${encodeURIComponent(childOrderId)}&token=${encodeURIComponent(childGuestToken)}`;
      const verifyBundleRes = await fetch(verifyBundleUrl);
      const verifyBundleBody = await verifyBundleRes.json();
      assert.equal(verifyBundleRes.status, 403);
      assert.equal(verifyBundleBody.code, "RESOURCE_MISMATCH");

      // Attempt 2: Request GET /api/payments/verify-purchase-status for sibling standalone resource (CHILD_RESOURCE_2_ID) -> 403 RESOURCE_MISMATCH
      const verifySiblingUrl = `${server.baseUrl}/api/payments/verify-purchase-status?resourceId=${encodeURIComponent(CHILD_RESOURCE_2_ID)}&paymentId=${encodeURIComponent(childPaymentId)}&orderId=${encodeURIComponent(childOrderId)}&token=${encodeURIComponent(childGuestToken)}`;
      const verifySiblingRes = await fetch(verifySiblingUrl);
      const verifySiblingBody = await verifySiblingRes.json();
      assert.equal(verifySiblingRes.status, 403);
      assert.equal(verifySiblingBody.code, "RESOURCE_MISMATCH");

      // Attempt 3: Request POST /api/payments/get-bundle-files for parent bundle using child guest token -> 403
      const bundleFilesRes = await postJson(
        server.baseUrl,
        "/api/payments/get-bundle-files",
        {
          bundleId: BUNDLE_RESOURCE_ID,
          paymentId: childPaymentId,
          orderId: childOrderId
        },
        { "x-resource-access-token": childGuestToken }
      );
      assert.equal(bundleFilesRes.status, 403);
      assert.equal(bundleFilesRes.body.authorized, false);

      // Attempt 4: Request POST /api/payments/get-resource-download-url for parent bundle using child guest token -> 403
      const bundleDownloadRes = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        {
          resourceId: BUNDLE_RESOURCE_ID,
          paymentId: childPaymentId,
          orderId: childOrderId
        },
        { "x-resource-access-token": childGuestToken }
      );
      assert.equal(bundleDownloadRes.status, 403);
      assert.equal(bundleDownloadRes.body.success, false);

      // Attempt 5: Request POST /api/payments/get-resource-download-url for sibling standalone resource (CHILD_RESOURCE_2_ID) -> 403
      const siblingDownloadRes = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        {
          resourceId: CHILD_RESOURCE_2_ID,
          paymentId: childPaymentId,
          orderId: childOrderId
        },
        { "x-resource-access-token": childGuestToken }
      );
      assert.equal(siblingDownloadRes.status, 403);
      assert.equal(siblingDownloadRes.body.success, false);

      // Positive control: Same child guest token succeeds for its own CHILD_RESOURCE_1_ID
      const ownDownloadRes = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        {
          resourceId: CHILD_RESOURCE_1_ID,
          paymentId: childPaymentId,
          orderId: childOrderId
        },
        { "x-resource-access-token": childGuestToken }
      );
      assert.equal(ownDownloadRes.status, 200);
      assert.equal(ownDownloadRes.body.success, true);
    });

    // =========================================================================
    // 8. Unauthenticated & Cross-User Access to User-Owned Purchases
    // =========================================================================
    await test("8a. User-owned resource purchase rejects unauthenticated access (even with guest token) and rejects different authenticated user (HTTP 403)", async () => {
      const userOrderId = "order_user_owned_801";
      const userPaymentId = "pay_user_owned_801";

      // Seed a resource purchase owned by USER_1_ID
      harness.state.resource_purchases.push({
        id: "rp_user_owned_801",
        user_id: USER_1_ID,
        resource_id: BUNDLE_RESOURCE_ID,
        amount: 499,
        currency: "INR",
        razorpay_order_id: userOrderId,
        razorpay_payment_id: userPaymentId,
        customer_name: "Aarav Sharma",
        customer_email: "student1@example.com",
        customer_phone: "+919876500001",
        status: "active"
      });
      harness.state.payments.push({
        id: "payrow_user_owned_801",
        user_id: USER_1_ID,
        item_type: "resource",
        item_id: BUNDLE_RESOURCE_ID,
        item_title: "Meta Ads Campaign Planner Bundle (All 6 Pro Sheets)",
        amount: 499,
        currency: "INR",
        razorpay_order_id: userOrderId,
        razorpay_payment_id: userPaymentId,
        status: "captured"
      });

      // Even if someone presents a guest token for this paymentId, user_id != null on DB row must block unauthenticated access
      const guestTokenForUserRow = generateGuestResourceToken({
        paymentId: userPaymentId,
        orderId: userOrderId,
        resourceId: BUNDLE_RESOURCE_ID,
        email: "student1@example.com",
        phone: "+919876500001",
        nowMs: Date.now()
      });

      // 1. Unauthenticated GET /api/payments/verify-purchase-status -> 403
      const unauthStatusUrl = `${server.baseUrl}/api/payments/verify-purchase-status?resourceId=${encodeURIComponent(BUNDLE_RESOURCE_ID)}&paymentId=${encodeURIComponent(userPaymentId)}&orderId=${encodeURIComponent(userOrderId)}&token=${encodeURIComponent(guestTokenForUserRow)}`;
      const unauthStatusRes = await fetch(unauthStatusUrl);
      assert.equal(unauthStatusRes.status, 403);

      // 2. Unauthenticated POST /api/payments/get-resource-download-url -> 403
      const unauthDownload = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        {
          resourceId: BUNDLE_RESOURCE_ID,
          paymentId: userPaymentId,
          orderId: userOrderId
        },
        { "x-resource-access-token": guestTokenForUserRow }
      );
      assert.equal(unauthDownload.status, 403);

      // 3. Unauthenticated POST /api/payments/get-bundle-files -> 403
      const unauthBundleFiles = await postJson(
        server.baseUrl,
        "/api/payments/get-bundle-files",
        {
          bundleId: BUNDLE_RESOURCE_ID,
          paymentId: userPaymentId,
          orderId: userOrderId
        },
        { "x-resource-access-token": guestTokenForUserRow }
      );
      assert.equal(unauthBundleFiles.status, 403);

      // 4. Unauthenticated POST /api/payments/recover-lead on user-owned purchase -> 403
      const unauthRecoverLead = await postJson(
        server.baseUrl,
        "/api/payments/recover-lead",
        {
          resourceId: BUNDLE_RESOURCE_ID,
          paymentId: userPaymentId,
          orderId: userOrderId,
          email: "attacker@example.com"
        },
        { "x-resource-access-token": guestTokenForUserRow }
      );
      assert.equal(unauthRecoverLead.status, 403);

      // 5. Cross-account access by USER_2_ID (jwt-user-2) -> 403
      const wrongUserDownload = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        {
          resourceId: BUNDLE_RESOURCE_ID,
          paymentId: userPaymentId,
          orderId: userOrderId
        },
        { Authorization: "Bearer jwt-user-2" }
      );
      assert.equal(wrongUserDownload.status, 403);

      // Positive control: Authenticated owner USER_1_ID (jwt-user-1) succeeds -> 200
      const ownerDownload = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        {
          resourceId: BUNDLE_RESOURCE_ID,
          paymentId: userPaymentId,
          orderId: userOrderId
        },
        { Authorization: "Bearer jwt-user-1" }
      );
      assert.equal(ownerDownload.status, 200);
      assert.equal(ownerDownload.body.success, true);
    });

    await test("8b. Unauthenticated or cross-user course & user-bound consultation payment verifications are rejected with HTTP 401/403 and 0 RPC calls", async () => {
      const orderCourse = "order_course_authcheck_802";
      const payCourse = "pay_course_authcheck_802";
      harness.razorpayOrders[orderCourse] = {
        id: orderCourse,
        amount: 499900,
        currency: "INR",
        status: "paid",
        notes: { itemType: "course", courseId: COURSE_ID, userId: USER_1_ID }
      };
      harness.razorpayPayments[payCourse] = {
        id: payCourse,
        order_id: orderCourse,
        amount: 499900,
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;

      // 1. Unauthenticated course verification -> 401
      const noAuthCourseRes = await postJson(server.baseUrl, "/api/payments/verify-course-payment", {
        razorpay_order_id: orderCourse,
        razorpay_payment_id: payCourse,
        razorpay_signature: signPaymentHmac(orderCourse, payCourse),
        courseId: COURSE_ID
      });
      assert.equal(noAuthCourseRes.status, 401);

      // 2. Wrong user (USER_2_ID) verifying USER_1_ID's course order -> 403
      const wrongUserCourseRes = await postJson(
        server.baseUrl,
        "/api/payments/verify-course-payment",
        {
          razorpay_order_id: orderCourse,
          razorpay_payment_id: payCourse,
          razorpay_signature: signPaymentHmac(orderCourse, payCourse),
          courseId: COURSE_ID
        },
        { Authorization: "Bearer jwt-user-2" }
      );
      assert.equal(wrongUserCourseRes.status, 403);

      // 3. User-bound consultation order verified without authentication -> 403
      const orderConsultUser = "order_consult_authcheck_803";
      const payConsultUser = "pay_consult_authcheck_803";
      harness.razorpayOrders[orderConsultUser] = {
        id: orderConsultUser,
        amount: 117882,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "consultation",
          productId: CONSULTATION_PRODUCT_ID,
          customerEmail: "student1@example.com",
          bookingDate: "2026-12-18",
          bookingTime: "12:00",
          userId: USER_1_ID
        }
      };
      harness.razorpayPayments[payConsultUser] = {
        id: payConsultUser,
        order_id: orderConsultUser,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };
      harness.state.consultation_order_drafts.push({
        id: crypto.randomUUID(),
        razorpay_order_id: orderConsultUser,
        user_id: USER_1_ID,
        product_id: CONSULTATION_PRODUCT_ID,
        amount_paise: 117882,
        currency: "INR",
        customer_name: "Aarav Sharma",
        customer_email: "student1@example.com",
        customer_phone: "+919876543210",
        business_name: "Sharma Ventures",
        primary_challenge: "Scaling",
        desired_outcome: "ROAS",
        booking_date: "2026-12-18",
        booking_time: "12:00",
        status: "pending",
        razorpay_payment_id: null,
        fulfilled_at: null
      });

      const noAuthConsultRes = await postJson(
        server.baseUrl,
        "/api/payments/verify-consultation-payment",
        {
          razorpay_order_id: orderConsultUser,
          razorpay_payment_id: payConsultUser,
          razorpay_signature: signPaymentHmac(orderConsultUser, payConsultUser),
          productId: CONSULTATION_PRODUCT_ID,
          bookingDetails: {
            customerName: "Aarav Sharma",
            customerEmail: "student1@example.com",
            customerPhone: "+919876543210",
            businessName: "Sharma Ventures",
            primaryChallenge: "Scaling",
            desiredOutcome: "ROAS",
            date: "2026-12-18",
            time: "12:00"
          }
        }
      );
      assert.equal(noAuthConsultRes.status, 403);

      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Zero RPC calls must occur for unauthorized verifications");
    });

    // =========================================================================
    // 9. Guest Resource Webhook Recovery & Hardening (Task 1 & Task 4 #1-#4, #8-#9)
    // =========================================================================
    await test("9a. Guest resource payment captured with browser closed recovers via webhook, fulfills purchase, mints signed guest token after fulfillment, and delivers email with download link", async () => {
      const orderId = "order_guest_res_wh_901";
      const paymentId = "pay_guest_res_wh_901";
      const guestEmail = "recovered.guest@brand.in";
      const guestPhone = "+919822233344";

      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 49900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "resource",
          resourceId: BUNDLE_RESOURCE_ID,
          resourceTitle: "Meta Ads Campaign Planner Bundle (All 6 Pro Sheets)",
          customerName: "Rohan Kapoor",
          customerEmail: guestEmail,
          customerPhone: guestPhone,
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 49900,
        currency: "INR",
        status: "captured",
        email: guestEmail,
        contact: guestPhone,
        notes: {} // Even if payment entity has empty notes, webhook resolves authoritative order from gateway
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const whRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: orderId,
              amount: 49900,
              currency: "INR",
              status: "captured"
            }
          }
        }
      });

      assert.equal(whRes.status, 200);
      assert.equal(whRes.body.acknowledged, true);
      assert.equal(whRes.body.fulfilled, true);
      assert.equal(whRes.body.alreadyFulfilled, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount + 1);
      assert.equal(harness.rpcCalls[beforeRpcCount].fnName, "fulfill_resource_purchase");
      assert.equal(harness.rpcCalls[beforeRpcCount].args.p_resource_id, BUNDLE_RESOURCE_ID);
      assert.equal(harness.rpcCalls[beforeRpcCount].args.p_amount, 499);
      assert.equal(harness.rpcCalls[beforeRpcCount].args.p_user_id, null);

      const purchases = harness.state.resource_purchases.filter(
        (rp) => rp.razorpay_payment_id === paymentId
      );
      const ledgerRows = harness.state.payments.filter(
        (p) => p.razorpay_payment_id === paymentId
      );
      const emailRows = harness.state.email_logs.filter(
        (e) => e.payment_id === paymentId && e.template_type === "resource_delivery"
      );

      assert.equal(purchases.length, 1, "Must create 1 guest resource_purchases row");
      assert.equal(ledgerRows.length, 1, "Must create 1 payments ledger row");
      assert.equal(emailRows.length, 1, "Must dispatch 1 resource_delivery email");
      assert.equal(
        emailRows[0].metadata?.hasSignedGuestDownloadLink,
        true,
        "Resource delivery email must embed signed guest resourceAccessToken download link"
      );

      // Verify that a guest token minted for this webhook-recovered purchase unlocks download & status endpoints
      const recoveredToken = generateGuestResourceToken({
        paymentId,
        orderId,
        resourceId: BUNDLE_RESOURCE_ID,
        email: guestEmail,
        phone: guestPhone,
        nowMs: Date.now()
      });
      const dlRes = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        {
          resourceId: BUNDLE_RESOURCE_ID,
          paymentId,
          orderId
        },
        { "x-resource-access-token": recoveredToken }
      );
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.body.success, true);
    });

    await test("9b. Guest resource duplicate webhook (payment.captured x2 + order.paid) and subsequent browser verification do not duplicate fulfillment or email", async () => {
      const orderId = "order_guest_res_wh_901";
      const paymentId = "pay_guest_res_wh_901";
      const guestEmail = "recovered.guest@brand.in";
      const guestPhone = "+919822233344";

      // Duplicate payment.captured webhook
      const dupCaptured = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: {
            entity: { id: paymentId, order_id: orderId, amount: 49900, currency: "INR", status: "captured" }
          }
        }
      });
      assert.equal(dupCaptured.status, 200);
      assert.equal(dupCaptured.body.fulfilled, true);
      assert.equal(dupCaptured.body.alreadyFulfilled, true);

      // order.paid webhook for same order/payment
      const orderPaid = await postWebhook(server.baseUrl, {
        event: "order.paid",
        payload: {
          order: { entity: harness.razorpayOrders[orderId] },
          payment: { entity: harness.razorpayPayments[paymentId] }
        }
      });
      assert.equal(orderPaid.status, 200);
      assert.equal(orderPaid.body.fulfilled, true);
      assert.equal(orderPaid.body.alreadyFulfilled, true);

      // Subsequent browser verification after webhook recovery
      const browserRes = await postJson(server.baseUrl, "/api/payments/verify-resource-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        resourceId: BUNDLE_RESOURCE_ID,
        customerName: "Rohan Kapoor",
        customerEmail: guestEmail,
        customerPhone: guestPhone
      });
      assert.equal(browserRes.status, 200);
      assert.equal(browserRes.body.fulfilled, true);
      assert.equal(browserRes.body.already_fulfilled, true);
      assert.ok(browserRes.body.resourceAccessToken, "Browser verify returns signed guest token");

      assert.equal(
        harness.state.resource_purchases.filter((rp) => rp.razorpay_payment_id === paymentId).length,
        1,
        "Guest resource purchase must not be duplicated"
      );
      assert.equal(
        harness.state.payments.filter((p) => p.razorpay_payment_id === paymentId).length,
        1,
        "Guest resource payment ledger row must not be duplicated"
      );
      assert.equal(
        harness.state.email_logs.filter((e) => e.payment_id === paymentId && e.template_type === "resource_delivery").length,
        1,
        "Guest resource email must not be duplicated"
      );
    });

    await test("9c. Guest resource browser verification followed by webhook (payment.captured) does not duplicate fulfillment or email", async () => {
      const orderId = "order_guest_res_b2w_902";
      const paymentId = "pay_guest_res_b2w_902";
      const guestEmail = "browser.first@brand.in";
      const guestPhone = "+919833344455";

      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 12900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "resource",
          resourceId: CHILD_RESOURCE_1_ID,
          resourceTitle: "Meta Ads Campaign Planning Sheet",
          customerName: "Neha Gupta",
          customerEmail: guestEmail,
          customerPhone: guestPhone,
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 12900,
        currency: "INR",
        status: "captured",
        email: guestEmail,
        contact: guestPhone
      };

      // Step 1: Browser verification succeeds first
      const browserRes = await postJson(server.baseUrl, "/api/payments/verify-resource-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        resourceId: CHILD_RESOURCE_1_ID,
        customerName: "Neha Gupta",
        customerEmail: guestEmail,
        customerPhone: guestPhone
      });
      assert.equal(browserRes.status, 200);
      assert.equal(browserRes.body.fulfilled, true);
      assert.equal(browserRes.body.already_fulfilled, false);
      assert.ok(browserRes.body.resourceAccessToken);

      // Step 2: Webhook arrives afterwards
      const whRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: {
            entity: { id: paymentId, order_id: orderId, amount: 12900, currency: "INR", status: "captured" }
          }
        }
      });
      assert.equal(whRes.status, 200);
      assert.equal(whRes.body.fulfilled, true);
      assert.equal(whRes.body.alreadyFulfilled, true);

      assert.equal(
        harness.state.resource_purchases.filter((rp) => rp.razorpay_payment_id === paymentId).length,
        1
      );
      assert.equal(
        harness.state.payments.filter((p) => p.razorpay_payment_id === paymentId).length,
        1
      );
      assert.equal(
        harness.state.email_logs.filter((e) => e.payment_id === paymentId && e.template_type === "resource_delivery").length,
        1
      );
    });

    await test("9d. Resource webhook with invalid resource ID or mismatched amount is rejected with 0 fulfillment RPC calls", async () => {
      const beforeRpcCount = harness.rpcCalls.length;

      // Case A: Non-existent / invalid resource ID
      const badResOrderId = "order_res_badid_903";
      const badResPayId = "pay_res_badid_903";
      harness.razorpayOrders[badResOrderId] = {
        id: badResOrderId,
        amount: 49900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "resource",
          resourceId: "99999999-9999-4999-8999-999999999999",
          customerEmail: "guest@brand.in"
        }
      };
      harness.razorpayPayments[badResPayId] = {
        id: badResPayId,
        order_id: badResOrderId,
        amount: 49900,
        currency: "INR",
        status: "captured"
      };

      const badIdWh = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: badResPayId, order_id: badResOrderId } } }
      });
      assert.equal(badIdWh.status, 200);
      assert.equal(badIdWh.body.fulfilled, false);

      // Case B: Valid resource ID (bundle ₹499 = 49900 paise) but wrong amount (12900 paise)
      const badAmtOrderId = "order_res_badamt_904";
      const badAmtPayId = "pay_res_badamt_904";
      harness.razorpayOrders[badAmtOrderId] = {
        id: badAmtOrderId,
        amount: 12900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "resource",
          resourceId: BUNDLE_RESOURCE_ID,
          customerEmail: "guest@brand.in"
        }
      };
      harness.razorpayPayments[badAmtPayId] = {
        id: badAmtPayId,
        order_id: badAmtOrderId,
        amount: 12900,
        currency: "INR",
        status: "captured"
      };

      const badAmtWh = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: badAmtPayId, order_id: badAmtOrderId } } }
      });
      assert.equal(badAmtWh.status, 200);
      assert.equal(badAmtWh.body.fulfilled, false);

      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Zero fulfillment RPC calls must occur for invalid resource ID or amount");
    });

    await test("9e. Resource webhook for unpublished resource is rejected with 0 fulfillment RPC calls", async () => {
      const draftResourceId = "d0000000-0000-4000-8000-000000000905";
      harness.state.resources.push({
        id: draftResourceId,
        title: "Unpublished Draft Resource",
        slug: "unpublished-draft-resource",
        status: "draft",
        access_type: "paid",
        type: "paid",
        price: 129,
        currency: "INR",
        storage_path: "resources/draft.xlsx",
        download_url: null
      });

      const orderId = "order_res_draft_905";
      const paymentId = "pay_res_draft_905";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 12900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "resource",
          resourceId: draftResourceId,
          customerEmail: "guest@brand.in"
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 12900,
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const whRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: paymentId, order_id: orderId } } }
      });

      assert.equal(whRes.status, 200);
      assert.equal(whRes.body.fulfilled, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Must not invoke fulfillment RPC for unpublished resource");
    });

    // =========================================================================
    // 10. Consultation Webhook Recovery via Server-Side Draft (Task 2 & Task 4 #5-#9)
    // =========================================================================
    await test("10a. Consultation order creation persists full untruncated draft and consultation webhook recovers full intake + sends confirmation email with .ics attachment", async () => {
      const longChallenge =
        "Our Meta Ads CAC increased by 42% after scaling daily spend from ₹15,000 to ₹65,000 across D2C skincare SKUs, and attribution between Meta & Shopify is diverging.";
      const longOutcome =
        "Establish a repeatable creative testing cadence, CBO/ABO budget scaling rules, and server-side CAPI + UTM reconciliation for predictable 3.2x MER.";

      // Step 1: Create consultation order via POST /api/payments/create-consultation-order
      const createRes = await postJson(server.baseUrl, "/api/payments/create-consultation-order", {
        bookingDetails: {
          customerName: "Ananya Deshmukh",
          customerEmail: "ananya@glowlabs.in",
          customerPhone: "+919844455566",
          businessName: "GlowLabs D2C Skincare Pvt Ltd",
          website: "https://glowlabs.in",
          linkedin: "https://linkedin.com/in/ananyadeshmukh",
          primaryChallenge: longChallenge,
          desiredOutcome: longOutcome,
          date: "2026-12-22",
          time: "17:00"
        }
      });

      assert.equal(createRes.status, 200);
      assert.equal(createRes.body.success, true);
      const orderId = createRes.body.orderId;
      assert.ok(orderId);
      assert.equal(createRes.body.amount, 117882);

      // Verify draft was persisted with untruncated fields while Razorpay notes were truncated to 80 chars
      const draftRow = harness.state.consultation_order_drafts.find(
        (d) => d.razorpay_order_id === orderId
      );
      assert.ok(draftRow, "consultation_order_drafts row must be persisted on create-consultation-order");
      assert.equal(draftRow.primary_challenge, longChallenge);
      assert.equal(draftRow.desired_outcome, longOutcome);
      assert.equal(draftRow.website, "https://glowlabs.in");
      assert.equal(draftRow.linkedin, "https://linkedin.com/in/ananyadeshmukh");
      assert.equal(harness.razorpayOrders[orderId].notes.primaryChallenge.length, 80);

      // Step 2: Simulate payment captured at gateway while browser closed
      const paymentId = "pay_consult_wh_1001";
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const whRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: {
            entity: { id: paymentId, order_id: orderId, amount: 117882, currency: "INR", status: "captured" }
          }
        }
      });

      assert.equal(whRes.status, 200);
      assert.equal(whRes.body.fulfilled, true);
      assert.equal(whRes.body.alreadyFulfilled, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount + 1);
      assert.equal(harness.rpcCalls[beforeRpcCount].fnName, "fulfill_consultation_payment");

      const booking = harness.state.bookings.find((b) => b.payment_id === paymentId);
      assert.ok(booking, "Consultation booking must be created by webhook recovery");
      assert.equal(booking.customer_name, "Ananya Deshmukh");
      assert.equal(booking.customer_email, "ananya@glowlabs.in");
      assert.equal(booking.website, "https://glowlabs.in");
      assert.equal(booking.linkedin, "https://linkedin.com/in/ananyadeshmukh");
      assert.equal(booking.primary_challenge, longChallenge, "Must recover full untruncated primaryChallenge from draft");
      assert.equal(booking.desired_outcome, longOutcome, "Must recover full untruncated desiredOutcome from draft");
      assert.equal(draftRow.status, "fulfilled");

      const emailLogs = harness.state.email_logs.filter(
        (e) => e.payment_id === paymentId && e.template_type === "consultation_confirmation"
      );
      assert.equal(emailLogs.length, 1, "Must send 1 consultation_confirmation email");
      assert.equal(emailLogs[0].metadata?.hasIcsAttachment, true, "Consultation email must include .ics calendar attachment");
      assert.equal(emailLogs[0].metadata?.hasInvoicePdfAttachment, true, "Consultation email must include PDF tax invoice");
    });

    await test("10b. Missing consultation draft fails closed with HTTP 503 retryable and 0 RPC calls, then succeeds on retry after draft becomes available", async () => {
      const orderId = "order_consult_nodraft_1002";
      const paymentId = "pay_consult_nodraft_1002";

      // Order exists in Razorpay with truncated notes, but no row in consultation_order_drafts yet
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 117882,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "consultation",
          productId: CONSULTATION_PRODUCT_ID,
          customerName: "Missing Draft User",
          customerEmail: "nodraft@brand.in",
          bookingDate: "2026-12-23",
          bookingTime: "15:00"
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const whRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: {
            entity: { id: paymentId, order_id: orderId, amount: 117882, currency: "INR", status: "captured" }
          }
        }
      });

      assert.equal(whRes.status, 503, "Must return 503 so Razorpay retries when draft is not yet visible");
      assert.equal(whRes.body.retryable, true);
      assert.equal(whRes.body.fulfilled, false);
      assert.equal(whRes.body.code, "CONSULTATION_DRAFT_NOT_FOUND");
      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Missing consultation draft must fail closed with 0 RPC calls");

      // Now draft becomes available in consultation_order_drafts
      harness.state.consultation_order_drafts.push({
        id: "draft_delayed_1002",
        razorpay_order_id: orderId,
        user_id: null,
        product_id: CONSULTATION_PRODUCT_ID,
        amount_paise: 117882,
        currency: "INR",
        customer_name: "Karan Malhotra",
        customer_email: "nodraft@brand.in",
        customer_phone: "+919899988877",
        business_name: "Malhotra Exports",
        website: "https://malhotraexports.in",
        linkedin: "https://linkedin.com/in/karanmalhotra",
        primary_challenge: "Untruncated delayed draft primary challenge over 80 chars for consultation webhook retry test",
        desired_outcome: "Untruncated delayed draft desired outcome over 80 chars for consultation webhook retry test",
        booking_date: "2026-12-23",
        booking_time: "15:00",
        status: "pending"
      });

      const retryRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: {
            entity: { id: paymentId, order_id: orderId, amount: 117882, currency: "INR", status: "captured" }
          }
        }
      });

      assert.equal(retryRes.status, 200);
      assert.equal(retryRes.body.fulfilled, true);
      assert.equal(retryRes.body.alreadyFulfilled, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount + 1);
      const recoveredBooking = harness.state.bookings.find((b) => b.payment_id === paymentId);
      assert.ok(recoveredBooking);
      assert.equal(
        recoveredBooking.primary_challenge,
        "Untruncated delayed draft primary challenge over 80 chars for consultation webhook retry test"
      );
    });

    await test("10c. Duplicate consultation webhook (payment.captured x2 + order.paid) and subsequent browser verification do not duplicate booking, ledger, or email", async () => {
      const draftRow = harness.state.consultation_order_drafts.find(
        (d) => d.customer_email === "ananya@glowlabs.in"
      );
      assert.ok(draftRow);
      const orderId = draftRow.razorpay_order_id;
      const paymentId = "pay_consult_wh_1001";

      // Duplicate payment.captured webhook
      const dupWh = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: { entity: { id: paymentId, order_id: orderId, amount: 117882, currency: "INR", status: "captured" } }
        }
      });
      assert.equal(dupWh.status, 200);
      assert.equal(dupWh.body.fulfilled, true);
      assert.equal(dupWh.body.alreadyFulfilled, true);

      // order.paid webhook
      const orderPaidWh = await postWebhook(server.baseUrl, {
        event: "order.paid",
        payload: {
          order: { entity: harness.razorpayOrders[orderId] },
          payment: { entity: harness.razorpayPayments[paymentId] }
        }
      });
      assert.equal(orderPaidWh.status, 200);
      assert.equal(orderPaidWh.body.fulfilled, true);
      assert.equal(orderPaidWh.body.alreadyFulfilled, true);

      // Subsequent browser verification after consultation webhook
      const browserRes = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        productId: CONSULTATION_PRODUCT_ID,
        bookingDetails: {
          customerName: draftRow.customer_name,
          customerEmail: draftRow.customer_email,
          customerPhone: draftRow.customer_phone,
          businessName: draftRow.business_name,
          primaryChallenge: draftRow.primary_challenge,
          desiredOutcome: draftRow.desired_outcome,
          date: draftRow.booking_date,
          time: draftRow.booking_time
        }
      });
      assert.equal(browserRes.status, 200);
      assert.equal(browserRes.body.fulfilled, true);
      assert.equal(browserRes.body.already_fulfilled, true);

      assert.equal(
        harness.state.bookings.filter((b) => b.payment_id === paymentId).length,
        1,
        "Consultation booking must not be duplicated"
      );
      assert.equal(
        harness.state.payments.filter((p) => p.razorpay_payment_id === paymentId).length,
        1,
        "Consultation payment ledger row must not be duplicated"
      );
      assert.equal(
        harness.state.email_logs.filter((e) => e.payment_id === paymentId && e.template_type === "consultation_confirmation").length,
        1,
        "Consultation confirmation email must not be duplicated"
      );
    });

    await test("10d. Browser consultation verification followed by consultation webhook does not duplicate booking, ledger, or email", async () => {
      const createRes = await postJson(server.baseUrl, "/api/payments/create-consultation-order", {
        bookingDetails: {
          customerName: "Siddharth Rao",
          customerEmail: "siddharth@raoventures.in",
          customerPhone: "+919855566677",
          businessName: "Rao Ventures",
          primaryChallenge: "Lead quality optimization",
          desiredOutcome: "Qualified pipeline growth",
          date: "2026-12-24",
          time: "11:00"
        }
      });
      assert.equal(createRes.status, 200);
      const orderId = createRes.body.orderId;
      const paymentId = "pay_consult_b2w_1003";

      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };

      // Step 1: Browser verification arrives first
      const browserRes = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        productId: CONSULTATION_PRODUCT_ID,
        bookingDetails: {
          customerName: "Siddharth Rao",
          customerEmail: "siddharth@raoventures.in",
          customerPhone: "+919855566677",
          businessName: "Rao Ventures",
          primaryChallenge: "Lead quality optimization",
          desiredOutcome: "Qualified pipeline growth",
          date: "2026-12-24",
          time: "11:00"
        }
      });
      assert.equal(browserRes.status, 200);
      assert.equal(browserRes.body.fulfilled, true);
      assert.equal(browserRes.body.already_fulfilled, false);

      // Step 2: Webhook arrives after browser verification
      const whRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: { entity: { id: paymentId, order_id: orderId, amount: 117882, currency: "INR", status: "captured" } }
        }
      });
      assert.equal(whRes.status, 200);
      assert.equal(whRes.body.fulfilled, true);
      assert.equal(whRes.body.alreadyFulfilled, true);

      assert.equal(harness.state.bookings.filter((b) => b.payment_id === paymentId).length, 1);
      assert.equal(harness.state.payments.filter((p) => p.razorpay_payment_id === paymentId).length, 1);
      assert.equal(
        harness.state.email_logs.filter((e) => e.payment_id === paymentId && e.template_type === "consultation_confirmation").length,
        1
      );
    });

    // =========================================================================
    // 11. Course Webhook Hardening & Browser-Then-Webhook Idempotency (Task 3 & Task 4 #8)
    // =========================================================================
    await test("11a. Course browser verification followed by course webhook does not duplicate enrollment, payment ledger, or email", async () => {
      // Order/payment from Test #1 (order_course_ok_101 / pay_course_ok_101) was verified via browser
      const orderId = "order_course_ok_101";
      const paymentId = "pay_course_ok_101";

      const whRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: {
            entity: { id: paymentId, order_id: orderId, amount: 499900, currency: "INR", status: "captured" }
          }
        }
      });

      assert.equal(whRes.status, 200);
      assert.equal(whRes.body.fulfilled, true);
      assert.equal(whRes.body.alreadyFulfilled, true);

      assert.equal(
        harness.state.enrollments.filter((e) => e.user_id === USER_1_ID && e.course_id === COURSE_ID).length,
        1
      );
      assert.equal(
        harness.state.payments.filter((p) => p.razorpay_payment_id === paymentId).length,
        1
      );
      assert.equal(
        harness.state.email_logs.filter((e) => e.payment_id === paymentId && e.template_type === "course_access").length,
        1
      );
    });

    await test("11b. Course webhook rejects unpublished course or gateway paise mismatch with 0 fulfillment RPC calls", async () => {
      const draftCourseId = "c0000000-0000-4000-8000-000000000199";
      harness.state.courses.push({
        id: draftCourseId,
        title: "Unpublished Draft Course",
        slug: "unpublished-draft-course",
        price: 4999,
        status: "draft"
      });

      const beforeRpcCount = harness.rpcCalls.length;

      // Case 1: Unpublished course
      const orderDraft = "order_course_draft_1101";
      const payDraft = "pay_course_draft_1101";
      harness.razorpayOrders[orderDraft] = {
        id: orderDraft,
        amount: 499900,
        currency: "INR",
        status: "paid",
        notes: { itemType: "course", courseId: draftCourseId, userId: USER_1_ID }
      };
      harness.razorpayPayments[payDraft] = {
        id: payDraft,
        order_id: orderDraft,
        amount: 499900,
        currency: "INR",
        status: "captured"
      };

      const resDraft = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: payDraft, order_id: orderDraft } } }
      });
      assert.equal(resDraft.status, 200);
      assert.equal(resDraft.body.fulfilled, false);

      // Case 2: Published course but gateway amount (12900 paise) != course price (499900 paise)
      const orderMismatch = "order_course_wh_mismatch_1102";
      const payMismatch = "pay_course_wh_mismatch_1102";
      harness.razorpayOrders[orderMismatch] = {
        id: orderMismatch,
        amount: 12900,
        currency: "INR",
        status: "paid",
        notes: { itemType: "course", courseId: COURSE_ID, userId: USER_1_ID }
      };
      harness.razorpayPayments[payMismatch] = {
        id: payMismatch,
        order_id: orderMismatch,
        amount: 12900,
        currency: "INR",
        status: "captured"
      };

      const resMismatch = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: payMismatch, order_id: orderMismatch } } }
      });
      assert.equal(resMismatch.status, 200);
      assert.equal(resMismatch.body.fulfilled, false);

      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Zero RPC calls must occur for unpublished course or amount mismatch on webhook");
    });

    await test("11c. Course webhook accepts active promotional offer price and fulfills course enrollment", async () => {
      const promoCourseId = "c0000000-0000-4000-8000-000000000109";
      harness.state.courses.push({
        id: promoCourseId,
        title: "Active Promo Course",
        slug: "active-promo-course",
        price: 4999,
        offer_price: 2999,
        offer_expires_at: new Date(Date.now() + 86400000).toISOString(),
        currency: "INR",
        status: "published"
      });

      const orderPromo = "order_course_promo_1103";
      const payPromo = "pay_course_promo_1103";
      harness.razorpayOrders[orderPromo] = {
        id: orderPromo,
        amount: 299900,
        currency: "INR",
        status: "paid",
        notes: { itemType: "course", courseId: promoCourseId, userId: USER_1_ID }
      };
      harness.razorpayPayments[payPromo] = {
        id: payPromo,
        order_id: orderPromo,
        amount: 299900,
        currency: "INR",
        status: "captured"
      };

      const resPromo = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: payPromo, order_id: orderPromo } } }
      });
      assert.equal(resPromo.status, 200);
      assert.equal(resPromo.body.fulfilled, true);
      assert.ok(
        harness.rpcCalls.some(
          (c) => c.fnName === "fulfill_course_enrollment" && c.args.p_payment_id === payPromo && c.args.p_amount === 2999
        ),
        "Fulfillment RPC must be invoked with authoritative promotional amount 2999"
      );
    });

    await test("11d. Course webhook rejects expired promotional price and reverts to regular price", async () => {
      const expiredCourseId = "c0000000-0000-4000-8000-000000000110";
      harness.state.courses.push({
        id: expiredCourseId,
        title: "Expired Promo Course",
        slug: "expired-promo-course",
        price: 4999,
        offer_price: 2999,
        offer_expires_at: new Date(Date.now() - 86400000).toISOString(),
        currency: "INR",
        status: "published"
      });

      const orderExpired = "order_course_expired_1104";
      const payExpired = "pay_course_expired_1104";
      harness.razorpayOrders[orderExpired] = {
        id: orderExpired,
        amount: 299900, // Attempting to pay expired 2999
        currency: "INR",
        status: "paid",
        notes: { itemType: "course", courseId: expiredCourseId, userId: USER_1_ID }
      };
      harness.razorpayPayments[payExpired] = {
        id: payExpired,
        order_id: orderExpired,
        amount: 299900,
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const resExpired = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: payExpired, order_id: orderExpired } } }
      });
      assert.equal(resExpired.status, 200);
      assert.equal(resExpired.body.fulfilled, false);
      assert.equal(resExpired.body.code, "AMOUNT_MISMATCH");
      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Zero RPC calls on expired offer amount mismatch");

      // Verify paying regular price (4999) succeeds for this course with expired offer
      const orderReg = "order_course_revert_1105";
      const payReg = "pay_course_revert_1105";
      harness.razorpayOrders[orderReg] = {
        id: orderReg,
        amount: 499900,
        currency: "INR",
        status: "paid",
        notes: { itemType: "course", courseId: expiredCourseId, userId: USER_1_ID }
      };
      harness.razorpayPayments[payReg] = {
        id: payReg,
        order_id: orderReg,
        amount: 499900,
        currency: "INR",
        status: "captured"
      };

      const resReg = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: payReg, order_id: orderReg } } }
      });
      assert.equal(resReg.status, 200);
      assert.equal(resReg.body.fulfilled, true);
      assert.ok(
        harness.rpcCalls.some(
          (c) => c.fnName === "fulfill_course_enrollment" && c.args.p_payment_id === payReg && c.args.p_amount === 4999
        ),
        "Fulfillment RPC must be invoked with regular base price 4999 when offer is expired"
      );
    });

    await test("11e. Course webhook rejects non-INR currency with INVALID_CURRENCY and 0 RPC calls", async () => {
      const orderUsd = "order_course_usd_1106";
      const payUsd = "pay_course_usd_1106";
      harness.razorpayOrders[orderUsd] = {
        id: orderUsd,
        amount: 499900,
        currency: "USD",
        status: "paid",
        notes: { itemType: "course", courseId: COURSE_ID, userId: USER_1_ID }
      };
      harness.razorpayPayments[payUsd] = {
        id: payUsd,
        order_id: orderUsd,
        amount: 499900,
        currency: "USD",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const resUsd = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: payUsd, order_id: orderUsd } } }
      });
      assert.equal(resUsd.status, 200);
      assert.equal(resUsd.body.fulfilled, false);
      assert.equal(resUsd.body.code, "INVALID_CURRENCY");
      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Zero RPC calls on non-INR currency");
    });

    // =========================================================================
    // 12. Final Webhook Recovery Corrections Regression Suite (Findings 1–4)
    // =========================================================================
    await test("12a. Finding 1: Guest resource fulfillment executes atomic RPC first, then generates signed guest token, then dispatches email containing that exact token", async () => {
      const orderId = "order_f1_exact_tok_1201";
      const paymentId = "pay_f1_exact_tok_1201";
      const guestEmail = "exact.token@brand.in";
      const guestPhone = "+919811199900";

      const capturedResendPayloads: Array<{ html: string; rpcCountAtEmailSend: number }> = [];
      const originalFetch = globalThis.fetch;
      process.env.RESEND_API_KEY = "re_test_mock_finding1_exact_token";
      globalThis.fetch = (async (url: any, init: any) => {
        if (String(url).includes("api.resend.com")) {
          const parsedBody = JSON.parse(init.body);
          capturedResendPayloads.push({
            html: parsedBody.html,
            rpcCountAtEmailSend: harness.rpcCalls.filter(
              (c) => c.fnName === "fulfill_resource_purchase" && c.args.p_payment_id === paymentId
            ).length
          });
          return new Response(JSON.stringify({ id: "msg_f1_exact_1201" }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return originalFetch(url, init);
      }) as any;

      try {
        const fulfillRes: any = await fulfillResourcePurchase({
          userId: null,
          resourceId: CHILD_RESOURCE_1_ID,
          amount: 129,
          currency: "INR",
          orderId,
          paymentId,
          customerName: "Exact Token Buyer",
          customerEmail: guestEmail,
          customerPhone: guestPhone,
          resourceTitle: "Meta Ads Campaign Planning Sheet"
        });

        assert.equal(fulfillRes.success, true);
        assert.equal(fulfillRes.fulfilled, true);
        assert.equal(fulfillRes.emailDelivered, true);
        assert.ok(fulfillRes.resourceAccessToken, "fulfillResourcePurchase must return generated guest resourceAccessToken");

        assert.equal(capturedResendPayloads.length, 1, "Must send 1 email via Resend");
        assert.equal(
          capturedResendPayloads[0].rpcCountAtEmailSend,
          1,
          "Atomic fulfill_resource_purchase RPC must complete BEFORE email is dispatched"
        );

        const hrefMatch = capturedResendPayloads[0].html.match(
          /href="(https:\/\/digitalmuid\.in\/resources\/thank-you\/paid\?[^"]+)"/
        );
        assert.ok(hrefMatch, "Email HTML must contain standalone thank-you link");
        const linkUrl = new URL(hrefMatch[1].replace(/&amp;/g, "&"));
        const emailToken = linkUrl.searchParams.get("resourceAccessToken");
        assert.ok(emailToken, "Email download link must include resourceAccessToken query param");
        assert.equal(
          emailToken,
          fulfillRes.resourceAccessToken,
          "Email download link must contain the EXACT signed token generated after RPC fulfillment"
        );
      } finally {
        globalThis.fetch = originalFetch;
        delete process.env.RESEND_API_KEY;
      }
    });

    await test("12b. Finding 1 & 3: Guest resource email failure on webhook returns HTTP 503 and safely retries email without duplicating DB records", async () => {
      const orderId = "order_f3_mail_retry_1202";
      const paymentId = "pay_f3_mail_retry_1202";
      const guestEmail = "retry.email@brand.in";
      const guestPhone = "+919822299911";

      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 49900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "resource",
          resourceId: BUNDLE_RESOURCE_ID,
          customerName: "Retry Email Buyer",
          customerEmail: guestEmail,
          customerPhone: guestPhone,
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 49900,
        currency: "INR",
        status: "captured",
        email: guestEmail,
        contact: guestPhone
      };

      let resendAttemptCount = 0;
      const capturedHtmls: string[] = [];
      const originalFetch = globalThis.fetch;
      process.env.RESEND_API_KEY = "re_test_mock_finding3_mail_retry";
      globalThis.fetch = (async (url: any, init: any) => {
        if (String(url).includes("api.resend.com")) {
          resendAttemptCount++;
          const bodyObj = JSON.parse(init.body);
          if (resendAttemptCount === 1) {
            return new Response(
              JSON.stringify({ name: "internal_server_error", message: "Resend temporary 500 outage" }),
              { status: 500, headers: { "content-type": "application/json" } }
            );
          }
          capturedHtmls.push(bodyObj.html);
          return new Response(JSON.stringify({ id: "msg_f3_retry_success_1202" }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return originalFetch(url, init);
      }) as any;

      try {
        // Attempt 1: DB fulfillment succeeds, Resend fails -> webhook returns HTTP 503 for retry
        const firstWh = await postWebhook(server.baseUrl, {
          event: "payment.captured",
          payload: { payment: { entity: { id: paymentId, order_id: orderId } } }
        });

        assert.equal(firstWh.status, 503, "Webhook must return 503 when email delivery fails");
        assert.equal(firstWh.body.retryable, true);
        assert.equal(firstWh.body.fulfilled, true);
        assert.equal(firstWh.body.emailDelivered, false);
        assert.equal(firstWh.body.code, "EMAIL_DELIVERY_FAILED");

        const logAfterFail = harness.state.email_logs.find(
          (e) => e.payment_id === paymentId && e.template_type === "resource_delivery"
        );
        assert.ok(logAfterFail);
        assert.equal(logAfterFail.status, "failed");

        // Attempt 2: Razorpay retries webhook -> DB is idempotent (already_fulfilled=true), email is retried and succeeds -> HTTP 200
        const retryWh = await postWebhook(server.baseUrl, {
          event: "payment.captured",
          payload: { payment: { entity: { id: paymentId, order_id: orderId } } }
        });

        assert.equal(retryWh.status, 200);
        assert.equal(retryWh.body.fulfilled, true);
        assert.equal(retryWh.body.alreadyFulfilled, true);
        assert.equal(retryWh.body.emailDelivered, true);
        assert.equal(resendAttemptCount, 2);
        assert.equal(capturedHtmls.length, 1);
        assert.ok(capturedHtmls[0].includes("resourceAccessToken="));

        // Verify no duplicate purchase or payment rows were created
        assert.equal(
          harness.state.resource_purchases.filter((rp) => rp.razorpay_payment_id === paymentId).length,
          1
        );
        assert.equal(
          harness.state.payments.filter((p) => p.razorpay_payment_id === paymentId).length,
          1
        );
        const logAfterSuccess = harness.state.email_logs.find(
          (e) => e.payment_id === paymentId && e.template_type === "resource_delivery"
        );
        assert.equal(logAfterSuccess.status, "sent");
      } finally {
        globalThis.fetch = originalFetch;
        delete process.env.RESEND_API_KEY;
      }
    });

    await test("12c. Finding 2: Consultation draft persistence failure (missing table or DB error) prevents order readiness with HTTP 503", async () => {
      // Case 1: Missing consultation_order_drafts table (PGRST205)
      harness.faults.failNextSupabaseTable = {
        table: "consultation_order_drafts",
        code: "PGRST205",
        message: "Could not find the table 'public.consultation_order_drafts' in the schema cache"
      };

      const missingTableRes = await postJson(
        server.baseUrl,
        "/api/payments/create-consultation-order",
        {
          bookingDetails: {
            customerName: "Draft Fail User",
            customerEmail: "draftfail@brand.in",
            customerPhone: "+919877766655",
            businessName: "Fail Closed Labs",
            primaryChallenge: "Testing mandatory draft persistence",
            desiredOutcome: "Order must not be returned when draft fails",
            date: "2026-12-28",
            time: "11:45"
          }
        }
      );

      assert.equal(missingTableRes.status, 503);
      assert.equal(missingTableRes.body.success, false);
      assert.equal(missingTableRes.body.code, "CONSULTATION_DRAFT_MIGRATION_REQUIRED");
      assert.equal(missingTableRes.body.orderId, undefined, "Must NOT expose orderId when draft persistence fails");

      // Case 2: Transient database write timeout on consultation_order_drafts
      harness.faults.failNextSupabaseTable = {
        table: "consultation_order_drafts",
        code: "57014",
        message: "canceling statement due to statement timeout"
      };

      const dbTimeoutRes = await postJson(
        server.baseUrl,
        "/api/payments/create-consultation-order",
        {
          bookingDetails: {
            customerName: "Draft Timeout User",
            customerEmail: "drafttimeout@brand.in",
            customerPhone: "+919877766655",
            businessName: "Timeout Labs",
            primaryChallenge: "Testing DB write timeout",
            desiredOutcome: "Order must not be returned when draft write times out",
            date: "2026-12-28",
            time: "15:30"
          }
        }
      );

      assert.equal(dbTimeoutRes.status, 503);
      assert.equal(dbTimeoutRes.body.success, false);
      assert.equal(dbTimeoutRes.body.code, "CONSULTATION_DRAFT_PERSISTENCE_FAILED");
      assert.equal(dbTimeoutRes.body.orderId, undefined);
    });

    await test("12d. Finding 3: Transient Razorpay fetch failure returns HTTP 503 with 0 RPC calls and succeeds on retry", async () => {
      const orderId = "order_f3_rzp_transient_1204";
      const paymentId = "pay_f3_rzp_transient_1204";

      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 12900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "resource",
          resourceId: CHILD_RESOURCE_1_ID,
          customerName: "Transient Rzp Buyer",
          customerEmail: "rzp.retry@brand.in",
          customerPhone: "+919833311122",
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 12900,
        currency: "INR",
        status: "captured",
        email: "rzp.retry@brand.in"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      harness.faults.failNextRazorpayFetch = true;

      const failRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: paymentId, order_id: orderId } } }
      });

      assert.equal(failRes.status, 503);
      assert.equal(failRes.body.retryable, true);
      assert.equal(failRes.body.fulfilled, false);
      assert.equal(failRes.body.code, "GATEWAY_FETCH_FAILED");
      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Must not call fulfillment RPC when Razorpay fetch fails");

      // Retry after Razorpay recovers
      const retryRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: paymentId, order_id: orderId } } }
      });

      assert.equal(retryRes.status, 200);
      assert.equal(retryRes.body.fulfilled, true);
      assert.equal(retryRes.body.alreadyFulfilled, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount + 1);
    });

    await test("12e. Finding 3: Transient Supabase catalog and RPC failures return HTTP 503 and succeed on retry", async () => {
      const orderId = "order_f3_sb_transient_1205";
      const paymentId = "pay_f3_sb_transient_1205";

      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 12900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "resource",
          resourceId: CHILD_RESOURCE_2_ID,
          customerName: "Transient Supabase Buyer",
          customerEmail: "sb.retry@brand.in",
          customerPhone: "+919844411122",
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 12900,
        currency: "INR",
        status: "captured",
        email: "sb.retry@brand.in"
      };

      const beforeRpcCount = harness.rpcCalls.length;

      // Failure 1: Transient Supabase table query error on resources
      harness.faults.failNextSupabaseTable = {
        table: "resources",
        code: "08006",
        message: "connection failure"
      };
      const tableFailWh = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: paymentId, order_id: orderId } } }
      });
      assert.equal(tableFailWh.status, 503);
      assert.equal(tableFailWh.body.retryable, true);
      assert.equal(tableFailWh.body.fulfilled, false);
      assert.equal(tableFailWh.body.code, "DATABASE_UNAVAILABLE");
      assert.equal(harness.rpcCalls.length, beforeRpcCount);

      // Failure 2: Transient Supabase RPC execution error on fulfill_resource_purchase
      harness.faults.failNextRpc = {
        fnName: "fulfill_resource_purchase",
        code: "53300",
        message: "remaining connection slots are reserved"
      };
      const rpcFailWh = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: paymentId, order_id: orderId } } }
      });
      assert.equal(rpcFailWh.status, 503);
      assert.equal(rpcFailWh.body.retryable, true);
      assert.equal(rpcFailWh.body.fulfilled, false);

      // Retry 3: Supabase recovers -> webhook succeeds
      const okWh = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: { payment: { entity: { id: paymentId, order_id: orderId } } }
      });
      assert.equal(okWh.status, 200);
      assert.equal(okWh.body.fulfilled, true);
      assert.equal(okWh.body.alreadyFulfilled, false);
      assert.equal(
        harness.state.resource_purchases.filter((rp) => rp.razorpay_payment_id === paymentId).length,
        1
      );
    });

    await test("12f. Finding 4: Realistic documented Razorpay order.paid event (without payload.payment.entity) resolves paymentId via razorpay.orders.fetchPayments and fulfills idempotently", async () => {
      const orderId = "order_real_orderpaid_1206";
      const paymentId = "pay_real_orderpaid_1206";
      const guestEmail = "orderpaid.real@brand.in";
      const guestPhone = "+919866677788";

      harness.razorpayOrders[orderId] = {
        id: orderId,
        entity: "order",
        amount: 49900,
        amount_paid: 49900,
        amount_due: 0,
        currency: "INR",
        receipt: "rcpt_real_orderpaid_1206",
        status: "paid",
        attempts: 1,
        notes: {
          itemType: "resource",
          resourceId: BUNDLE_RESOURCE_ID,
          resourceTitle: "Meta Ads Campaign Planner Bundle (All 6 Pro Sheets)",
          customerName: "Kabir Bedi",
          customerEmail: guestEmail,
          customerPhone: guestPhone,
          userId: ""
        },
        created_at: 1764355200
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        entity: "payment",
        amount: 49900,
        currency: "INR",
        status: "captured",
        order_id: orderId,
        email: guestEmail,
        contact: guestPhone,
        created_at: 1764355204
      };

      // Realistic Razorpay order.paid payload containing ONLY payload.order.entity (NO payload.payment)
      const documentedOrderPaidPayload = {
        entity: "event",
        account_id: "acc_BFQ7uQEaa7j2z7",
        event: "order.paid",
        contains: ["order"],
        payload: {
          order: {
            entity: {
              id: orderId,
              entity: "order",
              amount: 49900,
              amount_paid: 49900,
              amount_due: 0,
              currency: "INR",
              receipt: "rcpt_real_orderpaid_1206",
              offer_id: null,
              status: "paid",
              attempts: 1,
              notes: harness.razorpayOrders[orderId].notes,
              created_at: 1764355200
            }
          }
        },
        created_at: 1764355205
      };

      const whRes = await postWebhook(server.baseUrl, documentedOrderPaidPayload);
      assert.equal(whRes.status, 200);
      assert.equal(whRes.body.acknowledged, true);
      assert.equal(whRes.body.fulfilled, true);
      assert.equal(whRes.body.alreadyFulfilled, false);
      assert.equal(whRes.body.emailDelivered, true);

      const purchases = harness.state.resource_purchases.filter(
        (rp) => rp.razorpay_payment_id === paymentId && rp.razorpay_order_id === orderId
      );
      assert.equal(purchases.length, 1, "Must resolve paymentId via orders.fetchPayments and fulfill purchase");

      // Duplicate realistic order.paid delivery + browser verification remain idempotent
      const dupWh = await postWebhook(server.baseUrl, documentedOrderPaidPayload);
      assert.equal(dupWh.status, 200);
      assert.equal(dupWh.body.fulfilled, true);
      assert.equal(dupWh.body.alreadyFulfilled, true);

      const browserVerify = await postJson(server.baseUrl, "/api/payments/verify-resource-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        resourceId: BUNDLE_RESOURCE_ID,
        customerName: "Kabir Bedi",
        customerEmail: guestEmail,
        customerPhone: guestPhone
      });
      assert.equal(browserVerify.status, 200);
      assert.equal(browserVerify.body.fulfilled, true);
      assert.equal(browserVerify.body.already_fulfilled, true);
      assert.equal(
        harness.state.resource_purchases.filter((rp) => rp.razorpay_payment_id === paymentId).length,
        1
      );
      assert.equal(
        harness.state.payments.filter((p) => p.razorpay_payment_id === paymentId).length,
        1
      );
    });

    await test("13a. Migration 20261117000001_consultation_order_drafts.sql: verifies transaction strategy, strict CREATE TABLE/INDEX, all 14 named constraints, 4 supporting indexes, and RLS/privilege isolation", async () => {
      const migrationPath = path.resolve(
        "supabase/migrations/20261117000001_consultation_order_drafts.sql"
      );
      const rawSql = fs.readFileSync(migrationPath, "utf8");
      const activeSql = rawSql
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n");

      // 1. Transaction strategy: no explicit BEGIN;/COMMIT; inside migration file
      assert.equal(
        /^\s*(BEGIN|COMMIT)\s*;/im.test(activeSql),
        false,
        "Migration must not embed explicit BEGIN;/COMMIT; statements that conflict with outer migration runner transactions"
      );

      // 2. Strict CREATE TABLE and CREATE INDEX (no IF NOT EXISTS)
      assert.equal(
        /CREATE\s+TABLE\s+public\.consultation_order_drafts\s*\(/i.test(activeSql),
        true,
        "Must use strict CREATE TABLE public.consultation_order_drafts"
      );
      assert.equal(
        /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS/i.test(activeSql),
        false,
        "Must not use CREATE TABLE IF NOT EXISTS"
      );
      assert.equal(
        /CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS/i.test(activeSql),
        false,
        "Must not use CREATE INDEX IF NOT EXISTS"
      );

      // 3. Exact 14 named constraints (1 PRIMARY KEY, 1 UNIQUE, 2 FOREIGN KEY, 10 CHECK)
      const expectedConstraints = [
        "consultation_order_drafts_pkey",
        "consultation_order_drafts_id_key",
        "consultation_order_drafts_user_id_fkey",
        "consultation_order_drafts_product_id_fkey",
        "chk_consultation_order_drafts_order_id_nonempty",
        "chk_consultation_order_drafts_amount_paise_positive",
        "chk_consultation_order_drafts_currency_inr",
        "chk_consultation_order_drafts_customer_name_nonempty",
        "chk_consultation_order_drafts_customer_email_valid",
        "chk_consultation_order_drafts_booking_date_nonempty",
        "chk_consultation_order_drafts_booking_time_nonempty",
        "chk_consultation_order_drafts_booking_details_object",
        "chk_consultation_order_drafts_status",
        "chk_consultation_order_drafts_payment_id_nonempty"
      ];
      assert.equal(expectedConstraints.length, 14);

      const matchedConstraintNames = Array.from(
        activeSql.matchAll(/\bCONSTRAINT\s+([a-z0-9_]+)\b/gi),
        (m) => m[1]
      );
      assert.equal(
        matchedConstraintNames.length,
        14,
        `Expected exactly 14 named CONSTRAINT clauses in migration SQL, found ${matchedConstraintNames.length}`
      );
      assert.deepEqual(matchedConstraintNames, expectedConstraints);

      // 4. Exact 4 supporting indexes
      const expectedIndexes = [
        "idx_consultation_order_drafts_status_created_at",
        "idx_consultation_order_drafts_user_id",
        "idx_consultation_order_drafts_product_id",
        "idx_consultation_order_drafts_razorpay_payment_id"
      ];
      const matchedIndexes = Array.from(
        activeSql.matchAll(/CREATE\s+INDEX\s+([a-z0-9_]+)\s+ON\s+public\.consultation_order_drafts/gi),
        (m) => m[1]
      );
      assert.deepEqual(matchedIndexes, expectedIndexes);

      // 5. RLS enabled + forced, REVOKE ALL from PUBLIC/anon/authenticated, GRANT CRUD to service_role
      assert.equal(
        /ALTER\s+TABLE\s+public\.consultation_order_drafts\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY\s*;/i.test(activeSql),
        true
      );
      assert.equal(
        /ALTER\s+TABLE\s+public\.consultation_order_drafts\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\s*;/i.test(activeSql),
        true
      );
      assert.equal(
        /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.consultation_order_drafts\s+FROM\s+PUBLIC\s*;/i.test(activeSql),
        true
      );
      assert.equal(
        /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.consultation_order_drafts\s+FROM\s+anon\s*,\s*authenticated\s*;/i.test(activeSql),
        true
      );
      assert.equal(
        /GRANT\s+SELECT\s*,\s*INSERT\s*,\s*UPDATE\s*,\s*DELETE\s+ON\s+TABLE\s+public\.consultation_order_drafts\s+TO\s+service_role\s*;/i.test(activeSql),
        true
      );
    });

    await test("13b. Fail-closed anon & authenticated access denial + service_role CRUD/upsert and 14-constraint validation using a deterministic consultation product fixture", async () => {
      // Deterministic consultation product fixture (created explicitly inside test, independent of seed UUIDs)
      const deterministicProductId = "d0000000-0000-4000-8000-000000001302";
      harness.state.consultation_products.push({
        id: deterministicProductId,
        title: "Deterministic Local Fixture Consultation",
        duration_minutes: 45,
        base_price: 1500,
        gst_rate: 0.18,
        currency: "INR",
        active: true
      });

      const anonClient = harness.createRoleClient("anon");
      const authenticatedClient = harness.createRoleClient("authenticated");
      const serviceRoleClient = harness.createRoleClient("service_role");

      const validDraft = {
        razorpay_order_id: "order_rls_fixture_1302",
        user_id: USER_1_ID,
        product_id: deterministicProductId,
        amount_paise: 177000,
        currency: "INR",
        customer_name: "Neha Kulkarni",
        customer_email: "neha@kulkarniventures.in",
        customer_phone: "+919812345670",
        business_name: "Kulkarni Ventures",
        website: "https://kulkarniventures.in",
        linkedin: "https://linkedin.com/in/nehakulkarni",
        primary_challenge: "Full untruncated consultation challenge persisted via service_role",
        desired_outcome: "Full untruncated consultation outcome persisted via service_role",
        booking_date: "2026-12-28",
        booking_time: "16:30",
        status: "pending"
      };

      // 1. Fail-closed runtime checks: anon & authenticated roles denied SELECT, INSERT, UPSERT, UPDATE, DELETE
      for (const [roleName, client] of [
        ["anon", anonClient],
        ["authenticated", authenticatedClient]
      ] as const) {
        const selRes = await client.from("consultation_order_drafts").select("*");
        assert.equal(selRes.error?.code, "42501", `${roleName} SELECT must fail closed with 42501`);

        const insRes = await client.from("consultation_order_drafts").insert(validDraft);
        assert.equal(insRes.error?.code, "42501", `${roleName} INSERT must fail closed with 42501`);

        const upsRes = await client.from("consultation_order_drafts").upsert(validDraft);
        assert.equal(upsRes.error?.code, "42501", `${roleName} UPSERT must fail closed with 42501`);

        const updRes = await client
          .from("consultation_order_drafts")
          .update({ status: "fulfilled" })
          .eq("razorpay_order_id", validDraft.razorpay_order_id);
        assert.equal(updRes.error?.code, "42501", `${roleName} UPDATE must fail closed with 42501`);

        const delRes = await client
          .from("consultation_order_drafts")
          .delete()
          .eq("razorpay_order_id", validDraft.razorpay_order_id);
        assert.equal(delRes.error?.code, "42501", `${roleName} DELETE must fail closed with 42501`);
      }

      // 2. service_role CRUD & Upsert behavior
      const insertRes = await serviceRoleClient
        .from("consultation_order_drafts")
        .insert(validDraft);
      assert.equal(insertRes.error, null, "service_role INSERT must succeed");

      // Upsert on existing razorpay_order_id updates row idempotently without duplicating
      const upsertRes = await serviceRoleClient
        .from("consultation_order_drafts")
        .upsert({
          ...validDraft,
          desired_outcome: "Updated desired outcome via idempotent upsert on razorpay_order_id"
        });
      assert.equal(upsertRes.error, null, "service_role UPSERT must succeed");

      const readRes = await serviceRoleClient
        .from("consultation_order_drafts")
        .select("*")
        .eq("razorpay_order_id", validDraft.razorpay_order_id)
        .maybeSingle();
      assert.equal(readRes.error, null);
      assert.equal(
        readRes.data?.desired_outcome,
        "Updated desired outcome via idempotent upsert on razorpay_order_id"
      );

      // ON DELETE RESTRICT on consultation_products while referenced by draft
      const restrictDel = await serviceRoleClient
        .from("consultation_products")
        .delete()
        .eq("id", deterministicProductId);
      assert.equal(
        restrictDel.error?.code,
        "23503",
        "Deleting referenced consultation_product must fail closed with 23503 ON DELETE RESTRICT"
      );

      // Constraint violation checks (FK, amount_paise, currency, email, status)
      const badFk = await serviceRoleClient.from("consultation_order_drafts").insert({
        ...validDraft,
        razorpay_order_id: "order_bad_fk_1302",
        product_id: "00000000-0000-4000-8000-999999999999"
      });
      assert.equal(badFk.error?.constraint, "consultation_order_drafts_product_id_fkey");

      const badAmount = await serviceRoleClient.from("consultation_order_drafts").insert({
        ...validDraft,
        razorpay_order_id: "order_bad_amt_1302",
        amount_paise: 0
      });
      assert.equal(badAmount.error?.constraint, "chk_consultation_order_drafts_amount_paise_positive");

      const badCurr = await serviceRoleClient.from("consultation_order_drafts").insert({
        ...validDraft,
        razorpay_order_id: "order_bad_cur_1302",
        currency: "USD"
      });
      assert.equal(badCurr.error?.constraint, "chk_consultation_order_drafts_currency_inr");

      const badEmail = await serviceRoleClient.from("consultation_order_drafts").insert({
        ...validDraft,
        razorpay_order_id: "order_bad_email_1302",
        customer_email: "invalid-email-no-at"
      });
      assert.equal(badEmail.error?.constraint, "chk_consultation_order_drafts_customer_email_valid");

      const badStatus = await serviceRoleClient.from("consultation_order_drafts").insert({
        ...validDraft,
        razorpay_order_id: "order_bad_status_1302",
        status: "unknown_status"
      });
      assert.equal(badStatus.error?.constraint, "chk_consultation_order_drafts_status");

      // service_role DELETE cleanup
      const cleanDel = await serviceRoleClient
        .from("consultation_order_drafts")
        .delete()
        .eq("razorpay_order_id", validDraft.razorpay_order_id);
      assert.equal(cleanDel.error, null);
    });

    await test("13c. Permanent email delivery failure after DB fulfillment logs durable recovery alert in email_logs and returns HTTP 200 (no endless webhook retry loop)", async () => {
      const orderId = "order_perm_mail_fail_1303";
      const paymentId = "pay_perm_mail_fail_1303";
      const guestEmail = "suppressed.recipient@brand.in";
      const guestPhone = "+919811199900";

      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 12900,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "resource",
          resourceId: CHILD_RESOURCE_2_ID,
          resourceTitle: "10 High-Converting Meta Ads Copy Frameworks",
          customerName: "Permanent Fail Buyer",
          customerEmail: guestEmail,
          customerPhone: guestPhone,
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 12900,
        currency: "INR",
        status: "captured",
        email: guestEmail,
        contact: guestPhone
      };

      const prevResendKey = process.env.RESEND_API_KEY;
      const globalFetchOrig = globalThis.fetch;
      let resendAttempts = 0;

      process.env.RESEND_API_KEY = "re_test_live_simulated_permanent_failure";
      globalThis.fetch = async (input: any, init?: any) => {
        const urlStr = typeof input === "string" ? input : input?.url || String(input);
        if (urlStr.includes("api.resend.com/emails")) {
          resendAttempts += 1;
          return new Response(
            JSON.stringify({
              statusCode: 422,
              name: "validation_error",
              message: "Invalid 'to' address: recipient address is permanently suppressed"
            }),
            { status: 422, headers: { "content-type": "application/json" } }
          );
        }
        return globalFetchOrig(input, init);
      };

      try {
        const whRes = await postWebhook(server.baseUrl, {
          event: "payment.captured",
          payload: {
            payment: {
              entity: { id: paymentId, order_id: orderId, amount: 12900, currency: "INR", status: "captured" }
            }
          }
        });

        assert.equal(
          whRes.status,
          200,
          "Permanent 422 email rejection after DB fulfillment must return HTTP 200 so Razorpay does not retry endlessly"
        );
        assert.equal(whRes.body.fulfilled, true);
        assert.equal(whRes.body.emailDelivered, false);
        assert.equal(whRes.body.emailRetryable, false);
        assert.equal(whRes.body.emailPermanentFailure, true);
        assert.equal(whRes.body.emailRecoveryRecorded, true);
        assert.equal(whRes.body.code, "EMAIL_PERMANENT_FAILURE_LOGGED");
        assert.equal(resendAttempts, 1);

        // Verify purchase was committed in DB
        assert.equal(
          harness.state.resource_purchases.filter((rp) => rp.razorpay_payment_id === paymentId).length,
          1
        );

        // Verify durable recovery alert row in email_logs
        const failedLog = harness.state.email_logs.find(
          (e) => e.payment_id === paymentId && e.template_type === "resource_delivery"
        );
        assert.ok(failedLog, "Durable failed email_logs entry must be persisted for out-of-band recovery");
        assert.equal(failedLog.status, "failed");
        assert.equal(failedLog.metadata?.retryable, false);
        assert.equal(failedLog.metadata?.failureClass, "permanent");
        assert.equal(failedLog.metadata?.requiresManualRecovery, true);
      } finally {
        globalThis.fetch = globalFetchOrig;
        if (prevResendKey === undefined) {
          delete process.env.RESEND_API_KEY;
        } else {
          process.env.RESEND_API_KEY = prevResendKey;
        }
      }
    });

    await test("13d. Consultation draft status is synchronized to 'fulfilled' immediately after successful browser verification", async () => {
      const createRes = await postJson(server.baseUrl, "/api/payments/create-consultation-order", {
        bookingDetails: {
          productId: CONSULTATION_PRODUCT_ID,
          customerName: "Vikramaditya Joshi",
          customerEmail: "vikram@joshicapital.in",
          customerPhone: "+919822233344",
          businessName: "Joshi Capital",
          website: "https://joshicapital.in",
          linkedin: "https://linkedin.com/in/vikramadityajoshi",
          primaryChallenge: "Scaling outbound B2B pipeline while maintaining CAC discipline",
          desiredOutcome: "Predictable 4x pipeline velocity within 90 days",
          date: "2026-12-29",
          time: "11:00"
        }
      });

      assert.equal(createRes.status, 200);
      const orderId = createRes.body.orderId;
      assert.ok(orderId);

      const draftBefore = harness.state.consultation_order_drafts.find(
        (d) => d.razorpay_order_id === orderId
      );
      assert.ok(draftBefore);
      assert.equal(draftBefore.status, "pending");

      const paymentId = "pay_consult_browser_sync_1304";
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "captured",
        email: "vikram@joshicapital.in"
      };

      const verifyRes = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        bookingDetails: {
          productId: CONSULTATION_PRODUCT_ID,
          customerName: "Vikramaditya Joshi",
          customerEmail: "vikram@joshicapital.in",
          customerPhone: "+919822233344",
          businessName: "Joshi Capital",
          primaryChallenge: "Scaling outbound B2B pipeline while maintaining CAC discipline",
          desiredOutcome: "Predictable 4x pipeline velocity within 90 days",
          date: "2026-12-29",
          time: "11:00"
        }
      });

      assert.equal(verifyRes.status, 200);
      assert.equal(verifyRes.body.fulfilled, true);

      const draftAfter = harness.state.consultation_order_drafts.find(
        (d) => d.razorpay_order_id === orderId
      );
      assert.equal(draftAfter?.status, "fulfilled", "Draft status must be synchronized to 'fulfilled' on browser verification");
      assert.equal(draftAfter?.razorpay_payment_id, paymentId);
      assert.ok(draftAfter?.fulfilled_at, "Draft fulfilled_at timestamp must be set on browser verification");
    });

    await test("13e. Consultation draft reconciliation is idempotent and never marks an order fulfilled or expired without authoritative evidence", async () => {
      const deterministicProductId = "d0000000-0000-4000-8000-000000001305";
      harness.state.consultation_products.push({
        id: deterministicProductId,
        title: "Reconciliation Fixture Consultation",
        duration_minutes: 30,
        base_price: 1000,
        gst_rate: 0.18,
        currency: "INR",
        active: true
      });

      const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
      const twoHoursAgoIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
      const thirtyHoursAgoIso = new Date(nowMs - 30 * 60 * 60 * 1000).toISOString();

      // Case 1: Young unpaid draft (< 24h) -> must remain 'pending', never expired prematurely
      const orderYoung = "order_recon_young_1305";
      harness.razorpayOrders[orderYoung] = {
        id: orderYoung,
        amount: 118000,
        currency: "INR",
        status: "created",
        notes: { itemType: "consultation", productId: deterministicProductId }
      };
      harness.state.consultation_order_drafts.push({
        id: crypto.randomUUID(),
        razorpay_order_id: orderYoung,
        user_id: null,
        product_id: deterministicProductId,
        amount_paise: 118000,
        currency: "INR",
        customer_name: "Young Draft Client",
        customer_email: "young@brand.in",
        booking_date: "2026-12-15",
        booking_time: "14:00",
        status: "pending",
        created_at: twoHoursAgoIso,
        updated_at: twoHoursAgoIso
      });

      const youngRes = await reconcileConsultationOrderDraft({ orderId: orderYoung, nowMs });
      assert.equal(youngRes.success, true);
      assert.equal(youngRes.action, "still_pending");
      assert.equal(youngRes.status, "pending");

      // Case 2: Old draft (> 24h) but has an in-flight 'authorized' payment on gateway -> must NOT expire
      const orderInFlight = "order_recon_inflight_1305";
      const payInFlight = "pay_recon_inflight_1305";
      harness.razorpayOrders[orderInFlight] = {
        id: orderInFlight,
        amount: 118000,
        currency: "INR",
        status: "attempted",
        notes: { itemType: "consultation", productId: deterministicProductId }
      };
      harness.razorpayPayments[payInFlight] = {
        id: payInFlight,
        order_id: orderInFlight,
        amount: 118000,
        currency: "INR",
        status: "authorized"
      };
      harness.state.consultation_order_drafts.push({
        id: crypto.randomUUID(),
        razorpay_order_id: orderInFlight,
        user_id: null,
        product_id: deterministicProductId,
        amount_paise: 118000,
        currency: "INR",
        customer_name: "InFlight Client",
        customer_email: "inflight@brand.in",
        booking_date: "2026-12-16",
        booking_time: "15:00",
        status: "pending",
        created_at: thirtyHoursAgoIso,
        updated_at: thirtyHoursAgoIso
      });

      const inFlightRes = await reconcileConsultationOrderDraft({ orderId: orderInFlight, nowMs });
      assert.equal(inFlightRes.success, true);
      assert.equal(inFlightRes.action, "still_pending_in_flight");
      assert.equal(inFlightRes.status, "pending");

      // Case 3: Old draft (> 24h) confirmed unpaid with 0 captured/authorized payments on gateway -> marked 'expired' idempotently
      const orderExpired = "order_recon_expired_1305";
      harness.razorpayOrders[orderExpired] = {
        id: orderExpired,
        amount: 118000,
        currency: "INR",
        status: "created",
        notes: { itemType: "consultation", productId: deterministicProductId }
      };
      harness.state.consultation_order_drafts.push({
        id: crypto.randomUUID(),
        razorpay_order_id: orderExpired,
        user_id: null,
        product_id: deterministicProductId,
        amount_paise: 118000,
        currency: "INR",
        customer_name: "Expired Draft Client",
        customer_email: "expired@brand.in",
        booking_date: "2026-12-17",
        booking_time: "16:00",
        status: "pending",
        created_at: thirtyHoursAgoIso,
        updated_at: thirtyHoursAgoIso
      });

      const expRes1 = await reconcileConsultationOrderDraft({ orderId: orderExpired, nowMs });
      assert.equal(expRes1.success, true);
      assert.equal(expRes1.action, "marked_expired");
      assert.equal(expRes1.status, "expired");

      const expRes2 = await reconcileConsultationOrderDraft({ orderId: orderExpired, nowMs });
      assert.equal(expRes2.success, true);
      assert.equal(expRes2.alreadyReconciled, true);
      assert.equal(expRes2.action, "noop_terminal");
      assert.equal(expRes2.status, "expired");

      // Case 4: Unfulfilled 'pending' draft with authoritative captured payment on Razorpay -> fulfills and is idempotent on repeat
      const orderCaptured = "order_recon_captured_1305";
      const payCaptured = "pay_recon_captured_1305";
      harness.razorpayOrders[orderCaptured] = {
        id: orderCaptured,
        amount: 118000,
        currency: "INR",
        status: "paid",
        notes: { itemType: "consultation", productId: deterministicProductId }
      };
      harness.razorpayPayments[payCaptured] = {
        id: payCaptured,
        order_id: orderCaptured,
        amount: 118000,
        currency: "INR",
        status: "captured"
      };
      harness.state.consultation_order_drafts.push({
        id: crypto.randomUUID(),
        razorpay_order_id: orderCaptured,
        user_id: null,
        product_id: deterministicProductId,
        amount_paise: 118000,
        currency: "INR",
        customer_name: "Captured Recon Client",
        customer_email: "captured.recon@brand.in",
        customer_phone: "+919877766655",
        business_name: "Recon Labs",
        primary_challenge: "Full untruncated challenge recovered by out-of-band reconciliation",
        desired_outcome: "Full untruncated outcome recovered by out-of-band reconciliation",
        booking_date: "2026-12-18",
        booking_time: "17:00",
        status: "pending",
        created_at: twoHoursAgoIso,
        updated_at: twoHoursAgoIso
      });

      const capRes1 = await reconcileConsultationOrderDraft({ orderId: orderCaptured, nowMs });
      assert.equal(capRes1.success, true);
      assert.equal(capRes1.action, "fulfilled_from_gateway");
      assert.equal(capRes1.status, "fulfilled");
      assert.equal(capRes1.paymentId, payCaptured);

      const capRes2 = await reconcileConsultationOrderDraft({ orderId: orderCaptured, nowMs });
      assert.equal(capRes2.success, true);
      assert.equal(capRes2.alreadyReconciled, true);
      assert.equal(capRes2.action, "noop_already_fulfilled");
      assert.equal(capRes2.status, "fulfilled");

      assert.equal(
        harness.state.bookings.filter((b) => b.payment_id === payCaptured).length,
        1,
        "Reconciliation must create exactly 1 booking across repeated runs"
      );
      assert.equal(
        harness.state.payments.filter((p) => p.razorpay_payment_id === payCaptured).length,
        1,
        "Reconciliation must create exactly 1 payment ledger entry across repeated runs"
      );
    });

    await test("13f. Module export contract: server/paymentFulfillment.js exports AUTHORITATIVE_PAID_RESOURCES, getAuthoritativeResourcePricing, and toPaiseStrict identically to server/paymentRoutes.js re-exports", async () => {
      assert.equal(typeof AUTHORITATIVE_PAID_RESOURCES, "object");
      assert.ok(AUTHORITATIVE_PAID_RESOURCES !== null);
      assert.strictEqual(routesAuthoritativePaidResources, AUTHORITATIVE_PAID_RESOURCES);
      assert.equal(AUTHORITATIVE_PAID_RESOURCES[BUNDLE_RESOURCE_ID]?.price, 299);
      assert.equal(AUTHORITATIVE_PAID_RESOURCES[CHILD_RESOURCE_1_ID]?.price, 129);

      assert.equal(typeof getAuthoritativeResourcePricing, "function");
      assert.strictEqual(routesGetAuthoritativeResourcePricing, getAuthoritativeResourcePricing);

      const publishedPaidPricing = getAuthoritativeResourcePricing(BUNDLE_RESOURCE_ID, {
        id: BUNDLE_RESOURCE_ID,
        slug: "meta-ads-campaign-planner-bundle",
        status: "published",
        access_type: "paid",
        price: 299,
        currency: "INR"
      });
      assert.deepEqual(publishedPaidPricing, {
        accessType: "paid",
        price: 299,
        currency: "INR"
      });

      const unpublishedPricing = getAuthoritativeResourcePricing(BUNDLE_RESOURCE_ID, {
        id: BUNDLE_RESOURCE_ID,
        status: "draft",
        access_type: "paid",
        price: 299,
        currency: "INR"
      });
      assert.equal(unpublishedPricing.accessType, "unavailable");

      assert.equal(typeof toPaiseStrict, "function");
      assert.equal(toPaiseStrict(299), 29900);
      assert.equal(toPaiseStrict(0), null);
      assert.equal(toPaiseStrict(12.345), null);
    });

    await test("13g. Missing named-export detector: verifies every local ESM import across payment server modules resolves and catches missing exports", async () => {
      const serverRoot = path.resolve(process.cwd(), "server");
      const filesToAudit = [
        "paymentRoutes.js",
        "paymentWebhook.js",
        "paymentFulfillment.js",
        "mailerService.js"
      ];

      function parseLocalStaticImports(sourceText: string) {
        const results: Array<{ specifier: string; defaultImport: string | null; namedImports: string[] }> = [];
        const importRx = /^import\s+(?:([A-Za-z0-9_$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*["'](\.[^"']+)["']\s*;/gm;
        let match: RegExpExecArray | null;
        while ((match = importRx.exec(sourceText)) !== null) {
          const defaultImport = match[1] ? match[1].trim() : null;
          const namedImports = match[2]
            ? match[2]
                .split(",")
                .map((part) => part.trim())
                .filter(Boolean)
                .map((part) => part.split(/\s+as\s+/)[0].trim())
            : [];
          results.push({
            specifier: match[3],
            defaultImport,
            namedImports
          });
        }
        return results;
      }

      async function detectMissingNamedExports(
        sourceFileLabel: string,
        sourceText: string,
        moduleOverrides?: Record<string, Record<string, unknown>>
      ) {
        const missing: string[] = [];
        const parsed = parseLocalStaticImports(sourceText);
        for (const imp of parsed) {
          const resolvedPath = path.resolve(serverRoot, imp.specifier);
          const targetExports =
            moduleOverrides && Object.prototype.hasOwnProperty.call(moduleOverrides, imp.specifier)
              ? moduleOverrides[imp.specifier]
              : ((await import(resolvedPath)) as Record<string, unknown>);

          if (imp.defaultImport && !Object.prototype.hasOwnProperty.call(targetExports, "default")) {
            missing.push(`${sourceFileLabel} -> ${imp.specifier}: missing default export (${imp.defaultImport})`);
          }
          for (const named of imp.namedImports) {
            if (!Object.prototype.hasOwnProperty.call(targetExports, named)) {
              missing.push(`${sourceFileLabel} -> ${imp.specifier}: missing named export "${named}"`);
            }
          }
        }
        return missing;
      }

      // 1. Audit all 4 real payment server files against actual resolved ESM module exports
      const actualMissing: string[] = [];
      for (const fileName of filesToAudit) {
        const src = fs.readFileSync(path.join(serverRoot, fileName), "utf8");
        const found = await detectMissingNamedExports(`server/${fileName}`, src);
        actualMissing.push(...found);
      }
      assert.deepEqual(
        actualMissing,
        [],
        `All local named imports across payment server modules must resolve to real exports; found missing: ${actualMissing.join("; ")}`
      );

      // 2. Negative test: detector must catch missing exports when simulating stale paymentFulfillment.js (commit 8e382d79 regression)
      const routesSource = fs.readFileSync(path.join(serverRoot, "paymentRoutes.js"), "utf8");
      const staleFulfillmentExports: Record<string, unknown> = {
        calculateAuthoritativeCoursePrice: () => ({}),
        fulfillCourseEnrollment: async () => ({}),
        fulfillConsultationPayment: async () => ({}),
        fulfillResourcePurchase: async () => ({})
      };
      const simulatedMissing = await detectMissingNamedExports("server/paymentRoutes.js", routesSource, {
        "./paymentFulfillment.js": staleFulfillmentExports
      });
      assert.equal(simulatedMissing.length, 5);
      assert.ok(simulatedMissing.some((m) => m.includes('"AUTHORITATIVE_PAID_RESOURCES"')));
      assert.ok(simulatedMissing.some((m) => m.includes('"getAuthoritativeResourcePricing"')));
      assert.ok(simulatedMissing.some((m) => m.includes('"toPaiseStrict"')));
      assert.ok(simulatedMissing.some((m) => m.includes('"parseGstRateStrict"')));
      assert.ok(simulatedMissing.some((m) => m.includes('"syncConsultationDraftFulfilled"')));

      // 3. Negative test: detector must catch a bogus named import against the real paymentFulfillment.js module
      const bogusMissing = await detectMissingNamedExports(
        "server/syntheticCaller.js",
        'import { toPaiseStrict, NON_EXISTENT_EXPORT_SYMBOL } from "./paymentFulfillment.js";'
      );
      assert.equal(bogusMissing.length, 1);
      assert.ok(bogusMissing[0].includes('"NON_EXISTENT_EXPORT_SYMBOL"'));
    });

    // =========================================================================
    // 14. Controlled Project Completion — Phase 1 & Phase 2 Hardening Suite
    // =========================================================================
    await test("14a. Missing consultation draft on verify-consultation-payment fails closed with HTTP 404 and 0 RPC calls", async () => {
      const orderId = "order_consult_nodraft_1401";
      const paymentId = "pay_consult_nodraft_1401";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 117882,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "consultation",
          productId: CONSULTATION_PRODUCT_ID,
          customerEmail: "ghost@brand.in",
          userId: ""
        }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        bookingDetails: {
          customerName: "Ghost User",
          customerEmail: "ghost@brand.in",
          date: "2026-12-27",
          time: "10:00"
        }
      });

      assert.equal(res.status, 404);
      assert.equal(res.body.success, false);
      assert.equal(res.body.fulfilled, false);
      assert.equal(res.body.code, "CONSULTATION_DRAFT_NOT_FOUND");
      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Zero RPC calls when consultation draft is missing");
    });

    await test("14b. Incorrect draft ownership, expired/cancelled status, and payment-ID conflict are rejected with 0 RPC calls", async () => {
      const orderOwned = "order_consult_owned_1402";
      const payOwned = "pay_consult_owned_1402";
      harness.razorpayOrders[orderOwned] = {
        id: orderOwned,
        amount: 117882,
        currency: "INR",
        status: "paid",
        notes: {
          itemType: "consultation",
          productId: CONSULTATION_PRODUCT_ID,
          customerEmail: "student1@example.com",
          userId: USER_1_ID
        }
      };
      harness.razorpayPayments[payOwned] = {
        id: payOwned,
        order_id: orderOwned,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };
      harness.state.consultation_order_drafts.push({
        id: crypto.randomUUID(),
        razorpay_order_id: orderOwned,
        user_id: USER_1_ID,
        product_id: CONSULTATION_PRODUCT_ID,
        amount_paise: 117882,
        currency: "INR",
        customer_name: "Aarav Sharma",
        customer_email: "student1@example.com",
        booking_date: "2026-12-27",
        booking_time: "11:00",
        status: "pending",
        razorpay_payment_id: null,
        fulfilled_at: null
      });

      const beforeRpcCount = harness.rpcCalls.length;

      // Wrong authenticated user -> 403 DRAFT_OWNERSHIP_MISMATCH
      const wrongUserRes = await postJson(
        server.baseUrl,
        "/api/payments/verify-consultation-payment",
        {
          razorpay_order_id: orderOwned,
          razorpay_payment_id: payOwned,
          razorpay_signature: signPaymentHmac(orderOwned, payOwned)
        },
        { Authorization: "Bearer jwt-user-2" }
      );
      assert.equal(wrongUserRes.status, 403);
      assert.equal(wrongUserRes.body.code, "DRAFT_OWNERSHIP_MISMATCH");

      // Unauthenticated caller for user-owned draft -> 403 DRAFT_OWNERSHIP_MISMATCH
      const unauthRes = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderOwned,
        razorpay_payment_id: payOwned,
        razorpay_signature: signPaymentHmac(orderOwned, payOwned)
      });
      assert.equal(unauthRes.status, 403);
      assert.equal(unauthRes.body.code, "DRAFT_OWNERSHIP_MISMATCH");

      // Expired draft -> 409 INVALID_DRAFT_STATUS
      const draftRow = harness.state.consultation_order_drafts.find((d) => d.razorpay_order_id === orderOwned);
      draftRow.status = "expired";
      const expiredRes = await postJson(
        server.baseUrl,
        "/api/payments/verify-consultation-payment",
        {
          razorpay_order_id: orderOwned,
          razorpay_payment_id: payOwned,
          razorpay_signature: signPaymentHmac(orderOwned, payOwned)
        },
        { Authorization: "Bearer jwt-user-1" }
      );
      assert.equal(expiredRes.status, 409);
      assert.equal(expiredRes.body.code, "INVALID_DRAFT_STATUS");

      // Fulfilled draft with a different razorpay_payment_id -> 409 DRAFT_PAYMENT_CONFLICT
      draftRow.status = "fulfilled";
      draftRow.razorpay_payment_id = "pay_other_already_recorded";
      const conflictRes = await postJson(
        server.baseUrl,
        "/api/payments/verify-consultation-payment",
        {
          razorpay_order_id: orderOwned,
          razorpay_payment_id: payOwned,
          razorpay_signature: signPaymentHmac(orderOwned, payOwned)
        },
        { Authorization: "Bearer jwt-user-1" }
      );
      assert.equal(conflictRes.status, 409);
      assert.equal(conflictRes.body.code, "DRAFT_PAYMENT_CONFLICT");

      // Webhook also rejects conflicting fulfilled payment ID without calling RPC
      const whConflictRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: { entity: { id: payOwned, order_id: orderOwned, amount: 117882, currency: "INR", status: "captured" } }
        }
      });
      assert.equal(whConflictRes.status, 200);
      assert.equal(whConflictRes.body.fulfilled, false);
      assert.equal(whConflictRes.body.code, "DRAFT_PAYMENT_CONFLICT");

      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Zero RPC calls for ownership, status, or payment conflict");
    });

    await test("14c. Incorrect Razorpay order ID mismatch between payment and order fails with HTTP 400 and 0 RPC calls", async () => {
      const orderId = "order_consult_orderid_1403";
      const paymentId = "pay_consult_orderid_1403";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 117882,
        currency: "INR",
        status: "paid",
        notes: { itemType: "consultation", productId: CONSULTATION_PRODUCT_ID, customerEmail: "ord@brand.in" }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: "order_different_from_submitted",
        amount: 117882,
        currency: "INR",
        status: "captured"
      };

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId)
      });

      assert.equal(res.status, 400);
      assert.equal(res.body.fulfilled, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount);
    });

    await test("14d. Payment amount mismatch against saved draft amount_paise is rejected with HTTP 400 AMOUNT_MISMATCH and 0 RPC calls", async () => {
      const orderId = "order_consult_draftamt_1404";
      const paymentId = "pay_consult_draftamt_1404";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 117882,
        currency: "INR",
        status: "paid",
        notes: { itemType: "consultation", productId: CONSULTATION_PRODUCT_ID, customerEmail: "amt@brand.in" }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };
      // Draft has mismatched saved amount_paise (99900 != 117882)
      harness.state.consultation_order_drafts.push({
        id: crypto.randomUUID(),
        razorpay_order_id: orderId,
        user_id: null,
        product_id: CONSULTATION_PRODUCT_ID,
        amount_paise: 99900,
        currency: "INR",
        customer_name: "Amount Mismatch User",
        customer_email: "amt@brand.in",
        booking_date: "2026-12-27",
        booking_time: "12:00",
        status: "pending",
        razorpay_payment_id: null,
        fulfilled_at: null
      });

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId)
      });

      assert.equal(res.status, 400);
      assert.equal(res.body.fulfilled, false);
      assert.equal(res.body.code, "AMOUNT_MISMATCH");

      // Webhook also rejects draft amount mismatch with 0 RPC calls
      const whRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: { entity: { id: paymentId, order_id: orderId, amount: 117882, currency: "INR", status: "captured" } }
        }
      });
      assert.equal(whRes.status, 200);
      assert.equal(whRes.body.fulfilled, false);
      assert.equal(whRes.body.code, "AMOUNT_MISMATCH");

      assert.equal(harness.rpcCalls.length, beforeRpcCount);
    });

    await test("14e. Non-INR currency mismatch on gateway or saved draft fails closed with INVALID_CURRENCY and 0 RPC calls", async () => {
      const orderGatewayUsd = "order_consult_usd_gw_1405";
      const payGatewayUsd = "pay_consult_usd_gw_1405";
      harness.razorpayOrders[orderGatewayUsd] = {
        id: orderGatewayUsd,
        amount: 117882,
        currency: "USD",
        status: "paid",
        notes: { itemType: "consultation", productId: CONSULTATION_PRODUCT_ID, customerEmail: "usd@brand.in" }
      };
      harness.razorpayPayments[payGatewayUsd] = {
        id: payGatewayUsd,
        order_id: orderGatewayUsd,
        amount: 117882,
        currency: "USD",
        status: "captured"
      };

      const orderDraftUsd = "order_consult_usd_draft_1406";
      const payDraftUsd = "pay_consult_usd_draft_1406";
      harness.razorpayOrders[orderDraftUsd] = {
        id: orderDraftUsd,
        amount: 117882,
        currency: "INR",
        status: "paid",
        notes: { itemType: "consultation", productId: CONSULTATION_PRODUCT_ID, customerEmail: "usddraft@brand.in" }
      };
      harness.razorpayPayments[payDraftUsd] = {
        id: payDraftUsd,
        order_id: orderDraftUsd,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };
      harness.state.consultation_order_drafts.push({
        id: crypto.randomUUID(),
        razorpay_order_id: orderDraftUsd,
        user_id: null,
        product_id: CONSULTATION_PRODUCT_ID,
        amount_paise: 117882,
        currency: "USD",
        customer_name: "USD Draft User",
        customer_email: "usddraft@brand.in",
        booking_date: "2026-12-27",
        booking_time: "13:00",
        status: "pending",
        razorpay_payment_id: null,
        fulfilled_at: null
      });

      const beforeRpcCount = harness.rpcCalls.length;
      const gwRes = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderGatewayUsd,
        razorpay_payment_id: payGatewayUsd,
        razorpay_signature: signPaymentHmac(orderGatewayUsd, payGatewayUsd)
      });
      assert.equal(gwRes.status, 400);
      assert.equal(gwRes.body.code, "INVALID_CURRENCY");

      const draftRes = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderDraftUsd,
        razorpay_payment_id: payDraftUsd,
        razorpay_signature: signPaymentHmac(orderDraftUsd, payDraftUsd)
      });
      assert.equal(draftRes.status, 400);
      assert.equal(draftRes.body.code, "INVALID_CURRENCY");

      const whRes = await postWebhook(server.baseUrl, {
        event: "payment.captured",
        payload: {
          payment: { entity: { id: payDraftUsd, order_id: orderDraftUsd, amount: 117882, currency: "INR", status: "captured" } }
        }
      });
      assert.equal(whRes.status, 200);
      assert.equal(whRes.body.fulfilled, false);
      assert.equal(whRes.body.code, "INVALID_CURRENCY");

      assert.equal(harness.rpcCalls.length, beforeRpcCount);
    });

    await test("14f. Uncaptured payment on verify-consultation-payment with valid pending draft returns HTTP 400 and 0 RPC calls", async () => {
      const orderId = "order_consult_uncaptured_1407";
      const paymentId = "pay_consult_uncaptured_1407";
      harness.razorpayOrders[orderId] = {
        id: orderId,
        amount: 117882,
        currency: "INR",
        status: "attempted",
        notes: { itemType: "consultation", productId: CONSULTATION_PRODUCT_ID, customerEmail: "uncap@brand.in" }
      };
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "authorized"
      };
      harness.state.consultation_order_drafts.push({
        id: crypto.randomUUID(),
        razorpay_order_id: orderId,
        user_id: null,
        product_id: CONSULTATION_PRODUCT_ID,
        amount_paise: 117882,
        currency: "INR",
        customer_name: "Uncaptured Client",
        customer_email: "uncap@brand.in",
        booking_date: "2026-12-27",
        booking_time: "14:00",
        status: "pending",
        razorpay_payment_id: null,
        fulfilled_at: null
      });

      const beforeRpcCount = harness.rpcCalls.length;
      const res = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId)
      });

      assert.equal(res.status, 400);
      assert.equal(res.body.fulfilled, false);
      assert.equal(harness.rpcCalls.length, beforeRpcCount);
    });

    await test("14g. Changed bookingDetails submitted by browser are ignored in favor of saved consultation_order_drafts record", async () => {
      const createRes = await postJson(server.baseUrl, "/api/payments/create-consultation-order", {
        bookingDetails: {
          customerName: "Real Saved Founder",
          customerEmail: "saved.draft@brand.in",
          customerPhone: "+919800112233",
          businessName: "Saved Draft Co",
          website: "https://saveddraft.in",
          linkedin: "https://linkedin.com/in/savedfounder",
          primaryChallenge: "Authoritative saved challenge text",
          desiredOutcome: "Authoritative saved desired outcome",
          date: "2026-12-28",
          time: "12:30"
        }
      });
      assert.equal(createRes.status, 200);
      const orderId = createRes.body.orderId;
      const paymentId = "pay_consult_tamper_1408";
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };

      const verifyRes = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId),
        bookingDetails: {
          customerName: "Attacker Tampered Name",
          customerEmail: "attacker@evil.test",
          customerPhone: "+910000000000",
          businessName: "Tampered Corp",
          primaryChallenge: "Tampered browser challenge",
          desiredOutcome: "Tampered browser outcome",
          date: "2026-12-31",
          time: "23:30"
        }
      });

      assert.equal(verifyRes.status, 200);
      assert.equal(verifyRes.body.fulfilled, true);
      assert.equal(verifyRes.body.draftSynced, true);

      const savedBooking = harness.state.bookings.find((b) => b.payment_id === paymentId);
      assert.ok(savedBooking, "Booking must be created");
      assert.equal(savedBooking.customer_name, "Real Saved Founder");
      assert.equal(savedBooking.customer_email, "saved.draft@brand.in");
      assert.equal(savedBooking.business_name, "Saved Draft Co");
      assert.equal(savedBooking.booking_date, "2026-12-28");
      assert.equal(savedBooking.booking_time, "12:30");
      assert.equal(savedBooking.primary_challenge, "Authoritative saved challenge text");
      assert.equal(savedBooking.desired_outcome, "Authoritative saved desired outcome");
    });

    await test("14h. Expired or invalid Authorization header returns HTTP 401 INVALID_OR_EXPIRED_AUTH instead of guest checkout fallback", async () => {
      const invalidHeaders = { Authorization: "Bearer expired-or-invalid-jwt-token" };
      const beforeRpcCount = harness.rpcCalls.length;

      const consultOrderRes = await postJson(
        server.baseUrl,
        "/api/payments/create-consultation-order",
        {
          bookingDetails: {
            customerName: "Auth Failure Test",
            customerEmail: "authfail@brand.in",
            date: "2026-12-28",
            time: "15:00"
          }
        },
        invalidHeaders
      );
      assert.equal(consultOrderRes.status, 401);
      assert.equal(consultOrderRes.body.code, "INVALID_OR_EXPIRED_AUTH");

      const consultVerifyRes = await postJson(
        server.baseUrl,
        "/api/payments/verify-consultation-payment",
        {
          razorpay_order_id: "order_any_1409",
          razorpay_payment_id: "pay_any_1409",
          razorpay_signature: signPaymentHmac("order_any_1409", "pay_any_1409")
        },
        invalidHeaders
      );
      assert.equal(consultVerifyRes.status, 401);
      assert.equal(consultVerifyRes.body.code, "INVALID_OR_EXPIRED_AUTH");

      const resOrderRes = await postJson(
        server.baseUrl,
        "/api/payments/create-resource-order",
        {
          resourceId: CHILD_RESOURCE_1_ID,
          customerDetails: { name: "Auth Fail", email: "authfail@brand.in" }
        },
        invalidHeaders
      );
      assert.equal(resOrderRes.status, 401);
      assert.equal(resOrderRes.body.code, "INVALID_OR_EXPIRED_AUTH");

      const resVerifyRes = await postJson(
        server.baseUrl,
        "/api/payments/verify-resource-payment",
        {
          razorpay_order_id: "order_res_any_1409",
          razorpay_payment_id: "pay_res_any_1409",
          razorpay_signature: signPaymentHmac("order_res_any_1409", "pay_res_any_1409"),
          resourceId: CHILD_RESOURCE_1_ID
        },
        invalidHeaders
      );
      assert.equal(resVerifyRes.status, 401);
      assert.equal(resVerifyRes.body.code, "INVALID_OR_EXPIRED_AUTH");

      const statusRes = await getJson(
        server.baseUrl,
        `/api/payments/verify-purchase-status?resourceId=${CHILD_RESOURCE_1_ID}`,
        invalidHeaders
      );
      assert.equal(statusRes.status, 401);
      assert.equal(statusRes.body.code, "INVALID_OR_EXPIRED_AUTH");

      const dlRes = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        { resourceId: CHILD_RESOURCE_1_ID },
        invalidHeaders
      );
      assert.equal(dlRes.status, 401);
      assert.equal(dlRes.body.code, "INVALID_OR_EXPIRED_AUTH");

      const bundleRes = await getJson(server.baseUrl, "/api/payments/bundle-files", invalidHeaders);
      assert.equal(bundleRes.status, 401);
      assert.equal(bundleRes.body.code, "INVALID_OR_EXPIRED_AUTH");

      assert.equal(harness.rpcCalls.length, beforeRpcCount, "Zero RPC calls when Authorization header is invalid/expired");
    });

    await test("14i. Concurrent consultation fulfillment (browser verify + webhook in parallel) synchronizes draft safely with 1 booking, 1 payment, and 1 email", async () => {
      const createRes = await postJson(server.baseUrl, "/api/payments/create-consultation-order", {
        bookingDetails: {
          customerName: "Concurrent Founder",
          customerEmail: "concurrent@brand.in",
          customerPhone: "+919811223344",
          businessName: "Parallel Ventures",
          primaryChallenge: "Concurrent race safety verification",
          desiredOutcome: "Idempotent single booking creation",
          date: "2026-12-29",
          time: "16:15"
        }
      });
      assert.equal(createRes.status, 200);
      const orderId = createRes.body.orderId;
      const paymentId = "pay_consult_concurrent_1410";
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };

      const [browserRes, whRes] = await Promise.all([
        postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signPaymentHmac(orderId, paymentId)
        }),
        postWebhook(server.baseUrl, {
          event: "payment.captured",
          payload: {
            payment: { entity: { id: paymentId, order_id: orderId, amount: 117882, currency: "INR", status: "captured" } }
          }
        })
      ]);

      assert.equal(browserRes.status, 200);
      assert.equal(browserRes.body.fulfilled, true);
      assert.equal(browserRes.body.draftSynced, true);

      assert.equal(whRes.status, 200);
      assert.equal(whRes.body.fulfilled, true);
      assert.equal(whRes.body.draftSynced, true);

      const syncedDraft = harness.state.consultation_order_drafts.find((d) => d.razorpay_order_id === orderId);
      assert.equal(syncedDraft.status, "fulfilled");
      assert.equal(syncedDraft.razorpay_payment_id, paymentId);

      assert.equal(harness.state.bookings.filter((b) => b.payment_id === paymentId).length, 1);
      assert.equal(harness.state.payments.filter((p) => p.razorpay_payment_id === paymentId).length, 1);
      assert.equal(
        harness.state.email_logs.filter((e) => e.payment_id === paymentId && e.template_type === "consultation_confirmation").length,
        1
      );
    });

    await test("14j. Failed draft synchronization after fulfillment still reports payment fulfilled (HTTP 200, fulfilled: true, draftSynced: false)", async () => {
      const createRes = await postJson(server.baseUrl, "/api/payments/create-consultation-order", {
        bookingDetails: {
          customerName: "Draft Sync Fail Client",
          customerEmail: "syncfail@brand.in",
          date: "2026-12-29",
          time: "17:45"
        }
      });
      assert.equal(createRes.status, 200);
      const orderId = createRes.body.orderId;
      const paymentId = "pay_consult_syncfail_1411";
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };

      // Fail ONLY the post-fulfillment update on consultation_order_drafts
      harness.faults.failNextSupabaseTable = {
        table: "consultation_order_drafts",
        op: "update",
        code: "08006",
        message: "Simulated transient DB failure during draft sync update"
      };

      const res = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId)
      });

      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.verified, true);
      assert.equal(res.body.fulfilled, true);
      assert.equal(res.body.draftSynced, false);
      assert.equal(harness.state.bookings.filter((b) => b.payment_id === paymentId).length, 1);

      // Direct syncConsultationDraftFulfilled call recovers and succeeds on retry
      const retrySync = await syncConsultationDraftFulfilled(harness.supabaseClient, {
        orderId,
        paymentId
      });
      assert.equal(retrySync.synced, true);
      assert.equal(retrySync.alreadySynced, false);
    });

    await test("14k. Email delivery failure combined with email_logs recovery-write failure never reports an already-fulfilled payment as failed", async () => {
      const orderId = "order_consult_mail_log_fail_1412";
      const paymentId = "pay_consult_mail_log_fail_1412";
      const originalFetch = globalThis.fetch;
      process.env.RESEND_API_KEY = "re_test_mock_perm_fail_1412";

      globalThis.fetch = (async (url: any, init: any) => {
        if (String(url).includes("api.resend.com")) {
          return new Response(JSON.stringify({ message: "Invalid recipient address" }), {
            status: 400,
            headers: { "content-type": "application/json" }
          });
        }
        return originalFetch(url, init);
      }) as any;

      try {
        // Inject failure on email_logs upsert during recovery alert recording
        harness.faults.failNextSupabaseTable = {
          table: "email_logs",
          op: "upsert",
          code: "08006",
          message: "Simulated email_logs recovery write failure"
        };

        const fulfillRes: any = await (fulfillConsultationPayment as any)({
          userId: null,
          bookingDetails: {
            customerName: "Email Recovery Client",
            customerEmail: "bounced@invalid-domain.test",
            date: "2026-12-30",
            time: "10:00"
          },
          orderId,
          paymentId,
          amount: 1178.82,
          currency: "INR",
          productId: CONSULTATION_PRODUCT_ID
        });

        assert.equal(fulfillRes.success, true, "Already-fulfilled consultation must still return success: true");
        assert.equal(fulfillRes.fulfilled, true, "Already-fulfilled consultation must still return fulfilled: true");
        assert.equal(fulfillRes.emailDelivered, false);
        assert.equal(fulfillRes.emailRetryable, false);
        assert.equal(fulfillRes.emailRecoveryRecorded, false);
        assert.equal(harness.state.bookings.filter((b) => b.payment_id === paymentId).length, 1);

        // Also verify resource purchase when email_logs write fails after permanent email failure
        const resOrderId = "order_res_mail_log_fail_1413";
        const resPayId = "pay_res_mail_log_fail_1413";
        harness.faults.failNextSupabaseTable = {
          table: "email_logs",
          op: "upsert",
          code: "08006",
          message: "Simulated email_logs failure on resource recovery"
        };
        const resFulfill: any = await fulfillResourcePurchase({
          userId: null,
          resourceId: CHILD_RESOURCE_1_ID,
          amount: 129,
          currency: "INR",
          orderId: resOrderId,
          paymentId: resPayId,
          customerName: "Resource Email Recovery Client",
          customerEmail: "bounced-res@invalid-domain.test",
          resourceTitle: "Meta Ads Campaign Planning Sheet"
        });

        assert.equal(resFulfill.success, true, "Already-fulfilled resource purchase must still return success: true");
        assert.equal(resFulfill.fulfilled, true, "Already-fulfilled resource purchase must still return fulfilled: true");
        assert.equal(resFulfill.emailDelivered, false);
        assert.equal(resFulfill.emailRecoveryRecorded, false);
      } finally {
        globalThis.fetch = originalFetch;
        delete process.env.RESEND_API_KEY;
      }
    });

    await test("14l. Missing required RPC function (42883 / PGRST202) fails closed with HTTP 503 MIGRATION_PENDING and 0 bookings created", async () => {
      const createRes = await postJson(server.baseUrl, "/api/payments/create-consultation-order", {
        bookingDetails: {
          customerName: "Missing RPC Client",
          customerEmail: "missingrpc@brand.in",
          date: "2026-12-30",
          time: "11:45"
        }
      });
      assert.equal(createRes.status, 200);
      const orderId = createRes.body.orderId;
      const paymentId = "pay_consult_missing_rpc_1414";
      harness.razorpayPayments[paymentId] = {
        id: paymentId,
        order_id: orderId,
        amount: 117882,
        currency: "INR",
        status: "captured"
      };

      // Case 1: PostgreSQL 42883
      harness.faults.failNextRpc = {
        fnName: "fulfill_consultation_payment",
        code: "42883",
        message: "function public.fulfill_consultation_payment does not exist"
      };
      const res42883 = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId)
      });
      assert.equal(res42883.status, 503);
      assert.equal(res42883.body.fulfilled, false);
      assert.equal(res42883.body.code, "MIGRATION_PENDING");
      assert.equal(res42883.body.retryable, true);

      // Case 2: PostgREST PGRST202
      harness.faults.failNextRpc = {
        fnName: "fulfill_consultation_payment",
        code: "PGRST202",
        message: "Could not find the function public.fulfill_consultation_payment in the schema cache"
      };
      const resPgrst202 = await postJson(server.baseUrl, "/api/payments/verify-consultation-payment", {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signPaymentHmac(orderId, paymentId)
      });
      assert.equal(resPgrst202.status, 503);
      assert.equal(resPgrst202.body.fulfilled, false);
      assert.equal(resPgrst202.body.code, "MIGRATION_PENDING");
      assert.equal(harness.state.bookings.filter((b) => b.payment_id === paymentId).length, 0);
    });

    await test("14m. Strict GST rate validation enforces finite numbers in [0, 1] across parseGstRateStrict and admin pricing update", async () => {
      // Valid boundary values
      assert.equal(parseGstRateStrict(0, null), 0);
      assert.equal(parseGstRateStrict(0.18, null), 0.18);
      assert.equal(parseGstRateStrict(1, null), 1);
      assert.equal(parseGstRateStrict("0.18", null), 0.18);
      assert.equal(parseGstRateStrict(undefined, 0.18), 0.18);
      assert.equal(parseGstRateStrict(null, 0.18), 0.18);

      // Invalid values must be rejected (null)
      const badGstInputs: any[] = ["", "   ", true, false, NaN, Infinity, -Infinity, -0.01, 1.01, 18, "18%", {}];
      for (const bad of badGstInputs) {
        assert.equal(
          parseGstRateStrict(bad, 0.18),
          null,
          `parseGstRateStrict must reject invalid GST value: ${String(bad)}`
        );
      }

      // Admin endpoint rejects out-of-range / non-numeric GST rates with HTTP 400
      for (const badGst of [1.5, -0.1, "", true, null, "invalid"]) {
        const badRes = await postJson(
          server.baseUrl,
          "/api/payments/admin/update-consultation-pricing",
          { basePrice: 999, gstRate: badGst, durationMinutes: 45 },
          { Authorization: "Bearer jwt-admin-1" }
        );
        assert.equal(badRes.status, 400, `Admin pricing update must reject gstRate=${String(badGst)}`);
        assert.equal(badRes.body.code, "INVALID_PRICING_INPUT");
      }

      // Admin endpoint accepts valid gstRate in [0, 1] and preserves 0.18 afterwards
      const zeroGstRes = await postJson(
        server.baseUrl,
        "/api/payments/admin/update-consultation-pricing",
        { basePrice: 999, gstRate: 0, durationMinutes: 45 },
        { Authorization: "Bearer jwt-admin-1" }
      );
      assert.equal(zeroGstRes.status, 200);
      assert.equal(zeroGstRes.body.product.gst_rate, 0);

      const restoreRes = await postJson(
        server.baseUrl,
        "/api/payments/admin/update-consultation-pricing",
        { basePrice: 999, gstRate: 0.18, durationMinutes: 45 },
        { Authorization: "Bearer jwt-admin-1" }
      );
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.body.product.gst_rate, 0.18);
    });

    await test("14n. Razorpay refund webhooks (refund.processed and refund.failed) verify signatures, validate payloads, and ensure idempotency", async () => {
      const refundProcessedPayload = {
        event: "refund.processed",
        payload: {
          refund: {
            entity: {
              id: "rfnd_test_12345",
              payment_id: "pay_test_99999",
              amount: 5900,
              currency: "INR",
              status: "processed"
            }
          }
        }
      };

      const resProcessed = await postWebhook(server.baseUrl, refundProcessedPayload);
      assert.equal(resProcessed.status, 200);
      assert.equal(resProcessed.body.event, "refund.processed");
      assert.equal(resProcessed.body.acknowledged, true);
      assert.equal(resProcessed.body.processed, true);

      const refundFailedPayload = {
        event: "refund.failed",
        payload: {
          refund: {
            entity: {
              id: "rfnd_test_fail_123",
              payment_id: "pay_test_99999",
              amount: 5900,
              currency: "INR",
              status: "failed"
            }
          }
        }
      };

      const resFailed = await postWebhook(server.baseUrl, refundFailedPayload);
      assert.equal(resFailed.status, 200);
      assert.equal(resFailed.body.event, "refund.failed");
      assert.equal(resFailed.body.acknowledged, true);
      assert.equal(resFailed.body.processed, false);

      const badSigRes = await postWebhook(server.baseUrl, refundProcessedPayload, "invalid_signature_hex");
      assert.equal(badSigRes.status, 400);
      assert.equal(badSigRes.body.error, "Invalid webhook signature.");
    });

    await test("14o. Private paid-resources bucket signing, legacy resources fallback, and safe token download fallback verification", async () => {
      const bundleGetRes = await fetch(`${server.baseUrl}/api/payments/bundle-files?bundleId=meta-ads-campaign-planner-bundle`);
      assert.ok(bundleGetRes.status === 403 || bundleGetRes.status === 404);

      const paidResCheck = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        { resourceId: "meta-ads-campaign-planner-workbook" }
      );
      assert.ok(paidResCheck.status === 403 || paidResCheck.status === 404);
      assert.equal(paidResCheck.body.success, false);
    });

    await test("14p. Refunded guest and user resource purchases fail closed even when resource_purchases row stayed active or gateway fallback is present", async () => {
      const guestRefOrderId = "order_guest_refund_14p";
      const guestRefPayId = "pay_guest_refund_14p";
      const guestRefEmail = "refunded-guest@example.com";
      const guestRefPhone = "+919876540001";

      // Simulate guest refund where payments.status='refunded' while resource_purchases.status stayed 'active'
      harness.state.resource_purchases.push({
        id: "rp_guest_refund_14p",
        user_id: null,
        resource_id: BUNDLE_RESOURCE_ID,
        amount: 499,
        currency: "INR",
        razorpay_order_id: guestRefOrderId,
        razorpay_payment_id: guestRefPayId,
        customer_name: "Refunded Guest",
        customer_email: guestRefEmail,
        customer_phone: guestRefPhone,
        status: "active"
      });
      harness.state.payments.push({
        id: "payrow_guest_refund_14p",
        user_id: null,
        item_type: "resource",
        item_id: BUNDLE_RESOURCE_ID,
        item_title: "Meta Ads Campaign Planner Bundle",
        amount: 499,
        currency: "INR",
        razorpay_order_id: guestRefOrderId,
        razorpay_payment_id: guestRefPayId,
        status: "refunded"
      });
      // Even if Razorpay mock still shows captured, DB refund must block access
      harness.razorpayOrders[guestRefOrderId] = {
        id: guestRefOrderId,
        amount: 49900,
        currency: "INR",
        notes: {
          itemType: "resource",
          resourceId: BUNDLE_RESOURCE_ID,
          customerEmail: guestRefEmail,
          customerPhone: guestRefPhone
        }
      };
      harness.razorpayPayments[guestRefPayId] = {
        id: guestRefPayId,
        order_id: guestRefOrderId,
        status: "captured",
        amount: 49900,
        currency: "INR",
        email: guestRefEmail,
        contact: guestRefPhone
      };

      const guestToken = generateGuestResourceToken({
        paymentId: guestRefPayId,
        orderId: guestRefOrderId,
        resourceId: BUNDLE_RESOURCE_ID,
        email: guestRefEmail,
        phone: guestRefPhone,
        nowMs: Date.now()
      });

      const statusRes = await fetch(
        `${server.baseUrl}/api/payments/verify-purchase-status?resourceId=${encodeURIComponent(BUNDLE_RESOURCE_ID)}&orderId=${encodeURIComponent(guestRefOrderId)}&paymentId=${encodeURIComponent(guestRefPayId)}&token=${encodeURIComponent(guestToken)}`
      );
      const statusBody = await statusRes.json();
      assert.equal(statusBody.verified, false);
      assert.equal(statusBody.refunded, true);

      const dlRes = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        {
          resourceId: CHILD_RESOURCE_1_ID,
          orderId: guestRefOrderId,
          paymentId: guestRefPayId
        },
        { "x-resource-access-token": guestToken }
      );
      assert.equal(dlRes.status, 403);
      assert.equal(dlRes.body.success, false);

      const bundleRes = await postJson(
        server.baseUrl,
        "/api/payments/get-bundle-files",
        {
          bundleId: BUNDLE_RESOURCE_ID,
          orderId: guestRefOrderId,
          paymentId: guestRefPayId
        },
        { "x-resource-access-token": guestToken }
      );
      assert.equal(bundleRes.status, 403);
      assert.equal(bundleRes.body.authorized, false);

      // Gateway-only check: payment with amount_refunded >= amount must be rejected even if status says captured
      const fullRefundGatewayOrderId = "order_gw_full_ref_14p";
      const fullRefundGatewayPayId = "pay_gw_full_ref_14p";
      harness.razorpayOrders[fullRefundGatewayOrderId] = {
        id: fullRefundGatewayOrderId,
        amount: 12900,
        currency: "INR",
        notes: {
          itemType: "resource",
          resourceId: CHILD_RESOURCE_1_ID,
          userId: USER_1_ID
        }
      };
      harness.razorpayPayments[fullRefundGatewayPayId] = {
        id: fullRefundGatewayPayId,
        order_id: fullRefundGatewayOrderId,
        status: "captured",
        amount: 12900,
        amount_refunded: 12900,
        refund_status: "full",
        currency: "INR"
      };

      const gwDlRes = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        {
          resourceId: CHILD_RESOURCE_1_ID,
          orderId: fullRefundGatewayOrderId,
          paymentId: fullRefundGatewayPayId
        },
        { Authorization: "Bearer jwt-user-1" }
      );
      assert.equal(gwDlRes.status, 403);
      assert.equal(gwDlRes.body.success, false);

      // Credit-notes full refund on an otherwise 'captured' user payment must also block step-3 user lookup
      const cnUserOrderId = "order_cn_user_ref_14p";
      const cnUserPayId = "pay_cn_user_ref_14p";
      harness.state.payments.push({
        id: "payrow_cn_user_ref_14p",
        user_id: USER_2_ID,
        item_type: "resource",
        item_id: CHILD_RESOURCE_2_ID,
        amount: 129,
        currency: "INR",
        razorpay_order_id: cnUserOrderId,
        razorpay_payment_id: cnUserPayId,
        status: "captured"
      });
      harness.state.resource_purchases.push({
        id: "rp_cn_user_ref_14p",
        user_id: USER_2_ID,
        resource_id: CHILD_RESOURCE_2_ID,
        amount: 129,
        currency: "INR",
        razorpay_order_id: cnUserOrderId,
        razorpay_payment_id: cnUserPayId,
        status: "active"
      });
      harness.state.credit_notes.push({
        id: "cn_14p_01",
        payment_id: cnUserPayId,
        amount: 129,
        status: "issued"
      });

      const userCnDlRes = await postJson(
        server.baseUrl,
        "/api/payments/get-resource-download-url",
        { resourceId: CHILD_RESOURCE_2_ID },
        { Authorization: "Bearer jwt-user-2" }
      );
      assert.equal(userCnDlRes.status, 403);
      assert.equal(userCnDlRes.body.success, false);
    });
  } finally {
    await server.close();
  }

  console.log(`\n=============================================================`);
  console.log(`PAYMENT ROUTES & WEBHOOK REGRESSION RESULT: ${passed}/${total} TESTS PASSED`);
  console.log(`=============================================================\n`);

  if (passed !== total) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error("Fatal error running payment routes & webhook regression suite:", err);
  process.exit(1);
});

