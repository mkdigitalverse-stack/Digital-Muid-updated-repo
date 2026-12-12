/**
 * DIGITALMUID V4.3 — OPTION C ISOLATED STAGING POSTGRESQL 17 ADAPTER & AUTH ROUTER
 * File: server/pgStagingAdapter.js
 *
 * Provides:
 * 1. Fail-closed staging activation & isolated database identity verification.
 * 2. Cryptographically signed HMAC-SHA256 staging JWT tokens verified via crypto.timingSafeEqual.
 * 3. Enhanced PostgREST-compatible query builder supporting:
 *    - select(cols, { count: "exact", head: true })
 *    - insert, upsert, update, delete
 *    - eq, neq, gt, gte, lt, lte, ilike, in, is
 *    - parameterized .or("col.op.val,col2.op2.val2")
 *    - multiple chained .order(col, { ascending, nullsFirst })
 *    - limit, single, maybeSingle
 *    - rpc(fnName, args)
 *    - auth.getUser(token) and auth.admin.getUserById(userId)
 * 4. Strict caller-role separation:
 *    - Server-side service_role client executes under SET LOCAL ROLE service_role.
 *    - Frontend caller-scoped client executes under SET LOCAL ROLE anon or authenticated
 *      with transaction-local request.jwt.claim.sub, request.jwt.claim.role, and request.jwt.claims
 *      so PostgreSQL 17 enforces all 56 RLS policies directly and prevents privilege escalation.
 */

import pg from "pg";
import crypto from "node:crypto";
import express from "express";
import {
  createStagingAuthRateLimiter,
  extractOptionalBearerAuthHeader
} from "./stagingSecurity.js";
import { sendAdminLeadNotificationEmail } from "./mailerService.js";

const { Pool, types } = pg;
// Parse DATE (OID 1082) as YYYY-MM-DD strings matching PostgREST behavior
types.setTypeParser(1082, (val) => val);

export const DESIGNATED_ISOLATED_DB_NAME = "digitalmuid_v43_isolated_test";
export const STAGING_JWT_ISSUER = "digitalmuid-staging-v43";
export const STAGING_JWT_AUDIENCE = "authenticated";

const CANONICAL_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// P1-1 + Post-P0 Remediation + Final Stabilization + Functional Remediation:
// Exact 28 caller-accessible public tables from the 35 migrated tables in digitalmuid_v43_isolated_test
// (includes availability_rules, site_settings, and newsletter_subscribers). Strictly excludes the 4 internal
// ledger tables (_migrations_ledger, invoice_series, credit_note_series, email_dispatch_logs) AND the 3
// service-role-only tables (consultation_order_drafts, consultation_reservations, email_logs).
export const ALLOWED_PUBLIC_TABLES = new Set([
  "articles",
  "availability_rules",
  "bookings",
  "bump_offers",
  "certificates",
  "consultation_products",
  "contact_messages",
  "coupon_redemptions",
  "coupons",
  "course_enrollments",
  "course_lesson_media",
  "courses",
  "credit_notes",
  "crm_leads",
  "email_automations",
  "framework_categories",
  "frameworks",
  "lesson_progress",
  "newsletter_subscribers",
  "notifications",
  "payments",
  "profiles",
  "resource_purchases",
  "resources",
  "site_settings",
  "student_bookmarks",
  "student_course_wishlist",
  "videos"
]);

// Frontend-accessible RPC allowlist (blocks direct browser invocation of service_role-only fulfillment/refund RPCs)
export const FRONTEND_ALLOWED_RPCS = new Set([
  "is_admin",
  "issue_student_certificate",
  "get_course_lesson_playback",
  "increment_resource_downloads"
]);

// P1-2: Schema-aware JSON/JSONB vs PostgreSQL ARRAY column registry
const STATIC_JSONB_COLUMNS = new Set([
  "availability_rules.blocked_slots",
  "availability_rules.break_periods",
  "certificates.metadata",
  "consultation_order_drafts.booking_details",
  "consultation_products.features",
  "courses.curriculum",
  "credit_notes.metadata",
  "email_automations.execution_logs",
  "email_logs.metadata",
  "frameworks.framework_content",
  "frameworks.stages",
  "frameworks.visual_metadata",
  "payments.tax_details"
]);

const STATIC_ARRAY_COLUMNS = new Set([
  "availability_rules.blocked_dates",
  "availability_rules.working_days",
  "coupons.applicable_products",
  "courses.ai_tools_covered",
  "courses.highlights",
  "courses.related_articles",
  "courses.related_frameworks",
  "courses.related_resources",
  "courses.related_videos",
  "courses.tags",
  "frameworks.related_articles",
  "frameworks.related_resources",
  "frameworks.related_videos",
  "frameworks.tags",
  "resources.preview_points",
  "resources.tags",
  "resources.what_is_included",
  "videos.tags"
]);

export function quoteIdent(id) {
  if (typeof id !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(id)) {
    throw new Error(`Unsafe SQL identifier rejected: ${String(id)}`);
  }
  return `"${id}"`;
}

/**
 * P0-2 & P0-3: Validates staging database configuration fail-closed.
 * - Verifies STAGING_PG_ADAPTER === "true"
 * - Verifies exact database name ("digitalmuid_v43_isolated_test")
 * - Permits "localhost" and "127.0.0.1" for isolated local testing
 * - For remote staging, requires explicit STAGING_ALLOWED_DB_HOST and verifies exact hostname equality
 * - Rejects arbitrary hostnames, raw IP addresses, loopback aliases (127.0.0.2, 0.0.0.0, ::1), single-label aliases, wildcards, malformed URLs, and Supabase domains
 * - Enforces TLS with ssl: { rejectUnauthorized: true } on every non-loopback connection
 * - Rejects sslmode=disable, sslmode=no-verify, sslmode=allow, sslmode=prefer, ssl=false, ssl=0, and equivalent insecure parameters
 */
export function validateStagingDatabaseConfig(env = process.env) {
  if (!env || env.STAGING_PG_ADAPTER !== "true") {
    return { valid: false, reason: "STAGING_PG_ADAPTER is not enabled" };
  }

  const expectedDb = String(env.DIGITALMUID_TEST_DATABASE_NAME || DESIGNATED_ISOLATED_DB_NAME).trim();
  if (expectedDb !== DESIGNATED_ISOLATED_DB_NAME) {
    return { valid: false, reason: `Invalid DIGITALMUID_TEST_DATABASE_NAME: ${expectedDb}` };
  }

  const rawDbUrl =
    env.STAGING_DATABASE_URL !== undefined
      ? String(env.STAGING_DATABASE_URL).trim()
      : String(env.POSTGRES_URL || "").trim();

  if (!rawDbUrl) {
    return { valid: false, reason: "Missing STAGING_DATABASE_URL" };
  }

  let parsed;
  try {
    parsed = new URL(rawDbUrl);
  } catch {
    return { valid: false, reason: "Malformed STAGING_DATABASE_URL" };
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    return { valid: false, reason: `Unsupported database protocol: ${parsed.protocol}` };
  }

  const rawPath = (parsed.pathname || "").replace(/^\//, "");
  if (!rawPath || rawPath.includes("/")) {
    return { valid: false, reason: "Database URL pathname must contain an exact single database name" };
  }

  let dbName = "";
  try {
    dbName = decodeURIComponent(rawPath).trim();
  } catch {
    return { valid: false, reason: "Malformed URL encoding in database pathname" };
  }

  if (dbName !== DESIGNATED_ISOLATED_DB_NAME) {
    return {
      valid: false,
      reason: `Database name "${dbName}" does not match designated "${DESIGNATED_ISOLATED_DB_NAME}"`
    };
  }

  const host = (parsed.hostname || "").trim().toLowerCase();
  if (!host) {
    return { valid: false, reason: "Database URL is missing hostname" };
  }

  // Reject any Supabase domain or host
  if (
    host.includes("supabase.co") ||
    host.includes("supabase.com") ||
    host.includes("supabase.in") ||
    host.includes("supabase.net") ||
    host.includes("supabase")
  ) {
    return { valid: false, reason: "Supabase hostnames are strictly prohibited in Option C staging adapter" };
  }

  const isLoopback = host === "127.0.0.1" || host === "localhost";

  if (!isLoopback) {
    // Reject loopback aliases, IPv6 literals, and raw IPv4 addresses
    if (
      host.startsWith("127.") ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.startsWith("[") ||
      host.includes(":") ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
    ) {
      return { valid: false, reason: `Raw IP address or loopback alias rejected for remote staging host: ${host}` };
    }

    // Require a valid multi-label domain name (no single-label local aliases)
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) {
      return { valid: false, reason: `Invalid or alias hostname rejected: ${host}` };
    }

    const allowedHost = String(env.STAGING_ALLOWED_DB_HOST || "").trim().toLowerCase();
    if (!allowedHost) {
      return {
        valid: false,
        reason: "Remote staging database connection requires explicit STAGING_ALLOWED_DB_HOST"
      };
    }

    if (
      allowedHost.includes("*") ||
      allowedHost.includes("/") ||
      allowedHost.includes(":") ||
      allowedHost.includes(" ") ||
      allowedHost.includes("supabase") ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(allowedHost) ||
      !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(allowedHost)
    ) {
      return {
        valid: false,
        reason: `Unsafe or wildcard STAGING_ALLOWED_DB_HOST rejected: ${allowedHost}`
      };
    }

    if (host !== allowedHost) {
      return {
        valid: false,
        reason: `Database host "${host}" does not match STAGING_ALLOWED_DB_HOST "${allowedHost}"`
      };
    }
  }

  // P0-3: Validate SSL/TLS query parameters fail-closed
  const INSECURE_SSLMODES = new Set(["disable", "no-verify", "allow", "prefer"]);
  const PERMITTED_REMOTE_SSLMODES = new Set(["require", "verify-ca", "verify-full"]);
  const INSECURE_SSL_VALUES = new Set(["false", "0", "no", "off", "disable", "no-verify", "allow", "prefer"]);

  for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
    const key = rawKey.trim().toLowerCase();
    const val = rawVal.trim().toLowerCase();

    if (key === "sslmode") {
      if (INSECURE_SSLMODES.has(val)) {
        return { valid: false, reason: `Insecure sslmode="${rawVal}" is strictly rejected` };
      }
      if (!isLoopback && !PERMITTED_REMOTE_SSLMODES.has(val)) {
        return { valid: false, reason: `Unsupported remote sslmode="${rawVal}" is rejected` };
      }
    } else if (key === "ssl") {
      if (INSECURE_SSL_VALUES.has(val)) {
        return { valid: false, reason: `Insecure ssl="${rawVal}" parameter is strictly rejected` };
      }
      if (!isLoopback && !["true", "1", "require", "verify-full"].includes(val)) {
        return { valid: false, reason: `Unsupported remote ssl="${rawVal}" parameter is rejected` };
      }
    } else if (key === "sslrootcert" || key === "sslcert" || key === "sslkey") {
      if (val === "disable" || val === "no-verify" || val === "false") {
        return { valid: false, reason: `Insecure ${key}="${rawVal}" parameter is rejected` };
      }
    }
  }

  // Strip sslmode and ssl from the URL passed to pg.Pool so pg-connection-string cannot override
  // the explicit `ssl: { rejectUnauthorized: true }` pool configuration on non-loopback hosts.
  const sanitizedUrl = new URL(parsed.toString());
  for (const key of Array.from(sanitizedUrl.searchParams.keys())) {
    const lower = key.toLowerCase();
    if (lower === "sslmode" || lower === "ssl") {
      sanitizedUrl.searchParams.delete(key);
    }
  }

  const sslConfig = isLoopback ? false : { rejectUnauthorized: true };

  return {
    valid: true,
    reason: null,
    isLoopback,
    hostname: host,
    database: dbName,
    connectionString: sanitizedUrl.toString(),
    ssl: sslConfig
  };
}

/**
 * Checks whether the Option C staging PostgreSQL adapter is explicitly enabled and safely configured.
 */
export function isStagingPgAdapterEnabled(env = process.env) {
  return validateStagingDatabaseConfig(env).valid;
}

function getStagingHmacSecret(env = process.env) {
  const secret = (env.STAGING_AUTH_HMAC_SECRET || "").trim();
  if (!secret || secret.length < 32) {
    throw new Error("SAFETY REJECTED: STAGING_AUTH_HMAC_SECRET must be configured with at least 32 characters.");
  }
  return secret;
}

function base64UrlEncode(strOrBuf) {
  const buf = Buffer.isBuffer(strOrBuf) ? strOrBuf : Buffer.from(String(strOrBuf), "utf8");
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecodeToString(b64u) {
  const padLen = (4 - (b64u.length % 4)) % 4;
  const padded = b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  return Buffer.from(padded, "base64").toString("utf8");
}

/**
 * P1-4: Mints a cryptographically signed HMAC-SHA256 staging JWT for a verified user record.
 * Includes required claims: canonical UUID `sub`, `role: "authenticated"`, `aud: "authenticated"`,
 * and `iss: "digitalmuid-staging-v43"`.
 */
export function signStagingJwt(user, options = {}, env = process.env) {
  const secret = getStagingHmacSecret(env);
  if (!user || !user.id || !user.email) {
    throw new Error("Cannot sign staging JWT without user.id and user.email");
  }
  const sub = String(user.id).trim();
  if (!CANONICAL_UUID_REGEX.test(sub)) {
    throw new Error(`Cannot sign staging JWT with non-canonical UUID sub: ${sub}`);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = typeof options.expiresInSeconds === "number" ? options.expiresInSeconds : 3600;
  const header = { alg: "HS256", typ: "JWT", kid: STAGING_JWT_ISSUER };
  const payload = {
    iss: STAGING_JWT_ISSUER,
    sub,
    aud: STAGING_JWT_AUDIENCE,
    role: "authenticated",
    email: String(user.email).trim().toLowerCase(),
    email_confirmed_at: user.email_confirmed_at || new Date().toISOString(),
    app_metadata: user.app_metadata || user.raw_app_meta_data || {},
    user_metadata: user.user_metadata || user.raw_user_meta_data || {},
    iat: nowSec,
    exp: nowSec + ttlSec
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const sig = crypto.createHmac("sha256", secret).update(signingInput, "utf8").digest();
  const encodedSig = base64UrlEncode(sig);
  return `${signingInput}.${encodedSig}`;
}

/**
 * P1-4: Verifies a staging HMAC-SHA256 JWT using crypto.timingSafeEqual and validates:
 * - expiration (`exp > now`)
 * - canonical UUID `sub`
 * - `role === "authenticated"`
 * - `aud === "authenticated"`
 * - `iss === "digitalmuid-staging-v43"`
 */
export function verifyStagingJwt(rawToken, env = process.env) {
  try {
    if (!rawToken || typeof rawToken !== "string") {
      return { valid: false, user: null, error: "Token is missing" };
    }
    const clean = rawToken.replace(/^Bearer\s+/i, "").trim();
    const parts = clean.split(".");
    if (parts.length !== 3) {
      return { valid: false, user: null, error: "Malformed JWT structure" };
    }

    const [encodedHeader, encodedPayload, encodedSig] = parts;
    if (!encodedHeader || !encodedPayload || !encodedSig) {
      return { valid: false, user: null, error: "Empty JWT segment" };
    }

    const secret = getStagingHmacSecret(env);
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const expectedSigBuf = crypto.createHmac("sha256", secret).update(signingInput, "utf8").digest();
    const expectedEncodedSig = base64UrlEncode(expectedSigBuf);

    const actualBuf = Buffer.from(encodedSig, "utf8");
    const expectedBuf = Buffer.from(expectedEncodedSig, "utf8");

    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return { valid: false, user: null, error: "Invalid JWT cryptographic signature" };
    }

    const header = JSON.parse(base64UrlDecodeToString(encodedHeader));
    if (!header || header.alg !== "HS256") {
      return { valid: false, user: null, error: "Unsupported JWT algorithm" };
    }

    const payload = JSON.parse(base64UrlDecodeToString(encodedPayload));
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
      return { valid: false, user: null, error: "JWT token has expired" };
    }

    if (payload.iss !== STAGING_JWT_ISSUER) {
      return { valid: false, user: null, error: "Invalid JWT issuer (iss) claim" };
    }

    if (payload.aud !== STAGING_JWT_AUDIENCE) {
      return { valid: false, user: null, error: "Invalid JWT audience (aud) claim" };
    }

    if (payload.role !== "authenticated") {
      return { valid: false, user: null, error: "Invalid JWT role claim" };
    }

    if (!payload.sub || typeof payload.sub !== "string" || !CANONICAL_UUID_REGEX.test(payload.sub)) {
      return { valid: false, user: null, error: "Invalid or non-UUID JWT subject (sub) claim" };
    }

    if (!payload.email || typeof payload.email !== "string" || !payload.email.trim()) {
      return { valid: false, user: null, error: "JWT missing required email claim" };
    }

    const user = {
      id: payload.sub,
      email: payload.email,
      role: "authenticated",
      aud: STAGING_JWT_AUDIENCE,
      iss: STAGING_JWT_ISSUER,
      email_confirmed_at: payload.email_confirmed_at || new Date().toISOString(),
      app_metadata: payload.app_metadata || {},
      user_metadata: payload.user_metadata || {}
    };

    return { valid: true, user, claims: payload, error: null };
  } catch (err) {
    return { valid: false, user: null, error: err?.message || "Invalid JWT" };
  }
}

/**
 * Verifies the live PostgreSQL connection targets ONLY the designated isolated staging database.
 * Fails closed on any unexpected database name.
 */
export async function verifyStagingDatabaseTarget(client) {
  const dbCheck = await client.query("SELECT current_database() AS db");
  if (dbCheck.rows?.[0]?.db !== DESIGNATED_ISOLATED_DB_NAME) {
    throw new Error(
      `SAFETY REJECTED: Connected to "${dbCheck.rows?.[0]?.db}", expected "${DESIGNATED_ISOLATED_DB_NAME}".`
    );
  }
}

const FATAL_PG_ERROR_CODES = new Set([
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ERR_SOCKET_CLOSED"
]);

const FATAL_PG_ERROR_MESSAGE_REGEX =
  /connection terminated|client has encountered a connection error|socket hang up|terminated due to administrator|the database system is shutting down|connection ended unexpectedly/i;

/**
 * Classifies whether a PostgreSQL / transport error indicates a broken or terminated
 * underlying socket so pg-pool discards the client via `client.release(err)` instead of
 * returning a dead connection to the pool.
 * Returns false for normal SQL/RLS/constraint errors (e.g. 23505, 42501, 22P02).
 */
export function isFatalPgConnectionError(err) {
  if (!err) return false;
  const code = String(err.code || "").trim();
  if (code) {
    if (code.startsWith("08")) return true; // SQLSTATE Class 08 — Connection Exception
    if (FATAL_PG_ERROR_CODES.has(code)) return true;
  }
  const msg = String(err.message || "");
  return FATAL_PG_ERROR_MESSAGE_REGEX.test(msg);
}

/**
 * Executes a server-controlled operation inside a database-target-verified transaction
 * under `SET LOCAL ROLE service_role`. Required for full compatibility with the documented
 * `NOINHERIT` runtime login role (`digitalmuid_staging_app`) and PgBouncer transaction pooling.
 */
export async function runInServiceRoleTransaction(pool, callback) {
  const client = await pool.connect();
  let fatalReleaseError = null;
  let released = false;
  try {
    await client.query("BEGIN");
    await verifyStagingDatabaseTarget(client);
    await client.query("SET LOCAL ROLE service_role");
    await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true)");
    await client.query("SELECT set_config('request.jwt.claim.sub', '', true)");
    await client.query(
      "SELECT set_config('request.jwt.claims', $1, true)",
      [JSON.stringify({ role: "service_role" })]
    );
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    if (isFatalPgConnectionError(err)) {
      fatalReleaseError = err;
    } else {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackErr) {
        if (isFatalPgConnectionError(rollbackErr)) {
          fatalReleaseError = rollbackErr;
        }
      }
    }
    throw err;
  } finally {
    if (!released) {
      released = true;
      if (fatalReleaseError) {
        client.release(fatalReleaseError);
      } else {
        client.release();
      }
    }
  }
}

/**
 * P1-2: Serializes a JS value bound for a specific (table, column) in insert/upsert/update.
 * - If column is JSON/JSONB, any JS Array or Object is serialized with JSON.stringify(value).
 * - If column is a PostgreSQL ARRAY (text[], uuid[]), native JS Array is preserved for node-postgres.
 */
let cachedDynamicColumnTypes = null;

export function resetColumnTypeMetadataCache() {
  cachedDynamicColumnTypes = null;
}

export async function ensureColumnTypeMetadata(pool) {
  if (cachedDynamicColumnTypes) return cachedDynamicColumnTypes;
  // Execute under SET LOCAL ROLE service_role inside a verified transaction so
  // information_schema.columns returns public table metadata even when connected
  // via the documented NOINHERIT role (digitalmuid_staging_app).
  const map = await runInServiceRoleTransaction(pool, async (client) => {
    const resultMap = new Map();
    const r = await client.query(`
      SELECT table_name, column_name, data_type, udt_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND data_type IN ('json', 'jsonb', 'ARRAY')
    `);
    for (const row of r.rows || []) {
      const key = `${row.table_name}.${row.column_name}`;
      resultMap.set(key, row.data_type === "ARRAY" ? "ARRAY" : "JSONB");
    }
    return resultMap;
  });
  cachedDynamicColumnTypes = map;
  return map;
}

export function serializeParamForColumn(table, column, value, dynamicMap = cachedDynamicColumnTypes) {
  if (value === null || value === undefined) {
    return value;
  }
  const key = `${table}.${column}`;
  let colKind = dynamicMap && dynamicMap.has(key) ? dynamicMap.get(key) : null;
  if (!colKind) {
    if (STATIC_JSONB_COLUMNS.has(key)) {
      colKind = "JSONB";
    } else if (STATIC_ARRAY_COLUMNS.has(key)) {
      colKind = "ARRAY";
    }
  }

  if (colKind === "JSONB") {
    if (typeof value === "object" && !(value instanceof Date) && !Buffer.isBuffer(value)) {
      return JSON.stringify(value);
    }
    return value;
  }

  if (colKind === "ARRAY") {
    return value;
  }

  return value;
}

/**
 * Parses a PostgREST `.or("col1.op1.val1,col2.op2.val2")` expression into parameterized SQL.
 * Strictly validates column identifiers and operators; all values are bound via $N parameters.
 */
export function buildOrFilterClause(orExpressions, params) {
  if (!Array.isArray(orExpressions) || orExpressions.length === 0) {
    return "";
  }
  const groupClauses = [];

  for (const expr of orExpressions) {
    if (typeof expr !== "string" || !expr.trim()) continue;
    const branches = expr.split(",").map((s) => s.trim()).filter(Boolean);
    if (branches.length === 0) continue;

    const branchSqlParts = [];
    for (const branch of branches) {
      const firstDot = branch.indexOf(".");
      if (firstDot <= 0) {
        throw new Error(`Invalid .or() predicate syntax: ${branch}`);
      }
      const secondDot = branch.indexOf(".", firstDot + 1);
      if (secondDot <= firstDot + 1) {
        throw new Error(`Invalid .or() operator syntax: ${branch}`);
      }

      const rawCol = branch.slice(0, firstDot).trim();
      const rawOp = branch.slice(firstDot + 1, secondDot).trim().toLowerCase();
      const rawVal = branch.slice(secondDot + 1);

      const col = quoteIdent(rawCol);
      if (rawOp === "eq") {
        params.push(rawVal);
        branchSqlParts.push(`${col} = $${params.length}`);
      } else if (rawOp === "neq") {
        params.push(rawVal);
        branchSqlParts.push(`${col} <> $${params.length}`);
      } else if (rawOp === "ilike") {
        params.push(rawVal);
        branchSqlParts.push(`${col} ILIKE $${params.length}`);
      } else if (rawOp === "like") {
        params.push(rawVal);
        branchSqlParts.push(`${col} LIKE $${params.length}`);
      } else if (rawOp === "gt") {
        params.push(rawVal);
        branchSqlParts.push(`${col} > $${params.length}`);
      } else if (rawOp === "gte") {
        params.push(rawVal);
        branchSqlParts.push(`${col} >= $${params.length}`);
      } else if (rawOp === "lt") {
        params.push(rawVal);
        branchSqlParts.push(`${col} < $${params.length}`);
      } else if (rawOp === "lte") {
        params.push(rawVal);
        branchSqlParts.push(`${col} <= $${params.length}`);
      } else if (rawOp === "is") {
        if (rawVal.trim().toLowerCase() === "null") {
          branchSqlParts.push(`${col} IS NULL`);
        } else if (rawVal.trim().toLowerCase() === "true") {
          branchSqlParts.push(`${col} IS TRUE`);
        } else if (rawVal.trim().toLowerCase() === "false") {
          branchSqlParts.push(`${col} IS FALSE`);
        } else {
          throw new Error(`Unsupported .or() IS value: ${rawVal}`);
        }
      } else {
        throw new Error(`Unsupported .or() operator: ${rawOp}`);
      }
    }

    if (branchSqlParts.length > 0) {
      groupClauses.push(`(${branchSqlParts.join(" OR ")})`);
    }
  }

  return groupClauses.join(" AND ");
}

// Runtime DDL (CREATE/DROP POLICY, GRANT, REVOKE) is intentionally prohibited at application startup.
// Staging roles, RLS policies, and least-privilege table grants must be provisioned explicitly via
// the idempotent staging-only bootstrap script: supabase/staging_bootstrap.sql.

/**
 * Creates a full-featured PostgREST-compatible PostgreSQL 17 adapter.
 *
 * @param {pg.Pool} pool - PostgreSQL connection pool
 * @param {object} [options]
 * @param {"service_role"|"authenticated"|"anon"} [options.roleMode="service_role"]
 * @param {object|null} [options.callerUser=null] - Verified user object when roleMode="authenticated"
 * @param {Record<string, any>} [options.usersByToken={}] - Optional static token map for legacy test harnesses
 */
export function createPgSupabaseAdapter(pool, options = {}) {
  const roleMode = options.roleMode || "service_role";
  const callerUser = options.callerUser || null;
  const usersByToken = options.usersByToken || {};

  if (!["service_role", "authenticated", "anon"].includes(roleMode)) {
    throw new Error(`Invalid roleMode: ${roleMode}`);
  }
  if (roleMode === "authenticated" && (!callerUser || !callerUser.id)) {
    throw new Error("roleMode 'authenticated' requires a server-verified callerUser with an id");
  }

  async function configureTransactionSession(client) {
    await verifyStagingDatabaseTarget(client);
    await ensureColumnTypeMetadata(pool);

    if (roleMode === "service_role") {
      await client.query("SET LOCAL ROLE service_role");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true)");
      await client.query("SELECT set_config('request.jwt.claim.sub', '', true)");
      await client.query(
        "SELECT set_config('request.jwt.claims', $1, true)",
        [JSON.stringify({ role: "service_role" })]
      );
    } else if (roleMode === "authenticated") {
      await client.query("SET LOCAL ROLE authenticated");
      await client.query("SELECT set_config('request.jwt.claim.role', 'authenticated', true)");
      await client.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [String(callerUser.id)]);
      const claimsObj = {
        iss: STAGING_JWT_ISSUER,
        sub: String(callerUser.id),
        aud: STAGING_JWT_AUDIENCE,
        email: String(callerUser.email || ""),
        role: "authenticated",
        app_metadata: callerUser.app_metadata || {},
        user_metadata: callerUser.user_metadata || {}
      };
      await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claimsObj)]);
      await client.query("SELECT set_config('request.jwt.claim', $1, true)", [JSON.stringify(claimsObj)]);
    } else {
      await client.query("SET LOCAL ROLE anon");
      await client.query("SELECT set_config('request.jwt.claim.role', 'anon', true)");
      await client.query("SELECT set_config('request.jwt.claim.sub', '', true)");
      await client.query("SELECT set_config('request.jwt.claims', '{}', true)");
      await client.query("SELECT set_config('request.jwt.claim', '{}', true)");
    }
  }

  function buildWhereClause(filters, orExpressions, params) {
    const parts = [];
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
      } else if (f.op === "like") {
        params.push(f.val);
        parts.push(`${col} LIKE $${params.length}`);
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

    const orSql = buildOrFilterClause(orExpressions, params);
    if (orSql) {
      parts.push(orSql);
    }

    return parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "";
  }

  function buildOrderByClause(orderSpecs) {
    if (!Array.isArray(orderSpecs) || orderSpecs.length === 0) return "";
    const parts = orderSpecs.map((o) => {
      const dir = o.ascending !== false ? "ASC" : "DESC";
      let nulls = "";
      if (typeof o.nullsFirst === "boolean") {
        nulls = o.nullsFirst ? " NULLS FIRST" : " NULLS LAST";
      }
      return `${quoteIdent(o.col)} ${dir}${nulls}`;
    });
    return ` ORDER BY ${parts.join(", ")}`;
  }

  return {
    auth: {
      async getUser(token) {
        if (!token || typeof token !== "string") {
          return { data: { user: null }, error: { message: "Authentication token is missing" } };
        }
        const cleanToken = token.replace(/^Bearer\s+/i, "").trim();
        if (usersByToken && usersByToken[cleanToken]) {
          return { data: { user: usersByToken[cleanToken] }, error: null };
        }
        const verified = verifyStagingJwt(cleanToken);
        if (!verified.valid || !verified.user) {
          return { data: { user: null }, error: { message: verified.error || "Invalid or expired JWT" } };
        }
        return { data: { user: verified.user }, error: null };
      },
      admin: {
        async getUserById(userId) {
          if (!userId || typeof userId !== "string") {
            return { data: { user: null }, error: { message: "Invalid userId" } };
          }
          try {
            const row = await runInServiceRoleTransaction(pool, async (client) => {
              const r = await client.query(
                `SELECT id, email, email_confirmed_at, raw_user_meta_data, raw_user_metadata, raw_app_meta_data, raw_app_metadata, created_at
                 FROM auth.users WHERE id = $1 LIMIT 1`,
                [userId.trim()]
              );
              return r.rows && r.rows.length > 0 ? r.rows[0] : null;
            });
            if (!row) {
              return { data: { user: null }, error: { message: "User not found" } };
            }
            const user = {
              id: row.id,
              email: row.email,
              email_confirmed_at: row.email_confirmed_at,
              user_metadata: row.raw_user_meta_data || row.raw_user_metadata || {},
              app_metadata: row.raw_app_meta_data || row.raw_app_metadata || {},
              created_at: row.created_at
            };
            return { data: { user }, error: null };
          } catch (err) {
            return { data: { user: null }, error: { message: err?.message || String(err) } };
          }
        }
      }
    },

    from(table) {
      const cleanTable = quoteIdent(table);
      const filters = [];
      const orExpressions = [];
      const orderSpecs = [];
      let action = "select";
      let selectCols = "*";
      let selectOpts = {};
      let returning = false;
      let payload = null;
      let onConflictCol = null;
      let limitVal = null;
      let expectMode = "many";

      const executeQuery = async () => {
        const client = await pool.connect();
        let fatalReleaseError = null;
        let released = false;
        try {
          await client.query("BEGIN");
          await configureTransactionSession(client);

          const shouldReturnRows =
            roleMode === "service_role" ||
            returning === true ||
            expectMode === "single" ||
            expectMode === "maybeSingle";

          let resultRows = [];
          if (action === "select") {
            const params = [];
            const whereSql = buildWhereClause(filters, orExpressions, params);
            const orderSql = buildOrderByClause(orderSpecs);
            const limitSql = limitVal !== null ? ` LIMIT ${Number(limitVal)}` : "";
            const colExpr =
              selectCols && selectCols.trim() !== "*"
                ? selectCols.split(",").map((s) => quoteIdent(s.trim())).join(", ")
                : "*";
            const sql = `SELECT ${colExpr} FROM public.${cleanTable}${whereSql}${orderSql}${limitSql}`;
            const r = await client.query(sql, params);
            resultRows = r.rows;
          } else if (action === "insert" || action === "upsert") {
            const rowsToInsert = Array.isArray(payload) ? payload : [payload];
            for (const row of rowsToInsert) {
              const keys = Object.keys(row).filter((k) => row[k] !== undefined);
              const colsSql = keys.map(quoteIdent).join(", ");
              const params = keys.map((k) => serializeParamForColumn(table, k, row[k], cachedDynamicColumnTypes));
              const valsSql = keys.map((_, i) => `$${i + 1}`).join(", ");
              let conflictSql = "";
              if (action === "upsert" && onConflictCol) {
                const conflictCols = onConflictCol.split(",").map((c) => quoteIdent(c.trim())).join(", ");
                const updateSet = keys
                  .filter((k) => !onConflictCol.split(",").map((c) => c.trim()).includes(k))
                  .map((k) => `${quoteIdent(k)} = EXCLUDED.${quoteIdent(k)}`)
                  .join(", ");
                conflictSql = updateSet
                  ? ` ON CONFLICT (${conflictCols}) DO UPDATE SET ${updateSet}`
                  : ` ON CONFLICT (${conflictCols}) DO NOTHING`;
              }
              const returningSql = shouldReturnRows ? " RETURNING *" : "";
              const sql = `INSERT INTO public.${cleanTable} (${colsSql}) VALUES (${valsSql})${conflictSql}${returningSql}`;
              const r = await client.query(sql, params);
              if (shouldReturnRows && r.rows) {
                resultRows.push(...r.rows);
              }
            }
          } else if (action === "update") {
            const keys = Object.keys(payload).filter((k) => payload[k] !== undefined);
            const params = [];
            const setSql = keys
              .map((k) => {
                params.push(serializeParamForColumn(table, k, payload[k], cachedDynamicColumnTypes));
                return `${quoteIdent(k)} = $${params.length}`;
              })
              .join(", ");
            const whereSql = buildWhereClause(filters, orExpressions, params);
            const sql = `UPDATE public.${cleanTable} SET ${setSql}${whereSql} RETURNING *`;
            const r = await client.query(sql, params);
            resultRows = r.rows;
          } else if (action === "delete") {
            const params = [];
            const whereSql = buildWhereClause(filters, orExpressions, params);
            const sql = `DELETE FROM public.${cleanTable}${whereSql} RETURNING *`;
            const r = await client.query(sql, params);
            resultRows = r.rows;
          }

          await client.query("COMMIT");

          const wantExactCount = selectOpts && selectOpts.count === "exact";
          const isHeadOnly = Boolean(selectOpts && selectOpts.head === true);
          const countVal = wantExactCount ? resultRows.length : undefined;

          if (expectMode === "single") {
            if (resultRows.length !== 1) {
              return {
                data: null,
                count: countVal,
                error: { code: "PGRST116", message: `Expected 1 row, got ${resultRows.length}` }
              };
            }
            return { data: isHeadOnly ? null : resultRows[0], count: countVal, error: null };
          }
          if (expectMode === "maybeSingle") {
            return { data: isHeadOnly ? null : resultRows[0] || null, count: countVal, error: null };
          }
          if ((action === "insert" || action === "upsert") && !shouldReturnRows) {
            return { data: null, count: countVal, error: null };
          }
          return { data: isHeadOnly ? null : resultRows, count: countVal, error: null };
        } catch (err) {
          if (isFatalPgConnectionError(err)) {
            fatalReleaseError = err;
          } else {
            try {
              await client.query("ROLLBACK");
            } catch (rollbackErr) {
              if (isFatalPgConnectionError(rollbackErr)) {
                fatalReleaseError = rollbackErr;
              }
            }
          }
          return {
            data: null,
            count: null,
            error: {
              code: err?.code || "PG_ERROR",
              message: err?.message || String(err),
              details: err?.detail || null,
              hint: err?.hint || null
            }
          };
        } finally {
          if (!released) {
            released = true;
            if (fatalReleaseError) {
              client.release(fatalReleaseError);
            } else {
              client.release();
            }
          }
        }
      };

      const builder = {
        select(cols = "*", opts = {}) {
          selectCols = cols || "*";
          selectOpts = opts || {};
          if (action !== "select") {
            returning = true;
          }
          return builder;
        },
        returning(flag = true) {
          returning = Boolean(flag);
          return builder;
        },
        insert(data) {
          action = "insert";
          payload = data;
          return builder;
        },
        upsert(data, opts = {}) {
          action = "upsert";
          payload = data;
          onConflictCol = opts.onConflict || null;
          return builder;
        },
        update(data) {
          action = "update";
          payload = data;
          return builder;
        },
        delete() {
          action = "delete";
          return builder;
        },
        eq(col, val) {
          filters.push({ op: "eq", col, val });
          return builder;
        },
        neq(col, val) {
          filters.push({ op: "neq", col, val });
          return builder;
        },
        gt(col, val) {
          filters.push({ op: "gt", col, val });
          return builder;
        },
        gte(col, val) {
          filters.push({ op: "gte", col, val });
          return builder;
        },
        lt(col, val) {
          filters.push({ op: "lt", col, val });
          return builder;
        },
        lte(col, val) {
          filters.push({ op: "lte", col, val });
          return builder;
        },
        ilike(col, val) {
          filters.push({ op: "ilike", col, val });
          return builder;
        },
        like(col, val) {
          filters.push({ op: "like", col, val });
          return builder;
        },
        in(col, val) {
          filters.push({ op: "in", col, val });
          return builder;
        },
        is(col, val) {
          filters.push({ op: "is", col, val });
          return builder;
        },
        or(expr) {
          if (typeof expr === "string" && expr.trim()) {
            orExpressions.push(expr.trim());
          }
          return builder;
        },
        order(col, opts = {}) {
          orderSpecs.push({
            col,
            ascending: opts.ascending !== false,
            nullsFirst: typeof opts.nullsFirst === "boolean" ? opts.nullsFirst : undefined
          });
          return builder;
        },
        limit(n) {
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
        then(resolve, reject) {
          return executeQuery().then(resolve, reject);
        }
      };

      return builder;
    },

    async rpc(fnName, args = {}) {
      const cleanFn = quoteIdent(fnName);
      const keys = Object.keys(args || {}).filter((k) => args[k] !== undefined);
      const client = await pool.connect();
      let fatalReleaseError = null;
      let released = false;
      try {
        await client.query("BEGIN");
        await configureTransactionSession(client);

        const params = keys.map((k) => args[k]);
        const namedArgsSql = keys.map((k, i) => `${quoteIdent(k)} => $${i + 1}`).join(", ");
        const sql = `SELECT * FROM public.${cleanFn}(${namedArgsSql})`;
        const r = await client.query(sql, params);
        await client.query("COMMIT");

        if (r.rows.length === 1) {
          const colNames = Object.keys(r.rows[0]);
          if (
            colNames.length === 1 &&
            (colNames[0] === fnName ||
              typeof r.rows[0][colNames[0]] === "object" ||
              typeof r.rows[0][colNames[0]] === "boolean" ||
              fnName === "claim_email_dispatch_lease")
          ) {
            return { data: r.rows[0][colNames[0]], error: null };
          }
        }
        return { data: r.rows, error: null };
      } catch (err) {
        if (isFatalPgConnectionError(err)) {
          fatalReleaseError = err;
        } else {
          try {
            await client.query("ROLLBACK");
          } catch (rollbackErr) {
            if (isFatalPgConnectionError(rollbackErr)) {
              fatalReleaseError = rollbackErr;
            }
          }
        }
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
        if (!released) {
          released = true;
          if (fatalReleaseError) {
            client.release(fatalReleaseError);
          } else {
            client.release();
          }
        }
      }
    }
  };
}

export const STAGING_POOL_CONFIG = Object.freeze({
  max: 10,
  idleTimeoutMillis: 20000,
  connectionTimeoutMillis: 10000
});

let sharedStagingPool = null;
let sharedServiceAdapter = null;

export function getSharedStagingPool(env = process.env) {
  const cfg = validateStagingDatabaseConfig(env);
  if (!cfg.valid) {
    return null;
  }
  if (!sharedStagingPool) {
    sharedStagingPool = new Pool({
      connectionString: cfg.connectionString,
      ssl: cfg.ssl,
      max: STAGING_POOL_CONFIG.max,
      idleTimeoutMillis: STAGING_POOL_CONFIG.idleTimeoutMillis,
      connectionTimeoutMillis: STAGING_POOL_CONFIG.connectionTimeoutMillis
    });
    // Handle dropped idle connections (e.g. serverless PG scale-to-zero / network resets)
    // without triggering an uncaught EventEmitter error crash in Node.js.
    sharedStagingPool.on("error", (err) => {
      console.error(
        "[Staging PG Pool] Idle client error handled safely:",
        err?.code || "UNKNOWN",
        err?.message || String(err)
      );
    });
  }
  return sharedStagingPool;
}

export function getSharedStagingServiceAdapter(env = process.env) {
  const pool = getSharedStagingPool(env);
  if (!pool) return null;
  if (!sharedServiceAdapter) {
    sharedServiceAdapter = createPgSupabaseAdapter(pool, { roleMode: "service_role" });
    if (sharedServiceAdapter && typeof sharedServiceAdapter === "object") {
      sharedServiceAdapter.enableEmailLeaseRpc = true;
    }
  }
  return sharedServiceAdapter;
}

export function getCallerScopedStagingAdapter(userToken = null, env = process.env) {
  const pool = getSharedStagingPool(env);
  if (!pool) return null;
  if (userToken && typeof userToken === "string" && userToken.trim()) {
    const verified = verifyStagingJwt(userToken, env);
    if (verified.valid && verified.user) {
      return createPgSupabaseAdapter(pool, {
        roleMode: "authenticated",
        callerUser: verified.user
      });
    }
  }
  return createPgSupabaseAdapter(pool, { roleMode: "anon" });
}

export async function closeSharedStagingPool() {
  if (sharedStagingPool) {
    const p = sharedStagingPool;
    sharedStagingPool = null;
    sharedServiceAdapter = null;
    await p.end().catch(() => {});
  }
}

/**
 * Express Router for staging-only authentication and caller-scoped query/RPC execution.
 * Mounted at `/api/staging` ONLY when `isStagingPgAdapterEnabled()` is true.
 */
export function createStagingApiRouter() {
  const router = express.Router();

  const stagingLoginRateLimiter = createStagingAuthRateLimiter({
    routeKey: "staging_login",
    maxRequests: 10,
    windowMs: 15 * 60 * 1000,
    includeEmailKey: true,
    envMaxKey: "STAGING_AUTH_LOGIN_MAX_ATTEMPTS",
    envWindowKey: "STAGING_AUTH_RATE_WINDOW_MS"
  });

  const stagingSignupRateLimiter = createStagingAuthRateLimiter({
    routeKey: "staging_signup",
    maxRequests: 5,
    windowMs: 15 * 60 * 1000,
    includeEmailKey: true,
    envMaxKey: "STAGING_AUTH_SIGNUP_MAX_ATTEMPTS",
    envWindowKey: "STAGING_AUTH_RATE_WINDOW_MS"
  });

  // Fail-closed middleware: reject every request if staging adapter is not active
  router.use((_req, res, next) => {
    if (!isStagingPgAdapterEnabled()) {
      return res.status(404).json({ error: "API endpoint not found" });
    }
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    next();
  });

  // POST /api/staging/auth/signup (disabled by default; requires STAGING_ALLOW_PUBLIC_SIGNUP=true)
  router.post("/auth/signup", stagingSignupRateLimiter, async (req, res) => {
    try {
      const publicSignupEnabled =
        String(process.env.STAGING_ALLOW_PUBLIC_SIGNUP || "").trim().toLowerCase() === "true";
      if (!publicSignupEnabled) {
        return res.status(403).json({
          data: { user: null, session: null },
          error: {
            code: "STAGING_SIGNUP_DISABLED",
            message:
              "Public registration is disabled in staging. Set STAGING_ALLOW_PUBLIC_SIGNUP=true only for controlled testing."
          }
        });
      }

      const pool = getSharedStagingPool();
      if (!pool) return res.status(503).json({ error: "Staging database pool unavailable" });

      const email = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");
      const userMetadata = req.body?.options?.data || req.body?.data || {};

      if (!email || !email.includes("@") || password.length < 6) {
        return res.status(400).json({
          data: { user: null, session: null },
          error: { message: "Valid email and password (min 6 chars) are required." }
        });
      }

      try {
        const signupOutcome = await runInServiceRoleTransaction(pool, async (client) => {
          const existing = await client.query(
            "SELECT id FROM auth.users WHERE lower(email) = $1 LIMIT 1",
            [email]
          );
          if (existing.rows.length > 0) {
            return { duplicate: true, row: null };
          }

          const userId = crypto.randomUUID();
          const metaJson = JSON.stringify({
            full_name: userMetadata.full_name || email.split("@")[0]
          });

          // P0-1: Always use gen_salt('bf', 10) for new password hashes
          const ins = await client.query(
            `INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_metadata, raw_user_meta_data, raw_app_metadata, raw_app_meta_data)
             VALUES ($1, $2, crypt($3, gen_salt('bf', 10)), NOW(), $4::jsonb, $4::jsonb, '{}'::jsonb, '{}'::jsonb)
             RETURNING id, email, email_confirmed_at, raw_user_meta_data, raw_app_meta_data, created_at`,
            [userId, email, password, metaJson]
          );

          // Ensure profile row exists in public.profiles inside the same verified service_role transaction
          await client.query(
            `INSERT INTO public.profiles (id, full_name, created_at, updated_at)
             VALUES ($1, $2, NOW(), NOW())
             ON CONFLICT (id) DO NOTHING`,
            [userId, userMetadata.full_name || email.split("@")[0]]
          );

          return { duplicate: false, row: ins.rows[0] };
        });

        if (signupOutcome.duplicate) {
          return res.status(400).json({
            data: { user: null, session: null },
            error: { message: "User already registered" }
          });
        }

        const row = signupOutcome.row;
        const user = {
          id: row.id,
          email: row.email,
          role: "authenticated",
          aud: STAGING_JWT_AUDIENCE,
          iss: STAGING_JWT_ISSUER,
          email_confirmed_at: row.email_confirmed_at,
          user_metadata: row.raw_user_meta_data || {},
          app_metadata: row.raw_app_meta_data || {}
        };
        const accessToken = signStagingJwt(user);
        const session = {
          access_token: accessToken,
          token_type: "bearer",
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user
        };
        return res.status(200).json({ data: { user, session }, error: null });
      } catch (dbErr) {
        return res.status(500).json({
          data: { user: null, session: null },
          error: { message: dbErr?.message || "Failed to register staging user" }
        });
      }
    } catch (err) {
      return res.status(500).json({
        data: { user: null, session: null },
        error: { message: err?.message || "Internal staging auth error" }
      });
    }
  });

  // POST /api/staging/auth/login
  router.post("/auth/login", stagingLoginRateLimiter, async (req, res) => {
    try {
      const pool = getSharedStagingPool();
      if (!pool) return res.status(503).json({ error: "Staging database pool unavailable" });

      const email = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");

      if (!email || !password) {
        return res.status(400).json({
          data: { user: null, session: null },
          error: { message: "Invalid login credentials" }
        });
      }

      // P0-1 + P1-1: Verify DB target and run under SET LOCAL ROLE service_role for NOINHERIT compatibility;
      // NULL or empty encrypted_password ALWAYS rejects login
      const row = await runInServiceRoleTransaction(pool, async (client) => {
        const r = await client.query(
          `SELECT id, email, encrypted_password, email_confirmed_at,
                  COALESCE(raw_user_meta_data, raw_user_metadata, '{}'::jsonb) AS user_metadata,
                  COALESCE(raw_app_meta_data, raw_app_metadata, '{}'::jsonb) AS app_metadata,
                  CASE
                    WHEN encrypted_password IS NULL OR btrim(encrypted_password) = '' THEN FALSE
                    ELSE (encrypted_password = crypt($2, encrypted_password))
                  END AS password_ok
           FROM auth.users
           WHERE lower(email) = $1
           LIMIT 1`,
          [email, password]
        );
        return r.rows.length > 0 ? r.rows[0] : null;
      });

      if (!row || !row.password_ok) {
        return res.status(401).json({
          data: { user: null, session: null },
          error: { message: "Invalid login credentials" }
        });
      }

      const user = {
        id: row.id,
        email: row.email,
        role: "authenticated",
        aud: STAGING_JWT_AUDIENCE,
        iss: STAGING_JWT_ISSUER,
        email_confirmed_at: row.email_confirmed_at || new Date().toISOString(),
        user_metadata: row.user_metadata || {},
        app_metadata: row.app_metadata || {}
      };
      const accessToken = signStagingJwt(user);
      const session = {
        access_token: accessToken,
        token_type: "bearer",
        expires_in: 3600,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        user
      };
      return res.status(200).json({ data: { user, session }, error: null });
    } catch (err) {
      return res.status(500).json({
        data: { user: null, session: null },
        error: { message: err?.message || "Staging login failed" }
      });
    }
  });

  // GET /api/staging/auth/user
  router.get("/auth/user", (req, res) => {
    const authHeader = req.headers.authorization || "";
    const verified = verifyStagingJwt(authHeader);
    if (!verified.valid || !verified.user) {
      return res.status(401).json({
        data: { user: null },
        error: { message: verified.error || "Invalid or expired session token" }
      });
    }
    return res.status(200).json({ data: { user: verified.user }, error: null });
  });

  // POST /api/staging/auth/reset-password — Fail closed until Supabase Auth recovery is configured
  router.post("/auth/reset-password", (_req, res) => {
    return res.status(501).json({
      data: null,
      error: {
        status: 501,
        code: "STAGING_RECOVERY_UNSUPPORTED",
        message:
          "Password reset email delivery is unavailable in the local PostgreSQL staging adapter. Configure Supabase Auth to issue and verify recovery links."
      }
    });
  });

  // POST /api/staging/auth/update-user
  router.post("/auth/update-user", async (req, res) => {
    const authHeader = req.headers.authorization || "";
    const verified = verifyStagingJwt(authHeader);
    if (!verified.valid || !verified.user) {
      return res.status(401).json({
        data: { user: null },
        error: { message: verified.error || "Unauthorized" }
      });
    }
    const pool = getSharedStagingPool();
    if (!pool) return res.status(503).json({ error: "Staging database pool unavailable" });

    const newPassword = req.body?.password;
    const newData = req.body?.data;

    if (newPassword !== undefined && (typeof newPassword !== "string" || newPassword.length < 6)) {
      return res.status(400).json({
        data: { user: null },
        error: { message: "Password must be at least 6 characters long." }
      });
    }

    try {
      await runInServiceRoleTransaction(pool, async (client) => {
        if (typeof newPassword === "string" && newPassword.length >= 6) {
          await client.query(
            "UPDATE auth.users SET encrypted_password = crypt($1, gen_salt('bf', 10)), updated_at = NOW() WHERE id = $2",
            [newPassword, verified.user.id]
          );
        }
        if (newData && typeof newData === "object") {
          await client.query(
            "UPDATE auth.users SET raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb) || $1::jsonb, raw_user_metadata = COALESCE(raw_user_metadata, '{}'::jsonb) || $1::jsonb, updated_at = NOW() WHERE id = $2",
            [JSON.stringify(newData), verified.user.id]
          );
        }
      });
      return res.status(200).json({ data: { user: verified.user }, error: null });
    } catch (err) {
      return res.status(500).json({
        data: { user: null },
        error: { message: err?.message || "Failed to update staging user" }
      });
    }
  });

  // POST /api/staging/query — Caller-scoped PostgREST query execution enforcing PostgreSQL RLS
  router.post("/query", async (req, res) => {
    try {
      const extractedAuth = extractOptionalBearerAuthHeader(req.headers.authorization);
      let roleMode = "anon";
      let callerUser = null;

      if (extractedAuth.present && extractedAuth.header) {
        const verified = verifyStagingJwt(extractedAuth.header);
        if (!verified.valid || !verified.user) {
          return res.status(401).json({
            data: null,
            error: { code: "PGRST301", message: verified.error || "Invalid or expired JWT" }
          });
        }
        roleMode = "authenticated";
        callerUser = verified.user;
      }

      const {
        table,
        action = "select",
        selectCols = "*",
        selectOpts = {},
        returning = false,
        payload = null,
        upsertOpts = {},
        filters = [],
        orFilters = [],
        orders = [],
        limitVal = null,
        expectMode = "many"
      } = req.body || {};

      if (!table || typeof table !== "string" || !ALLOWED_PUBLIC_TABLES.has(table)) {
        return res.status(400).json({
          data: null,
          error: { code: "42P01", message: `Disallowed or unknown table: ${String(table)}` }
        });
      }

      // Enforce rate limiting and server-side input validation on public lead/contact/subscriber submissions
      const isPublicSubmissionTable =
        table === "crm_leads" || table === "contact_messages" || table === "newsletter_subscribers";
      if (isPublicSubmissionTable && (action === "insert" || action === "upsert")) {
        const rateLimitCheck = checkStagingLeadRateLimit(req);
        if (!rateLimitCheck.allowed) {
          res.setHeader("Retry-After", String(rateLimitCheck.retryAfterSec));
          return res.status(429).json({
            data: null,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: "Too many lead or form submissions from this client. Please wait and try again."
            }
          });
        }

        const validation = validateStagingLeadSubmission(table, payload);
        if (!validation.valid) {
          return res.status(400).json({
            data: null,
            error: {
              code: validation.code || "INVALID_INPUT",
              message: validation.error || "Invalid form submission payload."
            }
          });
        }
      }

      const pool = getSharedStagingPool();
      const adapter = createPgSupabaseAdapter(pool, { roleMode, callerUser });
      let qb = adapter.from(table);

      if (action === "select") {
        qb = qb.select(selectCols, selectOpts);
      } else if (action === "insert") {
        qb = qb.insert(payload);
        if (returning) qb = qb.select(selectCols, selectOpts);
      } else if (action === "upsert") {
        qb = qb.upsert(payload, upsertOpts);
        if (returning) qb = qb.select(selectCols, selectOpts);
      } else if (action === "update") {
        qb = qb.update(payload);
        if (returning) qb = qb.select(selectCols, selectOpts);
      } else if (action === "delete") {
        qb = qb.delete();
        if (returning) qb = qb.select(selectCols, selectOpts);
      } else {
        return res.status(400).json({ data: null, error: { message: `Invalid query action: ${action}` } });
      }

      if (Array.isArray(filters)) {
        for (const f of filters) {
          if (f && typeof f.op === "string" && typeof qb[f.op] === "function") {
            qb = qb[f.op](f.col, f.val);
          }
        }
      }

      if (Array.isArray(orFilters)) {
        for (const orExpr of orFilters) {
          qb = qb.or(orExpr);
        }
      }

      if (Array.isArray(orders)) {
        for (const o of orders) {
          if (o && o.col) {
            qb = qb.order(o.col, { ascending: o.ascending, nullsFirst: o.nullsFirst });
          }
        }
      }

      if (typeof limitVal === "number") {
        qb = qb.limit(limitVal);
      }

      let result;
      if (expectMode === "single") {
        result = await qb.single();
      } else if (expectMode === "maybeSingle") {
        result = await qb.maybeSingle();
      } else {
        result = await qb;
      }

      // Dispatch staging email sink admin notification for valid high-intent lead and contact inserts
      if (
        !result?.error &&
        (action === "insert" || action === "upsert") &&
        (table === "crm_leads" || table === "contact_messages")
      ) {
        const row = Array.isArray(payload) ? payload[0] : payload;
        if (row && typeof row === "object") {
          Promise.resolve(
            sendAdminLeadNotificationEmail({
              leadId: row.id || null,
              name: row.name,
              email: row.email,
              phone: row.phone || "",
              source: table === "contact_messages" ? `Contact Enquiry (${row.inquiry_type || "General"})` : (row.source || "CRM Lead"),
              interest: table === "contact_messages" ? (row.inquiry_type || "Contact Form") : (row.interest || "General Inquiry"),
              notes: table === "contact_messages" ? (row.message || "") : (row.notes || ""),
              amount: row.amount || 0,
              attribution: {
                utm_source: row.utm_source || null,
                utm_medium: row.utm_medium || null,
                utm_campaign: row.utm_campaign || null,
                utm_content: row.utm_content || null,
                utm_term: row.utm_term || null,
                referrer: row.referrer || null,
                landing_page: row.landing_page || null
              }
            })
          ).catch((notifyErr) => {
            console.warn("[Staging Adapter] Non-fatal admin lead notification warning:", notifyErr?.message || notifyErr);
          });
        }
      }

      return res.status(200).json(result);
    } catch (err) {
      return res.status(400).json({
        data: null,
        error: { code: "STAGING_QUERY_ERROR", message: err?.message || String(err) }
      });
    }
  });

  // POST /api/staging/rpc — Caller-scoped RPC execution (strictly blocks service_role-only RPCs)
  router.post("/rpc", async (req, res) => {
    try {
      const extractedAuth = extractOptionalBearerAuthHeader(req.headers.authorization);
      let roleMode = "anon";
      let callerUser = null;

      if (extractedAuth.present && extractedAuth.header) {
        const verified = verifyStagingJwt(extractedAuth.header);
        if (!verified.valid || !verified.user) {
          return res.status(401).json({
            data: null,
            error: { code: "PGRST301", message: verified.error || "Invalid or expired JWT" }
          });
        }
        roleMode = "authenticated";
        callerUser = verified.user;
      }

      const { fnName, args = {} } = req.body || {};
      if (!fnName || typeof fnName !== "string" || !FRONTEND_ALLOWED_RPCS.has(fnName)) {
        return res.status(403).json({
          data: null,
          error: {
            code: "42501",
            message: `RPC "${String(fnName)}" is restricted and not callable from client requests.`
          }
        });
      }

      const pool = getSharedStagingPool();
      const adapter = createPgSupabaseAdapter(pool, { roleMode, callerUser });
      const result = await adapter.rpc(fnName, args);
      return res.status(200).json(result);
    } catch (err) {
      return res.status(400).json({
        data: null,
        error: { code: "STAGING_RPC_ERROR", message: err?.message || String(err) }
      });
    }
  });

  return router;
}

const SERVER_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isValidServerEmail(rawEmail) {
  if (typeof rawEmail !== "string") return false;
  const trimmed = rawEmail.trim();
  if (!trimmed || trimmed.length > 254) return false;
  return SERVER_EMAIL_REGEX.test(trimmed);
}

/**
 * Standardized server-side phone validator:
 * - Accepts 10-digit Indian mobile numbers (e.g., 9876543210) or E.164 international phone numbers
 *   with 10 to 15 digits (e.g., +919876543210, +91 98765 43210).
 * - Rejects short strings ("123"), non-numeric garbage ("abc"), or >15 digit strings.
 */
export function validateServerPhoneInput(rawPhone, { required = false } = {}) {
  const str = typeof rawPhone === "string" ? rawPhone.trim() : "";
  if (!str) {
    if (required) {
      return {
        valid: false,
        normalized: "",
        code: "INVALID_PHONE_NUMBER",
        error: "A valid 10-digit mobile or E.164 phone number is required."
      };
    }
    return { valid: true, normalized: "" };
  }

  const compact = str.replace(/[\s\-().]/g, "");
  if (!/^\+?[0-9]+$/.test(compact)) {
    return {
      valid: false,
      normalized: "",
      code: "INVALID_PHONE_NUMBER",
      error: "Phone number must contain only digits (10-digit Indian mobile or E.164 format like +91 98765 43210)."
    };
  }

  const digits = compact.replace(/^\+/, "");
  if (digits.length < 10 || digits.length > 15) {
    return {
      valid: false,
      normalized: "",
      code: "INVALID_PHONE_NUMBER",
      error: "Phone number must be between 10 and 15 digits (e.g. 9876543210 or +91 98765 43210)."
    };
  }

  if (digits.length === 10 && !/^[6-9][0-9]{9}$/.test(digits)) {
    return {
      valid: false,
      normalized: "",
      code: "INVALID_PHONE_NUMBER",
      error: "10-digit Indian mobile numbers must start with 6, 7, 8, or 9."
    };
  }

  const normalized = compact.startsWith("+")
    ? compact
    : digits.length === 10
    ? `+91${digits}`
    : `+${digits}`;

  return { valid: true, normalized };
}

export function validateStagingLeadSubmission(table, payload) {
  const rows = Array.isArray(payload) ? payload : payload && typeof payload === "object" ? [payload] : [];
  if (rows.length === 0) {
    return { valid: false, code: "INVALID_INPUT", error: "Submission payload cannot be empty." };
  }

  for (const row of rows) {
    if (!row || typeof row !== "object") {
      return { valid: false, code: "INVALID_INPUT", error: "Submission entry must be a JSON object." };
    }

    if (!isValidServerEmail(row.email)) {
      return {
        valid: false,
        code: "INVALID_EMAIL",
        error: "A valid email address is required."
      };
    }

    if (table === "crm_leads" || table === "contact_messages") {
      const cleanName = typeof row.name === "string" ? row.name.trim() : "";
      if (!cleanName || cleanName.length < 2) {
        return {
          valid: false,
          code: "INVALID_NAME",
          error: "Full name is required (at least 2 characters)."
        };
      }

      if (row.phone !== undefined && row.phone !== null && String(row.phone).trim() !== "") {
        const phoneCheck = validateServerPhoneInput(String(row.phone), { required: false });
        if (!phoneCheck.valid) {
          return phoneCheck;
        }
      }
    }

    if (table === "contact_messages") {
      const cleanMessage = typeof row.message === "string" ? row.message.trim() : "";
      if (!cleanMessage) {
        return {
          valid: false,
          code: "INVALID_MESSAGE",
          error: "Please enter a message before submitting."
        };
      }
    }
  }

  return { valid: true };
}

const STAGING_LEAD_RATE_BUCKETS = new Map();
const STAGING_LEAD_WINDOW_MS = 15 * 60 * 1000;
const STAGING_LEAD_MAX_SUBMISSIONS = 25;

export function resetStagingLeadRateLimits() {
  STAGING_LEAD_RATE_BUCKETS.clear();
}

export function checkStagingLeadRateLimit(req) {
  const forwarded = req?.headers?.["x-forwarded-for"];
  const ip =
    (typeof forwarded === "string" ? forwarded.split(",")[0].trim() : "") ||
    req?.ip ||
    req?.socket?.remoteAddress ||
    "127.0.0.1";
  const key = `lead_rate:${ip}`;
  const now = Date.now();
  const existing = STAGING_LEAD_RATE_BUCKETS.get(key);

  if (!existing || now >= existing.resetAt) {
    STAGING_LEAD_RATE_BUCKETS.set(key, {
      count: 1,
      resetAt: now + STAGING_LEAD_WINDOW_MS
    });
    return { allowed: true, remaining: STAGING_LEAD_MAX_SUBMISSIONS - 1, retryAfterSec: 0 };
  }

  if (existing.count >= STAGING_LEAD_MAX_SUBMISSIONS) {
    const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    return { allowed: false, remaining: 0, retryAfterSec };
  }

  existing.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, STAGING_LEAD_MAX_SUBMISSIONS - existing.count),
    retryAfterSec: 0
  };
}

