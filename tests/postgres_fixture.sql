-- ==============================================================================
-- DIGITALMUID V4.3 — STANDALONE POSTGRESQL TEST FIXTURE (POSTGRES 15+)
-- Creates minimal Supabase-compatible auth schema, extensions, roles, and base tables.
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

-- 3. Core Roles for RLS and Privilege Testing
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role BYPASSRLS NOLOGIN;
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
