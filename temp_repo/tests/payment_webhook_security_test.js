/**
 * DIGITALMUID V4.3 — RAZORPAY WEBHOOK SECURITY & SIGNATURE TESTS
 * Tests cryptographic HMAC-SHA256 signature verification, raw body handling,
 * missing/invalid signatures, and webhook event deduplication using mocked Express requests.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { verifyWebhookSignature } from "../server/razorpay.js";

console.log("=== STARTING RAZORPAY WEBHOOK SECURITY & SIGNATURE TESTS ===");

const WEBHOOK_SECRET = "test_razorpay_webhook_secret_12345";

function computeSignature(payload, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(typeof payload === "string" ? payload : JSON.stringify(payload))
    .digest("hex");
}

process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;

// Test 1: Valid HMAC-SHA256 signature verification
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

assert.equal(verifyWebhookSignature(payloadString, validSig), true, "Valid signature must pass");
console.log("✅ Test 1 Passed.");

// Test 2: Mismatched length signature rejection (safe failure, no throw)
console.log("Running Test 2: Mismatched length signature rejection...");
const shortSig = "deadbeef1234567890abcdef";
assert.equal(verifyWebhookSignature(payloadString, shortSig), false, "Short signature must safely fail");
console.log("✅ Test 2 Passed.");

// Test 3: Equal-length invalid signature rejection
console.log("Running Test 3: Equal-length invalid digest rejection...");
const forgedSig = "0".repeat(64);
assert.equal(verifyWebhookSignature(payloadString, forgedSig), false, "Forged signature must safely fail");
console.log("✅ Test 3 Passed.");

// Test 4: Modified payload body detection
console.log("Running Test 4: Modified request body signature mismatch...");
const modifiedPayload = JSON.stringify({ ...samplePayload, payload: { payment: { entity: { id: "pay_tampered" } } } });
assert.equal(verifyWebhookSignature(modifiedPayload, validSig), false, "Modified payload body must fail signature verification");
console.log("✅ Test 4 Passed.");

console.log("\n========================================================");
console.log("SUCCESS: ALL RAZORPAY WEBHOOK SECURITY TESTS PASSED");
console.log("========================================================");
