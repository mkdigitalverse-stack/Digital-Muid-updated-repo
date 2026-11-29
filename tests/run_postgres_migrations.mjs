/**
 * DIGITALMUID V4.3 — STANDALONE POSTGRESQL MIGRATION RUNNER (SAFETY HARDENED)
 * Dynamically discovers, validates, and applies all timestamped migration files
 * in strict chronological order with strict fail-closed database isolation guards
 * and mandatory pre-connection test fixture validation.
 */

import fs from "fs";
import path from "path";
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
  if (!expectedDbName || expectedDbName.trim() === "") {
    throw new Error("SAFETY REJECTED: DIGITALMUID_TEST_DATABASE_NAME environment variable is required.");
  }

  const connectionString = env.POSTGRES_URL || env.DATABASE_URL;
  if (!connectionString || typeof connectionString !== "string") {
    throw new Error("SAFETY REJECTED: POSTGRES_URL or DATABASE_URL environment variable is required.");
  }

  try {
    const parsed = new URL(connectionString);
    const hostname = (parsed.hostname || "").trim().toLowerCase();
    const allowedHosts = ["localhost", "127.0.0.1", "postgres"];
    if (!allowedHosts.includes(hostname)) {
      throw new Error(`SAFETY REJECTED: Connection hostname "${hostname}" is not an approved local disposable PostgreSQL service host (${allowedHosts.join(", ")}). External database connections are strictly blocked.`);
    }
  } catch (urlErr) {
    if (urlErr.message.includes("SAFETY REJECTED:")) {
      throw urlErr;
    }
    throw new Error(`SAFETY REJECTED: Malformed connection URL: ${urlErr.message}`);
  }

  return { expectedDbName, connectionString };
}

export async function runMigrations() {
  const safety = validateSafetyGuards(process.env);
  const migrationFiles = discoverAndValidateMigrations();

  // Mandatory pre-connection fixture check (fails closed before creating or connecting client)
  const fixturePath = path.resolve(process.cwd(), "tests/postgres_fixture.sql");
  if (!fs.existsSync(fixturePath)) {
    throw new Error(`SAFETY REJECTED: Mandatory test fixture not found at ${fixturePath}. Aborting before database connection.`);
  }

  const client = new Client({ connectionString: safety.connectionString });
  
  try {
    await client.connect();

    const dbCheckResult = await client.query("SELECT current_database() AS db_name;");
    const actualDbName = dbCheckResult.rows[0].db_name;

    if (actualDbName !== safety.expectedDbName) {
      throw new Error(`SAFETY REJECTED: Connected to database "${actualDbName}", but expected designated isolated test database "${safety.expectedDbName}". Aborting.`);
    }

    console.log("=== SAFETY GUARDS PASSED: DISPOSABLE TEST DATABASE VERIFIED ===");
    console.log(`Applying ${migrationFiles.length} migrations to isolated database...`);

    // 1. Apply fixture
    console.log("Applying standalone test fixture...");
    const fixtureSql = fs.readFileSync(fixturePath, "utf8");
    await client.query(fixtureSql);
    console.log("✅ Fixture applied successfully.");

    // 2. Apply migrations in chronological order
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

// Only run if executed directly
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename || new URL(import.meta.url).pathname)) {
  runMigrations().catch(err => {
    console.error("❌ Migration failed with safety error:", err.message);
    process.exit(1);
  });
}
