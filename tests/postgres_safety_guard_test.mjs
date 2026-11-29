/**
 * DIGITALMUID V4.3 — POSTGRESQL SAFETY GUARD REGRESSION TESTS
 * Proves fail-closed behavior for all database safety constraints including approval,
 * expected database name, connection URL presence, local host validation, and
 * pre-connection mandatory fixture existence checks using non-destructive directory isolation
 * with guaranteed environment and cwd restoration in finally.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { validateSafetyGuards, runMigrations } from "./run_postgres_migrations.mjs";

console.log("=== STARTING POSTGRESQL SAFETY GUARD REGRESSION SUITE ===");

// 1. Missing approval rejected
try {
  validateSafetyGuards({
    DIGITALMUID_TEST_DATABASE_APPROVED: "false",
    DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
    POSTGRES_URL: "postgres://user:pass@localhost:5432/digitalmuid_v43_isolated_test"
  });
  assert.fail("Should have thrown on missing approval");
} catch (err) {
  assert.match(err.message, /DIGITALMUID_TEST_DATABASE_APPROVED must be set to 'true'/);
  console.log("PASS: Missing approval correctly rejected.");
}

// 2. Missing expected database name identity rejected
try {
  validateSafetyGuards({
    DIGITALMUID_TEST_DATABASE_APPROVED: "true",
    DIGITALMUID_TEST_DATABASE_NAME: "",
    POSTGRES_URL: "postgres://user:pass@localhost:5432/digitalmuid_v43_isolated_test"
  });
  assert.fail("Should have thrown on missing database name identity");
} catch (err) {
  assert.match(err.message, /DIGITALMUID_TEST_DATABASE_NAME environment variable is required/);
  console.log("PASS: Missing database identity correctly rejected.");
}

// 3. Missing connection string rejected
try {
  validateSafetyGuards({
    DIGITALMUID_TEST_DATABASE_APPROVED: "true",
    DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test"
  });
  assert.fail("Should have thrown on missing connection string");
} catch (err) {
  assert.match(err.message, /POSTGRES_URL or DATABASE_URL environment variable is required/);
  console.log("PASS: Missing connection string correctly rejected.");
}

// 4. External PostgreSQL hostname rejected (e.g., cloud provider / external server)
try {
  validateSafetyGuards({
    DIGITALMUID_TEST_DATABASE_APPROVED: "true",
    DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
    POSTGRES_URL: "postgres://user:pass@aws.neon.tech:5432/digitalmuid_v43_isolated_test"
  });
  assert.fail("Should have thrown on external hostname");
} catch (err) {
  assert.match(err.message, /Connection hostname "aws\.neon\.tech" is not an approved local disposable PostgreSQL service host/);
  console.log("PASS: External PostgreSQL hostname successfully rejected.");
}

// 5. Approved disposable service hostnames pass validator (localhost, 127.0.0.1, postgres)
for (const host of ["localhost", "127.0.0.1", "postgres"]) {
  const result = validateSafetyGuards({
    DIGITALMUID_TEST_DATABASE_APPROVED: "true",
    DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
    POSTGRES_URL: `postgres://user:pass@${host}:5432/digitalmuid_v43_isolated_test`
  });
  assert.equal(result.expectedDbName, "digitalmuid_v43_isolated_test");
  console.log(`PASS: Approved host "${host}" successfully passes guard validator.`);
}

// 6. Missing test fixture pre-connection check regression test using non-destructive symlink isolation
async function testMissingFixtureRejection() {
  const originalCwd = process.cwd();
  const origApproved = process.env.DIGITALMUID_TEST_DATABASE_APPROVED;
  const origDbName = process.env.DIGITALMUID_TEST_DATABASE_NAME;
  const origPostgresUrl = process.env.POSTGRES_URL;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "digitalmuid-fixture-test-"));
  
  let rejectedCorrectly = false;

  try {
    // Symlink supabase directory so migrations are discovered
    fs.symlinkSync(path.join(originalCwd, "supabase"), path.join(tmpDir, "supabase"), "junction");
    // Create empty tests dir without postgres_fixture.sql
    fs.mkdirSync(path.join(tmpDir, "tests"));

    process.chdir(tmpDir);

    process.env.DIGITALMUID_TEST_DATABASE_APPROVED = "true";
    process.env.DIGITALMUID_TEST_DATABASE_NAME = "digitalmuid_v43_isolated_test";
    process.env.POSTGRES_URL = "postgres://postgres:pass@localhost:5432/digitalmuid_v43_isolated_test";

    try {
      await runMigrations();
      assert.fail("Should have thrown on missing fixture");
    } catch (err) {
      if (/Mandatory test fixture not found/i.test(err.message)) {
        rejectedCorrectly = true;
        console.log("PASS: Missing fixture correctly rejected before client connection.");
      } else {
        throw err;
      }
    }
  } finally {
    process.chdir(originalCwd);
    if (origApproved !== undefined) process.env.DIGITALMUID_TEST_DATABASE_APPROVED = origApproved;
    else delete process.env.DIGITALMUID_TEST_DATABASE_APPROVED;

    if (origDbName !== undefined) process.env.DIGITALMUID_TEST_DATABASE_NAME = origDbName;
    else delete process.env.DIGITALMUID_TEST_DATABASE_NAME;

    if (origPostgresUrl !== undefined) process.env.POSTGRES_URL = origPostgresUrl;
    else delete process.env.POSTGRES_URL;

    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }

  assert.ok(rejectedCorrectly, "Missing fixture must be rejected with 'Mandatory test fixture not found'");
}

await testMissingFixtureRejection();

console.log("\n========================================================");
console.log("SUCCESS: ALL POSTGRESQL SAFETY GUARD REGRESSION TESTS PASSED");
console.log("========================================================");
