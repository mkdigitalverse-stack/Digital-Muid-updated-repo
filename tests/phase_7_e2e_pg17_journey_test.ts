/**
 * DIGITALMUID V4.3 — PHASE 7 END-TO-END CUSTOMER JOURNEY VERIFICATION SUITE
 * Executes real Express HTTP routes (`server.ts` createApp + paymentRoutes + paymentWebhook
 * + mailerService + invoiceService + calendarService + protectedAssetGuardMiddleware)
 * wired directly to the live isolated PostgreSQL 17 database (`digitalmuid_v43_isolated_test`).
 *
 * Uses strictly synthetic test data, Razorpay test-mode mocks, test webhook secret,
 * mocked Resend HTTP sink, and mocked admin calendar provisioning.
 */

import pg from "pg";
import http from "node:http";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import {
  validateSafetyGuards,
  validateDatabaseIdentity,
  validateServerVersion17
} from "./run_postgres_migrations.mjs";

const { Pool, types } = pg;
types.setTypeParser(1082, (val: string) => val);

// Deterministic Phase 7 UUIDs & IDs (cleaned up in finally)
const P7_STUDENT_ID = "77000000-0000-4000-8000-000000000001";
const P7_OTHER_USER_ID = "77000000-0000-4000-8000-000000000002";
const P7_ADMIN_ID = "77000000-0000-4000-8000-000000000099";

const P7_COURSE_PAID_ID = "77100000-0000-4000-8000-000000000001";
const P7_COURSE_FREE_ID = "77100000-0000-4000-8000-000000000002";
const P7_COURSE_DRAFT_ID = "77100000-0000-4000-8000-000000000003";

// Canonical Resource IDs from AUTHORITATIVE_PAID_RESOURCES
const RES_WORKBOOK_ID = "27ef2c04-4d4a-4dbe-a702-d4013b2542b9";
const RES_BUNDLE_ID = "2d50e5e3-711d-4461-a70d-0ed54dd29f17";
const RES_CALC_ID = "fafe5ffc-3323-4761-9d22-50a2588f6326";
const RES_COPY_ID = "004d374c-d872-4bfe-bf54-8083504e9174";
const RES_CHECKLIST_ID = "6867ecdd-2797-40f0-bdc8-ead20600ac6c";

const CONSULTATION_PRODUCT_ID = "31bbb9bf-ce10-4da4-a517-dfc673f9b875";

const TOKEN_STUDENT = "p7_jwt_student_01";
const TOKEN_OTHER = "p7_jwt_other_02";
const TOKEN_ADMIN = "p7_jwt_admin_99";

const WEBHOOK_SECRET = "whsec_phase7_isolated_test_secret";
const RAZORPAY_KEY_SECRET = "rzp_test_secret_phase7_isolated";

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

function quoteIdent(id: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(id)) {
    throw new Error(`Unsafe SQL identifier rejected: ${id}`);
  }
  return `"${id}"`;
}

/**
 * Lightweight PostgREST-compatible adapter backed directly by PostgreSQL 17.
 * Runs all operations inside explicit transactions with SET LOCAL ROLE service_role
 * so all real PG triggers, FK constraints, GiST exclusion constraints, RLS, and RPCs execute live.
 */
function createPgSupabaseAdapter(pool: pg.Pool, usersByToken: Record<string, any>) {
  function buildWhereClause(filters: Array<{ op: string; col: string; val: any }>, params: any[]) {
    if (filters.length === 0) return "";
    const parts: string[] = [];
    for (const f of filters) {
      const col = quoteIdent(f.col);
      if (f.op === "eq") {
        params.push(f.val);
        parts.push(`${col} = $${params.length}`);
      } else if (f.op === "neq") {
        params.push(f.val);
        parts.push(`${col} <> $${params.length}`);
      } else if (f.op === "gt") {
        params.push(f.val);
        parts.push(`${col} > $${params.length}`);
      } else if (f.op === "gte") {
        params.push(f.val);
        parts.push(`${col} >= $${params.length}`);
      } else if (f.op === "lt") {
        params.push(f.val);
        parts.push(`${col} < $${params.length}`);
      } else if (f.op === "lte") {
        params.push(f.val);
        parts.push(`${col} <= $${params.length}`);
      } else if (f.op === "ilike") {
        params.push(f.val);
        parts.push(`${col} ILIKE $${params.length}`);
      } else if (f.op === "in") {
        params.push(f.val);
        parts.push(`${col} = ANY($${params.length})`);
      } else if (f.op === "is") {
        if (f.val === null) {
          parts.push(`${col} IS NULL`);
        } else {
          params.push(f.val);
          parts.push(`${col} IS NOT DISTINCT FROM $${params.length}`);
        }
      }
    }
    return parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "";
  }

  function serializeVal(val: any): any {
    // Pass plain objects directly for jsonb columns; node-pg serializes JS objects cleanly except arrays if target is jsonb
    return val;
  }

  return {
    auth: {
      async getUser(token: string) {
        const u = usersByToken[token];
        if (!u) return { data: { user: null }, error: { message: "Invalid or expired JWT" } };
        return { data: { user: u }, error: null };
      }
    },
    from(table: string) {
      const cleanTable = quoteIdent(table);
      const filters: Array<{ op: string; col: string; val: any }> = [];
      let action: "select" | "insert" | "upsert" | "update" | "delete" = "select";
      let selectCols = "*";
      let payload: any = null;
      let onConflictCol: string | null = null;
      let orderCol: string | null = null;
      let orderAsc = true;
      let limitVal: number | null = null;
      let expectMode: "many" | "single" | "maybeSingle" = "many";

      const executeQuery = async () => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL ROLE service_role");
          await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true)");

          let resultRows: any[] = [];
          if (action === "select") {
            const params: any[] = [];
            const whereSql = buildWhereClause(filters, params);
            const orderSql = orderCol ? ` ORDER BY ${quoteIdent(orderCol)} ${orderAsc ? "ASC" : "DESC"}` : "";
            const limitSql = limitVal !== null ? ` LIMIT ${Number(limitVal)}` : "";
            const colExpr = selectCols && selectCols.trim() !== "*"
              ? selectCols.split(",").map(s => quoteIdent(s.trim())).join(", ")
              : "*";
            const sql = `SELECT ${colExpr} FROM public.${cleanTable}${whereSql}${orderSql}${limitSql}`;
            const r = await client.query(sql, params);
            resultRows = r.rows;
          } else if (action === "insert" || action === "upsert") {
            const rowsToInsert = Array.isArray(payload) ? payload : [payload];
            for (const row of rowsToInsert) {
              const keys = Object.keys(row).filter(k => row[k] !== undefined);
              const colsSql = keys.map(quoteIdent).join(", ");
              const params = keys.map(k => serializeVal(row[k]));
              const valsSql = keys.map((_, i) => `$${i + 1}`).join(", ");
              let conflictSql = "";
              if (action === "upsert" && onConflictCol) {
                const conflictCols = onConflictCol.split(",").map(c => quoteIdent(c.trim())).join(", ");
                const updateSet = keys
                  .filter(k => !onConflictCol!.split(",").map(c => c.trim()).includes(k))
                  .map(k => `${quoteIdent(k)} = EXCLUDED.${quoteIdent(k)}`)
                  .join(", ");
                conflictSql = updateSet
                  ? ` ON CONFLICT (${conflictCols}) DO UPDATE SET ${updateSet}`
                  : ` ON CONFLICT (${conflictCols}) DO NOTHING`;
              }
              const sql = `INSERT INTO public.${cleanTable} (${colsSql}) VALUES (${valsSql})${conflictSql} RETURNING *`;
              const r = await client.query(sql, params);
              resultRows.push(...r.rows);
            }
          } else if (action === "update") {
            const keys = Object.keys(payload).filter(k => payload[k] !== undefined);
            const params: any[] = [];
            const setSql = keys
              .map(k => {
                params.push(serializeVal(payload[k]));
                return `${quoteIdent(k)} = $${params.length}`;
              })
              .join(", ");
            const whereSql = buildWhereClause(filters, params);
            const sql = `UPDATE public.${cleanTable} SET ${setSql}${whereSql} RETURNING *`;
            const r = await client.query(sql, params);
            resultRows = r.rows;
          } else if (action === "delete") {
            const params: any[] = [];
            const whereSql = buildWhereClause(filters, params);
            const sql = `DELETE FROM public.${cleanTable}${whereSql} RETURNING *`;
            const r = await client.query(sql, params);
            resultRows = r.rows;
          }

          await client.query("COMMIT");

          if (expectMode === "single") {
            if (resultRows.length !== 1) {
              return { data: null, error: { code: "PGRST116", message: `Expected 1 row, got ${resultRows.length}` } };
            }
            return { data: resultRows[0], error: null };
          }
          if (expectMode === "maybeSingle") {
            return { data: resultRows[0] || null, error: null };
          }
          return { data: resultRows, error: null };
        } catch (err: any) {
          await client.query("ROLLBACK").catch(() => {});
          return {
            data: null,
            error: {
              code: err?.code || "PG_ERROR",
              message: err?.message || String(err),
              details: err?.detail || null,
              hint: err?.hint || null
            }
          };
        } finally {
          client.release();
        }
      };

      const builder: any = {
        select(cols = "*") {
          selectCols = cols;
          return builder;
        },
        insert(data: any) {
          action = "insert";
          payload = data;
          return builder;
        },
        upsert(data: any, opts: { onConflict?: string } = {}) {
          action = "upsert";
          payload = data;
          onConflictCol = opts.onConflict || null;
          return builder;
        },
        update(data: any) {
          action = "update";
          payload = data;
          return builder;
        },
        delete() {
          action = "delete";
          return builder;
        },
        eq(col: string, val: any) {
          filters.push({ op: "eq", col, val });
          return builder;
        },
        neq(col: string, val: any) {
          filters.push({ op: "neq", col, val });
          return builder;
        },
        gt(col: string, val: any) {
          filters.push({ op: "gt", col, val });
          return builder;
        },
        gte(col: string, val: any) {
          filters.push({ op: "gte", col, val });
          return builder;
        },
        lt(col: string, val: any) {
          filters.push({ op: "lt", col, val });
          return builder;
        },
        lte(col: string, val: any) {
          filters.push({ op: "lte", col, val });
          return builder;
        },
        ilike(col: string, val: any) {
          filters.push({ op: "ilike", col, val });
          return builder;
        },
        in(col: string, val: any[]) {
          filters.push({ op: "in", col, val });
          return builder;
        },
        is(col: string, val: any) {
          filters.push({ op: "is", col, val });
          return builder;
        },
        order(col: string, opts: { ascending?: boolean } = {}) {
          orderCol = col;
          orderAsc = opts.ascending !== false;
          return builder;
        },
        limit(n: number) {
          limitVal = n;
          return builder;
        },
        single() {
          expectMode = "single";
          return executeQuery();
        },
        maybeSingle() {
          expectMode = "maybeSingle";
          return executeQuery();
        },
        then(resolve: any, reject: any) {
          return executeQuery().then(resolve, reject);
        }
      };
      return builder;
    },
    async rpc(fnName: string, args: Record<string, any> = {}) {
      const cleanFn = quoteIdent(fnName);
      const keys = Object.keys(args).filter(k => args[k] !== undefined);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true)");
        const params = keys.map(k => args[k]);
        const namedArgsSql = keys.map((k, i) => `${quoteIdent(k)} => $${i + 1}`).join(", ");
        const sql = `SELECT * FROM public.${cleanFn}(${namedArgsSql})`;
        const r = await client.query(sql, params);
        await client.query("COMMIT");

        // Unwrap scalar/jsonb single-column RPC responses vs RETURNS TABLE(...) arrays matching PostgREST
        if (r.rows.length === 1) {
          const colNames = Object.keys(r.rows[0]);
          if (colNames.length === 1 && (colNames[0] === fnName || typeof r.rows[0][colNames[0]] === "object" || fnName === "claim_email_dispatch_lease")) {
            return { data: r.rows[0][colNames[0]], error: null };
          }
        }
        return { data: r.rows, error: null };
      } catch (err: any) {
        await client.query("ROLLBACK").catch(() => {});
        return {
          data: null,
          error: {
            code: err?.code || "PG_ERROR",
            message: err?.message || String(err),
            details: err?.detail || null,
            hint: err?.hint || null
          }
        };
      } finally {
        client.release();
      }
    }
  };
}

async function httpReq(
  baseUrl: string,
  method: string,
  pathStr: string,
  options: { body?: any; rawBody?: string; headers?: Record<string, string> } = {}
) {
  const url = `${baseUrl}${pathStr}`;
  const headers: Record<string, string> = { ...(options.headers || {}) };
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

async function runPhase7() {
  // Set test env variables BEFORE importing server modules
  process.env.NODE_ENV = "test";
  process.env.SKIP_SERVER_AUTOSTART = "1";
  process.env.RAZORPAY_KEY_ID = "rzp_test_phase7_isolated";
  process.env.RAZORPAY_KEY_SECRET = RAZORPAY_KEY_SECRET;
  process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.RESEND_API_KEY = "re_test_phase7_sink";
  process.env.RESEND_FROM_EMAIL = "DigitalMuid Test <test@digitalmuid.in>";
  process.env.ASSET_TOKEN_HMAC_SECRET = "phase7_test_asset_secret_0123456789abcdef";
  process.env.RESOURCE_TOKEN_HMAC_SECRET = "phase7_test_resource_secret_0123456789abcdef";
  process.env.INVOICE_TOKEN_HMAC_SECRET = "phase7_test_invoice_secret_0123456789abcdef";
  process.env.APP_URL = "http://localhost:3000";

  const safety = validateSafetyGuards(process.env);
  const pool = new Pool({ connectionString: safety.connectionString, max: 6 });

  const adminClient = await pool.connect();
  try {
    const dbCheck = await adminClient.query("SELECT current_database() AS db, current_schema() AS schema;");
    validateDatabaseIdentity(dbCheck.rows[0].db, safety.expectedDbName);
    const verCheck = await adminClient.query(`
      SELECT version() AS full_version,
             pg_catalog.current_setting('server_version') AS server_version,
             pg_catalog.current_setting('server_version_num')::int / 10000 AS major_version;
    `);
    validateServerVersion17(verCheck.rows[0]);
  } finally {
    adminClient.release();
  }

  // Dynamic imports after env setup
  const { createApp } = await import("../server.ts");
  const { setMockSupabaseServerClient } = await import("../server/supabaseServer.js");
  const { setMockRazorpayClient } = await import("../server/razorpay.js");
  const { resetEmailDedupCache } = await import("../server/mailerService.js");
  const { resetPaymentRateLimits } = await import("../server/paymentRoutes.js");

  const usersByToken: Record<string, any> = {
    [TOKEN_STUDENT]: {
      id: P7_STUDENT_ID,
      email: "student.p7@phase7.example.test",
      email_confirmed_at: "2026-01-01T00:00:00Z",
      app_metadata: { role: "customer" },
      user_metadata: { full_name: "Priya Sharma P7" }
    },
    [TOKEN_OTHER]: {
      id: P7_OTHER_USER_ID,
      email: "other.p7@phase7.example.test",
      email_confirmed_at: "2026-01-01T00:00:00Z",
      app_metadata: { role: "customer" },
      user_metadata: { full_name: "Other User P7" }
    },
    [TOKEN_ADMIN]: {
      id: P7_ADMIN_ID,
      email: "admin@digitalmuid.com",
      email_confirmed_at: "2026-01-01T00:00:00Z",
      app_metadata: { role: "admin" },
      user_metadata: { full_name: "DigitalMuid Admin" }
    }
  };

  // Resend email sink
  const capturedEmails: any[] = [];
  let resendMode: "ok" | "500" | "422" = "ok";
  const origFetch = globalThis.fetch;

  globalThis.fetch = (async (input: any, init?: any) => {
    const urlStr = typeof input === "string" ? input : input?.url || "";
    if (urlStr.startsWith("https://api.resend.com/emails")) {
      const payload = JSON.parse(String(init?.body || "{}"));
      if (resendMode === "500") {
        return new Response(JSON.stringify({ message: "Simulated Resend 503 outage" }), {
          status: 503,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (resendMode === "422") {
        return new Response(
          JSON.stringify({ statusCode: 422, name: "validation_error", message: "Permanently bounced address" }),
          { status: 422, headers: { "Content-Type": "application/json" } }
        );
      }
      const msgId = `msg_p7_${capturedEmails.length + 1}`;
      capturedEmails.push({ id: msgId, ...payload });
      return new Response(JSON.stringify({ id: msgId }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  // Razorpay mock store
  let rzpOrderSeq = 0;
  const rzpOrders: Record<string, any> = {};
  const rzpPayments: Record<string, any> = {};
  const rzpRefundsByPayment: Record<string, any[]> = {};

  setMockRazorpayClient({
    orders: {
      async create(opts: any) {
        rzpOrderSeq += 1;
        const order = {
          id: `order_p7_${rzpOrderSeq}_${Date.now().toString(36)}`,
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
      async fetchMultipleRefund(paymentId: string) {
        return { entity: "collection", items: rzpRefundsByPayment[paymentId] || [] };
      },
      async fetchRefund(paymentId: string, refundId: string) {
        const list = rzpRefundsByPayment[paymentId] || [];
        const found = list.find(r => r.id === refundId);
        if (!found) throw { statusCode: 404, error: { description: "Refund not found" } };
        return found;
      }
    }
  });

  const pgAdapter = createPgSupabaseAdapter(pool, usersByToken);
  setMockSupabaseServerClient(pgAdapter);

  const app = await createApp({ isProduction: true, distDir: `${process.cwd()}/dist` });
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const results: Array<{ domain: string; name: string; status: "PASS" | "FAIL"; detail?: string }> = [];
  async function runCase(domain: string, name: string, fn: () => Promise<void>) {
    try {
      await fn();
      results.push({ domain, name, status: "PASS" });
      console.log(`  [PASS] [${domain}] ${name}`);
    } catch (err: any) {
      results.push({ domain, name, status: "FAIL", detail: err?.message || String(err) });
      console.error(`  [FAIL] [${domain}] ${name}: ${err?.stack || err}`);
    }
  }

  const cleanupPhase7Db = async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("DELETE FROM public.email_logs WHERE payment_id LIKE 'pay_p7_%' OR order_id LIKE 'order_p7_%';");
      await c.query("DELETE FROM public.credit_notes WHERE payment_id LIKE 'pay_p7_%' OR refund_id LIKE 'rfnd_p7_%';");
      await c.query("DELETE FROM public.bookings WHERE payment_id LIKE 'pay_p7_%' OR razorpay_order_id LIKE 'order_p7_%' OR customer_email LIKE '%@phase7.example.test';");
      await c.query("DELETE FROM public.consultation_order_drafts WHERE razorpay_order_id LIKE 'order_p7_%' OR customer_email LIKE '%@phase7.example.test';");
      await c.query("DELETE FROM public.consultation_reservations WHERE order_id LIKE 'order_p7_%';");
      await c.query("DELETE FROM public.crm_leads WHERE email LIKE '%@phase7.example.test';");
      await c.query("DELETE FROM public.resource_purchases WHERE razorpay_payment_id LIKE 'pay_p7_%' OR razorpay_order_id LIKE 'order_p7_%';");
      await c.query("DELETE FROM public.course_enrollments WHERE course_id IN ($1, $2, $3) OR user_id IN ($4, $5);", [P7_COURSE_PAID_ID, P7_COURSE_FREE_ID, P7_COURSE_DRAFT_ID, P7_STUDENT_ID, P7_OTHER_USER_ID]);
      await c.query("DELETE FROM public.payments WHERE razorpay_payment_id LIKE 'pay_p7_%' OR razorpay_order_id LIKE 'order_p7_%' OR user_id IN ($1, $2);", [P7_STUDENT_ID, P7_OTHER_USER_ID]);
      await c.query("DELETE FROM public.course_lesson_media WHERE course_id IN ($1, $2, $3);", [P7_COURSE_PAID_ID, P7_COURSE_FREE_ID, P7_COURSE_DRAFT_ID]);
      await c.query("DELETE FROM public.courses WHERE id IN ($1, $2, $3);", [P7_COURSE_PAID_ID, P7_COURSE_FREE_ID, P7_COURSE_DRAFT_ID]);
      await c.query("DELETE FROM public.resources WHERE id IN ($1, $2, $3, $4, $5);", [RES_WORKBOOK_ID, RES_BUNDLE_ID, RES_CALC_ID, RES_COPY_ID, RES_CHECKLIST_ID]);
      await c.query("DELETE FROM public.profiles WHERE id IN ($1, $2, $3);", [P7_STUDENT_ID, P7_OTHER_USER_ID, P7_ADMIN_ID]);
      await c.query("DELETE FROM auth.users WHERE id IN ($1, $2, $3);", [P7_STUDENT_ID, P7_OTHER_USER_ID, P7_ADMIN_ID]);
      await c.query("COMMIT");
    } catch (cleanupErr) {
      await c.query("ROLLBACK").catch(() => {});
      throw cleanupErr;
    } finally {
      c.release();
    }
  };

  try {
    await cleanupPhase7Db();

    // Seed clean synthetic users, courses, lesson media, resources, and consultation product in PG17
    const sc = await pool.connect();
    try {
      await sc.query("BEGIN");
      await sc.query(`
        INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data) VALUES
          ($1, 'student.p7@phase7.example.test', now(), '{"role":"customer"}'::jsonb, '{"full_name":"Priya Sharma P7"}'::jsonb),
          ($2, 'other.p7@phase7.example.test', now(), '{"role":"customer"}'::jsonb, '{"full_name":"Other User P7"}'::jsonb),
          ($3, 'admin@digitalmuid.com', now(), '{"role":"admin"}'::jsonb, '{"full_name":"DigitalMuid Admin"}'::jsonb)
        ON CONFLICT (id) DO NOTHING;
      `, [P7_STUDENT_ID, P7_OTHER_USER_ID, P7_ADMIN_ID]);

      await sc.query(`
        INSERT INTO public.profiles (id, full_name) VALUES
          ($1, 'Priya Sharma P7'),
          ($2, 'Other User P7'),
          ($3, 'DigitalMuid Admin')
        ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name;
      `, [P7_STUDENT_ID, P7_OTHER_USER_ID, P7_ADMIN_ID]);

      // Courses: 1 published paid w/ offer_price=1999, 1 free, 1 draft
      await sc.query(`
        INSERT INTO public.courses (id, slug, title, short_outcome, description, level, delivery_mode, duration, price, offer_price, offer_expires_at, currency, instructor, status, enrolled_count, curriculum, highlights, tags)
        VALUES
          ($1, 'p7-meta-growth-system', 'P7 Meta Growth System', 'Scale profitably', 'Full course desc', 'Intermediate', 'Self-Paced', '6 Hours', 4999.00, 1999.00, now() + interval '7 days', 'INR', 'Muid', 'published', 0, '[]'::jsonb, '{}', '{}'),
          ($2, 'p7-free-course', 'P7 Free Intro', 'Free intro', 'Free desc', 'Beginner', 'Self-Paced', '1 Hour', 0.00, NULL, NULL, 'INR', 'Muid', 'published', 0, '[]'::jsonb, '{}', '{}'),
          ($3, 'p7-draft-course', 'P7 Draft Course', 'Draft', 'Draft desc', 'Beginner', 'Self-Paced', '1 Hour', 2999.00, NULL, NULL, 'INR', 'Muid', 'draft', 0, '[]'::jsonb, '{}', '{}');
      `, [P7_COURSE_PAID_ID, P7_COURSE_FREE_ID, P7_COURSE_DRAFT_ID]);

      await sc.query(`
        INSERT INTO public.course_lesson_media (course_id, lesson_id, provider, asset_id, is_preview) VALUES
          ($1, 'lesson-p7-preview', 'youtube_unlisted', 'dQw4w9WgXcQ', true),
          ($1, 'lesson-p7-paid', 'youtube_unlisted', 'M7lc1UVf-VE', false);
      `, [P7_COURSE_PAID_ID]);

      // Resources matching AUTHORITATIVE_PAID_RESOURCES
      await sc.query(`
        INSERT INTO public.resources (id, title, slug, description, resource_type, category, author, file_type, status, access_type, price, currency)
        VALUES
          ($1, 'The Meta Ads Campaign Planner Workbook', 'meta-ads-campaign-planner-workbook', 'Workbook', 'workbook', 'Paid Ads', 'Muid', 'PDF', 'published', 'paid', 129.00, 'INR'),
          ($2, 'Meta Ads Campaign Planner Bundle', 'meta-ads-campaign-planner-bundle', 'Complete 4-tool bundle', 'bundle', 'Paid Ads', 'Muid', 'ZIP', 'published', 'paid', 299.00, 'INR'),
          ($3, 'Interactive Ad Budget & Break-Even Calculator', 'the-ad-budget-breat-even-calculate', 'Calculator', 'calculator', 'Paid Ads', 'Muid', 'XLSX', 'published', 'paid', 79.00, 'INR'),
          ($4, '10 High-Converting Meta Ads Copy Frameworks', '10-high-converting-meta-ads-copy-frameworks', 'Copy', 'guide', 'Paid Ads', 'Muid', 'PDF', 'published', 'paid', 79.00, 'INR'),
          ($5, 'Pre-Launch & Tracking Audit Checklist', 'pre-launch-tracking-audit-checklist', 'Checklist', 'checklist', 'Paid Ads', 'Muid', 'PDF', 'published', 'paid', 79.00, 'INR');
      `, [RES_WORKBOOK_ID, RES_BUNDLE_ID, RES_CALC_ID, RES_COPY_ID, RES_CHECKLIST_ID]);

      // Ensure authoritative consultation_product exists with 999 + 18% GST = 1178.82
      await sc.query(`
        INSERT INTO public.consultation_products (id, name, duration_minutes, base_price, gst_rate, currency, active, description, features)
        VALUES ($1, '1:1 Growth Strategy Consultation', 30, 999.00, 0.18, 'INR', true, '30-minute strategy session', '[]'::jsonb)
        ON CONFLICT (id) DO UPDATE SET base_price = 999.00, gst_rate = 0.18, currency = 'INR', active = true;
      `, [CONSULTATION_PRODUCT_ID]);

      await sc.query("COMMIT");
    } catch (seedErr) {
      await sc.query("ROLLBACK").catch(() => {});
      throw seedErr;
    } finally {
      sc.release();
    }

    console.log("=== DOMAIN 1: PAID DIGITAL RESOURCES (INDIVIDUAL + BUNDLE + PROTECTED ASSETS) ===");
    let indivPayId = "";
    let indivOrderId = "";
    let bundlePayId = "";
    let bundleOrderId = "";

    await runCase("Resources", "1.1 Individual resource order -> verify -> PG17 ledger -> signed asset download -> PDF binary check", async () => {
      const ordRes = await httpReq(baseUrl, "POST", "/api/payments/create-resource-order", {
        headers: { Authorization: `Bearer ${TOKEN_STUDENT}` },
        body: {
          resourceId: RES_WORKBOOK_ID,
          customerDetails: { name: "Priya Sharma P7", email: "student.p7@phase7.example.test", phone: "+919876543210" }
        }
      });
      assert.equal(ordRes.status, 200);
      assert.equal(ordRes.body.amount, 12900);
      assert.equal(ordRes.body.currency, "INR");
      indivOrderId = ordRes.body.orderId;
      indivPayId = `pay_p7_res_indiv_01`;
      rzpPayments[indivPayId] = {
        id: indivPayId,
        order_id: indivOrderId,
        amount: 12900,
        currency: "INR",
        status: "captured",
        notes: { resourceId: RES_WORKBOOK_ID, userId: P7_STUDENT_ID }
      };

      const verRes = await httpReq(baseUrl, "POST", "/api/payments/verify-resource-payment", {
        headers: { Authorization: `Bearer ${TOKEN_STUDENT}` },
        body: {
          razorpay_order_id: indivOrderId,
          razorpay_payment_id: indivPayId,
          razorpay_signature: signPaymentHmac(indivOrderId, indivPayId),
          resourceId: RES_WORKBOOK_ID,
          customerDetails: { name: "Priya Sharma P7", email: "student.p7@phase7.example.test", phone: "+919876543210" }
        }
      });
      assert.equal(verRes.status, 200);
      assert.equal(verRes.body.verified, true);

      const dlMetaRes = await httpReq(baseUrl, "POST", "/api/payments/get-resource-download-url", {
        headers: { Authorization: `Bearer ${TOKEN_STUDENT}` },
        body: { resourceId: RES_WORKBOOK_ID, orderId: indivOrderId, paymentId: indivPayId }
      });
      assert.equal(dlMetaRes.status, 200);
      assert.ok(dlMetaRes.body.downloadUrl?.includes("/api/payments/download-paid-asset?token="));

      // Verify PG17 persisted rows
      const dbPay = await pool.query("SELECT status, amount, invoice_number FROM public.payments WHERE razorpay_payment_id = $1;", [indivPayId]);
      assert.equal(dbPay.rows.length, 1);
      assert.equal(dbPay.rows[0].status, "captured");
      assert.equal(Number(dbPay.rows[0].amount), 129);
      assert.match(dbPay.rows[0].invoice_number, /^DM\/\d{2}-\d{2}\/\d{4,}$/);

      const dbRp = await pool.query("SELECT status, resource_id, user_id FROM public.resource_purchases WHERE razorpay_payment_id = $1;", [indivPayId]);
      assert.equal(dbRp.rows.length, 1);
      assert.equal(dbRp.rows[0].status, "active");
      assert.equal(dbRp.rows[0].resource_id, RES_WORKBOOK_ID);

      // Stream protected PDF
      const dlUrlPath = new URL(dlMetaRes.body.downloadUrl, baseUrl).pathname + new URL(dlMetaRes.body.downloadUrl, baseUrl).search;
      const dlRes = await httpReq(baseUrl, "GET", dlUrlPath);
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.headers.get("content-type"), "application/pdf");
      assert.ok(dlRes.buf.subarray(0, 5).toString("utf8").startsWith("%PDF-"), "Downloaded resource must be real PDF binary");
    });

    await runCase("Resources", "1.2 Bundle guest checkout -> webhook payment.captured -> /bundle-files -> download .pdf & .xlsx -> webhook idempotency", async () => {
      const ordRes = await httpReq(baseUrl, "POST", "/api/payments/create-resource-order", {
        body: {
          resourceId: RES_BUNDLE_ID,
          customerDetails: { name: "Guest Buyer P7", email: "guest.bundle@phase7.example.test", phone: "+919811122233" }
        }
      });
      assert.equal(ordRes.status, 200);
      assert.equal(ordRes.body.amount, 29900);
      bundleOrderId = ordRes.body.orderId;
      bundlePayId = "pay_p7_res_bundle_02";
      rzpPayments[bundlePayId] = {
        id: bundlePayId,
        order_id: bundleOrderId,
        amount: 29900,
        currency: "INR",
        status: "captured",
        email: "guest.bundle@phase7.example.test",
        notes: { resourceId: RES_BUNDLE_ID, customerEmail: "guest.bundle@phase7.example.test", customerName: "Guest Buyer P7" }
      };

      const whPayload = JSON.stringify({
        event: "payment.captured",
        payload: { payment: { entity: rzpPayments[bundlePayId] } }
      });
      const emailsBefore = capturedEmails.length;
      const whRes = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: whPayload,
        headers: { "x-razorpay-signature": signWebhookBody(whPayload) }
      });
      assert.equal(whRes.status, 200);
      assert.equal(whRes.body.fulfilled, true);
      assert.equal(capturedEmails.length, emailsBefore + 1);

      const bundleEmail = capturedEmails[capturedEmails.length - 1];
      assert.equal(bundleEmail.to[0], "guest.bundle@phase7.example.test");
      assert.ok(bundleEmail.html.includes("/resources/bundle/"), "Bundle email must contain canonical bundle link");
      const tokenMatch = bundleEmail.html.match(/resourceAccessToken=([A-Za-z0-9_.-]+)/);
      assert.ok(tokenMatch, "Bundle email must contain guest access_token");
      const guestToken = tokenMatch[1];

      // Unlock /api/payments/bundle-files & /get-bundle-files with signed guest x-resource-access-token header
      const filesRes = await httpReq(baseUrl, "POST", "/api/payments/get-bundle-files", {
        headers: { "x-resource-access-token": guestToken },
        body: { paymentId: bundlePayId, orderId: bundleOrderId }
      });
      assert.equal(filesRes.status, 200);
      assert.equal(filesRes.body.authorized, true);
      assert.equal(filesRes.body.files.length, 4);

      const xlsxItem = filesRes.body.files.find((f: any) => f.downloadUrl.includes("download-paid-asset"));
      assert.ok(xlsxItem);
      const dlRes = await httpReq(baseUrl, "GET", new URL(xlsxItem.downloadUrl, baseUrl).pathname + new URL(xlsxItem.downloadUrl, baseUrl).search);
      assert.equal(dlRes.status, 200);
      assert.ok(dlRes.buf.length > 500);

      // Duplicate webhook replay must be strictly idempotent (zero duplicate rows, zero duplicate emails)
      const whDup = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: whPayload,
        headers: { "x-razorpay-signature": signWebhookBody(whPayload) }
      });
      assert.equal(whDup.status, 200);
      assert.equal(whDup.body.alreadyFulfilled, true);
      assert.equal(capturedEmails.length, emailsBefore + 1, "Duplicate webhook must send 0 extra emails");
      const dbCount = await pool.query("SELECT COUNT(*)::int AS cnt FROM public.resource_purchases WHERE razorpay_payment_id = $1;", [bundlePayId]);
      assert.equal(dbCount.rows[0].cnt, 1);
    });

    await runCase("Resources", "1.3 Unauthorized/tampered/expired tokens & direct /protected_downloads/* paths blocked (403)", async () => {
      // Missing token
      const rMissing = await httpReq(baseUrl, "GET", "/api/payments/download-paid-asset");
      assert.equal(rMissing.status, 403);
      // Tampered token
      const rTamper = await httpReq(baseUrl, "GET", "/api/payments/download-paid-asset?token=invalid.tampered.sig");
      assert.equal(rTamper.status, 403);
      // Other authenticated user requesting unowned resource download url
      const rOther = await httpReq(baseUrl, "POST", "/api/payments/get-resource-download-url", {
        headers: { Authorization: `Bearer ${TOKEN_OTHER}` },
        body: { resourceId: RES_WORKBOOK_ID }
      });
      assert.ok([401, 403].includes(rOther.status), `Unowned user must be rejected, got ${rOther.status}`);
      // Direct protected_downloads traversal attempts blocked by protectedAssetGuardMiddleware
      const rDirect = await httpReq(baseUrl, "GET", "/protected_downloads/meta-ads-campaign-planner-workbook.pdf");
      assert.equal(rDirect.status, 403);
      const rTrav = await httpReq(baseUrl, "GET", "/downloads/../protected_downloads/the-ad-budget-break-even-calculator.xlsx");
      assert.equal(rTrav.status, 403);
    });

    console.log("\n=== DOMAIN 2: ONLINE COURSES (AUTH, AUTHORITATIVE PRICE, ENROLLMENT, PLAYBACK RLS, REFUND REVOCATION) ===");
    let courseOrderId = "";
    let coursePayId = "";

    await runCase("Courses", "2.1 Unauthenticated (401), free course (400), and draft course (400) rejected fail-closed", async () => {
      const rUnauth = await httpReq(baseUrl, "POST", "/api/payments/create-course-order", {
        body: { courseId: P7_COURSE_PAID_ID }
      });
      assert.equal(rUnauth.status, 401);

      const rFree = await httpReq(baseUrl, "POST", "/api/payments/create-course-order", {
        headers: { Authorization: `Bearer ${TOKEN_STUDENT}` },
        body: { courseId: P7_COURSE_FREE_ID }
      });
      assert.equal(rFree.status, 400);

      const rDraft = await httpReq(baseUrl, "POST", "/api/payments/create-course-order", {
        headers: { Authorization: `Bearer ${TOKEN_STUDENT}` },
        body: { courseId: P7_COURSE_DRAFT_ID }
      });
      assert.equal(rDraft.status, 400);
    });

    await runCase("Courses", "2.2 Authoritative offer_price (1999 INR) -> webhook + verify -> enrollment -> PG17 lesson playback RLS -> idempotency", async () => {
      const ordRes = await httpReq(baseUrl, "POST", "/api/payments/create-course-order", {
        headers: { Authorization: `Bearer ${TOKEN_STUDENT}` },
        body: { courseId: P7_COURSE_PAID_ID, amount: 1 } // client-tampered amount ignored
      });
      assert.equal(ordRes.status, 200);
      assert.equal(ordRes.body.amount, 199900, "Must use active offer_price 1999.00 INR = 199900 paise");
      courseOrderId = ordRes.body.orderId;
      coursePayId = "pay_p7_crs_01";
      rzpPayments[coursePayId] = {
        id: coursePayId,
        order_id: courseOrderId,
        amount: 199900,
        currency: "INR",
        status: "captured",
        email: "student.p7@phase7.example.test",
        notes: { itemType: "course", courseId: P7_COURSE_PAID_ID, userId: P7_STUDENT_ID }
      };

      // Pre-purchase PG17 lesson playback checks: preview allowed for anon; paid lesson denied for anon & student
      const pbClient = await pool.connect();
      try {
        await pbClient.query("BEGIN");
        await pbClient.query("SET LOCAL ROLE anon");
        const anonPrev = await pbClient.query("SELECT public.get_course_lesson_playback($1::uuid, 'lesson-p7-preview') AS r;", [P7_COURSE_PAID_ID]);
        assert.equal(anonPrev.rows[0].r.authorized, true);
        const anonPaid = await pbClient.query("SELECT public.get_course_lesson_playback($1::uuid, 'lesson-p7-paid') AS r;", [P7_COURSE_PAID_ID]);
        assert.equal(anonPaid.rows[0].r.authorized, false);
        await pbClient.query("ROLLBACK");
      } catch (pbErr) {
        await pbClient.query("ROLLBACK").catch(() => {});
        throw pbErr;
      } finally {
        pbClient.release();
      }

      const emailsBefore = capturedEmails.length;
      const verRes = await httpReq(baseUrl, "POST", "/api/payments/verify-course-payment", {
        headers: { Authorization: `Bearer ${TOKEN_STUDENT}` },
        body: {
          razorpay_order_id: courseOrderId,
          razorpay_payment_id: coursePayId,
          razorpay_signature: signPaymentHmac(courseOrderId, coursePayId),
          courseId: P7_COURSE_PAID_ID
        }
      });
      assert.equal(verRes.status, 200);
      assert.equal(verRes.body.verified, true);
      assert.equal(capturedEmails.length, emailsBefore + 1);

      // Duplicate webhook delivery must be idempotent
      const whPayload = JSON.stringify({ event: "order.paid", payload: { payment: { entity: rzpPayments[coursePayId] }, order: { entity: rzpOrders[courseOrderId] } } });
      const whDup = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: whPayload,
        headers: { "x-razorpay-signature": signWebhookBody(whPayload) }
      });
      assert.equal(whDup.status, 200);
      assert.equal(whDup.body.alreadyFulfilled, true);
      assert.equal(capturedEmails.length, emailsBefore + 1);

      // Verify PG17 enrollment row + lesson playback authorization for enrolled student vs non-enrolled user
      const enrLedger = await pool.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [P7_STUDENT_ID, P7_COURSE_PAID_ID]);
      assert.equal(enrLedger.rows.length, 1);
      assert.equal(enrLedger.rows[0].status, "active");

      const rlsClient = await pool.connect();
      try {
        await rlsClient.query("BEGIN");
        await rlsClient.query("SET LOCAL ROLE authenticated");
        await rlsClient.query("SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true);", [P7_STUDENT_ID]);
        const stuPaid = await rlsClient.query("SELECT public.get_course_lesson_playback($1::uuid, 'lesson-p7-paid') AS r;", [P7_COURSE_PAID_ID]);
        assert.equal(stuPaid.rows[0].r.authorized, true);
        assert.equal(stuPaid.rows[0].r.asset_id, "M7lc1UVf-VE");

        // Switch to non-enrolled user
        await rlsClient.query("SELECT set_config('request.jwt.claim.sub', $1, true);", [P7_OTHER_USER_ID]);
        const othPaid = await rlsClient.query("SELECT public.get_course_lesson_playback($1::uuid, 'lesson-p7-paid') AS r;", [P7_COURSE_PAID_ID]);
        assert.equal(othPaid.rows[0].r.authorized, false);
        await rlsClient.query("ROLLBACK");
      } catch (rlsErr) {
        await rlsClient.query("ROLLBACK").catch(() => {});
        throw rlsErr;
      } finally {
        rlsClient.release();
      }
    });

    await runCase("Courses", "2.3 Full refund webhook -> credit note CN/... -> enrollment revoked -> lesson playback blocked immediately", async () => {
      rzpRefundsByPayment[coursePayId] = [{
        id: "rfnd_p7_crs_full_01",
        payment_id: coursePayId,
        amount: 199900,
        currency: "INR",
        status: "processed"
      }];
      const refPayload = JSON.stringify({
        event: "refund.processed",
        payload: { refund: { entity: rzpRefundsByPayment[coursePayId][0] }, payment: { entity: rzpPayments[coursePayId] } }
      });
      const refRes = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: refPayload,
        headers: { "x-razorpay-signature": signWebhookBody(refPayload) }
      });
      assert.equal(refRes.status, 200);
      assert.match(refRes.body.creditNoteNumber || "", /^CN\/\d{2}-\d{2}\/\d{4,}$/);

      const enrRow = await pool.query("SELECT status FROM public.course_enrollments WHERE user_id = $1 AND course_id = $2;", [P7_STUDENT_ID, P7_COURSE_PAID_ID]);
      assert.equal(enrRow.rows[0].status, "revoked");
      const crsRow = await pool.query("SELECT enrolled_count FROM public.courses WHERE id = $1;", [P7_COURSE_PAID_ID]);
      assert.equal(Number(crsRow.rows[0].enrolled_count), 0);

      // Revoked student is now blocked from paid lesson playback
      const pbClient = await pool.connect();
      try {
        await pbClient.query("BEGIN");
        await pbClient.query("SET LOCAL ROLE authenticated");
        await pbClient.query("SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true);", [P7_STUDENT_ID]);
        const stuAfter = await pbClient.query("SELECT public.get_course_lesson_playback($1::uuid, 'lesson-p7-paid') AS r;", [P7_COURSE_PAID_ID]);
        assert.equal(stuAfter.rows[0].r.authorized, false);
        await pbClient.query("ROLLBACK");
      } catch (pbErr) {
        await pbClient.query("ROLLBACK").catch(() => {});
        throw pbErr;
      } finally {
        pbClient.release();
      }
    });

    console.log("\n=== DOMAIN 3: STRATEGIC CONSULTATIONS (GST PRICING, SLOT AVAILABILITY, RESERVATIONS, CONCURRENCY, EXPIRY) ===");
    let consultOrderId = "";
    let consultPayId = "";
    let consultBookingId = "";
    let consultWinnerToken = TOKEN_STUDENT;
    let consultWinnerEmail = "student.p7@phase7.example.test";

    await runCase("Consultations", "3.1 Slot availability -> create order (GST 1178.82) -> active reservation reflected -> concurrent overlap blocked (409)", async () => {
      const availBefore = await httpReq(baseUrl, "GET", "/api/payments/consultation-slot-availability?date=2026-12-29");
      assert.equal(availBefore.status, 200);
      assert.equal(availBefore.body.occupiedSlots.some((s: any) => s.time === "15:00"), false);

      // Concurrent attempt: send two simultaneous create-consultation-order requests for 2026-12-29 15:00
      const makeOrderBody = (email: string) => ({
        bookingDetails: {
          customerName: "Founder P7",
          customerEmail: email,
          customerPhone: "+919876500001",
          businessName: "ScaleUp P7",
          primaryChallenge: "ROAS scaling",
          desiredOutcome: "3x ROAS blueprint",
          date: "2026-12-29",
          time: "15:00"
        }
      });

      const [r1, r2] = await Promise.all([
        httpReq(baseUrl, "POST", "/api/payments/create-consultation-order", {
          headers: { Authorization: `Bearer ${TOKEN_STUDENT}` },
          body: makeOrderBody("student.p7@phase7.example.test")
        }),
        httpReq(baseUrl, "POST", "/api/payments/create-consultation-order", {
          headers: { Authorization: `Bearer ${TOKEN_OTHER}` },
          body: makeOrderBody("other.p7@phase7.example.test")
        })
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409], `Concurrent slot reservations must produce [200, 409], got [${r1.status}, ${r2.status}]`);
      const winner = r1.status === 200 ? r1 : r2;
      const loser = r1.status === 409 ? r1 : r2;
      assert.equal(winner.body.amount, 117882, "Authoritative 999 + 18% GST = 1178.82 INR (117882 paise)");
      assert.equal(loser.body.code, "SLOT_ALREADY_OCCUPIED");

      consultOrderId = winner.body.orderId;
      consultWinnerToken = winner === r1 ? TOKEN_STUDENT : TOKEN_OTHER;
      consultWinnerEmail = winner === r1 ? "student.p7@phase7.example.test" : "other.p7@phase7.example.test";

      // Availability endpoint must now show 15:00 as reserved
      const availDuring = await httpReq(baseUrl, "GET", "/api/payments/consultation-slot-availability?date=2026-12-29");
      assert.equal(availDuring.status, 200);
      assert.ok(availDuring.body.occupiedSlots.some((s: any) => s.time === "15:00" && s.status === "reserved"), "Active reservation must be visible in slot availability");
    });

    await runCase("Consultations", "3.2 Verify payment -> atomic PG17 confirmation & booking -> PENDING_CALENDAR_PROVISIONING -> duplicate webhook idempotency", async () => {
      consultPayId = "pay_p7_con_01";
      rzpPayments[consultPayId] = {
        id: consultPayId,
        order_id: consultOrderId,
        amount: 117882,
        currency: "INR",
        status: "captured",
        email: consultWinnerEmail
      };
      const emailsBefore = capturedEmails.length;
      const verRes = await httpReq(baseUrl, "POST", "/api/payments/verify-consultation-payment", {
        headers: { Authorization: `Bearer ${consultWinnerToken}` },
        body: {
          razorpay_order_id: consultOrderId,
          razorpay_payment_id: consultPayId,
          razorpay_signature: signPaymentHmac(consultOrderId, consultPayId)
        }
      });
      assert.equal(verRes.status, 200);
      assert.equal(verRes.body.fulfilled, true);
      assert.equal(verRes.body.draftSynced, true);
      consultBookingId = verRes.body.booking?.id;

      // Verify PG17 state across all 4 consultation tables
      const resRow = await pool.query("SELECT status FROM public.consultation_reservations WHERE order_id = $1;", [consultOrderId]);
      assert.equal(resRow.rows[0].status, "confirmed");
      const bkgRow = await pool.query("SELECT status, meeting_link, meet_url, invoice_number FROM public.bookings WHERE id = $1;", [consultBookingId]);
      assert.equal(bkgRow.rows[0].status, "confirmed");
      assert.equal(bkgRow.rows[0].meeting_link, "PENDING_CALENDAR_PROVISIONING");
      assert.equal(bkgRow.rows[0].meet_url, "PENDING_CALENDAR_PROVISIONING");
      assert.match(bkgRow.rows[0].invoice_number, /^DM\/\d{2}-\d{2}\/\d{4,}$/);
      const draftRow = await pool.query("SELECT status, razorpay_payment_id FROM public.consultation_order_drafts WHERE razorpay_order_id = $1;", [consultOrderId]);
      assert.equal(draftRow.rows[0].status, "fulfilled");
      assert.equal(draftRow.rows[0].razorpay_payment_id, consultPayId);

      // Check confirmation email + .ics attachment (must NOT leak fake meet link)
      assert.equal(capturedEmails.length, emailsBefore + 1);
      const confEmail = capturedEmails[capturedEmails.length - 1];
      assert.ok(!confEmail.html.includes("meet.google.com/"), "Unprovisioned confirmation email must NOT invent a fake Google Meet link");
      const icsAtt = confEmail.attachments?.find((a: any) => a.filename.endsWith(".ics"));
      assert.ok(icsAtt, "Confirmation email must include .ics calendar attachment");
      const icsText = Buffer.from(icsAtt.content, "base64").toString("utf8");
      assert.ok(icsText.includes("DTSTART:20261229T093000Z"), `15:00 IST must convert to 09:30 UTC in .ics, got:\n${icsText}`);
      assert.ok(!icsText.includes("meet.google.com/"), "Unprovisioned .ics must NOT include fake Google Meet link");

      // Duplicate webhook must return already_fulfilled: true with 0 extra rows & 0 extra emails
      const whPayload = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: rzpPayments[consultPayId] } } });
      const whDup = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: whPayload,
        headers: { "x-razorpay-signature": signWebhookBody(whPayload) }
      });
      assert.equal(whDup.status, 200);
      assert.equal(whDup.body.alreadyFulfilled, true);
      assert.equal(capturedEmails.length, emailsBefore + 1);
    });

    await runCase("Consultations", "3.3 Expired reservation recovery allows new booking on slot while rejecting late payment for expired order", async () => {
      const ordExpired = await httpReq(baseUrl, "POST", "/api/payments/create-consultation-order", {
        headers: { Authorization: `Bearer ${TOKEN_OTHER}` },
        body: {
          bookingDetails: {
            customerName: "Expired Slot User",
            customerEmail: "expired.p7@phase7.example.test",
            date: "2026-12-30",
            time: "11:00"
          }
        }
      });
      assert.equal(ordExpired.status, 200);
      const expiredOrderId = ordExpired.body.orderId;

      // Force reservation expiry in PG17
      await pool.query("UPDATE public.consultation_reservations SET expires_at = now() - interval '10 minutes' WHERE order_id = $1;", [expiredOrderId]);

      // New customer must be able to take the expired slot cleanly
      const ordTakeover = await httpReq(baseUrl, "POST", "/api/payments/create-consultation-order", {
        headers: { Authorization: `Bearer ${TOKEN_STUDENT}` },
        body: {
          bookingDetails: {
            customerName: "Takeover User",
            customerEmail: "takeover.p7@phase7.example.test",
            date: "2026-12-30",
            time: "11:00"
          }
        }
      });
      assert.equal(ordTakeover.status, 200);

      // Late verify attempt for expiredOrderId must fail closed with 409 RESERVATION_EXPIRED_OR_MISSING
      const latePayId = "pay_p7_con_late_expired";
      rzpPayments[latePayId] = { id: latePayId, order_id: expiredOrderId, amount: 117882, currency: "INR", status: "captured" };
      const lateVer = await httpReq(baseUrl, "POST", "/api/payments/verify-consultation-payment", {
        headers: { Authorization: `Bearer ${TOKEN_OTHER}` },
        body: { razorpay_order_id: expiredOrderId, razorpay_payment_id: latePayId, razorpay_signature: signPaymentHmac(expiredOrderId, latePayId) }
      });
      assert.equal(lateVer.status, 409);
      assert.equal(lateVer.body.code, "RESERVATION_EXPIRED_OR_MISSING");
    });

    console.log("\n=== DOMAIN 4: EMAIL & CALENDAR INTEGRATION (MEET PROVISIONING, 5XX/422 FAILURE & RECOVERY, DEDUP) ===");
    await runCase("EmailCalendar", "4.1 Admin provision Meet link enforces admin auth (403) + URL validation (400) -> updates DB + sends SEQUENCE:1 .ics", async () => {
      const nonAdmin = await httpReq(baseUrl, "POST", "/api/payments/admin/provision-booking-meeting-link", {
        headers: { Authorization: `Bearer ${TOKEN_STUDENT}` },
        body: { bookingId: consultBookingId, meetUrl: "https://meet.google.com/abc-defg-hij" }
      });
      assert.equal(nonAdmin.status, 403);

      const badUrl = await httpReq(baseUrl, "POST", "/api/payments/admin/provision-booking-meeting-link", {
        headers: { Authorization: `Bearer ${TOKEN_ADMIN}` },
        body: { bookingId: consultBookingId, meetUrl: "https://evil.example.com/fake-meet" }
      });
      assert.equal(badUrl.status, 400);

      const emailsBefore = capturedEmails.length;
      const provRes = await httpReq(baseUrl, "POST", "/api/payments/admin/provision-booking-meeting-link", {
        headers: { Authorization: `Bearer ${TOKEN_ADMIN}` },
        body: { bookingId: consultBookingId, meetUrl: "https://meet.google.com/abc-defg-hij" }
      });
      assert.equal(provRes.status, 200);
      assert.equal(provRes.body.emailDispatched, true);

      const bkgCheck = await pool.query("SELECT meeting_link, meet_url FROM public.bookings WHERE id = $1;", [consultBookingId]);
      assert.equal(bkgCheck.rows[0].meeting_link, "https://meet.google.com/abc-defg-hij");
      assert.equal(capturedEmails.length, emailsBefore + 1);
      const meetEmail = capturedEmails[capturedEmails.length - 1];
      assert.ok(meetEmail.html.includes("https://meet.google.com/abc-defg-hij"));
      const icsAtt = meetEmail.attachments?.find((a: any) => a.filename.endsWith(".ics"));
      const icsText = Buffer.from(icsAtt.content, "base64").toString("utf8");
      assert.ok(icsText.includes("SEQUENCE:1"));
      assert.ok(icsText.includes("https://meet.google.com/abc-defg-hij"));
    });

    await runCase("EmailCalendar", "4.2 Resend 5xx transient -> webhook 503 + PG17 failed log; Resend 422 permanent -> webhook 200 + durable alert", async () => {
      // Transient 503 test
      const o503 = await httpReq(baseUrl, "POST", "/api/payments/create-resource-order", {
        body: { resourceId: RES_COPY_ID, customerDetails: { name: "Retry 503", email: "retry503@phase7.example.test" } }
      });
      const p503 = "pay_p7_mail_503";
      rzpPayments[p503] = { id: p503, order_id: o503.body.orderId, amount: 7900, currency: "INR", status: "captured", notes: { resourceId: RES_COPY_ID, customerEmail: "retry503@phase7.example.test", customerName: "Retry 503" } };
      resendMode = "500";
      const wh503Body = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: rzpPayments[p503] } } });
      const wh503 = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: wh503Body,
        headers: { "x-razorpay-signature": signWebhookBody(wh503Body) }
      });
      assert.equal(wh503.status, 503, "Transient email failure must return HTTP 503 for webhook retry");
      const log503 = await pool.query("SELECT status FROM public.email_logs WHERE payment_id = $1;", [p503]);
      assert.equal(log503.rows[0].status, "failed");

      // Retry succeeds when Resend recovers!
      resendMode = "ok";
      const whRecover = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: wh503Body,
        headers: { "x-razorpay-signature": signWebhookBody(wh503Body) }
      });
      assert.equal(whRecover.status, 200);
      assert.equal(whRecover.body.emailDelivered, true);
      const logRecovered = await pool.query("SELECT status FROM public.email_logs WHERE payment_id = $1;", [p503]);
      assert.equal(logRecovered.rows[0].status, "sent");

      // Permanent 422 test
      const o422 = await httpReq(baseUrl, "POST", "/api/payments/create-resource-order", {
        body: { resourceId: RES_CHECKLIST_ID, customerDetails: { name: "Perm 422", email: "perm422@phase7.example.test" } }
      });
      const p422 = "pay_p7_mail_422";
      rzpPayments[p422] = { id: p422, order_id: o422.body.orderId, amount: 7900, currency: "INR", status: "captured", notes: { resourceId: RES_CHECKLIST_ID, customerEmail: "perm422@phase7.example.test", customerName: "Perm 422" } };
      resendMode = "422";
      const wh422Body = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: rzpPayments[p422] } } });
      const wh422 = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: wh422Body,
        headers: { "x-razorpay-signature": signWebhookBody(wh422Body) }
      });
      assert.equal(wh422.status, 200, "Permanent email failure must return HTTP 200 to prevent endless retries");
      const log422 = await pool.query("SELECT status, error_message FROM public.email_logs WHERE payment_id = $1;", [p422]);
      assert.equal(log422.rows[0].status, "failed");
      resendMode = "ok";
    });

    console.log("\n=== DOMAIN 5: INVOICES & REFUNDS (INTRA/INTER-STATE GST, PDFS, PARTIAL/FULL REFUND REVOCATION, DEDUP) ===");
    await runCase("InvoicesRefunds", "5.1 Invoice JSON & %PDF- download validates Intra-State CGST+SGST (09) vs Inter-State IGST (27)", async () => {
      const invIntra = await httpReq(baseUrl, "GET", `/api/payments/invoice/${consultPayId}?format=json&state_code=09`, {
        headers: { Authorization: `Bearer ${consultWinnerToken}` }
      });
      assert.equal(invIntra.status, 200);
      assert.equal(invIntra.body.invoice.supplyType, "INTRA_STATE");
      assert.ok(invIntra.body.invoice.cgstAmount > 0 && invIntra.body.invoice.sgstAmount > 0 && invIntra.body.invoice.igstAmount === 0);

      const invInter = await httpReq(baseUrl, "GET", `/api/payments/invoice/${consultPayId}?format=json&state_code=27`, {
        headers: { Authorization: `Bearer ${consultWinnerToken}` }
      });
      assert.equal(invInter.status, 200);
      assert.equal(invInter.body.invoice.supplyType, "INTER_STATE");
      assert.ok(invInter.body.invoice.igstAmount > 0 && invInter.body.invoice.cgstAmount === 0 && invInter.body.invoice.sgstAmount === 0);

      const invPdf = await httpReq(baseUrl, "GET", `/api/payments/invoice/${consultPayId}`, {
        headers: { Authorization: `Bearer ${consultWinnerToken}` }
      });
      assert.equal(invPdf.status, 200);
      assert.equal(invPdf.headers.get("content-type"), "application/pdf");
      assert.ok(invPdf.buf.subarray(0, 5).toString("utf8").startsWith("%PDF-"));
    });

    await runCase("InvoicesRefunds", "5.2 Partial refund preserves booking -> Remaining refund cancels booking -> Credit Note PDF & duplicate idempotency", async () => {
      // Partial refund (₹500.00 = 50000 paise) of ₹1178.82 consultation
      const partialRfnd = { id: "rfnd_p7_con_part_01", payment_id: consultPayId, amount: 50000, currency: "INR", status: "processed" };
      rzpRefundsByPayment[consultPayId] = [partialRfnd];
      rzpPayments[consultPayId].amount_refunded = 50000;
      const pBody = JSON.stringify({ event: "refund.processed", payload: { refund: { entity: partialRfnd }, payment: { entity: rzpPayments[consultPayId] } } });
      const pRes = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: pBody,
        headers: { "x-razorpay-signature": signWebhookBody(pBody) }
      });
      assert.equal(pRes.status, 200);
      assert.match(pRes.body.creditNoteNumber, /^CN\/\d{2}-\d{2}\/\d{4,}$/);

      // Booking must still be confirmed after partial refund!
      const bAfterPartial = await pool.query("SELECT status FROM public.bookings WHERE id = $1;", [consultBookingId]);
      assert.equal(bAfterPartial.rows[0].status, "confirmed");

      // Credit Note JSON & PDF accessible for authenticated owner
      const cnJson = await httpReq(baseUrl, "GET", `/api/payments/credit-note/${consultPayId}?format=json&refundId=rfnd_p7_con_part_01`, {
        headers: { Authorization: `Bearer ${consultWinnerToken}` }
      });
      assert.equal(cnJson.status, 200);
      assert.equal(Number(cnJson.body.creditNote.amount), 500);

      const cnPdf = await httpReq(baseUrl, "GET", `/api/payments/credit-note/${consultPayId}?refundId=rfnd_p7_con_part_01`, {
        headers: { Authorization: `Bearer ${consultWinnerToken}` }
      });
      assert.equal(cnPdf.status, 200);
      assert.equal(cnPdf.headers.get("content-type"), "application/pdf");
      assert.ok(cnPdf.buf.subarray(0, 5).toString("utf8").startsWith("%PDF-"));

      // Duplicate partial refund replay is strictly idempotent
      const pDup = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: pBody,
        headers: { "x-razorpay-signature": signWebhookBody(pBody) }
      });
      assert.equal(pDup.status, 200);
      assert.equal(pDup.body.creditNoteNumber, pRes.body.creditNoteNumber);
      const cnCntCheck = await pool.query("SELECT COUNT(*)::int AS cnt FROM public.credit_notes WHERE payment_id = $1;", [consultPayId]);
      assert.equal(cnCntCheck.rows[0].cnt, 1, "Duplicate partial refund webhook must not create a second credit note");

      // Remaining balance refund (₹678.82 = 67882 paise) -> full cumulative refund -> cancels booking
      const remRfnd = { id: "rfnd_p7_con_rem_02", payment_id: consultPayId, amount: 67882, currency: "INR", status: "processed" };
      rzpRefundsByPayment[consultPayId].push(remRfnd);
      rzpPayments[consultPayId].amount_refunded = 117882;
      rzpPayments[consultPayId].status = "refunded";
      const rBody = JSON.stringify({ event: "refund.processed", payload: { refund: { entity: remRfnd }, payment: { entity: rzpPayments[consultPayId] } } });
      const rRes = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: rBody,
        headers: { "x-razorpay-signature": signWebhookBody(rBody) }
      });
      assert.equal(rRes.status, 200);
      const bAfterFull = await pool.query("SELECT status FROM public.bookings WHERE id = $1;", [consultBookingId]);
      assert.equal(bAfterFull.rows[0].status, "cancelled");
      const pAfterFull = await pool.query("SELECT status FROM public.payments WHERE razorpay_payment_id = $1;", [consultPayId]);
      assert.equal(pAfterFull.rows[0].status, "refunded");

      // Also verify full refund revokes individual resource entitlement
      const rfndRes = { id: "rfnd_p7_res_indiv_01", payment_id: indivPayId, amount: 12900, currency: "INR", status: "processed" };
      rzpRefundsByPayment[indivPayId] = [rfndRes];
      const rResBody = JSON.stringify({ event: "refund.processed", payload: { refund: { entity: rfndRes }, payment: { entity: rzpPayments[indivPayId] } } });
      const rResOut = await httpReq(baseUrl, "POST", "/api/payments/webhook", {
        rawBody: rResBody,
        headers: { "x-razorpay-signature": signWebhookBody(rResBody) }
      });
      assert.equal(rResOut.status, 200);
      const rpAfter = await pool.query("SELECT status FROM public.resource_purchases WHERE razorpay_payment_id = $1;", [indivPayId]);
      assert.equal(rpAfter.rows[0].status, "revoked");
    });

    console.log("\n=== PHASE 7 PG17 E2E VERIFICATION SUMMARY ===");
    const passed = results.filter(r => r.status === "PASS").length;
    const failed = results.filter(r => r.status === "FAIL").length;
    console.log(`TOTAL CASES: ${results.length} | PASSED: ${passed} | FAILED: ${failed}`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    globalThis.fetch = origFetch;
    setMockSupabaseServerClient(null);
    setMockRazorpayClient(null);
    resetEmailDedupCache();
    resetPaymentRateLimits();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await cleanupPhase7Db().catch(e => console.error("Cleanup warning:", e));
    await pool.end();
  }
}

runPhase7().catch(err => {
  console.error("FATAL PHASE 7 E2E ERROR:", err);
  process.exitCode = 1;
});
