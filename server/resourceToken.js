import crypto from "crypto";

const BUNDLE_UUID = "2d50e5e3-711d-4461-a70d-0ed54dd29f17";
const BUNDLE_SLUG = "meta-ads-campaign-planner-bundle";

export function getResourceTokenHmacSecret() {
  const secret = process.env.RESOURCE_TOKEN_HMAC_SECRET;
  if (!secret || typeof secret !== "string") return null;
  const clean = secret.trim();
  if (Buffer.byteLength(clean, "utf8") < 32) return null;
  return clean;
}

export function isResourceTokenSecretConfigured() {
  return Boolean(getResourceTokenHmacSecret());
}

export function generateGuestResourceToken({
  paymentId,
  orderId,
  resourceId,
  email,
  phone,
  nowMs
}) {
  const secret = getResourceTokenHmacSecret();
  if (!secret) {
    throw new Error("RESOURCE_TOKEN_HMAC_SECRET is missing or has insufficient entropy (< 32 bytes).");
  }

  const iat = typeof nowMs === "number" ? nowMs : Date.now();
  const exp = iat + 30 * 24 * 60 * 60 * 1000; // 30 days expiry

  // Normalize bundle slug to canonical bundle UUID
  let canonicalResourceId = String(resourceId || "").trim();
  if (canonicalResourceId === BUNDLE_SLUG) {
    canonicalResourceId = BUNDLE_UUID;
  }

  const cleanEmail = email ? String(email).trim().toLowerCase() : "";
  const cleanPhone = phone ? String(phone).trim() : "";
  const gid = cleanEmail ? `email:${cleanEmail}` : (cleanPhone ? `phone:${cleanPhone}` : `guest:${orderId || paymentId}`);

  const payload = {
    rid: canonicalResourceId,
    gid,
    oid: String(orderId || "").trim(),
    pid: String(paymentId || "").trim(),
    iat,
    exp
  };

  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(data).digest("base64url");
  return `${data}.${sig}`;
}

export function tryGenerateGuestResourceToken(opts) {
  try {
    const token = generateGuestResourceToken(opts);
    return { ok: true, token };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export function verifyGuestResourceToken(token, { paymentId, orderId, allowedResourceIds } = {}) {
  if (!token || typeof token !== "string" || !token.includes(".")) {
    return { valid: false, code: "INVALID_GUEST_TOKEN", reason: "Forbidden: Malformed guest resource token." };
  }

  const [data, sig] = token.split(".");
  if (!data || !sig) {
    return { valid: false, code: "INVALID_GUEST_TOKEN", reason: "Forbidden: Malformed guest resource token parts." };
  }

  const secret = getResourceTokenHmacSecret();
  if (!secret) {
    return { valid: false, code: "SERVER_MISCONFIGURED", reason: "Resource token verification secret not configured." };
  }

  const expectedSig = crypto.createHmac("sha256", secret).update(data).digest("base64url");
  if (sig.length !== expectedSig.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
    return { valid: false, code: "INVALID_GUEST_TOKEN", reason: "Forbidden: Invalid guest resource token signature." };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
  } catch {
    return { valid: false, code: "INVALID_GUEST_TOKEN", reason: "Forbidden: Cannot parse guest resource token payload." };
  }

  if (!payload.exp || Date.now() > payload.exp) {
    return { valid: false, code: "EXPIRED_GUEST_TOKEN", reason: "Forbidden: Guest resource token has expired." };
  }

  if (orderId && payload.oid && payload.oid !== String(orderId).trim()) {
    return { valid: false, code: "ORDER_ID_MISMATCH", reason: "Forbidden: Token orderId does not match request." };
  }

  if (paymentId && payload.pid && payload.pid !== String(paymentId).trim()) {
    return { valid: false, code: "PAYMENT_ID_MISMATCH", reason: "Forbidden: Token paymentId does not match request." };
  }

  if (allowedResourceIds && Array.isArray(allowedResourceIds) && allowedResourceIds.length > 0) {
    const normalizedAllowed = allowedResourceIds.map(id => id === BUNDLE_SLUG ? BUNDLE_UUID : id);
    if (!normalizedAllowed.includes(payload.rid)) {
      return { valid: false, code: "RESOURCE_MISMATCH", reason: "Forbidden: Token not valid for requested resource." };
    }
  }

  return { valid: true, payload };
}

export function verifyTokenGuestIdentityBinding(payload, {
  orderId,
  paymentId,
  authoritativeEmails = [],
  authoritativePhones = [],
  suppliedEmail = "",
  suppliedPhone = ""
} = {}) {
  if (!payload) {
    return { valid: false, code: "GUEST_IDENTITY_MISMATCH", reason: "Forbidden: Missing token payload." };
  }

  if (orderId && payload.oid && payload.oid !== String(orderId).trim()) {
    return { valid: false, code: "GUEST_IDENTITY_MISMATCH", reason: "Forbidden: Order ID mismatch." };
  }

  if (paymentId && payload.pid && payload.pid !== String(paymentId).trim()) {
    return { valid: false, code: "GUEST_IDENTITY_MISMATCH", reason: "Forbidden: Payment ID mismatch." };
  }

  // If token has a gid (e.g. email:foo@example.com)
  if (payload.gid && payload.gid.startsWith("email:")) {
    const tokenEmail = payload.gid.slice(6).toLowerCase().trim();
    const cleanAuthEmails = (authoritativeEmails || [])
      .filter(Boolean)
      .map(e => String(e).toLowerCase().trim());
    const cleanSupplied = suppliedEmail ? String(suppliedEmail).toLowerCase().trim() : "";

    // If authoritative emails exist on the purchase record, token email MUST match
    if (cleanAuthEmails.length > 0 && !cleanAuthEmails.includes(tokenEmail)) {
      return { valid: false, code: "GUEST_IDENTITY_MISMATCH", reason: "Forbidden: Guest email does not match purchase record." };
    }

    if (cleanSupplied && cleanSupplied !== tokenEmail) {
      return { valid: false, code: "GUEST_IDENTITY_MISMATCH", reason: "Forbidden: Supplied email does not match token." };
    }
  }

  return { valid: true };
}

export function extractResourceAccessToken(req) {
  if (!req) return null;
  const fromQuery = req.query?.resourceAccessToken || req.query?.token;
  if (fromQuery && typeof fromQuery === "string") return fromQuery.trim();
  const fromHeader = req.headers?.["x-resource-access-token"];
  if (fromHeader && typeof fromHeader === "string") return fromHeader.trim();
  return null;
}
