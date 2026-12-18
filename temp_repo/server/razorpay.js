import Razorpay from "razorpay";
import crypto from "crypto";

/**
 * Cached singleton instance of the Razorpay client.
 */
let razorpayInstance = null;
let mockRazorpayClient = null;

export function setMockRazorpayClient(client) {
  mockRazorpayClient = client;
}

export function _resetRazorpayInstanceForTesting() {
  razorpayInstance = null;
  mockRazorpayClient = null;
}

/**
 * Detects whether the current execution context is an explicitly configured staging environment.
 * Automatically activates whenever STAGING_PG_ADAPTER=true, APP_ENV=staging (or contains staging),
 * STAGING=true, or ALLOW_STAGING_TEST_WRITES=true.
 * Cannot be bypassed merely by setting NODE_ENV=production.
 *
 * @param {Record<string, string|undefined>} env
 * @returns {boolean}
 */
export function isStagingEnvironment(env = process.env) {
  const appEnv = (env.APP_ENV || "").trim().toLowerCase();
  const stagingFlag = (env.STAGING || "").trim().toLowerCase();
  const allowStagingWrites = (env.ALLOW_STAGING_TEST_WRITES || "").trim().toLowerCase();
  const stagingPgAdapter = (env.STAGING_PG_ADAPTER || "").trim().toLowerCase();
  return (
    appEnv === "staging" ||
    appEnv.includes("staging") ||
    stagingFlag === "true" ||
    allowStagingWrites === "true" ||
    stagingPgAdapter === "true"
  );
}

/**
 * Validates Razorpay credentials specifically for staging environments.
 * Enforces test-only keys (rzp_test_*), presence of credentials, rejection of live/placeholder keys,
 * and consistency between frontend and backend key IDs. Never logs secret values.
 *
 * @param {Record<string, string|undefined>} env
 * @returns {{ valid: boolean, isStaging: boolean, reason?: string, message?: string }}
 */
export function validateStagingRazorpayConfig(env = process.env) {
  if (!isStagingEnvironment(env)) {
    return { valid: true, isStaging: false };
  }

  const backendKeyId = (env.RAZORPAY_KEY_ID || "").trim();
  const frontendKeyId = (env.VITE_RAZORPAY_KEY_ID || "").trim();
  const keySecret = (env.RAZORPAY_KEY_SECRET || "").trim();

  // In staging, server credentials must be provided
  if (!backendKeyId || !keySecret) {
    return {
      valid: false,
      isStaging: true,
      reason: "MISSING_STAGING_CREDENTIALS",
      message: "Staging Razorpay server credentials (RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET) are missing or empty."
    };
  }

  // Reject non-test keys (e.g. rzp_live_ or invalid prefixes)
  if (!backendKeyId.startsWith("rzp_test_") || backendKeyId.toLowerCase().includes("rzp_live_")) {
    return {
      valid: false,
      isStaging: true,
      reason: "NON_TEST_KEY_REJECTED",
      message: "Staging safety violation: RAZORPAY_KEY_ID does not start with 'rzp_test_'. Live credentials strictly rejected in staging."
    };
  }

  if (
    backendKeyId.length <= "rzp_test_".length ||
    backendKeyId.toLowerCase().includes("placeholder")
  ) {
    return {
      valid: false,
      isStaging: true,
      reason: "INVALID_STAGING_KEY",
      message: "Staging safety violation: RAZORPAY_KEY_ID is a placeholder or incomplete test key."
    };
  }

  if (
    keySecret.toLowerCase().includes("rzp_live_") ||
    keySecret.toLowerCase().includes("placeholder") ||
    keySecret.toLowerCase().includes("your_razorpay_key_secret")
  ) {
    return {
      valid: false,
      isStaging: true,
      reason: "INVALID_STAGING_SECRET",
      message: "Staging safety violation: RAZORPAY_KEY_SECRET is invalid or a placeholder value."
    };
  }

  // Frontend key ID must also be configured and start with rzp_test_
  if (!frontendKeyId) {
    return {
      valid: false,
      isStaging: true,
      reason: "MISSING_FRONTEND_KEY",
      message: "Staging safety violation: VITE_RAZORPAY_KEY_ID is missing."
    };
  }

  if (!frontendKeyId.startsWith("rzp_test_") || frontendKeyId.toLowerCase().includes("rzp_live_")) {
    return {
      valid: false,
      isStaging: true,
      reason: "NON_TEST_KEY_REJECTED",
      message: "Staging safety violation: VITE_RAZORPAY_KEY_ID does not start with 'rzp_test_'. Live credentials strictly rejected in staging."
    };
  }

  if (
    frontendKeyId.length <= "rzp_test_".length ||
    frontendKeyId.toLowerCase().includes("placeholder")
  ) {
    return {
      valid: false,
      isStaging: true,
      reason: "INVALID_STAGING_KEY",
      message: "Staging safety violation: VITE_RAZORPAY_KEY_ID is a placeholder or incomplete test key."
    };
  }

  // Frontend and backend keys must match consistently
  if (frontendKeyId !== backendKeyId) {
    return {
      valid: false,
      isStaging: true,
      reason: "MISMATCHED_KEY_IDS",
      message: "Staging safety violation: Mismatched frontend (VITE_RAZORPAY_KEY_ID) and backend (RAZORPAY_KEY_ID) Razorpay key IDs."
    };
  }

  return { valid: true, isStaging: true };
}

/**
 * Returns the public Razorpay Key ID if configured.
 * In staging, strictly enforces the test-only safeguard and key consistency.
 * @returns {string|null}
 */
export function getRazorpayKeyId() {
  if (isStagingEnvironment()) {
    const stagingCheck = validateStagingRazorpayConfig();
    if (!stagingCheck.valid) {
      console.error(`[Razorpay Staging Safeguard] ${stagingCheck.message}`);
      return null;
    }
    return process.env.VITE_RAZORPAY_KEY_ID?.trim() || process.env.RAZORPAY_KEY_ID?.trim() || null;
  }
  return process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || null;
}

/**
 * Checks whether Razorpay server credentials (key_id and key_secret) are configured.
 * In staging, returns false if credentials fail the test-only safeguard.
 * @returns {boolean}
 */
export function isRazorpayConfigured() {
  if (mockRazorpayClient) return true;
  if (isStagingEnvironment()) {
    const stagingCheck = validateStagingRazorpayConfig();
    if (!stagingCheck.valid) {
      return false;
    }
  }
  const keyId = (process.env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || "").trim();
  return Boolean(keyId && keySecret);
}

/**
 * Checks whether the Razorpay webhook secret is configured.
 * @returns {boolean}
 */
export function isWebhookConfigured() {
  return Boolean((process.env.RAZORPAY_WEBHOOK_SECRET || "").trim());
}

/**
 * Lazily retrieves or initializes the Razorpay SDK instance.
 * In staging, strictly rejects initialization if credentials fail the test-only safeguard.
 * Returns null if credentials are not configured, preventing startup crashes.
 * @returns {Razorpay|null}
 */
export function getRazorpayClient() {
  if (mockRazorpayClient) return mockRazorpayClient;

  if (isStagingEnvironment()) {
    const stagingCheck = validateStagingRazorpayConfig();
    if (!stagingCheck.valid) {
      console.error(`[Razorpay Staging Safeguard] Refusing to initialize Razorpay: ${stagingCheck.message}`);
      return null;
    }
  }

  const key_id = (process.env.RAZORPAY_KEY_ID || "").trim();
  const key_secret = (process.env.RAZORPAY_KEY_SECRET || "").trim();

  if (!key_id || !key_secret) {
    return null;
  }

  if (!razorpayInstance) {
    razorpayInstance = new Razorpay({
      key_id,
      key_secret,
    });
  }

  return razorpayInstance;
}

/**
 * Cryptographically verifies a Razorpay webhook signature against the raw request body.
 *
 * @param {string|Buffer} rawBody - The unparsed raw request body
 * @param {string} signature - The X-Razorpay-Signature header value
 * @returns {boolean}
 */
export function verifyWebhookSignature(rawBody, signature) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !signature || !rawBody) {
    return false;
  }

  try {
    const expectedSignature = crypto
      .createHmac("sha256", secret)
      .update(rawBody)
      .digest("hex");

    const sigBuffer = Buffer.from(signature, "utf8");
    const expBuffer = Buffer.from(expectedSignature, "utf8");

    if (sigBuffer.length !== expBuffer.length) {
      return false;
    }

    return crypto.timingSafeEqual(sigBuffer, expBuffer);
  } catch (err) {
    console.error("[Razorpay Security] Error verifying webhook signature:", err);
    return false;
  }
}

/**
 * Cryptographically verifies a Razorpay payment signature from client checkout.
 * In staging, fails closed if staging Razorpay configuration is invalid (e.g. live key configured).
 *
 * @param {string} orderId - The razorpay_order_id
 * @param {string} paymentId - The razorpay_payment_id
 * @param {string} signature - The razorpay_signature returned from checkout
 * @returns {boolean}
 */
export function verifyPaymentSignature(orderId, paymentId, signature) {
  if (!mockRazorpayClient && isStagingEnvironment()) {
    const stagingCheck = validateStagingRazorpayConfig();
    if (!stagingCheck.valid) {
      console.error(`[Razorpay Staging Safeguard] Refusing payment signature verification: ${stagingCheck.message}`);
      return false;
    }
  }

  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret || !orderId || !paymentId || !signature) {
    return false;
  }

  try {
    const payload = `${orderId}|${paymentId}`;
    const expectedSignature = crypto
      .createHmac("sha256", secret)
      .update(payload)
      .digest("hex");

    const sigBuffer = Buffer.from(signature, "utf8");
    const expBuffer = Buffer.from(expectedSignature, "utf8");

    if (sigBuffer.length !== expBuffer.length) {
      return false;
    }

    return crypto.timingSafeEqual(sigBuffer, expBuffer);
  } catch (err) {
    console.error("[Razorpay Security] Error verifying payment signature:", err);
    return false;
  }
}
