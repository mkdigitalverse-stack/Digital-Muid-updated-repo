/**
 * DIGITALMUID V4.3 — POSTGRESQL SAFETY GUARD REGRESSION TESTS
 * File: tests/postgres_safety_guard_test.mjs
 *
 * Proves fail-closed behavior for all database safety constraints and orchestration logic:
 * 1. Missing approval variable
 * 2. Approval variable set to "false"
 * 3. Expected database name missing or empty
 * 4. Unauthorized database name rejected (strict allowlist: digitalmuid_v43_isolated_test)
 * 5. Connection URL database path validation (must match digitalmuid_v43_isolated_test, url-encoded safely handled)
 * 6. Connection URL missing
 * 7. Malformed PostgreSQL URL
 * 8. Protocol validation (postgres: and postgresql: required; ftp/http rejected)
 * 9. External hostname rejected
 * 10. localhost, 127.0.0.1, and postgres accepted
 * 11. Wrong actual database identity rejected via validateDatabaseIdentity
 * 12. Missing fixture rejected before any database client or network connection is created
 * 13. Empty or whitespace-only fixture rejected before database connection
 * 14. Duplicate migration timestamp detection in discoverAndValidateMigrations
 * 15. Fixture auth.jwt() explicit jsonb casts & fail-closed role attribute checks verification
 * 16. Strict integer validation (`validateStrictNonNegativeInteger`) whitespace and format rejection tests
 * 17. String array catalog list validation (`validateStringArrayResult`) missing field, null, empty array, and comma-containing identifier tests
 * 18. Catalog SQL query syntax validation (verifying logical OR instead of string concatenation `||` for typrelid)
 * 19. Catalog result row shape validation (`validateCatalogRowShape` rejecting null, non-objects, arrays, and missing own properties)
 * 20. Chronological stage partitioning (`partitionChronologicalMigrationStages`) & Phase B non-transactional statement splitting (`splitPhaseBStatements`)
 *
 * Runs entirely offline without any PostgreSQL service, database connection, or network access.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import {
  validateSafetyGuards,
  validateDatabaseIdentity,
  validateServerVersion17,
  validateDockerBridgeEnv,
  validatePostgresServerIp,
  validateDockerNetworkInspection,
  discoverAndValidateMigrations,
  partitionChronologicalMigrationStages,
  splitPhaseBStatements,
  PHASE_A_MIGRATION,
  PHASE_B_MIGRATION,
  EXPECTED_PHASE_B_INDEXES,
  runMigrations,
  validateStrictNonNegativeInteger,
  validateStringArrayResult,
  validateCatalogRowShape
} from "./run_postgres_migrations.mjs";

console.log("=== STARTING POSTGRESQL SAFETY GUARD REGRESSION SUITE ===");

// 1. Approval variable missing (undefined)
try {
  validateSafetyGuards({
    DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
    POSTGRES_URL: "postgres://user:pass@localhost:5432/digitalmuid_v43_isolated_test"
  });
  assert.fail("Should have thrown on missing approval");
} catch (err) {
  assert.match(err.message, /DIGITALMUID_TEST_DATABASE_APPROVED must be set to 'true'/);
  console.log("PASS: Missing approval correctly rejected.");
}

// 2. Approval variable set to "false"
try {
  validateSafetyGuards({
    DIGITALMUID_TEST_DATABASE_APPROVED: "false",
    DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
    POSTGRES_URL: "postgres://user:pass@localhost:5432/digitalmuid_v43_isolated_test"
  });
  assert.fail("Should have thrown on unapproved approval value");
} catch (err) {
  assert.match(err.message, /DIGITALMUID_TEST_DATABASE_APPROVED must be set to 'true'/);
  console.log("PASS: Unapproved approval value correctly rejected.");
}

// 3. Expected database name missing (empty string or undefined)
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

// 4. Unauthorized database name rejected (strict allowlist check)
for (const invalidDb of ["production_db", "staging_db", "postgres", "test", "other_database"]) {
  try {
    validateSafetyGuards({
      DIGITALMUID_TEST_DATABASE_APPROVED: "true",
      DIGITALMUID_TEST_DATABASE_NAME: invalidDb,
      POSTGRES_URL: "postgres://user:pass@localhost:5432/digitalmuid_v43_isolated_test"
    });
    assert.fail(`Should have thrown on unauthorized database name "${invalidDb}"`);
  } catch (err) {
    assert.match(err.message, /Designated test database name must be exactly "digitalmuid_v43_isolated_test"/);
    console.log(`PASS: Unauthorized database name "${invalidDb}" successfully rejected.`);
  }
}

// Correct designated database name accepted
const validDbResult = validateSafetyGuards({
  DIGITALMUID_TEST_DATABASE_APPROVED: "true",
  DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
  POSTGRES_URL: "postgres://user:pass@localhost:5432/digitalmuid_v43_isolated_test"
});
assert.equal(validDbResult.expectedDbName, "digitalmuid_v43_isolated_test");
console.log("PASS: Correct designated database name successfully accepted.");

// 5. Connection URL database path validation regression tests
for (const badPathUrl of [
  "postgres://localhost:5432/production_db",
  "postgres://localhost:5432/other_staging",
  "postgres://localhost:5432/",
  "postgres://localhost:5432"
]) {
  try {
    validateSafetyGuards({
      DIGITALMUID_TEST_DATABASE_APPROVED: "true",
      DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
      POSTGRES_URL: badPathUrl
    });
    assert.fail(`Should have thrown on invalid connection URL path: ${badPathUrl}`);
  } catch (err) {
    assert.match(err.message, /(Connection URL database name must be exactly|Connection URL must specify a database pathname)/);
    console.log(`PASS: Invalid connection URL path successfully rejected: ${badPathUrl}`);
  }
}

// URL-encoded correct path accepted safely
const encodedUrlResult = validateSafetyGuards({
  DIGITALMUID_TEST_DATABASE_APPROVED: "true",
  DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
  POSTGRES_URL: "postgres://user:pass@localhost:5432/digitalmuid%5Fv43%5Fisolated%5Ftest"
});
assert.equal(encodedUrlResult.expectedDbName, "digitalmuid_v43_isolated_test");
console.log("PASS: URL-encoded correct database path successfully accepted and decoded.");

// 6. Connection URL missing (undefined)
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

// 7. Malformed PostgreSQL URL
try {
  validateSafetyGuards({
    DIGITALMUID_TEST_DATABASE_APPROVED: "true",
    DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
    POSTGRES_URL: "not-a-valid-url"
  });
  assert.fail("Should have thrown on malformed connection URL");
} catch (err) {
  assert.match(err.message, /Malformed connection URL/);
  console.log("PASS: Malformed connection URL successfully rejected.");
}

// 8. Protocol validation (postgres: and postgresql: required; ftp/http rejected)
for (const proto of ["postgres", "postgresql"]) {
  const result = validateSafetyGuards({
    DIGITALMUID_TEST_DATABASE_APPROVED: "true",
    DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
    POSTGRES_URL: `${proto}://user:pass@localhost:5432/digitalmuid_v43_isolated_test`
  });
  assert.equal(result.expectedDbName, "digitalmuid_v43_isolated_test");
  console.log(`PASS: Protocol "${proto}:" successfully accepted.`);
}

for (const badProto of ["ftp", "http", "https", "mysql"]) {
  try {
    validateSafetyGuards({
      DIGITALMUID_TEST_DATABASE_APPROVED: "true",
      DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
      POSTGRES_URL: `${badProto}://user:pass@localhost:5432/digitalmuid_v43_isolated_test`
    });
    assert.fail(`Should have thrown on disallowed protocol ${badProto}`);
  } catch (err) {
    assert.match(err.message, /Connection URL must use the postgres: or postgresql: protocol/);
    console.log(`PASS: Disallowed protocol "${badProto}:" successfully rejected.`);
  }
}

// 9. External PostgreSQL hostname rejected (e.g., cloud provider / external server)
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

// 10. Approved disposable service hostnames pass validator (localhost, 127.0.0.1, postgres)
for (const host of ["localhost", "127.0.0.1", "postgres"]) {
  const result = validateSafetyGuards({
    DIGITALMUID_TEST_DATABASE_APPROVED: "true",
    DIGITALMUID_TEST_DATABASE_NAME: "digitalmuid_v43_isolated_test",
    POSTGRES_URL: `postgres://user:pass@${host}:5432/digitalmuid_v43_isolated_test`
  });
  assert.equal(result.expectedDbName, "digitalmuid_v43_isolated_test");
  console.log(`PASS: Approved host "${host}" successfully passes guard validator.`);
}

// 11. Wrong actual database identity rejected via validateDatabaseIdentity helper
try {
  validateDatabaseIdentity("wrong_database_name", "digitalmuid_v43_isolated_test");
  assert.fail("Should have thrown on database identity mismatch");
} catch (err) {
  assert.match(err.message, /Connected to database "wrong_database_name", but expected designated isolated test database "digitalmuid_v43_isolated_test"/);
  console.log("PASS: Wrong database identity correctly rejected.");
}

// Valid database identity passes
assert.equal(validateDatabaseIdentity("digitalmuid_v43_isolated_test", "digitalmuid_v43_isolated_test"), true);
console.log("PASS: Matching database identity accepted.");

// 12. Missing test fixture pre-connection check regression test using non-destructive directory isolation
async function testMissingFixtureRejection() {
  const originalCwd = process.cwd();
  const origApproved = process.env.DIGITALMUID_TEST_DATABASE_APPROVED;
  const origDbName = process.env.DIGITALMUID_TEST_DATABASE_NAME;
  const origPostgresUrl = process.env.POSTGRES_URL;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "digitalmuid-fixture-test-"));
  let rejectedCorrectly = false;

  try {
    fs.symlinkSync(path.join(originalCwd, "supabase"), path.join(tmpDir, "supabase"), "junction");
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
        console.log("PASS: Missing fixture correctly rejected before any client connection.");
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

  assert.ok(rejectedCorrectly, "Missing fixture must be rejected with 'Mandatory test fixture not found' before connecting");
}

await testMissingFixtureRejection();

// 13. Empty or whitespace-only fixture rejection test
async function testEmptyFixtureRejection() {
  const originalCwd = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "digitalmuid-empty-fixture-"));
  let rejectedCorrectly = false;
  try {
    fs.mkdirSync(path.join(tmpDir, "tests"));
    fs.writeFileSync(path.join(tmpDir, "tests/postgres_fixture.sql"), "   \n  ");
    fs.symlinkSync(path.join(originalCwd, "supabase"), path.join(tmpDir, "supabase"), "junction");
    process.chdir(tmpDir);

    process.env.DIGITALMUID_TEST_DATABASE_APPROVED = "true";
    process.env.DIGITALMUID_TEST_DATABASE_NAME = "digitalmuid_v43_isolated_test";
    process.env.POSTGRES_URL = "postgres://postgres:pass@localhost:5432/digitalmuid_v43_isolated_test";

    try {
      await runMigrations();
      assert.fail("Should have thrown on empty fixture");
    } catch (err) {
      if (/Mandatory test fixture.*is empty or whitespace-only/i.test(err.message)) {
        rejectedCorrectly = true;
        console.log("PASS: Empty fixture correctly rejected before client connection.");
      } else {
        throw err;
      }
    }
  } finally {
    process.chdir(originalCwd);
    delete process.env.DIGITALMUID_TEST_DATABASE_APPROVED;
    delete process.env.DIGITALMUID_TEST_DATABASE_NAME;
    delete process.env.POSTGRES_URL;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  assert.ok(rejectedCorrectly, "Empty fixture must be rejected");
}

await testEmptyFixtureRejection();

// 14. Duplicate migration timestamp regression test in discoverAndValidateMigrations
function testDuplicateTimestampRejection() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "digitalmuid-dup-test-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "20261130000001_alpha.sql"), "SELECT 1;");
    fs.writeFileSync(path.join(tmpDir, "20261130000001_beta.sql"), "SELECT 2;");

    discoverAndValidateMigrations(tmpDir);
    assert.fail("Should have thrown on duplicate migration timestamp");
  } catch (err) {
    assert.match(err.message, /Duplicate migration timestamp/);
    console.log("PASS: Duplicate migration timestamp successfully detected and rejected.");
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

testDuplicateTimestampRejection();

// 15. Fixture auth.jwt() explicit jsonb casts & complete role safety checks verification test
function testFixtureJwtCastsAndRoleChecks() {
  const fixturePath = path.resolve(process.cwd(), "tests/postgres_fixture.sql");
  const fixtureContent = fs.readFileSync(fixturePath, "utf8");
  assert.match(fixtureContent, /current_setting\('request\.jwt\.claims',\s*true\),\s*''\)::jsonb/);
  assert.match(fixtureContent, /current_setting\('request\.jwt\.claim',\s*true\),\s*''\)::jsonb/);
  assert.match(fixtureContent, /'\{\}'::jsonb/);
  assert.match(fixtureContent, /r\.rolcanlogin/);
  assert.match(fixtureContent, /r\.rolsuper/);
  assert.match(fixtureContent, /r\.rolcreatedb/);
  assert.match(fixtureContent, /r\.rolcreaterole/);
  assert.match(fixtureContent, /r\.rolreplication/);
  assert.match(fixtureContent, /r\.rolbypassrls/);
  assert.equal(/ALTER\s+ROLE/i.test(fixtureContent), false, "Fixture must never alter existing cluster roles");
  console.log("PASS: Fixture auth.jwt() explicit jsonb casts and fail-closed role attribute validations verified.");
}

testFixtureJwtCastsAndRoleChecks();

// 16. Strict integer validation (`validateStrictNonNegativeInteger`) offline tests
function testStrictIntegerValidation() {
  assert.equal(validateStrictNonNegativeInteger(0, "test"), 0);
  assert.equal(validateStrictNonNegativeInteger(42, "test"), 42);
  assert.equal(validateStrictNonNegativeInteger("0", "test"), 0);
  assert.equal(validateStrictNonNegativeInteger("1", "test"), 1);
  assert.equal(validateStrictNonNegativeInteger("125", "test"), 125);
  console.log("PASS: Valid integer numbers and clean strings accepted.");

  const invalidInputs = [
    null, undefined, "", "   ", " 1 ", "1 ", " 1", "01", "1.0", "-1", "abc", true, false,
    Number.MAX_SAFE_INTEGER + 1, NaN, Infinity
  ];
  for (const bad of invalidInputs) {
    try {
      validateStrictNonNegativeInteger(bad, "test");
      assert.fail(`Should have thrown on invalid integer input: ${JSON.stringify(bad)}`);
    } catch (err) {
      assert.match(err.message, /SAFETY REJECTED:/);
    }
  }
  console.log("PASS: Whitespace strings, empty strings, decimals, negatives, booleans, and unsafe integers correctly rejected.");
}

testStrictIntegerValidation();

// 17. String array catalog list validation (`validateStringArrayResult`) offline tests
function testStringArrayValidation() {
  assert.deepEqual(validateStringArrayResult(null, 0, "test"), []);
  assert.deepEqual(validateStringArrayResult([], 0, "test"), []);
  console.log("PASS: Zero count with null or empty array accepted.");

  const itemsWithCommas = ["public.table,with,comma", "public.normal_table"];
  assert.deepEqual(validateStringArrayResult(itemsWithCommas, 2, "test"), itemsWithCommas);
  console.log("PASS: Array validation correctly accepts matching arrays and handles commas within identifiers safely.");

  const badTestCases = [
    { arr: undefined, count: 0, desc: "undefined list with zero count" },
    { arr: ["a"], count: 0, desc: "non-empty array when count is 0" },
    { arr: null, count: 1, desc: "null array when count > 0" },
    { arr: ["a"], count: 2, desc: "array length mismatch" },
    { arr: ["a", 123], count: 2, desc: "non-string array item" },
    { arr: "not-an-array", count: 1, desc: "non-array type when count > 0" }
  ];
  for (const tc of badTestCases) {
    try {
      validateStringArrayResult(tc.arr, tc.count, "test");
      assert.fail(`Should have thrown on ${tc.desc}`);
    } catch (err) {
      assert.match(err.message, /SAFETY REJECTED:/);
    }
  }
  console.log("PASS: Array validation correctly rejects undefined lists, length mismatches, non-string items, and unexpected shapes.");
}

testStringArrayValidation();

// 18 & 19. Catalog SQL query syntax and row-shape validation offline tests
function testCatalogSqlSyntaxAndRowShape() {
  const runnerPath = path.resolve(process.cwd(), "tests/run_postgres_migrations.mjs");
  const runnerContent = fs.readFileSync(runnerPath, "utf8");

  // Verify logical OR instead of string concatenation || for typrelid
  assert.ok(runnerContent.includes("t.typrelid = 0 OR NOT EXISTS"), "Catalog query must use logical OR for typrelid filter");
  assert.ok(!runnerContent.includes("t.typrelid = 0 || NOT EXISTS"), "Catalog query must not use string concatenation || for typrelid filter");
  console.log("PASS: Catalog SQL syntax verified to use logical OR (`OR`) for typrelid subquery filter.");

  const malformedRows = [
    null,
    undefined,
    123,
    "string-row",
    [],
    { user_objects_count: 0 } // missing other required fields
  ];

  for (const badRow of malformedRows) {
    assert.throws(
      () => validateCatalogRowShape(badRow),
      /SAFETY REJECTED:/,
      `Malformed row ${JSON.stringify(badRow)} must be rejected`
    );
  }
  console.log("PASS: Malformed catalog result rows (null, primitives, arrays, missing own properties) correctly rejected.");
}

testCatalogSqlSyntaxAndRowShape();

// 20. Chronological migration stage partitioning & Phase B non-transactional statement splitting
function testMigrationOrchestrationPartitioningAndPhaseBSplit() {
  const migrations = discoverAndValidateMigrations();
  const EXPECTED_MIGRATION_COUNT = 35;
  const LATEST_MIGRATION = "20261213000001_add_paid_resource_pricing_columns.sql";

  assert.equal(migrations.length, EXPECTED_MIGRATION_COUNT, `Expected all ${EXPECTED_MIGRATION_COUNT} repository migrations to be discovered`);
  assert.equal(migrations[0], "20260826000001_prevent_duplicate_active_bookings.sql", "Earliest migration must be 20260826000001");
  assert.equal(migrations[migrations.length - 1], LATEST_MIGRATION, `Latest migration must be ${LATEST_MIGRATION}`);
  assert.ok(migrations.includes(LATEST_MIGRATION), `Migration #35 (${LATEST_MIGRATION}) must be discovered`);

  const stages = partitionChronologicalMigrationStages(migrations);
  assert.equal(stages.prePhaseA.length, 18, "Expected 18 earlier migrations before Phase A");
  assert.equal(stages.phaseA, PHASE_A_MIGRATION);
  assert.equal(stages.phaseB, PHASE_B_MIGRATION);
  assert.equal(stages.postPhaseB.length, 15, "Expected 15 later migrations after Phase B");
  assert.ok(stages.postPhaseB.includes(LATEST_MIGRATION), `Migration #35 must be partitioned into post-Phase-B`);
  assert.equal(stages.prePhaseA.length + 1 + 1 + stages.postPhaseB.length, migrations.length);

  // Fail closed if Phase A or Phase B is skipped/missing
  assert.throws(
    () => partitionChronologicalMigrationStages(migrations.filter(m => m !== PHASE_A_MIGRATION)),
    /Required Phase A migration.*is missing/
  );
  assert.throws(
    () => partitionChronologicalMigrationStages(migrations.filter(m => m !== PHASE_B_MIGRATION)),
    /Required Phase B migration.*is missing/
  );

  // Verify Phase B statement splitter extracts 8 standalone CREATE INDEX CONCURRENTLY statements outside transactions
  const phaseBSql = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../supabase/migrations", PHASE_B_MIGRATION), "utf8");
  const stmts = splitPhaseBStatements(phaseBSql);
  const concurrentStmts = stmts.filter(s => /CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY/i.test(s));
  assert.equal(concurrentStmts.length, 8, "Phase B must split into 8 standalone CREATE INDEX CONCURRENTLY statements");
  for (const idxName of EXPECTED_PHASE_B_INDEXES) {
    assert.ok(
      concurrentStmts.some(s => s.includes(idxName)),
      `Expected standalone concurrent index statement for ${idxName}`
    );
  }

  // Verify splitPhaseBStatements rejects SQL wrapped in BEGIN/COMMIT
  assert.throws(
    () => splitPhaseBStatements("BEGIN;\n" + phaseBSql + "\nCOMMIT;"),
    /Phase B SQL must not contain explicit transaction block statements/
  );
  console.log("PASS: Chronological stage partitioning and Phase B non-transactional statement splitting verified.");
}

testMigrationOrchestrationPartitioningAndPhaseBSplit();

// 21. PostgreSQL 17 server version enforcement (fail-closed)
function testServerVersion17Validation() {
  const valid = validateServerVersion17({
    full_version: "PostgreSQL 17.4 (Debian 17.4-1.pgdg120+2) on x86_64-pc-linux-gnu",
    server_version: "17.4 (Debian 17.4-1.pgdg120+2)",
    major_version: 17
  });
  assert.equal(valid.majorVersion, 17);

  for (const badMajor of [15, 16, 18, "16", "18"]) {
    assert.throws(
      () => validateServerVersion17({
        full_version: `PostgreSQL ${badMajor}.0 on x86_64`,
        server_version: `${badMajor}.0`,
        major_version: badMajor
      }),
      /Expected PostgreSQL server major version 17/
    );
  }

  for (const malformed of [null, undefined, [], { full_version: "MySQL 8.0", server_version: "8.0", major_version: 17 }, { full_version: "PostgreSQL 17.0", server_version: "", major_version: 17 }]) {
    assert.throws(() => validateServerVersion17(malformed), /SAFETY REJECTED:/);
  }
  console.log("PASS: PostgreSQL 17 server version enforcement verified fail-closed.");
}

testServerVersion17Validation();

// 22. Isolated Docker bridge CIDR and server IP validation (fail-closed)
function testDockerBridgeEnvValidation() {
  assert.deepEqual(validateDockerBridgeEnv({}), { allowDockerBridge: false, dockerCidr: null, serverIp: null });
  assert.deepEqual(validateDockerBridgeEnv({ DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "false" }), { allowDockerBridge: false, dockerCidr: null, serverIp: null });

  assert.deepEqual(
    validateDockerBridgeEnv({
      DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true",
      DIGITALMUID_LOCAL_DOCKER_CIDR: "172.18.0.0/16",
      DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "172.18.0.2"
    }),
    { allowDockerBridge: true, dockerCidr: "172.18.0.0/16", serverIp: "172.18.0.2" }
  );

  const badEnvs = [
    { DIGITALMUID_LOCAL_DOCKER_CIDR: "172.18.0.0/16" }, // CIDR without opt-in
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "yes" },
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true" }, // missing CIDR and server IP
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "172.18.0.0/16" }, // missing server IP
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "172.18.0.0/16", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "192.168.1.1" }, // server IP outside CIDR
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "192.168.1.42/24", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "192.168.1.42" }, // non-zero host bits in /24
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "010.001.000.000/16", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "10.1.0.2" }, // multi-octet leading zeros
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "172.18.0.5/16", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "172.18.0.5" }, // non-zero host bits in CIDR
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "010.0.0.0/16", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "10.0.0.1" }, // leading-zero octet in CIDR
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "172.18.0.0/016", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "172.18.0.1" }, // leading-zero prefix
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "172.18.0.0/16", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "0172.18.0.1" }, // leading-zero octet in server IP
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "0.0.0.0/0", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "0.0.0.1" }, // broad
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "172.16.0.0/12", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "172.16.0.1" }, // prefix < /16
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "8.8.8.0/24", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "8.8.8.8" }, // public IP
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "172.32.0.0/16", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "172.32.0.1" }, // non-RFC1918
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "172.18.0.0/16\n", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "172.18.0.2" }, // newline injection in CIDR
    { DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true", DIGITALMUID_LOCAL_DOCKER_CIDR: "172.18.0.0/16", DIGITALMUID_LOCAL_DOCKER_SERVER_IP: "172.18.0.2\nINJECT=1" } // newline injection in server IP
  ];
  for (const badEnv of badEnvs) {
    assert.throws(() => validateDockerBridgeEnv(badEnv), /SAFETY REJECTED:/);
  }
  console.log("PASS: Isolated Docker bridge CIDR opt-in and server-IP validation verified fail-closed.");
}

testDockerBridgeEnvValidation();

// 23. Workflow Docker inspection & PostgreSQL server IP matching (fail-closed negative cases)
function testDockerNetworkInspectionAndServerIpMatching() {
  const validConfig = validateDockerNetworkInspection({
    netName: "github_network_123",
    driver: "bridge",
    subnet: "172.18.0.0/16",
    containerIp: "172.18.0.2",
    pgServerAddr: "172.18.0.2"
  });
  assert.equal(validConfig.allowDockerBridge, true);
  assert.equal(validConfig.serverIp, "172.18.0.2");
  assert.equal(validatePostgresServerIp("172.18.0.2", validConfig), true);

  // Reject 192.168.1.42/24 (non-canonical CIDR)
  assert.throws(
    () => validateDockerNetworkInspection({
      netName: "bridge",
      driver: "bridge",
      subnet: "192.168.1.42/24",
      containerIp: "192.168.1.42",
      pgServerAddr: "192.168.1.42"
    }),
    /SAFETY REJECTED:/
  );

  // Reject 010.001.000.000/16 (leading zeros)
  assert.throws(
    () => validateDockerNetworkInspection({
      netName: "bridge",
      driver: "bridge",
      subnet: "010.001.000.000/16",
      containerIp: "10.1.0.2",
      pgServerAddr: "10.1.0.2"
    }),
    /SAFETY REJECTED:/
  );

  // Reject missing containerIp
  for (const missingIp of ["", "   ", null, undefined]) {
    assert.throws(
      () => validateDockerNetworkInspection({
        netName: "bridge",
        driver: "bridge",
        subnet: "172.18.0.0/16",
        containerIp: missingIp,
        pgServerAddr: "172.18.0.2"
      }),
      /SAFETY REJECTED:/
    );
  }

  // Reject mismatched PostgreSQL server IP
  assert.throws(
    () => validatePostgresServerIp("172.18.0.99", validConfig),
    /SAFETY REJECTED: Connected PostgreSQL server address/
  );
  assert.throws(
    () => validateDockerNetworkInspection({
      netName: "bridge",
      driver: "bridge",
      subnet: "172.18.0.0/16",
      containerIp: "172.18.0.2",
      pgServerAddr: "172.18.0.99"
    }),
    /SAFETY REJECTED: Connected PostgreSQL server address/
  );

  // Reject non-bridge Docker networks
  for (const badDriver of ["host", "overlay", "macvlan", "none", ""]) {
    assert.throws(
      () => validateDockerNetworkInspection({
        netName: "custom_net",
        driver: badDriver,
        subnet: "172.18.0.0/16",
        containerIp: "172.18.0.2",
        pgServerAddr: "172.18.0.2"
      }),
      /SAFETY REJECTED: Docker network/
    );
  }

  // Reject workflow env-file newline or shell-metacharacter injection
  for (const badNetName of ["net\nEVIL=1", "net name", "net\"quote", "$(whoami)", ""]) {
    assert.throws(
      () => validateDockerNetworkInspection({
        netName: badNetName,
        driver: "bridge",
        subnet: "172.18.0.0/16",
        containerIp: "172.18.0.2",
        pgServerAddr: "172.18.0.2"
      }),
      /SAFETY REJECTED:/
    );
  }

  console.log("PASS: Docker network inspection, non-bridge rejection, server-IP matching & env injection guards verified fail-closed.");
}

testDockerNetworkInspectionAndServerIpMatching();

console.log("\n========================================================");
console.log("SUCCESS: ALL POSTGRESQL SAFETY GUARD REGRESSION TESTS PASSED");
console.log("========================================================");
