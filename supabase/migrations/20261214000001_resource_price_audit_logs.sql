-- =========================================================================
-- DIGITALMUID V4.3 — RESOURCE PRICE AUDIT LOGS FINAL PRODUCTION MIGRATION
-- Migration: 20261214000001_resource_price_audit_logs.sql
-- =========================================================================

-- 1. Create audit table if not exists with identifier snapshots and safe ON DELETE SET NULL foreign key
CREATE TABLE IF NOT EXISTS public.resource_price_audit_logs (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    resource_id uuid REFERENCES public.resources(id) ON DELETE SET NULL,
    resource_title text,
    resource_slug text,
    previous_price numeric(10,2),
    new_price numeric(10,2),
    previous_access_type text,
    new_access_type text,
    admin_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
    admin_email text NOT NULL,
    changed_at timestamptz DEFAULT now() NOT NULL
);

-- 2. Legacy schema upgrade compatibility: Add missing columns safely if upgrading an older audit table
DO $$ 
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' 
          AND table_name = 'resource_price_audit_logs' 
          AND column_name = 'admin_user_id'
    ) THEN
        ALTER TABLE public.resource_price_audit_logs 
        ADD COLUMN admin_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' 
          AND table_name = 'resource_price_audit_logs' 
          AND column_name = 'resource_title'
    ) THEN
        ALTER TABLE public.resource_price_audit_logs 
        ADD COLUMN resource_title text;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' 
          AND table_name = 'resource_price_audit_logs' 
          AND column_name = 'resource_slug'
    ) THEN
        ALTER TABLE public.resource_price_audit_logs 
        ADD COLUMN resource_slug text;
    END IF;
END $$;

-- 3. Performance indexes (idempotent)
CREATE INDEX IF NOT EXISTS idx_resource_price_audit_resource_id 
    ON public.resource_price_audit_logs(resource_id);

CREATE INDEX IF NOT EXISTS idx_resource_price_audit_changed_at 
    ON public.resource_price_audit_logs(changed_at DESC);

-- 4. Enable Row Level Security (RLS)
ALTER TABLE public.resource_price_audit_logs ENABLE ROW LEVEL SECURITY;

-- 5. Hardened table privileges: Revoke dangerous operations from PUBLIC/anon/authenticated
REVOKE ALL ON public.resource_price_audit_logs FROM PUBLIC;
REVOKE ALL ON public.resource_price_audit_logs FROM anon;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.resource_price_audit_logs FROM authenticated;

-- Grant only required SELECT and INSERT privileges for authenticated users
GRANT SELECT, INSERT ON public.resource_price_audit_logs TO authenticated;

-- 6. Clean up existing policies for idempotent recreation
DROP POLICY IF EXISTS "Admins can view price audit logs" ON public.resource_price_audit_logs;
DROP POLICY IF EXISTS "Admins can insert price audit logs" ON public.resource_price_audit_logs;
DROP POLICY IF EXISTS "Audit logs are immutable - no updates" ON public.resource_price_audit_logs;
DROP POLICY IF EXISTS "Audit logs are immutable - no deletes" ON public.resource_price_audit_logs;

-- 7. Strict RLS Policies
-- SELECT requires verified administrator rights
CREATE POLICY "Admins can view price audit logs" 
    ON public.resource_price_audit_logs
    FOR SELECT 
    USING (public.is_admin());

-- INSERT requires verified administrator rights, session user ID binding, and matching non-blank JWT email
CREATE POLICY "Admins can insert price audit logs" 
    ON public.resource_price_audit_logs
    FOR INSERT 
    WITH CHECK (
        public.is_admin() AND
        admin_user_id = auth.uid() AND
        admin_email = auth.jwt() ->> 'email' AND
        (auth.jwt() ->> 'email') IS NOT NULL AND
        TRIM(auth.jwt() ->> 'email') <> ''
    );

-- Prevent updates and deletes for application users (enforcing append-only immutability)
CREATE POLICY "Audit logs are immutable - no updates" 
    ON public.resource_price_audit_logs
    FOR UPDATE 
    USING (false);

CREATE POLICY "Audit logs are immutable - no deletes" 
    ON public.resource_price_audit_logs
    FOR DELETE 
    USING (false);

-- 8. PostgREST schema cache reload
NOTIFY pgrst, 'reload schema';
