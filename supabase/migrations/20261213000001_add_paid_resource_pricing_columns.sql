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
-- 2. ADD COLUMNS (NON-BREAKING WITH SAFE DEFAULTS)
-- ------------------------------------------------------------------------------
ALTER TABLE public.resources
  ADD COLUMN IF NOT EXISTS access_type TEXT NOT NULL DEFAULT 'free',
  ADD COLUMN IF NOT EXISTS price NUMERIC(10,2) DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS original_price NUMERIC(10,2) DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS currency VARCHAR(3) NOT NULL DEFAULT 'INR';

-- ------------------------------------------------------------------------------
-- 3. CANONICAL PRODUCT BACKFILL (STRICT PRIMARY KEY UUID MATCHING)
-- Reconciliation Rule: Only backfill canonical rows that have default/unassigned pricing,
-- preserving any administrator customizations that may have been saved.
-- ------------------------------------------------------------------------------
-- Parent Bundle: Meta Ads Campaign Planner Bundle (₹299 / original ₹999)
UPDATE public.resources
SET access_type = 'paid',
    price = 299.00,
    original_price = 999.00,
    currency = 'INR',
    updated_at = NOW()
WHERE id = '2d50e5e3-711d-4461-a70d-0ed54dd29f17'::uuid
  AND (access_type = 'free' OR price IS NULL);

-- Deliverable 1: Meta Ads Campaign Planner Workbook (₹129 / original ₹299)
UPDATE public.resources
SET access_type = 'paid',
    price = 129.00,
    original_price = 299.00,
    currency = 'INR',
    updated_at = NOW()
WHERE id = '27ef2c04-4d4a-4dbe-a702-d4013b2542b9'::uuid
  AND (access_type = 'free' OR price IS NULL);

-- Deliverable 2: Interactive Ad Budget & Break-Even Calculator (₹79 / original ₹399)
UPDATE public.resources
SET access_type = 'paid',
    price = 79.00,
    original_price = 399.00,
    currency = 'INR',
    updated_at = NOW()
WHERE id = 'fafe5ffc-3323-4761-9d22-50a2588f6326'::uuid
  AND (access_type = 'free' OR price IS NULL);

-- Deliverable 3: 10 High-Converting Meta Ads Copy Frameworks (₹79 / original ₹199)
UPDATE public.resources
SET access_type = 'paid',
    price = 79.00,
    original_price = 199.00,
    currency = 'INR',
    updated_at = NOW()
WHERE id = '004d374c-d872-4bfe-bf54-8083504e9174'::uuid
  AND (access_type = 'free' OR price IS NULL);

-- Deliverable 4: Pre-Launch & Tracking Audit Checklist (₹79 / original ₹199)
UPDATE public.resources
SET access_type = 'paid',
    price = 79.00,
    original_price = 199.00,
    currency = 'INR',
    updated_at = NOW()
WHERE id = '6867ecdd-2797-40f0-bdc8-ead20600ac6c'::uuid
  AND (access_type = 'free' OR price IS NULL);

-- ------------------------------------------------------------------------------
-- 4. SANITIZE ROWS TO SATISFY UPCOMING CONSTRAINTS
-- ------------------------------------------------------------------------------
-- Free resources must not have lingering prices
UPDATE public.resources
SET price = NULL
WHERE access_type = 'free' AND price IS NOT NULL;

-- Resources marked paid without positive price fail-safe to free
UPDATE public.resources
SET access_type = 'free', price = NULL
WHERE access_type = 'paid' AND (price IS NULL OR price <= 0);

-- Ensure all currency entries are upper-case INR
UPDATE public.resources
SET currency = 'INR'
WHERE currency IS NULL OR currency <> 'INR';

-- ------------------------------------------------------------------------------
-- 5. VALIDATION CONSTRAINTS (IDEMPOTENT REPLACEMENT)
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
  DROP CONSTRAINT IF EXISTS chk_resources_original_price_ge_price,
  ADD CONSTRAINT chk_resources_original_price_ge_price
    CHECK (original_price IS NULL OR price IS NULL OR original_price >= price);

-- ------------------------------------------------------------------------------
-- 6. POST-MIGRATION INTEGRITY ASSERTIONS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_invalid_count INTEGER;
BEGIN
  SELECT count(*) INTO v_invalid_count
  FROM public.resources
  WHERE access_type = 'paid' AND (price IS NULL OR price <= 0);

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'POST-CHECK HALT: Found % paid resources with null or non-positive price.', v_invalid_count;
  END IF;

  SELECT count(*) INTO v_invalid_count
  FROM public.resources
  WHERE currency <> 'INR';

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'POST-CHECK HALT: Found % resources with non-INR currency.', v_invalid_count;
  END IF;
END $$;

COMMIT;

-- ==============================================================================
-- NON-DESTRUCTIVE ROLLBACK PROCEDURE (MANUAL EXECUTION ONLY IF REVERT REQUIRED)
-- ==============================================================================
-- DO NOT DROP COLUMNS. To safely rollback without data destruction:
-- 1. Create an audit table:
--    CREATE TABLE IF NOT EXISTS public._resources_pricing_rollback_backup AS
--    SELECT id, slug, access_type, price, original_price, currency, NOW() AS backup_at
--    FROM public.resources;
-- 2. Drop constraints:
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_paid_price_required;
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_original_price_ge_price;
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_original_price_positive;
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_price_positive;
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_access_type;
--    ALTER TABLE public.resources DROP CONSTRAINT IF EXISTS chk_resources_currency;
-- 3. Soft-revert access_type default if required. All customer and price data remains preserved.
