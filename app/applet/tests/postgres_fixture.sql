-- ==============================================================================
-- DIGITALMUID V4.3 — STANDALONE POSTGRESQL TEST FIXTURE (POSTGRES 15+)
-- Creates minimal auth schema, extensions, roles with strict fail-closed
-- property validation (NOLOGIN, BYPASSRLS, no superuser/createdb/createrole),
-- base tables, and Auth helper functions.
-- ==============================================================================

SET client_min_messages TO WARNING;

-- 1. Extensions & Schemas
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS public;

-- 2. Mock auth.users table matching Supabase Auth layout
CREATE TABLE IF NOT EXISTS auth.users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email TEXT UNIQUE NOT NULL,
    encrypted_password TEXT,
    email_confirmed_at TIMESTAMPTZ DEFAULT NOW(),
    raw_user_metadata JSONB DEFAULT '{}'::jsonb,
    raw_app_metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Core Roles with strict fail-closed attribute validation
DO $$
DECLARE
    v_can_login BOOLEAN;
    v_bypass BOOLEAN;
    v_super BOOLEAN;
    v_createdb BOOLEAN;
    v_createrole BOOLEAN;
    v_repl BOOLEAN;
BEGIN
    -- Check or create anon role
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
    ELSE
        SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole, rolreplication 
        INTO v_can_login, v_bypass, v_super, v_createdb, v_createrole, v_repl 
        FROM pg_catalog.pg_roles WHERE rolname = 'anon';
        
        IF v_can_login IS TRUE OR v_bypass IS TRUE OR v_super IS TRUE OR v_createdb IS TRUE OR v_createrole IS TRUE OR v_repl IS TRUE THEN
            RAISE EXCEPTION 'SAFETY REJECTED: Existing role "anon" has unsafe privileged attributes (login, bypassrls, superuser, createdb, createrole, or replication). Fail-closed violation.';
        END IF;
    END IF;
    
    -- Check or create authenticated role
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
    ELSE
        SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole, rolreplication 
        INTO v_can_login, v_bypass, v_super, v_createdb, v_createrole, v_repl 
        FROM pg_catalog.pg_roles WHERE rolname = 'authenticated';
        
        IF v_can_login IS TRUE OR v_bypass IS TRUE OR v_super IS TRUE OR v_createdb IS TRUE OR v_createrole IS TRUE OR v_repl IS TRUE THEN
            RAISE EXCEPTION 'SAFETY REJECTED: Existing role "authenticated" has unsafe privileged attributes. Fail-closed violation.';
        END IF;
    END IF;
    
    -- Check or create service_role
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role BYPASSRLS NOLOGIN;
    ELSE
        SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole, rolreplication 
        INTO v_can_login, v_bypass, v_super, v_createdb, v_createrole, v_repl 
        FROM pg_catalog.pg_roles WHERE rolname = 'service_role';
        
        IF v_can_login IS TRUE OR v_bypass IS NOT TRUE OR v_super IS TRUE OR v_createdb IS TRUE OR v_createrole IS TRUE OR v_repl IS TRUE THEN
            RAISE EXCEPTION 'SAFETY REJECTED: Existing role "service_role" violates security attributes (must have NOLOGIN and BYPASSRLS, and lack superuser/createdb/createrole/replication). Refusing to silently alter cluster roles.';
        END IF;
    END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

-- 4. Seed Test Users (Admin and Students)
INSERT INTO auth.users (id, email, raw_user_metadata, raw_app_metadata)
VALUES 
    ('30000000-0000-4000-8000-000000000003', 'admin@digitalmuid.in', '{"role": "admin"}'::jsonb, '{"role": "admin"}'::jsonb),
    ('10000000-0000-4000-8000-000000000001', 'student1@example.com', '{"full_name": "Aarav Sharma"}'::jsonb, '{}'::jsonb),
    ('20000000-0000-4000-8000-000000000002', 'student2@example.com', '{"full_name": "Priya Verma"}'::jsonb, '{}'::jsonb)
ON CONFLICT (id) DO NOTHING;

-- 5. Auth Helper Functions for Isolated Testing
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
