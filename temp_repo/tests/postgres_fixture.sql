-- ==============================================================================
-- DIGITALMUID V4.3 — STANDALONE POSTGRESQL TEST FIXTURE (POSTGRES 15+)
-- File: tests/postgres_fixture.sql
--
-- Creates minimal Supabase-compatible auth schema, extensions, fail-closed role
-- validation/creation, Supabase Auth helper functions (auth.uid(), auth.jwt(),
-- auth.role(), public.is_admin()), and pre-migration baseline tables required by
-- chronological migrations (bookings, crm_leads, resource_purchases).
-- ==============================================================================

SET client_min_messages TO WARNING;

-- 1. Extensions & Schemas
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS public;

-- 2. Mock auth.users table matching Supabase Auth layout (supports both raw_user_metadata and raw_user_meta_data)
CREATE TABLE IF NOT EXISTS auth.users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email TEXT UNIQUE NOT NULL,
    encrypted_password TEXT,
    email_confirmed_at TIMESTAMPTZ DEFAULT NOW(),
    raw_user_metadata JSONB DEFAULT '{}'::jsonb,
    raw_user_meta_data JSONB DEFAULT '{}'::jsonb,
    raw_app_metadata JSONB DEFAULT '{}'::jsonb,
    raw_app_meta_data JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Core Roles for RLS and Privilege Testing (Strict Fail-Closed Attribute Validation — Non-Superuser Compatible)
--    - Never alters existing cluster roles and strictly enforces NOLOGIN / NOSUPERUSER / NOCREATEDB /
--      NOCREATEROLE / NOREPLICATION on all 4 roles.
--    - Strictly enforces NOBYPASSRLS on `anon` and `authenticated` (fail-closed).
--    - On non-superuser managed hosts (e.g., Neon, RDS, Cloud SQL) where `BYPASSRLS` cannot be granted,
--      `service_role` and `supabase_admin` safely fall back to `NOBYPASSRLS` and rely on the explicit
--      `FOR ALL TO service_role` RLS policies installed by `supabase/staging_bootstrap.sql`.
DO $$
DECLARE
    v_role_spec RECORD;
    v_existing RECORD;
BEGIN
    FOR v_role_spec IN
        SELECT * FROM (
            VALUES
                ('anon',           FALSE, FALSE, FALSE, FALSE, FALSE, FALSE),
                ('authenticated',  FALSE, FALSE, FALSE, FALSE, FALSE, FALSE),
                ('service_role',   FALSE, FALSE, FALSE, FALSE, FALSE, TRUE),
                ('supabase_admin', FALSE, FALSE, FALSE, FALSE, FALSE, TRUE)
        ) AS t(role_name, exp_login, exp_super, exp_createdb, exp_createrole, exp_replication, prefer_bypassrls)
    LOOP
        SELECT
            r.rolcanlogin,
            r.rolsuper,
            r.rolcreatedb,
            r.rolcreaterole,
            r.rolreplication,
            r.rolbypassrls
        INTO v_existing
        FROM pg_catalog.pg_roles r
        WHERE r.rolname = v_role_spec.role_name;

        IF NOT FOUND THEN
            IF v_role_spec.prefer_bypassrls THEN
                BEGIN
                    EXECUTE pg_catalog.format(
                        'CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS',
                        v_role_spec.role_name
                    );
                EXCEPTION
                    WHEN insufficient_privilege THEN
                        BEGIN
                            EXECUTE pg_catalog.format(
                                'CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
                                v_role_spec.role_name
                            );
                            RAISE NOTICE 'Created "%" with NOBYPASSRLS (non-superuser host). Apply supabase/staging_bootstrap.sql to install explicit service_role RLS policies.',
                                v_role_spec.role_name;
                        EXCEPTION
                            WHEN insufficient_privilege THEN
                                RAISE EXCEPTION 'Missing CREATEROLE privilege to create role "%". Pre-create this NOLOGIN role via your managed PostgreSQL provider console, then re-run.',
                                    v_role_spec.role_name;
                        END;
                END;
            ELSE
                BEGIN
                    EXECUTE pg_catalog.format(
                        'CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
                        v_role_spec.role_name
                    );
                EXCEPTION
                    WHEN insufficient_privilege THEN
                        RAISE EXCEPTION 'Missing CREATEROLE privilege to create role "%". Pre-create this NOLOGIN role via your managed PostgreSQL provider console, then re-run.',
                            v_role_spec.role_name;
                END;
            END IF;
        ELSE
            -- Fail closed if any privilege attribute on an existing role violates security invariants
            IF v_existing.rolcanlogin IS DISTINCT FROM v_role_spec.exp_login THEN
                RAISE EXCEPTION 'SAFETY REJECTED: Existing role "%" has rolcanlogin=% (expected %). Refusing to alter existing cluster roles.',
                    v_role_spec.role_name, v_existing.rolcanlogin, v_role_spec.exp_login;
            END IF;

            IF v_existing.rolsuper IS DISTINCT FROM v_role_spec.exp_super THEN
                RAISE EXCEPTION 'SAFETY REJECTED: Existing role "%" has unsafe SUPERUSER attribute rolsuper=% (expected %). Refusing to alter existing cluster roles.',
                    v_role_spec.role_name, v_existing.rolsuper, v_role_spec.exp_super;
            END IF;

            IF v_existing.rolcreatedb IS DISTINCT FROM v_role_spec.exp_createdb THEN
                RAISE EXCEPTION 'SAFETY REJECTED: Existing role "%" has unsafe CREATEDB attribute rolcreatedb=% (expected %). Refusing to alter existing cluster roles.',
                    v_role_spec.role_name, v_existing.rolcreatedb, v_role_spec.exp_createdb;
            END IF;

            IF v_existing.rolcreaterole IS DISTINCT FROM v_role_spec.exp_createrole THEN
                RAISE EXCEPTION 'SAFETY REJECTED: Existing role "%" has unsafe CREATEROLE attribute rolcreaterole=% (expected %). Refusing to alter existing cluster roles.',
                    v_role_spec.role_name, v_existing.rolcreaterole, v_role_spec.exp_createrole;
            END IF;

            IF v_existing.rolreplication IS DISTINCT FROM v_role_spec.exp_replication THEN
                RAISE EXCEPTION 'SAFETY REJECTED: Existing role "%" has unsafe REPLICATION attribute rolreplication=% (expected %). Refusing to alter existing cluster roles.',
                    v_role_spec.role_name, v_existing.rolreplication, v_role_spec.exp_replication;
            END IF;

            -- Caller roles (anon, authenticated) MUST NEVER have BYPASSRLS
            IF NOT v_role_spec.prefer_bypassrls AND v_existing.rolbypassrls IS TRUE THEN
                RAISE EXCEPTION 'SAFETY REJECTED: Caller role "%" has unsafe BYPASSRLS=true (expected false). Refusing to alter existing cluster roles.',
                    v_role_spec.role_name;
            END IF;

            -- Privileged backend roles may run with NOBYPASSRLS on non-superuser managed hosts when
            -- explicit service_role RLS policies are installed by supabase/staging_bootstrap.sql
            IF v_role_spec.prefer_bypassrls AND v_existing.rolbypassrls IS NOT TRUE THEN
                RAISE NOTICE 'Role "%" has rolbypassrls=false (non-superuser mode). Ensure supabase/staging_bootstrap.sql is executed after migrations to enforce explicit service_role RLS policies.',
                    v_role_spec.role_name;
            END IF;
        END IF;
    END LOOP;
END
$$;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role, supabase_admin;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role, supabase_admin;

-- 4. Supabase Auth Helper Functions for Isolated Testing (Explicit jsonb casts for auth.jwt)
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb AS $$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claims', true), '')::jsonb,
    NULLIF(current_setting('request.jwt.claim', true), '')::jsonb,
    '{}'::jsonb
  );
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION auth.role() RETURNS text AS $$
  SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), 'anon');
$$ LANGUAGE sql STABLE;

GRANT EXECUTE ON FUNCTION auth.uid() TO PUBLIC, anon, authenticated, service_role, supabase_admin;
GRANT EXECUTE ON FUNCTION auth.jwt() TO PUBLIC, anon, authenticated, service_role, supabase_admin;
GRANT EXECUTE ON FUNCTION auth.role() TO PUBLIC, anon, authenticated, service_role, supabase_admin;

-- Baseline public.is_admin() required by 20260906000001 before 20260918000002 hardens it
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN AS $$
BEGIN
  RETURN (
    auth.role() = 'authenticated' AND
    (
      auth.jwt() ->> 'email' IN ('mkdigitalverse@gmail.com', 'admin@digitalmuid.com')
      OR (auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'
      OR (auth.jwt() -> 'user_metadata' ->> 'role') = 'admin'
    )
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, anon, service_role, supabase_admin;

-- 5. Pre-Migration Baseline Tables Required by Early & Later Chronological Migrations
-- 5A. public.bookings (referenced by 20260826000001_prevent_duplicate_active_bookings.sql)
CREATE TABLE IF NOT EXISTS public.bookings (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  booking_code VARCHAR(30) UNIQUE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_phone VARCHAR(30) NOT NULL,
  business_name TEXT NOT NULL DEFAULT '',
  primary_challenge TEXT NOT NULL DEFAULT '',
  desired_outcome TEXT NOT NULL DEFAULT '',
  website TEXT,
  linkedin TEXT,
  instagram TEXT,
  booking_date DATE NOT NULL,
  booking_time VARCHAR(20) NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 30,
  base_amount NUMERIC(10,2) NOT NULL DEFAULT 499.00,
  gst_rate NUMERIC(4,2) NOT NULL DEFAULT 0.18,
  gst_amount NUMERIC(10,2) NOT NULL DEFAULT 89.82,
  total_amount NUMERIC(10,2) NOT NULL DEFAULT 588.82,
  currency VARCHAR(3) NOT NULL DEFAULT 'INR',
  payment_id TEXT,
  razorpay_order_id TEXT,
  payment_status VARCHAR(20) NOT NULL DEFAULT 'paid',
  calendar_event_id TEXT,
  meet_url TEXT NOT NULL DEFAULT '',
  meeting_link TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'confirmed',
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.bookings ENABLE ROW LEVEL SECURITY;

-- 5B. public.crm_leads (referenced by 20261116000001 and 20261116000003)
CREATE TABLE IF NOT EXISTS public.crm_leads (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone VARCHAR(30),
  source VARCHAR(50) NOT NULL DEFAULT 'Website',
  interest TEXT NOT NULL DEFAULT 'General',
  notes TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'New',
  amount NUMERIC(10,2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.crm_leads ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public Insert CRM Leads" ON public.crm_leads;
CREATE POLICY "Public Insert CRM Leads"
  ON public.crm_leads
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (true);

DROP POLICY IF EXISTS "Admin All CRM Leads" ON public.crm_leads;
CREATE POLICY "Admin All CRM Leads"
  ON public.crm_leads
  FOR ALL
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- 5C. public.resource_purchases (referenced by 20261107000001 and 20261116000003)
CREATE TABLE IF NOT EXISTS public.resource_purchases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  resource_id UUID NOT NULL,
  customer_name TEXT,
  customer_email TEXT,
  customer_phone TEXT,
  razorpay_order_id TEXT,
  razorpay_payment_id TEXT,
  amount NUMERIC(10,2) NOT NULL DEFAULT 0.00,
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'active',
  invoice_number TEXT,
  purchased_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.resource_purchases ENABLE ROW LEVEL SECURITY;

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

-- 5D. Supabase-equivalent service_role privileges on public tables and sequences
--     (Preserves strict anon & authenticated privileges and all RLS policies)
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL PRIVILEGES ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL PRIVILEGES ON SEQUENCES TO service_role;

-- 6. Seed Test Users (Admin, Students, and Dedicated Concurrency/Service-Role Users)
-- Admin account intentionally has encrypted_password = NULL (never seed a default password for an admin account).
-- Synthetic non-admin student test accounts receive explicit bcrypt hashes generated with gen_salt('bf', 10).
INSERT INTO auth.users (id, email, encrypted_password, raw_user_metadata, raw_user_meta_data, raw_app_metadata, raw_app_meta_data)
VALUES 
    ('30000000-0000-4000-8000-000000000003', 'admin@digitalmuid.in', NULL, '{"role": "admin"}'::jsonb, '{"role": "admin"}'::jsonb, '{"role": "admin"}'::jsonb, '{"role": "admin"}'::jsonb),
    ('10000000-0000-4000-8000-000000000001', 'student1.synthetic@example.test', crypt('SyntheticStudent1_Test#2026!', gen_salt('bf', 10)), '{"full_name": "Aarav Sharma"}'::jsonb, '{"full_name": "Aarav Sharma"}'::jsonb, '{}'::jsonb, '{}'::jsonb),
    ('10000000-0000-4000-8000-000000000002', 'student2.synthetic@example.test', crypt('SyntheticStudent2_Test#2026!', gen_salt('bf', 10)), '{"full_name": "Priya Verma"}'::jsonb, '{"full_name": "Priya Verma"}'::jsonb, '{}'::jsonb, '{}'::jsonb),
    ('20000000-0000-4000-8000-000000000002', 'student2@example.com', crypt('SyntheticStudent2Alt_Test#2026!', gen_salt('bf', 10)), '{"full_name": "Priya Verma Alt"}'::jsonb, '{"full_name": "Priya Verma Alt"}'::jsonb, '{}'::jsonb, '{}'::jsonb),
    ('40000000-0000-4000-8000-000000000004', 'service_role_positive@example.test', crypt('SyntheticServiceRole_Test#2026!', gen_salt('bf', 10)), '{"full_name": "Service Role Test Student"}'::jsonb, '{"full_name": "Service Role Test Student"}'::jsonb, '{}'::jsonb, '{}'::jsonb),
    ('50000000-0000-4000-8000-000000000005', 'concurrency_student@example.test', crypt('SyntheticConcurrency_Test#2026!', gen_salt('bf', 10)), '{"full_name": "Concurrency Test Student"}'::jsonb, '{"full_name": "Concurrency Test Student"}'::jsonb, '{}'::jsonb, '{}'::jsonb)
ON CONFLICT (id) DO UPDATE SET
    encrypted_password = EXCLUDED.encrypted_password;
