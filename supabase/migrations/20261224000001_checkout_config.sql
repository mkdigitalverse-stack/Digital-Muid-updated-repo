-- ==============================================================================
-- DIGITAL MUID — V4.3 PHASE 1 CRM CHECKOUT CUSTOMIZATION
-- ADD NULLABLE checkout_config JSONB COLUMNS TO public.courses & public.resources
-- Migration: 20261224000001_checkout_config.sql
-- ==============================================================================
-- SAFETY NOTICE:
--   1. Adds nullable JSONB columns with DEFAULT NULL; zero existing rows or
--      pricing values are modified.
--   2. Safe for staging validation prior to production rollout.
--   3. Wrapped in an atomic transaction (BEGIN ... COMMIT) with lock_timeout and idempotent guards.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- ------------------------------------------------------------------------------
-- 1. PREFLIGHT TABLE EXISTENCE VALIDATION
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.courses') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT HALT: Table public.courses does not exist.';
  END IF;

  IF to_regclass('public.resources') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT HALT: Table public.resources does not exist.';
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. ADD NULLABLE checkout_config JSONB COLUMNS
-- ------------------------------------------------------------------------------
ALTER TABLE public.courses
  ADD COLUMN IF NOT EXISTS checkout_config JSONB DEFAULT NULL;

ALTER TABLE public.resources
  ADD COLUMN IF NOT EXISTS checkout_config JSONB DEFAULT NULL;

ALTER TABLE public.courses
  ALTER COLUMN checkout_config SET DEFAULT NULL;

ALTER TABLE public.resources
  ALTER COLUMN checkout_config SET DEFAULT NULL;

-- ------------------------------------------------------------------------------
-- 3. DATA SHAPE VALIDATION CONSTRAINTS (IDEMPOTENT)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_invalid_courses INTEGER;
  v_invalid_resources INTEGER;
BEGIN
  SELECT count(*) INTO v_invalid_courses
  FROM public.courses
  WHERE checkout_config IS NOT NULL
    AND jsonb_typeof(checkout_config) <> 'object';

  IF v_invalid_courses > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT HALT: Found % course row(s) with non-object checkout_config.', v_invalid_courses;
  END IF;

  SELECT count(*) INTO v_invalid_resources
  FROM public.resources
  WHERE checkout_config IS NOT NULL
    AND jsonb_typeof(checkout_config) <> 'object';

  IF v_invalid_resources > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT HALT: Found % resource row(s) with non-object checkout_config.', v_invalid_resources;
  END IF;
END $$;

ALTER TABLE public.courses
  DROP CONSTRAINT IF EXISTS chk_courses_checkout_config_object,
  ADD CONSTRAINT chk_courses_checkout_config_object
    CHECK (checkout_config IS NULL OR jsonb_typeof(checkout_config) = 'object');

ALTER TABLE public.resources
  DROP CONSTRAINT IF EXISTS chk_resources_checkout_config_object,
  ADD CONSTRAINT chk_resources_checkout_config_object
    CHECK (checkout_config IS NULL OR jsonb_typeof(checkout_config) = 'object');

-- ------------------------------------------------------------------------------
-- 4. POST-MIGRATION INTEGRITY ASSERTIONS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_courses_type TEXT;
  v_courses_nullable TEXT;
  v_resources_type TEXT;
  v_resources_nullable TEXT;
BEGIN
  SELECT data_type, is_nullable
  INTO v_courses_type, v_courses_nullable
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'courses'
    AND column_name = 'checkout_config';

  IF v_courses_type IS DISTINCT FROM 'jsonb' OR v_courses_nullable IS DISTINCT FROM 'YES' THEN
    RAISE EXCEPTION 'POST-CHECK HALT: public.courses.checkout_config must be nullable jsonb (got type=%, nullable=%).',
      COALESCE(v_courses_type, 'missing'), COALESCE(v_courses_nullable, 'missing');
  END IF;

  SELECT data_type, is_nullable
  INTO v_resources_type, v_resources_nullable
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'resources'
    AND column_name = 'checkout_config';

  IF v_resources_type IS DISTINCT FROM 'jsonb' OR v_resources_nullable IS DISTINCT FROM 'YES' THEN
    RAISE EXCEPTION 'POST-CHECK HALT: public.resources.checkout_config must be nullable jsonb (got type=%, nullable=%).',
      COALESCE(v_resources_type, 'missing'), COALESCE(v_resources_nullable, 'missing');
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- NON-DESTRUCTIVE ROLLBACK NOTE
-- ==============================================================================
-- Application code treats NULL or absent checkout_config as legacy default UI.
-- To disable without dropping columns:
--   ALTER TABLE public.courses DROP CONSTRAINT IF EXISTS chk_courses_checkout_config_object;
--   ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_checkout_config_object;
