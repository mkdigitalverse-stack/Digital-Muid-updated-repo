import assert from "node:assert/strict";
import {
  createJourneyHarness,
  makeRequest,
  SEED_IDS,
  TestResult
} from "../harness/journeyHarness.js";

export async function runJourneyETests(): Promise<TestResult[]> {
  const results: TestResult[] = [];
  const harness = createJourneyHarness();
  const { app, state } = harness;

  // TEST E1: Reject paid checkout initiation for free product
  try {
    const res = await makeRequest(app, "POST", "/api/payments/create-resource-order", {
      body: {
        resourceId: SEED_IDS.FREE_RESOURCE_ID,
        customerDetails: {
          email: "free.user@digitalmuid.test",
          name: "Free Seeker"
        }
      }
    });

    assert.equal(res.status, 400, `Expected 400, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /not configured as a paid/i);

    results.push({
      testId: "JOURNEY-E-01",
      journey: "E: Free Product Purchase or Claim",
      scenario: "Reject paid checkout initiation for free digital product",
      actualFunction: "POST /api/payments/create-resource-order",
      expectedResult: "HTTP 400 rejection (free product must not route to payment gateway)",
      actualResult: `HTTP ${res.status} rejected paid order: "${res.body.error}"`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-E-01",
      journey: "E: Free Product Purchase or Claim",
      scenario: "Reject paid checkout initiation for free digital product",
      actualFunction: "POST /api/payments/create-resource-order",
      expectedResult: "HTTP 400 rejection (free product must not route to payment gateway)",
      actualResult: "Failed to reject paid order for free product",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST E2: Direct download URL retrieval for free published product
  try {
    const res = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      body: {
        resourceId: SEED_IDS.FREE_RESOURCE_ID
      }
    });

    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, true);
    assert.equal(res.body.accessType, "free");
    assert.ok(res.body.downloadUrl, "Must return download URL");

    results.push({
      testId: "JOURNEY-E-02",
      journey: "E: Free Product Purchase or Claim",
      scenario: "Direct instant download URL retrieval for free published product",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "Instant download URL issued with accessType: 'free' without payment",
      actualResult: `Download URL issued (${res.body.downloadUrl}), accessType: ${res.body.accessType}`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-E-02",
      journey: "E: Free Product Purchase or Claim",
      scenario: "Direct instant download URL retrieval for free published product",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "Instant download URL issued with accessType: 'free' without payment",
      actualResult: "Failed to issue direct download for free product",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST E3: Anonymous visitor access without authentication token
  try {
    const res = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      headers: {}, // No auth header, no guest token
      body: {
        resourceId: SEED_IDS.FREE_RESOURCE_ID
      }
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.accessType, "free");

    results.push({
      testId: "JOURNEY-E-03",
      journey: "E: Free Product Purchase or Claim",
      scenario: "Anonymous visitor claim without session or guest token",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "HTTP 200 with immediate asset access for public visitors",
      actualResult: "HTTP 200 granted without requiring credentials",
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-E-03",
      journey: "E: Free Product Purchase or Claim",
      scenario: "Anonymous visitor claim without session or guest token",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "HTTP 200 with immediate asset access for public visitors",
      actualResult: "Anonymous access failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  // TEST E4: Repeated claim idempotency with zero billing side-effects
  try {
    const initialPaymentsCount = state.payments.length;
    const res1 = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      body: { resourceId: SEED_IDS.FREE_RESOURCE_ID }
    });
    const res2 = await makeRequest(app, "POST", "/api/payments/get-resource-download-url", {
      body: { resourceId: SEED_IDS.FREE_RESOURCE_ID }
    });

    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    assert.equal(state.payments.length, initialPaymentsCount, "Zero billing or payment records created");

    results.push({
      testId: "JOURNEY-E-04",
      journey: "E: Free Product Purchase or Claim",
      scenario: "Repeated claims generate zero financial or billing records",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "Zero payments or ledger mutations across repeated free claims",
      actualResult: `Confirmed: payments ledger remains untouched (count: ${state.payments.length})`,
      status: "PASS",
      testType: "mock"
    });
  } catch (err: any) {
    results.push({
      testId: "JOURNEY-E-04",
      journey: "E: Free Product Purchase or Claim",
      scenario: "Repeated claims generate zero financial or billing records",
      actualFunction: "POST /api/payments/get-resource-download-url",
      expectedResult: "Zero payments or ledger mutations across repeated free claims",
      actualResult: "Repeated claim check failed",
      status: "FAIL",
      testType: "mock",
      errorDetails: err.message
    });
  }

  return results;
}
