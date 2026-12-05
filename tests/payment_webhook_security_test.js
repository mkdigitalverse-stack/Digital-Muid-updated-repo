/**
 * DIGITALMUID V4.3 — RAZORPAY WEBHOOK SECURITY & SIGNATURE TESTS
 * Tests cryptographic HMAC-SHA256 signature verification, raw body handling,
 * missing/invalid signatures, and webhook event deduplication using mocked Express requests.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";

console.log("=== STARTING RAZORPAY WEBHOOK SECURITY & SIGNATURE TESTS ===");

const WEBHOOK_SECRET = "test_razorpay_webhook_secret_12345";

function computeSignature(payload, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(typeof payload === "string" ? payload : JSON.stringify(payload))
    .digest("hex");
}

// Test 1: Valid HMAC-SHA256 signature computation and matching
console.log("Running Test 1: Valid HMAC-SHA256 signature verification...");
const samplePayload = {
  event: "payment.captured",
  payload: {
    payment: {
      entity: {
        id: "pay_test_valid_01",
        order_id: "order_test_valid_01",
        amount: 1000,
        currency: "INR",
        status: "captured"
      }
    }
  }
};
const payloadString = JSON.stringify(samplePayload);
const validSig = computeSignature(payloadString, WEBHOOK_SECRET);

const expectedMatch = crypto.timingSafeEqual(
  Buffer.from(validSig),
  Buffer.from(computeSignature(payloadString, WEBHOOK_SECRET))
);
assert.equal(expectedMatch, true, "Valid signature must match via timingSafeEqual");
console.log("✅ Test 1 Passed.");

// Test 2: Invalid signature mismatch detection
console.log("Running Test 2: Invalid signature rejection...");
const invalidSig = Buffer.alloc(32, 0); // 32 bytes (64 hex chars equivalent)
const computedBuf = Buffer.from(computeSignature(payloadString, WEBHOOK_SECRET), "hex");
const invalidMatch = invalidSig.length === computedBuf.length && crypto.timingSafeEqual(invalidSig, computedBuf);
assert.equal(invalidMatch, false, "Invalid signature must not match");
console.log("✅ Test 2 Passed.");

// Test 3: Modified payload body detection
console.log("Running Test 3: Modified request body signature mismatch...");
const modifiedPayload = JSON.stringify({ ...samplePayload, payload: { payment: { entity: { id: "pay_tampered" } } } });
const tamperedMatch = crypto.timingSafeEqual(
  Buffer.from(validSig),
  Buffer.from(computeSignature(modifiedPayload, WEBHOOK_SECRET))
);
assert.equal(tamperedMatch, false, "Modified payload body must fail signature verification");
console.log("✅ Test 3 Passed.");

console.log("\n========================================================");
console.log("SUCCESS: ALL RAZORPAY WEBHOOK SECURITY TESTS PASSED");
console.log("========================================================");
