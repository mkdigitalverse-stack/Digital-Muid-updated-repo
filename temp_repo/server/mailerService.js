/**
 * DigitalMUID Server-Side Transactional Email Service
 * Powered by Resend API (https://resend.com)
 *
 * Responsibilities:
 * 1. Dispatches cryptographically verified purchase confirmation emails.
 * 2. Attaches authoritative PDF tax receipts and standards-compliant .ics calendar invites.
 * 3. Enforces strict idempotency and deduplication across webhooks and browser verification calls.
 * 4. Logs all delivery attempts, provider message IDs, and failure reasons to public.email_logs.
 * 5. Fails gracefully without throwing uncaught exceptions or breaking payment responses.
 */

import crypto from "crypto";
import fs from "node:fs";
import path from "node:path";
import { Resend } from "resend";
import { getSupabaseServerClient } from "./supabaseServer.js";
import { generateAuthoritativeInvoicePdf } from "./invoiceService.js";
import { generateConsultationIcsBuffer, isValidProvisionedMeetUrl } from "./calendarService.js";
import { assertSideEffectAllowed } from "./developmentSafetyGate.js";
import { tryGenerateSignedInvoiceToken, buildSignedInvoiceUrl } from "./invoiceToken.js";
import { tryGenerateGuestResourceToken } from "./resourceToken.js";
import {
  isStagingEmailIsolationRequired,
  resolveAppBaseUrl,
  validateStagingAppUrl
} from "./stagingSecurity.js";

const RESOURCE_BUNDLE_ID = "2d50e5e3-711d-4461-a70d-0ed54dd29f17";
const RESOURCE_BUNDLE_SLUG = "meta-ads-campaign-planner-bundle";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// In-memory deduplication set to block concurrent duplicate requests (e.g. concurrent webhook + client verify)
const inMemorySentCache = new Map();
const inFlightEmailLocks = new Map();
const EMAIL_DISPATCH_LEASE_TTL_SECONDS = 300;
const EMAIL_DISPATCH_LEASE_TTL_MS = EMAIL_DISPATCH_LEASE_TTL_SECONDS * 1000;

// Bounded staging email sink ring buffer (captures HTML + attachments for inspection without calling Resend)
const MAX_STAGING_EMAIL_SINK_RECORDS = 200;
const stagingEmailSinkRecords = [];
let customStagingSinkHook = null;

export function resetEmailDedupCache() {
  inMemorySentCache.clear();
  inFlightEmailLocks.clear();
}

export function clearStagingEmailSink() {
  stagingEmailSinkRecords.length = 0;
}

export function setStagingEmailSinkTestHook(fn) {
  customStagingSinkHook = typeof fn === "function" ? fn : null;
}

/**
 * Returns captured staging emails for inspection.
 * @param {{ includeAttachmentBuffers?: boolean, limit?: number }} [options]
 */
export function getStagingEmailSinkRecords(options = {}) {
  const includeBuffers = options.includeAttachmentBuffers !== false;
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : null;
  const slice = limit ? stagingEmailSinkRecords.slice(-limit) : stagingEmailSinkRecords;
  return slice.map((rec) => ({
    ...rec,
    to: [...rec.to],
    persistedFiles: Array.isArray(rec.persistedFiles) ? [...rec.persistedFiles] : [],
    attachments: rec.attachments.map((att) =>
      includeBuffers
        ? { ...att }
        : {
            filename: att.filename,
            contentType: att.contentType,
            sizeBytes: att.sizeBytes,
            sha256: att.sha256,
            contentBase64: att.contentBase64
          }
    )
  }));
}

export function getLatestStagingEmail() {
  if (stagingEmailSinkRecords.length === 0) return null;
  return getStagingEmailSinkRecords()[stagingEmailSinkRecords.length - 1];
}

/**
 * Validates that staging email isolation guarantees hold (fail closed).
 * Verifies:
 * 1. Staging APP_URL is valid and never points to production apex digitalmuid.in.
 * 2. If STAGING_EMAIL_SINK_DIR is set, the path is safe (no null bytes) and writable.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ valid: boolean, reason?: string, sinkDir?: string | null }}
 */
export function validateStagingEmailIsolation(env = process.env) {
  if (!isStagingEmailIsolationRequired(env)) {
    return { valid: true, sinkDir: null };
  }

  const appUrlCheck = validateStagingAppUrl(env);
  if (!appUrlCheck.valid) {
    return {
      valid: false,
      reason: appUrlCheck.reason || "Staging APP_URL failed isolation validation."
    };
  }

  const rawSinkDir = String(env?.STAGING_EMAIL_SINK_DIR || "").trim();
  if (!rawSinkDir) {
    return { valid: true, sinkDir: null };
  }

  if (rawSinkDir.includes("\0")) {
    return { valid: false, reason: "STAGING_EMAIL_SINK_DIR contains prohibited null byte." };
  }

  try {
    const resolvedDir = path.resolve(rawSinkDir);
    fs.mkdirSync(resolvedDir, { recursive: true });
    fs.accessSync(resolvedDir, fs.constants.W_OK);
    return { valid: true, sinkDir: resolvedDir };
  } catch (err) {
    return {
      valid: false,
      reason: `Staging email sink directory is not writable: ${err?.message || String(err)}`
    };
  }
}

function sanitizeSinkFilename(name) {
  return String(name || "attachment")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.{2,}/g, "_")
    .slice(0, 120) || "attachment";
}

function inferAttachmentContentType(filename) {
  const lower = String(filename || "").toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".ics")) return "text/calendar; charset=utf-8";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

/**
 * Captures an email into the staging email sink (in-memory ring buffer + optional STAGING_EMAIL_SINK_DIR).
 * NEVER invokes Resend. Fails closed if isolation validation or sink persistence fails.
 */
function captureEmailInStagingSink({
  from,
  to,
  subject,
  html,
  attachments = [],
  templateType = "unknown",
  paymentId = null,
  orderId = null
}) {
  const isolationCheck = validateStagingEmailIsolation(process.env);
  if (!isolationCheck.valid) {
    return {
      captured: false,
      code: "STAGING_EMAIL_ISOLATION_FAILED",
      error: isolationCheck.reason || "Staging email isolation cannot be guaranteed."
    };
  }

  const id = `staging_sink_${crypto.randomUUID()}`;
  const capturedAt = new Date().toISOString();
  const normalizedTo = Array.isArray(to) ? to.map((v) => String(v)) : [String(to || "")];
  const normalizedAttachments = (attachments || []).map((att) => {
    const buf = Buffer.isBuffer(att?.content)
      ? Buffer.from(att.content)
      : Buffer.from(String(att?.content || ""), "utf8");
    const filename = String(att?.filename || "attachment");
    return {
      filename,
      contentType: inferAttachmentContentType(filename),
      sizeBytes: buf.length,
      sha256: crypto.createHash("sha256").update(buf).digest("hex"),
      contentBase64: buf.toString("base64"),
      content: buf
    };
  });

  const record = {
    id,
    capturedAt,
    provider: "staging_sink",
    from: String(from || ""),
    to: normalizedTo,
    subject: String(subject || ""),
    templateType: String(templateType || "unknown"),
    paymentId: paymentId || null,
    orderId: orderId || null,
    html: String(html || ""),
    attachments: normalizedAttachments,
    persistedFiles: []
  };

  try {
    if (customStagingSinkHook) {
      customStagingSinkHook(record);
    }

    if (isolationCheck.sinkDir) {
      const baseDir = isolationCheck.sinkDir;
      const safeStamp = capturedAt.replace(/[:.]/g, "-");
      const baseName = sanitizeSinkFilename(`${safeStamp}_${id}`);
      const jsonPath = path.resolve(baseDir, `${baseName}.json`);
      const htmlPath = path.resolve(baseDir, `${baseName}.html`);

      if (!jsonPath.startsWith(baseDir + path.sep) || !htmlPath.startsWith(baseDir + path.sep)) {
        throw new Error("Resolved sink artifact path escaped STAGING_EMAIL_SINK_DIR");
      }

      const persistedAttachments = [];
      for (let i = 0; i < normalizedAttachments.length; i++) {
        const att = normalizedAttachments[i];
        const safeAttName = sanitizeSinkFilename(`${baseName}_att${i}_${att.filename}`);
        const attPath = path.resolve(baseDir, safeAttName);
        if (!attPath.startsWith(baseDir + path.sep)) {
          throw new Error("Resolved attachment path escaped STAGING_EMAIL_SINK_DIR");
        }
        fs.writeFileSync(attPath, att.content);
        record.persistedFiles.push(attPath);
        persistedAttachments.push({
          filename: att.filename,
          contentType: att.contentType,
          sizeBytes: att.sizeBytes,
          sha256: att.sha256,
          savedFile: safeAttName
        });
      }

      fs.writeFileSync(htmlPath, record.html, "utf8");
      record.persistedFiles.push(htmlPath);
      fs.writeFileSync(
        jsonPath,
        JSON.stringify(
          {
            id: record.id,
            capturedAt: record.capturedAt,
            provider: record.provider,
            from: record.from,
            to: record.to,
            subject: record.subject,
            templateType: record.templateType,
            paymentId: record.paymentId,
            orderId: record.orderId,
            htmlFile: `${baseName}.html`,
            attachments: persistedAttachments
          },
          null,
          2
        ),
        "utf8"
      );
      record.persistedFiles.push(jsonPath);
    }
  } catch (err) {
    return {
      captured: false,
      code: "STAGING_EMAIL_SINK_FAILED",
      error: `Failed to capture email in staging sink: ${err?.message || String(err)}`
    };
  }

  stagingEmailSinkRecords.push(record);
  if (stagingEmailSinkRecords.length > MAX_STAGING_EMAIL_SINK_RECORDS) {
    stagingEmailSinkRecords.splice(0, stagingEmailSinkRecords.length - MAX_STAGING_EMAIL_SINK_RECORDS);
  }

  return { captured: true, record };
}

/**
 * Checks whether live Resend credentials are configured AND permitted.
 * Always returns false when staging email isolation is active (Resend is strictly disabled in staging).
 * @returns {boolean}
 */
export function isMailerConfigured() {
  if (isStagingEmailIsolationRequired(process.env)) {
    return false;
  }
  const apiKey = (process.env.RESEND_API_KEY || "").trim();
  return Boolean(apiKey && !apiKey.includes("placeholder") && apiKey.startsWith("re_"));
}

/**
 * Returns the configured transactional sender address.
 * Resend requires emails to be sent from a domain verified in the Resend dashboard.
 * @returns {string}
 */
export function getSenderEmail() {
  const explicit = (process.env.TRANSACTIONAL_SENDER_EMAIL || process.env.SENDER_EMAIL || process.env.RESEND_FROM_EMAIL || "").trim();
  if (explicit && !explicit.includes("placeholder")) {
    return explicit;
  }
  // Standard production verified sender format
  return "DigitalMuid Support <support@digitalmuid.in>";
}

/**
 * Lazy initializer for Resend client.
 * Unconditionally returns null when staging email isolation is active (STAGING_PG_ADAPTER=true or APP_ENV=staging),
 * even if RESEND_API_KEY is present in process.env.
 * @returns {Resend | null}
 */
function getResendClient() {
  if (isStagingEmailIsolationRequired(process.env)) {
    return null;
  }

  if (!isMailerConfigured()) {
    return null;
  }

  const sideEffectCheck = assertSideEffectAllowed("email_dispatch");
  if (!sideEffectCheck.allowed) {
    console.warn(`[SAFETY GUARD] Blocked Resend email dispatch: ${sideEffectCheck.code}`);
    return null;
  }

  try {
    return new Resend(process.env.RESEND_API_KEY.trim());
  } catch (err) {
    console.error("[Mailer Service] Failed to initialize Resend client:", err?.message || err);
    return null;
  }
}

/**
 * Checks if an email has already been dispatched or is actively leased for this payment and template type.
 *
 * @param {string} paymentId
 * @param {string} templateType
 * @returns {Promise<boolean>}
 */
export async function hasAlreadySent(paymentId, templateType) {
  if (!paymentId) return false;

  const cacheKey = `${paymentId}_${templateType}`;
  if (inMemorySentCache.has(cacheKey)) {
    return true;
  }

  const activeLock = inFlightEmailLocks.get(cacheKey);
  if (activeLock) {
    if (activeLock.expiresAt > Date.now()) {
      return true;
    }
    inFlightEmailLocks.delete(cacheKey);
  }

  const supabase = getSupabaseServerClient();
  if (!supabase) return false;

  try {
    const { data } = await supabase
      .from("email_logs")
      .select("id, status, lease_expires_at, updated_at")
      .eq("payment_id", paymentId)
      .eq("template_type", templateType)
      .maybeSingle();

    if (data && data.status === "sent") {
      inMemorySentCache.set(cacheKey, { timestamp: Date.now(), id: data.id });
      return true;
    }

    if (data && data.status === "pending") {
      const leaseExp = data.lease_expires_at
        ? new Date(data.lease_expires_at).getTime()
        : data.updated_at
        ? new Date(data.updated_at).getTime() + EMAIL_DISPATCH_LEASE_TTL_MS
        : 0;
      if (Number.isFinite(leaseExp) && leaseExp > Date.now()) {
        return true;
      }
    }
  } catch (dbErr) {
    // If table doesn't exist yet, fallback gracefully
    if (dbErr?.code !== "PGRST205") {
      console.warn("[Mailer Service] Notice checking email_logs:", dbErr?.message);
    }
  }

  return false;
}

/**
 * Synchronously claims an in-process dispatch lock before the first await, and attempts
 * an atomic persistent lease claim via public.claim_email_dispatch_lease when available.
 *
 * @param {string} paymentId
 * @param {string} templateType
 * @param {object} [meta]
 * @returns {Promise<{ acquired: boolean, claimToken?: string, reason?: string }>}
 */
export async function acquireEmailDispatchClaim(
  paymentId,
  templateType,
  { orderId = null, recipientEmail = "unknown", failClosedOnDbError = false } = {}
) {
  if (!paymentId) {
    return { acquired: true, claimToken: null };
  }

  const cacheKey = `${paymentId}_${templateType}`;
  const now = Date.now();

  if (inMemorySentCache.has(cacheKey)) {
    return { acquired: false, reason: "ALREADY_SENT" };
  }

  const existingLock = inFlightEmailLocks.get(cacheKey);
  if (existingLock) {
    if (existingLock.expiresAt > now) {
      return { acquired: false, reason: "IN_FLIGHT_LEASE_HELD" };
    }
    inFlightEmailLocks.delete(cacheKey);
  }

  const claimToken = crypto.randomUUID();
  const expiresAt = now + EMAIL_DISPATCH_LEASE_TTL_MS;
  // Synchronously acquire in-memory lock before any await to prevent concurrent intra-process race conditions
  inFlightEmailLocks.set(cacheKey, {
    claimToken,
    expiresAt
  });

  const supabase = getSupabaseServerClient();
  if (!supabase) {
    return { acquired: true, claimToken };
  }

  try {
    const { data: existingRow, error: selectErr } = await supabase
      .from("email_logs")
      .select("id, status, lease_expires_at, updated_at")
      .eq("payment_id", paymentId)
      .eq("template_type", templateType)
      .maybeSingle();

    if (selectErr && selectErr.code !== "PGRST205") {
      console.warn("[Mailer Service] Error checking email_logs before dispatch claim:", selectErr?.message || selectErr);
      if (failClosedOnDbError) {
        inFlightEmailLocks.delete(cacheKey);
        return {
          acquired: false,
          retryable: true,
          reason: "DEDUP_STORE_UNAVAILABLE",
          error: selectErr?.message || "Email deduplication store temporarily unavailable."
        };
      }
    }

    if (existingRow && existingRow.status === "sent") {
      inMemorySentCache.set(cacheKey, { timestamp: Date.now(), id: existingRow.id });
      inFlightEmailLocks.delete(cacheKey);
      return { acquired: false, reason: "ALREADY_SENT" };
    }

    if (existingRow && existingRow.status === "pending") {
      const leaseExp = existingRow.lease_expires_at
        ? new Date(existingRow.lease_expires_at).getTime()
        : existingRow.updated_at
        ? new Date(existingRow.updated_at).getTime() + EMAIL_DISPATCH_LEASE_TTL_MS
        : 0;
      if (Number.isFinite(leaseExp) && leaseExp > Date.now()) {
        inFlightEmailLocks.delete(cacheKey);
        return { acquired: false, reason: "IN_FLIGHT_LEASE_HELD" };
      }
    }

    const sideEffectCheck = assertSideEffectAllowed("database_mutation");
    const shouldCallLeaseRpc =
      Boolean(supabase.enableEmailLeaseRpc) ||
      process.env.ENABLE_EMAIL_LEASE_RPC === "true";
    if (sideEffectCheck.allowed && shouldCallLeaseRpc && typeof supabase.rpc === "function") {
      const { data: rpcRawResult, error: rpcErr } = await supabase.rpc("claim_email_dispatch_lease", {
        p_payment_id: paymentId,
        p_template_type: templateType,
        p_recipient_email: String(recipientEmail || "unknown").trim().toLowerCase(),
        p_order_id: orderId || null,
        p_claim_token: claimToken,
        p_lease_seconds: EMAIL_DISPATCH_LEASE_TTL_SECONDS
      });

      if (rpcErr) {
        const isMissingLeaseRpc =
          rpcErr.code === "PGRST202" ||
          rpcErr.code === "42883" ||
          rpcErr.code === "PGRST205" ||
          /Unknown RPC/i.test(String(rpcErr.message || ""));
        if (!isMissingLeaseRpc) {
          console.warn("[Mailer Service] Error invoking claim_email_dispatch_lease RPC:", rpcErr?.message || rpcErr);
          if (failClosedOnDbError) {
            inFlightEmailLocks.delete(cacheKey);
            return {
              acquired: false,
              retryable: true,
              reason: "DEDUP_STORE_UNAVAILABLE",
              error: rpcErr?.message || "Email dispatch lease RPC temporarily unavailable."
            };
          }
        }
      } else {
        const rpcResult = Array.isArray(rpcRawResult) ? rpcRawResult[0] : rpcRawResult;
        if (rpcResult && typeof rpcResult === "object" && rpcResult.claimed === false) {
          if (rpcResult.status === "sent") {
            inMemorySentCache.set(cacheKey, { timestamp: Date.now() });
          }
          inFlightEmailLocks.delete(cacheKey);
          return {
            acquired: false,
            reason: rpcResult.reason || (rpcResult.status === "sent" ? "ALREADY_SENT" : "IN_FLIGHT_LEASE_HELD")
          };
        }
      }
    }
  } catch (err) {
    if (err?.code !== "PGRST205" && err?.code !== "PGRST202" && err?.code !== "42883") {
      console.warn("[Mailer Service] Notice checking/claiming email dispatch lease:", err?.message || err);
      if (failClosedOnDbError) {
        inFlightEmailLocks.delete(cacheKey);
        return {
          acquired: false,
          retryable: true,
          reason: "DEDUP_STORE_UNAVAILABLE",
          error: err?.message || "Email deduplication store threw an unexpected error."
        };
      }
    }
  }

  return { acquired: true, claimToken };
}

export function releaseEmailDispatchClaim(paymentId, templateType) {
  if (!paymentId) return;
  const cacheKey = `${paymentId}_${templateType}`;
  inFlightEmailLocks.delete(cacheKey);
}

/**
 * Records an email delivery attempt into public.email_logs.
 *
 * @param {object} params
 * @param {string} params.paymentId
 * @param {string} [params.orderId]
 * @param {string} params.recipientEmail
 * @param {string} params.templateType
 * @param {'sent' | 'failed' | 'skipped' | 'pending'} params.status
 * @param {string} [params.providerMessageId]
 * @param {string} [params.errorMessage]
 * @param {object} [params.metadata]
 */
async function recordEmailLog({
  paymentId,
  orderId,
  recipientEmail,
  templateType,
  status,
  provider = "resend",
  providerMessageId = null,
  errorMessage = null,
  metadata = {}
}) {
  const cacheKey = `${paymentId}_${templateType}`;
  if (status === "sent") {
    inMemorySentCache.set(cacheKey, {
      timestamp: Date.now(),
      providerMessageId
    });
  }
  if (status !== "pending") {
    inFlightEmailLocks.delete(cacheKey);
  }

  const sideEffectCheck = assertSideEffectAllowed("database_mutation");
  if (!sideEffectCheck.allowed) {
    console.warn(`[SAFETY GUARD] Skipped email_logs write in development: ${sideEffectCheck.code}`);
    return;
  }

  const supabase = getSupabaseServerClient();
  if (!supabase) return;

  try {
    const logPayload = {
      payment_id: paymentId || null,
      order_id: orderId || null,
      recipient_email: String(recipientEmail || "").trim().toLowerCase(),
      template_type: templateType,
      status,
      provider: provider || "resend",
      provider_message_id: providerMessageId,
      error_message: errorMessage ? String(errorMessage).slice(0, 1000) : null,
      metadata: metadata || {},
      ...(status !== "pending" ? { claim_token: null, lease_expires_at: null } : {}),
      updated_at: new Date().toISOString()
    };

    // Upsert on unique payment_id + template_type conflict and verify DB result
    const { error: upsertErr } = await supabase.from("email_logs").upsert(logPayload, {
      onConflict: "payment_id,template_type"
    });
    if (upsertErr) {
      if (upsertErr.code !== "PGRST205") {
        console.warn("[Mailer Service] Notice persisting email log:", upsertErr.message || upsertErr);
      }
      return { recorded: false, error: upsertErr.message || String(upsertErr) };
    }
    return { recorded: true };
  } catch (err) {
    // Do not crash application if migration is pending or logging transport fails
    if (err?.code !== "PGRST205") {
      console.warn("[Mailer Service] Notice persisting email log:", err?.message || err);
    }
    return { recorded: false, error: err?.message || String(err) };
  }
}

/**
 * Classifies an email delivery failure as either transient (retryable via webhook/queue)
 * or permanent (non-retryable via identical webhook payload, requiring manual/out-of-band recovery).
 *
 * @param {any} err
 * @returns {{ retryable: boolean, failureClass: 'transient' | 'permanent', errorCode: string, errorMessage: string }}
 */
export function classifyEmailDeliveryFailure(err) {
  const rawName = String(err?.name || err?.code || "").trim();
  const normalizedCode = rawName.toLowerCase();
  const status = Number(err?.statusCode || err?.status || 0);
  const message = String(err?.message || err || "Email delivery failed.").trim();

  if (
    normalizedCode === "guest_token_missing" ||
    normalizedCode === "guest_download_link_missing"
  ) {
    return {
      retryable: true,
      failureClass: "transient",
      errorCode: rawName.toUpperCase(),
      errorMessage: message
    };
  }

  const isPermanentStatus = status === 400 || status === 403 || status === 404 || status === 422;
  const isPermanentCode = /^(validation_error|invalid_parameter|missing_required_field|invalid_to_address|invalid_from_address|domain_not_verified|not_found|invalid_recipient_email|missing_recipient_email)$/i.test(
    rawName
  );
  const isPermanentMessage =
    /invalid.*(email|recipient|to address)|recipient.*(suppressed|bounced|unsubscribed)|missing or malformed|malformed email|domain.*not verified/i.test(
      message
    );

  if (isPermanentStatus || isPermanentCode || isPermanentMessage) {
    return {
      retryable: false,
      failureClass: "permanent",
      errorCode: rawName ? rawName.toUpperCase() : "EMAIL_PERMANENT_REJECTION",
      errorMessage: message
    };
  }

  return {
    retryable: true,
    failureClass: "transient",
    errorCode: rawName ? rawName.toUpperCase() : "EMAIL_TRANSIENT_FAILURE",
    errorMessage: message
  };
}

/**
 * Persists a durable email recovery alert in public.email_logs when an email cannot be
 * dispatched after payment fulfillment (e.g., unresolvable recipient address or permanent rejection).
 * Never throws so an already-fulfilled payment is never reported as failed due to a logging error.
 */
export async function recordEmailFailureRecoveryAlert({
  paymentId,
  orderId,
  recipientEmail,
  templateType,
  errorMessage,
  retryable = false,
  errorCode = "EMAIL_RECOVERY_REQUIRED",
  metadata = {}
}) {
  const failureClass = retryable ? "transient" : "permanent";
  console.error(
    `[Mailer Service] ALERT (${failureClass}): Durable email recovery logged for payment=${paymentId}, template=${templateType}, code=${errorCode}: ${errorMessage}`
  );
  try {
    const res = await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipientEmail || "unknown",
      templateType,
      status: "failed",
      errorMessage,
      metadata: {
        ...metadata,
        retryable: Boolean(retryable),
        failureClass,
        requiresManualRecovery: !retryable,
        errorCode
      }
    });
    return {
      recorded: Boolean(res?.recorded),
      ...(res?.error ? { error: res.error } : {})
    };
  } catch (err) {
    console.warn("[Mailer Service] Non-fatal error recording email recovery alert:", err?.message || err);
    return { recorded: false, error: err?.message || String(err) };
  }
}

/**
 * Dispatches a Course Access & Payment Confirmation Email.
 *
 * @param {object} params
 * @param {string} params.to - Student email address
 * @param {string} [params.studentName] - Student full name
 * @param {string} params.courseTitle - Course title
 * @param {string} [params.courseSlug] - Course slug
 * @param {number} params.amount - Amount paid in Rupees
 * @param {string} [params.currency] - Currency (e.g. INR)
 * @param {string} params.orderId - Razorpay order ID
 * @param {string} params.paymentId - Razorpay payment ID
 * @returns {Promise<{ success: boolean, skipped?: boolean, messageId?: string, error?: string }>}
 */
export async function sendCourseAccessEmail({
  to,
  studentName = "Student Member",
  courseTitle,
  courseSlug = "",
  amount,
  currency = "INR",
  orderId,
  paymentId,
  customerState = "",
  customerStateCode = ""
}) {
  const templateType = "course_access";
  const recipient = (to || "").trim();

  if (!recipient || !recipient.includes("@")) {
    console.warn(`[Mailer Service] Skipped course email: Invalid recipient address "${recipient}".`);
    const logRes = await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient || "unknown",
      templateType,
      status: "failed",
      errorMessage: "Recipient email is missing or malformed.",
      metadata: {
        courseTitle,
        amount,
        retryable: false,
        failureClass: "permanent",
        requiresManualRecovery: true,
        errorCode: "INVALID_RECIPIENT_EMAIL"
      }
    });
    return {
      success: false,
      retryable: false,
      permanentFailure: true,
      recoveryRecorded: Boolean(logRes?.recorded),
      code: "INVALID_RECIPIENT_EMAIL",
      error: "Invalid recipient email address."
    };
  }

  // Atomic Idempotency & In-Flight Lease Claim
  const claim = await acquireEmailDispatchClaim(paymentId, templateType, {
    orderId,
    recipientEmail: recipient
  });
  if (!claim.acquired) {
    console.log(`[Mailer Service] Deduplicated: Course access email already sent or in flight for payment ${paymentId} (${claim.reason || "ALREADY_SENT"}).`);
    return { success: true, skipped: true, reason: claim.reason || "ALREADY_SENT" };
  }

  try {

  // Generate authoritative tax invoice PDF buffer
  let invoiceBuffer = null;
  try {
    invoiceBuffer = generateAuthoritativeInvoicePdf({
      paymentId,
      orderId,
      customerName: studentName,
      customerEmail: recipient,
      customerState,
      customerStateCode,
      itemTitle: courseTitle,
      itemType: "course",
      amount,
      currency
    });
  } catch (pdfErr) {
    console.error("[Mailer Service] Failed to generate invoice PDF buffer:", pdfErr);
  }

  let appBaseUrl;
  try {
    appBaseUrl = resolveAppBaseUrl(process.env);
  } catch (urlErr) {
    const errMsg = urlErr?.message || "Invalid staging APP_URL configuration.";
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "failed",
      provider: "staging_sink",
      errorMessage: errMsg,
      metadata: { courseTitle, amount, currency, errorCode: "STAGING_EMAIL_ISOLATION_FAILED" }
    });
    return {
      success: false,
      retryable: false,
      permanentFailure: true,
      code: "STAGING_EMAIL_ISOLATION_FAILED",
      error: errMsg
    };
  }

  const courseUrl = courseSlug
    ? `${appBaseUrl}/learn/${encodeURIComponent(courseSlug)}`
    : `${appBaseUrl}/dashboard`;
  const dashboardUrl = `${appBaseUrl}/dashboard`;
  const dashboardDisplay = dashboardUrl.replace(/^https?:\/\//i, "");

  const emailHtml = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Course Access Confirmed</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; padding: 32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
          <!-- Header -->
          <tr>
            <td style="background-color: #0b132b; padding: 32px; text-align: left; border-bottom: 3px solid #ff6b00;">
              <span style="color: #ffffff; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">DIGITAL<span style="color: #ff6b00;">MUID</span></span>
              <p style="margin: 4px 0 0 0; color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: 1px;">Powered by MK Digitalverse</p>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding: 36px 32px;">
              <div style="display: inline-block; padding: 4px 12px; background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 9999px; color: #047857; font-size: 12px; font-weight: 700; text-transform: uppercase; margin-bottom: 16px;">
                Payment Confirmed · Masterclass Unlocked
              </div>
              <h1 style="margin: 0 0 16px 0; font-size: 24px; font-weight: 800; color: #0f172a; line-height: 1.3;">
                Welcome to DigitalMUID Academy, ${studentName}!
              </h1>
              <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 1.6; color: #475569;">
                Your enrollment in <strong>${courseTitle}</strong> has been successfully processed and verified. Lifetime curriculum access has been provisioned to your account.
              </p>

              <!-- Transaction Summary Card -->
              <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; margin-bottom: 28px; padding: 16px;">
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Course:</td>
                  <td style="padding: 8px 12px; font-size: 13px; font-weight: 700; color: #0f172a; text-align: right;">${courseTitle}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Total Paid:</td>
                  <td style="padding: 8px 12px; font-size: 14px; font-weight: 800; color: #059669; text-align: right;">₹${amount} ${currency}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Payment ID:</td>
                  <td style="padding: 8px 12px; font-size: 12px; font-family: monospace; color: #334155; text-align: right;">${paymentId}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Order Reference:</td>
                  <td style="padding: 8px 12px; font-size: 12px; font-family: monospace; color: #334155; text-align: right;">${orderId}</td>
                </tr>
              </table>

              <!-- Action CTA -->
              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 28px;">
                <tr>
                  <td align="center">
                    <a href="${courseUrl}" style="display: inline-block; padding: 14px 32px; background-color: #ff6b00; color: #ffffff; text-decoration: none; font-size: 15px; font-weight: 700; border-radius: 10px; box-shadow: 0 4px 6px -1px rgba(255,107,0,0.3);">
                      Start Learning Now &rarr;
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Instructions -->
              <h3 style="margin: 0 0 12px 0; font-size: 15px; font-weight: 700; color: #0f172a;">How to access your course anytime:</h3>
              <ol style="margin: 0 0 24px 0; padding-left: 20px; font-size: 14px; line-height: 1.6; color: #475569;">
                <li style="margin-bottom: 6px;">Sign in at <a href="${dashboardUrl}" style="color: #1877f2; text-decoration: none;">${dashboardDisplay}</a> using this email address: <strong>${recipient}</strong>.</li>
                <li style="margin-bottom: 6px;">Track your lesson progress, download frameworks, and bookmark key modules.</li>
                <li style="margin-bottom: 6px;">Upon completing all modules, your verifiable completion certificate will be generated automatically.</li>
              </ol>

              <div style="background-color: #f1f5f9; border-radius: 8px; padding: 14px 16px; font-size: 13px; color: #64748b; line-height: 1.5;">
                <strong>Attached:</strong> Your official tax invoice and payment receipt (PDF) is attached to this email for your accounting records.
              </div>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="background-color: #f8fafc; padding: 24px 32px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; line-height: 1.5;">
              <p style="margin: 0 0 6px 0;">Need learning support? Reply directly to this email or reach us at <a href="mailto:support@digitalmuid.in" style="color: #ff6b00; text-decoration: none;">support@digitalmuid.in</a> / +91 93358 17155.</p>
              <p style="margin: 0;">&copy; ${new Date().getFullYear()} DigitalMUID (Powered by MK Digitalverse). All rights reserved.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;

  const attachments = [];
  if (invoiceBuffer) {
    attachments.push({
      filename: `DigitalMUID-Invoice-${(paymentId || "receipt").slice(-8)}.pdf`,
      content: invoiceBuffer
    });
  }

  const subject = `Confirmed: Your Access to ${courseTitle} — DigitalMUID Academy`;
  if (isStagingEmailIsolationRequired(process.env)) {
    const sinkRes = captureEmailInStagingSink({
      from: getSenderEmail(),
      to: [recipient],
      subject,
      html: emailHtml,
      attachments,
      templateType,
      paymentId,
      orderId
    });
    if (!sinkRes.captured) {
      await recordEmailLog({
        paymentId,
        orderId,
        recipientEmail: recipient,
        templateType,
        status: "failed",
        provider: "staging_sink",
        errorMessage: sinkRes.error,
        metadata: { courseTitle, amount, currency, errorCode: sinkRes.code }
      });
      return {
        success: false,
        retryable: false,
        permanentFailure: true,
        code: sinkRes.code,
        error: sinkRes.error
      };
    }
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "sent",
      provider: "staging_sink",
      providerMessageId: sinkRes.record.id,
      metadata: {
        courseTitle,
        amount,
        currency,
        attachmentCount: attachments.length
      }
    });
    return {
      success: true,
      messageId: sinkRes.record.id,
      provider: "staging_sink",
      capturedInStagingSink: true
    };
  }

  const resend = getResendClient();
  if (!resend) {
    console.warn(
      `[Mailer Service] RESEND_API_KEY is not configured. Course access email prepared for ${recipient} but delivery skipped.`
    );
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "skipped",
      errorMessage: "RESEND_API_KEY is not configured on the server.",
      metadata: { courseTitle, amount, currency }
    });
    return { success: true, skipped: true, reason: "PROVIDER_NOT_CONFIGURED" };
  }

  try {
    const { data, error } = await resend.emails.send({
      from: getSenderEmail(),
      to: [recipient],
      subject: `Confirmed: Your Access to ${courseTitle} — DigitalMUID Academy`,
      html: emailHtml,
      attachments
    });

    if (error) {
      const classified = classifyEmailDeliveryFailure(error);
      console.error("[Mailer Service] Resend API rejected course email:", error);
      const logRes = await recordEmailLog({
        paymentId,
        orderId,
        recipientEmail: recipient,
        templateType,
        status: "failed",
        errorMessage: error.message || JSON.stringify(error),
        metadata: {
          courseTitle,
          amount,
          retryable: classified.retryable,
          failureClass: classified.failureClass,
          requiresManualRecovery: !classified.retryable,
          errorCode: classified.errorCode
        }
      });
      return {
        success: false,
        retryable: classified.retryable,
        permanentFailure: !classified.retryable,
        recoveryRecorded: Boolean(logRes?.recorded),
        code: classified.errorCode,
        error: error.message
      };
    }

    console.log(`[Mailer Service] Course access email successfully dispatched to ${recipient} (id: ${data?.id})`);
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "sent",
      providerMessageId: data?.id,
      metadata: { courseTitle, amount, currency }
    });

    return { success: true, messageId: data?.id };
  } catch (err) {
    const classified = classifyEmailDeliveryFailure(err);
    console.error("[Mailer Service] Unexpected exception sending course email:", err);
    const logRes = await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "failed",
      errorMessage: err?.message || "Unexpected exception during send.",
      metadata: {
        courseTitle,
        retryable: classified.retryable,
        failureClass: classified.failureClass,
        requiresManualRecovery: !classified.retryable,
        errorCode: classified.errorCode
      }
    });
      return {
        success: false,
        retryable: classified.retryable,
        permanentFailure: !classified.retryable,
        recoveryRecorded: Boolean(logRes?.recorded),
        code: classified.errorCode,
        error: err?.message
      };
    }
  } finally {
    releaseEmailDispatchClaim(paymentId, templateType);
  }
}

/**
 * Dispatches a Consultation Booking Confirmation Email with .ICS invite and PDF invoice.
 *
 * @param {object} params
 * @param {string} params.to - Customer email address
 * @param {string} params.customerName - Customer name
 * @param {string} params.bookingCode - Unique booking code (e.g. DM-2026-1234)
 * @param {string} params.bookingDate - Booking date (YYYY-MM-DD)
 * @param {string} params.bookingTime - Booking time slot (HH:MM IST)
 * @param {number} [params.durationMinutes] - Session duration in minutes
 * @param {string} [params.meetUrl] - Google Meet link
 * @param {string} [params.primaryChallenge] - Primary challenge / focus area
 * @param {number} params.amount - Total amount paid
 * @param {string} [params.currency] - Currency
 * @param {number} [params.baseAmount] - Base amount
 * @param {number} [params.gstAmount] - GST amount
 * @param {string} params.orderId - Razorpay order ID
 * @param {string} params.paymentId - Razorpay payment ID
 * @returns {Promise<{ success: boolean, skipped?: boolean, messageId?: string, error?: string }>}
 */
export function buildConsultationConfirmationEmailHtml({
  customerName = "Valued Client",
  bookingCode,
  bookingDate,
  bookingTime,
  durationMinutes = 30,
  meetUrl = "",
  primaryChallenge = "Business Growth Strategy",
  amount,
  currency = "INR",
  paymentId,
  invoiceToken = null
}) {
  const appBaseUrl = resolveAppBaseUrl(process.env);
  const effectiveToken = invoiceToken || tryGenerateSignedInvoiceToken(paymentId, 7 * 24 * 60 * 60 * 1000);
  const signedInvoiceUrl = effectiveToken
    ? buildSignedInvoiceUrl(paymentId, effectiveToken, appBaseUrl)
    : null;
  const hasValidMeetUrl = isValidProvisionedMeetUrl(meetUrl);
  const cleanMeetUrl = hasValidMeetUrl ? String(meetUrl).trim() : null;

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Consultation Booking Confirmed</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; padding: 32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
          <!-- Header -->
          <tr>
            <td style="background-color: #0b132b; padding: 32px; text-align: left; border-bottom: 3px solid #ff6b00;">
              <span style="color: #ffffff; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">DIGITAL<span style="color: #ff6b00;">MUID</span></span>
              <p style="margin: 4px 0 0 0; color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: 1px;">Strategic Growth Advisory · Powered by MK Digitalverse</p>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding: 36px 32px;">
              <div style="display: inline-block; padding: 4px 12px; background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 9999px; color: #047857; font-size: 12px; font-weight: 700; text-transform: uppercase; margin-bottom: 16px;">
                Payment Verified · Booking Confirmed
              </div>
              <h1 style="margin: 0 0 16px 0; font-size: 24px; font-weight: 800; color: #0f172a; line-height: 1.3;">
                Your Consultation is Confirmed, ${customerName}!
              </h1>
              <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 1.6; color: #475569;">
                Your 1-on-1 strategic growth session has been locked into our calendar. An official calendar invitation (.ics) and tax receipt are attached to this email.
              </p>

              <!-- Appointment Schedule Card -->
              <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; margin-bottom: 28px; padding: 20px;">
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Booking Reference:</td>
                  <td style="padding: 8px 12px; font-size: 14px; font-weight: 800; color: #ff6b00; text-align: right; font-family: monospace;">${bookingCode}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Date:</td>
                  <td style="padding: 8px 12px; font-size: 14px; font-weight: 700; color: #0f172a; text-align: right;">${bookingDate}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Time:</td>
                  <td style="padding: 8px 12px; font-size: 14px; font-weight: 700; color: #0f172a; text-align: right;">${bookingTime} IST (${durationMinutes} Minutes)</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Platform:</td>
                  <td style="padding: 8px 12px; font-size: 13px; font-weight: 700; color: #1877f2; text-align: right;">Google Meet HD</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Total Paid (incl. 18% GST):</td>
                  <td style="padding: 8px 12px; font-size: 14px; font-weight: 800; color: #059669; text-align: right;">₹${amount} ${currency}</td>
                </tr>
              </table>

              <!-- Google Meet CTA or Pending Provisioning Notice -->
              ${cleanMeetUrl ? `
              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 20px;">
                <tr>
                  <td align="center">
                    <a href="${cleanMeetUrl}" style="display: inline-block; padding: 14px 32px; background-color: #1877f2; color: #ffffff; text-decoration: none; font-size: 15px; font-weight: 700; border-radius: 10px; box-shadow: 0 4px 6px -1px rgba(24,119,242,0.3);">
                      Open Google Meet Room &rarr;
                    </a>
                  </td>
                </tr>
              </table>
              ` : `
              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 20px;">
                <tr>
                  <td style="background-color: #fffbeb; border: 1px solid #fde68a; border-radius: 10px; padding: 14px 18px; text-align: center;">
                    <div style="font-size: 12px; font-weight: 800; color: #b45309; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">
                      Meeting Link Pending Provisioning
                    </div>
                    <div style="font-size: 13px; color: #92400e; line-height: 1.5;">
                      Your private Google Meet room link will be sent to your email prior to your scheduled session.
                    </div>
                  </td>
                </tr>
              </table>
              `}

              ${signedInvoiceUrl ? `
              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 28px;">
                <tr>
                  <td align="center">
                    <a href="${signedInvoiceUrl}" style="display: inline-block; padding: 10px 22px; background-color: #f8fafc; color: #0f172a; border: 1px solid #cbd5e1; text-decoration: none; font-size: 13px; font-weight: 600; border-radius: 8px;">
                      Download Official GST Invoice (PDF)
                    </a>
                  </td>
                </tr>
              </table>
              ` : ""}

              <!-- Preparation Checklist -->
              <h3 style="margin: 0 0 12px 0; font-size: 15px; font-weight: 700; color: #0f172a;">How to prepare for your session:</h3>
              <ul style="margin: 0 0 24px 0; padding-left: 20px; font-size: 14px; line-height: 1.6; color: #475569;">
                <li style="margin-bottom: 6px;"><strong>Add to Calendar:</strong> Open the attached <code>.ics</code> file to immediately sync this meeting with Google Calendar, Outlook, or Apple Calendar.</li>
                <li style="margin-bottom: 6px;"><strong>Primary Focus:</strong> We will be reviewing: <em>"${primaryChallenge}"</em>.</li>
                <li style="margin-bottom: 6px;"><strong>Metrics Ready:</strong> Please have your current ad accounts, website analytics, or funnel metrics accessible if you would like a live audit during the call.</li>
              </ul>

              <div style="background-color: #f1f5f9; border-radius: 8px; padding: 14px 16px; font-size: 13px; color: #64748b; line-height: 1.5;">
                <strong>Attached:</strong> Official Tax Invoice / Payment Receipt (PDF) and Calendar Invitation (.ics).
              </div>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="background-color: #f8fafc; padding: 24px 32px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; line-height: 1.5;">
              <p style="margin: 0 0 6px 0;">Need to reschedule? Please email <a href="mailto:support@digitalmuid.in" style="color: #ff6b00; text-decoration: none;">support@digitalmuid.in</a> at least 24 hours prior to your scheduled time.</p>
              <p style="margin: 0;">&copy; ${new Date().getFullYear()} DigitalMUID (Powered by MK Digitalverse). All rights reserved.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;
}

export async function sendConsultationConfirmationEmail({
  to,
  customerName = "Valued Client",
  bookingCode,
  bookingDate,
  bookingTime,
  durationMinutes = 30,
  meetUrl = "",
  primaryChallenge = "Business Growth Strategy",
  amount,
  currency = "INR",
  baseAmount,
  gstAmount,
  orderId,
  paymentId,
  invoiceToken = null,
  customerState = "",
  customerStateCode = ""
}) {
  const templateType = "consultation_confirmation";
  const recipient = (to || "").trim();

  if (!recipient || !recipient.includes("@")) {
    console.warn(`[Mailer Service] Skipped consultation email: Invalid recipient address "${recipient}".`);
    const logRes = await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient || "unknown",
      templateType,
      status: "failed",
      errorMessage: "Recipient email is missing or malformed.",
      metadata: {
        bookingCode,
        amount,
        retryable: false,
        failureClass: "permanent",
        requiresManualRecovery: true,
        errorCode: "INVALID_RECIPIENT_EMAIL"
      }
    });
    return {
      success: false,
      retryable: false,
      permanentFailure: true,
      recoveryRecorded: Boolean(logRes?.recorded),
      code: "INVALID_RECIPIENT_EMAIL",
      error: "Invalid recipient email address."
    };
  }

  // Atomic Idempotency & In-Flight Lease Claim
  const claim = await acquireEmailDispatchClaim(paymentId, templateType, {
    orderId,
    recipientEmail: recipient
  });
  if (!claim.acquired) {
    console.log(`[Mailer Service] Deduplicated: Consultation confirmation already sent or in flight for payment ${paymentId} (${claim.reason || "ALREADY_SENT"}).`);
    return { success: true, skipped: true, reason: claim.reason || "ALREADY_SENT" };
  }

  try {
    // Generate authoritative attachments: PDF Invoice & Calendar .ICS file
    let invoiceBuffer = null;
    let icsBuffer = null;

    try {
      invoiceBuffer = generateAuthoritativeInvoicePdf({
        paymentId,
        orderId,
        customerName,
        customerEmail: recipient,
        customerState,
        customerStateCode,
        itemTitle: "Strategic Business Growth & Scaling Consultation",
        itemType: "consultation",
        amount,
        currency,
        baseAmount,
        gstAmount
      });
    } catch (pdfErr) {
      console.error("[Mailer Service] Failed to generate consultation invoice PDF:", pdfErr);
    }

    try {
      icsBuffer = generateConsultationIcsBuffer({
        bookingCode,
        bookingDate,
        bookingTime,
        durationMinutes,
        customerName,
        customerEmail: recipient,
        meetUrl,
        primaryChallenge,
        sequence: 0
      });
    } catch (icsErr) {
      console.error("[Mailer Service] Failed to generate consultation .ics calendar buffer:", icsErr);
    }

  let emailHtml;
  try {
    emailHtml = buildConsultationConfirmationEmailHtml({
      customerName,
      bookingCode,
      bookingDate,
      bookingTime,
      durationMinutes,
      meetUrl,
      primaryChallenge,
      amount,
      currency,
      paymentId,
      invoiceToken
    });
  } catch (urlErr) {
    const errMsg = urlErr?.message || "Invalid staging APP_URL configuration.";
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "failed",
      provider: "staging_sink",
      errorMessage: errMsg,
      metadata: { bookingCode, amount, errorCode: "STAGING_EMAIL_ISOLATION_FAILED" }
    });
    return {
      success: false,
      retryable: false,
      permanentFailure: true,
      code: "STAGING_EMAIL_ISOLATION_FAILED",
      error: errMsg
    };
  }

  const attachments = [];
  if (invoiceBuffer) {
    attachments.push({
      filename: `DigitalMUID-Tax-Invoice-${bookingCode}.pdf`,
      content: invoiceBuffer
    });
  }
  if (icsBuffer) {
    attachments.push({
      filename: `DigitalMUID-Consultation-${bookingCode}.ics`,
      content: icsBuffer
    });
  }

  const subject = `Confirmed: Consultation on ${bookingDate} at ${bookingTime} IST [Ref: ${bookingCode}]`;
  if (isStagingEmailIsolationRequired(process.env)) {
    const sinkRes = captureEmailInStagingSink({
      from: getSenderEmail(),
      to: [recipient],
      subject,
      html: emailHtml,
      attachments,
      templateType,
      paymentId,
      orderId
    });
    if (!sinkRes.captured) {
      await recordEmailLog({
        paymentId,
        orderId,
        recipientEmail: recipient,
        templateType,
        status: "failed",
        provider: "staging_sink",
        errorMessage: sinkRes.error,
        metadata: { bookingCode, amount, errorCode: sinkRes.code }
      });
      return {
        success: false,
        retryable: false,
        permanentFailure: true,
        code: sinkRes.code,
        error: sinkRes.error
      };
    }
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "sent",
      provider: "staging_sink",
      providerMessageId: sinkRes.record.id,
      metadata: {
        bookingCode,
        bookingDate,
        bookingTime,
        amount,
        currency,
        hasIcsAttachment: Boolean(icsBuffer && icsBuffer.length > 0),
        hasInvoicePdfAttachment: Boolean(invoiceBuffer && invoiceBuffer.length > 0)
      }
    });
    return {
      success: true,
      messageId: sinkRes.record.id,
      provider: "staging_sink",
      capturedInStagingSink: true
    };
  }

  const resend = getResendClient();
  if (!resend) {
    console.warn(
      `[Mailer Service] RESEND_API_KEY is not configured. Consultation confirmation prepared for ${recipient} but delivery skipped.`
    );
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "skipped",
      errorMessage: "RESEND_API_KEY is not configured on the server.",
      metadata: {
        bookingCode,
        bookingDate,
        bookingTime,
        amount,
        hasIcsAttachment: Boolean(icsBuffer && icsBuffer.length > 0),
        hasInvoicePdfAttachment: Boolean(invoiceBuffer && invoiceBuffer.length > 0)
      }
    });
    return { success: true, skipped: true, reason: "PROVIDER_NOT_CONFIGURED" };
  }

  try {
    const { data, error } = await resend.emails.send({
      from: getSenderEmail(),
      to: [recipient],
      subject: `Confirmed: Consultation on ${bookingDate} at ${bookingTime} IST [Ref: ${bookingCode}]`,
      html: emailHtml,
      attachments
    });

    if (error) {
      const classified = classifyEmailDeliveryFailure(error);
      console.error("[Mailer Service] Resend API rejected consultation confirmation:", error);
      const logRes = await recordEmailLog({
        paymentId,
        orderId,
        recipientEmail: recipient,
        templateType,
        status: "failed",
        errorMessage: error.message || JSON.stringify(error),
        metadata: {
          bookingCode,
          amount,
          retryable: classified.retryable,
          failureClass: classified.failureClass,
          requiresManualRecovery: !classified.retryable,
          errorCode: classified.errorCode
        }
      });
      return {
        success: false,
        retryable: classified.retryable,
        permanentFailure: !classified.retryable,
        recoveryRecorded: Boolean(logRes?.recorded),
        code: classified.errorCode,
        error: error.message
      };
    }

    console.log(`[Mailer Service] Consultation confirmation successfully dispatched to ${recipient} (id: ${data?.id})`);
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "sent",
      providerMessageId: data?.id,
      metadata: { bookingCode, amount, currency }
    });

    return { success: true, messageId: data?.id };
  } catch (err) {
    const classified = classifyEmailDeliveryFailure(err);
    console.error("[Mailer Service] Unexpected exception sending consultation confirmation:", err);
    const logRes = await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "failed",
      errorMessage: err?.message || "Unexpected exception during send.",
      metadata: {
        bookingCode,
        retryable: classified.retryable,
        failureClass: classified.failureClass,
        requiresManualRecovery: !classified.retryable,
        errorCode: classified.errorCode
      }
    });
      return {
        success: false,
        retryable: classified.retryable,
        permanentFailure: !classified.retryable,
        recoveryRecorded: Boolean(logRes?.recorded),
        code: classified.errorCode,
        error: err?.message
      };
    }
  } finally {
    releaseEmailDispatchClaim(paymentId, templateType);
  }
}

/**
 * Builds the HTML email dispatched when an administrator provisions or updates
 * a Google Meet link for an existing confirmed consultation booking.
 */
export function buildConsultationMeetingLinkEmailHtml({
  customerName = "Valued Client",
  bookingCode,
  bookingDate,
  bookingTime,
  durationMinutes = 30,
  meetUrl,
  primaryChallenge = "Business Growth Strategy"
}) {
  const cleanMeetUrl = isValidProvisionedMeetUrl(meetUrl) ? String(meetUrl).trim() : "";

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Your Google Meet Link is Ready</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; padding: 32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
          <tr>
            <td style="background-color: #0b132b; padding: 32px; text-align: left; border-bottom: 3px solid #ff6b00;">
              <span style="color: #ffffff; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">DIGITAL<span style="color: #ff6b00;">MUID</span></span>
              <p style="margin: 4px 0 0 0; color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: 1px;">Strategic Growth Advisory · Meeting Room Ready</p>
            </td>
          </tr>
          <tr>
            <td style="padding: 36px 32px;">
              <div style="display: inline-block; padding: 4px 12px; background-color: #eff6ff; border: 1px solid #bfdbfe; border-radius: 9999px; color: #1d4ed8; font-size: 12px; font-weight: 700; text-transform: uppercase; margin-bottom: 16px;">
                Google Meet Room Provisioned
              </div>
              <h1 style="margin: 0 0 16px 0; font-size: 24px; font-weight: 800; color: #0f172a; line-height: 1.3;">
                Your Google Meet Link is Ready, ${customerName}!
              </h1>
              <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 1.6; color: #475569;">
                Your private Google Meet video room has been provisioned for your upcoming 1-on-1 strategy session. Use the button below to join at your scheduled time. An updated calendar invite (.ics) with your live meeting link is also attached.
              </p>

              <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; margin-bottom: 24px; padding: 20px;">
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Booking Reference:</td>
                  <td style="padding: 8px 12px; font-size: 14px; font-weight: 800; color: #ff6b00; text-align: right; font-family: monospace;">${bookingCode}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Date:</td>
                  <td style="padding: 8px 12px; font-size: 14px; font-weight: 700; color: #0f172a; text-align: right;">${bookingDate}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Time:</td>
                  <td style="padding: 8px 12px; font-size: 14px; font-weight: 700; color: #0f172a; text-align: right;">${bookingTime} IST (${durationMinutes} Minutes)</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Google Meet URL:</td>
                  <td style="padding: 8px 12px; font-size: 13px; font-weight: 700; color: #1877f2; text-align: right; font-family: monospace;">${cleanMeetUrl}</td>
                </tr>
              </table>

              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 24px;">
                <tr>
                  <td align="center">
                    <a href="${cleanMeetUrl}" style="display: inline-block; padding: 14px 32px; background-color: #1877f2; color: #ffffff; text-decoration: none; font-size: 15px; font-weight: 700; border-radius: 10px;">
                      Join Google Meet Session &rarr;
                    </a>
                  </td>
                </tr>
              </table>

              <p style="margin: 0; font-size: 13px; color: #64748b; line-height: 1.5;">
                <strong>Primary Focus:</strong> <em>"${primaryChallenge}"</em>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;
}

/**
 * Dispatches an idempotent Google Meet link notification email to the customer
 * after an administrator provisions a valid Google Meet link on a confirmed booking.
 */
export async function sendConsultationMeetingLinkEmail({
  to,
  customerName = "Valued Client",
  bookingId,
  bookingCode,
  bookingDate,
  bookingTime,
  durationMinutes = 30,
  meetUrl,
  primaryChallenge = "Business Growth Strategy",
  orderId = null,
  paymentId = null
}) {
  const recipient = String(to || "").trim();
  if (!recipient || !recipient.includes("@")) {
    return {
      success: false,
      code: "INVALID_RECIPIENT_EMAIL",
      error: "Invalid recipient email address."
    };
  }

  if (!isValidProvisionedMeetUrl(meetUrl)) {
    return {
      success: false,
      code: "INVALID_MEET_URL",
      error: "A valid HTTPS Google Meet room link is required."
    };
  }

  const cleanMeetUrl = String(meetUrl).trim();
  const urlHash = crypto.createHash("sha256").update(cleanMeetUrl).digest("hex").slice(0, 12);
  const templateType = `consultation_meet_link_${urlHash}`;
  const dedupKey = paymentId || bookingId || bookingCode;

  if (dedupKey) {
    const claim = await acquireEmailDispatchClaim(dedupKey, templateType, {
      orderId,
      recipientEmail: recipient
    });
    if (!claim.acquired) {
      return { success: true, skipped: true, reason: claim.reason || "ALREADY_SENT" };
    }
  }

  try {
    let icsBuffer = null;
    try {
      icsBuffer = generateConsultationIcsBuffer({
        bookingCode,
        bookingDate,
        bookingTime,
        durationMinutes,
        customerName,
        customerEmail: recipient,
        meetUrl: cleanMeetUrl,
        primaryChallenge,
        sequence: 1
      });
    } catch (icsErr) {
      console.warn("[Mailer Service] Failed to generate updated .ics for meeting link email:", icsErr?.message);
    }

    const emailHtml = buildConsultationMeetingLinkEmailHtml({
      customerName,
      bookingCode,
      bookingDate,
      bookingTime,
      durationMinutes,
      meetUrl: cleanMeetUrl,
      primaryChallenge
    });

    const attachments = [];
    if (icsBuffer) {
      attachments.push({
        filename: `DigitalMUID-Consultation-${bookingCode || "Invite"}.ics`,
        content: icsBuffer
      });
    }

    const subject = `Google Meet Link Ready: Consultation on ${bookingDate} at ${bookingTime} IST [Ref: ${bookingCode}]`;
    if (isStagingEmailIsolationRequired(process.env)) {
      const sinkRes = captureEmailInStagingSink({
        from: getSenderEmail(),
        to: [recipient],
        subject,
        html: emailHtml,
        attachments,
        templateType,
        paymentId: dedupKey,
        orderId
      });
      if (!sinkRes.captured) {
        await recordEmailLog({
          paymentId: dedupKey,
          orderId,
          recipientEmail: recipient,
          templateType,
          status: "failed",
          provider: "staging_sink",
          errorMessage: sinkRes.error,
          metadata: { bookingId, bookingCode, meetUrl: cleanMeetUrl, errorCode: sinkRes.code }
        });
        return { success: false, code: sinkRes.code, error: sinkRes.error };
      }
      await recordEmailLog({
        paymentId: dedupKey,
        orderId,
        recipientEmail: recipient,
        templateType,
        status: "sent",
        provider: "staging_sink",
        providerMessageId: sinkRes.record.id,
        metadata: { bookingId, bookingCode, meetUrl: cleanMeetUrl, hasIcsAttachment: Boolean(icsBuffer) }
      });
      return {
        success: true,
        messageId: sinkRes.record.id,
        provider: "staging_sink",
        capturedInStagingSink: true
      };
    }

    const resend = getResendClient();
    if (!resend) {
      await recordEmailLog({
        paymentId: dedupKey,
        orderId,
        recipientEmail: recipient,
        templateType,
        status: "skipped",
        errorMessage: "RESEND_API_KEY is not configured on the server.",
        metadata: { bookingId, bookingCode, meetUrl: cleanMeetUrl }
      });
      return { success: true, skipped: true, reason: "PROVIDER_NOT_CONFIGURED" };
    }

    try {
      const { data, error } = await resend.emails.send({
        from: getSenderEmail(),
        to: [recipient],
        subject: `Google Meet Link Ready: Consultation on ${bookingDate} at ${bookingTime} IST [Ref: ${bookingCode}]`,
        html: emailHtml,
        attachments
      });

      if (error) {
        await recordEmailLog({
          paymentId: dedupKey,
          orderId,
          recipientEmail: recipient,
          templateType,
          status: "failed",
          errorMessage: error.message || JSON.stringify(error),
          metadata: { bookingId, bookingCode, meetUrl: cleanMeetUrl }
        });
        return { success: false, error: error.message || "Failed to send meeting link email." };
      }

      await recordEmailLog({
        paymentId: dedupKey,
        orderId,
        recipientEmail: recipient,
        templateType,
        status: "sent",
        providerMessageId: data?.id,
        metadata: { bookingId, bookingCode, meetUrl: cleanMeetUrl }
      });
      return { success: true, messageId: data?.id };
    } catch (err) {
      await recordEmailLog({
        paymentId: dedupKey,
        orderId,
        recipientEmail: recipient,
        templateType,
        status: "failed",
        errorMessage: err?.message || "Unexpected exception sending meeting link email.",
        metadata: { bookingId, bookingCode, meetUrl: cleanMeetUrl }
      });
      return { success: false, error: err?.message || "Unexpected exception sending meeting link email." };
    }
  } finally {
    if (dedupKey) {
      releaseEmailDispatchClaim(dedupKey, templateType);
    }
  }
}

/**
 * Dispatches a Paid Resource Delivery Email with download link and PDF invoice.
 *
 * @param {object} params
 * @param {string} params.to - Customer email
 * @param {string} [params.customerName] - Customer name
 * @param {string} params.resourceTitle - Resource title
 * @param {string} params.resourceId - Resource UUID or slug
 * @param {number} params.amount - Amount paid
 * @param {string} [params.currency] - Currency
 * @param {string} params.orderId - Razorpay order ID
 * @param {string} params.paymentId - Razorpay payment ID
 * @returns {Promise<{ success: boolean, skipped?: boolean, messageId?: string, error?: string }>}
 */
export function buildResourceDeliveryEmailHtml({
  customerName = "Valued Customer",
  resourceTitle,
  resourceId,
  resourceSlug = null,
  amount,
  currency = "INR",
  orderId,
  paymentId,
  invoiceToken = null,
  resourceAccessToken = null
}) {
  const cleanResourceId = String(resourceId || "").trim();
  const cleanResourceSlug = String(resourceSlug || "").trim();
  const isBundle =
    cleanResourceId === RESOURCE_BUNDLE_ID ||
    cleanResourceId === RESOURCE_BUNDLE_SLUG ||
    cleanResourceSlug === RESOURCE_BUNDLE_SLUG;
  const cleanOrderId = String(orderId || "").trim();
  const cleanPaymentId = String(paymentId || "").trim();
  const cleanGuestToken =
    typeof resourceAccessToken === "string" && resourceAccessToken.trim()
      ? resourceAccessToken.trim()
      : null;

  const accessParams = new URLSearchParams();
  if (!isBundle && cleanResourceId) {
    accessParams.set("resourceId", cleanResourceId);
  }
  if (cleanOrderId) {
    accessParams.set("orderId", cleanOrderId);
  }
  if (cleanPaymentId) {
    accessParams.set("paymentId", cleanPaymentId);
  }
  if (cleanGuestToken) {
    accessParams.set("resourceAccessToken", cleanGuestToken);
  }

  const appBaseUrl = resolveAppBaseUrl(process.env);
  const accessUrl = isBundle
    ? `${appBaseUrl}/resources/bundle/${RESOURCE_BUNDLE_SLUG}?${accessParams.toString()}`
    : `${appBaseUrl}/resources/thank-you/paid?${accessParams.toString()}`;
  const dashboardUrl = `${appBaseUrl}/dashboard`;
  const dashboardDisplay = dashboardUrl.replace(/^https?:\/\//i, "");
  const effectiveToken = invoiceToken || tryGenerateSignedInvoiceToken(paymentId, 7 * 24 * 60 * 60 * 1000);
  const signedInvoiceUrl = effectiveToken
    ? buildSignedInvoiceUrl(paymentId, effectiveToken, appBaseUrl)
    : null;

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Resource Access Link & Receipt</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; padding: 32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
          <!-- Header -->
          <tr>
            <td style="background-color: #0b132b; padding: 32px; text-align: left; border-bottom: 3px solid #ff6b00;">
              <span style="color: #ffffff; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">DIGITAL<span style="color: #ff6b00;">MUID</span></span>
              <p style="margin: 4px 0 0 0; color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: 1px;">Digital Growth Assets · Powered by MK Digitalverse</p>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding: 36px 32px;">
              <div style="display: inline-block; padding: 4px 12px; background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 9999px; color: #047857; font-size: 12px; font-weight: 700; text-transform: uppercase; margin-bottom: 16px;">
                Payment Verified · Asset Ready
              </div>
              <h1 style="margin: 0 0 16px 0; font-size: 24px; font-weight: 800; color: #0f172a; line-height: 1.3;">
                Here is your access link, ${customerName}!
              </h1>
              <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 1.6; color: #475569;">
                Thank you for purchasing <strong>${resourceTitle}</strong>. Your payment has been confirmed, and your license is permanently active.
              </p>

              <!-- Transaction Summary Card -->
              <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; margin-bottom: 28px; padding: 16px;">
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Asset Title:</td>
                  <td style="padding: 8px 12px; font-size: 13px; font-weight: 700; color: #0f172a; text-align: right;">${resourceTitle}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Amount Paid:</td>
                  <td style="padding: 8px 12px; font-size: 14px; font-weight: 800; color: #059669; text-align: right;">₹${amount} ${currency}</td>
                </tr>
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Payment ID:</td>
                  <td style="padding: 8px 12px; font-size: 12px; font-family: monospace; color: #334155; text-align: right;">${paymentId}</td>
                </tr>
              </table>

              <!-- Action CTA -->
              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 20px;">
                <tr>
                  <td align="center">
                    <a href="${accessUrl}" style="display: inline-block; padding: 14px 32px; background-color: #ff6b00; color: #ffffff; text-decoration: none; font-size: 15px; font-weight: 700; border-radius: 10px; box-shadow: 0 4px 6px -1px rgba(255,107,0,0.3);">
                      Download Resource Assets Now &rarr;
                    </a>
                  </td>
                </tr>
              </table>

              ${signedInvoiceUrl ? `
              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 28px;">
                <tr>
                  <td align="center">
                    <a href="${signedInvoiceUrl}" style="display: inline-block; padding: 10px 22px; background-color: #f8fafc; color: #0f172a; border: 1px solid #cbd5e1; text-decoration: none; font-size: 13px; font-weight: 600; border-radius: 8px;">
                      Download Official GST Invoice (PDF)
                    </a>
                  </td>
                </tr>
              </table>
              ` : ""}

              <p style="margin: 0 0 24px 0; font-size: 14px; line-height: 1.6; color: #475569;">
                You can also re-download this resource anytime by logging into your student dashboard at <a href="${dashboardUrl}" style="color: #1877f2; text-decoration: none;">${dashboardDisplay}</a> with this email address.
              </p>

              <div style="background-color: #f1f5f9; border-radius: 8px; padding: 14px 16px; font-size: 13px; color: #64748b; line-height: 1.5;">
                <strong>Attached:</strong> Your official tax invoice and payment receipt (PDF) is attached to this email.
              </div>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="background-color: #f8fafc; padding: 24px 32px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; line-height: 1.5;">
              <p style="margin: 0 0 6px 0;">Questions about your toolkit? Reach out to <a href="mailto:support@digitalmuid.in" style="color: #ff6b00; text-decoration: none;">support@digitalmuid.in</a>.</p>
              <p style="margin: 0;">&copy; ${new Date().getFullYear()} DigitalMUID (Powered by MK Digitalverse). All rights reserved.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;
}

export async function sendResourceDeliveryEmail({
  to,
  customerName = "Valued Customer",
  customerPhone = "",
  resourceTitle,
  resourceId,
  resourceSlug = null,
  userId = null,
  isGuest = undefined,
  amount,
  currency = "INR",
  orderId,
  paymentId,
  invoiceToken = null,
  resourceAccessToken = null,
  customerState = "",
  customerStateCode = ""
}) {
  const templateType = "resource_delivery";
  const recipient = (to || "").trim();

  if (!recipient || !recipient.includes("@")) {
    console.warn(`[Mailer Service] Skipped resource email: Invalid recipient address "${recipient}".`);
    const logRes = await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient || "unknown",
      templateType,
      status: "failed",
      errorMessage: "Recipient email is missing or malformed.",
      metadata: {
        resourceTitle,
        amount,
        retryable: false,
        failureClass: "permanent",
        requiresManualRecovery: true,
        errorCode: "INVALID_RECIPIENT_EMAIL"
      }
    });
    return {
      success: false,
      retryable: false,
      permanentFailure: true,
      recoveryRecorded: Boolean(logRes?.recorded),
      code: "INVALID_RECIPIENT_EMAIL",
      error: "Invalid recipient email address."
    };
  }

  // Atomic Idempotency & In-Flight Lease Claim
  const claim = await acquireEmailDispatchClaim(paymentId, templateType, {
    orderId,
    recipientEmail: recipient
  });
  if (!claim.acquired) {
    console.log(`[Mailer Service] Deduplicated: Resource delivery email already sent or in flight for payment ${paymentId} (${claim.reason || "ALREADY_SENT"}).`);
    return { success: true, skipped: true, reason: claim.reason || "ALREADY_SENT" };
  }

  try {

  // Generate authoritative tax invoice PDF buffer
  let invoiceBuffer = null;
  try {
    invoiceBuffer = generateAuthoritativeInvoicePdf({
      paymentId,
      orderId,
      customerName,
      customerEmail: recipient,
      customerState,
      customerStateCode,
      itemTitle: resourceTitle,
      itemType: "resource",
      amount,
      currency
    });
  } catch (pdfErr) {
    console.error("[Mailer Service] Failed to generate resource invoice PDF:", pdfErr);
  }

  const normalizedUserId =
    typeof userId === "string" &&
    userId.trim() &&
    userId.trim() !== "null" &&
    userId.trim() !== "undefined"
      ? userId.trim()
      : null;
  const shouldMintGuestToken = Boolean(!normalizedUserId && isGuest !== false);

  const cleanResId = String(resourceId || "").trim();
  const cleanResSlug = String(resourceSlug || "").trim();
  const isBundleTarget =
    cleanResId === RESOURCE_BUNDLE_ID ||
    cleanResId === RESOURCE_BUNDLE_SLUG ||
    cleanResSlug === RESOURCE_BUNDLE_SLUG;
  const canonicalTokenResourceId = isBundleTarget ? RESOURCE_BUNDLE_ID : cleanResId;

  let generatedGuestToken =
    typeof resourceAccessToken === "string" && resourceAccessToken.trim()
      ? resourceAccessToken.trim()
      : null;

  if (shouldMintGuestToken && !generatedGuestToken && canonicalTokenResourceId && orderId && paymentId) {
    const tokenResult = tryGenerateGuestResourceToken({
      paymentId,
      orderId,
      resourceId: canonicalTokenResourceId,
      email: recipient,
      phone: customerPhone || ""
    });
    if (tokenResult.ok && tokenResult.token) {
      generatedGuestToken = tokenResult.token;
    } else if (tokenResult.error) {
      console.warn("[Mailer Service] Guest resource token generation failed:", tokenResult.error);
    }
  }

  // Never dispatch a guest resource delivery email without a usable signed download link
  if (shouldMintGuestToken && !generatedGuestToken) {
    const errMsg = "Guest resource access token could not be generated; refusing to send guest email without a signed download link.";
    console.error(`[Mailer Service] ${errMsg}`);
    const logRes = await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "failed",
      errorMessage: errMsg,
      metadata: {
        resourceTitle,
        resourceId: canonicalTokenResourceId,
        amount,
        retryable: true,
        failureClass: "transient",
        requiresManualRecovery: false,
        errorCode: "GUEST_TOKEN_MISSING"
      }
    });
    return {
      success: false,
      retryable: true,
      permanentFailure: false,
      recoveryRecorded: Boolean(logRes?.recorded),
      code: "GUEST_TOKEN_MISSING",
      error: errMsg
    };
  }

  let emailHtml;
  try {
    emailHtml = buildResourceDeliveryEmailHtml({
      customerName,
      resourceTitle,
      resourceId,
      resourceSlug,
      amount,
      currency,
      orderId,
      paymentId,
      invoiceToken,
      resourceAccessToken: shouldMintGuestToken ? generatedGuestToken : null
    });
  } catch (urlErr) {
    const errMsg = urlErr?.message || "Invalid staging APP_URL configuration.";
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "failed",
      provider: "staging_sink",
      errorMessage: errMsg,
      metadata: { resourceTitle, resourceId: canonicalTokenResourceId, amount, errorCode: "STAGING_EMAIL_ISOLATION_FAILED" }
    });
    return {
      success: false,
      retryable: false,
      permanentFailure: true,
      code: "STAGING_EMAIL_ISOLATION_FAILED",
      error: errMsg
    };
  }

  if (shouldMintGuestToken && !emailHtml.includes("resourceAccessToken=")) {
    const errMsg = "Guest resource email HTML is missing signed download token parameter.";
    console.error(`[Mailer Service] ${errMsg}`);
    const logRes = await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "failed",
      errorMessage: errMsg,
      metadata: {
        resourceTitle,
        resourceId: canonicalTokenResourceId,
        amount,
        retryable: true,
        failureClass: "transient",
        requiresManualRecovery: false,
        errorCode: "GUEST_DOWNLOAD_LINK_MISSING"
      }
    });
    return {
      success: false,
      retryable: true,
      permanentFailure: false,
      recoveryRecorded: Boolean(logRes?.recorded),
      code: "GUEST_DOWNLOAD_LINK_MISSING",
      error: errMsg
    };
  }

  const attachments = [];
  if (invoiceBuffer) {
    attachments.push({
      filename: `DigitalMUID-Receipt-${(paymentId || "resource").slice(-8)}.pdf`,
      content: invoiceBuffer
    });
  }

  const subject = `Receipt & Access Link: ${resourceTitle} — DigitalMUID Toolkit`;
  if (isStagingEmailIsolationRequired(process.env)) {
    const sinkRes = captureEmailInStagingSink({
      from: getSenderEmail(),
      to: [recipient],
      subject,
      html: emailHtml,
      attachments,
      templateType,
      paymentId,
      orderId
    });
    if (!sinkRes.captured) {
      await recordEmailLog({
        paymentId,
        orderId,
        recipientEmail: recipient,
        templateType,
        status: "failed",
        provider: "staging_sink",
        errorMessage: sinkRes.error,
        metadata: { resourceTitle, resourceId: canonicalTokenResourceId, amount, errorCode: sinkRes.code }
      });
      return {
        success: false,
        retryable: false,
        permanentFailure: true,
        code: sinkRes.code,
        error: sinkRes.error
      };
    }
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "sent",
      provider: "staging_sink",
      providerMessageId: sinkRes.record.id,
      metadata: {
        resourceTitle,
        resourceId: canonicalTokenResourceId,
        amount,
        currency,
        hasSignedGuestDownloadLink: Boolean(
          generatedGuestToken && emailHtml.includes("resourceAccessToken=")
        )
      }
    });
    return {
      success: true,
      messageId: sinkRes.record.id,
      provider: "staging_sink",
      capturedInStagingSink: true
    };
  }

  const resend = getResendClient();
  if (!resend) {
    console.warn(
      `[Mailer Service] RESEND_API_KEY is not configured. Resource delivery email prepared for ${recipient} but delivery skipped.`
    );
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "skipped",
      errorMessage: "RESEND_API_KEY is not configured on the server.",
      metadata: {
        resourceTitle,
        resourceId: canonicalTokenResourceId,
        amount,
        hasSignedGuestDownloadLink: Boolean(
          generatedGuestToken && emailHtml.includes("resourceAccessToken=")
        )
      }
    });
    return { success: true, skipped: true, reason: "PROVIDER_NOT_CONFIGURED" };
  }

  try {
    const { data, error } = await resend.emails.send({
      from: getSenderEmail(),
      to: [recipient],
      subject: `Receipt & Access Link: ${resourceTitle} — DigitalMUID Toolkit`,
      html: emailHtml,
      attachments
    });

    if (error) {
      const classified = classifyEmailDeliveryFailure(error);
      console.error("[Mailer Service] Resend API rejected resource email:", error);
      const logRes = await recordEmailLog({
        paymentId,
        orderId,
        recipientEmail: recipient,
        templateType,
        status: "failed",
        errorMessage: error.message || JSON.stringify(error),
        metadata: {
          resourceTitle,
          amount,
          retryable: classified.retryable,
          failureClass: classified.failureClass,
          requiresManualRecovery: !classified.retryable,
          errorCode: classified.errorCode
        }
      });
      return {
        success: false,
        retryable: classified.retryable,
        permanentFailure: !classified.retryable,
        recoveryRecorded: Boolean(logRes?.recorded),
        code: classified.errorCode,
        error: error.message
      };
    }

    console.log(`[Mailer Service] Resource delivery email successfully dispatched to ${recipient} (id: ${data?.id})`);
    await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "sent",
      providerMessageId: data?.id,
      metadata: { resourceTitle, amount, currency }
    });

    return { success: true, messageId: data?.id };
  } catch (err) {
    const classified = classifyEmailDeliveryFailure(err);
    console.error("[Mailer Service] Unexpected exception sending resource email:", err);
    const logRes = await recordEmailLog({
      paymentId,
      orderId,
      recipientEmail: recipient,
      templateType,
      status: "failed",
      errorMessage: err?.message || "Unexpected exception during send.",
      metadata: {
        resourceTitle,
        retryable: classified.retryable,
        failureClass: classified.failureClass,
        requiresManualRecovery: !classified.retryable,
        errorCode: classified.errorCode
      }
    });
      return {
        success: false,
        retryable: classified.retryable,
        permanentFailure: !classified.retryable,
        recoveryRecorded: Boolean(logRes?.recorded),
        code: classified.errorCode,
        error: err?.message
      };
    }
  } finally {
    releaseEmailDispatchClaim(paymentId, templateType);
  }
}

/**
 * Dispatches a Free Resource Lead Magnet Confirmation Email.
 *
 * @param {object} params
 * @param {string} params.to - Recipient email address
 * @param {string} [params.customerName] - Recipient name
 * @param {string} params.resourceTitle - Title of the resource unlocked
 * @param {string} [params.downloadUrl] - Direct download / thank you link
 * @param {string} [params.leadId] - Lead ID
 * @returns {Promise<{ success: boolean, skipped?: boolean, messageId?: string, error?: string }>}
 */
export async function sendFreeResourceLeadEmail({
  to,
  customerName = "Professional Colleague",
  resourceTitle,
  downloadUrl = null,
  leadId = ""
}) {
  const templateType = "free_resource_lead";
  const recipient = (to || "").trim();

  if (!recipient || !recipient.includes("@")) {
    console.warn(`[Mailer Service] Skipped free resource email: Invalid recipient address "${recipient}".`);
    return { success: false, error: "Invalid recipient email address." };
  }

  let appBaseUrl;
  try {
    appBaseUrl = resolveAppBaseUrl(process.env);
  } catch (urlErr) {
    return {
      success: false,
      code: "STAGING_EMAIL_ISOLATION_FAILED",
      error: urlErr?.message || "Invalid staging APP_URL configuration."
    };
  }
  const rawDownloadUrl = typeof downloadUrl === "string" ? downloadUrl.trim() : "";
  const effectiveDownloadUrl = rawDownloadUrl
    ? (rawDownloadUrl.startsWith("/") ? `${appBaseUrl}${rawDownloadUrl}` : rawDownloadUrl)
    : `${appBaseUrl}/resources`;

  const emailHtml = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Your Free Resource Access Link</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; padding: 32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
          <tr>
            <td style="background-color: #0b132b; padding: 32px; text-align: left; border-bottom: 3px solid #ff6b00;">
              <span style="color: #ffffff; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">DIGITAL<span style="color: #ff6b00;">MUID</span></span>
              <p style="margin: 4px 0 0 0; color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: 1px;">Powered by MK Digitalverse</p>
            </td>
          </tr>
          <tr>
            <td style="padding: 36px 32px;">
              <div style="display: inline-block; padding: 4px 12px; background-color: #eff6ff; border: 1px solid #bfdbfe; border-radius: 9999px; color: #1d4ed8; font-size: 12px; font-weight: 700; text-transform: uppercase; margin-bottom: 16px;">
                Toolkit Unlocked · Direct Access
              </div>
              <h1 style="margin: 0 0 16px 0; font-size: 24px; font-weight: 800; color: #0f172a; line-height: 1.3;">
                Here is your toolkit, ${customerName}!
              </h1>
              <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 1.6; color: #475569;">
                Thank you for requesting <strong>${resourceTitle}</strong>. Your instant access link is ready below.
              </p>
              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 28px;">
                <tr>
                  <td align="center">
                    <a href="${effectiveDownloadUrl}" style="display: inline-block; background-color: #ff6b00; color: #ffffff; font-size: 15px; font-weight: 700; text-decoration: none; padding: 14px 32px; border-radius: 10px; box-shadow: 0 4px 6px -1px rgba(255, 107, 0, 0.3);">
                      DOWNLOAD YOUR TOOLKIT NOW &rarr;
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin: 0; font-size: 13px; color: #64748b; line-height: 1.6;">
                If you have any questions or need custom advisory, reply to this email or reach us at <a href="mailto:support@digitalmuid.in" style="color: #ff6b00; text-decoration: none; font-weight: 600;">support@digitalmuid.in</a>.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background-color: #f1f5f9; padding: 20px 32px; text-align: center; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0;">
              &copy; ${new Date().getFullYear()} DigitalMUID &bull; Powered by MK Digitalverse &bull; All rights reserved.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const subject = `Your Toolkit: ${resourceTitle} — DigitalMuid Support`;
  if (isStagingEmailIsolationRequired(process.env)) {
    const sinkRes = captureEmailInStagingSink({
      from: getSenderEmail(),
      to: [recipient],
      subject,
      html: emailHtml,
      attachments: [],
      templateType,
      paymentId: leadId || `lead_${Date.now()}`,
      orderId: "free_lead"
    });
    if (!sinkRes.captured) {
      await recordEmailLog({
        paymentId: leadId || `lead_${Date.now()}`,
        orderId: "free_lead",
        recipientEmail: recipient,
        templateType,
        status: "failed",
        provider: "staging_sink",
        errorMessage: sinkRes.error,
        metadata: { resourceTitle, leadId, errorCode: sinkRes.code }
      });
      return { success: false, code: sinkRes.code, error: sinkRes.error };
    }
    await recordEmailLog({
      paymentId: leadId || `lead_${Date.now()}`,
      orderId: "free_lead",
      recipientEmail: recipient,
      templateType,
      status: "sent",
      provider: "staging_sink",
      providerMessageId: sinkRes.record.id,
      metadata: { resourceTitle, leadId }
    });
    return {
      success: true,
      messageId: sinkRes.record.id,
      provider: "staging_sink",
      capturedInStagingSink: true
    };
  }

  const resend = getResendClient();
  if (!resend) {
    console.warn(
      `[Mailer Service] RESEND_API_KEY is not configured or gated. Free resource email prepared for ${recipient} but delivery skipped.`
    );
    await recordEmailLog({
      paymentId: leadId || `lead_${Date.now()}`,
      orderId: "free_lead",
      recipientEmail: recipient,
      templateType,
      status: "skipped",
      errorMessage: "RESEND_API_KEY is not configured or in development guard.",
      metadata: { resourceTitle, leadId }
    });
    return { success: true, skipped: true, reason: "PROVIDER_NOT_CONFIGURED" };
  }

  try {
    const { data, error } = await resend.emails.send({
      from: getSenderEmail(),
      to: [recipient],
      subject,
      html: emailHtml
    });

    if (error) {
      console.error("[Mailer Service] Resend rejected free resource email:", error);
      return { success: false, error: error.message };
    }

    await recordEmailLog({
      paymentId: leadId || `lead_${Date.now()}`,
      orderId: "free_lead",
      recipientEmail: recipient,
      templateType,
      status: "sent",
      providerMessageId: data?.id,
      metadata: { resourceTitle, leadId }
    });

    return { success: true, messageId: data?.id };
  } catch (err) {
    console.error("[Mailer Service] Unexpected exception sending free resource email:", err);
    return { success: false, error: err?.message };
  }
}

/**
 * Dispatches a Web Project Enquiry Confirmation Email.
 *
 * @param {object} params
 * @param {string} params.to - Recipient email
 * @param {string} [params.customerName] - Recipient name
 * @param {string} [params.projectType] - Type of project
 * @param {string} [params.businessName] - Client business name
 * @param {string} params.referenceId - Tracking reference code
 * @returns {Promise<{ success: boolean, skipped?: boolean, messageId?: string, error?: string }>}
 */
export async function sendWebEnquiryConfirmationEmail({
  to,
  customerName = "Valued Client",
  projectType = "Website & Digital Platform",
  businessName = "Your Project",
  referenceId
}) {
  const templateType = "web_enquiry_confirmation";
  const recipient = (to || "").trim();

  if (!recipient || !recipient.includes("@")) {
    console.warn(`[Mailer Service] Skipped web enquiry email: Invalid recipient address "${recipient}".`);
    return { success: false, error: "Invalid recipient email address." };
  }

  const emailHtml = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>We Received Your Website Project Enquiry</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; padding: 32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
          <tr>
            <td style="background-color: #0b132b; padding: 32px; text-align: left; border-bottom: 3px solid #ff6b00;">
              <span style="color: #ffffff; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">DIGITAL<span style="color: #ff6b00;">MUID</span></span>
              <p style="margin: 4px 0 0 0; color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: 1px;">Web Development & Performance Engineering</p>
            </td>
          </tr>
          <tr>
            <td style="padding: 36px 32px;">
              <div style="display: inline-block; padding: 4px 12px; background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 9999px; color: #047857; font-size: 12px; font-weight: 700; text-transform: uppercase; margin-bottom: 16px;">
                Enquiry Received · Reference: ${referenceId}
              </div>
              <h1 style="margin: 0 0 16px 0; font-size: 24px; font-weight: 800; color: #0f172a; line-height: 1.3;">
                Thank you, ${customerName}!
              </h1>
              <p style="margin: 0 0 20px 0; font-size: 15px; line-height: 1.6; color: #475569;">
                We have received your project enquiry for <strong>${businessName}</strong> (${projectType}). Our engineering and strategy team is reviewing your requirements and will reach out within 24 business hours.
              </p>
              <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; margin-bottom: 24px; padding: 16px;">
                <tr>
                  <td style="padding: 6px 12px; font-size: 13px; color: #64748b;">Project Scope:</td>
                  <td style="padding: 6px 12px; font-size: 13px; font-weight: 700; color: #0f172a; text-align: right;">${projectType}</td>
                </tr>
                <tr>
                  <td style="padding: 6px 12px; font-size: 13px; color: #64748b;">Business:</td>
                  <td style="padding: 6px 12px; font-size: 13px; font-weight: 700; color: #0f172a; text-align: right;">${businessName}</td>
                </tr>
                <tr>
                  <td style="padding: 6px 12px; font-size: 13px; color: #64748b;">Tracking Reference:</td>
                  <td style="padding: 6px 12px; font-size: 12px; font-family: monospace; font-weight: 700; color: #ff6b00; text-align: right;">${referenceId}</td>
                </tr>
              </table>
              <p style="margin: 0; font-size: 13px; color: #64748b; line-height: 1.6;">
                If you have immediate questions or want to provide additional specification files, reply directly to this email or write to <a href="mailto:support@digitalmuid.in" style="color: #ff6b00; text-decoration: none; font-weight: 600;">support@digitalmuid.in</a>.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background-color: #f1f5f9; padding: 20px 32px; text-align: center; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0;">
              &copy; ${new Date().getFullYear()} DigitalMUID &bull; Powered by MK Digitalverse &bull; All rights reserved.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const subject = `Project Enquiry Received: ${referenceId} — DigitalMuid Support`;
  if (isStagingEmailIsolationRequired(process.env)) {
    const sinkRes = captureEmailInStagingSink({
      from: getSenderEmail(),
      to: [recipient],
      subject,
      html: emailHtml,
      attachments: [],
      templateType,
      paymentId: referenceId || `enquiry_${Date.now()}`,
      orderId: referenceId || "web_enquiry"
    });
    if (!sinkRes.captured) {
      await recordEmailLog({
        paymentId: referenceId || `enquiry_${Date.now()}`,
        orderId: referenceId || "web_enquiry",
        recipientEmail: recipient,
        templateType,
        status: "failed",
        provider: "staging_sink",
        errorMessage: sinkRes.error,
        metadata: { projectType, businessName, referenceId, errorCode: sinkRes.code }
      });
      return { success: false, code: sinkRes.code, error: sinkRes.error };
    }
    await recordEmailLog({
      paymentId: referenceId || `enquiry_${Date.now()}`,
      orderId: referenceId || "web_enquiry",
      recipientEmail: recipient,
      templateType,
      status: "sent",
      provider: "staging_sink",
      providerMessageId: sinkRes.record.id,
      metadata: { projectType, businessName, referenceId }
    });
    return {
      success: true,
      messageId: sinkRes.record.id,
      provider: "staging_sink",
      capturedInStagingSink: true
    };
  }

  const resend = getResendClient();
  if (!resend) {
    console.warn(
      `[Mailer Service] RESEND_API_KEY is not configured or gated. Web enquiry confirmation skipped for ${recipient}.`
    );
    await recordEmailLog({
      paymentId: referenceId || `enquiry_${Date.now()}`,
      orderId: referenceId || "web_enquiry",
      recipientEmail: recipient,
      templateType,
      status: "skipped",
      errorMessage: "RESEND_API_KEY is not configured or in development guard.",
      metadata: { projectType, businessName, referenceId }
    });
    return { success: true, skipped: true, reason: "PROVIDER_NOT_CONFIGURED" };
  }

  try {
    const { data, error } = await resend.emails.send({
      from: getSenderEmail(),
      to: [recipient],
      subject,
      html: emailHtml
    });

    if (error) {
      console.error("[Mailer Service] Resend rejected web enquiry email:", error);
      return { success: false, error: error.message };
    }

    await recordEmailLog({
      paymentId: referenceId,
      orderId: referenceId,
      recipientEmail: recipient,
      templateType,
      status: "sent",
      providerMessageId: data?.id,
      metadata: { projectType, businessName, referenceId }
    });

    return { success: true, messageId: data?.id };
  } catch (err) {
    console.error("[Mailer Service] Unexpected exception sending web enquiry email:", err);
    return { success: false, error: err?.message };
  }
}

/**
 * Dispatches an Account Welcome Registration Email.
 *
 * @param {object} params
 * @param {string} params.to - New user email
 * @param {string} [params.customerName] - User display name
 * @param {string} [params.loginUrl] - Portal login URL
 * @returns {Promise<{ success: boolean, skipped?: boolean, messageId?: string, error?: string }>}
 */
export async function sendWelcomeRegistrationEmail({
  to,
  customerName = "Member",
  loginUrl = null
}) {
  const templateType = "welcome_registration";
  const recipient = (to || "").trim();

  if (!recipient || !recipient.includes("@")) {
    console.warn(`[Mailer Service] Skipped welcome email: Invalid recipient address "${recipient}".`);
    return { success: false, error: "Invalid recipient email address." };
  }

  const trackingKey = `welcome_${recipient.toLowerCase()}`;

  // Atomic Idempotency & In-Flight Lease Claim: prevent duplicate welcome emails
  const claim = await acquireEmailDispatchClaim(trackingKey, templateType, {
    recipientEmail: recipient
  });
  if (!claim.acquired) {
    console.log(`[Mailer Service] Deduplicated: Welcome email already sent or in flight to ${recipient}.`);
    return { success: true, skipped: true, reason: claim.reason || "ALREADY_SENT" };
  }

  try {
  let appBaseUrl;
  try {
    appBaseUrl = resolveAppBaseUrl(process.env);
  } catch (urlErr) {
    return {
      success: false,
      code: "STAGING_EMAIL_ISOLATION_FAILED",
      error: urlErr?.message || "Invalid staging APP_URL configuration."
    };
  }
  const effectiveLoginUrl = loginUrl || `${appBaseUrl}/login`;

  const emailHtml = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Welcome to DigitalMUID</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; padding: 32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
          <tr>
            <td style="background-color: #0b132b; padding: 32px; text-align: left; border-bottom: 3px solid #ff6b00;">
              <span style="color: #ffffff; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">DIGITAL<span style="color: #ff6b00;">MUID</span></span>
              <p style="margin: 4px 0 0 0; color: #94a3b8; font-size: 12px; text-transform: uppercase; letter-spacing: 1px;">Powered by MK Digitalverse</p>
            </td>
          </tr>
          <tr>
            <td style="padding: 36px 32px;">
              <h1 style="margin: 0 0 16px 0; font-size: 24px; font-weight: 800; color: #0f172a; line-height: 1.3;">
                Welcome to DigitalMUID, ${customerName}!
              </h1>
              <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 1.6; color: #475569;">
                Your account is ready. Access the academy, track your course progress, explore toolkits, and manage your advisory appointments all from your unified dashboard.
              </p>
              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 28px;">
                <tr>
                  <td align="center">
                    <a href="${effectiveLoginUrl}" style="display: inline-block; background-color: #0b132b; color: #ffffff; font-size: 15px; font-weight: 700; text-decoration: none; padding: 14px 32px; border-radius: 10px;">
                      GO TO YOUR DASHBOARD &rarr;
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin: 0; font-size: 13px; color: #64748b; line-height: 1.6;">
                Need help? Contact our support team any time at <a href="mailto:support@digitalmuid.in" style="color: #ff6b00; text-decoration: none; font-weight: 600;">support@digitalmuid.in</a>.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background-color: #f1f5f9; padding: 20px 32px; text-align: center; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0;">
              &copy; ${new Date().getFullYear()} DigitalMUID &bull; Powered by MK Digitalverse &bull; All rights reserved.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const subject = `Welcome to DigitalMUID — DigitalMuid Support`;
  if (isStagingEmailIsolationRequired(process.env)) {
    const sinkRes = captureEmailInStagingSink({
      from: getSenderEmail(),
      to: [recipient],
      subject,
      html: emailHtml,
      attachments: [],
      templateType,
      paymentId: trackingKey,
      orderId: null
    });
    if (!sinkRes.captured) {
      await recordEmailLog({
        paymentId: trackingKey,
        recipientEmail: recipient,
        templateType,
        status: "failed",
        provider: "staging_sink",
        errorMessage: sinkRes.error,
        metadata: { customerName, errorCode: sinkRes.code }
      });
      return { success: false, code: sinkRes.code, error: sinkRes.error };
    }
    await recordEmailLog({
      paymentId: trackingKey,
      recipientEmail: recipient,
      templateType,
      status: "sent",
      provider: "staging_sink",
      providerMessageId: sinkRes.record.id,
      metadata: { customerName }
    });
    return {
      success: true,
      messageId: sinkRes.record.id,
      provider: "staging_sink",
      capturedInStagingSink: true
    };
  }

  const resend = getResendClient();
  if (!resend) {
    console.warn(
      `[Mailer Service] RESEND_API_KEY is not configured or gated. Welcome email skipped for ${recipient}.`
    );
    await recordEmailLog({
      paymentId: trackingKey,
      recipientEmail: recipient,
      templateType,
      status: "skipped",
      errorMessage: "RESEND_API_KEY is not configured or gated on the server.",
      metadata: { customerName }
    });
    return { success: true, skipped: true, reason: "PROVIDER_NOT_CONFIGURED" };
  }

  try {
    const { data, error } = await resend.emails.send({
      from: getSenderEmail(),
      to: [recipient],
      subject,
      html: emailHtml
    });

    if (error) {
      console.error("[Mailer Service] Resend rejected welcome email:", error);
      await recordEmailLog({
        paymentId: trackingKey,
        recipientEmail: recipient,
        templateType,
        status: "failed",
        errorMessage: error.message || JSON.stringify(error),
        metadata: { customerName }
      });
      return { success: false, error: error.message };
    }

    console.log(`[Mailer Service] Welcome registration email dispatched to ${recipient} (id: ${data?.id})`);
    await recordEmailLog({
      paymentId: trackingKey,
      recipientEmail: recipient,
      templateType,
      status: "sent",
      providerMessageId: data?.id,
      metadata: { customerName }
    });

    return { success: true, messageId: data?.id };
  } catch (err) {
    console.error("[Mailer Service] Unexpected exception sending welcome email:", err);
    await recordEmailLog({
      paymentId: trackingKey,
      recipientEmail: recipient,
      templateType,
      status: "failed",
      errorMessage: err?.message || "Unexpected exception during send.",
      metadata: { customerName }
    });
      return { success: false, error: err?.message };
    }
  } finally {
    releaseEmailDispatchClaim(trackingKey, templateType);
  }
}

/**
 * Dispatches an admin notification email for high-intent leads, contact enquiries,
 * web project / growth audit submissions, and checkout initiations.
 * In staging, local, and test environments, strictly routes to the staging email sink.
 */
export async function sendAdminLeadNotificationEmail({
  leadId,
  name,
  email,
  phone = "",
  source = "Website Lead",
  interest = "General Inquiry",
  notes = "",
  amount = 0,
  attribution = {}
} = {}) {
  const adminRecipient = String(process.env.ADMIN_NOTIFICATION_EMAIL || "support@digitalmuid.in")
    .trim()
    .toLowerCase();
  const templateType = "admin_lead_notification";
  const trackingKey = `lead_notify_${leadId || Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const cleanName = escapeHtml(name || "Anonymous Visitor");
  const cleanEmail = escapeHtml(email || "Not provided");
  const cleanPhone = escapeHtml(phone || "Not provided");
  const cleanSource = escapeHtml(source || "Website Lead");
  const cleanInterest = escapeHtml(interest || "General Inquiry");
  const cleanNotes = escapeHtml(notes || "None");
  const cleanAmount = Number(amount) > 0 ? `₹${Number(amount).toFixed(2)}` : "N/A";
  const utmSummary = [
    attribution?.utm_source ? `utm_source=${escapeHtml(attribution.utm_source)}` : null,
    attribution?.utm_medium ? `utm_medium=${escapeHtml(attribution.utm_medium)}` : null,
    attribution?.utm_campaign ? `utm_campaign=${escapeHtml(attribution.utm_campaign)}` : null,
    attribution?.landing_page ? `landing_page=${escapeHtml(attribution.landing_page)}` : null
  ]
    .filter(Boolean)
    .join(" | ") || "Direct / Organic";

  const subject = `[High-Intent Lead] ${source}: ${name || email} (${interest})`;
  const emailHtml = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; padding: 24px;">
  <h2 style="margin-top: 0; color: #047857;">New Lead Captured — DigitalMUID CRM</h2>
  <table cellpadding="8" cellspacing="0" style="border-collapse: collapse; border: 1px solid #cbd5e1; width: 100%; max-width: 600px;">
    <tr><td style="font-weight: 700; background: #f8fafc;">Lead ID</td><td>${escapeHtml(leadId || trackingKey)}</td></tr>
    <tr><td style="font-weight: 700; background: #f8fafc;">Source</td><td>${cleanSource}</td></tr>
    <tr><td style="font-weight: 700; background: #f8fafc;">Name</td><td>${cleanName}</td></tr>
    <tr><td style="font-weight: 700; background: #f8fafc;">Email</td><td>${cleanEmail}</td></tr>
    <tr><td style="font-weight: 700; background: #f8fafc;">Phone</td><td>${cleanPhone}</td></tr>
    <tr><td style="font-weight: 700; background: #f8fafc;">Interest / Offer</td><td>${cleanInterest}</td></tr>
    <tr><td style="font-weight: 700; background: #f8fafc;">Estimated Value</td><td>${cleanAmount}</td></tr>
    <tr><td style="font-weight: 700; background: #f8fafc;">Attribution</td><td>${utmSummary}</td></tr>
    <tr><td style="font-weight: 700; background: #f8fafc;">Notes</td><td>${cleanNotes}</td></tr>
  </table>
</body>
</html>`;

  // Always use the staging email sink when staging email isolation is active or when Resend is not in live production
  if (isStagingEmailIsolationRequired(process.env) || process.env.NODE_ENV !== "production") {
    const sinkRes = captureEmailInStagingSink({
      from: getSenderEmail(),
      to: [adminRecipient],
      subject,
      html: emailHtml,
      attachments: [],
      templateType,
      paymentId: trackingKey,
      orderId: leadId || null
    });
    if (!sinkRes.captured) {
      return { success: false, code: sinkRes.code, error: sinkRes.error };
    }
    await recordEmailLog({
      paymentId: trackingKey,
      orderId: leadId || null,
      recipientEmail: adminRecipient,
      templateType,
      status: "sent",
      provider: "staging_sink",
      providerMessageId: sinkRes.record.id,
      metadata: { source, interest, leadEmail: email, attribution }
    });
    return {
      success: true,
      messageId: sinkRes.record.id,
      provider: "staging_sink",
      capturedInStagingSink: true
    };
  }

  const resend = getResendClient();
  if (!resend) {
    return { success: true, skipped: true, reason: "PROVIDER_NOT_CONFIGURED" };
  }

  try {
    const { data, error } = await resend.emails.send({
      from: getSenderEmail(),
      to: [adminRecipient],
      subject,
      html: emailHtml
    });
    if (error) {
      return { success: false, error: error.message || String(error) };
    }
    return { success: true, messageId: data?.id };
  } catch (err) {
    return { success: false, error: err?.message || String(err) };
  }
}

function resolvePaymentRetryUrl({ appBaseUrl, itemType = "course", itemSlug = "", itemId = "" }) {
  const cleanType = String(itemType || "").trim().toLowerCase();
  const cleanSlug = String(itemSlug || "").trim();
  const cleanId = String(itemId || "").trim();

  if (cleanType === "consultation") {
    return `${appBaseUrl}/business-growth-consultation`;
  }
  if (cleanType === "resource") {
    if (
      cleanId === RESOURCE_BUNDLE_ID ||
      cleanId === RESOURCE_BUNDLE_SLUG ||
      cleanSlug === RESOURCE_BUNDLE_SLUG
    ) {
      return `${appBaseUrl}/resources/bundle/${RESOURCE_BUNDLE_SLUG}`;
    }
    if (cleanSlug) {
      return `${appBaseUrl}/resources/${encodeURIComponent(cleanSlug)}`;
    }
    return `${appBaseUrl}/resources`;
  }
  if (cleanSlug) {
    return `${appBaseUrl}/learn/${encodeURIComponent(cleanSlug)}`;
  }
  return `${appBaseUrl}/learn`;
}

function formatInrAmountForEmail(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return null;
  const hasDecimals = Math.abs(num - Math.round(num)) > 1e-6;
  return num.toLocaleString("en-IN", {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: 2
  });
}

/**
 * Builds branded HTML for a failed payment notification email.
 * Never embeds sensitive gateway secrets or unverified preview URLs.
 */
export function buildPaymentFailedEmailHtml({
  customerName = "Valued Customer",
  itemTitle = "DigitalMuid Program",
  itemType = "course",
  itemSlug = "",
  itemId = "",
  amount = null,
  currency = "INR",
  orderId = "",
  paymentId = "",
  failureReason = ""
} = {}) {
  const appBaseUrl = resolveAppBaseUrl(process.env);
  const retryUrl = resolvePaymentRetryUrl({ appBaseUrl, itemType, itemSlug, itemId });
  const cleanName = escapeHtml(String(customerName || "").trim() || "Valued Customer");
  const cleanTitle = escapeHtml(String(itemTitle || "").trim() || "DigitalMuid Program");
  const cleanCurrency = escapeHtml(String(currency || "INR").trim().toUpperCase() || "INR");
  const cleanOrderId = escapeHtml(String(orderId || "").trim());
  const cleanPaymentId = escapeHtml(String(paymentId || "").trim());
  const formattedAmount = formatInrAmountForEmail(amount);
  const rawReason = String(failureReason || "").trim();
  const cleanReason = rawReason
    ? escapeHtml(rawReason.replace(/[\r\n]+/g, " ").slice(0, 220))
    : "The transaction was declined or interrupted before capture by your payment provider.";

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Payment Unsuccessful — Action Required</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; padding: 32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
          <!-- Header -->
          <tr>
            <td style="background-color: #0b132b; padding: 28px 32px; text-align: left; border-bottom: 3px solid #ff6b00;">
              <table cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="vertical-align: middle; padding-right: 10px;">
                    <span style="display: inline-block; width: 28px; height: 28px; line-height: 28px; text-align: center; border-radius: 7px; background-color: #ff6b00; color: #ffffff; font-size: 14px; font-weight: 800; font-family: Arial, sans-serif;">DM</span>
                  </td>
                  <td style="vertical-align: middle;">
                    <span style="color: #ffffff; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">DIGITAL<span style="color: #ff6b00;">MUID</span></span>
                  </td>
                </tr>
              </table>
              <p style="margin: 6px 0 0 0; color: #94a3b8; font-size: 11px; text-transform: uppercase; letter-spacing: 1px;">Powered by MK Digitalverse</p>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding: 36px 32px;">
              <div style="display: inline-block; padding: 4px 12px; background-color: #fef2f2; border: 1px solid #fecaca; border-radius: 9999px; color: #b91c1c; font-size: 12px; font-weight: 700; text-transform: uppercase; margin-bottom: 16px;">
                Payment Failed · Action Required
              </div>
              <h1 style="margin: 0 0 16px 0; font-size: 23px; font-weight: 800; color: #0f172a; line-height: 1.3;">
                Your payment could not be completed, ${cleanName}
              </h1>
              <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 1.6; color: #475569;">
                We received notice that your recent payment attempt for <strong>${cleanTitle}</strong> was unsuccessful. Your enrollment or access has not been activated yet, and no payment was captured by DigitalMuid.
              </p>

              <!-- Failure Summary Card -->
              <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; margin-bottom: 24px; padding: 16px;">
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Item:</td>
                  <td style="padding: 8px 12px; font-size: 13px; font-weight: 700; color: #0f172a; text-align: right;">${cleanTitle}</td>
                </tr>
                ${formattedAmount ? `
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Attempted Amount:</td>
                  <td style="padding: 8px 12px; font-size: 14px; font-weight: 800; color: #0f172a; text-align: right;">₹${formattedAmount} ${cleanCurrency}</td>
                </tr>
                ` : ""}
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Payment Status:</td>
                  <td style="padding: 8px 12px; font-size: 13px; font-weight: 700; color: #b91c1c; text-align: right;">Failed (Not Captured)</td>
                </tr>
                ${cleanPaymentId ? `
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Payment Reference:</td>
                  <td style="padding: 8px 12px; font-size: 12px; font-family: monospace; color: #334155; text-align: right;">${cleanPaymentId}</td>
                </tr>
                ` : ""}
                ${cleanOrderId ? `
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b;">Order Reference:</td>
                  <td style="padding: 8px 12px; font-size: 12px; font-family: monospace; color: #334155; text-align: right;">${cleanOrderId}</td>
                </tr>
                ` : ""}
                <tr>
                  <td style="padding: 8px 12px; font-size: 13px; color: #64748b; vertical-align: top;">Reason:</td>
                  <td style="padding: 8px 12px; font-size: 13px; color: #475569; text-align: right;">${cleanReason}</td>
                </tr>
              </table>

              <!-- Retry Payment CTA -->
              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 24px;">
                <tr>
                  <td align="center">
                    <a href="${retryUrl}" style="display: inline-block; padding: 14px 32px; background-color: #ff6b00; color: #ffffff; text-decoration: none; font-size: 15px; font-weight: 700; border-radius: 10px; box-shadow: 0 4px 6px -1px rgba(255,107,0,0.3);">
                      Retry Payment Safely &rarr;
                    </a>
                  </td>
                </tr>
              </table>

              <div style="background-color: #f1f5f9; border-radius: 8px; padding: 14px 16px; font-size: 13px; color: #475569; line-height: 1.55;">
                <strong>What happens if funds were debited?</strong><br />
                If an amount was temporarily debited by your bank or UPI app during this failed attempt, it is automatically reversed by your payment provider within 5–7 business days.
              </div>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="background-color: #f8fafc; padding: 24px 32px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; line-height: 1.5;">
              <p style="margin: 0 0 6px 0;">Need assistance completing your payment? Reply to this email or contact <a href="mailto:support@digitalmuid.in" style="color: #ff6b00; text-decoration: none;">support@digitalmuid.in</a> / +91 93358 17155.</p>
              <p style="margin: 0;">&copy; ${new Date().getFullYear()} DigitalMUID (Powered by MK Digitalverse). All rights reserved.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;
}

/**
 * Dispatches an idempotent, branded Payment Failed Notification Email
 * when Razorpay delivers a cryptographically verified `payment.failed` webhook.
 *
 * @param {object} params
 * @returns {Promise<{ success: boolean, skipped?: boolean, duplicatePrevented?: boolean, messageId?: string, error?: string, code?: string }>}
 */
export async function sendPaymentFailedEmail({
  to,
  customerName = "Valued Customer",
  itemTitle = "DigitalMuid Program",
  itemType = "course",
  itemSlug = "",
  itemId = "",
  amount = null,
  currency = "INR",
  orderId = "",
  paymentId = "",
  failureReason = ""
} = {}) {
  const templateType = "payment_failed";
  const recipient = String(to || "").trim().toLowerCase();
  const cleanPaymentId = String(paymentId || "").trim();
  const cleanOrderId = String(orderId || "").trim();
  const dedupKey = cleanPaymentId || (cleanOrderId ? `failed_${cleanOrderId}` : "");

  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    console.warn(`[Mailer Service] Skipped failed-payment email: Invalid recipient address "${recipient}".`);
    return {
      success: false,
      skipped: true,
      retryable: false,
      permanentFailure: true,
      code: "INVALID_RECIPIENT_EMAIL",
      error: "Recipient email is missing or malformed."
    };
  }

  if (!dedupKey) {
    return {
      success: false,
      skipped: true,
      retryable: false,
      permanentFailure: true,
      code: "MISSING_PAYMENT_REFERENCE",
      error: "Payment or order identifier is required for failed-payment notification."
    };
  }

  const claim = await acquireEmailDispatchClaim(dedupKey, templateType, {
    orderId: cleanOrderId || null,
    recipientEmail: recipient,
    failClosedOnDbError: true
  });
  if (!claim.acquired) {
    if (claim.retryable) {
      console.warn(
        `[Mailer Service] Deferred failed-payment email for ${dedupKey}: ${claim.reason} (${claim.error || "DB unavailable"})`
      );
      return {
        success: false,
        retryable: true,
        code: claim.reason || "DEDUP_STORE_UNAVAILABLE",
        error: claim.error || "Email deduplication store temporarily unavailable."
      };
    }
    console.log(
      `[Mailer Service] Deduplicated: Payment failed email already sent or in flight for ${dedupKey} (${claim.reason || "ALREADY_SENT"}).`
    );
    return {
      success: true,
      skipped: true,
      duplicatePrevented: true,
      reason: claim.reason || "ALREADY_SENT"
    };
  }

  try {
    let emailHtml;
    try {
      emailHtml = buildPaymentFailedEmailHtml({
        customerName,
        itemTitle,
        itemType,
        itemSlug,
        itemId,
        amount,
        currency,
        orderId: cleanOrderId,
        paymentId: cleanPaymentId,
        failureReason
      });
    } catch (urlErr) {
      const errMsg = urlErr?.message || "Invalid staging APP_URL configuration.";
      await recordEmailLog({
        paymentId: dedupKey,
        orderId: cleanOrderId || null,
        recipientEmail: recipient,
        templateType,
        status: "failed",
        provider: isStagingEmailIsolationRequired(process.env) ? "staging_sink" : "resend",
        errorMessage: errMsg,
        metadata: { itemTitle, amount, currency, errorCode: "STAGING_EMAIL_ISOLATION_FAILED" }
      });
      return {
        success: false,
        retryable: false,
        permanentFailure: true,
        code: "STAGING_EMAIL_ISOLATION_FAILED",
        error: errMsg
      };
    }

    const safeSubjectTitle = String(itemTitle || "DigitalMuid Order")
      .replace(/[\r\n]+/g, " ")
      .trim()
      .slice(0, 90);
    const subject = `Payment Failed for ${safeSubjectTitle} — Retry Safely`;

    if (isStagingEmailIsolationRequired(process.env)) {
      const sinkRes = captureEmailInStagingSink({
        from: getSenderEmail(),
        to: [recipient],
        subject,
        html: emailHtml,
        attachments: [],
        templateType,
        paymentId: dedupKey,
        orderId: cleanOrderId || null
      });
      if (!sinkRes.captured) {
        await recordEmailLog({
          paymentId: dedupKey,
          orderId: cleanOrderId || null,
          recipientEmail: recipient,
          templateType,
          status: "failed",
          provider: "staging_sink",
          errorMessage: sinkRes.error,
          metadata: { itemTitle, itemType, amount, currency, errorCode: sinkRes.code }
        });
        return {
          success: false,
          retryable: false,
          permanentFailure: true,
          code: sinkRes.code,
          error: sinkRes.error
        };
      }
      await recordEmailLog({
        paymentId: dedupKey,
        orderId: cleanOrderId || null,
        recipientEmail: recipient,
        templateType,
        status: "sent",
        provider: "staging_sink",
        providerMessageId: sinkRes.record.id,
        metadata: { itemTitle, itemType, amount, currency }
      });
      return {
        success: true,
        messageId: sinkRes.record.id,
        provider: "staging_sink",
        capturedInStagingSink: true
      };
    }

    const resend = getResendClient();
    if (!resend) {
      console.warn(
        `[Mailer Service] RESEND_API_KEY is not configured or gated. Failed-payment email skipped for ${recipient}.`
      );
      await recordEmailLog({
        paymentId: dedupKey,
        orderId: cleanOrderId || null,
        recipientEmail: recipient,
        templateType,
        status: "skipped",
        errorMessage: "RESEND_API_KEY is not configured or gated on the server.",
        metadata: { itemTitle, itemType, amount, currency }
      });
      return { success: true, skipped: true, reason: "PROVIDER_NOT_CONFIGURED" };
    }

    try {
      const { data, error } = await resend.emails.send({
        from: getSenderEmail(),
        to: [recipient],
        subject,
        html: emailHtml
      });

      if (error) {
        const classified = classifyEmailDeliveryFailure(error);
        console.error("[Mailer Service] Resend rejected failed-payment email:", error);
        await recordEmailLog({
          paymentId: dedupKey,
          orderId: cleanOrderId || null,
          recipientEmail: recipient,
          templateType,
          status: "failed",
          errorMessage: error.message || JSON.stringify(error),
          metadata: {
            itemTitle,
            itemType,
            amount,
            currency,
            retryable: classified.retryable,
            failureClass: classified.failureClass,
            errorCode: classified.errorCode
          }
        });
        return {
          success: false,
          retryable: classified.retryable,
          permanentFailure: !classified.retryable,
          code: classified.errorCode,
          error: error.message || "Failed to dispatch payment failure notification."
        };
      }

      console.log(
        `[Mailer Service] Failed-payment email dispatched to ${recipient} (id: ${data?.id}, payment: ${dedupKey})`
      );
      const sentLogRes = await recordEmailLog({
        paymentId: dedupKey,
        orderId: cleanOrderId || null,
        recipientEmail: recipient,
        templateType,
        status: "sent",
        providerMessageId: data?.id,
        metadata: { itemTitle, itemType, amount, currency }
      });
      if (sentLogRes && sentLogRes.recorded === false) {
        console.error(
          `[Mailer Service] CRITICAL: Failed-payment email dispatched (${data?.id}) for ${dedupKey}, but failed to persist 'sent' status to email_logs: ${sentLogRes.error || "unknown"}`
        );
      }
      return { success: true, messageId: data?.id };
    } catch (err) {
      const classified = classifyEmailDeliveryFailure(err);
      console.error("[Mailer Service] Unexpected exception sending failed-payment email:", err);
      await recordEmailLog({
        paymentId: dedupKey,
        orderId: cleanOrderId || null,
        recipientEmail: recipient,
        templateType,
        status: "failed",
        errorMessage: err?.message || "Unexpected exception during send.",
        metadata: {
          itemTitle,
          itemType,
          amount,
          currency,
          retryable: classified.retryable,
          failureClass: classified.failureClass,
          errorCode: classified.errorCode
        }
      });
      return {
        success: false,
        retryable: classified.retryable,
        permanentFailure: !classified.retryable,
        code: classified.errorCode,
        error: err?.message || "Unexpected exception during send."
      };
    }
  } finally {
    releaseEmailDispatchClaim(dedupKey, templateType);
  }
}


