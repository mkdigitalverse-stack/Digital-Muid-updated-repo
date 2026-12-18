-- ============================================================================
-- DIGITALMUID V4.3 — AVAILABILITY RULES & SITE SETTINGS MIGRATION
-- File: supabase/migrations/20261209000001_create_availability_rules_and_site_settings.sql
--
-- PURPOSE:
--   1. Create missing `public.availability_rules` and `public.site_settings`
--      tables with idempotent DDL and canonical default rows.
--   2. Resolve the UUID vs TEXT primary-key mismatch by defining `id TEXT`
--      with default `'233d74ce-6146-4c40-b1ac-716fb0d1489d'` on
--      `availability_rules` (accepts both canonical UUID strings and legacy
--      TEXT identifiers without `22P02` cast errors).
--   3. Enforce Row Level Security (public read, admin-only write via
--      `public.is_admin()`) and least-privilege table grants.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. public.availability_rules
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.availability_rules (
  id TEXT PRIMARY KEY DEFAULT '233d74ce-6146-4c40-b1ac-716fb0d1489d',
  working_days INTEGER[] NOT NULL DEFAULT ARRAY[1, 2, 3, 4, 5],
  start_time VARCHAR(5) NOT NULL DEFAULT '11:00',
  end_time VARCHAR(5) NOT NULL DEFAULT '20:00',
  slot_duration_minutes INTEGER NOT NULL DEFAULT 30,
  buffer_minutes INTEGER NOT NULL DEFAULT 15,
  break_periods JSONB NOT NULL DEFAULT '[{"start":"14:00","end":"15:00","name":"Strategic Break"}]'::jsonb,
  blocked_dates TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  blocked_slots JSONB NOT NULL DEFAULT '[]'::jsonb,
  min_notice_hours INTEGER NOT NULL DEFAULT 4,
  max_advance_days INTEGER NOT NULL DEFAULT 30,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed canonical default row ONLY if the table is currently empty (never duplicates existing rows)
INSERT INTO public.availability_rules (
  id,
  working_days,
  start_time,
  end_time,
  slot_duration_minutes,
  buffer_minutes,
  break_periods,
  blocked_dates,
  blocked_slots,
  min_notice_hours,
  max_advance_days
)
SELECT
  '233d74ce-6146-4c40-b1ac-716fb0d1489d',
  ARRAY[1, 2, 3, 4, 5],
  '11:00',
  '20:00',
  30,
  15,
  '[{"start":"14:00","end":"15:00","name":"Strategic Break"}]'::jsonb,
  ARRAY[]::TEXT[],
  '[]'::jsonb,
  4,
  30
WHERE NOT EXISTS (SELECT 1 FROM public.availability_rules);

ALTER TABLE public.availability_rules ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public Read Availability Rules" ON public.availability_rules;
CREATE POLICY "Public Read Availability Rules"
  ON public.availability_rules
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "Admin All Availability Rules" ON public.availability_rules;
CREATE POLICY "Admin All Availability Rules"
  ON public.availability_rules
  FOR ALL
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

REVOKE ALL ON TABLE public.availability_rules FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.availability_rules TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.availability_rules TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.availability_rules TO service_role;

-- ----------------------------------------------------------------------------
-- 2. public.site_settings
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.site_settings (
  id TEXT PRIMARY KEY DEFAULT 'primary_site_settings',
  admin_email TEXT,
  razorpay_key_id TEXT,
  razorpay_test_mode BOOLEAN NOT NULL DEFAULT true,
  google_calendar_connected BOOLEAN NOT NULL DEFAULT false,
  google_meet_enabled BOOLEAN NOT NULL DEFAULT true,
  notification_email TEXT,
  phone_contact VARCHAR(30),
  location_city TEXT,
  social_linkedin TEXT,
  social_instagram TEXT,
  social_facebook TEXT,
  social_youtube TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed canonical default row ONLY if the table is currently empty
INSERT INTO public.site_settings (
  id,
  admin_email,
  razorpay_test_mode,
  google_calendar_connected,
  google_meet_enabled,
  notification_email,
  phone_contact,
  location_city
)
SELECT
  'primary_site_settings',
  'admin@digitalmuid.in',
  true,
  false,
  true,
  'notifications@digitalmuid.in',
  '+91 81782 04141',
  'Lucknow, India'
WHERE NOT EXISTS (SELECT 1 FROM public.site_settings);

ALTER TABLE public.site_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public Read Site Settings" ON public.site_settings;
CREATE POLICY "Public Read Site Settings"
  ON public.site_settings
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "Admin All Site Settings" ON public.site_settings;
CREATE POLICY "Admin All Site Settings"
  ON public.site_settings
  FOR ALL
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

REVOKE ALL ON TABLE public.site_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.site_settings TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.site_settings TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.site_settings TO service_role;

COMMIT;
