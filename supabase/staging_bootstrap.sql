-- ============================================================================
-- DIGITALMUID V4.3 — STAGING-ONLY POSTGRESQL 17 BOOTSTRAP SCRIPT (IDEMPOTENT)
-- File: supabase/staging_bootstrap.sql
--
-- PURPOSE:
--   Replaces all runtime DDL previously executed during application startup.
--   Run this script EXPLICITLY and MANUALLY by a database administrator /
--   migration role AFTER applying all 33 SQL migrations to an isolated
--   non-Supabase PostgreSQL 17 staging database (`digitalmuid_v43_isolated_test`).
--
-- SAFETY GUARANTEES:
--   1. Fail-closed database guard: aborts immediately if `current_database()`
--      is not `digitalmuid_v43_isolated_test` OR if Supabase-managed objects
--      (`supabase_auth_admin` role or `auth.instances` table) are detected.
--   2. No superuser required: runs under a standard database-owner / migrator
--      role (e.g., Neon branch owner or PostgreSQL database owner with CREATEROLE).
--      If the platform restricts `BYPASSRLS`, explicit `service_role` RLS
--      policies are installed on every RLS-enabled `public` table (including
--      `public.consultation_order_drafts`, which enables FORCE ROW LEVEL SECURITY).
--   3. Idempotent: safe to re-run after schema migrations without breaking
--      existing data or weakening Migration 27 / 29 / 30 privilege boundaries.
--
-- CONNECTION MODE:
--   - Execute migrations and this bootstrap script over a DIRECT (non-pooled)
--     PostgreSQL connection using the migrator / schema-owner role.
--   - Run the Node.js application using a dedicated `NOINHERIT` runtime login
--     role (`digitalmuid_staging_app`) that has NO table ownership or DDL rights.
--   - Runtime queries use transaction-local `BEGIN ... SET LOCAL ROLE ...
--     set_config(..., true) ... COMMIT`, which is compatible with BOTH direct
--     connections and PgBouncer transaction pooling (e.g. Neon `-pooler`).
--
-- DO NOT RUN AGAINST PRODUCTION OR ANY SUPABASE-MANAGED PROJECT.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. FAIL-CLOSED TARGET DATABASE & SUPABASE-REFUSAL GUARD
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_db TEXT := current_database();
BEGIN
  IF v_db <> 'digitalmuid_v43_isolated_test' THEN
    RAISE EXCEPTION
      'SAFETY REJECTED: staging_bootstrap.sql may ONLY run on "digitalmuid_v43_isolated_test", got "%".',
      v_db;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin')
     OR to_regclass('auth.instances') IS NOT NULL
  THEN
    RAISE EXCEPTION
      'SAFETY REJECTED: Supabase-managed database detected. Never execute staging_bootstrap.sql on Supabase.';
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. NON-SUPERUSER STAGING ROLES (anon, authenticated, service_role)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE EXCEPTION
      'Missing CREATEROLE privilege to provision anon/authenticated/service_role. Pre-create these NOLOGIN roles via your managed PostgreSQL provider console, then re-run this script.';
END
$$;

-- Optional: grant BYPASSRLS to service_role when supported by the host.
-- On managed PostgreSQL providers that restrict BYPASSRLS (e.g., Neon non-superuser),
-- this safely falls back to explicit service_role RLS policies in Section 4 below.
DO $$
BEGIN
  ALTER ROLE service_role BYPASSRLS;
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE
      'BYPASSRLS could not be granted to service_role (non-superuser host). Explicit service_role RLS policies will be enforced instead.';
END
$$;

-- Ensure the executing role can SET LOCAL ROLE to the three staging roles
DO $$
BEGIN
  EXECUTE format('GRANT anon, authenticated, service_role TO %I', current_user);
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE 'Role membership grant to % skipped (already granted or managed externally).', current_user;
END
$$;

-- ----------------------------------------------------------------------------
-- 3. SCHEMA USAGE & OWNER-SCOPED LEAST-PRIVILEGE SERVICE_ROLE ACLs
-- ----------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'auth') THEN
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  END IF;

  -- Exact minimum auth.users privileges required by server-controlled staging auth routes
  -- (login, signup, update-user, admin.getUserById) running via SET LOCAL ROLE service_role.
  -- Intentionally excludes DELETE and TRUNCATE.
  IF to_regclass('auth.users') IS NOT NULL THEN
    BEGIN
      GRANT SELECT, INSERT, UPDATE ON TABLE auth.users TO service_role;
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipped GRANT on auth.users to service_role (object owned by another role).';
    END;
  END IF;
END
$$;

-- Owner-scoped service_role DML grants on public tables, sequences, and non-extension functions
-- (avoids failing on extension-owned objects such as pgcrypto/btree_gist on non-superuser hosts).
DO $$
DECLARE
  r RECORD;
  v_kind TEXT;
BEGIN
  -- Public tables owned by current_user (or a role current_user is a member of)
  FOR r IN
    SELECT c.relname AS obj_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.objid = c.oid AND d.deptype = 'e'
      )
  LOOP
    BEGIN
      EXECUTE pg_catalog.format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO service_role;',
        r.obj_name
      );
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipped service_role table grant on public.% (insufficient_privilege).', r.obj_name;
    END;
  END LOOP;

  -- Public sequences owned by current_user (excluding extension-owned sequences)
  FOR r IN
    SELECT c.relname AS obj_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'S'
      AND pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.objid = c.oid AND d.deptype = 'e'
      )
  LOOP
    BEGIN
      EXECUTE pg_catalog.format(
        'GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.%I TO service_role;',
        r.obj_name
      );
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipped service_role sequence grant on public.% (insufficient_privilege).', r.obj_name;
    END;
  END LOOP;

  -- Application-owned public functions/procedures only (explicitly skips extension-owned routines
  -- such as pgcrypto / btree_gist / uuid-ossp, which are owned by platform superusers on managed hosts)
  FOR r IN
    SELECT
      p.oid,
      p.proname,
      p.prokind,
      pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prokind IN ('f', 'p')
      AND pg_catalog.pg_has_role(current_user, p.proowner, 'MEMBER')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    v_kind := CASE WHEN r.prokind = 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END;
    BEGIN
      EXECUTE pg_catalog.format(
        'GRANT EXECUTE ON %s public.%I(%s) TO service_role;',
        v_kind,
        r.proname,
        r.identity_args
      );
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipped service_role EXECUTE grant on public.%(%) (insufficient_privilege).',
          r.proname, r.identity_args;
    END;
  END LOOP;
END
$$;

-- ----------------------------------------------------------------------------
-- 4. EXPLICIT service_role RLS POLICIES (FORCE RLS & NON-SUPERUSER SAFE)
-- ----------------------------------------------------------------------------
-- Guarantees service_role can operate on every RLS-enabled public table even when
-- BYPASSRLS is unavailable or FORCE ROW LEVEL SECURITY is enabled (such as
-- public.consultation_order_drafts).
DO $$
DECLARE
  r RECORD;
  v_policy_name CONSTANT TEXT := 'Staging Service Role Full Access';
BEGIN
  FOR r IN
    SELECT c.relname AS table_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relrowsecurity = true
      AND pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER')
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies p
      WHERE p.schemaname = 'public'
        AND p.tablename = r.table_name
        AND p.policyname = v_policy_name
    ) THEN
      EXECUTE pg_catalog.format(
        'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true);',
        v_policy_name,
        r.table_name
      );
    END IF;
  END LOOP;
END
$$;

-- ----------------------------------------------------------------------------
-- 5. LEAST-PRIVILEGE CALLER RLS POLICIES (crm_leads, contact_messages, newsletter_subscribers & resource_purchases)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.crm_leads') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Public Insert Leads" ON public.crm_leads;
    DROP POLICY IF EXISTS "Public Insert CRM Leads" ON public.crm_leads;
    CREATE POLICY "Public Insert CRM Leads"
      ON public.crm_leads
      FOR INSERT
      TO anon, authenticated
      WITH CHECK (true);

    DROP POLICY IF EXISTS "Admin All Leads" ON public.crm_leads;
    DROP POLICY IF EXISTS "Admin All CRM Leads" ON public.crm_leads;
    CREATE POLICY "Admin All CRM Leads"
      ON public.crm_leads
      FOR ALL
      TO authenticated
      USING (public.is_admin())
      WITH CHECK (public.is_admin());
  END IF;

  IF to_regclass('public.contact_messages') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Public Insert Contact Messages" ON public.contact_messages;
    CREATE POLICY "Public Insert Contact Messages"
      ON public.contact_messages
      FOR INSERT
      TO anon, authenticated
      WITH CHECK (true);

    DROP POLICY IF EXISTS "Admin All Contact Messages" ON public.contact_messages;
    CREATE POLICY "Admin All Contact Messages"
      ON public.contact_messages
      FOR ALL
      TO authenticated
      USING (public.is_admin())
      WITH CHECK (public.is_admin());
  END IF;

  IF to_regclass('public.newsletter_subscribers') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Public Insert Subscribers" ON public.newsletter_subscribers;
    CREATE POLICY "Public Insert Subscribers"
      ON public.newsletter_subscribers
      FOR INSERT
      TO anon, authenticated
      WITH CHECK (true);

    DROP POLICY IF EXISTS "Admin All Subscribers" ON public.newsletter_subscribers;
    CREATE POLICY "Admin All Subscribers"
      ON public.newsletter_subscribers
      FOR ALL
      TO authenticated
      USING (public.is_admin())
      WITH CHECK (public.is_admin());
  END IF;

  IF to_regclass('public.resource_purchases') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users Read Own Resource Purchases" ON public.resource_purchases;
    CREATE POLICY "Users Read Own Resource Purchases"
      ON public.resource_purchases
      FOR SELECT
      TO authenticated
      USING ((auth.uid() IS NOT NULL AND auth.uid() = user_id) OR public.is_admin());

    DROP POLICY IF EXISTS "Admin All Resource Purchases" ON public.resource_purchases;
    CREATE POLICY "Admin All Resource Purchases"
      ON public.resource_purchases
      FOR ALL
      TO authenticated
      USING (public.is_admin())
      WITH CHECK (public.is_admin());
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 6. LEAST-PRIVILEGE TABLE ACLs (PRESERVING ALL MIGRATION PRIVILEGE BOUNDARIES)
-- ----------------------------------------------------------------------------
-- Strictly revoke ALL caller privileges from internal ledger & service-role-only tables:
--   - _migrations_ledger, invoice_series, credit_note_series, email_dispatch_logs (internal ledgers)
--   - consultation_order_drafts (Migration 30: REVOKE ALL FROM PUBLIC, anon, authenticated)
--   - consultation_reservations (Migration 32: REVOKE ALL FROM PUBLIC, anon, authenticated)
--   - email_logs                (Migration 31: REVOKE ALL FROM PUBLIC, anon, authenticated)
DO $$
DECLARE
  v_internal_table TEXT;
  v_internal_tables CONSTANT TEXT[] := ARRAY[
    '_migrations_ledger',
    'invoice_series',
    'credit_note_series',
    'email_dispatch_logs',
    'consultation_order_drafts',
    'consultation_reservations',
    'email_logs'
  ];
BEGIN
  FOREACH v_internal_table IN ARRAY v_internal_tables LOOP
    IF to_regclass(format('public.%I', v_internal_table)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated;', v_internal_table);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO service_role;', v_internal_table);
    END IF;
  END LOOP;
END
$$;

-- Grant RLS-protected caller access ONLY to standard caller-accessible RLS-enabled public tables.
-- Explicitly excludes all 7 service-role-only tables and all 10 explicitly restricted business/config tables.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.relname AS table_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relrowsecurity = true
      AND pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER')
      AND c.relname NOT IN (
        '_migrations_ledger',
        'invoice_series',
        'credit_note_series',
        'email_dispatch_logs',
        'consultation_order_drafts',
        'consultation_reservations',
        'email_logs',
        'payments',
        'credit_notes',
        'bookings',
        'coupon_redemptions',
        'crm_leads',
        'contact_messages',
        'newsletter_subscribers',
        'resource_purchases',
        'availability_rules',
        'site_settings'
      )
  LOOP
    EXECUTE pg_catalog.format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO authenticated;', r.table_name);
    EXECUTE pg_catalog.format('GRANT SELECT, INSERT ON TABLE public.%I TO anon;', r.table_name);
  END LOOP;
END
$$;

-- Explicit least-privilege table ACLs preserving exact migration restrictions
DO $$
BEGIN
  -- Migration 29: payments is immutable for callers (authenticated SELECT only; anon no access)
  IF to_regclass('public.payments') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.payments FROM PUBLIC, anon, authenticated;
    GRANT SELECT ON TABLE public.payments TO authenticated;
  END IF;

  -- Migration 29: credit_notes is read-only for authenticated callers (authenticated SELECT only; anon no access)
  IF to_regclass('public.credit_notes') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.credit_notes FROM PUBLIC, anon, authenticated;
    GRANT SELECT ON TABLE public.credit_notes TO authenticated;
  END IF;

  IF to_regclass('public.bookings') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.bookings FROM PUBLIC, anon, authenticated;
    GRANT SELECT ON TABLE public.bookings TO authenticated;
  END IF;

  IF to_regclass('public.coupon_redemptions') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.coupon_redemptions FROM PUBLIC, anon;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.coupon_redemptions TO authenticated;
  END IF;

  IF to_regclass('public.crm_leads') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.crm_leads FROM PUBLIC, anon;
    GRANT INSERT ON TABLE public.crm_leads TO anon;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_leads TO authenticated;
  END IF;

  IF to_regclass('public.contact_messages') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.contact_messages FROM PUBLIC, anon;
    GRANT INSERT ON TABLE public.contact_messages TO anon;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.contact_messages TO authenticated;
  END IF;

  IF to_regclass('public.newsletter_subscribers') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.newsletter_subscribers FROM PUBLIC, anon;
    GRANT INSERT ON TABLE public.newsletter_subscribers TO anon;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.newsletter_subscribers TO authenticated;
  END IF;

  IF to_regclass('public.resource_purchases') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.resource_purchases FROM PUBLIC, anon;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.resource_purchases TO authenticated;
  END IF;

  -- Migration 33: availability_rules & site_settings are public-read only for anon,
  -- and admin-write only (enforced by public.is_admin() RLS policy) for authenticated callers.
  IF to_regclass('public.availability_rules') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.availability_rules FROM PUBLIC, anon, authenticated;
    GRANT SELECT ON TABLE public.availability_rules TO anon;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.availability_rules TO authenticated;
  END IF;

  IF to_regclass('public.site_settings') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.site_settings FROM PUBLIC, anon, authenticated;
    GRANT SELECT ON TABLE public.site_settings TO anon;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.site_settings TO authenticated;
  END IF;
END
$$;

-- Owner-scoped sequence grants for authenticated caller-inserted tables (governed by RLS;
-- skips extension-owned sequences and internal/service-role-only table sequences).
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.relname AS seq_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_depend d
      ON d.objid = c.oid
      AND d.classid = 'pg_catalog.pg_class'::regclass
      AND d.deptype = 'a'
    LEFT JOIN pg_catalog.pg_class owner_tbl
      ON owner_tbl.oid = d.refobjid
    WHERE n.nspname = 'public'
      AND c.relkind = 'S'
      AND pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend ext_dep
        WHERE ext_dep.objid = c.oid AND ext_dep.deptype = 'e'
      )
      AND COALESCE(owner_tbl.relname, '') NOT IN (
        '_migrations_ledger',
        'invoice_series',
        'credit_note_series',
        'email_dispatch_logs',
        'consultation_order_drafts',
        'consultation_reservations',
        'email_logs',
        'payments',
        'credit_notes',
        'bookings'
      )
  LOOP
    BEGIN
      EXECUTE pg_catalog.format('GRANT USAGE, SELECT ON SEQUENCE public.%I TO authenticated;', r.seq_name);
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipped authenticated sequence grant on public.% (insufficient_privilege).', r.seq_name;
    END;
  END LOOP;
END
$$;

-- ----------------------------------------------------------------------------
-- 7. OPTIONAL DEDICATED NON-OWNER RUNTIME LOGIN ROLE (RECOMMENDED FOR HOSTED STAGING)
-- ----------------------------------------------------------------------------
-- Run the following commands separately as the database owner / role admin to create
-- a least-privilege application login role that CANNOT run DDL or own tables:
--
--   CREATE ROLE digitalmuid_staging_app
--     LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
--     PASSWORD '<strong-random-password>';
--   GRANT CONNECT ON DATABASE digitalmuid_v43_isolated_test TO digitalmuid_staging_app;
--   GRANT USAGE ON SCHEMA public, auth TO digitalmuid_staging_app;
--   GRANT anon, authenticated, service_role TO digitalmuid_staging_app;
--
-- Because `digitalmuid_staging_app` is `NOINHERIT`, it holds ZERO direct table
-- privileges on `public.*` or `auth.users` until `server/pgStagingAdapter.js`
-- executes `BEGIN ... SET LOCAL ROLE <service_role|authenticated|anon>` inside
-- a database-target-verified server transaction.

COMMIT;
