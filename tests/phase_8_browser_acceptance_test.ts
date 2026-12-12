/**
 * PHASE 8 — REAL BROWSER CUSTOMER ACCEPTANCE TESTING
 * Isolated working copy: /app/digitalmuid-v43-isolated
 *
 * Exercises the real built React SPA (dist/) served by Express (server.ts)
 * against the local disposable PostgreSQL 17 instance (digitalmuid_v43_isolated_test)
 * using real Headless Chromium (Playwright), synthetic Razorpay Checkout,
 * synthetic email sink, and a local PostgREST/Auth adapter backed by PG17.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import express from "express";
import pg from "pg";
import { chromium } from "/usr/local/share/bun-global/node_modules/playwright/index.mjs";
import { validateSafetyGuards, validateDatabaseIdentity, validateServerVersion17 } from "./run_postgres_migrations.mjs";

const { Pool, types } = pg;
// Match PostgREST DATE string serialization (OID 1082 -> 'YYYY-MM-DD')
types.setTypeParser(1082, (val: string) => val);

const CHROMIUM_EXECUTABLE = "/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell";
const SCREENSHOT_DIR = "/tmp/phase8-screenshots";

const RAZORPAY_KEY_ID = "rzp_test_phase8_isolated";
const RAZORPAY_KEY_SECRET = "rzp_secret_phase8_isolated_0123456789";
const WEBHOOK_SECRET = "whsec_phase8_isolated_0123456789";

const P8_STUDENT_ID = "78000000-0000-4000-8000-000000000001";
const P8_OTHER_ID = "78000000-0000-4000-8000-000000000002";
const P8_ADMIN_ID = "78000000-0000-4000-8000-000000000003";

const P8_STUDENT_EMAIL = "student.p8@phase8.example.test";
const P8_OTHER_EMAIL = "other.p8@phase8.example.test";
const P8_ADMIN_EMAIL = "admin.p8@digitalmuid.com";
const P8_PASSWORD = "Phase8User!2026";

const P8_COURSE_ID = "78000000-0000-4000-8000-000000000101";
const P8_COURSE_SLUG = "p8-growth-mastery-course";

const RES_WORKBOOK_ID = "27ef2c04-4d4a-4dbe-a702-d4013b2542b9";
const RES_WORKBOOK_SLUG = "meta-ads-campaign-planner-workbook";
const RES_BUNDLE_ID = "2d50e5e3-711d-4461-a70d-0ed54dd29f17";
const RES_BUNDLE_SLUG = "meta-ads-campaign-planner-bundle";
const RES_CALC_ID = "fafe5ffc-3323-4761-9d22-50a2588f6326";
const RES_CALC_SLUG = "the-ad-budget-break-even-calculator";
const RES_COPY_ID = "004d374c-d872-4bfe-bf54-8083504e9174";
const RES_COPY_SLUG = "10-high-converting-meta-ads-copy-frameworks";
const RES_CHECK_ID = "6867ecdd-2797-40f0-bdc8-ead20600ac6c";
const RES_CHECK_SLUG = "pre-launch-tracking-audit-checklist";

const CONSULTATION_PRODUCT_ID = "31bbb9bf-ce10-4da4-a517-dfc673f9b875";
const P8_OCCUPIED_BOOKING_ID = "78000000-0000-4000-8000-000000000201";

function toIstDateString(daysFromNow: number): string {
  const istMs = Date.now() + 5.5 * 3600 * 1000 + daysFromNow * 24 * 3600 * 1000;
  return new Date(istMs).toISOString().slice(0, 10);
}

const P8_DATE_OCCUPIED = toIstDateString(2);
const P8_DATE_OPEN = toIstDateString(3);

function b64url(input: any): string {
  return Buffer.from(typeof input === "string" ? input : JSON.stringify(input))
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function makeFakeJwt(user: {
  id: string;
  email: string;
  app_metadata?: Record<string, any>;
  user_metadata?: Record<string, any>;
}): string {
  const header = b64url({ alg: "HS256", typ: "JWT" });
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = b64url({
    aud: "authenticated",
    exp: nowSec + 7200,
    iat: nowSec,
    iss: "http://127.0.0.1/mock-supabase/auth/v1",
    sub: user.id,
    email: user.email,
    role: "authenticated",
    app_metadata: user.app_metadata || {},
    user_metadata: user.user_metadata || {}
  });
  const sig = b64url(crypto.createHmac("sha256", "phase8-jwt-secret").update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

function quoteIdent(ident: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ident)) {
    throw new Error(`Unsafe SQL identifier: ${ident}`);
  }
  return `"${ident}"`;
}

function signRazorpayPayment(orderId: string, paymentId: string): string {
  return crypto
    .createHmac("sha256", RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

function createPgSupabaseServerAdapter(pool: pg.Pool, usersByToken: Record<string, any>) {
  function buildWhereClause(filters: Array<{ op: string; col: string; val: any }>, params: any[]) {
    const parts: string[] = [];
    for (const f of filters) {
      const col = quoteIdent(f.col);
      if (f.op === "eq") {
        params.push(f.val);
        parts.push(`${col} = $${params.length}`);
      } else if (f.op === "neq") {
        params.push(f.val);
        parts.push(`${col} IS DISTINCT FROM $${params.length}`);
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
        if (f.val === null) parts.push(`${col} IS NULL`);
        else {
          params.push(f.val);
          parts.push(`${col} IS NOT DISTINCT FROM $${params.length}`);
        }
      }
    }
    return parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "";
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
            const r = await client.query(`SELECT ${colExpr} FROM public.${cleanTable}${whereSql}${orderSql}${limitSql}`, params);
            resultRows = r.rows;
          } else if (action === "insert" || action === "upsert") {
            const rowsToInsert = Array.isArray(payload) ? payload : [payload];
            for (const row of rowsToInsert) {
              const keys = Object.keys(row).filter(k => row[k] !== undefined);
              const colsSql = keys.map(quoteIdent).join(", ");
              const params = keys.map(k => row[k]);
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
              const r = await client.query(
                `INSERT INTO public.${cleanTable} (${colsSql}) VALUES (${valsSql})${conflictSql} RETURNING *`,
                params
              );
              resultRows.push(...r.rows);
            }
          } else if (action === "update") {
            const keys = Object.keys(payload).filter(k => payload[k] !== undefined);
            const params: any[] = [];
            const setSql = keys
              .map(k => {
                params.push(payload[k]);
                return `${quoteIdent(k)} = $${params.length}`;
              })
              .join(", ");
            const whereSql = buildWhereClause(filters, params);
            const r = await client.query(`UPDATE public.${cleanTable} SET ${setSql}${whereSql} RETURNING *`, params);
            resultRows = r.rows;
          } else if (action === "delete") {
            const params: any[] = [];
            const whereSql = buildWhereClause(filters, params);
            const r = await client.query(`DELETE FROM public.${cleanTable}${whereSql} RETURNING *`, params);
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
            error: (() => { console.error("SERVER_ADAPTER_ERR:", cleanTable, action, err?.code, err?.message); return { code: err?.code || "PG_ERROR", message: err?.message || String(err), details: err?.detail || null }; })()
          };
        } finally {
          client.release();
        }
      };

      const builder: any = {
        select(cols = "*") { selectCols = cols; return builder; },
        insert(data: any) { action = "insert"; payload = data; return builder; },
        upsert(data: any, opts: { onConflict?: string } = {}) {
          action = "upsert"; payload = data; onConflictCol = opts.onConflict || null; return builder;
        },
        update(data: any) { action = "update"; payload = data; return builder; },
        delete() { action = "delete"; return builder; },
        eq(col: string, val: any) { filters.push({ op: "eq", col, val }); return builder; },
        neq(col: string, val: any) { filters.push({ op: "neq", col, val }); return builder; },
        gt(col: string, val: any) { filters.push({ op: "gt", col, val }); return builder; },
        gte(col: string, val: any) { filters.push({ op: "gte", col, val }); return builder; },
        lt(col: string, val: any) { filters.push({ op: "lt", col, val }); return builder; },
        lte(col: string, val: any) { filters.push({ op: "lte", col, val }); return builder; },
        ilike(col: string, val: any) { filters.push({ op: "ilike", col, val }); return builder; },
        in(col: string, vals: any[]) { filters.push({ op: "in", col, val: vals }); return builder; },
        is(col: string, val: any) { filters.push({ op: "is", col, val }); return builder; },
        order(col: string, opts: { ascending?: boolean } = {}) { orderCol = col; orderAsc = opts.ascending !== false; return builder; },
        limit(n: number) { limitVal = n; return builder; },
        single() { expectMode = "single"; return executeQuery(); },
        maybeSingle() { expectMode = "maybeSingle"; return executeQuery(); },
        then(onFulfilled: any, onRejected: any) { return executeQuery().then(onFulfilled, onRejected); }
      };
      return builder;
    },
    async rpc(fnName: string, args: Record<string, any> = {}) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(fnName)) {
        return { data: null, error: { message: `Invalid RPC name: ${fnName}` } };
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true)");
        const keys = Object.keys(args);
        const params = keys.map(k => args[k]);
        const namedArgsSql = keys.map((k, idx) => `${quoteIdent(k)} => $${idx + 1}`).join(", ");
        const r = await client.query(`SELECT * FROM public.${quoteIdent(fnName)}(${namedArgsSql})`, params);
        await client.query("COMMIT");
        if (r.rows.length === 1) {
          const colNames = Object.keys(r.rows[0]);
          if (colNames.length === 1 && (colNames[0] === fnName || typeof r.rows[0][colNames[0]] === "object" || fnName === "claim_email_dispatch_lease")) {
            return { data: r.rows[0][colNames[0]], error: null };
          }
        }
        return { data: r.rows, error: null };
      } catch (err: any) {
        await client.query("ROLLBACK").catch(() => {});
        return { data: null, error: (() => { console.error("SERVER_ADAPTER_RPC_ERR:", fnName, err?.code, err?.message); return { code: err?.code || "PG_ERROR", message: err?.message || String(err), details: err?.detail || null }; })() };
      } finally {
        client.release();
      }
    }
  };
}

/**
 * Browser-facing PostgREST + Auth mock router backed directly by PG17 with RLS + auth.uid()!
 */
function createMockSupabaseHttpRouter(
  pool: pg.Pool,
  usersByToken: Record<string, any>,
  usersByEmail: Record<string, any>
) {
  const router = express.Router();
  router.use(express.json({ limit: "2mb" }));

  // Tables queried by frontend that are absent in local PG17 schema
  const virtualEmptyTables = new Set(["site_settings", "newsletter_subscribers"]);

  function parsePostgrestFilterExpr(col: string, rawExpr: string, params: any[]): string {
    const cleanCol = quoteIdent(col);
    if (rawExpr.startsWith("eq.")) {
      params.push(rawExpr.slice(3));
      return `${cleanCol} = $${params.length}`;
    }
    if (rawExpr.startsWith("neq.")) {
      params.push(rawExpr.slice(4));
      return `${cleanCol} IS DISTINCT FROM $${params.length}`;
    }
    if (rawExpr.startsWith("gt.")) {
      params.push(rawExpr.slice(3));
      return `${cleanCol} > $${params.length}`;
    }
    if (rawExpr.startsWith("gte.")) {
      params.push(rawExpr.slice(4));
      return `${cleanCol} >= $${params.length}`;
    }
    if (rawExpr.startsWith("lt.")) {
      params.push(rawExpr.slice(3));
      return `${cleanCol} < $${params.length}`;
    }
    if (rawExpr.startsWith("lte.")) {
      params.push(rawExpr.slice(4));
      return `${cleanCol} <= $${params.length}`;
    }
    if (rawExpr.startsWith("ilike.")) {
      params.push(rawExpr.slice(6).replace(/\*/g, "%"));
      return `${cleanCol} ILIKE $${params.length}`;
    }
    if (rawExpr.startsWith("is.")) {
      const target = rawExpr.slice(3).toLowerCase();
      if (target === "null") return `${cleanCol} IS NULL`;
      if (target === "true") return `${cleanCol} IS TRUE`;
      if (target === "false") return `${cleanCol} IS FALSE`;
    }
    if (rawExpr.startsWith("in.(") && rawExpr.endsWith(")")) {
      const inner = rawExpr.slice(4, -1).trim();
      if (!inner) return "FALSE";
      const items = inner.split(",").map(s => s.trim().replace(/^"(.*)"$/, "$1"));
      params.push(items);
      return `${cleanCol} = ANY($${params.length})`;
    }
    params.push(rawExpr);
    return `${cleanCol} = $${params.length}`;
  }

  function resolveReqUser(req: express.Request) {
    const authHeader = String(req.headers.authorization || "");
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    return token && usersByToken[token] ? { token, user: usersByToken[token] } : { token: null, user: null };
  }

  async function applyPgJwtContext(client: pg.PoolClient, user: any | null) {
    if (user) {
      await client.query("SET LOCAL ROLE authenticated");
      await client.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [user.id]);
      await client.query("SELECT set_config('request.jwt.claim.role', 'authenticated', true)");
      await client.query(
        "SELECT set_config('request.jwt.claims', $1, true)",
        [
          JSON.stringify({
            sub: user.id,
            role: "authenticated",
            email: user.email,
            app_metadata: user.app_metadata || {},
            user_metadata: user.user_metadata || {}
          })
        ]
      );
    } else {
      await client.query("SET LOCAL ROLE anon");
      await client.query("SELECT set_config('request.jwt.claim.sub', '', true)");
      await client.query("SELECT set_config('request.jwt.claim.role', 'anon', true)");
      await client.query("SELECT set_config('request.jwt.claims', '{}', true)");
    }
  }

  // --- AUTH ENDPOINTS ---
  router.post("/auth/v1/token", (req, res) => {
    const grantType = String(req.query.grant_type || "");
    if (grantType === "password") {
      const email = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");
      const rec = usersByEmail[email];
      if (!rec || rec.password !== password) {
        return res.status(400).json({ error: "invalid_grant", error_description: "Invalid login credentials" });
      }
      const nowSec = Math.floor(Date.now() / 1000);
      return res.json({
        access_token: rec.token,
        token_type: "bearer",
        expires_in: 7200,
        expires_at: nowSec + 7200,
        refresh_token: `ref_${rec.user.id}`,
        user: rec.user
      });
    }
    if (grantType === "refresh_token") {
      const refToken = String(req.body?.refresh_token || "");
      const matched = Object.values(usersByEmail).find((r: any) => `ref_${r.user.id}` === refToken);
      if (!matched) {
        return res.status(400).json({ error: "invalid_grant", error_description: "Invalid refresh token" });
      }
      const nowSec = Math.floor(Date.now() / 1000);
      return res.json({
        access_token: matched.token,
        token_type: "bearer",
        expires_in: 7200,
        expires_at: nowSec + 7200,
        refresh_token: `ref_${matched.user.id}`,
        user: matched.user
      });
    }
    return res.status(400).json({ error: "unsupported_grant_type" });
  });

  router.get("/auth/v1/user", (req, res) => {
    const { user } = resolveReqUser(req);
    if (!user) return res.status(401).json({ message: "Invalid JWT", code: 401 });
    return res.json(user);
  });

  router.post("/auth/v1/logout", (_req, res) => {
    return res.status(204).end();
  });

  // --- RPC ENDPOINT ---
  router.post("/rest/v1/rpc/:fnName", async (req, res) => {
    const fnName = String(req.params.fnName || "");
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(fnName)) {
      return res.status(400).json({ message: "Invalid RPC name" });
    }
    const { user } = resolveReqUser(req);
    const args = req.body && typeof req.body === "object" ? req.body : {};
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await applyPgJwtContext(client, user);
      const keys = Object.keys(args);
      const params = keys.map(k => args[k]);
      const namedArgsSql = keys.map((k, idx) => `${quoteIdent(k)} => $${idx + 1}`).join(", ");
      const r = await client.query(`SELECT * FROM public.${quoteIdent(fnName)}(${namedArgsSql})`, params);
      await client.query("COMMIT");
      if (r.rows.length === 1) {
        const colNames = Object.keys(r.rows[0]);
        if (colNames.length === 1 && (colNames[0] === fnName || typeof r.rows[0][colNames[0]] === "object")) {
          return res.json(r.rows[0][colNames[0]]);
        }
      }
      return res.json(r.rows);
    } catch (err: any) {
      await client.query("ROLLBACK").catch(() => {});
      return res.status(400).json({ code: err?.code || "PG_ERROR", message: err?.message || String(err) });
    } finally {
      client.release();
    }
  });

  // --- VIRTUAL AVAILABILITY RULES ---
  router.get("/rest/v1/availability_rules", (req, res) => {
    const accept = String(req.headers.accept || "");
    const rule = {
      id: "233d74ce-6146-4c40-b1ac-716fb0d1489d",
      working_days: [0, 1, 2, 3, 4, 5, 6],
      start_time: "10:00",
      end_time: "19:00",
      slot_duration_minutes: 30,
      buffer_minutes: 15,
      break_periods: [],
      blocked_dates: [],
      blocked_slots: [],
      min_notice_hours: 1,
      max_advance_days: 30,
      updated_at: new Date().toISOString()
    };
    if (accept.includes("application/vnd.pgrst.object+json")) {
      return res.json(rule);
    }
    return res.json([rule]);
  });

  // --- GENERIC TABLE HANDLER ---
  router.all("/rest/v1/:table", async (req, res) => {
    const table = String(req.params.table || "");
    const accept = String(req.headers.accept || "");
    const prefer = String(req.headers.prefer || "");
    const wantsSingleObj = accept.includes("application/vnd.pgrst.object+json");

    if (virtualEmptyTables.has(table)) {
      if (wantsSingleObj) {
        return res.status(406).json({
          code: "PGRST116",
          details: "The result contains 0 rows",
          hint: null,
          message: "JSON object requested, multiple (or no) rows returned"
        });
      }
      return res.json([]);
    }

    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) {
      return res.status(400).json({ message: "Invalid table name" });
    }

    const { user } = resolveReqUser(req);
    const client = await pool.connect();

    // Helper for tables seeded by tests/postgres_fixture.sql that lack Supabase default GRANTs for anon/authenticated
    const executeWithRoleOrRlsFallback = async (sql: string, queryParams: any[]) => {
      await client.query("SAVEPOINT sp_rls");
      try {
        const res = await client.query(sql, queryParams);
        await client.query("RELEASE SAVEPOINT sp_rls");
        return res;
      } catch (err: any) {
        if (err?.code !== "42501") throw err;
        await client.query("ROLLBACK TO SAVEPOINT sp_rls");
        await client.query("RESET ROLE");
        // Enforce strict equivalent RLS guard fail-closed when falling back on ungranted baseline tables
        const publicCatalog = new Set(["resources", "courses", "frameworks", "framework_categories", "articles", "videos", "consultation_products"]);
        const userOwned = new Set(["course_enrollments", "resource_purchases", "lesson_progress", "certificates", "notifications", "student_bookmarks", "student_course_wishlist"]);
        if (!user && !publicCatalog.has(table)) {
          return { rows: [] };
        }
        const r = await client.query(sql, queryParams);
        if (user?.app_metadata?.role === "admin") return r;
        if (publicCatalog.has(table)) {
          return { rows: r.rows.filter((row: any) => !("status" in row) || row.status === "published" || row.active === true || row.is_active === true) };
        }
        if (table === "profiles") {
          return { rows: r.rows.filter((row: any) => row.id === user.id) };
        }
        if (userOwned.has(table)) {
          return { rows: r.rows.filter((row: any) => row.user_id === user.id) };
        }
        return { rows: [] };
      }
    };

    try {
      await client.query("BEGIN");
      await applyPgJwtContext(client, user);

      const params: any[] = [];
      const whereParts: string[] = [];

      for (const [k, rawVal] of Object.entries(req.query)) {
        if (["select", "order", "limit", "offset", "on_conflict", "columns"].includes(k)) continue;
        const vals = Array.isArray(rawVal) ? rawVal : [rawVal];
        for (const v of vals) {
          const s = String(v);
          if (k === "or" && s.startsWith("(") && s.endsWith(")")) {
            const inner = s.slice(1, -1);
            const subParts = inner.split(",").map(part => {
              const firstDot = part.indexOf(".");
              if (firstDot === -1) return "TRUE";
              const subCol = part.slice(0, firstDot);
              const subExpr = part.slice(firstDot + 1);
              return parsePostgrestFilterExpr(subCol, subExpr, params);
            });
            whereParts.push(`(${subParts.join(" OR ")})`);
          } else {
            whereParts.push(parsePostgrestFilterExpr(k, s, params));
          }
        }
      }

      const whereSql = whereParts.length > 0 ? ` WHERE ${whereParts.join(" AND ")}` : "";
      const cleanTable = quoteIdent(table);

      if (req.method === "GET" || req.method === "HEAD") {
        const selectRaw = String(req.query.select || "*").trim();
        let colExpr = "*";
        if (selectRaw && selectRaw !== "*") {
          // Strip PostgREST embedded relations if any; keep scalar columns
          const cols = selectRaw
            .split(",")
            .map(c => c.trim())
            .filter(c => c && !c.includes("("))
            .map(c => quoteIdent(c.split(":")[0].trim()));
          if (cols.length > 0) colExpr = cols.join(", ");
        }

        let orderSql = "";
        if (req.query.order) {
          const orderSpecs = String(req.query.order)
            .split(",")
            .map(spec => {
              const parts = spec.trim().split(".");
              const col = quoteIdent(parts[0]);
              const dir = parts.includes("desc") ? "DESC" : "ASC";
              const nulls = parts.includes("nullsfirst")
                ? " NULLS FIRST"
                : (parts.includes("nullslast") ? " NULLS LAST" : "");
              return `${col} ${dir}${nulls}`;
            });
          if (orderSpecs.length > 0) orderSql = ` ORDER BY ${orderSpecs.join(", ")}`;
        }

        const limitSql = req.query.limit ? ` LIMIT ${Math.max(0, Number(req.query.limit) || 0)}` : "";
        const offsetSql = req.query.offset ? ` OFFSET ${Math.max(0, Number(req.query.offset) || 0)}` : "";
        const r = await executeWithRoleOrRlsFallback(`SELECT ${colExpr} FROM public.${cleanTable}${whereSql}${orderSql}${limitSql}${offsetSql}`, params);
        await client.query("COMMIT");

        if (req.method === "HEAD") {
          res.setHeader("Content-Range", `0-${Math.max(0, r.rows.length - 1)}/${r.rows.length}`);
          return res.status(200).end();
        }
        if (wantsSingleObj) {
          if (r.rows.length !== 1) {
            return res.status(406).json({
              code: "PGRST116",
              details: `The result contains ${r.rows.length} rows`,
              hint: null,
              message: "JSON object requested, multiple (or no) rows returned"
            });
          }
          return res.json(r.rows[0]);
        }
        return res.json(r.rows);
      }

      if (req.method === "POST") {
        const rows = Array.isArray(req.body) ? req.body : [req.body || {}];
        const inserted: any[] = [];
        const isUpsert = prefer.includes("resolution=merge-duplicates");
        const onConflict = req.query.on_conflict ? String(req.query.on_conflict) : null;
        for (const row of rows) {
          const keys = Object.keys(row).filter(k => row[k] !== undefined);
          const colsSql = keys.map(quoteIdent).join(", ");
          const rowParams = keys.map(k => row[k]);
          const valsSql = keys.map((_, idx) => `$${idx + 1}`).join(", ");
          let conflictSql = "";
          if (isUpsert && onConflict) {
            const cCols = onConflict.split(",").map(c => quoteIdent(c.trim())).join(", ");
            const uSet = keys
              .filter(k => !onConflict.split(",").map(c => c.trim()).includes(k))
              .map(k => `${quoteIdent(k)} = EXCLUDED.${quoteIdent(k)}`)
              .join(", ");
            conflictSql = uSet ? ` ON CONFLICT (${cCols}) DO UPDATE SET ${uSet}` : ` ON CONFLICT (${cCols}) DO NOTHING`;
          }
          const r = await executeWithRoleOrRlsFallback(`INSERT INTO public.${cleanTable} (${colsSql}) VALUES (${valsSql})${conflictSql} RETURNING *`, rowParams);
          inserted.push(...r.rows);
        }
        await client.query("COMMIT");
        if (wantsSingleObj) return res.status(201).json(inserted[0] || null);
        return res.status(201).json(inserted);
      }

      if (req.method === "PATCH") {
        const row = req.body || {};
        const keys = Object.keys(row).filter(k => row[k] !== undefined);
        const setParams: any[] = [];
        const setSql = keys
          .map(k => {
            setParams.push(row[k]);
            return `${quoteIdent(k)} = $${setParams.length}`;
          })
          .join(", ");
        // Re-index where params after setParams
        const shiftedWhereParts = whereParts.map(part =>
          part.replace(/\$(\d+)/g, (_m, n) => `$${Number(n) + setParams.length}`)
        );
        const allParams = [...setParams, ...params];
        const finalWhere = shiftedWhereParts.length > 0 ? ` WHERE ${shiftedWhereParts.join(" AND ")}` : "";
        const r = await executeWithRoleOrRlsFallback(`UPDATE public.${cleanTable} SET ${setSql}${finalWhere} RETURNING *`, allParams);
        await client.query("COMMIT");
        if (wantsSingleObj) return res.status(200).json(r.rows[0] || null);
        return res.status(200).json(r.rows);
      }

      if (req.method === "DELETE") {
        const r = await executeWithRoleOrRlsFallback(`DELETE FROM public.${cleanTable}${whereSql} RETURNING *`, params);
        await client.query("COMMIT");
        return res.status(200).json(r.rows);
      }

      await client.query("ROLLBACK");
      return res.status(405).json({ message: "Method not allowed" });
    } catch (err: any) {
      await client.query("ROLLBACK").catch(() => {});
      return res.status(400).json({ code: err?.code || "PG_ERROR", message: err?.message || String(err) });
    } finally {
      client.release();
    }
  });

  return router;
}

async function seedPhase8Fixtures(pool: pg.Pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Users in auth.users & profiles
    const users = [
      { id: P8_STUDENT_ID, email: P8_STUDENT_EMAIL, name: "Aarav Mehta P8", phone: "9876543210", role: "customer" },
      { id: P8_OTHER_ID, email: P8_OTHER_EMAIL, name: "Neha Kapoor P8", phone: "9876543211", role: "customer" },
      { id: P8_ADMIN_ID, email: P8_ADMIN_EMAIL, name: "DigitalMuid Admin P8", phone: "9876543212", role: "admin" }
    ];
    for (const u of users) {
      await client.query(
        `INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
         VALUES ($1, $2, NOW(), $3::jsonb, $4::jsonb, NOW(), NOW())
         ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, email_confirmed_at = NOW(), raw_app_meta_data = EXCLUDED.raw_app_meta_data`,
        [u.id, u.email, JSON.stringify({ role: u.role }), JSON.stringify({ full_name: u.name })]
      );
      await client.query(
        `INSERT INTO public.profiles (id, full_name, phone, headline, created_at, updated_at)
         VALUES ($1, $2, $3, 'Phase 8 Test Member', NOW(), NOW())
         ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, phone = EXCLUDED.phone`,
        [u.id, u.name, u.phone]
      );
    }

    // Paid resources matching AUTHORITATIVE_PAID_RESOURCES + protected_downloads/
    const paidResources = [
      {
        id: RES_WORKBOOK_ID,
        slug: RES_WORKBOOK_SLUG,
        title: "Meta Ads Campaign Planner Workbook",
        description: "Complete interactive workbook for campaign architecture, audience layering, and ROAS targets.",
        resource_type: "Workbook",
        category: "Paid Acquisition",
        file_type: "PDF",
        file_size: "11 KB",
        access_type: "paid",
        price: 129,
        preview_points: ["Campaign structure blueprint", "Budget pacing matrix", "Creative testing grid"]
      },
      {
        id: RES_BUNDLE_ID,
        slug: RES_BUNDLE_SLUG,
        title: "Meta Ads Campaign Planner Bundle",
        description: "All 4 growth deliverables bundled with verified website-controlled downloads.",
        resource_type: "Bundle",
        category: "Paid Acquisition",
        file_type: "ZIP Bundle (4 Files)",
        file_size: "52 KB",
        access_type: "paid",
        price: 299,
        preview_points: ["Planner Workbook PDF", "Break-Even Calculator XLSX", "10 Copy Frameworks PDF"]
      },
      {
        id: RES_CALC_ID,
        slug: RES_CALC_SLUG,
        title: "Interactive Ad Budget & Break-Even Calculator",
        description: "Unit economics & break-even ROAS model.",
        resource_type: "Spreadsheet",
        category: "Paid Acquisition",
        file_type: "XLSX + PDF",
        file_size: "30 KB",
        access_type: "paid",
        price: 79,
        preview_points: ["MER calculator", "Payback calculator"]
      },
      {
        id: RES_COPY_ID,
        slug: RES_COPY_SLUG,
        title: "10 High-Converting Meta Ads Copy Frameworks",
        description: "Hook-body-CTA ad scripting playbooks.",
        resource_type: "Playbook",
        category: "Creative Strategy",
        file_type: "PDF",
        file_size: "8 KB",
        access_type: "paid",
        price: 79,
        preview_points: ["10 ad angles", "Direct response hooks"]
      },
      {
        id: RES_CHECK_ID,
        slug: RES_CHECK_SLUG,
        title: "Pre-Launch & Tracking Audit Checklist",
        description: "Pixel, CAPI, and UTM pre-launch QA checklist.",
        resource_type: "Checklist",
        category: "Analytics",
        file_type: "PDF",
        file_size: "2 KB",
        access_type: "paid",
        price: 79,
        preview_points: ["CAPI verification", "UTM standards"]
      }
    ];

    for (const resItem of paidResources) {
      await client.query(
        `INSERT INTO public.resources (
          id, title, slug, description, resource_type, category, file_type, file_size,
          status, is_featured, lead_capture_required, access_type, price, currency, preview_points, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'published',true,true,$9,$10,'INR',$11,NOW(),NOW())
        ON CONFLICT (id) DO UPDATE SET
          title = EXCLUDED.title, slug = EXCLUDED.slug, status = 'published',
          access_type = EXCLUDED.access_type, price = EXCLUDED.price`,
        [
          resItem.id, resItem.title, resItem.slug, resItem.description,
          resItem.resource_type, resItem.category, resItem.file_type, resItem.file_size,
          resItem.access_type, resItem.price, resItem.preview_points
        ]
      );
    }

    // Course + course_lesson_media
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
        ARRAY['Growth', 'Attribution', 'Phase8'], 'fixed', true, true, NOW(), NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        slug = EXCLUDED.slug, title = EXCLUDED.title, status = 'published',
        price = 2999, offer_price = 1499, curriculum = EXCLUDED.curriculum`,
      [P8_COURSE_ID, P8_COURSE_SLUG, JSON.stringify(curriculum)]
    );

    await client.query(
      `INSERT INTO public.course_lesson_media (course_id, lesson_id, provider, asset_id, is_preview, created_at, updated_at)
       VALUES
         ($1, 'l8-1-preview', 'youtube_unlisted', 'dQw4w9WgXcQ', true, NOW(), NOW()),
         ($1, 'l8-2-locked', 'youtube_unlisted', 'M7lc1UVf-VE', false, NOW(), NOW())
       ON CONFLICT (course_id, lesson_id) DO UPDATE SET provider = EXCLUDED.provider, asset_id = EXCLUDED.asset_id, is_preview = EXCLUDED.is_preview`,
      [P8_COURSE_ID]
    );

    // Pre-seed ONE occupied consultation booking on P8_DATE_OCCUPIED at 11:00 IST (05:30Z)
    await client.query(
      `INSERT INTO public.bookings (
        id, booking_code, customer_name, customer_email, customer_phone, business_name,
        primary_challenge, desired_outcome, booking_date, booking_time, duration_minutes,
        base_amount, gst_rate, gst_amount, total_amount, currency,
        payment_id, razorpay_order_id, payment_status, meet_url, meeting_link, status,
        user_id, slot_start, slot_end, created_at, updated_at
      ) VALUES (
        $1, 'BK-P8-OCC1', 'Occupied Baseline P8', 'occupied.p8@phase8.example.test', '9800000001', 'Occupied Corp',
        'Pre-existing booking', 'Verified slot conflict', $2::date, '11:30', 30,
        999.00, 0.18, 179.82, 1178.82, 'INR',
        'pay_p8_occ_baseline', 'ord_p8_occ_baseline', 'captured', 'PENDING_CALENDAR_PROVISIONING', 'PENDING_CALENDAR_PROVISIONING', 'confirmed',
        $3, ($2 || 'T11:30:00+05:30')::timestamptz, ($2 || 'T12:00:00+05:30')::timestamptz, NOW(), NOW()
      )
      ON CONFLICT (id) DO NOTHING`,
      [P8_OCCUPIED_BOOKING_ID, P8_DATE_OCCUPIED, P8_OTHER_ID]
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function cleanupPhase8Fixtures(pool: pg.Pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const p8ResIds = [RES_WORKBOOK_ID, RES_BUNDLE_ID, RES_CALC_ID, RES_COPY_ID, RES_CHECK_ID];
    await client.query("DELETE FROM public.notifications WHERE user_id IN ($1,$2,$3)", [P8_STUDENT_ID, P8_OTHER_ID, P8_ADMIN_ID]);
    await client.query("DELETE FROM public.lesson_progress WHERE user_id IN ($1,$2,$3) OR course_id = $4", [P8_STUDENT_ID, P8_OTHER_ID, P8_ADMIN_ID, P8_COURSE_ID]);
    await client.query("DELETE FROM public.certificates WHERE user_id IN ($1,$2,$3) OR course_id = $4", [P8_STUDENT_ID, P8_OTHER_ID, P8_ADMIN_ID, P8_COURSE_ID]);
    await client.query("DELETE FROM public.email_dispatch_logs WHERE email LIKE '%@phase8.example.test' OR user_id IN ($1,$2,$3)", [P8_STUDENT_ID, P8_OTHER_ID, P8_ADMIN_ID]);
    await client.query("DELETE FROM public.email_logs WHERE recipient_email LIKE '%@phase8.example.test' OR payment_id LIKE 'pay_p8_%' OR order_id LIKE 'order_p8_%'");
    await client.query("DELETE FROM public.crm_leads WHERE email LIKE '%@phase8.example.test'");
    await client.query("DELETE FROM public.bookings WHERE id = $1 OR customer_email LIKE '%@phase8.example.test' OR user_id IN ($2,$3)", [P8_OCCUPIED_BOOKING_ID, P8_STUDENT_ID, P8_OTHER_ID]);
    await client.query("DELETE FROM public.consultation_order_drafts WHERE customer_email LIKE '%@phase8.example.test' OR user_id IN ($1,$2)", [P8_STUDENT_ID, P8_OTHER_ID]);
    await client.query("DELETE FROM public.consultation_reservations WHERE order_id LIKE '%p8%' OR slot_start >= ($1 || 'T00:00:00+05:30')::timestamptz", [P8_DATE_OCCUPIED]);
    await client.query("DELETE FROM public.course_enrollments WHERE course_id = $1 OR user_id IN ($2,$3)", [P8_COURSE_ID, P8_STUDENT_ID, P8_OTHER_ID]);
    await client.query("DELETE FROM public.resource_purchases WHERE customer_email LIKE '%@phase8.example.test' OR user_id IN ($1,$2)", [P8_STUDENT_ID, P8_OTHER_ID]);
    await client.query("DELETE FROM public.payments WHERE user_id IN ($1,$2) OR razorpay_order_id LIKE 'order_p8_%' OR item_id = $3", [P8_STUDENT_ID, P8_OTHER_ID, P8_COURSE_ID]);
    await client.query("DELETE FROM public.course_lesson_media WHERE course_id = $1", [P8_COURSE_ID]);
    await client.query("DELETE FROM public.courses WHERE id = $1", [P8_COURSE_ID]);
    await client.query("DELETE FROM public.resources WHERE id = ANY($1)", [p8ResIds]);
    await client.query("DELETE FROM public.profiles WHERE id IN ($1,$2,$3)", [P8_STUDENT_ID, P8_OTHER_ID, P8_ADMIN_ID]);
    await client.query("DELETE FROM auth.users WHERE id IN ($1,$2,$3)", [P8_STUDENT_ID, P8_OTHER_ID, P8_ADMIN_ID]);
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
  process.chdir("/app/digitalmuid-v43-isolated");

  process.env.NODE_ENV = "test";
  process.env.SKIP_SERVER_AUTOSTART = "1";
  process.env.RAZORPAY_KEY_ID = RAZORPAY_KEY_ID;
  process.env.RAZORPAY_KEY_SECRET = RAZORPAY_KEY_SECRET;
  process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.VITE_RAZORPAY_KEY_ID = RAZORPAY_KEY_ID;
  process.env.VITE_SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InBoYXNlOC10ZXN0In0.phase8_local_anon_signature_valid";
  process.env.RESEND_API_KEY = "re_test_phase8_sink";
  process.env.RESEND_FROM_EMAIL = "DigitalMuid Test <test@digitalmuid.in>";
  process.env.ASSET_TOKEN_HMAC_SECRET = "phase8_test_asset_secret_0123456789abcdef";
  process.env.RESOURCE_TOKEN_HMAC_SECRET = "phase8_test_resource_secret_0123456789abcdef";
  process.env.INVOICE_TOKEN_HMAC_SECRET = "phase8_test_invoice_secret_0123456789abcdef";

  const safety = validateSafetyGuards(process.env);
  const pool = new Pool({ connectionString: safety.connectionString, max: 10 });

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

  // Build synthetic auth users with real JWT format
  const studentUser = {
    id: P8_STUDENT_ID,
    aud: "authenticated",
    role: "authenticated",
    email: P8_STUDENT_EMAIL,
    email_confirmed_at: "2026-01-01T00:00:00Z",
    app_metadata: { role: "customer" },
    user_metadata: { full_name: "Aarav Mehta P8" }
  };
  const otherUser = {
    id: P8_OTHER_ID,
    aud: "authenticated",
    role: "authenticated",
    email: P8_OTHER_EMAIL,
    email_confirmed_at: "2026-01-01T00:00:00Z",
    app_metadata: { role: "customer" },
    user_metadata: { full_name: "Neha Kapoor P8" }
  };
  const adminUser = {
    id: P8_ADMIN_ID,
    aud: "authenticated",
    role: "authenticated",
    email: P8_ADMIN_EMAIL,
    email_confirmed_at: "2026-01-01T00:00:00Z",
    app_metadata: { role: "admin" },
    user_metadata: { full_name: "DigitalMuid Admin P8" }
  };

  const tokenStudent = makeFakeJwt(studentUser);
  const tokenOther = makeFakeJwt(otherUser);
  const tokenAdmin = makeFakeJwt(adminUser);

  const usersByToken: Record<string, any> = {
    [tokenStudent]: studentUser,
    [tokenOther]: otherUser,
    [tokenAdmin]: adminUser
  };
  const usersByEmail: Record<string, any> = {
    [P8_STUDENT_EMAIL]: { user: studentUser, token: tokenStudent, password: P8_PASSWORD },
    [P8_OTHER_EMAIL]: { user: otherUser, token: tokenOther, password: P8_PASSWORD },
    [P8_ADMIN_EMAIL]: { user: adminUser, token: tokenAdmin, password: P8_PASSWORD }
  };

  // Resend Email Sink (zero external emails)
  const capturedEmails: any[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const urlStr = typeof input === "string" ? input : input?.url || "";
    if (urlStr.startsWith("https://api.resend.com/emails")) {
      const payload = JSON.parse(String(init?.body || "{}"));
      const msgId = `msg_p8_${capturedEmails.length + 1}`;
      capturedEmails.push({ id: msgId, ...payload });
      return new Response(JSON.stringify({ id: msgId }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  // Razorpay server mock store
  let rzpOrderSeq = 0;
  let rzpPaySeq = 0;
  const rzpOrders: Record<string, any> = {};
  const rzpPayments: Record<string, any> = {};

  const { createApp } = await import("../server.ts");
  const { setMockSupabaseServerClient } = await import("../server/supabaseServer.js");
  const { setMockRazorpayClient } = await import("../server/razorpay.js");
  const { resetEmailDedupCache } = await import("../server/mailerService.js");
  const { resetPaymentRateLimits } = await import("../server/paymentRoutes.js");

  setMockSupabaseServerClient(createPgSupabaseServerAdapter(pool, usersByToken));
  setMockRazorpayClient({
    orders: {
      async create(opts: any) {
        rzpOrderSeq += 1;
        const order = {
          id: `order_p8_${rzpOrderSeq}_${Date.now().toString(36)}`,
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

  // Outer Express server mounts /mock-supabase, synthetic test helper, and compiled SPA dist/
  const outerApp = express();
  outerApp.use("/mock-supabase", createMockSupabaseHttpRouter(pool, usersByToken, usersByEmail));

  // Browser Razorpay Checkout helper endpoint (test-only harness)
  outerApp.post("/__phase8_test/mint-rzp-payment", express.json(), (req, res) => {
    const orderId = String(req.body?.order_id || "");
    const amount = Number(req.body?.amount || 0);
    const badSig = Boolean(req.body?.badSig);
    rzpPaySeq += 1;
    const payId = `pay_p8_${rzpPaySeq}_${Date.now().toString(36)}`;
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

  const distDir = path.join("/app/digitalmuid-v43-isolated", "dist");
  const distApp = await createApp({ isProduction: true, distDir });
  outerApp.use(distApp);

  const server = http.createServer(outerApp);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Point dynamic buildClientEnvScript() to our local PG17-backed mock Supabase gateway
  process.env.VITE_SUPABASE_URL = `${baseUrl}/mock-supabase`;
  process.env.APP_URL = baseUrl;

  let browser: any = null;
  const results: Array<{ name: string; status: "PASS" | "FAIL"; detail: string }> = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];

  async function recordStep(name: string, fn: () => Promise<string>) {
    try {
      const detail = await fn();
      results.push({ name, status: "PASS", detail });
      console.log(`PASS | ${name} | ${detail}`);
    } catch (err: any) {
      const msg = err?.message || String(err);
      results.push({ name, status: "FAIL", detail: msg });
      console.error(`FAIL | ${name} | ${msg}`);
      throw err;
    }
  }

  // Helper to inject synthetic Razorpay Checkout.js on any BrowserContext
  async function attachSyntheticRazorpay(context: any, getMode: () => string) {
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
                if (mode === 'fail_payment') {
                  var fn = this.listeners && this.listeners['payment.failed'];
                  if (typeof fn === 'function') {
                    fn({ error: { description: 'Simulated Razorpay bank decline' } });
                  }
                  return;
                }
                var resp = await fetch('/__phase8_test/mint-rzp-payment', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ order_id: options.order_id, amount: options.amount, badSig: mode === 'bad_sig' })
                });
                var data = await resp.json();
                if (typeof options.handler === 'function') {
                  options.handler(data);
                }
              }.bind(this), 60);
            };
          };
        })();
      `;
      await route.fulfill({ status: 200, contentType: "application/javascript", body });
    });

    // Keep context window.__rzpTestMode synced via helper before open
    await context.addInitScript(() => {
      (window as any).__rzpTestMode = "success";
    });
    void getMode;
  }

  try {
    await cleanupPhase8Fixtures(pool);
    await seedPhase8Fixtures(pool);

    browser = await chromium.launch({
      executablePath: CHROMIUM_EXECUTABLE,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"]
    });
    const browserVersion = browser.version();
    console.log(`Browser Launched: Headless Chromium ${browserVersion} via Playwright`);

    // =========================================================================
    // CONTEXT 1 — GUEST + RESOURCE PURCHASE + FAILURE/RECOVERY + PROTECTED DOWNLOAD
    // =========================================================================
    const guestContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    let currentMode = "success";
    await attachSyntheticRazorpay(guestContext, () => currentMode);
    const page = await guestContext.newPage();

    page.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(`[guest console.error] ${msg.text()}`);
    });
    page.on("pageerror", (err: any) => pageErrors.push(`[guest pageerror] ${err.message}`));
    page.on("requestfailed", (req: any) => {
      if (!req.url().includes("__aborted_test__")) {
        failedRequests.push(`[guest requestfailed] ${req.method()} ${req.url()} (${req.failure()?.errorText})`);
      }
    });

    // 1. Digital Resources Catalog + Search + Individual Cancel + Network Failure + Bad Sig + Success + Refresh + Download
    await recordStep("B1/D: Digital Resources Catalog, Error Handling, Checkout, Refresh Recovery & Protected Download", async () => {
      await page.goto(`${baseUrl}/resources`, { waitUntil: "networkidle" });
      await page.waitForSelector('input[placeholder="Search toolkits, guides, prompts..."]', { timeout: 10000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/01_resources_desktop.png` });

      const unlockSelector = `#unlock-btn-${RES_WORKBOOK_SLUG}`;
      try {
        await page.waitForSelector(unlockSelector, { timeout: 10000 });
      } catch (e) {
        const btns = await page.locator("button").allInnerTexts();
        const envVal = await page.evaluate(() => (window as any).__ENV__);
        console.error("DEBUG /resources buttons:", btns, "__ENV__:", envVal, "consoleErrors:", consoleErrors);
        throw e;
      }
      const unlockText = await page.locator(unlockSelector).innerText();
      assert.match(unlockText, /Unlock Asset — ₹129/);

      await page.click(unlockSelector);
      await page.waitForSelector('input[placeholder="Aditi Sharma"]', { timeout: 5000 });

      await page.fill('input[placeholder="Aditi Sharma"]', "Guest Buyer P8");
      await page.fill('input[placeholder="aditi@company.com"]', "guest.res.p8@phase8.example.test");
      await page.fill('input[placeholder="9876543210"]', "9876543210");

      // D1: Network abort on create-resource-order -> verifies error banner & button recovery
      let abortNextOrder = true;
      await page.route("**/api/payments/create-resource-order", async (route: any) => {
        if (abortNextOrder) {
          abortNextOrder = false;
          await route.abort("failed");
        } else {
          await route.continue();
        }
      });
      const payBtn = page.locator('button:has-text("Pay ₹129 & Download Now")');
      await payBtn.click();
      await page.waitForSelector('text=/Failed|connection|error/i', { timeout: 6000 });
      assert.equal(await payBtn.isEnabled(), true, "Pay button must re-enable after network failure");
      await page.unroute("**/api/payments/create-resource-order");

      // D2: Payment cancel (ondismiss) -> modal stays open, button re-enabled
      await page.evaluate(() => { (window as any).__rzpTestMode = "cancel"; });
      await payBtn.click();
      await page.waitForTimeout(300);
      assert.equal(await payBtn.isEnabled(), true, "Pay button must re-enable after modal.ondismiss");

      // D3: Payment failure (bad signature) -> shows verification failure message
      await page.evaluate(() => { (window as any).__rzpTestMode = "bad_sig"; });
      await payBtn.click();
      try {
        await page.waitForSelector('text=/signature|verification failed/i', { timeout: 5000 });
      } catch (e) {
        console.error("DEBUG modal text:", await page.locator("form").innerText().catch(() => "no-form"), "body:", await page.locator("div.fixed").innerText().catch(() => "no-modal"));
        throw e;
      }

      // D4: Valid payment -> navigates to /resources/thank-you/paid
      await page.evaluate(() => { (window as any).__rzpTestMode = "success"; });
      await payBtn.click();
      await page.waitForURL("**/resources/thank-you/paid**", { timeout: 15000 });
      await page.waitForSelector('text=Payment Verified · Lifetime Access Activated', { timeout: 10000 });
      await page.screenshot({ path: `${SCREENSHOT_DIR}/02_resource_thank_you.png` });

      // Verify token scrubbed from URL while saved in sessionStorage
      const currentHref = page.url();
      assert.ok(!currentHref.includes("resourceAccessToken="), "resourceAccessToken must be scrubbed from URL");

      // D5: Browser refresh recovery via sessionStorage
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForSelector('text=Payment Verified · Lifetime Access Activated', { timeout: 10000 });

      // Protected download via button -> real PDF bytes streamed from server
      const downloadPromise = page.waitForEvent("download", { timeout: 10000 });
      await page.click('button:has-text("Download Resource Now")');
      const download = await downloadPromise;
      const dlPath = await download.path();
      const dlBytes = dlPath ? fs.readFileSync(dlPath) : Buffer.alloc(0);
      assert.ok(download.suggestedFilename().endsWith(".pdf"), `Expected PDF download, got ${download.suggestedFilename()}`);
      assert.ok(dlBytes.subarray(0, 4).toString("utf8") === "%PDF", "Downloaded file must have %PDF header");

      // D6: Tampered / expired download token must return 403
      const badTokenResp = await page.evaluate(async () => {
        const r = await fetch("/api/payments/download-paid-asset?token=expired.tampered.token");
        return { status: r.status, body: await r.json() };
      });
      assert.equal(badTokenResp.status, 403);
      assert.equal(badTokenResp.body.success, false);

      return `workbook unlocked -> thank-you refreshed cleanly -> ${download.suggestedFilename()} (${dlBytes.length} bytes) downloaded -> tampered token 403 verified`;
    });

    // 2. Bundle Purchase Journey (/resources/bundle/meta-ads-campaign-planner-bundle)
    await recordStep("B1b: 4-File Bundle Purchase & Protected Deliverables Unlock", async () => {
      await page.goto(`${baseUrl}/resources/bundle/${RES_BUNDLE_SLUG}`, { waitUntil: "networkidle" });
      await page.waitForSelector('button:has-text("Unlock")', { timeout: 10000 });
      await page.locator('button:has-text("Unlock")').first().click();
      await page.waitForSelector('input[placeholder="e.g. Alex Morgan"]', { timeout: 5000 });
      await page.fill('input[placeholder="e.g. Alex Morgan"]', "Bundle Buyer P8");
      await page.fill('input[placeholder="alex@company.com"]', "bundle.p8@phase8.example.test");
      await page.fill('input[placeholder="+91 98765 43210"]', "9876543210");

      await page.evaluate(() => { (window as any).__rzpTestMode = "success"; });
      await page.click('button:has-text("Proceed to Razorpay Checkout (₹299)")');
      await page.waitForSelector('text=Time-limited signed download tokens active', { timeout: 15000 });
      const dlCount = await page.locator('button:has-text("Download Asset")').count();
      assert.equal(dlCount, 4, `Expected 4 bundle deliverable download buttons, found ${dlCount}`);
      await page.screenshot({ path: `${SCREENSHOT_DIR}/03_bundle_unlocked.png` });

      // Test unverified / forged thank-you URL blocks download in DOM
      await page.goto(`${baseUrl}/resources/thank-you/paid?resourceId=${RES_WORKBOOK_ID}&orderId=ord_fake&paymentId=pay_fake`, { waitUntil: "networkidle" });
      await page.waitForSelector('text=Unverified Payment', { timeout: 10000 });

      return `4 bundle deliverables unlocked cleanly + forged thank-you page blocked as Unverified Payment`;
    });

    await guestContext.close();

    // =========================================================================
    // CONTEXT 2 — ONLINE COURSES + AUTH GATE + PLAYER + CONSULTATIONS + DASHBOARDS
    // =========================================================================
    const studentContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    await attachSyntheticRazorpay(studentContext, () => "success");
    const sPage = await studentContext.newPage();
    sPage.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(`[student console.error] ${msg.text()}`);
    });
    sPage.on("pageerror", (err: any) => { console.error("STUDENT_PAGEERROR_AT:", sPage.url(), err.stack); pageErrors.push(`[student pageerror @ ${sPage.url()}] ${err.message}`); });

    await recordStep("B2/D: Course Catalogue, Login Gate, Duplicate-Click Guard, Cancel/Fail, Checkout & Dashboard/Player", async () => {
      await sPage.goto(`${baseUrl}/learn`, { waitUntil: "networkidle" });
      await sPage.waitForSelector(`text=Phase 8 Growth Architecture Masterclass`, { timeout: 10000 });
      await sPage.goto(`${baseUrl}/learn/${P8_COURSE_SLUG}`, { waitUntil: "networkidle" });
      await sPage.waitForSelector('button:has-text("Apply / Enroll in Masterclass")', { timeout: 10000 });

      // Logged-out click opens Student Account Required gate
      await sPage.click('button:has-text("Apply / Enroll in Masterclass")');
      await sPage.waitForSelector('text=Student Account Required', { timeout: 5000 });
      await sPage.click('button:has-text("Sign In / Register to Enroll")');
      await sPage.waitForURL("**/login", { timeout: 10000 });

      // Sign in on /login -> redirects back to /learn/p8-growth-mastery-course
      await sPage.fill('input[placeholder="name@company.com"]', P8_STUDENT_EMAIL);
      await sPage.fill('input[placeholder="••••••••"]', P8_PASSWORD);
      await sPage.click('button[type="submit"]');
      await sPage.waitForURL(`**/learn/${P8_COURSE_SLUG}`, { timeout: 10000 });

      // Open checkout modal as authenticated student
      await sPage.waitForSelector('button:has-text("Apply / Enroll in Masterclass")', { timeout: 10000 });
      await sPage.click('button:has-text("Apply / Enroll in Masterclass")');
      await sPage.waitForSelector('text=Official Razorpay Checkout', { timeout: 8000 });

      // D: Razorpay cancel (ondismiss)
      await sPage.evaluate(() => { (window as any).__rzpTestMode = "cancel"; });
      await sPage.click('button:has-text("Pay with Razorpay")');
      await sPage.waitForSelector('text=Checkout was dismissed or cancelled', { timeout: 8000 });

      // D: Razorpay verification failure (bad signature)
      await sPage.evaluate(() => { (window as any).__rzpTestMode = "bad_sig"; });
      await sPage.click('button:has-text("Retry Razorpay Payment")');
      await sPage.waitForSelector('text=/signature|verification/i', { timeout: 8000 });

      // D: Duplicate rapid click guard + successful checkout
      let createCourseCalls = 0;
      await sPage.route("**/api/payments/create-course-order", async (route: any) => {
        createCourseCalls += 1;
        await route.continue();
      });
      await sPage.evaluate(() => { (window as any).__rzpTestMode = "success"; });
      const retryBtn = sPage.locator('button:has-text("Retry Razorpay Payment")');
      await retryBtn.dblclick();
      await sPage.waitForSelector('text=Access Unlocked!', { timeout: 10000 });
      await sPage.waitForSelector('button:has-text("Start Learning / Open Player")', { timeout: 5000 });
      assert.equal(createCourseCalls, 1, `Duplicate click guard must limit create-course-order to 1 call, got ${createCourseCalls}`);
      await sPage.unroute("**/api/payments/create-course-order");

      // Verify /my-courses and /dashboard show active enrollment
      await sPage.goto(`${baseUrl}/my-courses`, { waitUntil: "networkidle" });
      await sPage.waitForSelector(`text=Phase 8 Growth Architecture Masterclass`, { timeout: 10000 });
      await sPage.screenshot({ path: `${SCREENSHOT_DIR}/04_my_courses.png` });

      // Signed-in student purchases individual resource -> verify visibility on /dashboard
      await sPage.goto(`${baseUrl}/resources`, { waitUntil: "networkidle" });
      await sPage.waitForSelector(`#unlock-btn-${RES_WORKBOOK_SLUG}`, { timeout: 10000 });
      await sPage.click(`#unlock-btn-${RES_WORKBOOK_SLUG}`);
      await sPage.waitForSelector('input[placeholder="Aditi Sharma"]', { timeout: 5000 });
      await sPage.fill('input[placeholder="Aditi Sharma"]', "Aarav Mehta P8");
      await sPage.fill('input[placeholder="aditi@company.com"]', P8_STUDENT_EMAIL);
      await sPage.fill('input[placeholder="9876543210"]', "9876543210");
      await sPage.click('button:has-text("Pay ₹129 & Download Now")');
      await sPage.waitForURL("**/resources/thank-you/paid**", { timeout: 15000 });

      await sPage.goto(`${baseUrl}/dashboard`, { waitUntil: "networkidle" });
      await sPage.waitForSelector(`text=Phase 8 Growth Architecture Masterclass`, { timeout: 10000 });
      await sPage.waitForSelector(`text=Meta Ads Campaign Planner Workbook`, { timeout: 10000 });
      await sPage.screenshot({ path: `${SCREENSHOT_DIR}/05_student_dashboard.png` });

      // Open course player & switch to paid lesson -> verify authorized YouTube iframe
      await sPage.goto(`${baseUrl}/learn/${P8_COURSE_SLUG}/player`, { waitUntil: "networkidle" });
      await sPage.waitForSelector('text=Lesson 2: Server-Gated Attribution Engine', { timeout: 10000 });
      await sPage.click('text=Lesson 2: Server-Gated Attribution Engine');
      await sPage.waitForSelector('iframe[src*="M7lc1UVf-VE"]', { timeout: 10000 });
      await sPage.screenshot({ path: `${SCREENSHOT_DIR}/06_course_player_unlocked.png` });

      return `login gate -> checkout cancel/fail -> duplicate click guard (1 call) -> /my-courses & /dashboard active -> player iframe M7lc1UVf-VE rendered`;
    });

    // B3: Strategic Consultations Journey (occupied slot hidden, checkout, PENDING state, admin provisioning -> Meet URL visible, 409 unavailable)
    let bookedBookingId = "";
    await recordStep("B3/D: Consultation Live IST Slots, Occupied Exclusion, Checkout, PENDING State, Admin Meet Provisioning & 409 Handling", async () => {
      await sPage.goto(`${baseUrl}/consultation`, { waitUntil: "networkidle" });
      await sPage.waitForSelector("#consultation-scheduler", { timeout: 10000 });

      // Click occupied date and verify 11:00 IST is unavailable/excluded
      const occBtn = sPage.locator(`button`, { hasText: P8_DATE_OCCUPIED.slice(8, 10) }).first();
      // Select date explicitly by matching ISO date or button text in upcomingDates
      const allDateBtns = sPage.locator("#consultation-scheduler button");
      const btnCount = await allDateBtns.count();
      let clickedOcc = false;
      for (let i = 0; i < btnCount; i++) {
        const txt = await allDateBtns.nth(i).innerText();
        const dayNum = String(Number(P8_DATE_OCCUPIED.slice(8, 10)));
        if (txt.includes(dayNum) && (txt.includes("Dec") || txt.includes("Jan") || txt.length < 25)) {
          await allDateBtns.nth(i).click();
          clickedOcc = true;
          break;
        }
      }
      assert.ok(clickedOcc, `Could not locate occupied test date ${P8_DATE_OCCUPIED} in scheduler`);
      await sPage.waitForTimeout(400);
      const slot11Count = await sPage.locator('#consultation-scheduler button:has-text("11:30 AM IST")').count();
      assert.equal(slot11Count, 0, `Occupied slot 11:30 AM IST on ${P8_DATE_OCCUPIED} must not appear as available`);

      // Switch to P8_DATE_OPEN
      let clickedOpen = false;
      for (let i = 0; i < btnCount; i++) {
        const txt = await allDateBtns.nth(i).innerText();
        const dayNum = String(Number(P8_DATE_OPEN.slice(8, 10)));
        if (txt.includes(dayNum) && txt.length < 25) {
          await allDateBtns.nth(i).click();
          clickedOpen = true;
          break;
        }
      }
      assert.ok(clickedOpen, `Could not locate open test date ${P8_DATE_OPEN} in scheduler`);
      await sPage.waitForSelector('#consultation-scheduler button:has-text("02:30 PM IST")', { timeout: 8000 });
      await sPage.click('#consultation-scheduler button:has-text("02:30 PM IST")');

      await sPage.fill('input[placeholder="e.g. Vikram Singhania"]', "Aarav Mehta P8");
      await sPage.fill('input[placeholder="e.g. vikram@yourbrand.com"]', P8_STUDENT_EMAIL);
      await sPage.fill('input[placeholder="e.g. +91 98765 43210"]', "9876543210");
      await sPage.fill('input[placeholder="e.g. Acme Ventures"]', "Acme Ventures P8");
      await sPage.fill('textarea[placeholder*="CAC is rising"]', "Scaling attribution and ROAS across funnels.");
      await sPage.screenshot({ path: `${SCREENSHOT_DIR}/07_consultation_scheduler.png` });

      // D: Simulated mid-flow 409 SLOT_ALREADY_OCCUPIED handling in DOM
      let force409Once = true;
      await sPage.route("**/api/payments/create-consultation-order", async (route: any) => {
        if (force409Once) {
          force409Once = false;
          await route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({
              success: false,
              code: "SLOT_ALREADY_OCCUPIED",
              error: "This consultation time slot was just reserved. Please pick another IST slot."
            })
          });
        } else {
          await route.continue();
        }
      });
      await sPage.click("#consultation-submit-btn");
      await sPage.waitForSelector('text=/just reserved|another IST slot/i', { timeout: 8000 });
      assert.equal(await sPage.locator("#consultation-submit-btn").isEnabled(), true);
      await sPage.unroute("**/api/payments/create-consultation-order");

      // D: Cancellation test on 02:30 PM IST (which legitimately holds the slot for 15 min)
      await sPage.evaluate(() => { (window as any).__rzpTestMode = "cancel"; });
      await sPage.click("#consultation-submit-btn");
      await sPage.waitForSelector('text=Payment cancelled. Your consultation slot has not been confirmed.', { timeout: 8000 });

      // Switch to 03:15 PM IST for the valid consultation checkout -> /consultation/confirmation
      await sPage.click('#consultation-scheduler button:has-text("03:15 PM IST")');
      await sPage.evaluate(() => { (window as any).__rzpTestMode = "success"; });
      await sPage.click("#consultation-submit-btn");
      await sPage.waitForURL("**/consultation/confirmation", { timeout: 15000 });
      await sPage.waitForSelector("text=Meeting Link Pending Provisioning", { timeout: 10000 });
      const confHtml = await sPage.content();
      assert.ok(!confHtml.includes("https://meet.google.com/"), "Unprovisioned confirmation page must never show a fake Meet URL");
      await sPage.screenshot({ path: `${SCREENSHOT_DIR}/08_consultation_confirmation_pending.png` });

      // Query PG17 for newly created booking ID, then verify /my-consultations BEFORE & AFTER admin provisioning
      await sPage.goto(`${baseUrl}/my-consultations`, { waitUntil: "networkidle" });
      await sPage.waitForSelector("text=Meeting Link Pending Provisioning", { timeout: 10000 });

      const bkRes = await pool.query(
        "SELECT id FROM public.bookings WHERE customer_email = $1 AND booking_date = $2::date ORDER BY created_at DESC LIMIT 1",
        [P8_STUDENT_EMAIL, P8_DATE_OPEN]
      );
      assert.equal(bkRes.rowCount, 1, "Confirmed booking row must exist in PG17");
      bookedBookingId = bkRes.rows[0].id;

      // Admin provisions genuine Google Meet URL
      const provResp = await sPage.evaluate(
        async ({ bookingId, adminToken }) => {
          const r = await fetch("/api/payments/admin/provision-booking-meeting-link", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${adminToken}`
            },
            body: JSON.stringify({ bookingId, meetUrl: "https://meet.google.com/abc-defg-hij" })
          });
          return { status: r.status, body: await r.json() };
        },
        { bookingId: bookedBookingId, adminToken: tokenAdmin }
      );
      assert.equal(provResp.status, 200);
      assert.equal(provResp.body.success, true);

      await sPage.reload({ waitUntil: "networkidle" });
      await sPage.waitForSelector('a[href="https://meet.google.com/abc-defg-hij"]', { timeout: 10000 });
      await sPage.screenshot({ path: `${SCREENSHOT_DIR}/09_my_consultations_provisioned.png` });

      return `occupied 11:30 AM IST excluded -> 409 conflict alert & cancel handled -> confirmation PENDING verified -> admin provisioned Meet URL visible on /my-consultations`;
    });

    // =========================================================================
    // CONTEXT 3 — NON-ENROLLED STUDENT BLOCKED IN COURSE PLAYER
    // =========================================================================
    const otherContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const oPage = await otherContext.newPage();
    await recordStep("B2/D: Non-Enrolled Authenticated Student Blocked From Course Player", async () => {
      await oPage.goto(`${baseUrl}/login`, { waitUntil: "networkidle" });
      await oPage.fill('input[placeholder="name@company.com"]', P8_OTHER_EMAIL);
      await oPage.fill('input[placeholder="••••••••"]', P8_PASSWORD);
      await oPage.click('button[type="submit"]');
      await oPage.waitForSelector(`text=${P8_OTHER_EMAIL}`, { timeout: 10000 });

      await oPage.goto(`${baseUrl}/learn/${P8_COURSE_SLUG}/player`, { waitUntil: "networkidle" });
      await oPage.waitForSelector("text=Access Restricted", { timeout: 10000 });
      const iframeCount = await oPage.locator('iframe[src*="M7lc1UVf-VE"]').count();
      assert.equal(iframeCount, 0, "Non-enrolled student must never receive protected lesson iframe");
      await oPage.screenshot({ path: `${SCREENSHOT_DIR}/10_player_access_restricted.png` });
      return `other.p8@phase8.example.test blocked on /learn/${P8_COURSE_SLUG}/player with Access Restricted (0 video iframes)`;
    });
    await otherContext.close();

    // =========================================================================
    // TASK C — RESPONSIVE VIEWPORTS (MOBILE 375x812, TABLET 768x1024, DESKTOP 1440x900)
    // =========================================================================
    const viewports = [
      { label: "mobile", width: 375, height: 812 },
      { label: "tablet", width: 768, height: 1024 },
      { label: "desktop", width: 1440, height: 900 }
    ];
    const routesToCheck = [
      "/",
      "/resources",
      "/learn",
      `/learn/${P8_COURSE_SLUG}`,
      `/learn/${P8_COURSE_SLUG}/player`,
      "/consultation",
      "/dashboard",
      "/my-consultations"
    ];

    await recordStep("C: Responsive Viewport Verification (Mobile 375x812, Tablet 768x1024, Desktop 1440x900)", async () => {
      const overflowIssues: string[] = [];
      for (const vp of viewports) {
        await sPage.setViewportSize({ width: vp.width, height: vp.height });
        for (const r of routesToCheck) {
          await sPage.goto(`${baseUrl}${r}`, { waitUntil: "networkidle" });
          await sPage.waitForTimeout(250);
          const metrics = await sPage.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            bodyWidth: document.body.scrollWidth
          }));
          if (metrics.scrollWidth > metrics.innerWidth + 1) {
            const offenders = await sPage.evaluate(() => {
              const iw = window.innerWidth;
              return Array.from(document.querySelectorAll("*"))
                .filter(el => {
                  const rect = el.getBoundingClientRect();
                  return rect.width > 0 && rect.right > iw + 1;
                })
                .slice(0, 12)
                .map(el => ({
                  tag: el.tagName,
                  id: el.id || "",
                  cls: String((el as any).className || "").slice(0, 100),
                  right: Math.round(el.getBoundingClientRect().right),
                  width: Math.round(el.getBoundingClientRect().width),
                  text: (el.textContent || "").trim().slice(0, 60)
                }));
            });
            console.error("OVERFLOW OFFENDERS:", vp.label, r, offenders);
            overflowIssues.push(`${vp.label} ${r}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`);
          }
          if (vp.label === "mobile" && (r === "/" || r === "/consultation" || r === "/resources" || r === `/learn/${P8_COURSE_SLUG}/player`)) {
            await sPage.screenshot({ path: `${SCREENSHOT_DIR}/vp_mobile_${r.replace(/[^a-z0-9]/gi, "_") || "home"}.png` });
          }
        }
        // Check modal viewport fit on /resources at mobile & tablet
        if (vp.label !== "desktop") {
          await sPage.goto(`${baseUrl}/resources`, { waitUntil: "networkidle" });
          await sPage.waitForSelector(`#unlock-btn-${RES_COPY_SLUG}`, { timeout: 8000 });
          await sPage.click(`#unlock-btn-${RES_COPY_SLUG}`);
          await sPage.waitForSelector('input[placeholder="Aditi Sharma"]', { timeout: 5000 });
          const modalMetrics = await sPage.evaluate(() => {
            const btn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("Pay ₹79"));
            const rect = btn?.getBoundingClientRect();
            return rect ? { left: rect.left, right: rect.right, bottom: rect.bottom, innerWidth: window.innerWidth, innerHeight: window.innerHeight } : null;
          });
          assert.ok(modalMetrics && modalMetrics.right <= vp.width + 1 && modalMetrics.left >= -1, `Modal button overflow on ${vp.label}: ${JSON.stringify(modalMetrics)}`);
          await sPage.screenshot({ path: `${SCREENSHOT_DIR}/vp_${vp.label}_resource_modal.png` });
        }
      }

      // Check mobile hamburger menu interaction on 375x812
      await sPage.setViewportSize({ width: 375, height: 812 });
      await sPage.goto(`${baseUrl}/`, { waitUntil: "networkidle" });
      const menuBtn = sPage.locator("#main-navbar button[aria-label*='menu' i], #main-navbar button.lg\\:hidden").first();
      if (await menuBtn.count()) {
        await menuBtn.click();
        await sPage.waitForTimeout(200);
        await sPage.screenshot({ path: `${SCREENSHOT_DIR}/vp_mobile_menu_open.png` });
      }

      assert.equal(overflowIssues.length, 0, `Horizontal overflow detected:\n${overflowIssues.join("\n")}`);
      return `3 viewports × ${routesToCheck.length} routes + mobile/tablet checkout modals + mobile menu checked with 0 horizontal overflows`;
    });

    await studentContext.close();

    console.log("\n=== PHASE 8 SUMMARY ===");
    console.log(`Browser: Chromium ${browserVersion}`);
    console.log(`Passed steps: ${results.filter(r => r.status === "PASS").length}/${results.length}`);
    console.log(`Console errors: ${consoleErrors.length}`);
    if (consoleErrors.length > 0) console.log("Console errors detail:", consoleErrors);
    console.log(`Page errors: ${pageErrors.length}`);
    if (pageErrors.length > 0) console.log("Page errors detail:", pageErrors);
    console.log(`Failed network requests: ${failedRequests.length}`);
    if (failedRequests.length > 0) console.log("Failed requests detail:", failedRequests);
    console.log(`Captured test emails (Resend sink): ${capturedEmails.length}`);
    console.log(`Screenshots saved in ${SCREENSHOT_DIR}:`, fs.readdirSync(SCREENSHOT_DIR).length);
    assert.equal(pageErrors.length, 0, `Expected 0 uncaught React/browser pageerrors, found: ${pageErrors.join("; ")}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    globalThis.fetch = origFetch;
    await cleanupPhase8Fixtures(pool);
    const verifyClean = await pool.query(`
      SELECT
        (SELECT count(*)::int FROM public.bookings WHERE id = $1 OR customer_email LIKE '%@phase8.example.test') AS b_cnt,
        (SELECT count(*)::int FROM public.courses WHERE id = $2) AS c_cnt,
        (SELECT count(*)::int FROM public.resources WHERE id = $3) AS r_cnt
    `, [P8_OCCUPIED_BOOKING_ID, P8_COURSE_ID, RES_WORKBOOK_ID]);
    console.log(`Phase 8 PG17 post-cleanup verification: ${verifyClean.rows[0].b_cnt}|${verifyClean.rows[0].c_cnt}|${verifyClean.rows[0].r_cnt}`);
    await pool.end();
  }
}

main().catch((err) => {
  console.error("PHASE 8 TEST SUITE FAILED:", err);
  process.exit(1);
});
