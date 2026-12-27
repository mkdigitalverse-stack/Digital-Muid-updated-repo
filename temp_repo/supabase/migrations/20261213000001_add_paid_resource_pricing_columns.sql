-- ==============================================================================
-- DIGITAL MUID — V4.3 MIGRATION 35
-- ADD PAID RESOURCE PRICING COLUMNS & CONSTRAINTS (PRODUCTION CANDIDATE)
-- Migration: 20261213000001_add_paid_resource_pricing_columns.sql
-- ==============================================================================
-- SAFETY NOTICE:
--   1. This migration must be reviewed and tested in an isolated staging database
--      before executing in production.
--   2. DO NOT apply directly to production without explicit confirmation.
--   3. All statements are wrapped in an atomic transaction (BEGIN ... COMMIT).
--   4. Fully idempotent and safe for repeated dry-runs.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. PREFLIGHT COMPATIBILITY VALIDATION
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.resources') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT HALT: Table public.resources does not exist.';
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. ADD COLUMNS & ALIGN NULLABILITY / DEFAULTS (LIVE-SAFE & IDEMPOTENT)
-- ------------------------------------------------------------------------------
ALTER TABLE public.resources
  ADD COLUMN IF NOT EXISTS access_type TEXT NOT NULL DEFAULT 'free',
  ADD COLUMN IF NOT EXISTS price NUMERIC(10,2) DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS original_price NUMERIC(10,2) DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS currency VARCHAR(3) NOT NULL DEFAULT 'INR';

-- Existing live environments may already have price NUMERIC NOT NULL; drop NOT NULL
-- so free resources can store NULL cleanly while keeping existing numeric column type.
ALTER TABLE public.resources
  ALTER COLUMN access_type SET DEFAULT 'free',
  ALTER COLUMN price DROP NOT NULL,
  ALTER COLUMN price SET DEFAULT NULL,
  ALTER COLUMN original_price SET DEFAULT NULL,
  ALTER COLUMN currency SET DEFAULT 'INR';

-- ------------------------------------------------------------------------------
-- 3. DATA NORMALIZATION & PRESERVATION (NEVER OVERWRITE LIVE STATUS OR PRICES)
-- ------------------------------------------------------------------------------
-- Normalize whitespace/casing on access_type without changing free <-> paid status
UPDATE public.resources
SET access_type = LOWER(BTRIM(access_type))
WHERE access_type IS NOT NULL
  AND access_type <> LOWER(BTRIM(access_type));

-- Normalize whitespace/casing on currency without fabricating or changing non-INR currencies
UPDATE public.resources
SET currency = UPPER(BTRIM(currency))
WHERE currency IS NOT NULL
  AND currency <> UPPER(BTRIM(currency));

-- Free resources store price = NULL and original_price = NULL (e.g., migrating 0.00 -> NULL)
UPDATE public.resources
SET price = NULL,
    original_price = NULL
WHERE access_type = 'free'
  AND (price IS NOT NULL OR original_price IS NOT NULL);

-- Preflight fail-closed validation before adding CHECK constraints
DO $$
DECLARE
  v_invalid_count INTEGER;
BEGIN
  SELECT count(*) INTO v_invalid_count
  FROM public.resources
  WHERE access_type IS NULL OR access_type NOT IN ('free', 'paid');

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT HALT: Found % resource(s) with invalid access_type.', v_invalid_count;
  END IF;

  SELECT count(*) INTO v_invalid_count
  FROM public.resources
  WHERE access_type = 'paid' AND (price IS NULL OR price <= 0);

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT HALT: Found % paid resource(s) with null or non-positive price.', v_invalid_count;
  END IF;

  SELECT count(*) INTO v_invalid_count
  FROM public.resources
  WHERE original_price IS NOT NULL AND (original_price <= 0 OR (price IS NOT NULL AND original_price < price));

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT HALT: Found % resource(s) with invalid original_price.', v_invalid_count;
  END IF;

  SELECT count(*) INTO v_invalid_count
  FROM public.resources
  WHERE currency IS NULL OR currency <> 'INR';

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT HALT: Found % resource(s) with missing or non-INR currency.', v_invalid_count;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 4. VALIDATION CONSTRAINTS (IDEMPOTENT REPLACEMENT)
-- ------------------------------------------------------------------------------
ALTER TABLE public.resources
  DROP CONSTRAINT IF EXISTS chk_resources_currency,
  ADD CONSTRAINT chk_resources_currency
    CHECK (currency = 'INR');

ALTER TABLE public.resources
  DROP CONSTRAINT IF EXISTS chk_resources_access_type,
  ADD CONSTRAINT chk_resources_access_type
    CHECK (access_type IN ('free', 'paid'));

ALTER TABLE public.resources
  DROP CONSTRAINT IF EXISTS chk_resources_price_positive,
  ADD CONSTRAINT chk_resources_price_positive
    CHECK (price IS NULL OR price > 0);

ALTER TABLE public.resources
  DROP CONSTRAINT IF EXISTS chk_resources_original_price_positive,
  ADD CONSTRAINT chk_resources_original_price_positive
    CHECK (original_price IS NULL OR original_price > 0);

ALTER TABLE public.resources
  DROP CONSTRAINT IF EXISTS chk_resources_paid_price_required,
  ADD CONSTRAINT chk_resources_paid_price_required
    CHECK (access_type = 'free' OR (access_type = 'paid' AND price IS NOT NULL AND price > 0));

ALTER TABLE public.resources
  DROP CONSTRAINT IF EXISTS chk_resources_free_price_null,
  ADD CONSTRAINT chk_resources_free_price_null
    CHECK (access_type = 'paid' OR (access_type = 'free' AND price IS NULL AND original_price IS NULL));

ALTER TABLE public.resources
  DROP CONSTRAINT IF EXISTS chk_resources_original_price_ge_price,
  ADD CONSTRAINT chk_resources_original_price_ge_price
    CHECK (original_price IS NULL OR price IS NULL OR original_price >= price);

-- ------------------------------------------------------------------------------
-- 5. POST-MIGRATION INTEGRITY ASSERTIONS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_invalid_count INTEGER;
  v_price_nullable TEXT;
  v_orig_col_exists BOOLEAN;
BEGIN
  SELECT is_nullable INTO v_price_nullable
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'resources'
    AND column_name = 'price';

  IF v_price_nullable IS DISTINCT FROM 'YES' THEN
    RAISE EXCEPTION 'POST-CHECK HALT: public.resources.price must be nullable (got %).', COALESCE(v_price_nullable, 'missing');
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'resources'
      AND column_name = 'original_price'
  ) INTO v_orig_col_exists;

  IF NOT v_orig_col_exists THEN
    RAISE EXCEPTION 'POST-CHECK HALT: public.resources.original_price column was not created.';
  END IF;

  SELECT count(*) INTO v_invalid_count
  FROM public.resources
  WHERE access_type = 'paid' AND (price IS NULL OR price <= 0);

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'POST-CHECK HALT: Found % paid resources with null or non-positive price.', v_invalid_count;
  END IF;

  SELECT count(*) INTO v_invalid_count
  FROM public.resources
  WHERE access_type = 'free' AND (price IS NOT NULL OR original_price IS NOT NULL);

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'POST-CHECK HALT: Found % free resources with non-null price or original_price.', v_invalid_count;
  END IF;

  SELECT count(*) INTO v_invalid_count
  FROM public.resources
  WHERE currency <> 'INR';

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'POST-CHECK HALT: Found % resources with non-INR currency.', v_invalid_count;
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- NON-DESTRUCTIVE ROLLBACK PROCEDURE (MANUAL EXECUTION ONLY IF REVERT REQUIRED)
-- ==============================================================================
-- DO NOT DROP COLUMNS. To safely rollback without data destruction:
-- 1. Create an audit table:
--    CREATE TABLE IF NOT EXISTS public._resources_pricing_rollback_backup AS
--    SELECT id, slug, access_type, price, original_price, currency, NOW() AS backup_at
--    FROM public.resources;
-- 2. Drop constraints:
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_free_price_null;
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_paid_price_required;
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_original_price_ge_price;
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_original_price_positive;
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_price_positive;
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_access_type;
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_currency;
-- 3. Soft-revert access_type default if required. All customer and price data remains preserved.
