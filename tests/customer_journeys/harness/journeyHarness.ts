import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import express from "express";

// 1. Configure test environment variables BEFORE importing application modules
process.env.NODE_ENV = "test";
process.env.RAZORPAY_KEY_ID = "rzp_test_journey_key_12345";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_journey_secret_at_least_32_bytes_long_ok";
process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_test_journey_secret_at_least_32_bytes_long_ok";
process.env.INVOICE_TOKEN_HMAC_SECRET = "inv_hmac_journey_secret_entropy_32_bytes_ok";
process.env.RESOURCE_TOKEN_HMAC_SECRET = "res_hmac_journey_secret_entropy_32_bytes_ok";
process.env.ASSET_TOKEN_HMAC_SECRET = "asset_hmac_journey_secret_entropy_32_bytes_ok";
process.env.SUPABASE_URL = "http://127.0.0.1:54321";
process.env.VITE_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test_service_role";
process.env.VITE_SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test_anon_key_for_journey_testing_ok";
process.env.SUPABASE_ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY;

// 2. Import actual application server routes, handlers and client singleton
import paymentRoutes from "../../../server/paymentRoutes.js";
import authRoutes from "../../../server/authRoutes.js";
import webEnquiryRoutes from "../../../server/webEnquiryRoutes.js";
import growthAuditRoutes from "../../../server/growthAuditRoutes.js";
import { setMockRazorpayClient } from "../../../server/razorpay.js";
import { setMockSupabaseServerClient } from "../../../server/supabaseServer.js";
import { supabase } from "../../../src/lib/supabase.js";
import { handleRazorpayWebhook } from "../../../server/paymentWebhook.js";
import { generateGuestResourceToken, verifyGuestResourceToken } from "../../../server/resourceToken.js";
import { generateSignedInvoiceToken, verifySignedInvoiceToken } from "../../../server/invoiceToken.js";

// Deterministic constants matching authoritative server catalog
export const SEED_IDS = {
  PAID_COURSE_ID: "a0000000-0000-4000-8000-000000000001",
  FREE_COURSE_ID: "a0000000-0000-4000-8000-000000000002",
  PAID_RESOURCE_ID: "27ef2c04-4d4a-4dbe-a702-d4013b2542b9", // The Meta Ads Campaign Planner Workbook (129 INR)
  BUNDLE_RESOURCE_ID: "2d50e5e3-711d-4461-a70d-0ed54dd29f17", // Meta Ads Campaign Planner Bundle (299 INR)
  FREE_RESOURCE_ID: "b0000000-0000-4000-8000-000000000003", // Free Matrix
  PAID_CONSULTATION_ID: "31bbb9bf-ce10-4da4-a517-dfc673f9b875",
  FREE_CONSULTATION_ID: "31bbb9bf-ce10-4da4-a517-dfc673f9b876",
  STUDENT_USER_ID: "10000000-0000-4000-8000-000000000001",
  GUEST_USER_EMAIL: "guest.buyer@digitalmuid.test",
  ADMIN_USER_ID: "30000000-0000-4000-8000-000000000003",
};

export interface TestResult {
  testId: string;
  journey: string;
  scenario: string;
  actualFunction: string;
  expectedResult: string;
  actualResult: string;
  status: "PASS" | "FAIL" | "BLOCKED";
  testType: "mock" | "local PostgreSQL" | "browser";
  errorDetails?: string;
}

export function signPaymentHmac(orderId: string, paymentId: string): string {
  return crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET!)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

export function signWebhookHmac(rawBody: string): string {
  return crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET!)
    .update(rawBody)
    .digest("hex");
}

export function createJourneyHarness() {
  let invoiceCounter = 1000;
  let enrollmentCounter = 20000;
  let creditNoteCounter = 500;

  const state = {
    courses: [
      {
        id: SEED_IDS.PAID_COURSE_ID,
        title: "Digital Marketing Masterclass Pro",
        slug: "digital-marketing-masterclass",
        price: 4999.00,
        currency: "INR",
        status: "published",
        enrolled_count: 14,
        max_seats: 100,
        curriculum: [
          { id: "m1", title: "Module 1: High-Performance Meta Ad Structures", lessons: [{ id: "l1", title: "CBO & ABO Scaling", duration: "18m", free_preview: false }] },
          { id: "m2", title: "Module 2: Creative Testing Sprints", lessons: [{ id: "l2", title: "Dynamic Creative Assembly", duration: "24m", free_preview: false }] }
        ]
      },
      {
        id: SEED_IDS.FREE_COURSE_ID,
        title: "Digital Growth Fundamentals (Free Starter Course)",
        slug: "growth-fundamentals-free",
        price: 0.00,
        currency: "INR",
        status: "published",
        enrolled_count: 50,
        max_seats: 1000,
        curriculum: [
          { id: "m1", title: "Module 1: Orientation", lessons: [{ id: "l1", title: "Introduction to Growth", duration: "10m", free_preview: true }] }
        ]
      }
    ],
    consultation_products: [
      {
        id: SEED_IDS.PAID_CONSULTATION_ID,
        title: "1-on-1 Growth Architecture Consultation",
        name: "1-on-1 Growth Architecture Consultation",
        base_amount: 999.00,
        base_price: 999.00,
        gst_rate: 0.18,
        total_amount: 1178.82,
        currency: "INR",
        duration_minutes: 45,
        active: true,
        is_active: true
      },
      {
        id: SEED_IDS.FREE_CONSULTATION_ID,
        title: "15-Minute Discovery Call (Free Strategy Assessment)",
        name: "15-Minute Discovery Call (Free Strategy Assessment)",
        base_amount: 0.00,
        base_price: 0.00,
        gst_rate: 0.00,
        total_amount: 0.00,
        currency: "INR",
        duration_minutes: 15,
        active: true,
        is_active: true
      }
    ],
    resources: [
      {
        id: SEED_IDS.PAID_RESOURCE_ID,
        title: "The Meta Ads Campaign Planner Workbook",
        slug: "meta-ads-campaign-planner-workbook",
        status: "published",
        access_type: "paid",
        type: "paid",
        is_free: false,
        price: 129.00,
        currency: "INR",
        download_count: 85,
        storage_path: "resources/campaign_planning_workbook.xlsx",
        download_url: "https://storage.digitalmuid.test/resources/campaign_planning_workbook.xlsx"
      },
      {
        id: SEED_IDS.BUNDLE_RESOURCE_ID,
        title: "Meta Ads Campaign Planner Bundle",
        slug: "meta-ads-campaign-planner-bundle",
        status: "published",
        access_type: "paid",
        type: "paid",
        is_free: false,
        price: 299.00,
        currency: "INR",
        download_count: 140,
        storage_path: "resources/meta_ads_bundle.zip",
        download_url: "https://storage.digitalmuid.test/resources/meta_ads_bundle.zip"
      },
      {
        id: SEED_IDS.FREE_RESOURCE_ID,
        title: "E-Commerce ROAS & CAC Benchmarking Matrix 2026",
        slug: "roas-cac-benchmarking-matrix-free",
        status: "published",
        access_type: "free",
        type: "free",
        is_free: true,
        price: 0.00,
        currency: "INR",
        download_count: 420,
        storage_path: "resources/roas_cac_matrix.pdf",
        download_url: "https://storage.digitalmuid.test/resources/roas_cac_matrix.pdf"
      }
    ],
    profiles: [
      {
        id: SEED_IDS.STUDENT_USER_ID,
        email: "student@digitalmuid.test",
        full_name: "Aarav Sharma",
        student_id: "DM-STU-010001"
      },
      {
        id: SEED_IDS.ADMIN_USER_ID,
        email: "admin@digitalmuid.in",
        full_name: "Admin User",
        student_id: "DM-STU-010002"
      }
    ],
    bookings: [] as any[],
    consultation_order_drafts: [] as any[],
    consultation_reservations: [] as any[],
    course_enrollments: [] as any[],
    resource_purchases: [] as any[],
    payments: [] as any[],
    credit_notes: [] as any[],
    crm_leads: [] as any[],
    email_logs: [] as any[]
  };

  const razorpayOrders: Record<string, any> = {};
  const razorpayPayments: Record<string, any> = {};

  // Mock Razorpay SDK
  const mockRazorpay = {
    orders: {
      create: async (payload: any) => {
        const orderId = `order_${payload.receipt || "ord_" + Math.random().toString(36).substring(2, 9)}`;
        const order = {
          id: orderId,
          amount: payload.amount,
          currency: payload.currency || "INR",
          receipt: payload.receipt,
          status: "created",
          notes: payload.notes || {}
        };
        razorpayOrders[orderId] = order;
        return order;
      },
      fetch: async (id: string) => {
        if (!razorpayOrders[id]) {
          throw new Error(`Razorpay order not found: ${id}`);
        }
        return razorpayOrders[id];
      },
      fetchPayments: async (orderId: string) => {
        const matched = Object.values(razorpayPayments).filter((p) => p.order_id === orderId);
        return { items: matched, count: matched.length };
      }
    },
    payments: {
      fetch: async (id: string) => {
        if (!razorpayPayments[id]) {
          throw new Error(`Razorpay payment not found: ${id}`);
        }
        return razorpayPayments[id];
      }
    }
  };

  // Mock Supabase Server Client (implements chainable query builder & RPCs)
  function makeQueryBuilder(tableName: string) {
    const filters: Array<(row: any) => boolean> = [];
    let isSingle = false;
    let isMaybeSingle = false;

    const builder: any = {
      select: (_cols?: string) => builder,
      eq: (col: string, val: any) => {
        filters.push((r: any) => r[col] === val);
        return builder;
      },
      neq: (col: string, val: any) => {
        filters.push((r: any) => r[col] !== val);
        return builder;
      },
      in: (col: string, vals: any[]) => {
        filters.push((r: any) => vals.includes(r[col]));
        return builder;
      },
      is: (col: string, val: any) => {
        filters.push((r: any) => r[col] === val);
        return builder;
      },
      ilike: (col: string, val: string) => {
        const pattern = val.replace(/%/g, ".*");
        const re = new RegExp(pattern, "i");
        filters.push((r: any) => re.test(String(r[col] || "")));
        return builder;
      },
      or: (clause: string) => {
        // Simple OR evaluator e.g. user_id.eq.X,customer_email.eq.Y
        const parts = clause.split(",");
        filters.push((r: any) => {
          return parts.some((p) => {
            const m = p.trim().match(/^([^.]+)\.eq\.(.*)$/);
            if (m) {
              const [, col, val] = m;
              return String(r[col]) === val;
            }
            return false;
          });
        });
        return builder;
      },
      order: (_col: string, _opts?: any) => builder,
      limit: (_n: number) => builder,
      single: () => {
        isSingle = true;
        return builder;
      },
      maybeSingle: () => {
        isMaybeSingle = true;
        return builder;
      },
      then: (resolve: (res: any) => void) => {
        const table = (state as any)[tableName] || [];
        let rows = table.filter((r: any) => filters.every((fn) => fn(r)));
        if (isSingle) {
          if (rows.length === 0) {
            return resolve({ data: null, error: { message: `No rows found in ${tableName}`, code: "PGRST116" } });
          }
          return resolve({ data: { ...rows[0] }, error: null });
        }
        if (isMaybeSingle) {
          return resolve({ data: rows.length > 0 ? { ...rows[0] } : null, error: null });
        }
        return resolve({ data: rows.map((r: any) => ({ ...r })), error: null });
      },
      insert: (payload: any) => {
        const items = Array.isArray(payload) ? payload : [payload];
        const table = (state as any)[tableName];
        if (!table) {
          return Promise.resolve({ data: null, error: { message: `Unknown table ${tableName}` } });
        }
        const created: any[] = [];
        for (const it of items) {
          const row = {
            id: it.id || crypto.randomUUID(),
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ...it
          };
          table.push(row);
          created.push(row);
        }
        return {
          select: () => ({
            single: () => Promise.resolve({ data: created[0], error: null }),
            then: (res: any) => res({ data: created, error: null })
          }),
          then: (res: any) => res({ data: created, error: null })
        };
      },
      upsert: (payload: any, _opts?: any) => {
        const items = Array.isArray(payload) ? payload : [payload];
        const table = (state as any)[tableName];
        if (!table) {
          return Promise.resolve({ data: null, error: { message: `Unknown table ${tableName}` } });
        }
        const createdOrUpdated: any[] = [];
        for (const it of items) {
          const existingIndex = it.id ? table.findIndex((r: any) => r.id === it.id) : -1;
          const existingByOrder = it.razorpay_order_id ? table.findIndex((r: any) => r.razorpay_order_id === it.razorpay_order_id) : -1;
          const matchIdx = existingIndex >= 0 ? existingIndex : existingByOrder;
          if (matchIdx >= 0) {
            Object.assign(table[matchIdx], it, { updated_at: new Date().toISOString() });
            createdOrUpdated.push(table[matchIdx]);
          } else {
            const row = {
              id: it.id || crypto.randomUUID(),
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              ...it
            };
            table.push(row);
            createdOrUpdated.push(row);
          }
        }
        return {
          select: () => ({
            single: () => Promise.resolve({ data: createdOrUpdated[0], error: null }),
            then: (res: any) => res({ data: createdOrUpdated, error: null })
          }),
          then: (res: any) => res({ data: createdOrUpdated, error: null })
        };
      },
      update: (updates: any) => {
        const updateFilters: Array<(r: any) => boolean> = [];
        const updater: any = {
          eq: (col: string, val: any) => {
            updateFilters.push((r: any) => r[col] === val);
            return updater;
          },
          select: () => ({
            single: () => {
              const table = (state as any)[tableName] || [];
              let updated = null;
              for (const r of table) {
                if (updateFilters.every((fn) => fn(r))) {
                  Object.assign(r, updates, { updated_at: new Date().toISOString() });
                  updated = r;
                }
              }
              return Promise.resolve({ data: updated, error: null });
            },
            then: (res: any) => {
              const table = (state as any)[tableName] || [];
              const updatedList: any[] = [];
              for (const r of table) {
                if (updateFilters.every((fn) => fn(r))) {
                  Object.assign(r, updates, { updated_at: new Date().toISOString() });
                  updatedList.push(r);
                }
              }
              return res({ data: updatedList, error: null });
            }
          }),
          then: (res: any) => {
            const table = (state as any)[tableName] || [];
            let updatedCount = 0;
            let lastUpdated = null;
            for (const r of table) {
              if (updateFilters.every((fn) => fn(r))) {
                Object.assign(r, updates, { updated_at: new Date().toISOString() });
                updatedCount++;
                lastUpdated = r;
              }
            }
            return res({ data: lastUpdated, error: null, count: updatedCount });
          }
        };
        return updater;
      },
      delete: () => {
        return {
          eq: (col: string, val: any) => {
            const table = (state as any)[tableName] || [];
            const initial = table.length;
            (state as any)[tableName] = table.filter((r: any) => r[col] !== val);
            return Promise.resolve({ data: null, error: null, count: initial - (state as any)[tableName].length });
          }
        };
      }
    };
    return builder;
  }

  const mockSupabase = {
    from: (table: string) => makeQueryBuilder(table),
    storage: {
      from: (bucket: string) => ({
        createSignedUrl: async (path: string, expiresIn: number) => {
          return { data: { signedUrl: `https://storage.digitalmuid.test/${bucket}/${path}?signed=true&expires=${expiresIn}` }, error: null };
        },
        getPublicUrl: (path: string) => {
          return { data: { publicUrl: `https://storage.digitalmuid.test/${bucket}/${path}` } };
        }
      })
    },
    auth: {
      getUser: async (token?: string) => {
        if (token === "invalid-token" || token === "unauthenticated") {
          return { data: { user: null }, error: { message: "Invalid token" } };
        }
        if (token && typeof token === "string" && token.includes("admin")) {
          return {
            data: {
              user: {
                id: SEED_IDS.ADMIN_USER_ID,
                email: "admin@digitalmuid.in",
                app_metadata: { role: "admin" },
                user_metadata: { full_name: "Admin User", role: "admin" }
              }
            },
            error: null
          };
        }
        return {
          data: {
            user: {
              id: SEED_IDS.STUDENT_USER_ID,
              email: "student@digitalmuid.test",
              app_metadata: {},
              user_metadata: { full_name: "Aarav Sharma" }
            }
          },
          error: null
        };
      },
      admin: {
        getUserById: async (id: string) => {
          const profile = state.profiles.find((p) => p.id === id);
          if (profile) {
            return {
              data: {
                user: {
                  id: profile.id,
                  email: profile.email,
                  user_metadata: { full_name: profile.full_name }
                }
              },
              error: null
            };
          }
          return { data: { user: null }, error: { message: "User not found" } };
        }
      }
    },
    rpc: async (fnName: string, args: any) => {
      if (fnName === "fulfill_course_enrollment") {
        const { p_course_id, p_user_id, p_amount, p_currency, p_order_id, p_payment_id } = args;
        // Check duplicate
        const existingPay = state.payments.find((p) => p.razorpay_payment_id === p_payment_id);
        if (existingPay) {
          const enr = state.course_enrollments.find((e) => e.order_id === p_order_id);
          return {
            data: {
              success: true,
              already_fulfilled: true,
              payment_id: existingPay.id,
              enrollment_id: enr?.enrollment_id || "DM-ENR-020000",
              invoice_number: existingPay.invoice_number
            },
            error: null
          };
        }
        invoiceCounter++;
        enrollmentCounter++;
        const invNum = `DM/26-27/${invoiceCounter}`;
        const enrId = `DM-ENR-${enrollmentCounter}`;
        const payId = crypto.randomUUID();
        state.payments.push({
          id: payId,
          user_id: p_user_id,
          amount: p_amount,
          currency: p_currency || "INR",
          status: "captured",
          invoice_number: invNum,
          item_type: "course",
          item_id: p_course_id,
          razorpay_order_id: p_order_id,
          razorpay_payment_id: p_payment_id
        });
        state.course_enrollments.push({
          id: crypto.randomUUID(),
          enrollment_id: enrId,
          user_id: p_user_id,
          course_id: p_course_id,
          status: "active",
          order_id: p_order_id,
          enrolled_at: new Date().toISOString()
        });
        const course = state.courses.find((c) => c.id === p_course_id);
        if (course) course.enrolled_count++;
        return {
          data: {
            success: true,
            already_fulfilled: false,
            payment_id: payId,
            enrollment_id: enrId,
            invoice_number: invNum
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
          id: crypto.randomUUID(),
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
        const { p_user_id, p_order_id, p_payment_id, p_amount, p_currency, p_booking_details } = args;
        const existingPay = state.payments.find((p) => p.razorpay_payment_id === p_payment_id);
        if (existingPay) {
          return {
            data: {
              success: true,
              already_fulfilled: true,
              payment_id: existingPay.id,
              booking_id: "bk_existing",
              invoice_number: existingPay.invoice_number
            },
            error: null
          };
        }
        invoiceCounter++;
        const invNum = `DM/26-27/${invoiceCounter}`;
        const payId = crypto.randomUUID();
        const bkId = `bk_${Date.now()}`;
        state.payments.push({
          id: payId,
          user_id: p_user_id,
          amount: p_amount,
          currency: p_currency || "INR",
          status: "captured",
          invoice_number: invNum,
          item_type: "consultation",
          razorpay_order_id: p_order_id,
          razorpay_payment_id: p_payment_id
        });
        state.bookings.push({
          id: bkId,
          booking_code: `DM-BK-${invoiceCounter}`,
          customer_name: p_booking_details.customerName || p_booking_details.customer_name,
          customer_email: p_booking_details.customerEmail || p_booking_details.customer_email,
          customer_phone: p_booking_details.customerPhone || p_booking_details.customer_phone,
          booking_date: p_booking_details.bookingDate || p_booking_details.booking_date || p_booking_details.date,
          booking_time: p_booking_details.bookingTime || p_booking_details.booking_time || p_booking_details.time,
          duration_minutes: Number(p_booking_details.durationMinutes || p_booking_details.duration_minutes) || 30,
          total_amount: p_amount,
          status: "confirmed",
          payment_status: "paid",
          payment_id: p_payment_id,
          razorpay_order_id: p_order_id,
          meeting_link: "PENDING_CALENDAR_PROVISIONING",
          meet_url: "PENDING_CALENDAR_PROVISIONING",
          user_id: p_user_id
        });
        return {
          data: {
            success: true,
            already_fulfilled: false,
            payment_id: payId,
            booking_id: bkId,
            booking_code: `DM-BK-${invoiceCounter}`,
            invoice_number: invNum
          },
          error: null
        };
      }

      if (fnName === "fulfill_resource_purchase") {
        const { p_resource_id, p_user_id, p_amount, p_currency, p_order_id, p_payment_id, p_customer_name, p_customer_email, p_customer_phone } = args;
        const existingPay = state.payments.find((p) => p.razorpay_payment_id === p_payment_id);
        if (existingPay) {
          return {
            data: {
              success: true,
              already_fulfilled: true,
              payment_id: existingPay.id,
              invoice_number: existingPay.invoice_number
            },
            error: null
          };
        }
        invoiceCounter++;
        const invNum = `DM/26-27/${invoiceCounter}`;
        const payId = crypto.randomUUID();
        state.payments.push({
          id: payId,
          user_id: p_user_id,
          amount: p_amount,
          currency: p_currency || "INR",
          status: "captured",
          invoice_number: invNum,
          item_type: "resource",
          item_id: p_resource_id,
          razorpay_order_id: p_order_id,
          razorpay_payment_id: p_payment_id
        });
        state.resource_purchases.push({
          id: crypto.randomUUID(),
          user_id: p_user_id,
          resource_id: p_resource_id,
          amount: p_amount,
          currency: p_currency || "INR",
          status: "active",
          invoice_number: invNum,
          razorpay_order_id: p_order_id,
          razorpay_payment_id: p_payment_id,
          customer_name: p_customer_name,
          customer_email: p_customer_email,
          customer_phone: p_customer_phone
        });
        const res = state.resources.find((r) => r.id === p_resource_id);
        if (res) res.download_count++;
        return {
          data: {
            success: true,
            already_fulfilled: false,
            payment_id: payId,
            invoice_number: invNum
          },
          error: null
        };
      }

      if (fnName === "record_credit_note_with_limit") {
        const { p_payment_id, p_refund_id, p_amount } = args;
        const pay = state.payments.find((p) => p.id === p_payment_id || p.razorpay_payment_id === p_payment_id);
        if (!pay) {
          return { data: null, error: { message: "Payment not found", code: "P0001" } };
        }
        creditNoteCounter++;
        const cnNum = `DM-CN/26-27/${creditNoteCounter}`;
        state.credit_notes.push({
          credit_note_number: cnNum,
          payment_id: pay.id,
          refund_id: p_refund_id,
          amount: p_amount,
          currency: pay.currency
        });
        pay.status = "refunded";
        pay.credit_note_number = cnNum;
        return {
          data: {
            credit_note_number: cnNum,
            is_partial: false,
            remaining_balance: 0.00
          },
          error: null
        };
      }

      if (fnName === "increment_resource_downloads") {
        const { resource_id } = args;
        const res = state.resources.find((r) => r.id === resource_id);
        if (res) res.download_count++;
        return { data: { success: true }, error: null };
      }

      if (fnName === "get_course_lesson_playback") {
        const { p_course_id, p_lesson_id } = args;
        const enr = state.course_enrollments.find(
          (e) => e.course_id === p_course_id && e.user_id === SEED_IDS.STUDENT_USER_ID && e.status === "active"
        );
        const course = state.courses.find((c) => c.id === p_course_id);
        const lesson = course?.curriculum?.flatMap((m: any) => m.lessons)?.find((l: any) => l.id === p_lesson_id);
        const isPreview = Boolean(lesson?.free_preview);
        const isEnrolled = Boolean(enr);
        const authorized = isEnrolled || isPreview;
        return {
          data: {
            authorized,
            is_enrolled: isEnrolled,
            is_preview: isPreview,
            provider: "mux",
            asset_id: `asset_${p_lesson_id}`,
            playback_type: "hls",
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            error: authorized ? null : "Enrollment required to access this lesson."
          },
          error: null
        };
      }

      return { data: null, error: { message: `Unknown RPC function: ${fnName}` } };
    }
  };

  // Wire mocks to server singletons and client singleton instance
  setMockRazorpayClient(mockRazorpay);
  setMockSupabaseServerClient(mockSupabase);
  (supabase as any).from = mockSupabase.from;
  (supabase as any).auth = mockSupabase.auth;
  (supabase as any).rpc = mockSupabase.rpc;
  (supabase as any).storage = mockSupabase.storage;

  // Set up Express application matching production server.ts
  const app = express();
  app.post(
    "/api/payments/webhook",
    express.raw({ type: "*/*" }),
    (req, res) => handleRazorpayWebhook(req, res)
  );
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        if (buf && buf.length) {
          req.rawBody = buf;
        }
      }
    })
  );
  app.use(express.urlencoded({ extended: true }));
  app.use("/api/payments", paymentRoutes);
  app.use("/api/auth", authRoutes);
  app.use("/api/web-enquiries", webEnquiryRoutes);
  app.use("/api/growth-audit", growthAuditRoutes);

  // Intercept relative /api/... fetch calls in Node test runner and forward to in-memory Express app
  const baseFetch = (globalThis as any).__baseNodeFetch || globalThis.fetch;
  (globalThis as any).__baseNodeFetch = baseFetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const urlStr = typeof input === "string" ? input : input?.url || String(input);
    if (urlStr.startsWith("/api/")) {
      const method = (init?.method || "GET").toUpperCase();
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === "object") {
        for (const [k, v] of Object.entries(init.headers)) {
          if (typeof v === "string") headers[k] = v;
        }
      }
      let parsedBody: any = undefined;
      if (typeof init?.body === "string") {
        try {
          parsedBody = JSON.parse(init.body);
        } catch {
          parsedBody = init.body;
        }
      }
      const res = await makeRequest(app, method, urlStr, { headers, body: parsedBody });
      return new Response(res.raw, {
        status: res.status,
        headers: { "content-type": String(res.headers["content-type"] || "application/json") }
      });
    }
    return baseFetch(input, init);
  }) as any;

  return {
    app,
    state,
    mockRazorpay,
    razorpayOrders,
    razorpayPayments,
    mockSupabase
  };
}

export async function makeRequest(
  app: express.Express,
  method: string,
  urlPath: string,
  options: {
    headers?: Record<string, string>;
    body?: any;
    rawBody?: string;
  } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any; raw: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as any).port;
      const headers: Record<string, string> = { ...options.headers };
      let payload = "";

      if (options.rawBody !== undefined) {
        payload = options.rawBody;
        if (!headers["Content-Type"] && !headers["content-type"]) {
          headers["Content-Type"] = "application/json";
        }
      } else if (options.body !== undefined) {
        payload = JSON.stringify(options.body);
        headers["Content-Type"] = "application/json";
      }

      if (payload) {
        headers["Content-Length"] = Buffer.byteLength(payload).toString();
      }

      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method,
          path: urlPath,
          headers
        },
        (res) => {
          let chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            server.close();
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed = null;
            try {
              parsed = JSON.parse(raw);
            } catch {
              parsed = raw;
            }
            resolve({
              status: res.statusCode || 500,
              headers: res.headers,
              body: parsed,
              raw
            });
          });
        }
      );

      req.on("error", (err) => {
        server.close();
        reject(err);
      });

      if (payload) {
        req.write(payload);
      }
      req.end();
    });
  });
}
