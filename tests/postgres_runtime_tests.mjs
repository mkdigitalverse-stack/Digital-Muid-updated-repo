/**
 * DIGITALMUID V4.3 — POSTGRESQL TRANSACTIONAL RUNTIME TEST SCRIPT (SAFETY HARDENED)
 * Tests auth helper functions (auth.uid(), auth.jwt(), auth.role()) against missing/empty claims,
 * valid/invalid UUIDs, roles (anon, authenticated, service_role), effective database roles,
 * RLS multi-user isolation on public.student_bookmarks with explicit non-admin identities (public.is_admin() === false),
 * strict UUID validation regex, robust rollback/client closure tracking, and top-level await.
 */

import pg from "pg";
import assert from "node:assert/strict";
import {
  validateSafetyGuards,
  validateDatabaseIdentity,
  validateServerVersion17,
  validateDockerBridgeEnv,
  validatePostgresServerIp
} from "./run_postgres_migrations.mjs";

const { Client } = pg;

async function runRuntimeTests() {
  let safety;
  let dockerBridgeConfig;
  try {
    safety = validateSafetyGuards(process.env);
    dockerBridgeConfig = validateDockerBridgeEnv(process.env);
  } catch (err) {
    console.error("❌ SAFETY GUARD FAILURE:", err.message);
    process.exitCode = 1;
    return;
  }

  const client = new Client({ connectionString: safety.connectionString });
  let testsPassed = false;
  let transactionStarted = false;
  let rollbackSuccess = false;
  let clientClosedSuccessfully = false;
  
  try {
    await client.connect();

    // Verify current_database() before executing any test SQL
    const dbCheckResult = await client.query("SELECT current_database() AS db_name;");
    const actualDbName = dbCheckResult.rows[0]?.db_name;
    validateDatabaseIdentity(actualDbName, safety.expectedDbName);

    const verRes = await client.query(`
      SELECT
        pg_catalog.version() AS full_version,
        pg_catalog.current_setting('server_version') AS server_version,
        (pg_catalog.current_setting('server_version_num')::integer / 10000) AS major_version;
    `);
    validateServerVersion17(verRes.rows?.[0]);

    const srvAddrRes = await client.query("SELECT COALESCE(host(pg_catalog.inet_server_addr()), 'unix-socket') AS srv_addr;");
    validatePostgresServerIp(srvAddrRes.rows?.[0]?.srv_addr, dockerBridgeConfig);

    console.log("=== RUNNING POSTGRESQL TRANSACTIONAL RUNTIME & AUTH HELPER TESTS (SAFETY APPROVED) ===");

    // Start single transaction for test-only grants and all runtime assertions
    await client.query("BEGIN;");
    transactionStarted = true;

    // ---------------------------------------------------------------------------
    // TEST SUITE 1: Auth Helper Functions (auth.uid(), auth.role(), auth.jwt())
    // ---------------------------------------------------------------------------

    // Test 1.1: auth.uid() missing and empty claims return NULL
    console.log("Running Test 1.1: Missing/empty UID claims...");
    await client.query("RESET request.jwt.claim.sub;");
    let res = await client.query("SELECT auth.uid() AS uid;");
    assert.equal(res.rows[0].uid, null, "Missing sub claim must return NULL");

    await client.query("SET LOCAL request.jwt.claim.sub = '';");
    res = await client.query("SELECT auth.uid() AS uid;");
    assert.equal(res.rows[0].uid, null, "Empty sub claim must return NULL");
    console.log("✅ Test 1.1 Passed.");

    // Test 1.2: auth.uid() valid UUID claim parses correctly
    console.log("Running Test 1.2: Valid UUID claim...");
    const validUuid = "10000000-0000-4000-8000-000000000001";
    await client.query(`SET LOCAL request.jwt.claim.sub = '${validUuid}';`);
    res = await client.query("SELECT auth.uid() AS uid;");
    assert.equal(res.rows[0].uid, validUuid, "Valid UUID sub claim must parse correctly");
    console.log("✅ Test 1.2 Passed.");

    // Test 1.3: auth.uid() invalid UUID claim throws cast error (fail-closed)
    console.log("Running Test 1.3: Invalid UUID claim...");
    let invalidUuidCaught = false;
    await client.query("SAVEPOINT sp_invalid_uuid;");
    try {
      await client.query("SET LOCAL request.jwt.claim.sub = 'not-a-valid-uuid';");
      await client.query("SELECT auth.uid();");
    } catch (err) {
      if (/invalid input syntax for type uuid|cast/i.test(err.message)) {
        invalidUuidCaught = true;
      } else {
        throw err;
      }
    } finally {
      await client.query("ROLLBACK TO sp_invalid_uuid;");
    }
    assert.ok(invalidUuidCaught, "Invalid UUID must trigger a type cast exception");
    console.log("✅ Test 1.3 Passed.");

    // Test 1.4: Effective PostgreSQL roles, rolbypassrls, and baseline migration privileges verification
    console.log("Running Test 1.4: Effective PostgreSQL roles, bypassrls, and baseline migration privileges...");
    
    // Test anon effective role and baseline table privileges (no grants in migrations)
    await client.query("SET LOCAL ROLE anon;");
    res = await client.query("SELECT current_user AS cu, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass;");
    assert.equal(res.rows[0].cu, "anon");
    assert.equal(res.rows[0].bypass, false);
    
    for (const priv of ["SELECT", "INSERT", "DELETE"]) {
      res = await client.query(`SELECT has_table_privilege('anon', 'public.student_bookmarks', '${priv}') AS priv;`);
      assert.equal(res.rows[0].priv, false, `Anon must not have baseline ${priv} privilege on student_bookmarks`);
    }

    let anonHasSelect = true;
    await client.query("SAVEPOINT sp_anon_priv;");
    try {
      await client.query("SELECT * FROM public.student_bookmarks LIMIT 1;");
    } catch (err) {
      if (err.code === "42501") {
        anonHasSelect = false;
      } else {
        throw err;
      }
    } finally {
      await client.query("ROLLBACK TO sp_anon_priv;");
    }
    assert.equal(anonHasSelect, false, "Anon must not have SELECT privilege on student_bookmarks");
    await client.query("RESET ROLE;");

    // Test authenticated effective role and baseline table privileges (no grants in migrations)
    await client.query("SET LOCAL ROLE authenticated;");
    res = await client.query("SELECT current_user AS cu, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass;");
    assert.equal(res.rows[0].cu, "authenticated");
    assert.equal(res.rows[0].bypass, false);
    
    for (const priv of ["SELECT", "INSERT", "DELETE"]) {
      res = await client.query(`SELECT has_table_privilege('authenticated', 'public.student_bookmarks', '${priv}') AS priv;`);
      assert.equal(res.rows[0].priv, false, `Authenticated must not have baseline ${priv} table privilege before explicit grant`);
    }

    let authHasSelect = true;
    await client.query("SAVEPOINT sp_auth_priv;");
    try {
      await client.query("SELECT * FROM public.student_bookmarks LIMIT 1;");
    } catch (err) {
      if (err.code === "42501") {
        authHasSelect = false;
      } else {
        throw err;
      }
    } finally {
      await client.query("ROLLBACK TO sp_auth_priv;");
    }
    assert.equal(authHasSelect, false, "Authenticated must be denied SELECT at baseline (SQLSTATE 42501)");
    await client.query("RESET ROLE;");

    // Test service_role effective role, BYPASSRLS, and baseline table privileges (no grants in migrations)
    await client.query("SET LOCAL ROLE service_role;");
    res = await client.query("SELECT current_user AS cu, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass;");
    assert.equal(res.rows[0].cu, "service_role");
    assert.equal(res.rows[0].bypass, true);

    for (const priv of ["SELECT", "INSERT", "DELETE"]) {
      res = await client.query(`SELECT has_table_privilege('service_role', 'public.student_bookmarks', '${priv}') AS priv;`);
      assert.equal(res.rows[0].priv, false, `service_role must not have baseline ${priv} table privilege before explicit grant`);
    }
    await client.query("RESET ROLE;");
    console.log("✅ Test 1.4 Passed.");

    // Test 1.5: auth.role() independently using request.jwt.claim.role
    console.log("Running Test 1.5: auth.role() claim testing...");
    await client.query("RESET request.jwt.claim.role;");
    res = await client.query("SELECT auth.role() AS role;");
    assert.equal(res.rows[0].role, "anon");

    await client.query("SET LOCAL request.jwt.claim.role = 'authenticated';");
    res = await client.query("SELECT auth.role() AS role;");
    assert.equal(res.rows[0].role, "authenticated");

    await client.query("SET LOCAL request.jwt.claim.role = 'service_role';");
    res = await client.query("SELECT auth.role() AS role;");
    assert.equal(res.rows[0].role, "service_role");
    console.log("✅ Test 1.5 Passed.");

    // Test 1.6: auth.jwt() independent test cases (both missing, empty singular/plural, populated singular/plural, precedence, metadata extraction)
    console.log("Running Test 1.6: JWT helper independent test cases & precedence...");
    
    // Case A: Both settings missing
    await client.query("RESET request.jwt.claim;");
    await client.query("RESET request.jwt.claims;");
    res = await client.query("SELECT auth.jwt() AS jwt;");
    assert.deepEqual(res.rows[0].jwt, {}, "Both JWT settings missing must return empty object");

    // Case B: Singular setting empty, plural missing
    await client.query("SET LOCAL request.jwt.claim = '';");
    await client.query("RESET request.jwt.claims;");
    res = await client.query("SELECT auth.jwt() AS jwt;");
    assert.deepEqual(res.rows[0].jwt, {}, "Empty singular setting must return empty object");

    // Case C: Plural setting empty, singular missing
    await client.query("RESET request.jwt.claim;");
    await client.query("SET LOCAL request.jwt.claims = '';");
    res = await client.query("SELECT auth.jwt() AS jwt;");
    assert.deepEqual(res.rows[0].jwt, {}, "Empty plural setting must return empty object");

    // Case D: Singular setting populated (explicit metadata extraction: email, app_metadata.role, user_metadata.role)
    const jwtSingular = JSON.stringify({
      email: "singular@test.in",
      app_metadata: { role: "admin" },
      user_metadata: { role: "student" }
    });
    await client.query(`SET LOCAL request.jwt.claim = '${jwtSingular}';`);
    await client.query("RESET request.jwt.claims;");
    res = await client.query("SELECT auth.jwt() ->> 'email' AS email, auth.jwt() #>> '{app_metadata,role}' AS app_role, auth.jwt() #>> '{user_metadata,role}' AS user_role;");
    assert.equal(res.rows[0].email, "singular@test.in");
    assert.equal(res.rows[0].app_role, "admin");
    assert.equal(res.rows[0].user_role, "student");

    // Case E: Plural setting populated
    const jwtPlural = JSON.stringify({
      email: "plural@test.in",
      app_metadata: { role: "moderator" },
      user_metadata: { role: "contributor" }
    });
    await client.query("RESET request.jwt.claim;");
    await client.query(`SET LOCAL request.jwt.claims = '${jwtPlural}';`);
    res = await client.query("SELECT auth.jwt() ->> 'email' AS email, auth.jwt() #>> '{app_metadata,role}' AS app_role, auth.jwt() #>> '{user_metadata,role}' AS user_role;");
    assert.equal(res.rows[0].email, "plural@test.in");
    assert.equal(res.rows[0].app_role, "moderator");
    assert.equal(res.rows[0].user_role, "contributor");

    // Case F: Both populated, proving plural precedence (request.jwt.claims takes precedence over request.jwt.claim)
    await client.query(`SET LOCAL request.jwt.claim = '${jwtSingular}';`);
    await client.query(`SET LOCAL request.jwt.claims = '${jwtPlural}';`);
    res = await client.query("SELECT auth.jwt() ->> 'email' AS email;");
    assert.equal(res.rows[0].email, "plural@test.in", "Plural request.jwt.claims must take precedence over singular request.jwt.claim");
    console.log("✅ Test 1.6 Passed.");

    // ---------------------------------------------------------------------------
    // TEST SUITE 2: Row Level Security (RLS) & Multi-User Isolation
    // ---------------------------------------------------------------------------
    // Baseline assertions verified that migrations did not grant discretionary table privileges.
    // Apply minimum temporary test-only grants within the transaction to exercise RLS policy logic.
    await client.query("GRANT SELECT, INSERT, DELETE ON public.student_bookmarks TO authenticated, service_role;");

    const user1Id = "10000000-0000-4000-8000-000000000001";
    const user2Id = "20000000-0000-4000-8000-000000000002";
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    // Test 2.1: Authenticated User A INSERT & SELECT success with explicit non-admin identity & public.is_admin() === false assertion
    console.log("Running Test 2.1: Authenticated User A INSERT and SELECT...");
    await client.query("SET LOCAL ROLE authenticated;");
    assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "authenticated");
    await client.query("RESET request.jwt.claim;");
    await client.query("RESET request.jwt.claims;");
    
    // Set explicit non-admin JWT claim for User A
    const userAJwt = JSON.stringify({
      email: "student1@example.com",
      app_metadata: { role: "student" },
      user_metadata: { role: "learner" }
    });
    await client.query(`SET LOCAL request.jwt.claims = '${userAJwt}';`);
    await client.query(`SET LOCAL request.jwt.claim.sub = '${user1Id}';`);
    await client.query("SET LOCAL request.jwt.claim.role = 'authenticated';");
    
    // Explicitly assert public.is_admin() is false for User A
    res = await client.query("SELECT public.is_admin() AS is_admin;");
    assert.equal(res.rows[0].is_admin, false, "User A must not be recognized as admin");

    res = await client.query(`
      INSERT INTO public.student_bookmarks (user_id, content_type, content_id)
      VALUES ('${user1Id}', 'resource', 'res_a1')
      RETURNING id;
    `);
    assert.equal(res.rowCount, 1, "User A insert must return exactly 1 rowCount");
    const insertedId = res.rows[0].id;
    assert.ok(uuidRegex.test(insertedId), "Returned ID must match valid UUID format");

    res = await client.query("SELECT * FROM public.student_bookmarks WHERE id = $1;", [insertedId]);
    assert.equal(res.rowCount, 1, "User A must be able to select their own inserted record");
    assert.equal(res.rows[0].user_id, user1Id);
    console.log("✅ Test 2.1 Passed.");

    // Test 2.2: Authenticated User B SELECT execution and RLS privacy isolation (zero rows for User A's record) + public.is_admin() === false
    console.log("Running Test 2.2: Authenticated User B RLS isolation...");
    await client.query("RESET request.jwt.claim;");
    await client.query("RESET request.jwt.claims;");
    
    // Set explicit non-admin JWT claim for User B
    const userBJwt = JSON.stringify({
      email: "student2@example.com",
      app_metadata: { role: "student" },
      user_metadata: { role: "learner" }
    });
    await client.query(`SET LOCAL request.jwt.claims = '${userBJwt}';`);
    await client.query(`SET LOCAL request.jwt.claim.sub = '${user2Id}';`);
    await client.query("SET LOCAL request.jwt.claim.role = 'authenticated';");
    
    // Explicitly assert public.is_admin() is false for User B
    res = await client.query("SELECT public.is_admin() AS is_admin;");
    assert.equal(res.rows[0].is_admin, false, "User B must not be recognized as admin");

    res = await client.query("SELECT COUNT(*) AS count FROM public.student_bookmarks WHERE user_id = $1;", [user1Id]);
    assert.equal(parseInt(res.rows[0].count, 10), 0, "User B must execute SELECT successfully and receive zero records for User A");
    console.log("✅ Test 2.2 Passed.");

    // Test 2.3: Genuine Anon RLS filtering under temporary table privilege
    console.log("Running Test 2.3: Anon RLS policy filtering with temporary SELECT privilege...");
    // 1. Reset role to owner before temporarily granting SELECT on public.student_bookmarks to anon within the transaction
    await client.query("RESET ROLE;");
    await client.query("GRANT SELECT ON public.student_bookmarks TO anon;");

    // 2. SET LOCAL ROLE anon
    await client.query("SET LOCAL ROLE anon;");
    assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "anon");

    // 3. Ensure JWT subject and claims are missing or empty
    await client.query("RESET request.jwt.claim;");
    await client.query("RESET request.jwt.claims;");
    await client.query("RESET request.jwt.claim.sub;");
    await client.query("RESET request.jwt.claim.role;");

    // 4. Execute SELECT COUNT(*) FROM public.student_bookmarks
    res = await client.query("SELECT COUNT(*) AS count FROM public.student_bookmarks;");

    // 5. Assert that zero rows are visible because of the existing RLS policy
    // 6. Do not interpret SQLSTATE 42501 as an RLS filtering result
    assert.equal(parseInt(res.rows[0].count, 10), 0, "Anon role with SELECT privilege must see 0 rows due to RLS filtering");

    // 7. Reset the role and restore claim settings appropriately
    await client.query("RESET ROLE;");
    await client.query("REVOKE SELECT ON public.student_bookmarks FROM anon;");
    console.log("✅ Test 2.3 Passed.");

    // Test 2.4: service_role cross-user visibility while JWT subject remains User B (proving actual RLS bypass)
    console.log("Running Test 2.4: service_role RLS bypass cross-user visibility...");
    await client.query("SET LOCAL ROLE service_role;");
    assert.equal((await client.query("SELECT current_user AS cu;")).rows[0].cu, "service_role");
    await client.query(`SET LOCAL request.jwt.claims = '${userBJwt}';`);
    await client.query(`SET LOCAL request.jwt.claim.sub = '${user2Id}';`); // Subject remains User B
    await client.query("SET LOCAL request.jwt.claim.role = 'authenticated';");
    res = await client.query("SELECT COUNT(*) AS count FROM public.student_bookmarks WHERE user_id = $1;", [user1Id]);
    assert.equal(parseInt(res.rows[0].count, 10), 1, "service_role must bypass RLS and view User A's record even when JWT subject is User B");
    console.log("✅ Test 2.4 Passed.");

    // Roll back the entire test transaction so zero test data or temporary grants persist
    await client.query("ROLLBACK;");
    transactionStarted = false;
    rollbackSuccess = true;
    testsPassed = true;

  } catch (err) {
    console.error("❌ Runtime test failed with error:", err.message);
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK;");
        rollbackSuccess = true;
      } catch (rbErr) {
        console.error("❌ Rollback failed:", rbErr.message);
        rollbackSuccess = false;
      }
    }
  } finally {
    // Always attempt client.end() in finally
    try {
      await client.end();
      clientClosedSuccessfully = true;
    } catch (endErr) {
      console.error("❌ Client close failed:", endErr.message);
      clientClosedSuccessfully = false;
    }
  }

  // Report success only if assertions, rollback, and client closure all succeeded successfully
  if (!testsPassed || !rollbackSuccess || !clientClosedSuccessfully) {
    console.error("❌ Test run failed: assertions, rollback, or client closure did not complete successfully.");
    process.exitCode = 1;
  } else {
    console.log("✅ All runtime tests, transaction rollback, and client closure completed successfully.");
  }
}

// Use top-level await for runRuntimeTests()
await runRuntimeTests();
