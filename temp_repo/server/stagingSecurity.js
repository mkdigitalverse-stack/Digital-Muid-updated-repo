/**
 * DIGITALMUID V4.3 — STAGING SECURITY & ISOLATION CONTROLS
 * File: server/stagingSecurity.js
 *
 * Centralizes fail-closed staging safeguards:
 * 1. Staging runtime & email isolation detection (`STAGING_PG_ADAPTER=true`, `APP_ENV=staging`, `STAGING=true`).
 * 2. Application URL parameterization via `APP_URL` with production-apex protection in staging.
 * 3. Hosted staging access gate (HTTP Basic Auth, X-Staging-Access-Token, optional IP allowlist, fail-closed).
 * 4. Sliding-window rate limiting for `/api/staging/auth/login` and `/api/staging/auth/signup`.
 * 5. Search-engine blocking (`X-Robots-Tag: noindex, nofollow`, `/robots.txt`) and HTML sanitization
 *    that strips production Google Tag Manager (`GTM-M6GRBJX`) and Meta Pixel in staging.
 */

import crypto from "node:crypto";

const PRODUCTION_APEX_HOSTS = new Set(["digitalmuid.in", "www.digitalmuid.in"]);
const DEFAULT_PRODUCTION_APP_URL = "https://digitalmuid.in";
const DEFAULT_STAGING_APP_URL = "http://127.0.0.1:3000";

/**
 * Returns true when running in an explicit staging runtime (hosted or local Option C staging).
 * Note: intentionally excludes `APP_ENV=test` + `ALLOW_STAGING_TEST_WRITES=true` unit test harnesses
 * so production and offline unit test paths remain unaffected unless staging is actually active.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
export function isStagingRuntime(env = process.env) {
  if (!env || typeof env !== "object") return false;
  const appEnv = String(env.APP_ENV || "").trim().toLowerCase();
  const stagingAdapter = String(env.STAGING_PG_ADAPTER || "").trim().toLowerCase();
  const stagingFlag = String(env.STAGING || "").trim().toLowerCase();
  return (
    stagingAdapter === "true" ||
    appEnv === "staging" ||
    appEnv.includes("staging") ||
    stagingFlag === "true"
  );
}

/**
 * Returns true whenever outbound Resend email delivery MUST be blocked and routed to the staging sink.
 * Fail-closed: triggers whenever STAGING_PG_ADAPTER=true, APP_ENV=staging (or contains staging), or STAGING=true.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
export function isStagingEmailIsolationRequired(env = process.env) {
  return isStagingRuntime(env);
}

/**
 * Validates APP_URL when staging email isolation is active.
 * Rejects malformed URLs, non-HTTP(S) schemes, and production apex URLs (https://digitalmuid.in)
 * so staging emails can never leak production links or unsafe schemes.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ valid: boolean, url?: string, reason?: string }}
 */
export function validateStagingAppUrl(env = process.env) {
  const raw = String(env?.APP_URL || "").trim();
  if (!raw || raw === "MY_APP_URL") {
    return { valid: true, url: DEFAULT_STAGING_APP_URL };
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      valid: false,
      reason: `Malformed APP_URL configured in staging: "${raw}"`
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      valid: false,
      reason: `Unsupported APP_URL protocol "${parsed.protocol}" in staging (must be http: or https:)`
    };
  }

  const host = parsed.hostname.trim().toLowerCase();
  if (PRODUCTION_APEX_HOSTS.has(host)) {
    return {
      valid: false,
      reason: `Production apex APP_URL "${host}" is strictly prohibited in staging mode`
    };
  }

  return {
    valid: true,
    url: parsed.origin + parsed.pathname.replace(/\/+$/, "")
  };
}

export function isPreviewAppHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase();
  if (!host) return false;
  return (
    host.endsWith(".run.app") ||
    host.startsWith("ais-dev-") ||
    host.startsWith("ais-pre-") ||
    host.endsWith(".web.app") ||
    host.endsWith(".firebaseapp.com") ||
    host.endsWith(".appspot.com")
  );
}

/**
 * Resolves the normalized application base URL from APP_URL.
 * - In staging mode, never falls back to https://digitalmuid.in and rejects production apex URLs.
 * - In non-staging mode, rejects preview/container hosts (*.run.app, ais-dev-*, ais-pre-*) so
 *   preview URLs can never accidentally replace production https://digitalmuid.in.
 * - When NODE_ENV=production (non-staging), only digitalmuid.in / www.digitalmuid.in are accepted.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {string}
 */
export function resolveAppBaseUrl(env = process.env) {
  const inStaging = isStagingRuntime(env);
  if (inStaging) {
    const check = validateStagingAppUrl(env);
    if (!check.valid || !check.url) {
      throw new Error(check.reason || "Invalid staging APP_URL configuration");
    }
    return check.url;
  }

  const raw = String(env?.APP_URL || "").trim();
  if (!raw || raw === "MY_APP_URL") {
    return DEFAULT_PRODUCTION_APP_URL;
  }

  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const host = parsed.hostname.trim().toLowerCase();
      if (isPreviewAppHost(host)) {
        return DEFAULT_PRODUCTION_APP_URL;
      }
      const isNodeProd = String(env?.NODE_ENV || "").trim().toLowerCase() === "production";
      if (isNodeProd && !PRODUCTION_APEX_HOSTS.has(host)) {
        return DEFAULT_PRODUCTION_APP_URL;
      }
      return parsed.origin + parsed.pathname.replace(/\/+$/, "");
    }
  } catch {
    // Fall back to canonical production URL in non-staging if APP_URL is unparseable
  }

  return DEFAULT_PRODUCTION_APP_URL;
}

/**
 * Timing-safe string comparison using SHA-256 digests so lengths are never leaked.
 */
function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function normalizeIp(rawIp) {
  const clean = String(rawIp || "").trim();
  if (!clean) return "";
  if (clean.startsWith("::ffff:")) {
    return clean.slice(7);
  }
  return clean;
}

function isLoopbackIp(rawIp) {
  const ip = normalizeIp(rawIp);
  return ip === "127.0.0.1" || ip === "::1";
}

function isLoopbackRequest(req) {
  const remoteIp = req?.socket?.remoteAddress || req?.ip || "";
  if (!isLoopbackIp(remoteIp)) return false;
  if (req?.headers?.["x-forwarded-for"]) return false;
  const hostHeader = String(req?.headers?.host || "").trim().toLowerCase();
  const hostname = hostHeader.replace(/:\d+$/, "");
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Staging access session cookie configuration & cryptographic helpers.
 * Uses a dedicated secret (`STAGING_ACCESS_COOKIE_SECRET`) strictly separate from
 * `STAGING_AUTH_HMAC_SECRET` so infrastructure gate sessions never share signing
 * material with application user JWTs.
 */
export const STAGING_ACCESS_COOKIE_NAME = "dm_staging_access";
const STAGING_ACCESS_COOKIE_ISSUER = "digitalmuid-staging-access-gate";
const STAGING_ACCESS_COOKIE_DOMAIN_SEP = "dm-staging-access-v1";
const DEFAULT_STAGING_ACCESS_COOKIE_TTL_SECONDS = 8 * 60 * 60; // 8 hours
const MIN_STAGING_ACCESS_COOKIE_TTL_SECONDS = 300; // 5 minutes
const MAX_STAGING_ACCESS_COOKIE_TTL_SECONDS = 24 * 60 * 60; // 24 hours
const PLACEHOLDER_SECRET_PATTERNS = ["placeholder", "changeme", "your_", "replace_me", "replace-me"];

function toBase64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input) {
  let s = String(input || "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4 !== 0) s += "=";
  return Buffer.from(s, "base64");
}

function getStagingAccessCookieTtlSeconds(env = process.env) {
  const raw = parseInt(String(env?.STAGING_ACCESS_COOKIE_TTL_SECONDS || ""), 10);
  if (!Number.isFinite(raw)) {
    return DEFAULT_STAGING_ACCESS_COOKIE_TTL_SECONDS;
  }
  return Math.min(
    MAX_STAGING_ACCESS_COOKIE_TTL_SECONDS,
    Math.max(MIN_STAGING_ACCESS_COOKIE_TTL_SECONDS, raw)
  );
}

/**
 * Validates that STAGING_ACCESS_COOKIE_SECRET is configured, >= 32 chars, not a
 * placeholder, and strictly distinct from STAGING_AUTH_HMAC_SECRET.
 */
export function validateStagingAccessCookieSecret(env = process.env) {
  const secret = String(env?.STAGING_ACCESS_COOKIE_SECRET || "").trim();
  if (!secret) {
    return {
      valid: false,
      code: "MISSING_COOKIE_SECRET",
      message: "STAGING_ACCESS_COOKIE_SECRET must be configured (>= 32 chars, distinct from STAGING_AUTH_HMAC_SECRET)."
    };
  }
  if (secret.length < 32) {
    return {
      valid: false,
      code: "WEAK_COOKIE_SECRET",
      message: "STAGING_ACCESS_COOKIE_SECRET must be at least 32 characters long."
    };
  }
  const lower = secret.toLowerCase();
  if (PLACEHOLDER_SECRET_PATTERNS.some((p) => lower.includes(p))) {
    return {
      valid: false,
      code: "PLACEHOLDER_COOKIE_SECRET",
      message: "STAGING_ACCESS_COOKIE_SECRET contains a placeholder value."
    };
  }
  const appAuthSecret = String(env?.STAGING_AUTH_HMAC_SECRET || "").trim();
  if (appAuthSecret && timingSafeEqualString(secret, appAuthSecret)) {
    return {
      valid: false,
      code: "REUSED_AUTH_HMAC_SECRET",
      message: "STAGING_ACCESS_COOKIE_SECRET must be strictly separate from STAGING_AUTH_HMAC_SECRET."
    };
  }
  return { valid: true, secret };
}

function computeBasicCredentialFingerprint(user, pass) {
  return crypto
    .createHash("sha256")
    .update(`${STAGING_ACCESS_COOKIE_DOMAIN_SEP}:cred:${user}:${pass}`, "utf8")
    .digest("hex")
    .slice(0, 24);
}

/**
 * Parses an HTTP Cookie header into a key -> value map.
 */
export function parseCookieHeader(cookieHeader) {
  const result = {};
  const raw = String(cookieHeader || "");
  if (!raw) return result;
  for (const part of raw.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

/**
 * Signs a staging access session cookie payload with STAGING_ACCESS_COOKIE_SECRET.
 * Binds the session to the active Basic Auth credential fingerprint so rotating
 * STAGING_ACCESS_PASSWORD immediately invalidates all previously issued cookies.
 */
export function signStagingAccessCookie(username, env = process.env, options = {}) {
  const secretCheck = validateStagingAccessCookieSecret(env);
  if (!secretCheck.valid || !secretCheck.secret) {
    throw new Error(secretCheck.message || "Invalid STAGING_ACCESS_COOKIE_SECRET");
  }
  const expectedUser = String(env?.STAGING_ACCESS_USER || "").trim();
  const expectedPass = String(env?.STAGING_ACCESS_PASSWORD || "").trim();
  if (!expectedUser || !expectedPass) {
    throw new Error("STAGING_ACCESS_USER and STAGING_ACCESS_PASSWORD are required to sign staging access cookie");
  }

  const nowSec = Number.isFinite(options.nowSec) ? Math.floor(options.nowSec) : Math.floor(Date.now() / 1000);
  const ttlSec = Number.isFinite(options.ttlSec)
    ? Math.max(1, Math.floor(options.ttlSec))
    : getStagingAccessCookieTtlSeconds(env);
  const exp = nowSec + ttlSec;

  const payload = {
    v: 1,
    iss: STAGING_ACCESS_COOKIE_ISSUER,
    sub: String(username || expectedUser),
    credHash: computeBasicCredentialFingerprint(expectedUser, expectedPass),
    iat: nowSec,
    exp,
    jti: crypto.randomBytes(12).toString("hex")
  };

  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const sig = toBase64Url(
    crypto
      .createHmac("sha256", secretCheck.secret)
      .update(`${STAGING_ACCESS_COOKIE_DOMAIN_SEP}.${payloadB64}`, "utf8")
      .digest()
  );

  return {
    token: `${payloadB64}.${sig}`,
    maxAgeSec: ttlSec,
    expiresAt: exp
  };
}

/**
 * Verifies a signed staging access session cookie.
 * Enforces constant-time HMAC validation, strict expiration, issuer/version checks,
 * and active Basic Auth credential fingerprint binding.
 */
export function verifyStagingAccessCookie(cookieToken, env = process.env, options = {}) {
  const secretCheck = validateStagingAccessCookieSecret(env);
  if (!secretCheck.valid || !secretCheck.secret) {
    return { valid: false, reason: secretCheck.code || "INVALID_COOKIE_SECRET" };
  }
  const expectedUser = String(env?.STAGING_ACCESS_USER || "").trim();
  const expectedPass = String(env?.STAGING_ACCESS_PASSWORD || "").trim();
  if (!expectedUser || !expectedPass) {
    return { valid: false, reason: "BASIC_AUTH_UNCONFIGURED" };
  }

  const raw = String(cookieToken || "").trim();
  if (!raw) {
    return { valid: false, reason: "MISSING_COOKIE" };
  }

  const parts = raw.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: "MALFORMED_COOKIE" };
  }

  const [payloadB64, suppliedSig] = parts;
  const expectedSig = toBase64Url(
    crypto
      .createHmac("sha256", secretCheck.secret)
      .update(`${STAGING_ACCESS_COOKIE_DOMAIN_SEP}.${payloadB64}`, "utf8")
      .digest()
  );

  if (!timingSafeEqualString(suppliedSig, expectedSig)) {
    return { valid: false, reason: "INVALID_SIGNATURE" };
  }

  let payload;
  try {
    payload = JSON.parse(fromBase64Url(payloadB64).toString("utf8"));
  } catch {
    return { valid: false, reason: "INVALID_PAYLOAD" };
  }

  if (!payload || typeof payload !== "object") {
    return { valid: false, reason: "INVALID_PAYLOAD" };
  }
  if (payload.v !== 1 || payload.iss !== STAGING_ACCESS_COOKIE_ISSUER) {
    return { valid: false, reason: "INVALID_ISSUER" };
  }

  const nowSec = Number.isFinite(options.nowSec) ? Math.floor(options.nowSec) : Math.floor(Date.now() / 1000);
  if (!Number.isFinite(payload.exp) || !Number.isFinite(payload.iat)) {
    return { valid: false, reason: "INVALID_TIMESTAMPS" };
  }
  if (nowSec >= payload.exp) {
    return { valid: false, reason: "COOKIE_EXPIRED" };
  }
  if (payload.iat > nowSec + 60) {
    return { valid: false, reason: "COOKIE_NOT_YET_VALID" };
  }

  const expectedCredHash = computeBasicCredentialFingerprint(expectedUser, expectedPass);
  if (!timingSafeEqualString(String(payload.credHash || ""), expectedCredHash)) {
    return { valid: false, reason: "CREDENTIAL_ROTATED" };
  }

  return { valid: true, payload };
}

/**
 * Formats the Set-Cookie header value with HttpOnly, Secure, SameSite=Lax, Path=/, and Max-Age.
 */
export function buildStagingAccessSetCookieHeader(token, maxAgeSec) {
  return `${STAGING_ACCESS_COOKIE_NAME}=${token}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=Lax`;
}

/**
 * Safely inspects an optional Authorization header on guest/optional-auth endpoints.
 * - Empty/missing -> `{ present: false, header: null, ignoredBasicGateHeader: false }`
 * - In staging, a `Basic ...` header (browser-cached staging access gate credential) is
 *   treated as absent for application JWT auth so guest endpoints keep working cleanly.
 * - Any `Bearer ...` header (valid OR invalid) and any other non-Basic Authorization value
 *   is preserved verbatim (`present: true`) so invalid Bearer tokens ALWAYS fail closed with 401.
 * - Outside staging (production), behaves identically to checking non-empty `authHeader`.
 */
export function extractOptionalBearerAuthHeader(authHeader, env = process.env) {
  if (authHeader === undefined || authHeader === null) {
    return { present: false, header: null, ignoredBasicGateHeader: false };
  }
  const normalized = String(authHeader).trim();
  if (!normalized) {
    return { present: false, header: null, ignoredBasicGateHeader: false };
  }
  if (isStagingRuntime(env) && /^Basic\s+/i.test(normalized)) {
    return { present: false, header: null, ignoredBasicGateHeader: true };
  }
  return { present: true, header: normalized, ignoredBasicGateHeader: false };
}

/**
 * Paths exempted from the staging Basic Auth / Access Token gate:
 * - Health probes (read-only status, no PII)
 * - /robots.txt (crawler disallow)
 * - /api/payments/webhook (authenticated by strict Razorpay HMAC-SHA256 X-Razorpay-Signature)
 */
const STAGING_GATE_EXEMPT_PATHS = new Set([
  "/healthz",
  "/health",
  "/api/health",
  "/robots.txt",
  "/api/payments/webhook"
]);

/**
 * Sets `X-Robots-Tag: noindex, nofollow, noarchive` on every response when staging is active.
 */
export function stagingRobotsHeaderMiddleware(_req, res, next) {
  if (isStagingRuntime()) {
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  }
  return next();
}

/**
 * Serves a strict `Disallow: /` robots.txt in staging mode.
 */
export function stagingRobotsTxtMiddleware(req, res, next) {
  if (isStagingRuntime() && req.path === "/robots.txt") {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    return res.status(200).send("User-agent: *\nDisallow: /\n");
  }
  return next();
}

function appendSetCookieHeader(res, cookieValue) {
  if (typeof res.append === "function") {
    res.append("Set-Cookie", cookieValue);
    return;
  }
  const existing = typeof res.getHeader === "function" ? res.getHeader("Set-Cookie") : undefined;
  if (!existing) {
    res.setHeader("Set-Cookie", cookieValue);
  } else if (Array.isArray(existing)) {
    res.setHeader("Set-Cookie", [...existing, cookieValue]);
  } else {
    res.setHeader("Set-Cookie", [String(existing), cookieValue]);
  }
}

/**
 * Hosted staging access gate middleware.
 *
 * When `isStagingRuntime()` is false (production/dev), acts as a complete pass-through.
 * When `isStagingRuntime()` is true:
 * - Exempts `/api/payments/webhook` (strict Razorpay HMAC signature verification),
 *   `/robots.txt`, and health endpoints (`/healthz`, `/health`, `/api/health`).
 * - Enforces configured `STAGING_ALLOWED_IPS` (if set) -> 403 on mismatch.
 * - Enforces configured `STAGING_ACCESS_USER` + `STAGING_ACCESS_PASSWORD` (HTTP Basic Auth
 *   establishing a signed `HttpOnly; Secure; SameSite=Lax` cookie signed with the separate
 *   `STAGING_ACCESS_COOKIE_SECRET`) and/or `STAGING_ACCESS_TOKEN` (`X-Staging-Access-Token`).
 * - NEVER consumes or overwrites `Authorization: Bearer ...` application JWT headers.
 * - Strips only consumed `Authorization: Basic ...` gate credentials so browser-cached Basic
 *   headers never collide with downstream guest/optional-auth JWT parsers.
 * - Fails closed with HTTP 503 if gate credentials or cookie signing secret are missing/weak/reused.
 */
export function createStagingAccessGateMiddleware(envProvider = () => process.env) {
  return function stagingAccessGateMiddleware(req, res, next) {
    const env = envProvider();
    if (!isStagingRuntime(env)) {
      return next();
    }

    // Always emit X-Robots-Tag even on gate responses
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");

    const reqPath = String(req.path || "").trim();
    if (STAGING_GATE_EXEMPT_PATHS.has(reqPath)) {
      return next();
    }

    const expectedUser = String(env.STAGING_ACCESS_USER || "").trim();
    const expectedPass = String(env.STAGING_ACCESS_PASSWORD || "").trim();
    const hasBasicAuth = Boolean(expectedUser && expectedPass);
    const hasPartialBasicAuth = Boolean((expectedUser && !expectedPass) || (!expectedUser && expectedPass));

    const expectedToken = String(env.STAGING_ACCESS_TOKEN || "").trim();
    const hasAccessToken = expectedToken.length >= 24;
    const hasWeakAccessToken = expectedToken.length > 0 && expectedToken.length < 24;

    const allowedIps = String(env.STAGING_ALLOWED_IPS || "")
      .split(",")
      .map((s) => normalizeIp(s))
      .filter(Boolean);
    const hasIpAllowlist = allowedIps.length > 0;

    const rawCookieSecret = String(env.STAGING_ACCESS_COOKIE_SECRET || "").trim();
    const cookieSecretValidation =
      hasBasicAuth || rawCookieSecret.length > 0
        ? validateStagingAccessCookieSecret(env)
        : { valid: true };

    // Fail closed if Basic Auth is partial, token is weak, or cookie secret is missing/weak/reused
    if (hasPartialBasicAuth || hasWeakAccessToken || !cookieSecretValidation.valid) {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
      return res.status(503).json({
        error: "Staging Access Gate Misconfigured",
        code: "STAGING_ACCESS_GATE_MISCONFIGURED",
        message: !cookieSecretValidation.valid
          ? cookieSecretValidation.message
          : "Staging access credentials are incomplete or too weak. Configure STAGING_ACCESS_USER + STAGING_ACCESS_PASSWORD + STAGING_ACCESS_COOKIE_SECRET (>=32 chars), or a >=24-char STAGING_ACCESS_TOKEN."
      });
    }

    const requireGateExplicit = String(env.STAGING_REQUIRE_ACCESS_GATE || "").trim().toLowerCase() === "true";
    const allowLocalBypass =
      String(env.STAGING_ALLOW_UNAUTHENTICATED_LOCALHOST || "").trim().toLowerCase() === "true";

    if (!hasBasicAuth && !hasAccessToken && !hasIpAllowlist) {
      if (allowLocalBypass && !requireGateExplicit && isLoopbackRequest(req)) {
        return next();
      }
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
      return res.status(503).json({
        error: "Staging Access Gate Required",
        code: "STAGING_ACCESS_GATE_UNCONFIGURED",
        message: "Hosted staging access gate is not configured. Set STAGING_ACCESS_USER + STAGING_ACCESS_PASSWORD + STAGING_ACCESS_COOKIE_SECRET or STAGING_ACCESS_TOKEN."
      });
    }

    // Check IP allowlist first if configured
    if (hasIpAllowlist) {
      const clientIp = normalizeIp(req.ip || req.socket?.remoteAddress || "");
      if (!clientIp || !allowedIps.includes(clientIp)) {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
        return res.status(403).json({
          error: "Forbidden",
          code: "STAGING_IP_FORBIDDEN",
          message: "Access to this staging environment is restricted to authorized IP addresses."
        });
      }
      // If ONLY IP allowlist is configured (no Basic Auth / token), IP match grants access
      if (!hasBasicAuth && !hasAccessToken) {
        return next();
      }
    }

    // Check X-Staging-Access-Token if configured (never touches Authorization: Bearer)
    if (hasAccessToken) {
      const providedToken = String(req.headers?.["x-staging-access-token"] || "").trim();
      if (providedToken && timingSafeEqualString(providedToken, expectedToken)) {
        return next();
      }
    }

    // Check signed HttpOnly staging access session cookie first when Basic Auth gate is active.
    // This allows browsers to send `Authorization: Bearer <app-jwt>` on authenticated API calls
    // without colliding with HTTP Basic Auth.
    if (hasBasicAuth) {
      const cookies = parseCookieHeader(req.headers?.cookie);
      const sessionCookie = cookies[STAGING_ACCESS_COOKIE_NAME];
      if (sessionCookie) {
        const cookieCheck = verifyStagingAccessCookie(sessionCookie, env);
        if (cookieCheck.valid) {
          // If the browser also auto-attached cached `Authorization: Basic ...` on a guest request,
          // strip ONLY the Basic gate header while leaving `Authorization: Bearer ...` untouched.
          const currentAuth = String(req.headers?.authorization || "").trim();
          if (/^Basic\s+/i.test(currentAuth)) {
            delete req.headers.authorization;
          }
          return next();
        }
      }

      // Otherwise check HTTP Basic Auth and establish the signed staging access session cookie
      const authHeader = String(req.headers?.authorization || "").trim();
      if (/^Basic\s+/i.test(authHeader)) {
        try {
          const decoded = Buffer.from(authHeader.replace(/^Basic\s+/i, "").trim(), "base64").toString("utf8");
          const colonIdx = decoded.indexOf(":");
          if (colonIdx > 0) {
            const suppliedUser = decoded.slice(0, colonIdx);
            const suppliedPass = decoded.slice(colonIdx + 1);
            const userMatch = timingSafeEqualString(suppliedUser, expectedUser);
            const passMatch = timingSafeEqualString(suppliedPass, expectedPass);
            if (userMatch && passMatch) {
              const signed = signStagingAccessCookie(suppliedUser, env);
              appendSetCookieHeader(res, buildStagingAccessSetCookieHeader(signed.token, signed.maxAgeSec));
              // Strip the consumed Basic gate header so downstream guest routes do not treat it as a JWT
              delete req.headers.authorization;
              return next();
            }
          }
        } catch {
          // Fall through to 401
        }
      }
    }

    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    if (hasBasicAuth) {
      res.setHeader("WWW-Authenticate", 'Basic realm="DigitalMuid Staging", charset="UTF-8"');
    }
    return res.status(401).json({
      error: "Unauthorized",
      code: "STAGING_ACCESS_REQUIRED",
      message: "Valid staging access credentials are required."
    });
  };
}

// ============================================================================
// SLIDING-WINDOW RATE LIMITER FOR STAGING AUTH ENDPOINTS
// ============================================================================

const stagingAuthRateBuckets = new Map();
const MAX_RATE_BUCKET_KEYS = 10000;

export function resetStagingAuthRateLimits() {
  stagingAuthRateBuckets.clear();
}

function pruneAndRecordHit(key, nowMs, windowMs, maxRequests) {
  if (stagingAuthRateBuckets.size >= MAX_RATE_BUCKET_KEYS && !stagingAuthRateBuckets.has(key)) {
    // Evict expired entries first; if still full, evict oldest entry
    for (const [k, timestamps] of stagingAuthRateBuckets.entries()) {
      const recent = timestamps.filter((t) => nowMs - t < windowMs);
      if (recent.length === 0) {
        stagingAuthRateBuckets.delete(k);
      } else {
        stagingAuthRateBuckets.set(k, recent);
      }
    }
    if (stagingAuthRateBuckets.size >= MAX_RATE_BUCKET_KEYS) {
      const firstKey = stagingAuthRateBuckets.keys().next().value;
      if (firstKey !== undefined) stagingAuthRateBuckets.delete(firstKey);
    }
  }

  const existing = stagingAuthRateBuckets.get(key) || [];
  const active = existing.filter((t) => nowMs - t < windowMs);
  if (active.length >= maxRequests) {
    const oldestInWindow = active[0];
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (nowMs - oldestInWindow)) / 1000));
    stagingAuthRateBuckets.set(key, active);
    return { allowed: false, retryAfterSec };
  }

  active.push(nowMs);
  stagingAuthRateBuckets.set(key, active);
  return { allowed: true, retryAfterSec: 0 };
}

/**
 * Creates an Express rate-limiting middleware for staging authentication routes.
 *
 * @param {object} options
 * @param {string} options.routeKey - Identifier such as "staging_login" or "staging_signup"
 * @param {number} [options.maxRequests=10]
 * @param {number} [options.windowMs=900000]
 * @param {boolean} [options.includeEmailKey=false]
 */
export function createStagingAuthRateLimiter({
  routeKey,
  maxRequests = 10,
  windowMs = 15 * 60 * 1000,
  includeEmailKey = false,
  envMaxKey = null,
  envWindowKey = null
}) {
  return function stagingAuthRateLimitMiddleware(req, res, next) {
    const envMax = envMaxKey ? parseInt(String(process.env[envMaxKey] || ""), 10) : NaN;
    const envWindow = envWindowKey ? parseInt(String(process.env[envWindowKey] || ""), 10) : NaN;
    const effectiveMax = Number.isFinite(envMax) && envMax > 0 ? envMax : maxRequests;
    const effectiveWindow = Number.isFinite(envWindow) && envWindow > 0 ? envWindow : windowMs;

    const nowMs = Date.now();
    const clientIp = normalizeIp(req.ip || req.socket?.remoteAddress || "unknown");

    const ipCheck = pruneAndRecordHit(`${routeKey}:ip:${clientIp}`, nowMs, effectiveWindow, effectiveMax);
    if (!ipCheck.allowed) {
      res.setHeader("Retry-After", String(ipCheck.retryAfterSec));
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
      return res.status(429).json({
        data: { user: null, session: null },
        error: {
          code: "RATE_LIMIT_EXCEEDED",
          message: "Too many authentication attempts. Please try again later."
        }
      });
    }

    if (includeEmailKey) {
      const email = String(req.body?.email || "").trim().toLowerCase();
      if (email) {
        const emailCheck = pruneAndRecordHit(
          `${routeKey}:email:${email}`,
          nowMs,
          effectiveWindow,
          effectiveMax
        );
        if (!emailCheck.allowed) {
          res.setHeader("Retry-After", String(emailCheck.retryAfterSec));
          res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
          return res.status(429).json({
            data: { user: null, session: null },
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: "Too many authentication attempts for this account. Please try again later."
            }
          });
        }
      }
    }

    return next();
  };
}

// ============================================================================
// STAGING HTML SANITIZER (STRIP GTM, META PIXEL & ENFORCE NOINDEX)
// ============================================================================

/**
 * Strips production Google Tag Manager (`GTM-M6GRBJX` / `googletagmanager.com`) and Meta Pixel
 * (`connect.facebook.net`, `facebook.com/tr`, `fbq(`) from HTML served in staging while
 * preserving the pre-GTM guest token URL scrubber in `index.html`, and ensures
 * `<meta name="robots" content="noindex, nofollow" />` is present in `<head>`.
 *
 * @param {string} html
 * @returns {string}
 */
export function sanitizeHtmlForStaging(html) {
  if (typeof html !== "string" || !html) return html;
  let out = html;

  // 1. Remove any <noscript> tags containing Google Tag Manager or Meta Pixel iframes/images
  out = out.replace(
    /<noscript\b[^>]*>[\s\S]*?(?:googletagmanager\.com|GTM-[A-Z0-9]+|facebook\.com\/tr|connect\.facebook\.net)[\s\S]*?<\/noscript>/gi,
    "<!-- Analytics noscript disabled in staging -->"
  );

  // 2. Neutralize GTM/Meta Pixel scripts while preserving the guest token sanitizer script in index.html
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (scriptTag) => {
    const isTokenSanitizer = scriptTag.includes("RECOGNIZED_GUEST_TOKEN_KEYS");
    if (isTokenSanitizer) {
      // Preserve URL token scrubbing, strip the GTM loader IIFE so GTM-M6GRBJX never appears in staging HTML
      let cleaned = scriptTag.replace(
        /\(function\(dlName,\s*id\)\s*\{[\s\S]*?\}\)\('dataLayer',\s*'GTM-[A-Z0-9]+'\);/g,
        "/* Production GTM disabled in staging */"
      );
      cleaned = cleaned.replace(/https:\/\/www\.googletagmanager\.com\/gtm\.js\?id=/gi, "");
      cleaned = cleaned.replace(/GTM-M6GRBJX/g, "GTM_DISABLED_IN_STAGING");
      return cleaned;
    }

    if (
      /googletagmanager\.com|GTM-[A-Z0-9]+|connect\.facebook\.net|facebook\.com\/tr|\bfbq\s*\(/i.test(
        scriptTag
      )
    ) {
      return "<!-- Production analytics script stripped in staging -->";
    }

    return scriptTag;
  });

  // 3. Remove any existing robots meta tag and inject strict noindex, nofollow
  out = out.replace(/<meta\s+[^>]*name=["']robots["'][^>]*>/gi, "");
  if (/<head\b[^>]*>/i.test(out)) {
    out = out.replace(
      /<head\b[^>]*>/i,
      (match) => `${match}\n    <meta name="robots" content="noindex, nofollow, noarchive" />`
    );
  }

  return out;
}
