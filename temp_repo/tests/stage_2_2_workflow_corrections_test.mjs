import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  generateConsultationIcsBuffer,
  parseIstBookingDateTimeToUtc,
  isValidProvisionedMeetUrl
} from "../server/calendarService.js";
import {
  buildConsultationConfirmationEmailHtml,
  buildConsultationMeetingLinkEmailHtml
} from "../server/mailerService.js";

console.log("=== STAGE 2.2 OFFLINE STATIC & UNIT VERIFICATION ===");

// 1. Verify Fix 1: Client-side booking creation disabled in bookingService.ts and AppContext.tsx
const bookingServiceSource = fs.readFileSync(
  path.resolve("src/services/bookingService.ts"),
  "utf-8"
);
assert.ok(
  bookingServiceSource.includes("CLIENT_BOOKING_CREATION_DISABLED"),
  "bookingService.insertBooking must fail closed with CLIENT_BOOKING_CREATION_DISABLED"
);
assert.ok(
  !bookingServiceSource.includes(".from('bookings')\n        .insert("),
  "bookingService.ts must not contain direct browser supabase.from('bookings').insert(...)"
);

const appContextSource = fs.readFileSync(
  path.resolve("src/context/AppContext.tsx"),
  "utf-8"
);
assert.ok(
  appContextSource.includes(
    "Direct client-side booking creation is disabled. Bookings must be created via verified server-side payment fulfillment."
  ),
  "AppContext.createBooking must fail closed"
);

// 2. Verify Fix 2: Consultation price parity in ConsultationPage.tsx (₹499.00 + ₹89.82 = ₹588.82)
const consultationPageSource = fs.readFileSync(
  path.resolve("src/pages/ConsultationPage.tsx"),
  "utf-8"
);
assert.ok(
  !consultationPageSource.includes("createBooking,"),
  "ConsultationPage.tsx must not destructure createBooking"
);
assert.ok(
  !consultationPageSource.includes("Math.round(basePrice + gstAmount)"),
  "ConsultationPage.tsx must not use Math.round(basePrice + gstAmount)"
);
assert.ok(
  consultationPageSource.includes("const totalAmount = Number((basePrice + gstAmount).toFixed(2))"),
  "ConsultationPage.tsx must compute exact two-decimal totalAmount (588.82)"
);

// 3. Verify Fix 3: Individual paid-resource checkout, delivery & strict bundle inheritance
assert.ok(
  appContextSource.includes("BUNDLE_CHILD_IDENTIFIERS") &&
    appContextSource.includes("Boolean(isBundlePurchase && isTargetBundleOrBundleChild)"),
  "AppContext.hasPurchasedResource must restrict bundle inheritance strictly to the bundle and 4 child items"
);

const resourceServiceSource = fs.readFileSync(
  path.resolve("src/services/resourceService.ts"),
  "utf-8"
);
assert.ok(
  resourceServiceSource.includes("fetch('/api/payments/get-resource-download-url'"),
  "resourceService.deliverResource must invoke POST /api/payments/get-resource-download-url for paid resources"
);

// 4. Verify Fix 4: Pending meeting links in customer emails
const pendingEmailHtml = buildConsultationConfirmationEmailHtml({
  customerName: "Rohan Mehta",
  bookingCode: "DM-2026-8841",
  bookingDate: "2026-12-20",
  bookingTime: "15:00",
  durationMinutes: 30,
  meetUrl: "PENDING_CALENDAR_PROVISIONING",
  primaryChallenge: "Scaling Meta Ads ROAS",
  amount: "588.82",
  currency: "INR",
  paymentId: "pay_test_12345"
});
assert.ok(
  !pendingEmailHtml.includes('href="PENDING_CALENDAR_PROVISIONING"'),
  "Email HTML must never render href=\"PENDING_CALENDAR_PROVISIONING\""
);
assert.ok(
  !pendingEmailHtml.includes("PENDING_CALENDAR_PROVISIONING"),
  "Email HTML must never expose raw PENDING_CALENDAR_PROVISIONING sentinel"
);
assert.ok(
  pendingEmailHtml.includes("Meeting Link Pending Provisioning"),
  "Email HTML must render Meeting Link Pending Provisioning notice when meetUrl is pending"
);

const provisionedEmailHtml = buildConsultationConfirmationEmailHtml({
  customerName: "Rohan Mehta",
  bookingCode: "DM-2026-8841",
  bookingDate: "2026-12-20",
  bookingTime: "15:00",
  durationMinutes: 30,
  meetUrl: "https://meet.google.com/abc-defg-hij",
  primaryChallenge: "Scaling Meta Ads ROAS",
  amount: "588.82",
  currency: "INR",
  paymentId: "pay_test_12345"
});
assert.ok(
  provisionedEmailHtml.includes('href="https://meet.google.com/abc-defg-hij"'),
  "Email HTML must render valid Google Meet URL when provisioned"
);

// 5. Verify Fix 5: .ics calendar invite contract (IST-to-UTC, real attendee, stable UID, fail-safe)
const parsedUtc = parseIstBookingDateTimeToUtc("2026-12-20", "15:00");
assert.equal(
  parsedUtc.startDate.toISOString(),
  "2026-12-20T09:30:00.000Z",
  "15:00 IST on 2026-12-20 must convert to 09:30:00 UTC"
);

const icsBufferPending = generateConsultationIcsBuffer({
  bookingCode: "DM-2026-8841",
  bookingDate: "2026-12-20",
  bookingTime: "15:00",
  durationMinutes: 30,
  customerName: "Rohan Mehta",
  customerEmail: "rohan@company.in",
  meetUrl: "PENDING_CALENDAR_PROVISIONING",
  primaryChallenge: "Scaling Meta Ads ROAS"
});
const icsTextPending = icsBufferPending.toString("utf-8");
assert.ok(
  icsTextPending.includes("UID:consultation-DM-2026-8841@digitalmuid.com"),
  ".ics must use bookingCode as stable UID"
);
assert.ok(
  icsTextPending.includes("DTSTART:20261220T093000Z"),
  ".ics DTSTART must equal exact UTC conversion of IST slot"
);
assert.ok(
  icsTextPending.includes("DTEND:20261220T100000Z"),
  ".ics DTEND must respect durationMinutes (30 mins)"
);
assert.ok(
  icsTextPending.includes("mailto:rohan@company.in") &&
    !icsTextPending.includes("client@example.com"),
  ".ics ATTENDEE must use customer's real email and never client@example.com"
);
assert.ok(
  !icsTextPending.includes("PENDING_CALENDAR_PROVISIONING"),
  ".ics must never include raw PENDING_CALENDAR_PROVISIONING sentinel"
);

// Verify fail-safe when date/time or email is missing
assert.throws(
  () =>
    generateConsultationIcsBuffer({
      bookingCode: "DM-2026-8841",
      customerEmail: "rohan@company.in"
    }),
  /Missing booking schedule/,
  "generateConsultationIcsBuffer must throw when bookingDate/bookingTime and startIso are missing"
);
assert.throws(
  () =>
    generateConsultationIcsBuffer({
      bookingCode: "DM-2026-8841",
      bookingDate: "2026-12-20",
      bookingTime: "15:00",
      customerEmail: "client@example.com"
    }),
  /Valid customerEmail\/attendeeEmail is required/,
  "generateConsultationIcsBuffer must reject placeholder client@example.com"
);

// 6. Verify Fix 6 & 7: Meeting URL validation and admin provisioning email builder
assert.equal(isValidProvisionedMeetUrl("PENDING_CALENDAR_PROVISIONING"), false);
assert.equal(isValidProvisionedMeetUrl(""), false);
assert.equal(isValidProvisionedMeetUrl("https://meet.google.com/new"), false);
assert.equal(isValidProvisionedMeetUrl("http://meet.google.com/abc-defg-hij"), false);
assert.equal(isValidProvisionedMeetUrl("https://evil.example.com/abc-defg-hij"), false);
assert.equal(isValidProvisionedMeetUrl("https://meet.google.com/abc-defg-hij"), true);

const meetReadyHtml = buildConsultationMeetingLinkEmailHtml({
  customerName: "Rohan Mehta",
  bookingCode: "DM-2026-8841",
  bookingDate: "2026-12-20",
  bookingTime: "15:00",
  durationMinutes: 30,
  meetUrl: "https://meet.google.com/abc-defg-hij",
  primaryChallenge: "Scaling Meta Ads ROAS"
});
assert.ok(
  meetReadyHtml.includes('href="https://meet.google.com/abc-defg-hij"'),
  "Provisioned meeting link email must include valid Google Meet room link"
);

// ============================================================================
// STAGE 2.4 CRITICAL WORKFLOW DEFECT CORRECTIONS (16 REQUIRED TEST CASES)
// ============================================================================
import express from "express";
import http from "node:http";
import paymentRoutes, {
  AUTHORITATIVE_PAID_RESOURCES,
  getAuthoritativeResourcePricing,
  isValidBookingDateString,
  isValidBookingIdentifier,
  verifyBookingPaymentAuthoritative,
  resetPaymentRateLimits
} from "../server/paymentRoutes.js";
import {
  setMockSupabaseServerClient
} from "../server/supabaseServer.js";
import {
  acquireEmailDispatchClaim,
  releaseEmailDispatchClaim,
  resetEmailDedupCache,
  sendConsultationConfirmationEmail,
  sendConsultationMeetingLinkEmail
} from "../server/mailerService.js";

console.log("=== STAGE 2.4 OFFLINE STATIC & UNIT VERIFICATION ===");

// Test 1: Proposed migration SQL uses exact 7-argument fulfill_consultation_payment signature
const migration1Sql = fs.readFileSync(
  path.resolve("supabase/migrations/20261207000001_lock_down_bookings_client_writes.sql"),
  "utf-8"
);
assert.ok(
  migration1Sql.includes(
    "public.fulfill_consultation_payment(UUID, TEXT, TEXT, NUMERIC, TEXT, JSONB, UUID)"
  ),
  "Migration 20261207000001 must use exact 7-argument signature (UUID, TEXT, TEXT, NUMERIC, TEXT, JSONB, UUID)"
);
assert.ok(
  !migration1Sql.includes(
    "public.fulfill_consultation_payment(UUID, TEXT, TEXT, NUMERIC, TEXT, JSONB);"
  ),
  "Migration 20261207000001 must never reference non-existent 6-argument signature"
);

// Test 2: Proposed migration SQL drops actual policy "Public Insert Bookings" and revokes anon/authenticated writes
assert.ok(
  migration1Sql.includes('DROP POLICY IF EXISTS "Public Insert Bookings" ON public.bookings;'),
  'Migration 20261207000001 must drop actual policy "Public Insert Bookings"'
);
assert.ok(
  migration1Sql.includes("REVOKE INSERT, UPDATE, DELETE ON TABLE public.bookings FROM PUBLIC;") &&
    migration1Sql.includes("REVOKE INSERT, UPDATE, DELETE ON TABLE public.bookings FROM anon;") &&
    migration1Sql.includes("REVOKE INSERT, UPDATE, DELETE ON TABLE public.bookings FROM authenticated;") &&
    migration1Sql.includes("REVOKE ALL ON TABLE public.bookings FROM anon;"),
  "Migration 20261207000001 must revoke direct client writes and revoke all on bookings from anon"
);

// Test 3: Meeting-link column contract works consistently across RPC fulfillment, admin provisioning, booking mapping, confirmation UI, and email/ICS generation
assert.ok(
  migration1Sql.includes("trg_bookings_sync_meeting_link") &&
    migration1Sql.includes("ADD COLUMN IF NOT EXISTS meeting_link TEXT") &&
    migration1Sql.includes("ADD COLUMN IF NOT EXISTS meet_url TEXT"),
  "Migration 20261207000001 must synchronize meeting_link and meet_url via BEFORE INSERT OR UPDATE trigger"
);
assert.ok(
  bookingServiceSource.includes("export const resolveCanonicalMeetingLink = (row: any): string =>"),
  "bookingService.ts must export resolveCanonicalMeetingLink reading both meeting_link and meet_url"
);
const confirmationPageSource = fs.readFileSync(
  path.resolve("src/pages/ConsultationConfirmationPage.tsx"),
  "utf-8"
);
assert.ok(
  confirmationPageSource.includes("resolveCanonicalMeetingLink(currentBooking)"),
  "ConsultationConfirmationPage.tsx must use resolveCanonicalMeetingLink(currentBooking)"
);

// Helper for Express route tests
async function callRoute(app, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      const reqHeaders = { ...headers };
      let payload = "";
      if (body !== undefined) {
        payload = JSON.stringify(body);
        reqHeaders["content-type"] = "application/json";
        reqHeaders["content-length"] = String(Buffer.byteLength(payload));
      }
      const req = http.request(
        { host: "127.0.0.1", port, method, path: urlPath, headers: reqHeaders },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            server.close();
            const raw = Buffer.concat(chunks).toString("utf-8");
            let parsed = raw;
            try {
              parsed = JSON.parse(raw);
            } catch {}
            resolve({ status: res.statusCode, body: parsed, raw });
          });
        }
      );
      req.on("error", (e) => {
        server.close();
        reject(e);
      });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

// Build mock state & Supabase server client for route testing
const mockDbState = {
  bookings: [
    {
      id: "bk_paid_valid_001",
      booking_code: "DM-2026-9001",
      customer_name: "Priya Kapoor",
      customer_email: "priya.pii@secret-client.in",
      customer_phone: "+919876543210",
      booking_date: "2026-12-22",
      booking_time: "14:00",
      duration_minutes: 30,
      status: "confirmed",
      payment_status: "paid",
      payment_id: "pay_valid_consult_001",
      razorpay_order_id: "order_valid_consult_001",
      total_amount: 588.82,
      meeting_link: "PENDING_CALENDAR_PROVISIONING",
      meet_url: "PENDING_CALENDAR_PROVISIONING"
    },
    {
      id: "bk_fake_unverified_002",
      booking_code: "DM-2026-9002",
      customer_name: "Unverified Caller",
      customer_email: "unverified@test.in",
      booking_date: "2026-12-22",
      booking_time: "16:00",
      duration_minutes: 30,
      status: "confirmed",
      payment_status: "paid", // Spoofed on bookings table without a real row in public.payments!
      payment_id: "pay_nonexistent_spoofed_999",
      total_amount: 588.82,
      meeting_link: "PENDING_CALENDAR_PROVISIONING",
      meet_url: "PENDING_CALENDAR_PROVISIONING"
    },
    {
      id: "bk_refunded_003",
      booking_code: "DM-2026-9003",
      customer_name: "Refunded Client",
      customer_email: "refunded@test.in",
      booking_date: "2026-12-23",
      booking_time: "11:00",
      duration_minutes: 30,
      status: "cancelled",
      payment_status: "paid",
      payment_id: "pay_refunded_consult_003",
      total_amount: 588.82,
      meeting_link: "PENDING_CALENDAR_PROVISIONING",
      meet_url: "PENDING_CALENDAR_PROVISIONING"
    }
  ],
  payments: [
    {
      id: "11111111-2222-4333-8444-555555555555",
      razorpay_payment_id: "pay_valid_consult_001",
      razorpay_order_id: "order_valid_consult_001",
      item_type: "consultation",
      amount: 588.82,
      currency: "INR",
      status: "captured"
    },
    {
      id: "22222222-3333-4444-8555-666666666666",
      razorpay_payment_id: "pay_refunded_consult_003",
      razorpay_order_id: "order_refunded_consult_003",
      item_type: "consultation",
      amount: 588.82,
      currency: "INR",
      status: "refunded"
    }
  ],
  credit_notes: [],
  email_logs: []
};

function createTestMockSupabase() {
  return {
    auth: {
      async getUser(token) {
        if (token === "valid_admin_jwt") {
          return {
            data: {
              user: {
                id: "00000000-0000-4000-8000-000000000001",
                email: "admin@digitalmuid.in",
                app_metadata: { role: "admin" },
                user_metadata: { role: "admin" }
              }
            },
            error: null
          };
        }
        return { data: { user: null }, error: { message: "Invalid token" } };
      }
    },
    from(table) {
      let rows = mockDbState[table] || [];
      const filters = [];
      let op = "select";
      let updatePayload = null;
      let upsertPayload = null;

      const builder = {
        select() {
          return builder;
        },
        eq(col, val) {
          filters.push((r) => r[col] === val);
          return builder;
        },
        in(col, vals) {
          filters.push((r) => vals.includes(r[col]));
          return builder;
        },
        limit() {
          return builder;
        },
        update(payload) {
          op = "update";
          updatePayload = payload;
          return builder;
        },
        delete() {
          op = "delete";
          return builder;
        },
        upsert(payload) {
          op = "upsert";
          upsertPayload = payload;
          const existingIdx = mockDbState[table].findIndex(
            (r) =>
              r.payment_id === payload.payment_id &&
              r.template_type === payload.template_type
          );
          if (existingIdx >= 0) {
            mockDbState[table][existingIdx] = {
              ...mockDbState[table][existingIdx],
              ...payload
            };
          } else {
            mockDbState[table].push({ id: `row_${Date.now()}`, ...payload });
          }
          return Promise.resolve({ data: [payload], error: null });
        },
        maybeSingle() {
          const matched = rows.filter((r) => filters.every((f) => f(r)));
          if (op === "update" && matched[0]) {
            Object.assign(matched[0], updatePayload);
          }
          return Promise.resolve({ data: matched[0] || null, error: null });
        },
        then(resolve, reject) {
          const matched = rows.filter((r) => filters.every((f) => f(r)));
          if (op === "delete") {
            mockDbState[table] = rows.filter((r) => !filters.every((f) => f(r)));
            return Promise.resolve({ data: matched, error: null }).then(resolve, reject);
          }
          return Promise.resolve({ data: matched, error: null }).then(resolve, reject);
        }
      };
      return builder;
    },
    rpc(fnName, args) {
      if (fnName === "claim_email_dispatch_lease") {
        const existing = mockDbState.email_logs.find(
          (r) =>
            r.payment_id === args.p_payment_id &&
            r.template_type === args.p_template_type
        );
        if (existing && existing.status === "sent") {
          return Promise.resolve({
            data: { claimed: false, status: "sent", reason: "ALREADY_SENT" },
            error: null
          });
        }
        return Promise.resolve({
          data: { claimed: true, status: "pending", claim_token: args.p_claim_token },
          error: null
        });
      }
      return Promise.resolve({ data: null, error: null });
    }
  };
}

setMockSupabaseServerClient(createTestMockSupabase());

const testApp = express();
testApp.use(express.json());
testApp.use("/api/payments", paymentRoutes);
resetPaymentRateLimits();

// Test 4: Slot availability endpoint returns only occupied slots and never leaks PII
const slotRes = await callRoute(
  testApp,
  "GET",
  "/api/payments/consultation-slot-availability?date=2026-12-22"
);
assert.equal(slotRes.status, 200, "Slot availability endpoint must return HTTP 200 for valid YYYY-MM-DD date");
assert.equal(slotRes.body.success, true);
assert.equal(slotRes.body.date, "2026-12-22");
assert.ok(Array.isArray(slotRes.body.occupiedSlots), "occupiedSlots must be an array");
assert.ok(
  !slotRes.raw.includes("Priya Kapoor") &&
    !slotRes.raw.includes("priya.pii@secret-client.in") &&
    !slotRes.raw.includes("+919876543210") &&
    !slotRes.raw.includes("pay_valid_consult_001") &&
    !slotRes.raw.includes("DM-2026-9001"),
  "Slot availability response must NEVER leak customer name, email, phone, payment_id, or booking_code"
);
assert.deepEqual(Object.keys(slotRes.body.occupiedSlots[0]).sort(), ["durationMinutes", "status", "time"]);

const invalidDateSlotRes = await callRoute(
  testApp,
  "GET",
  "/api/payments/consultation-slot-availability?date=2026-02-30"
);
assert.equal(invalidDateSlotRes.status, 400, "Non-existent calendar date 2026-02-30 must return HTTP 400");
assert.equal(invalidDateSlotRes.body.code, "INVALID_BOOKING_DATE");

// Test 5: ConsultationPage uses live server slot availability and fails closed on availability errors
assert.ok(
  consultationPageSource.includes("bookingService.fetchBookingsByDate(selectedDate)") &&
    consultationPageSource.includes("if (!selectedDate || isLoadingSlots || slotAvailabilityError) return [];"),
  "ConsultationPage.tsx must fetch live server slot availability and fail closed (return []) on availability error"
);
assert.ok(
  bookingServiceSource.includes("/api/payments/consultation-slot-availability?date="),
  "bookingService.fetchBookingsByDate must call GET /api/payments/consultation-slot-availability"
);

// Test 6 & Test 7: Resource prices match across frontend and backend for all five paid resource IDs
const expectedCanonicalResourcePrices = [
  { id: "2d50e5e3-711d-4461-a70d-0ed54dd29f17", rupees: 299, paise: 29900 },
  { id: "27ef2c04-4d4a-4dbe-a702-d4013b2542b9", rupees: 129, paise: 12900 },
  { id: "fafe5ffc-3323-4761-9d22-50a2588f6326", rupees: 79, paise: 7900 },
  { id: "004d374c-d872-4bfe-bf54-8083504e9174", rupees: 79, paise: 7900 },
  { id: "6867ecdd-2797-40f0-bdc8-ead20600ac6c", rupees: 79, paise: 7900 }
];
for (const item of expectedCanonicalResourcePrices) {
  const authEntry = AUTHORITATIVE_PAID_RESOURCES[item.id];
  assert.ok(authEntry, `AUTHORITATIVE_PAID_RESOURCES must contain ${item.id}`);
  assert.equal(authEntry.price, item.rupees, `Resource ${item.id} must be ₹${item.rupees}`);
  assert.equal(Math.round(authEntry.price * 100), item.paise, `Resource ${item.id} must be ${item.paise} paise`);
  const resolved = getAuthoritativeResourcePricing(item.id, {
    id: item.id,
    status: "published",
    access_type: "paid",
    price: item.rupees,
    currency: "INR"
  });
  assert.equal(resolved.price, item.rupees);
}
assert.ok(
  resourceServiceSource.includes("id: '27ef2c04-4d4a-4dbe-a702-d4013b2542b9'") &&
    resourceServiceSource.includes("price: 129,") &&
    !resourceServiceSource.includes("price: 99,"),
  "src/services/resourceService.ts must use canonical ₹129 and ₹79 prices and contain zero stale ₹99 prices"
);

// Test 8: BundleAccessPage and ResourcesPage do not call undefined or legacy purchaseResource()
const bundleAccessPageSource = fs.readFileSync(
  path.resolve("src/pages/BundleAccessPage.tsx"),
  "utf-8"
);
const resourcesPageSource = fs.readFileSync(
  path.resolve("src/pages/ResourcesPage.tsx"),
  "utf-8"
);
assert.ok(
  !bundleAccessPageSource.includes("purchaseResource("),
  "BundleAccessPage.tsx must never call undefined purchaseResource(...)"
);
assert.ok(
  !resourcesPageSource.includes("purchaseResource("),
  "ResourcesPage.tsx must never call legacy client-side purchaseResource(...) after verifyResourcePayment"
);
assert.ok(
  bundleAccessPageSource.includes("refreshStudentResourcePurchases") &&
    resourcesPageSource.includes("refreshStudentResourcePurchases"),
  "Both BundleAccessPage.tsx and ResourcesPage.tsx must refresh resource ownership from authoritative server state"
);

// Test 9: Admin meeting-link provisioning rejects bookings without an authoritative captured payment in public.payments
const spoofedProvisionRes = await callRoute(
  testApp,
  "POST",
  "/api/payments/admin/provision-booking-meeting-link",
  {
    headers: { authorization: "Bearer valid_admin_jwt" },
    body: {
      bookingId: "bk_fake_unverified_002",
      meetUrl: "https://meet.google.com/abc-defg-hij"
    }
  }
);
assert.equal(
  spoofedProvisionRes.status,
  400,
  "Admin provision must reject booking whose payment_id is missing from public.payments even if bookings.payment_status='paid'"
);
assert.equal(spoofedProvisionRes.body.code, "UNVERIFIED_BOOKING_PAYMENT");

const refundedProvisionRes = await callRoute(
  testApp,
  "POST",
  "/api/payments/admin/provision-booking-meeting-link",
  {
    headers: { authorization: "Bearer valid_admin_jwt" },
    body: {
      bookingId: "bk_refunded_003",
      meetUrl: "https://meet.google.com/abc-defg-hij"
    }
  }
);
assert.equal(refundedProvisionRes.status, 400);

// Valid captured payment in public.payments succeeds and updates both meeting_link and meet_url
const validProvisionRes = await callRoute(
  testApp,
  "POST",
  "/api/payments/admin/provision-booking-meeting-link",
  {
    headers: { authorization: "Bearer valid_admin_jwt" },
    body: {
      bookingId: "bk_paid_valid_001",
      meetUrl: "https://meet.google.com/abc-defg-hij"
    }
  }
);
assert.equal(validProvisionRes.status, 200, "Admin provision must succeed for booking backed by captured payment in public.payments");
assert.equal(validProvisionRes.body.booking.meeting_link, "https://meet.google.com/abc-defg-hij");
assert.equal(validProvisionRes.body.booking.meet_url, "https://meet.google.com/abc-defg-hij");

// Test 10: Admin booking delete is rejected for paid bookings
const deletePaidBookingRes = await callRoute(
  testApp,
  "POST",
  "/api/payments/admin/update-booking",
  {
    headers: { authorization: "Bearer valid_admin_jwt" },
    body: {
      bookingId: "bk_paid_valid_001",
      action: "delete"
    }
  }
);
assert.equal(
  deletePaidBookingRes.status,
  409,
  "Deleting a paid booking must be blocked with HTTP 409 PAID_BOOKING_DELETE_FORBIDDEN"
);
assert.equal(deletePaidBookingRes.body.code, "PAID_BOOKING_DELETE_FORBIDDEN");

// Test 11: Admin booking update rejects unallowed fields and invalid status transitions
const forbiddenFieldRes = await callRoute(
  testApp,
  "POST",
  "/api/payments/admin/update-booking",
  {
    headers: { authorization: "Bearer valid_admin_jwt" },
    body: {
      bookingId: "bk_paid_valid_001",
      action: "update",
      updates: {
        payment_status: "paid",
        total_amount: 0
      }
    }
  }
);
assert.equal(forbiddenFieldRes.status, 400);
assert.equal(forbiddenFieldRes.body.code, "FORBIDDEN_BOOKING_UPDATE_FIELDS");

const reactivateRefundedRes = await callRoute(
  testApp,
  "POST",
  "/api/payments/admin/update-booking",
  {
    headers: { authorization: "Bearer valid_admin_jwt" },
    body: {
      bookingId: "bk_refunded_003",
      action: "update",
      updates: {
        status: "confirmed"
      }
    }
  }
);
assert.equal(reactivateRefundedRes.status, 400);
assert.equal(reactivateRefundedRes.body.code, "REFUNDED_BOOKING_REACTIVATION_FORBIDDEN");

// Test 12: Meet URL validator accepts valid Google Meet codes and rejects query strings, fragments, credentials, ports, /new, and arbitrary paths
assert.equal(isValidProvisionedMeetUrl("https://meet.google.com/abc-defg-hij"), true);
assert.equal(isValidProvisionedMeetUrl("https://meet.google.com/xyz-pqrs-tuv"), true);
assert.equal(isValidProvisionedMeetUrl("https://meet.google.com/xyz-pqrs-tuv/"), false);
assert.equal(isValidProvisionedMeetUrl("https://meet.google.com/abc-defg-hij?authuser=0"), false);
assert.equal(isValidProvisionedMeetUrl("https://meet.google.com/abc-defg-hij#frag"), false);
assert.equal(isValidProvisionedMeetUrl("https://user:pass@meet.google.com/abc-defg-hij"), false);
assert.equal(isValidProvisionedMeetUrl("https://meet.google.com:8443/abc-defg-hij"), false);
assert.equal(isValidProvisionedMeetUrl("https://meet.google.com/new"), false);
assert.equal(isValidProvisionedMeetUrl("https://meet.google.com/randompath123"), false);
assert.equal(isValidProvisionedMeetUrl("https://meet.google.com/abc-defg-hij/extra"), false);

// Test 13: Calendar date parser rejects impossible dates such as 2026-02-30 and 2026-13-45
assert.equal(isValidBookingDateString("2026-12-20"), true);
assert.equal(isValidBookingDateString("2026-02-30"), false);
assert.equal(isValidBookingDateString("2026-13-45"), false);
assert.throws(
  () => parseIstBookingDateTimeToUtc("2026-02-30", "15:00"),
  /Invalid (calendar )?bookingDate/,
  "parseIstBookingDateTimeToUtc must reject impossible date 2026-02-30"
);
assert.throws(
  () => parseIstBookingDateTimeToUtc("2026-13-45", "15:00"),
  /Out-of-range bookingDate/,
  "parseIstBookingDateTimeToUtc must reject impossible date 2026-13-45"
);

// Test 14: Email deduplication prevents concurrent duplicate sends and allows retry after failed send
resetEmailDedupCache();
const [claimA, claimB] = await Promise.all([
  acquireEmailDispatchClaim("pay_concurrent_test_01", "consultation_confirmation", {
    recipientEmail: "client@company.in"
  }),
  acquireEmailDispatchClaim("pay_concurrent_test_01", "consultation_confirmation", {
    recipientEmail: "client@company.in"
  })
]);
assert.equal(
  Number(claimA.acquired) + Number(claimB.acquired),
  1,
  "Exactly one of two concurrent acquireEmailDispatchClaim calls for the same (paymentId, templateType) must succeed"
);
releaseEmailDispatchClaim("pay_concurrent_test_01", "consultation_confirmation");
const retryClaimAfterRelease = await acquireEmailDispatchClaim(
  "pay_concurrent_test_01",
  "consultation_confirmation",
  { recipientEmail: "client@company.in" }
);
assert.equal(
  retryClaimAfterRelease.acquired,
  true,
  "After a failed/released send before 'sent' status is recorded, retry claim must be allowed"
);
releaseEmailDispatchClaim("pay_concurrent_test_01", "consultation_confirmation");

// Test 15: Proposed email_logs migration defines exact required columns and constraints
const migration2Sql = fs.readFileSync(
  path.resolve("supabase/migrations/20261207000002_create_email_logs_and_atomic_dispatch_lease.sql"),
  "utf-8"
);
for (const requiredToken of [
  "CREATE TABLE IF NOT EXISTS public.email_logs",
  "payment_id TEXT",
  "order_id TEXT",
  "recipient_email TEXT NOT NULL",
  "template_type TEXT NOT NULL",
  "status TEXT NOT NULL",
  "provider TEXT NOT NULL DEFAULT 'resend'",
  "provider_message_id TEXT",
  "error_message TEXT",
  "metadata JSONB NOT NULL DEFAULT '{}'::jsonb",
  "CONSTRAINT uq_email_logs_payment_template UNIQUE (payment_id, template_type)",
  "ALTER TABLE public.email_logs ENABLE ROW LEVEL SECURITY;",
  "public.claim_email_dispatch_lease("
]) {
  assert.ok(
    migration2Sql.includes(requiredToken),
    `Migration 20261207000002 must include: ${requiredToken}`
  );
}

// Test 16: Initial and updated consultation .ics files have identical UID and incremented SEQUENCE (0 -> 1)
const initialIcs = generateConsultationIcsBuffer({
  bookingCode: "DM-2026-8841",
  bookingDate: "2026-12-20",
  bookingTime: "15:00",
  durationMinutes: 30,
  customerName: "Rohan Mehta",
  customerEmail: "rohan@company.in",
  meetUrl: "PENDING_CALENDAR_PROVISIONING",
  primaryChallenge: "Scaling Meta Ads ROAS",
  sequence: 0
}).toString("utf-8");

const updatedIcs = generateConsultationIcsBuffer({
  bookingCode: "DM-2026-8841",
  bookingDate: "2026-12-20",
  bookingTime: "15:00",
  durationMinutes: 30,
  customerName: "Rohan Mehta",
  customerEmail: "rohan@company.in",
  meetUrl: "https://meet.google.com/abc-defg-hij",
  primaryChallenge: "Scaling Meta Ads ROAS",
  sequence: 1
}).toString("utf-8");

assert.ok(
  initialIcs.includes("UID:consultation-DM-2026-8841@digitalmuid.com") &&
    updatedIcs.includes("UID:consultation-DM-2026-8841@digitalmuid.com"),
  "Initial and updated .ics invites must have the exact same UID"
);
assert.ok(
  initialIcs.includes("SEQUENCE:0"),
  "Initial consultation confirmation .ics must include SEQUENCE:0"
);
assert.ok(
  updatedIcs.includes("SEQUENCE:1"),
  "Updated meeting-link consultation .ics must include SEQUENCE:1"
);

console.log("ALL STAGE 2.2 & STAGE 2.4 (16/16) OFFLINE CHECKS PASSED.");

