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

  // Sort deterministically by filename (chronological timestamp order)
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
    if (!/^(0|[1-9]\d*)$/.test(val)) {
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

export async function runMigrations() {
  // Mandatory pre-connection fixture check and read (fails closed before creating or connecting client)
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

    // Comprehensive pre-fixture system catalog cleanliness check using array_agg() and corrected OR condition for typrelid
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
    console.log(`Applying ${migrationFiles.length} migrations to isolated database...`);

    // 1. Apply fixture
    console.log("Applying standalone test fixture...");
    await client.query(fixtureSql);
    console.log("✅ Fixture applied successfully.");

    // 2. Apply migrations in chronological order (individual execution to support CREATE INDEX CONCURRENTLY)
    const migrationsDir = path.resolve(process.cwd(), "supabase/migrations");
    for (const file of migrationFiles) {
      const filePath = path.join(migrationsDir, file);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Migration file not found: ${file}`);
      }
      console.log(`Applying migration: ${file}...`);
      const sql = fs.readFileSync(filePath, "utf8");
      await client.query(sql);
      console.log(`✅ Applied: ${file}`);
    }

    console.log("\n========================================================");
    console.log(`SUCCESS: ALL ${migrationFiles.length} MIGRATIONS APPLIED SUCCESSFULLY`);
    console.log("========================================================");
    return { success: true, count: migrationFiles.length };
  } finally {
    await client.end().catch(() => {});
  }
}

// Only run if executed directly (portable check using fileURLToPath)
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runMigrations().catch(err => {
    console.error("❌ Migration failed with safety error:", err.message);
    process.exit(1);
  });
}
