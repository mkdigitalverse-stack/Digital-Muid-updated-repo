/**
 * DIGITALMUID V4.3 — SINGLE COHERENT CHRONOLOGICAL MIGRATION ORCHESTRATOR (SAFETY HARDENED)
 * File: tests/run_postgres_migrations.mjs
 *
 * Dynamically discovers, validates, and applies all timestamped migration files
 * in strict chronological order with:
 *   1. Strict fail-closed database isolation guards (approved host, exact DB name, clean-database catalog check)
 *   2. Mandatory pre-connection test fixture validation & single application (tests/postgres_fixture.sql)
 *   3. Exact-once migration execution ledger (public._migrations_ledger)
 *   4. Partitioned chronological staging:
 *      - Earlier migrations (< 20261107000001)
 *      - Legacy payment constraint & row seeding (with legacy statuses '  CAPTURED  ', 'canceled', '  PAID ', 'FAILED ')
 *      - Stage pre_a verification (executes supabase/tests/v4_3_isolated_verification_queries.sql -v verify_stage=pre_a)
 *      - Phase A migration (20261107000001_student_id_and_invoices.sql)
 *      - Stage post_a verification (asserts exact normalized statuses + executes verify_stage=post_a)
 *      - Phase B migration (20261107000002_concurrent_indexes.sql) outside any explicit transaction block
 *      - Stage post_b verification (asserts all 8 expected index names have indisvalid=true & indisready=true + executes verify_stage=post_b)
 *      - Remaining migrations (> 20261107000002)
 *   5. Final ledger reconciliation proving every migration in supabase/migrations was applied exactly once.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;

export const PHASE_A_MIGRATION = "20261107000001_student_id_and_invoices.sql";
export const PHASE_B_MIGRATION = "20261107000002_concurrent_indexes.sql";

export const EXPECTED_PHASE_B_INDEXES = [
  "idx_credit_notes_number",
  "idx_credit_notes_refund_id",
  "idx_credit_notes_payment_id",
  "idx_credit_notes_user_id",
  "idx_profiles_student_id",
  "idx_course_enrollments_enrollment_id",
  "idx_payments_invoice_number",
  "idx_payments_credit_note_number"
];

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

export function partitionChronologicalMigrationStages(migrationFiles) {
  if (!Array.isArray(migrationFiles) || migrationFiles.length === 0) {
    throw new Error("SAFETY REJECTED: Migration list must be a non-empty array.");
  }

  const idxA = migrationFiles.indexOf(PHASE_A_MIGRATION);
  const idxB = migrationFiles.indexOf(PHASE_B_MIGRATION);

  if (idxA === -1) {
    throw new Error(`SAFETY REJECTED: Required Phase A migration "${PHASE_A_MIGRATION}" is missing from migration plan.`);
  }
  if (idxB === -1) {
    throw new Error(`SAFETY REJECTED: Required Phase B migration "${PHASE_B_MIGRATION}" is missing from migration plan.`);
  }
  if (idxB !== idxA + 1) {
    throw new Error(`SAFETY REJECTED: Phase B migration "${PHASE_B_MIGRATION}" must immediately follow Phase A "${PHASE_A_MIGRATION}".`);
  }

  const prePhaseA = migrationFiles.slice(0, idxA);
  const phaseA = migrationFiles[idxA];
  const phaseB = migrationFiles[idxB];
  const postPhaseB = migrationFiles.slice(idxB + 1);

  assert.equal(
    prePhaseA.length + 1 + 1 + postPhaseB.length,
    migrationFiles.length,
    "Partitioned stage count must equal total migration count"
  );

  return {
    prePhaseA,
    phaseA,
    phaseB,
    postPhaseB
  };
}

export function splitPhaseBStatements(phaseBSql) {
  if (typeof phaseBSql !== "string" || phaseBSql.trim() === "") {
    throw new Error("SAFETY REJECTED: Phase B SQL content is empty.");
  }
  if (/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b\s*;/i.test(phaseBSql)) {
    throw new Error("SAFETY REJECTED: Phase B SQL must not contain explicit transaction block statements (BEGIN/COMMIT/ROLLBACK/SAVEPOINT).");
  }

  const statements = [];
  let current = "";
  let inDollarQuote = false;
  let dollarTag = "";
  let inSingleQuote = false;
  let inLineComment = false;

  for (let i = 0; i < phaseBSql.length; i++) {
    const ch = phaseBSql[i];
    const next = phaseBSql[i + 1] || "";

    if (inLineComment) {
      current += ch;
      if (ch === "\n") inLineComment = false;
      continue;
    }

    if (!inSingleQuote && !inDollarQuote && ch === "-" && next === "-") {
      inLineComment = true;
      current += ch;
      continue;
    }

    if (!inDollarQuote && ch === "'") {
      current += ch;
      if (inSingleQuote && next === "'") {
        current += next;
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }

    if (!inSingleQuote && ch === "$") {
      const rest = phaseBSql.slice(i);
      const match = rest.match(/^\$([A-Za-z0-9_]*)\$/);
      if (match) {
        const tag = match[0];
        if (!inDollarQuote) {
          inDollarQuote = true;
          dollarTag = tag;
          current += tag;
          i += tag.length - 1;
          continue;
        } else if (tag === dollarTag) {
          inDollarQuote = false;
          dollarTag = "";
          current += tag;
          i += tag.length - 1;
          continue;
        }
      }
    }

    if (!inSingleQuote && !inDollarQuote && ch === ";") {
      current += ch;
      const trimmed = current.trim();
      const nonCommentLines = trimmed
        .split("\n")
        .map(l => l.trim())
        .filter(l => l.length > 0 && !l.startsWith("--"));
      if (nonCommentLines.length > 0) {
        statements.push(trimmed);
      }
      current = "";
      continue;
    }

    current += ch;
  }

  const concurrentStatements = statements.filter(s => /CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY/i.test(s));
  assert.equal(
    concurrentStatements.length,
    8,
    "Phase B must contain exactly 8 standalone CREATE [UNIQUE] INDEX CONCURRENTLY statements"
  );

  return statements;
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

export function validateServerVersion17(versionInfo) {
  if (!versionInfo || typeof versionInfo !== "object" || Array.isArray(versionInfo)) {
    throw new Error("SAFETY REJECTED: PostgreSQL server version query returned invalid row shape.");
  }
  const fullVersion = typeof versionInfo.full_version === "string" ? versionInfo.full_version.trim() : "";
  const serverVersion = typeof versionInfo.server_version === "string" ? versionInfo.server_version.trim() : "";
  const majorNum = validateStrictNonNegativeInteger(versionInfo.major_version, "server_version_major");

  if (!fullVersion || !fullVersion.startsWith("PostgreSQL ")) {
    throw new Error(`SAFETY REJECTED: Unexpected PostgreSQL version() output: "${fullVersion || "<empty>"}".`);
  }
  if (!serverVersion) {
    throw new Error("SAFETY REJECTED: Empty server_version returned by PostgreSQL server.");
  }
  if (majorNum !== 17) {
    throw new Error(`SAFETY REJECTED: Expected PostgreSQL server major version 17, but connected server reported major version ${majorNum} (${serverVersion}). Aborting.`);
  }
  return { fullVersion, serverVersion, majorVersion: majorNum };
}

export function validateDockerBridgeEnv(env = process.env) {
  const rawAllow = env.DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE;
  const rawCidr = env.DIGITALMUID_LOCAL_DOCKER_CIDR;
  const rawServerIp = env.DIGITALMUID_LOCAL_DOCKER_SERVER_IP;

  if (rawAllow === undefined || rawAllow === "" || rawAllow === "false") {
    if (rawCidr !== undefined && String(rawCidr).trim() !== "") {
      throw new Error("SAFETY REJECTED: DIGITALMUID_LOCAL_DOCKER_CIDR was set without DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE='true'.");
    }
    if (rawServerIp !== undefined && String(rawServerIp).trim() !== "") {
      throw new Error("SAFETY REJECTED: DIGITALMUID_LOCAL_DOCKER_SERVER_IP was set without DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE='true'.");
    }
    return { allowDockerBridge: false, dockerCidr: null, serverIp: null };
  }

  if (rawAllow !== "true") {
    throw new Error(`SAFETY REJECTED: DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE must be 'true' or 'false', got "${rawAllow}".`);
  }

  if (typeof rawCidr !== "string" || rawCidr.trim() === "" || /\r|\n/.test(rawCidr)) {
    throw new Error("SAFETY REJECTED: DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE='true' requires an explicit valid single-line RFC1918 DIGITALMUID_LOCAL_DOCKER_CIDR.");
  }

  const cidr = rawCidr.trim();
  const match = cidr.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/);
  if (!match) {
    throw new Error(`SAFETY REJECTED: Invalid DIGITALMUID_LOCAL_DOCKER_CIDR format "${cidr}". Expected strict IPv4 CIDR (e.g. 172.18.0.0/16).`);
  }

  const octetStrs = [match[1], match[2], match[3], match[4]];
  const prefixStr = match[5];
  if (octetStrs.some(s => s.length > 1 && s.startsWith("0")) || (prefixStr.length > 1 && prefixStr.startsWith("0"))) {
    throw new Error(`SAFETY REJECTED: Leading-zero octets or prefix are not permitted in CIDR "${cidr}".`);
  }

  const octets = octetStrs.map(Number);
  const prefix = Number(prefixStr);
  if (octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) {
    throw new Error(`SAFETY REJECTED: Out-of-range IPv4 octet in DIGITALMUID_LOCAL_DOCKER_CIDR "${cidr}".`);
  }
  if (!Number.isInteger(prefix) || prefix < 16 || prefix > 32) {
    throw new Error(`SAFETY REJECTED: DIGITALMUID_LOCAL_DOCKER_CIDR "${cidr}" prefix /${prefix} is outside allowed /16../32 range.`);
  }

  const isRfc1918 =
    octets[0] === 10 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168);

  if (!isRfc1918) {
    throw new Error(`SAFETY REJECTED: DIGITALMUID_LOCAL_DOCKER_CIDR "${cidr}" is not a private RFC1918 subnet.`);
  }

  const ipUint32 = ((octets[0] << 24) >>> 0) + ((octets[1] << 16) >>> 0) + ((octets[2] << 8) >>> 0) + octets[3];
  const mask = prefix === 0 ? 0 : ((0xFFFFFFFF << (32 - prefix)) >>> 0);
  if (prefix < 32 && ((ipUint32 & mask) >>> 0) !== ipUint32) {
    throw new Error(`SAFETY REJECTED: DIGITALMUID_LOCAL_DOCKER_CIDR "${cidr}" has non-zero host bits (must be a canonical network address).`);
  }

  if (typeof rawServerIp !== "string" || rawServerIp.trim() === "" || /\r|\n/.test(rawServerIp)) {
    throw new Error("SAFETY REJECTED: DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE='true' requires a valid single-line DIGITALMUID_LOCAL_DOCKER_SERVER_IP.");
  }

  const serverIp = rawServerIp.trim();
  const ipMatch = serverIp.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipMatch) {
    throw new Error(`SAFETY REJECTED: Invalid DIGITALMUID_LOCAL_DOCKER_SERVER_IP format "${serverIp}".`);
  }
  const sOctetStrs = [ipMatch[1], ipMatch[2], ipMatch[3], ipMatch[4]];
  if (sOctetStrs.some(s => s.length > 1 && s.startsWith("0"))) {
    throw new Error(`SAFETY REJECTED: Leading-zero octets are not permitted in server IP "${serverIp}".`);
  }
  const sOctets = sOctetStrs.map(Number);
  if (sOctets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) {
    throw new Error(`SAFETY REJECTED: Out-of-range octet in server IP "${serverIp}".`);
  }

  const sIpUint32 = ((sOctets[0] << 24) >>> 0) + ((sOctets[1] << 16) >>> 0) + ((sOctets[2] << 8) >>> 0) + sOctets[3];
  if (prefix < 32) {
    if (((sIpUint32 & mask) >>> 0) !== ((ipUint32 & mask) >>> 0)) {
      throw new Error(`SAFETY REJECTED: Server IP "${serverIp}" does not belong to Docker CIDR "${cidr}".`);
    }
  } else {
    if (sIpUint32 !== ipUint32) {
      throw new Error(`SAFETY REJECTED: Server IP "${serverIp}" does not match host CIDR "${cidr}".`);
    }
  }

  return { allowDockerBridge: true, dockerCidr: cidr, serverIp };
}

export function validatePostgresServerIp(actualServerAddr, dockerBridgeConfig) {
  if (!dockerBridgeConfig || dockerBridgeConfig.allowDockerBridge !== true) {
    return true;
  }
  if (typeof actualServerAddr !== "string" || actualServerAddr.trim() === "") {
    throw new Error("SAFETY REJECTED: PostgreSQL server address is missing while local Docker bridge opt-in is enabled.");
  }
  if (actualServerAddr !== dockerBridgeConfig.serverIp) {
    throw new Error(`SAFETY REJECTED: Connected PostgreSQL server address ("${actualServerAddr}") does not match expected Docker server IP ("${dockerBridgeConfig.serverIp}").`);
  }
  return true;
}

export function validateDockerNetworkInspection({
  netName,
  driver,
  subnet,
  containerIp,
  pgServerAddr
} = {}) {
  if (typeof netName !== "string" || netName.trim() === "" || /\r|\n/.test(netName) || !/^[A-Za-z0-9_.-]+$/.test(netName)) {
    throw new Error(`SAFETY REJECTED: Docker network name "${String(netName)}" failed single-line allowlist validation.`);
  }
  if (typeof driver !== "string" || driver !== "bridge" || /\r|\n/.test(driver)) {
    throw new Error(`SAFETY REJECTED: Docker network "${netName}" driver is "${String(driver)}", expected "bridge".`);
  }
  if (typeof subnet !== "string" || subnet.trim() === "" || /\r|\n/.test(subnet)) {
    throw new Error("SAFETY REJECTED: Docker network subnet is missing or contains invalid newline characters.");
  }
  if (typeof containerIp !== "string" || containerIp.trim() === "" || /\r|\n/.test(containerIp)) {
    throw new Error("SAFETY REJECTED: Docker container IP is missing or contains invalid newline characters.");
  }

  const dockerBridgeConfig = validateDockerBridgeEnv({
    DIGITALMUID_ALLOW_LOCAL_DOCKER_BRIDGE: "true",
    DIGITALMUID_LOCAL_DOCKER_CIDR: subnet,
    DIGITALMUID_LOCAL_DOCKER_SERVER_IP: containerIp
  });

  if (pgServerAddr !== undefined && pgServerAddr !== null) {
    if (typeof pgServerAddr !== "string" || /\r|\n/.test(pgServerAddr)) {
      throw new Error("SAFETY REJECTED: PostgreSQL server address contains invalid characters.");
    }
    validatePostgresServerIp(pgServerAddr, dockerBridgeConfig);
  }

  return {
    netName,
    driver,
    ...dockerBridgeConfig
  };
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

async function applyMigrationOnce(client, migrationsDir, file, stageName, executionOrderRef) {
  const filePath = path.join(migrationsDir, file);
  if (!fs.existsSync(filePath)) {
    throw new Error(`SAFETY REJECTED: Migration file not found: ${filePath}`);
  }

  const dupRes = await client.query(
    "SELECT execution_order, stage FROM public._migrations_ledger WHERE filename = $1;",
    [file]
  );
  if (dupRes.rows.length > 0) {
    throw new Error(
      `SAFETY REJECTED: Migration "${file}" was already applied at order ${dupRes.rows[0].execution_order} (stage=${dupRes.rows[0].stage}). Duplicate replay is strictly prohibited.`
    );
  }

  const sql = fs.readFileSync(filePath, "utf8");
  console.log(`[${stageName}] Applying migration (#${executionOrderRef.current + 1}): ${file}...`);

  if (file === PHASE_B_MIGRATION) {
    // Phase B MUST execute outside any explicit transaction block so CREATE INDEX CONCURRENTLY runs natively
    const statements = splitPhaseBStatements(sql);
    for (let idx = 0; idx < statements.length; idx++) {
      const stmt = statements[idx];
      await client.query(stmt);
    }
  } else {
    await client.query(sql);
  }

  executionOrderRef.current += 1;
  await client.query(
    "INSERT INTO public._migrations_ledger (filename, execution_order, stage) VALUES ($1, $2, $3);",
    [file, executionOrderRef.current, stageName]
  );
  console.log(`✅ [${stageName}] Applied migration (#${executionOrderRef.current}): ${file}`);
}

function runIsolatedVerificationSqlStage(connectionString, stage, dockerBridgeConfig = { allowDockerBridge: false, dockerCidr: null }) {
  const allowedStages = ["pre_a", "post_a", "post_b"];
  if (!allowedStages.includes(stage)) {
    throw new Error(`SAFETY REJECTED: Invalid verification stage "${stage}".`);
  }

  const verifSqlPath = path.resolve(process.cwd(), "supabase/tests/v4_3_isolated_verification_queries.sql");
  if (!fs.existsSync(verifSqlPath)) {
    throw new Error(`SAFETY REJECTED: Verification SQL file missing at ${verifSqlPath}.`);
  }

  const psqlArgs = [
    connectionString,
    "-v", "ON_ERROR_STOP=1",
    "-v", `verify_stage=${stage}`
  ];

  if (dockerBridgeConfig.allowDockerBridge) {
    psqlArgs.push(
      "-v", "allow_local_docker_bridge=true",
      "-v", `local_docker_cidr=${dockerBridgeConfig.dockerCidr}`
    );
  }

  psqlArgs.push("-f", verifSqlPath);

  console.log(`=== EXECUTING ISOLATED VERIFICATION QUERIES (verify_stage=${stage}, docker_bridge=${dockerBridgeConfig.allowDockerBridge ? dockerBridgeConfig.dockerCidr : "disabled"}) ===`);
  execFileSync(
    "psql",
    psqlArgs,
    {
      stdio: "inherit",
      env: process.env
    }
  );
  console.log(`✅ Verification SQL stage "${stage}" passed.`);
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

  const verifSqlPath = path.resolve(process.cwd(), "supabase/tests/v4_3_isolated_verification_queries.sql");
  if (!fs.existsSync(verifSqlPath)) {
    throw new Error(`SAFETY REJECTED: Mandatory verification SQL not found at ${verifSqlPath}. Aborting before database connection.`);
  }

  const safety = validateSafetyGuards(process.env);
  const dockerBridgeConfig = validateDockerBridgeEnv(process.env);
  const migrationFiles = discoverAndValidateMigrations();
  const stages = partitionChronologicalMigrationStages(migrationFiles);

  const client = new Client({ connectionString: safety.connectionString });
  
  try {
    await client.connect();

    const dbCheckResult = await client.query("SELECT current_database() AS db_name;");
    if (!dbCheckResult.rows || dbCheckResult.rows.length !== 1 || !dbCheckResult.rows[0].db_name) {
      throw new Error("SAFETY REJECTED: Could not verify the connected database identity.");
    }
    const actualDbName = dbCheckResult.rows[0].db_name;

    validateDatabaseIdentity(actualDbName, safety.expectedDbName);

    // Explicitly query and assert actual PostgreSQL 17 server version via SQL
    const showVerRes = await client.query("SHOW server_version;");
    const versionCheckRes = await client.query(`
      SELECT
        pg_catalog.version() AS full_version,
        pg_catalog.current_setting('server_version') AS server_version,
        (pg_catalog.current_setting('server_version_num')::integer / 10000) AS major_version;
    `);
    const verifiedVersion = validateServerVersion17(versionCheckRes.rows?.[0]);
    console.log("=== POSTGRESQL SERVER VERSION VERIFIED ===");
    console.log(`SELECT version(): ${verifiedVersion.fullVersion}`);
    console.log(`SHOW server_version: ${showVerRes.rows?.[0]?.server_version ?? verifiedVersion.serverVersion}`);
    console.log(`Major version asserted: ${verifiedVersion.majorVersion}`);

    const srvAddrRes = await client.query("SELECT COALESCE(host(pg_catalog.inet_server_addr()), 'unix-socket') AS srv_addr;");
    const actualSrvAddr = srvAddrRes.rows?.[0]?.srv_addr;
    validatePostgresServerIp(actualSrvAddr, dockerBridgeConfig);
    if (dockerBridgeConfig.allowDockerBridge) {
      console.log(`Verified PostgreSQL inet_server_addr() matches expected Docker container IP: ${actualSrvAddr}`);
    }

    // Comprehensive pre-fixture system catalog cleanliness check using array_agg() and logical OR condition for typrelid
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
    console.log(`Orchestrating ${migrationFiles.length} chronological migrations across staged verification gates...`);

    // -------------------------------------------------------------------------
    // STAGE 1: Apply standalone test fixture exactly once & initialize ledger
    // -------------------------------------------------------------------------
    console.log("Stage 1: Applying standalone test fixture (tests/postgres_fixture.sql)...");
    await client.query(fixtureSql);
    await client.query(`
      CREATE TABLE public._migrations_ledger (
        filename TEXT PRIMARY KEY,
        execution_order INTEGER UNIQUE NOT NULL,
        stage TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    console.log("✅ Stage 1 Complete: Fixture applied and _migrations_ledger initialized.");

    const migrationsDir = path.resolve(process.cwd(), "supabase/migrations");
    const executionOrderRef = { current: 0 };

    // -------------------------------------------------------------------------
    // STAGE 2: Apply all earlier migrations (< 20261107000001) chronologically
    // -------------------------------------------------------------------------
    console.log(`Stage 2: Applying ${stages.prePhaseA.length} earlier migrations in chronological order...`);
    for (const file of stages.prePhaseA) {
      await applyMigrationOnce(client, migrationsDir, file, "pre_phase_a", executionOrderRef);
    }
    assert.equal(executionOrderRef.current, stages.prePhaseA.length, "Earlier migration count mismatch");
    console.log(`✅ Stage 2 Complete: All ${stages.prePhaseA.length} earlier migrations applied.`);

    // -------------------------------------------------------------------------
    // STAGE 3: Seed valid legacy rows using actual legacy schema & run pre_a
    // -------------------------------------------------------------------------
    console.log("Stage 3: Seeding pre-Phase-A profiles, enrollments, legacy payment constraints, and unnormalized legacy payment statuses...");
    await client.query(`
      INSERT INTO public.profiles (id, full_name)
      VALUES
        ('10000000-0000-4000-8000-000000000001'::uuid, 'Aarav Sharma'),
        ('10000000-0000-4000-8000-000000000002'::uuid, 'Priya Verma')
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.courses (id, title, slug, description, level, duration, price, status)
      VALUES (
        '11000000-0000-4000-8000-000000000011'::uuid,
        'Legacy Baseline Architecture Course',
        'legacy-baseline-architecture-course',
        'Pre-Phase-A baseline course for enrollment backfill verification',
        'Intermediate',
        '8 Weeks',
        1180.00,
        'published'
      )
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.course_enrollments (id, user_id, course_id, status, source, order_id)
      VALUES
        (
          '12000000-0000-4000-8000-000000000121'::uuid,
          '10000000-0000-4000-8000-000000000001'::uuid,
          '11000000-0000-4000-8000-000000000011'::uuid,
          'active',
          'purchase',
          'ord_fresh_001'
        ),
        (
          '12000000-0000-4000-8000-000000000122'::uuid,
          '10000000-0000-4000-8000-000000000002'::uuid,
          '11000000-0000-4000-8000-000000000011'::uuid,
          'active',
          'purchase',
          'ord_fresh_002'
        )
      ON CONFLICT (id) DO NOTHING;

      ALTER TABLE public.payments
        DROP CONSTRAINT IF EXISTS payments_amount_check,
        ADD CONSTRAINT payments_amount_check CHECK (amount > 0);

      ALTER TABLE public.payments
        DROP CONSTRAINT IF EXISTS payments_status_check,
        ADD CONSTRAINT payments_status_check CHECK (
          LOWER(BTRIM(status, E' \\t\\n\\r\\f\\v')) IN ('captured', 'paid', 'canceled', 'cancelled', 'failed', 'refunded', 'pending')
        );

      INSERT INTO public.payments (
        id, user_id, item_type, item_id, item_title,
        amount, currency, razorpay_order_id, razorpay_payment_id, status, created_at
      ) VALUES
        (
          '10000000-0000-4000-8000-000000000101'::uuid,
          '10000000-0000-4000-8000-000000000001'::uuid,
          'course',
          '11000000-0000-4000-8000-000000000011'::uuid,
          'Legacy Fresh Baseline Course 1',
          1180.00,
          'INR',
          'ord_fresh_001',
          'pay_fresh_001',
          '  CAPTURED  ',
          NOW() - INTERVAL '3 days'
        ),
        (
          '10000000-0000-4000-8000-000000000102'::uuid,
          '10000000-0000-4000-8000-000000000002'::uuid,
          'course',
          '11000000-0000-4000-8000-000000000011'::uuid,
          'Legacy Fresh Baseline Course 2',
          590.00,
          'INR',
          'ord_fresh_002',
          'pay_fresh_002',
          '  PAID ',
          NOW() - INTERVAL '2 days'
        ),
        (
          '10000000-0000-4000-8000-000000000103'::uuid,
          '10000000-0000-4000-8000-000000000001'::uuid,
          'course',
          '11000000-0000-4000-8000-000000000011'::uuid,
          'Legacy Canceled Spelling Payment',
          499.00,
          'INR',
          'ord_legacy_canceled_01',
          'pay_legacy_canceled_01',
          'canceled',
          NOW() - INTERVAL '1 day'
        ),
        (
          '10000000-0000-4000-8000-000000000104'::uuid,
          '10000000-0000-4000-8000-000000000002'::uuid,
          'course',
          '11000000-0000-4000-8000-000000000011'::uuid,
          'Legacy Uppercase Failed Payment',
          299.00,
          'INR',
          'ord_legacy_failed_01',
          'pay_legacy_failed_01',
          '  FAILED ',
          NOW() - INTERVAL '12 hours'
        );
    `);

    runIsolatedVerificationSqlStage(safety.connectionString, "pre_a", dockerBridgeConfig);
    console.log("✅ Stage 3 Complete: Legacy rows seeded and pre_a verification passed.");

    // -------------------------------------------------------------------------
    // STAGE 4: Apply Phase A exactly once and run post_a verification
    // -------------------------------------------------------------------------
    console.log("Stage 4: Applying Phase A migration and verifying post_a...");
    await applyMigrationOnce(client, migrationsDir, stages.phaseA, "phase_a", executionOrderRef);

    // Explicitly assert the exact normalized status and backfilled invoice_number of each seeded legacy payment row after Phase A
    const normRes = await client.query(`
      SELECT razorpay_payment_id, status, invoice_number
      FROM public.payments
      WHERE razorpay_payment_id IN (
        'pay_fresh_001',
        'pay_fresh_002',
        'pay_legacy_canceled_01',
        'pay_legacy_failed_01'
      )
      ORDER BY razorpay_payment_id ASC;
    `);
    const rowMap = new Map(normRes.rows.map(r => [r.razorpay_payment_id, r]));
    assert.equal(rowMap.get("pay_fresh_001")?.status, "captured", "pay_fresh_001 status must normalize from '  CAPTURED  ' to 'captured'");
    assert.match(rowMap.get("pay_fresh_001")?.invoice_number || "", /^DM\/\d{2}-\d{2}\/\d{4,}$/, "pay_fresh_001 must have a backfilled invoice_number");
    assert.equal(rowMap.get("pay_fresh_002")?.status, "paid", "pay_fresh_002 status must normalize from '  PAID ' to 'paid'");
    assert.match(rowMap.get("pay_fresh_002")?.invoice_number || "", /^DM\/\d{2}-\d{2}\/\d{4,}$/, "pay_fresh_002 must have a backfilled invoice_number");
    assert.equal(rowMap.get("pay_legacy_canceled_01")?.status, "cancelled", "pay_legacy_canceled_01 status must normalize from 'canceled' to 'cancelled'");
    assert.equal(rowMap.get("pay_legacy_canceled_01")?.invoice_number, null, "pay_legacy_canceled_01 must not have an invoice_number");
    assert.equal(rowMap.get("pay_legacy_failed_01")?.status, "failed", "pay_legacy_failed_01 status must normalize from '  FAILED ' to 'failed'");
    assert.equal(rowMap.get("pay_legacy_failed_01")?.invoice_number, null, "pay_legacy_failed_01 must not have an invoice_number");

    runIsolatedVerificationSqlStage(safety.connectionString, "post_a", dockerBridgeConfig);
    console.log("✅ Stage 4 Complete: Phase A applied, legacy status normalization verified, and post_a verification passed.");

    // -------------------------------------------------------------------------
    // STAGE 5: Apply Phase B outside an explicit transaction and run post_b
    // -------------------------------------------------------------------------
    console.log("Stage 5: Applying Phase B concurrent index migration outside any explicit transaction...");
    await applyMigrationOnce(client, migrationsDir, stages.phaseB, "phase_b", executionOrderRef);

    // Explicitly verify all 8 expected index names and assert both indisvalid and indisready are true
    const idxCheckRes = await client.query(`
      SELECT
        c.relname AS index_name,
        i.indisvalid AS is_valid,
        i.indisready AS is_ready
      FROM pg_catalog.pg_index i
      JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
      JOIN pg_catalog.pg_namespace nc ON nc.oid = c.relnamespace
      WHERE nc.nspname = 'public'
        AND c.relname = ANY($1::text[])
      ORDER BY c.relname ASC;
    `, [EXPECTED_PHASE_B_INDEXES]);

    assert.equal(
      idxCheckRes.rows.length,
      EXPECTED_PHASE_B_INDEXES.length,
      `Expected all ${EXPECTED_PHASE_B_INDEXES.length} Phase B indexes to exist in public schema`
    );

    const foundIndexNames = idxCheckRes.rows.map(r => r.index_name);
    for (const expectedName of EXPECTED_PHASE_B_INDEXES) {
      assert.ok(foundIndexNames.includes(expectedName), `Missing expected Phase B index: ${expectedName}`);
    }
    for (const idxRow of idxCheckRes.rows) {
      assert.equal(idxRow.is_valid, true, `Phase B index "${idxRow.index_name}" must have indisvalid = true`);
      assert.equal(idxRow.is_ready, true, `Phase B index "${idxRow.index_name}" must have indisready = true`);
    }

    runIsolatedVerificationSqlStage(safety.connectionString, "post_b", dockerBridgeConfig);
    console.log("✅ Stage 5 Complete: Phase B applied non-transactionally, all 8 indexes verified valid & ready, and post_b passed.");

    // -------------------------------------------------------------------------
    // STAGE 6: Apply all remaining migrations (> 20261107000002) exactly once
    // -------------------------------------------------------------------------
    console.log(`Stage 6: Applying ${stages.postPhaseB.length} remaining migrations in chronological order...`);
    for (const file of stages.postPhaseB) {
      await applyMigrationOnce(client, migrationsDir, file, "post_phase_b", executionOrderRef);
    }

    // -------------------------------------------------------------------------
    // STAGE 7: Verify migration execution ledger (exactly-once proof)
    // -------------------------------------------------------------------------
    const ledgerRes = await client.query(
      "SELECT filename, execution_order, stage FROM public._migrations_ledger ORDER BY execution_order ASC;"
    );
    assert.equal(
      ledgerRes.rows.length,
      migrationFiles.length,
      `Migration ledger row count (${ledgerRes.rows.length}) must exactly match discovered migrations (${migrationFiles.length})`
    );
    for (let i = 0; i < migrationFiles.length; i++) {
      assert.equal(
        ledgerRes.rows[i].filename,
        migrationFiles[i],
        `Ledger order mismatch at position ${i + 1}: expected ${migrationFiles[i]}, got ${ledgerRes.rows[i].filename}`
      );
      assert.equal(
        Number(ledgerRes.rows[i].execution_order),
        i + 1,
        `Ledger execution_order must be contiguous 1..${migrationFiles.length}`
      );
    }

    console.log("\n========================================================");
    console.log(`SUCCESS: ALL ${migrationFiles.length} MIGRATIONS APPLIED EXACTLY ONCE AND VERIFIED`);
    console.log("========================================================");
    return {
      success: true,
      count: migrationFiles.length,
      ledger: ledgerRes.rows
    };
  } finally {
    await client.end().catch(() => {});
  }
}

// Only run if executed directly (portable check using fileURLToPath)
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runMigrations().catch(err => {
    console.error("❌ Migration orchestration failed with safety error:", err.message);
    process.exit(1);
  });
}
