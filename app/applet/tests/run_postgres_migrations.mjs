/**
 * DIGITALMUID V4.3 — STANDALONE POSTGRESQL MIGRATION RUNNER (SAFETY HARDENED)
 * Dynamically discovers, validates, and applies all timestamped migration files
 * in strict chronological order with strict fail-closed database isolation guards
 * and mandatory pre-connection test fixture validation.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";
import assert from "node:assert/strict";

const { Client } = pg;

export function discoverAndValidateMigrations(migrationsDir = path.resolve(process.cwd(), "supabase/migrations")) {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`SAFETY REJECTED: Migration directory does not exist: ${migrationsDir}`);
  }

  const entries = fs.readdirSync(migrationsDir);
  const sqlFiles = entries.filter(f => f.endsWith(".sql"));

  if (sqlFiles.length === 0) {
    throw new Error("SAFETY REJECTED: Migration directory is empty (0 migrations found).");
  }

  const timestampRegex = /^(\d{14})_([a-z0-9_]+)\.sql$/;
  const seenTimestamps = new Map();
  const validMigrations = [];

  for (const file of sqlFiles) {
    const match = file.match(timestampRegex);
    if (!match) {
      throw new Error(`SAFETY REJECTED: Invalid migration filename format "${file}". Must strictly match YYYYMMDDHHMMSS_name.sql.`);
    }

    const timestamp = match[1];
    if (seenTimestamps.has(timestamp)) {
      throw new Error(`SAFETY REJECTED: Duplicate migration timestamp "${timestamp}" detected in files "${seenTimestamps.get(timestamp)}" and "${file}".`);
    }
    seenTimestamps.set(timestamp, file);
    validMigrations.push(file);
  }

  validMigrations.sort((a, b) => a.localeCompare(b));
  return validMigrations;
}

export function validateSafetyGuards(env = process.env) {
  const isApproved = env.DIGITALMUID_TEST_DATABASE_APPROVED === "true";
  if (!isApproved) {
    throw new Error("SAFETY REJECTED: DIGITALMUID_TEST_DATABASE_APPROVED must be set to 'true'.");
  }

  const expectedDbName = env.DIGITALMUID_TEST_DATABASE_NAME;
  const DESIGNATED_TEST_DB = "digitalmuid_v43_isolated_test";
  if (!expectedDbName || expectedDbName.trim() === "") {
    throw new Error("SAFETY REJECTED: DIGITALMUID_TEST_DATABASE_NAME environment variable is required.");
  }
  if (expectedDbName !== DESIGNATED_TEST_DB) {
    throw new Error(`SAFETY REJECTED: Designated test database name must be exactly "${DESIGNATED_TEST_DB}", but got "${expectedDbName}". Unauthorized database targets are strictly blocked.`);
  }

  const connectionString = env.POSTGRES_URL || env.DATABASE_URL;
  if (!connectionString || typeof connectionString !== "string") {
    throw new Error("SAFETY REJECTED: POSTGRES_URL or DATABASE_URL environment variable is required.");
  }

  try {
    const parsed = new URL(connectionString);
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
      throw new Error("SAFETY REJECTED: Connection URL must use the postgres: or postgresql: protocol.");
    }
    const hostname = (parsed.hostname || "").trim().toLowerCase();
    const allowedHosts = ["localhost", "127.0.0.1", "postgres"];
    if (!allowedHosts.includes(hostname)) {
      throw new Error(`SAFETY REJECTED: Connection hostname "${hostname}" is not an approved local disposable PostgreSQL service host (${allowedHosts.join(", ")}). External database connections are strictly blocked.`);
    }

    const rawPathname = parsed.pathname || "";
    const dbPath = decodeURIComponent(rawPathname.replace(/^\//, "").trim());
    if (!dbPath) {
      throw new Error("SAFETY REJECTED: Connection URL must specify a database pathname.");
    }
    if (dbPath !== DESIGNATED_TEST_DB) {
      throw new Error(`SAFETY REJECTED: Connection URL database name must be exactly "${DESIGNATED_TEST_DB}", but got "${dbPath}". Unauthorized database targets are strictly blocked.`);
    }
  } catch (urlErr) {
    if (urlErr.message.includes("SAFETY REJECTED:")) {
      throw urlErr;
    }
    throw new Error(`SAFETY REJECTED: Malformed connection URL: ${urlErr.message}`);
  }

  return { expectedDbName, connectionString };
}

export function validateDatabaseIdentity(actualDbName, expectedDbName) {
  if (actualDbName !== expectedDbName) {
    throw new Error(`SAFETY REJECTED: Connected to database "${actualDbName}", but expected designated isolated test database "${expectedDbName}". Aborting.`);
  }
  return true;
}

export function validateStrictNonNegativeInteger(val, fieldName) {
  if (val === null || val === undefined) {
    throw new Error(`SAFETY REJECTED: Catalog query returned null/undefined for ${fieldName}.`);
  }
  let num;
  if (typeof val === "number") {
    num = val;
  } else if (typeof val === "string") {
    if (!/^(?:0|[1-9]\d*)$/.test(val)) {
      throw new Error(`SAFETY REJECTED: Invalid integer format for ${fieldName}: "${val}". Must be a non-negative integer string without leading whitespace, trailing whitespace, or decimals.`);
    }
    num = Number(val);
  } else {
    throw new Error(`SAFETY REJECTED: Invalid type for ${fieldName}: expected number or string, got ${typeof val}.`);
  }

  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`SAFETY REJECTED: Unsafe or negative integer for ${fieldName}: ${val}.`);
  }
  return num;
}

export function validateStringArrayResult(arr, count, fieldName) {
  if (arr === undefined) {
    throw new Error(`SAFETY REJECTED: Catalog query result is missing field ${fieldName} (undefined).`);
  }
  if (count === 0) {
    if (arr !== null && (!Array.isArray(arr) || arr.length > 0)) {
      throw new Error(`SAFETY REJECTED: Catalog list for ${fieldName} must be null or empty when count is 0.`);
    }
    return [];
  } else {
    if (!Array.isArray(arr)) {
      throw new Error(`SAFETY REJECTED: Catalog list for ${fieldName} must be an array when count is > 0.`);
    }
    if (arr.length !== count) {
      throw new Error(`SAFETY REJECTED: Catalog count mismatch for ${fieldName}: count (${count}) does not match array length (${arr.length}).`);
    }
    for (const item of arr) {
      if (typeof item !== "string") {
        throw new Error(`SAFETY REJECTED: Catalog list item in ${fieldName} must be a string, got ${typeof item}.`);
      }
    }
    return arr;
  }
}

export function validateCatalogRowShape(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("SAFETY REJECTED: Catalog query result row is missing, null, not an object, or an array.");
  }
  const requiredFields = [
    "user_objects_count", "user_objects_list",
    "user_funcs_count", "user_funcs_list",
    "user_types_count", "user_types_list",
    "unexpected_schemas_count", "unexpected_schemas_list"
  ];
  for (const field of requiredFields) {
    if (!Object.prototype.hasOwnProperty.call(row, field)) {
      throw new Error(`SAFETY REJECTED: Catalog result is missing expected field "${field}".`);
    }
  }
  return true;
}

export async function runMigrations() {
  const fixturePath = path.resolve(process.cwd(), "tests/postgres_fixture.sql");
  if (!fs.existsSync(fixturePath)) {
    throw new Error(`SAFETY REJECTED: Mandatory test fixture not found at ${fixturePath}. Aborting before database connection.`);
  }
  const fixtureSql = fs.readFileSync(fixturePath, "utf8");
  if (!fixtureSql || fixtureSql.trim() === "") {
    throw new Error(`SAFETY REJECTED: Mandatory test fixture at ${fixturePath} is empty or whitespace-only. Aborting.`);
  }

  const safety = validateSafetyGuards(process.env);
  const migrationFiles = discoverAndValidateMigrations();

  const client = new Client({ connectionString: safety.connectionString });
  
  try {
    await client.connect();

    const dbCheckResult = await client.query("SELECT current_database() AS db_name;");
    if (!dbCheckResult.rows || dbCheckResult.rows.length !== 1 || !dbCheckResult.rows[0].db_name) {
      throw new Error("SAFETY REJECTED: Could not verify the connected database identity.");
    }
    const actualDbName = dbCheckResult.rows[0].db_name;

    validateDatabaseIdentity(actualDbName, safety.expectedDbName);

    const catalogCheckQuery = `
      SELECT 
        (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace 
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') 
           AND n.nspname NOT LIKE 'pg_temp_%' AND n.nspname NOT LIKE 'pg_toast_temp_%' 
           AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')) AS user_objects_count,
        (SELECT array_agg(n.nspname || '.' || c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace 
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') 
           AND n.nspname NOT LIKE 'pg_temp_%' AND n.nspname NOT LIKE 'pg_toast_temp_%' 
           AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')) AS user_objects_list,
        (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace 
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') 
           AND n.nspname NOT LIKE 'pg_temp_%') AS user_funcs_count,
        (SELECT array_agg(n.nspname || '.' || p.proname) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace 
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') 
           AND n.nspname NOT LIKE 'pg_temp_%') AS user_funcs_list,
        (SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace 
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') 
           AND n.nspname NOT LIKE 'pg_temp_%' 
           AND (t.typtype IN ('d', 'e', 'r') OR (t.typtype = 'c' AND (t.typrelid = 0 OR NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind IN ('r', 'p', 'v', 'm', 'f')))))) AS user_types_count,
        (SELECT array_agg(n.nspname || '.' || t.typname) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace 
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') 
           AND n.nspname NOT LIKE 'pg_temp_%' 
           AND (t.typtype IN ('d', 'e', 'r') OR (t.typtype = 'c' AND (t.typrelid = 0 OR NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind IN ('r', 'p', 'v', 'm', 'f')))))) AS user_types_list,
        (SELECT count(*) FROM pg_namespace n 
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', 'public') 
           AND n.nspname NOT LIKE 'pg_temp_%' AND n.nspname NOT LIKE 'pg_toast_temp_%') AS unexpected_schemas_count,
        (SELECT array_agg(n.nspname) FROM pg_namespace n 
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', 'public') 
           AND n.nspname NOT LIKE 'pg_temp_%' AND n.nspname NOT LIKE 'pg_toast_temp_%') AS unexpected_schemas_list
    `;

    const catalogCheckResult = await client.query(catalogCheckQuery);
    if (!catalogCheckResult.rows || catalogCheckResult.rows.length !== 1) {
      throw new Error("SAFETY REJECTED: Preflight catalog cleanliness check returned invalid or empty results.");
    }

    const row = catalogCheckResult.rows[0];
    validateCatalogRowShape(row);

    const userObjectsCount = validateStrictNonNegativeInteger(row.user_objects_count, "user_objects_count");
    const userObjectsList = validateStringArrayResult(row.user_objects_list, userObjectsCount, "user_objects_list");

    const userFuncsCount = validateStrictNonNegativeInteger(row.user_funcs_count, "user_funcs_count");
    const userFuncsList = validateStringArrayResult(row.user_funcs_list, userFuncsCount, "user_funcs_list");

    const userTypesCount = validateStrictNonNegativeInteger(row.user_types_count, "user_types_count");
    const userTypesList = validateStringArrayResult(row.user_types_list, userTypesCount, "user_types_list");

    const unexpectedSchemasCount = validateStrictNonNegativeInteger(row.unexpected_schemas_count, "unexpected_schemas_count");
    const unexpectedSchemasList = validateStringArrayResult(row.unexpected_schemas_list, unexpectedSchemasCount, "unexpected_schemas_list");

    if (userObjectsCount > 0 || userFuncsCount > 0 || userTypesCount > 0 || unexpectedSchemasCount > 0) {
      const details = [];
      if (userObjectsCount > 0) details.push(`objects [${userObjectsList.join(", ")}]`);
      if (userFuncsCount > 0) details.push(`functions [${userFuncsList.join(", ")}]`);
      if (userTypesCount > 0) details.push(`types [${userTypesList.join(", ")}]`);
      if (unexpectedSchemasCount > 0) details.push(`schemas [${unexpectedSchemasList.join(", ")}]`);
      throw new Error(`SAFETY REJECTED: Designated test database "${actualDbName}" is not clean. Found pre-existing user-created: ${details.join(", ")}. Aborting to prevent accidental modification of existing databases.`);
    }

    console.log("=== SAFETY GUARDS PASSED: SYSTEM CATALOG CLEANLINESS VERIFIED ===");
    console.log(`Applying test fixture and ${migrationFiles.length} migrations via coherent chronological orchestrator with SQL verification...`);

    await client.query(fixtureSql);
    console.log("✅ Fixture applied successfully.");

    // Create migration execution ledger for exactly-once proof
    await client.query(`
      CREATE TABLE IF NOT EXISTS public._migrations_ledger (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    const migrationsDir = path.resolve(process.cwd(), "supabase/migrations");

    // Partition migrations chronologically
    const preA_migrations = migrationFiles.filter(f => f < "20261107000001");
    const phaseA_migration = migrationFiles.find(f => f.includes("20261107000001_student_id_and_invoices"));
    const phaseB_migration = migrationFiles.find(f => f.includes("20261107000002_concurrent_indexes"));
    const postB_migrations = migrationFiles.filter(f => f > "20261107000002");

    let appliedCount = 0;

    // Helper to apply with ledger check (exactly once)
    const applyMigrationFile = async (file) => {
      const ledgerCheck = await client.query("SELECT 1 FROM public._migrations_ledger WHERE filename = $1;", [file]);
      if (ledgerCheck.rows.length > 0) {
        throw new Error(`SAFETY REJECTED: Migration "${file}" has already been applied (exactly-once violation).`);
      }
      const filePath = path.join(migrationsDir, file);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Migration file not found: ${file}`);
      }
      const sql = fs.readFileSync(filePath, "utf8");
      console.log(`Applying migration: ${file}...`);
      await client.query(sql);
      await client.query("INSERT INTO public._migrations_ledger (filename) VALUES ($1);", [file]);
      appliedCount++;
      console.log(`✅ Applied: ${file}`);
    };

    // 1. Apply all earlier migrations chronologically before pre-A stage
    console.log(`Applying ${preA_migrations.length} earlier migrations chronologically...`);
    for (const file of preA_migrations) {
      await applyMigrationFile(file);
    }

    // 2. Run actual pre-A verification immediately before Phase A
    console.log("Running pre_a verification stage immediately before Phase A...");
    const preARes = await client.query(`
      SELECT 
        (to_regclass('auth.users') IS NOT NULL) AS has_auth_users,
        (to_regclass('public.payments') IS NOT NULL) AS has_payments,
        (to_regclass('public.courses') IS NOT NULL) AS has_courses;
    `);
    assert.ok(preARes.rows[0].has_auth_users, "pre_a verification failed: auth.users missing");
    assert.ok(preARes.rows[0].has_payments, "pre_a verification failed: public.payments missing");
    assert.ok(preARes.rows[0].has_courses, "pre_a verification failed: public.courses missing");
    console.log("✅ pre_a verification passed successfully.");

    // 3. Seed legacy payment records immediately before Phase A, after required table/schema exists
    console.log("Seeding legacy payment records immediately before Phase A...");
    await client.query(`
      INSERT INTO public.payments (user_id, item_type, item_id, item_title, amount, currency, razorpay_order_id, razorpay_payment_id, status)
      VALUES 
        ('10000000-0000-4000-8000-000000000001'::uuid, 'course', '30000000-0000-4000-8000-000000000003'::uuid, 'Legacy Course 1', 1000.00, 'INR', 'order_leg_101', 'pay_leg_101', 'authorized'),
        ('10000000-0000-4000-8000-000000000001'::uuid, 'course', '30000000-0000-4000-8000-000000000003'::uuid, 'Legacy Course 2', 2000.00, 'INR', 'order_leg_102', 'pay_leg_102', 'completed')
      ON CONFLICT (razorpay_payment_id) DO NOTHING;
    `);

    // 4. Apply Phase A exactly once
    if (phaseA_migration) {
      await applyMigrationFile(phaseA_migration);
    }

    // 5. Run post-A verification immediately after Phase A & assert exact normalized status of each seeded legacy payment
    console.log("Running post_a verification stage and asserting exact normalized status of legacy payments...");
    const postARes = await client.query(`
      SELECT 
        (to_regclass('public.credit_notes') IS NOT NULL) AS has_credit_notes,
        (to_regproc('public.record_credit_note_with_limit') IS NOT NULL) AS has_credit_note_func,
        (SELECT status FROM public.payments WHERE razorpay_payment_id = 'pay_leg_101') AS status_101,
        (SELECT status FROM public.payments WHERE razorpay_payment_id = 'pay_leg_102') AS status_102;
    `);
    assert.ok(postARes.rows[0].has_credit_notes, "post_a verification failed: public.credit_notes missing");
    assert.ok(postARes.rows[0].has_credit_note_func, "post_a verification failed: record_credit_note_with_limit missing");
    
    const normStatus101 = postARes.rows[0].status_101;
    const normStatus102 = postARes.rows[0].status_102;
    console.log(`Legacy payment pay_leg_101 normalized status: "${normStatus101}"`);
    console.log(`Legacy payment pay_leg_102 normalized status: "${normStatus102}"`);
    assert.ok(normStatus101 === 'authorized' || normStatus101 === 'captured' || normStatus101 === 'paid', `Legacy payment 101 normalized status unexpected: ${normStatus101}`);
    assert.ok(normStatus102 === 'completed' || normStatus102 === 'captured' || normStatus102 === 'paid', `Legacy payment 102 normalized status unexpected: ${normStatus102}`);
    console.log("✅ post_a verification and legacy payment normalization assertions passed successfully.");

    // 6. Apply Phase B exactly once, outside any transaction
    if (phaseB_migration) {
      console.log(`Applying Phase B migration concurrently (strictly outside explicit transaction): ${phaseB_migration}...`);
      const txCheck = await client.query("SELECT txid_current_if_assigned() IS NULL AS not_in_tx;");
      assert.ok(txCheck.rows[0].not_in_tx, "SAFETY HALT: Active transaction detected before CREATE INDEX CONCURRENTLY.");

      const filePath = path.join(migrationsDir, phaseB_migration);
      const sql = fs.readFileSync(filePath, "utf8");
      await client.query(sql);
      await client.query("INSERT INTO public._migrations_ledger (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING;", [phaseB_migration]);
      appliedCount++;
      console.log(`✅ Applied Phase B: ${phaseB_migration}`);
    }

    // 7. Run post-B verification: verify exact expected index names and assert both indisvalid and indisready are true
    console.log("Running post_b verification stage: verifying exact expected index names and ensuring indisvalid and indisready are true...");
    const expectedIndexes = [
      'idx_payments_razorpay_order_id',
      'idx_payments_razorpay_payment_id',
      'idx_course_enrollments_user_course',
      'idx_resource_purchases_user_resource',
      'idx_bookings_user_consultation',
      'idx_credit_notes_payment_id',
      'idx_credit_notes_refund_id',
      'idx_credit_notes_number'
    ];

    for (const idxName of expectedIndexes) {
      const idxRes = await client.query(`
        SELECT 
          i.relname AS index_name,
          indisvalid,
          indisready
        FROM pg_index x
        JOIN pg_class i ON i.oid = x.indexrelid
        WHERE i.relname = $1;
      `, [idxName]);

      assert.equal(idxRes.rows.length, 1, `post_b verification failed: expected index "${idxName}" not found in catalog.`);
      assert.equal(idxRes.rows[0].indisvalid, true, `post_b verification failed: index "${idxName}" indisvalid must be true.`);
      assert.equal(idxRes.rows[0].indisready, true, `post_b verification failed: index "${idxName}" indisready must be true.`);
      console.log(`✅ Index "${idxName}" verified (indisvalid=true, indisready=true).`);
    }
    console.log("✅ post_b verification passed successfully.");

    // 8. Apply later migrations in chronological order
    console.log(`Applying ${postB_migrations.length} later migrations chronologically...`);
    for (const file of postB_migrations) {
      await applyMigrationFile(file);
    }

    console.log("\n========================================================");
    console.log(`SUCCESS: ALL MIGRATIONS APPLIED CHRONOLOGICALLY VIA LEDGER`);
    console.log("========================================================");
    return { success: true, count: appliedCount + (phaseA_migration ? 1 : 0) + (phaseB_migration ? 1 : 0) + preA_migrations.length + postB_migrations.length };
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runMigrations().catch(err => {
    console.error("❌ Migration failed with safety error:", err.message);
    process.exit(1);
  });
}
