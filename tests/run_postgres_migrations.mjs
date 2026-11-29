/**
 * DIGITALMUID V4.3 — STANDALONE POSTGRESQL MIGRATION RUNNER (SAFETY HARDENED)
 * Applies all 24 migration files in strict chronological dependency order
 * with strict fail-closed disposable database isolation guards.
 */

import fs from "fs";
import path from "path";
import pg from "pg";

const { Client } = pg;

const MIGRATION_FILES = [
  "20260826000001_prevent_duplicate_active_bookings.sql",
  "20260826000002_create_contact_messages_table.sql",
  "20260828000001_create_articles_table.sql",
  "20260830000001_create_videos_table.sql",
  "20260830000002_create_resources_table.sql",
  "20260830000003_create_frameworks_table.sql",
  "20260831000001_create_framework_categories_table.sql",
  "20260831000002_create_courses_table.sql",
  "20260906000001_create_course_enrollments_and_lesson_media.sql",
  "20260918000001_create_student_dashboard_foundation.sql",
  "20260918000002_harden_is_admin_and_profile_trigger.sql",
  "20260919000001_create_student_bookmarks_table.sql",
  "20260919000002_create_certificates_table.sql",
  "20260919000003_harden_certificate_issuance_rpc.sql",
  "20260921000001_atomic_course_payment_fulfillment.sql",
  "20260925000001_create_student_course_wishlist_table.sql",
  "20260925000002_fulfill_course_enrollment_wishlist_removal.sql",
  "20260926000001_create_consultation_products_table.sql",
  "20261107000001_student_id_and_invoices.sql",
  "20261107000002_concurrent_indexes.sql",
  "20261116000001_harden_consultation_rpc_amount_validation.sql",
  "20261116000002_harden_course_fulfillment_published_check.sql",
  "20261116000003_atomic_resource_payment_fulfillment.sql",
  "20261117000001_consultation_order_drafts.sql"
];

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
  if (!connectionString) {
    throw new Error("SAFETY REJECTED: POSTGRES_URL or DATABASE_URL environment variable is required.");
  }

  return { expectedDbName, connectionString };
}

async function runMigrations() {
  let safety;
  try {
    safety = validateSafetyGuards(process.env);
  } catch (err) {
    console.error("❌ SAFETY GUARD FAILURE:", err.message);
    process.exit(1);
  }

  const client = new Client({ connectionString: safety.connectionString });
  
  try {
    await client.connect();

    // Verify actual connected database matches expected disposable test database name
    const dbCheckResult = await client.query("SELECT current_database() AS db_name;");
    const actualDbName = dbCheckResult.rows[0].db_name;

    if (actualDbName !== safety.expectedDbName) {
      throw new Error(`SAFETY REJECTED: Connected to database "${actualDbName}", but expected designated isolated test database "${safety.expectedDbName}". Aborting to protect non-test environments.`);
    }

    console.log("=== SAFETY GUARDS PASSED: DISPOSABLE TEST DATABASE VERIFIED ===");
    console.log(`Applying migrations to isolated database: [REDACTED_IDENTITY]`);

    // Set config setting for cleanup safety
    await client.query(`SET LOCAL digitalmuid.expected_test_db = '${safety.expectedDbName}';`);

    // 1. Apply fixture
    const fixturePath = path.resolve(process.cwd(), "tests/postgres_fixture.sql");
    if (fs.existsSync(fixturePath)) {
      console.log("Applying standalone test fixture...");
      const fixtureSql = fs.readFileSync(fixturePath, "utf8");
      await client.query(fixtureSql);
      console.log("✅ Fixture applied successfully.");
    }

    // 2. Apply migrations in order
    const migrationsDir = path.resolve(process.cwd(), "supabase/migrations");
    for (const file of MIGRATION_FILES) {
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
    console.log("SUCCESS: ALL 24 MIGRATIONS APPLIED SUCCESSFULLY");
    console.log("========================================================");
  } catch (err) {
    console.error("❌ Migration failed with safety error:", err.message);
    process.exit(1);
  } finally {
    await client.end();
  }
}

// Only run if executed directly
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename || new URL(import.meta.url).pathname)) {
  runMigrations();
}
