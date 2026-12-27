import crypto from "crypto";

export function getInvoiceTokenHmacSecret() {
  const secret = process.env.INVOICE_TOKEN_HMAC_SECRET;
  if (!secret || typeof secret !== "string") return null;
  const clean = secret.trim();
  if (Buffer.byteLength(clean, "utf8") < 32) return null;
  return clean;
}

export function isInvoiceTokenSecretConfigured() {
  return Boolean(getInvoiceTokenHmacSecret());
}

export function getInvoiceTokenVerificationSecrets() {
  const primary = getInvoiceTokenHmacSecret();
  const secrets = [];
  if (primary) secrets.push(primary);
  return secrets;
}

export function generateSignedInvoiceToken(paymentId, ttlMs = 30 * 24 * 60 * 60 * 1000) {
  const secret = getInvoiceTokenHmacSecret();
  if (!secret) return null;
  const exp = Date.now() + ttlMs;
  const data = `${exp}:${paymentId}`;
  const sig = crypto.createHmac("sha256", secret).update(data).digest("base64url");
  return `${exp}.${sig}`;
}

export function tryGenerateSignedInvoiceToken(paymentId, ttlMs) {
  try {
    return generateSignedInvoiceToken(paymentId, ttlMs);
  } catch {
    return null;
  }
}

export function verifySignedInvoiceToken(paymentId, token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return false;
  const [expStr, sig] = token.split(".");
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;

  const secrets = getInvoiceTokenVerificationSecrets();
  if (secrets.length === 0) return false;

  const data = `${exp}:${paymentId}`;
  for (const secret of secrets) {
    const expectedSig = crypto.createHmac("sha256", secret).update(data).digest("base64url");
    if (sig.length === expectedSig.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
      return true;
    }
    const expectedSigHex = crypto.createHmac("sha256", secret).update(data).digest("hex");
    if (sig.length === expectedSigHex.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSigHex))) {
      return true;
    }
  }
  return false;
}

export function buildSignedInvoiceUrl(paymentId, token, baseUrl = "") {
  const cleanBase = (baseUrl || "").replace(/\/+$/, "");
  return `${cleanBase}/api/payments/invoice/${encodeURIComponent(paymentId)}?token=${encodeURIComponent(token)}`;
}
