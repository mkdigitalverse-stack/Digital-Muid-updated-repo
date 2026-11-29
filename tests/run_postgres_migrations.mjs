
/**
 * DIGITALMUID V4.3 — STANDALONE POSTGRESQL MIGRATION RUNNER
 * Dynamically discovers, validates, and applies migrations in chronological
 * order with fail-closed database isolation guards.
 */

import fs from "fs";
import path from "path";
import pg from "pg";

const { Client } = pg;

export function discoverAndValidateMigrations(
  migrationsDir = path.resolve(process.cwd(), "supabase/migrations")
) {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(
      `SAFETY REJECTED: Migration directory does not exist: ${migrationsDir}`
    );
  }

  const entries = fs.readdirSync(migrationsDir);
  const sqlFiles = entries.filter(file => file.endsWith(".sql"));

  if (sqlFiles.length === 0) {
    throw new Error(
      "SAFETY REJECTED: Migration directory is empty."
    );
  }

  const timestampRegex = /^(\d{14})_([a-z0-9_]+)\.sql$/;
  const seenTimestamps = new Map();
  const validMigrations = [];

  for (const file of sqlFiles) {
    const match = file.match(timestampRegex);

    if (!match) {
      throw new Error(
        `SAFETY REJECTED: Invalid migration filename "${file}".`
      );
    }

    const timestamp = match[1];

    if (seenTimestamps.has(timestamp)) {
      throw new Error(
        `SAFETY REJECTED: Duplicate timestamp "${timestamp}" in ` +
        `"${seenTimestamps.get(timestamp)}" and "${file}".`
      );
    }

    seenTimestamps.set(timestamp, file);
    validMigrations.push(file);
  }

  validMigrations.sort((a, b) => a.localeCompare(b));

  return validMigrations;
}

export function validateSafetyGuards(env = process.env) {
  if (env.DIGITALMUID_TEST_DATABASE_APPROVED !== "true") {
    throw new Error(
      "SAFETY REJECTED: DIGITALMUID_TEST_DATABASE_APPROVED must be true."
    );
  }

  const expectedDbName = env.DIGITALMUID_TEST_DATABASE_NAME;

  if (!expectedDbName || expectedDbName.trim() === "") {
    throw new Error(
      "SAFETY REJECTED: DIGITALMUID_TEST_DATABASE_NAME is required."
    );
  }

  const connectionString = env.POSTGRES_URL || env.DATABASE_URL;

  if (!connectionString || typeof connectionString !== "string") {
    throw new Error(
      "SAFETY REJECTED: POSTGRES_URL or DATABASE_URL is required."
    );
  }

  let parsed;

  try {
    parsed = new URL(connectionString);
  } catch (error) {
    throw new Error(
      `SAFETY REJECTED: Malformed connection URL: ${error.message}`
    );
  }

  const hostname = (parsed.hostname || "").trim().toLowerCase();
  const allowedHosts = ["localhost", "127.0.0.1", "postgres"];

  if (!allowedHosts.includes(hostname)) {
    throw new Error(
      `SAFETY REJECTED: External database hostname "${hostname}" ` +
      `is not allowed. Approved hosts: ${allowedHosts.join(", ")}.`
    );
  }

  return { expectedDbName, connectionString };
}

export async function runMigrations() {
  const safety = validateSafetyGuards(process.env);
  const migrationFiles = discoverAndValidateMigrations();

  const client = new Client({
    connectionString: safety.connectionString
  });

  try {
    await client.connect();

    const dbCheckResult = await client.query(
      "SELECT current_database() AS db_name;"
    );

    const actualDbName = dbCheckResult.rows[0].db_name;

    if (actualDbName !== safety.expectedDbName) {
      throw new Error(
        `SAFETY REJECTED: Connected to "${actualDbName}", ` +
        `but expected "${safety.expectedDbName}". Aborting.`
      );
    }

    console.log(
      "=== SAFETY GUARDS PASSED: TEST DATABASE VERIFIED ==="
    );
    console.log(
      `Applying ${migrationFiles.length} migrations...`
    );

    // The test fixture is mandatory. Never silently skip it.
    const fixturePath = path.resolve(
      process.cwd(),
      "tests/postgres_fixture.sql"
    );

    if (!fs.existsSync(fixturePath)) {
      throw new Error(
        "SAFETY REJECTED: Required tests/postgres_fixture.sql is missing."
      );
    }

    console.log("Applying standalone PostgreSQL test fixture...");

    const fixtureSql = fs.readFileSync(fixturePath, "utf8");
    await client.query(fixtureSql);

    console.log("Fixture applied successfully.");

    // Apply migrations in chronological order.
    const migrationsDir = path.resolve(
      process.cwd(),
      "supabase/migrations"
    );

    for (const file of migrationFiles) {
      const filePath = path.join(migrationsDir, file);

      if (!fs.existsSync(filePath)) {
        throw new Error(`Migration file not found: ${file}`);
      }

      console.log(`Applying migration: ${file}`);

      const sql = fs.readFileSync(filePath, "utf8");
      await client.query(sql);

      console.log(`Applied: ${file}`);
    }

    console.log(
      `SUCCESS: All ${migrationFiles.length} migrations applied.`
    );

    return {
      success: true,
      count: migrationFiles.length
    };

  } finally {
    await client.end().catch(() => {});
  }
}

// Run only when this file is executed directly.
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(
      import.meta.filename || new URL(import.meta.url).pathname
    )
) {
  runMigrations().catch(error => {
    console.error("Migration failed:", error.message);
    process.exitCode = 1;
  });
}
