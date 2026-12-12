process.env.DISABLE_HMR = "true";
import "dotenv/config";
import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createViteServer } from "vite";
import {
  isRazorpayConfigured,
  isWebhookConfigured,
  isStagingEnvironment,
  validateStagingRazorpayConfig
} from "./server/razorpay.js";
import { isSupabaseServerConfigured, checkIsAdmin } from "./server/supabaseServer.js";
import { isMailerConfigured, getStagingEmailSinkRecords } from "./server/mailerService.js";
import { handleRazorpayWebhook } from "./server/paymentWebhook.js";
import paymentRoutes, {
  isAssetTokenSecretConfigured,
  isResourceTokenSecretConfigured,
  isInvoiceTokenSecretConfigured
} from "./server/paymentRoutes.js";
import webEnquiryRoutes from "./server/webEnquiryRoutes.js";
import growthAuditRoutes from "./server/growthAuditRoutes.js";
import authRoutes from "./server/authRoutes.js";
import { seoRedirectMiddleware } from "./server/seoRedirects.js";
import { injectSeoIntoHtml } from "./server/htmlSeoInjector.js";
import {
  developmentSafetyMiddleware,
  isProductionEnvironment,
  evaluateDevelopmentSafety
} from "./server/developmentSafetyGate.js";
import {
  isStagingPgAdapterEnabled,
  createStagingApiRouter,
  verifyStagingJwt
} from "./server/pgStagingAdapter.js";
import {
  isStagingRuntime,
  stagingRobotsHeaderMiddleware,
  stagingRobotsTxtMiddleware,
  createStagingAccessGateMiddleware,
  sanitizeHtmlForStaging
} from "./server/stagingSecurity.js";

/**
 * Builds the serialized client environment script for HTML injection.
 * When running in development mode targeting production, sensitive credentials
 * are sanitized to prevent browser forms from mutating production data.
 */
function buildClientEnvScript(isProd: boolean): string {
  const safety = evaluateDevelopmentSafety();

  let clientSupabaseUrl = process.env.VITE_SUPABASE_URL || "";
  let clientAnonKey = process.env.VITE_SUPABASE_ANON_KEY || "";
  let clientRazorpayKey = process.env.VITE_RAZORPAY_KEY_ID || "";

  if (!isProd && safety.isProductionSupabase) {
    clientSupabaseUrl = "";
    clientAnonKey = "";
  }

  if (!isProd && safety.isLiveRazorpay) {
    clientRazorpayKey = "";
  }

  if (isStagingEnvironment()) {
    const stagingCheck = validateStagingRazorpayConfig();
    if (!stagingCheck.valid) {
      clientRazorpayKey = "";
    }
  }

  const stagingAdapterActive = isStagingPgAdapterEnabled();
  const stagingRuntimeActive = isStagingRuntime();

  const clientEnv: Record<string, any> = {
    VITE_SUPABASE_URL: stagingAdapterActive ? "" : clientSupabaseUrl,
    VITE_SUPABASE_ANON_KEY: stagingAdapterActive ? "" : clientAnonKey,
    VITE_RAZORPAY_KEY_ID: clientRazorpayKey,
    APP_ENV: stagingRuntimeActive ? "staging" : (isProd ? "production" : "development"),
    SAFETY_GUARD_ACTIVE: !isProd || stagingRuntimeActive,
    DEV_MUTATIONS_BLOCKED: !isProd && (safety.isProductionSupabase || safety.isLiveRazorpay),
    DISABLE_ANALYTICS: stagingRuntimeActive,
  };

  if (stagingAdapterActive) {
    clientEnv.STAGING_PG_ADAPTER = true;
  }

  const serializedEnv = JSON.stringify(clientEnv).replace(/</g, "\\u003c");
  return `<script>window.__ENV__ = Object.assign(window.__ENV__ || {}, ${serializedEnv});</script>`;
}

/**
 * Applies staging HTML sanitization (stripping production GTM & Meta Pixel and enforcing noindex)
 * and injects window.__ENV__ right after <head> so client scripts observe staging flags before running.
 */
function finalizeHtmlDocument(html: string, isProd: boolean): string {
  let out = isStagingRuntime() ? sanitizeHtmlForStaging(html) : html;
  const envScript = buildClientEnvScript(isProd);

  if (/<head\b[^>]*>/i.test(out)) {
    out = out.replace(/<head\b[^>]*>/i, (match) => `${match}\n    ${envScript}`);
  } else if (out.includes("</head>")) {
    out = out.replace("</head>", `${envScript}</head>`);
  } else {
    out = envScript + out;
  }
  return out;
}

export const PROTECTED_ASSET_IDENTIFIERS = [
  "meta-ads-campaign-planner-workbook",
  "the-ad-budget-break-even-calculator",
  "the-ad-budget-breat-even-calculate",
  "10-high-converting-meta-ads-copy-frameworks",
  "pre-launch-tracking-audit-checklist",
  "meta-ads-campaign-planner-bundle",
] as const;

// Strictly extensionless SPA routes that legitimately contain a resource or bundle slug.
// File extensions (dots), extra nested paths, /downloads/*, and /protected_downloads/* are never matched.
const ALLOWED_PROTECTED_SLUG_SPA_PATTERNS: readonly RegExp[] = [
  /^\/resources\/[a-z0-9-]+$/,
  /^\/resources\/bundle\/[a-z0-9-]+$/,
];

const MAX_PATH_DECODE_ROUNDS = 3;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const ENCODED_NULL_OR_BACKSLASH_REGEX = /%(?:00|5c)/i;
const VALID_PERCENT_ENCODED_PAIR_REGEX = /%[0-9a-fA-F]{2}/;
const MALFORMED_PERCENT_REGEX = /%(?![0-9a-fA-F]{2})/;

export interface ProtectedAssetGuardDecision {
  allowed: boolean;
  statusCode?: 400 | 403;
  code?: string;
  error?: string;
  message?: string;
  normalizedPath?: string;
}

function hasTraversalSegment(candidatePath: string): boolean {
  const segments = candidatePath.split("/");
  return segments.some((segment) => segment === "..");
}

function setNoStoreSecurityHeaders(res: express.Response): void {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
}

/**
 * Evaluates whether an incoming request URL is permitted through the protected asset guard.
 *
 * Rules:
 * - Inspects pathname only (never query string or fragment), so SPA query params like
 *   `/resources?slug=<protected-slug>` are never falsely blocked.
 * - Rejects malformed percent-encoding, unresolved multi-layer encoding, null bytes,
 *   control characters, backslashes, and `..` path traversal segments (fail-closed).
 * - Blocks direct access to `/protected_downloads` (at any depth) and any path referencing
 *   protected asset identifiers unless it matches an explicitly allowed, extensionless SPA route
 *   without percent-encoded obfuscation.
 */
export function evaluateProtectedAssetRequest(rawUrlInput: string): ProtectedAssetGuardDecision {
  const rawUrl = typeof rawUrlInput === "string" && rawUrlInput.length > 0 ? rawUrlInput : "/";
  const queryOrHashIndex = rawUrl.search(/[?#]/);
  const rawPathname = (queryOrHashIndex === -1 ? rawUrl : rawUrl.slice(0, queryOrHashIndex)) || "/";

  // 1. Immediate raw checks for null bytes, control chars, backslashes, and traversal
  if (
    rawPathname.includes("\0") ||
    CONTROL_CHAR_REGEX.test(rawPathname) ||
    ENCODED_NULL_OR_BACKSLASH_REGEX.test(rawPathname) ||
    rawPathname.includes("\\")
  ) {
    return {
      allowed: false,
      statusCode: 400,
      code: "INVALID_PATH_CHARACTERS",
      error: "Bad Request",
      message: "Request path contains prohibited characters or escape sequences.",
    };
  }

  if (hasTraversalSegment(rawPathname)) {
    return {
      allowed: false,
      statusCode: 400,
      code: "PATH_TRAVERSAL_REJECTED",
      error: "Bad Request",
      message: "Path traversal segments are strictly prohibited.",
    };
  }

  // 2. Bounded iterative percent-decoding (rejects malformed or unresolved repeated encodings)
  let decodedPath = rawPathname;
  let decodeRounds = 0;

  for (let round = 0; round < MAX_PATH_DECODE_ROUNDS; round++) {
    if (!decodedPath.includes("%")) {
      break;
    }

    if (MALFORMED_PERCENT_REGEX.test(decodedPath)) {
      return {
        allowed: false,
        statusCode: 400,
        code: "MALFORMED_URL_ENCODING",
        error: "Bad Request",
        message: "Malformed URL percent-encoding is not permitted.",
      };
    }

    let nextDecoded: string;
    try {
      nextDecoded = decodeURIComponent(decodedPath);
    } catch {
      return {
        allowed: false,
        statusCode: 400,
        code: "MALFORMED_URL_ENCODING",
        error: "Bad Request",
        message: "Malformed URL percent-encoding is not permitted.",
      };
    }

    decodeRounds += 1;

    if (
      nextDecoded.includes("\0") ||
      CONTROL_CHAR_REGEX.test(nextDecoded) ||
      nextDecoded.includes("\\")
    ) {
      return {
        allowed: false,
        statusCode: 400,
        code: "INVALID_DECODED_PATH",
        error: "Bad Request",
        message: "Decoded request path contains prohibited characters.",
      };
    }

    if (hasTraversalSegment(nextDecoded)) {
      return {
        allowed: false,
        statusCode: 400,
        code: "PATH_TRAVERSAL_REJECTED",
        error: "Bad Request",
        message: "Path traversal segments are strictly prohibited.",
      };
    }

    if (nextDecoded === decodedPath) {
      break;
    }
    decodedPath = nextDecoded;
  }

  // Fail closed if unresolved or malformed percent-encoding still remains after bounded decoding
  if (
    decodedPath.includes("%") &&
    (VALID_PERCENT_ENCODED_PAIR_REGEX.test(decodedPath) || MALFORMED_PERCENT_REGEX.test(decodedPath))
  ) {
    return {
      allowed: false,
      statusCode: 400,
      code: "UNRESOLVED_URL_ENCODING",
      error: "Bad Request",
      message: "Repeated or unresolved URL encoding is not permitted.",
    };
  }

  // 3. Normalize POSIX path (collapses duplicate slashes and `.` segments)
  const posixNormalized = path.posix.normalize(decodedPath.startsWith("/") ? decodedPath : `/${decodedPath}`);
  const normalizedPath = posixNormalized.length > 1 ? posixNormalized.replace(/\/+$/, "") : posixNormalized;
  const lowerPath = normalizedPath.toLowerCase();

  // Exempt legitimate /api/* routes (already validated above against traversal/encoding attacks)
  if (lowerPath === "/api" || lowerPath.startsWith("/api/")) {
    return { allowed: true, normalizedPath };
  }

  // 4. Always block any direct access to protected_downloads directory
  const lowerSegments = lowerPath.split("/").filter(Boolean);
  if (lowerSegments.includes("protected_downloads")) {
    return {
      allowed: false,
      statusCode: 403,
      code: "PROTECTED_ASSET_FORBIDDEN",
      error: "Forbidden",
      message: "Direct access to paid digital assets is strictly prohibited. A confirmed, verified purchase is required.",
      normalizedPath,
    };
  }

  // 5. Block paths matching protected asset identifiers unless they are an explicitly allowed extensionless SPA route
  const matchesProtectedAsset = PROTECTED_ASSET_IDENTIFIERS.some((ident) =>
    lowerPath.includes(ident)
  );

  if (matchesProtectedAsset) {
    const rawTrimmedLower = (rawPathname.length > 1 ? rawPathname.replace(/\/+$/, "") : rawPathname).toLowerCase();
    const isAllowedSpaRoute =
      decodeRounds === 0 &&
      ALLOWED_PROTECTED_SLUG_SPA_PATTERNS.some(
        (pattern) => pattern.test(lowerPath) && pattern.test(rawTrimmedLower)
      );

    if (!isAllowedSpaRoute) {
      return {
        allowed: false,
        statusCode: 403,
        code: "PROTECTED_ASSET_FORBIDDEN",
        error: "Forbidden",
        message: "Direct access to paid digital assets is strictly prohibited. A confirmed, verified purchase is required.",
        normalizedPath,
      };
    }
  }

  return { allowed: true, normalizedPath };
}

export function protectedAssetGuardMiddleware(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const decision = evaluateProtectedAssetRequest(req.originalUrl || req.url || req.path || "/");
  if (!decision.allowed) {
    setNoStoreSecurityHeaders(res);
    return res.status(decision.statusCode || 403).json({
      error: decision.error || "Forbidden",
      code: decision.code || "PROTECTED_ASSET_FORBIDDEN",
      message:
        decision.message ||
        "Direct access to paid digital assets is strictly prohibited. A confirmed, verified purchase is required.",
    });
  }
  return next();
}

export interface CreateAppOptions {
  isProduction?: boolean;
  distDir?: string;
}

export async function createApp(options: CreateAppOptions = {}) {
  const app = express();

  // Configure reverse proxy trust for Cloud Run / Nginx / Load Balancer (SEC-05 Compliance)
  app.set("trust proxy", 1);

  const isProduction = options.isProduction ?? isProductionEnvironment();

  // 0. Staging crawl-blocking headers, /robots.txt, and fail-closed hosted staging access gate
  //    (no-op in production/dev when staging is inactive; /api/payments/webhook stays exempt for Razorpay HMAC)
  app.use(stagingRobotsHeaderMiddleware);
  app.use(stagingRobotsTxtMiddleware);
  app.use(createStagingAccessGateMiddleware());

  // 0.5. Mount Development Safety Gate BEFORE any write endpoints, webhooks, or API handlers
  app.use(developmentSafetyMiddleware);

  // 1. Mount Razorpay Webhook endpoint with exact raw body handling BEFORE express.json()
  app.post(
    "/api/payments/webhook",
    express.raw({ type: "*/*" }),
    handleRazorpayWebhook
  );

  // 2. Configure JSON body parsing with raw body retention for other routes
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        // Retain unaltered raw request buffer for cryptographic verification
        if (buf && buf.length) {
          req.rawBody = buf;
        }
      },
    })
  );

  // 3. Configure URL-encoded body parsing
  app.use(express.urlencoded({ extended: true }));

  // 4. Health & Gateway Diagnostics API endpoints (read-only infrastructure checks)
  app.get(["/healthz", "/health", "/api/health"], (_req, res) => {
    const assetTokenSecretConfigured = isAssetTokenSecretConfigured();
    const resourceTokenSecretConfigured = isResourceTokenSecretConfigured();
    const invoiceTokenSecretConfigured = isInvoiceTokenSecretConfigured();
    const allRequiredTokenSecretsConfigured =
      assetTokenSecretConfigured &&
      resourceTokenSecretConfigured &&
      invoiceTokenSecretConfigured;

    res.status(allRequiredTokenSecretsConfigured ? 200 : 503).json({
      status: allRequiredTokenSecretsConfigured ? "ok" : "degraded",
      timestamp: new Date().toISOString(),
      gateway: {
        razorpayConfigured: isRazorpayConfigured(),
        webhookConfigured: isWebhookConfigured(),
        supabaseServerConfigured: isSupabaseServerConfigured(),
        emailConfigured: isMailerConfigured(),
        stagingEmailSinkActive: isStagingRuntime(),
        assetTokenSecretConfigured,
        resourceTokenSecretConfigured,
        invoiceTokenSecretConfigured,
      },
    });
  });

  // 5. Payment Gateway APIs
  app.use("/api/payments", paymentRoutes);

  // 6. Web Project Enquiries CRM APIs
  app.use("/api/web-enquiries", webEnquiryRoutes);

  // 7. Growth Audit Qualification CRM & Booking APIs
  app.use("/api/growth-audit", growthAuditRoutes);

  // 8. Auth Transactional Communications APIs
  app.use("/api/auth", authRoutes);

  // 8.4. Staging-Only Admin Email Sink Inspection Endpoint (fail-closed 404 when staging is disabled)
  app.get("/api/staging/emails", async (req, res) => {
    if (!isStagingRuntime()) {
      return res.status(404).json({ error: "API endpoint not found" });
    }
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    const authHeader = String(req.headers.authorization || "");
    const verified = verifyStagingJwt(authHeader);
    if (!verified.valid || !verified.user) {
      return res.status(401).json({ error: "Unauthorized", code: "STAGING_ADMIN_AUTH_REQUIRED" });
    }
    const isAdmin = Boolean(checkIsAdmin(verified.user));
    if (!isAdmin) {
      return res.status(403).json({ error: "Forbidden", code: "STAGING_ADMIN_REQUIRED" });
    }
    const limitParam = parseInt(String(req.query?.limit || "50"), 10);
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 200) : 50;
    const emails = getStagingEmailSinkRecords({ limit, includeAttachmentBuffers: false });
    return res.status(200).json({ count: emails.length, emails });
  });

  // 8.5. Staging-Only Isolated PostgreSQL Adapter APIs (fail-closed 404 when disabled)
  app.use("/api/staging", createStagingApiRouter());

  // 9. API 404 handler - prevents unhandled API requests from returning index.html
  app.all("/api/*", (_req, res) => {
    res.status(404).json({ error: "API endpoint not found" });
  });

  // 8. Legacy WordPress 301 Redirects & 410 Retirements Middleware
  app.use(seoRedirectMiddleware);

  // 8.5. Security Guard: Prohibit unauthorised direct HTTP/GET/HEAD access to paid digital assets
  app.use(protectedAssetGuardMiddleware);

  // 9. Vite middleware for development / Static fallback for production
  if (!isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "custom",
    });

    // Ensure browsers (especially Safari with DISABLE_HMR=true) never cache Vite pre-bundled deps as immutable in dev
    app.use((req, res, next) => {
      const url = req.url || "";
      if (url.startsWith("/node_modules/.vite/") || url.startsWith("/src/")) {
        if (url.startsWith("/node_modules/.vite/")) {
          delete req.headers["if-none-match"];
          delete req.headers["if-modified-since"];
        }
        const origSetHeader = res.setHeader.bind(res);
        res.setHeader = ((name: string, value: number | string | readonly string[]) => {
          if (String(name).toLowerCase() === "cache-control") {
            return origSetHeader(name, "no-store, no-cache, must-revalidate");
          }
          return origSetHeader(name, value);
        }) as typeof res.setHeader;
        origSetHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        origSetHeader("Pragma", "no-cache");
      }
      next();
    });

    // In staging, intercept direct *.html requests BEFORE vite.middlewares so raw static HTML
    // files (e.g., /index.html, /contact/index.html, /academy/index.html) can never bypass
    // staging HTML sanitization or window.__ENV__ injection.
    app.use(async (req, res, next) => {
      if (!isStagingRuntime() || (req.method !== "GET" && req.method !== "HEAD")) {
        return next();
      }
      let decodedPath = req.path || "";
      try {
        decodedPath = decodeURIComponent(decodedPath);
      } catch {
        // Keep raw req.path if percent-encoding is malformed
      }
      if (!/\.html?$/i.test(decodedPath)) {
        return next();
      }
      try {
        const templatePath = path.resolve(process.cwd(), "index.html");
        let template = fs.readFileSync(templatePath, "utf-8");
        template = await vite.transformIndexHtml(req.originalUrl || req.url, template);
        const canonicalPath = decodedPath.replace(/\/index\.html?$/i, "") || "/";
        let finalHtml = injectSeoIntoHtml(template, canonicalPath);
        finalHtml = finalizeHtmlDocument(finalHtml, false);
        res.status(200).set({
          "Content-Type": "text/html; charset=utf-8",
          "X-Robots-Tag": "noindex, nofollow, noarchive",
          "Cache-Control": "no-store, no-cache, must-revalidate",
          "Pragma": "no-cache",
        }).end(finalHtml);
      } catch (e) {
        next(e);
      }
    });

    app.use(vite.middlewares);

    // Guard: nonexistent XML files must return genuine HTTP 404 in development
    app.use((req, res, next) => {
      if (req.path.endsWith(".xml") && req.path !== "/sitemap.xml") {
        res.status(404);
        res.setHeader("Content-Type", "application/xml; charset=utf-8");
        return res.send(`<?xml version="1.0" encoding="UTF-8"?><error><status>404</status><message>XML resource not found</message></error>`);
      }
      next();
    });

    const KNOWN_STATIC_SPA_PATHS = new Set([
      "/",
      "/index.html",
      "/about",
      "/learn",
      "/courses",
      "/academy",
      "/frameworks",
      "/insights",
      "/articles",
      "/blog",
      "/videos",
      "/watch",
      "/resources",
      "/resources/bundle-access",
      "/bundle-access",
      "/resources/thank-you",
      "/resources/thank-you/paid",
      "/paid-resource-thank-you",
      "/meta_ad_campaign_bundle",
      "/meta-ads-campaign-planner-bundle",
      "/consultation",
      "/business-growth-consultation",
      "/consultation/confirmation",
      "/speaking",
      "/contact",
      "/web",
      "/web-services",
      "/services",
      "/services/modern-marketing",
      "/terms",
      "/terms-of-service",
      "/consultation-terms",
      "/privacy",
      "/privacy-policy",
      "/login",
      "/signin",
      "/register",
      "/signup",
      "/forgot-password",
      "/reset-password",
      "/auth/callback",
      "/account",
      "/profile",
      "/billing",
      "/invoices",
      "/dashboard",
      "/student-dashboard",
      "/my-courses",
      "/my-consultations",
      "/saved",
      "/saved-content",
      "/bookmarks",
      "/wishlist",
      "/verify",
      "/verify-certificate",
      "/admin",
      "/admin/login"
    ]);

    const KNOWN_DYNAMIC_SPA_PATTERNS = [
      /^\/learn\/[^/]+$/,
      /^\/learn\/[^/]+\/player$/,
      /^\/courses\/[^/]+$/,
      /^\/courses\/[^/]+\/player$/,
      /^\/insights\/[^/]+$/,
      /^\/articles\/[^/]+$/,
      /^\/blog\/[^/]+$/,
      /^\/videos\/[^/]+$/,
      /^\/watch\/[^/]+$/,
      /^\/frameworks\/[^/]+$/,
      /^\/framework\/[^/]+$/,
      /^\/resources\/bundle\/[^/]+$/,
      /^\/bundle\/[^/]+$/,
      /^\/resources\/thank-you(\/[^/]+)?$/,
      /^\/resources\/[^/]+$/,
      /^\/services\/[^/]+$/,
      /^\/verify-certificate\/[^/]+$/,
      /^\/verify\/[^/]+$/,
      /^\/certificates\/[^/]+$/,
      /^\/admin(\/.*)?$/,
      /^\/dashboard(\/.*)?$/
    ];

    const isKnownSpaPath = (rawPath: string): boolean => {
      const normalized = (rawPath || "/").replace(/\/index\.html?$/i, "").replace(/\/+$/, "") || "/";
      if (KNOWN_STATIC_SPA_PATHS.has(normalized)) return true;
      return KNOWN_DYNAMIC_SPA_PATTERNS.some((re) => re.test(normalized));
    };

    app.get("*", async (req, res, next) => {
      if (req.path.startsWith("/api") || req.path.includes(".")) {
        return next();
      }
      try {
        const templatePath = path.resolve(process.cwd(), "index.html");
        let template = fs.readFileSync(templatePath, "utf-8");
        template = await vite.transformIndexHtml(req.originalUrl || req.url, template);
        let finalHtml = injectSeoIntoHtml(template, req.path);
        finalHtml = finalizeHtmlDocument(finalHtml, false);
        const statusCode = isKnownSpaPath(req.path) ? 200 : 404;
        res.status(statusCode).set({
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate",
          "Pragma": "no-cache",
        }).end(finalHtml);
      } catch (e) {
        next(e);
      }
    });
  } else {
    const distPath = options.distDir
      ? options.distDir
      : (fs.existsSync(path.join(process.cwd(), "dist", "index.html"))
          ? path.join(process.cwd(), "dist")
          : (fs.existsSync(path.join(process.cwd(), "index.html"))
              ? process.cwd()
              : path.join(__dirname, "..", "dist")));
    const resolvedDistRoot = path.resolve(distPath);
    const indexPath = path.join(resolvedDistRoot, "index.html");

    const KNOWN_STATIC_SPA_PATHS = new Set([
      "/",
      "/index.html",
      "/about",
      "/learn",
      "/courses",
      "/academy",
      "/frameworks",
      "/insights",
      "/articles",
      "/blog",
      "/videos",
      "/watch",
      "/resources",
      "/resources/bundle-access",
      "/bundle-access",
      "/resources/thank-you",
      "/resources/thank-you/paid",
      "/paid-resource-thank-you",
      "/meta_ad_campaign_bundle",
      "/meta-ads-campaign-planner-bundle",
      "/consultation",
      "/business-growth-consultation",
      "/consultation/confirmation",
      "/speaking",
      "/contact",
      "/web",
      "/web-services",
      "/services",
      "/services/modern-marketing",
      "/terms",
      "/terms-of-service",
      "/consultation-terms",
      "/privacy",
      "/privacy-policy",
      "/login",
      "/signin",
      "/register",
      "/signup",
      "/forgot-password",
      "/reset-password",
      "/auth/callback",
      "/account",
      "/profile",
      "/billing",
      "/invoices",
      "/dashboard",
      "/student-dashboard",
      "/my-courses",
      "/my-consultations",
      "/saved",
      "/saved-content",
      "/bookmarks",
      "/wishlist",
      "/verify",
      "/verify-certificate",
      "/admin",
      "/admin/login"
    ]);

    const KNOWN_DYNAMIC_SPA_PATTERNS = [
      /^\/learn\/[^/]+$/,
      /^\/learn\/[^/]+\/player$/,
      /^\/courses\/[^/]+$/,
      /^\/courses\/[^/]+\/player$/,
      /^\/insights\/[^/]+$/,
      /^\/articles\/[^/]+$/,
      /^\/blog\/[^/]+$/,
      /^\/videos\/[^/]+$/,
      /^\/watch\/[^/]+$/,
      /^\/frameworks\/[^/]+$/,
      /^\/framework\/[^/]+$/,
      /^\/resources\/bundle\/[^/]+$/,
      /^\/bundle\/[^/]+$/,
      /^\/resources\/thank-you(\/[^/]+)?$/,
      /^\/resources\/[^/]+$/,
      /^\/services\/[^/]+$/,
      /^\/verify-certificate\/[^/]+$/,
      /^\/verify\/[^/]+$/,
      /^\/certificates\/[^/]+$/,
      /^\/admin(\/.*)?$/,
      /^\/dashboard(\/.*)?$/
    ];

    const isKnownSpaPath = (rawPath: string): boolean => {
      const normalized = (rawPath || "/").replace(/\/index\.html?$/i, "").replace(/\/+$/, "") || "/";
      if (KNOWN_STATIC_SPA_PATHS.has(normalized)) return true;
      return KNOWN_DYNAMIC_SPA_PATTERNS.some((re) => re.test(normalized));
    };

    const staticAssetMiddleware = express.static(resolvedDistRoot, { index: false, redirect: false });

    // In staging, direct requests to *.html / *.htm files (e.g. /index.html, /contact/index.html,
    // /academy/index.html) MUST bypass express.static so every staging HTML document passes through
    // sanitizeHtmlForStaging() and buildClientEnvScript(). Production behavior remains untouched.
    app.use((req, res, next) => {
      if (isStagingRuntime()) {
        let decodedPath = req.path || "";
        try {
          decodedPath = decodeURIComponent(decodedPath);
        } catch {
          // Keep raw req.path
        }
        if (/\.html?$/i.test(decodedPath)) {
          return next();
        }
      }
      return staticAssetMiddleware(req, res, next);
    });

    // Guard: nonexistent XML files must return genuine HTTP 404, never fall through to HTML SPA
    app.use((req, res, next) => {
      if (req.path.endsWith(".xml")) {
        res.status(404);
        res.setHeader("Content-Type", "application/xml; charset=utf-8");
        return res.send(`<?xml version="1.0" encoding="UTF-8"?><error><status>404</status><message>XML resource not found</message></error>`);
      }
      next();
    });

    app.get("*", (req, res) => {
      try {
        if (!fs.existsSync(indexPath)) {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          return res.status(200).send("<!doctype html><html><head><title>Loading...</title></head><body>Application is starting up...</body></html>");
        }

        let decodedPath = req.path || "/";
        try {
          decodedPath = decodeURIComponent(decodedPath);
        } catch {
          // Keep raw req.path
        }

        let targetHtmlPath = indexPath;
        let seoRoutePath = req.path;
        let specificStaticHtmlMatched = false;

        if (isStagingRuntime() && /\.html?$/i.test(decodedPath)) {
          const relHtmlPath = decodedPath.replace(/^\/+/, "");
          const candidatePath = path.resolve(resolvedDistRoot, relHtmlPath);
          const isInsideDist =
            candidatePath === resolvedDistRoot ||
            candidatePath.startsWith(resolvedDistRoot + path.sep);
          if (isInsideDist && fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
            targetHtmlPath = candidatePath;
            specificStaticHtmlMatched = true;
          }
          seoRoutePath = decodedPath.replace(/\/index\.html?$/i, "") || "/";
        } else {
          const cleanSubdir = req.path.replace(/^\/+/, "").replace(/\/+$/, "");
          const specificHtmlPath = cleanSubdir
            ? path.resolve(resolvedDistRoot, cleanSubdir, "index.html")
            : indexPath;
          const isInsideDist =
            specificHtmlPath === resolvedDistRoot ||
            specificHtmlPath.startsWith(resolvedDistRoot + path.sep);
          if (isInsideDist && fs.existsSync(specificHtmlPath) && fs.statSync(specificHtmlPath).isFile()) {
            targetHtmlPath = specificHtmlPath;
            if (cleanSubdir) specificStaticHtmlMatched = true;
          }
        }

        let html = fs.readFileSync(targetHtmlPath, "utf8");
        html = injectSeoIntoHtml(html, seoRoutePath);
        html = finalizeHtmlDocument(html, true);

        const statusCode = specificStaticHtmlMatched || isKnownSpaPath(seoRoutePath) ? 200 : 404;
        res.status(statusCode);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        if (isStagingRuntime()) {
          res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
        }
        res.send(html);
      } catch (_err) {
        if (fs.existsSync(indexPath)) {
          if (isStagingRuntime()) {
            const fallbackHtml = finalizeHtmlDocument(fs.readFileSync(indexPath, "utf8"), true);
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            return res.send(fallbackHtml);
          }
          res.sendFile(indexPath);
        } else {
          res.status(200).send("<!doctype html><html><head><title>Loading...</title></head><body>Application is starting up...</body></html>");
        }
      }
    });
  }

  return app;
}

export async function startServer() {
  const portArgIndex = process.argv.indexOf("--port");
  const cliPort = portArgIndex !== -1 && process.argv[portArgIndex + 1] ? process.argv[portArgIndex + 1] : null;

  // In AI Studio development container, Nginx reverse-proxies from external 8080 to internal 3000.
  // In Cloud Run live deployment (ais-pre / live service), the container MUST listen directly
  // on the port specified by Cloud Run (process.env.PORT, default 8080).
  const isDevContainer = Boolean(
    process.env.NGINX_PORT ||
    process.env.DEFAULT_APP_PORT ||
    process.env.CONTROL_PLANE_PORT ||
    process.env.K_SERVICE?.startsWith("ais-dev-")
  );

  const isProduction = isProductionEnvironment();

  // Respect TEST_PORT for local testing; otherwise in dev use 3000, and in Cloud Run use process.env.PORT (8080)
  const PORT = process.env.TEST_PORT
    ? parseInt(process.env.TEST_PORT, 10)
    : (isDevContainer && process.env.NODE_ENV !== "production"
        ? parseInt(cliPort || "3000", 10)
        : parseInt(process.env.PORT || cliPort || "8080", 10));

  const app = await createApp({ isProduction });

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT} (mode: ${isProduction ? 'production' : 'development'})`);
    if (isRazorpayConfigured()) {
      console.log("[Payment Gateway] Razorpay server credentials detected.");
    } else {
      console.log("[Payment Gateway] Razorpay server credentials not configured (development mode).");
    }
  });

  server.on("error", (err: any) => {
    console.error("[Server Error]", err);
  });

  return server;
}

if (process.env.SKIP_SERVER_AUTOSTART !== "1") {
  startServer().catch((error) => {
    console.error("[Startup Error]", error);
    process.exit(1);
  });
}
