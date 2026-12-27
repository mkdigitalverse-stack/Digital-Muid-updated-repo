# DigitalMuid V4.3 — Staging PostgreSQL Role, Bootstrap & Connection Guide

> **Safety Notice:** This guide applies **exclusively** to an isolated non-Supabase PostgreSQL 17 staging database named `digitalmuid_v43_isolated_test`. Never run `supabase/staging_bootstrap.sql` or connect Option C to production Supabase or any other active Supabase project.

---

## 1. Zero Runtime DDL Policy

`server/pgStagingAdapter.js` no longer executes any `CREATE POLICY`, `DROP POLICY`, `GRANT`, or `REVOKE` statements at application startup or shutdown. All roles, RLS policies, and least-privilege table grants must be provisioned explicitly before starting the staging server using `supabase/staging_bootstrap.sql`.

This allows the Node.js staging runtime to connect with a **non-owner, non-superuser, `NOINHERIT` login role** that cannot alter schema, drop policies, or escalate privileges.

---

## 2. Required PostgreSQL Roles

| Role | Type | Privileges | Purpose |
| :--- | :--- | :--- | :--- |
| **Migrator / Owner role** (e.g., Neon branch owner or `digitalmuid_staging_migrator`) | `LOGIN` (`NOSUPERUSER`) | Database/schema owner of `public` application tables, sequences, and functions (used only during manual migrations & bootstrap) | Runs `tests/postgres_fixture.sql`, all 33 chronologically discovered migrations in `supabase/migrations/`, and `supabase/staging_bootstrap.sql`. Never used by the Node.js app. |
| `digitalmuid_staging_app` | `LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION` | `CONNECT` on DB, `USAGE` on `public`/`auth`, and membership in `anon`, `authenticated`, `service_role`. **Zero direct table grants, no DDL, and no table ownership.** | Runtime connection role used in `STAGING_DATABASE_URL`. All queries, auth routes, and schema introspection execute via transaction-local `SET LOCAL ROLE`. |
| `anon` | `NOLOGIN NOSUPERUSER NOBYPASSRLS` | Least-privilege caller grants governed by RLS: **`SELECT`-only** on `availability_rules`, `site_settings`, and public catalog tables; `INSERT`-only on `crm_leads`; **zero access** to `payments`, `credit_notes`, `bookings`, `coupon_redemptions`, `resource_purchases`, and all 7 restricted internal/service-role-only tables. | Assumed via `SET LOCAL ROLE anon` for unauthenticated frontend queries/RPCs. |
| `authenticated` | `NOLOGIN NOSUPERUSER NOBYPASSRLS` | Least-privilege caller grants governed by RLS: **`SELECT`-only** on `payments`, `credit_notes`, and `bookings`; **RLS-gated reads/writes** (`SELECT, INSERT, UPDATE, DELETE` restricted to `public.is_admin()` for writes) on `availability_rules` and `site_settings`; **zero access** to all 7 restricted internal/service-role-only tables; owner/admin RLS-checked access on remaining caller tables. | Assumed via `SET LOCAL ROLE authenticated` with server-verified HMAC JWT claims (`request.jwt.claim.sub`, `request.jwt.claims`). |
| `service_role` | `NOLOGIN NOSUPERUSER` (`BYPASSRLS` optional) | `SELECT, INSERT, UPDATE` on `auth.users` (no `DELETE`/`TRUNCATE`), owner-scoped DML/EXECUTE on application `public` tables/sequences/functions (including all 7 restricted internal/service-role-only tables), plus explicit `FOR ALL TO service_role USING (true) WITH CHECK (true)` RLS policies on all RLS-enabled `public` tables. | Assumed via `SET LOCAL ROLE service_role` by server-side fulfillment, invoice, auth, metadata introspection, and admin services. |

### Table Classification & Privilege Matrix (34 Public Tables)

- **Public Configuration Tables (`availability_rules`, `site_settings` — Migration 33):**
  - `anon`: **`SELECT`-only** (required for consultation slot scheduler and public site contact/branding metadata; `INSERT`, `UPDATE`, and `DELETE` are explicitly revoked and excluded from broad anon loops).
  - `authenticated`: `SELECT, INSERT, UPDATE, DELETE` granted at table level, strictly governed by RLS (`Public Read` allows `SELECT`; `Admin All` restricts `INSERT`/`UPDATE`/`DELETE` exclusively to callers passing `public.is_admin()`).
  - `service_role`: full DML (`SELECT, INSERT, UPDATE, DELETE`) + explicit service-role RLS policy.
- **27 Caller-Accessible Public Tables (`ALLOWED_PUBLIC_TABLES`):** Exposed via `/api/staging/query` strictly under caller-scoped `SET LOCAL ROLE anon|authenticated` and PostgreSQL RLS (includes `availability_rules` and `site_settings`).
- **7 Restricted Internal / Service-Role-Only Tables (Revoked from `anon` and `authenticated`; excluded from `ALLOWED_PUBLIC_TABLES`):**
  1. `_migrations_ledger` (internal migration execution ledger)
  2. `invoice_series` (atomic GST invoice sequence ledger)
  3. `credit_note_series` (atomic credit-note sequence ledger)
  4. `email_dispatch_logs` (internal email dispatch audit log)
  5. `consultation_order_drafts` (server-only checkout recovery drafts; `FORCE ROW LEVEL SECURITY`)
  6. `consultation_reservations` (server-only atomic GiST slot holds)
  7. `email_logs` (server-only email delivery idempotency ledger)

### Role, Ownership & Non-Superuser Prerequisites
- **No `SUPERUSER` required**: Managed PostgreSQL services (such as Neon, RDS, and Cloud SQL) do not grant `SUPERUSER` and typically disallow `ALTER ROLE ... BYPASSRLS`.
- **`BYPASSRLS` reconciliation across fixture and bootstrap**:
  - `tests/postgres_fixture.sql` strictly enforces `NOBYPASSRLS` on `anon` and `authenticated`, while allowing `service_role` and `supabase_admin` to fall back to `NOBYPASSRLS` when `insufficient_privilege` is raised on non-superuser hosts.
  - `supabase/staging_bootstrap.sql` catches `insufficient_privilege` on `ALTER ROLE service_role BYPASSRLS` and installs explicit `Staging Service Role Full Access` policies on every owner-managed RLS-enabled `public` table—including `public.consultation_order_drafts` (`FORCE ROW LEVEL SECURITY`).
- **Role creation prerequisite**: The migrator role must either have `CREATEROLE` OR an administrator must pre-create the `NOLOGIN NOSUPERUSER` roles (`anon`, `authenticated`, `service_role`, `supabase_admin`) via the managed PostgreSQL console and grant membership in `anon, authenticated, service_role` to both the migrator role and `digitalmuid_staging_app`.
- **Object ownership & extension safety**: All `public` application tables, sequences, and functions created by the 33 migrations must be owned by the migrator role executing `supabase/staging_bootstrap.sql`. `supabase/staging_bootstrap.sql` explicitly scopes table, sequence, and function grants using `pg_has_role(current_user, owner, 'MEMBER')` and excludes extension-owned objects (`pg_depend.deptype = 'e'`) so extension routines owned by platform superusers (e.g., `pgcrypto`, `btree_gist`, `uuid-ossp`) do not cause `permission denied` failures.

---

## 3. Required PostgreSQL Extensions

The 33 migrations require:
- `pgcrypto` (bcrypt password hashing via `crypt()` / `gen_salt('bf', 10)` and UUID generation; extension functions are executable by `PUBLIC` by default)
- `btree_gist` (exclusion constraints for consultation reservation slot locking)
- `uuid-ossp` (UUID helpers where referenced)

---

## 4. Connection Mode, Pooling & TLS

| Operation | Connection Mode | Rationale |
| :--- | :--- | :--- |
| Applying `tests/postgres_fixture.sql`, all 33 migrations & `supabase/staging_bootstrap.sql` | **Direct (non-pooled) connection** as migrator/owner role | Supports DDL, `CREATE INDEX CONCURRENTLY`, and explicit transaction blocks cleanly. |
| Running the Express staging server (`STAGING_DATABASE_URL`) | **Direct/session OR PgBouncer transaction pooling** (e.g., Neon `-pooler`) as `digitalmuid_staging_app` (`NOINHERIT`) | Every adapter query, RPC, auth route, and `information_schema` lookup runs inside `BEGIN ... verifyStagingDatabaseTarget ... SET LOCAL ROLE ... set_config(..., true) ... COMMIT/ROLLBACK`. Because `SET LOCAL` and `set_config(..., true)` are transaction-scoped, pooled connections never leak role or JWT state across requests. |

### Mandatory Security Guardrails on `STAGING_DATABASE_URL`
- Database name in the connection URI **must** be `digitalmuid_v43_isolated_test`.
- Hostname **must** exactly match `STAGING_ALLOWED_DB_HOST` (fails closed if unset, mismatched, or pointing to any `*.supabase.co` / `*.supabase.com` host).
- Non-loopback connections enforce TLS with strict certificate verification (`rejectUnauthorized: true`, e.g., `sslmode=verify-full`).

---

## 5. Manual Provisioning Order (Staging Only)

1. Provision an isolated PostgreSQL 17 database named `digitalmuid_v43_isolated_test`.
2. Enable extensions (`pgcrypto`, `btree_gist`, `uuid-ossp`) and initialize the staging `auth` schema fixture (`tests/postgres_fixture.sql`).
3. Apply all 33 chronologically discovered DigitalMuid V4.3 SQL migrations in `supabase/migrations/` over a **direct** connection using the migrator role.
4. *(Optional baseline verification)* If running `tests/postgres_runtime_tests.mjs`, execute it **before** Step 5 because it asserts raw post-migration baseline table privileges (before caller grants are provisioned).
5. Execute `supabase/staging_bootstrap.sql` over a **direct** connection using the migrator role (idempotent; fails closed if target DB is not `digitalmuid_v43_isolated_test` or if Supabase objects exist).
6. Create the dedicated `NOINHERIT` runtime login role `digitalmuid_staging_app` (see Section 7 of `supabase/staging_bootstrap.sql`) and configure `STAGING_DATABASE_URL` with that least-privilege role.
