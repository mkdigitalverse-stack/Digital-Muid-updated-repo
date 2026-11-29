-- ==============================================================================
-- DIGITAL MUID V4.3 — ADDITIVE CONSULTATION ORDER RECOVERY DRAFTS MIGRATION
-- Migration: 20261117000001_consultation_order_drafts.sql
-- ==============================================================================
-- STATUS: DEPLOYMENT PROPOSAL ONLY (NOT EXECUTED IN DATABASE)
--
-- PURPOSE:
--   Creates public.consultation_order_drafts to persist the complete,
--   untruncated consultation intake brief on the server at Razorpay order
--   creation time (POST /api/payments/create-consultation-order), keyed by
--   razorpay_order_id.
--
--   This allows the Razorpay webhook recovery handler (POST /api/payments/webhook)
--   to recover and fulfill captured consultation payments via
--   public.fulfill_consultation_payment() even if the customer's browser closes
--   before POST /api/payments/verify-consultation-payment executes, without
--   relying on truncated 256-character Razorpay order notes.
--
-- TRANSACTION STRATEGY & RUNNER COMPATIBILITY:
--   - Matches the repository's standard Supabase migration convention
--     (20261116000001..20261116000003): no explicit BEGIN/COMMIT is embedded
--     inside the SQL file because runners that already wrap migration execution
--     and schema_migrations bookkeeping in an outer transaction can emit
--     transaction-in-progress warnings or commit prematurely if an inner COMMIT
--     is executed.
--   - Supabase CLI (`npx supabase db reset --local` or
--     `npx supabase migration up --local`) automatically executes this
--     non-concurrent migration file inside an implicit database transaction.
--   - Direct `psql` execution MUST pass `--single-transaction -v ON_ERROR_STOP=1`:
--       psql "$LOCAL_DB_URL" --single-transaction -v ON_ERROR_STOP=1 \
--         -f supabase/migrations/20261117000001_consultation_order_drafts.sql
--
-- DEPENDENCIES & PRE-CONDITIONS:
--   1. Requires public.consultation_products (created in
--      20260926000001_create_consultation_products_table.sql) and auth.users
--      to exist prior to applying this migration.
--   2. Must be applied BEFORE or atomically with deploying the V4.3 server
--      build that enforces mandatory consultation_order_drafts persistence in
--      POST /api/payments/create-consultation-order (Finding 2).
--   3. Purely additive DDL: creates one new table, 14 named table constraints
--      (1 PRIMARY KEY, 1 UNIQUE, 2 FOREIGN KEY, 10 CHECK), 4 supporting
--      indexes (6 total indexes including constraint-backed unique indexes),
--      RLS policy, and table privilege grants. Does not alter or lock existing
--      application tables (bookings, payments, courses, resources) or modify
--      existing RPC definitions.
--
-- PRIVILEGE & RLS SECURITY MODEL:
--   - Contains customer PII (name, email, phone, business details, intake brief)
--     and acts as authoritative input to webhook consultation fulfillment.
--   - Row Level Security (RLS) is ENABLED and FORCED.
--   - All privileges are explicitly REVOKED from PUBLIC, anon, and authenticated.
--   - Only service_role (backend server using SUPABASE_SERVICE_ROLE_KEY) is
--     granted SELECT, INSERT, UPDATE, DELETE access.
--
-- ROLLBACK CONSIDERATIONS:
--   - If rolling back before any live orders are persisted, or if rolling back
--     together with the server code to a pre-draft build:
--       DROP TABLE IF EXISTS public.consultation_order_drafts;
--   - Do NOT drop this table while the V4.3 server build is active, as
--     POST /api/payments/create-consultation-order will fail closed with
--     HTTP 503 (CONSULTATION_DRAFT_MIGRATION_REQUIRED) when this table is absent.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 0. FAIL-CLOSED PREREQUISITE PREFLIGHT
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_product_id_type TEXT;
BEGIN
  IF pg_catalog.to_regclass('auth.users') IS NULL THEN
    RAISE EXCEPTION 'Migration halt: Required table auth.users does not exist.';
  END IF;

  IF pg_catalog.to_regclass('public.consultation_products') IS NULL THEN
    RAISE EXCEPTION 'Migration halt: Required table public.consultation_products does not exist. Apply 20260926000001_create_consultation_products_table.sql first.';
  END IF;

  SELECT c.data_type
  INTO v_product_id_type
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND c.table_name = 'consultation_products'
    AND c.column_name = 'id';

  IF v_product_id_type IS DISTINCT FROM 'uuid' THEN
    RAISE EXCEPTION 'Migration halt: Expected public.consultation_products.id to be uuid, found %.',
      COALESCE(v_product_id_type, 'NULL');
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 1. CREATE TABLE public.consultation_order_drafts (14 NAMED CONSTRAINTS)
-- ------------------------------------------------------------------------------
CREATE TABLE public.consultation_order_drafts (
  id UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  razorpay_order_id TEXT NOT NULL,
  user_id UUID NULL,
  product_id UUID NOT NULL,
  amount_paise INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_phone TEXT NULL,
  business_name TEXT NULL,
  website TEXT NULL,
  linkedin TEXT NULL,
  primary_challenge TEXT NULL,
  desired_outcome TEXT NULL,
  booking_date TEXT NOT NULL,
  booking_time TEXT NOT NULL,
  booking_details JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending',
  razorpay_payment_id TEXT NULL,
  fulfilled_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),

  -- 1. Primary Key (contype = 'p')
  CONSTRAINT consultation_order_drafts_pkey
    PRIMARY KEY (razorpay_order_id),

  -- 2. Surrogate UUID Unique Key (contype = 'u')
  CONSTRAINT consultation_order_drafts_id_key
    UNIQUE (id),

  -- 3. Optional User Foreign Key (contype = 'f')
  CONSTRAINT consultation_order_drafts_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL,

  -- 4. Authoritative Product Foreign Key (contype = 'f')
  CONSTRAINT consultation_order_drafts_product_id_fkey
    FOREIGN KEY (product_id) REFERENCES public.consultation_products(id) ON DELETE RESTRICT,

  -- 5..14. Ten Domain & Invariant Check Constraints (contype = 'c')
  CONSTRAINT chk_consultation_order_drafts_order_id_nonempty
    CHECK (pg_catalog.btrim(razorpay_order_id, E' \t\n\r\f\v') <> ''),

  CONSTRAINT chk_consultation_order_drafts_amount_paise_positive
    CHECK (amount_paise > 0),

  CONSTRAINT chk_consultation_order_drafts_currency_inr
    CHECK (pg_catalog.upper(pg_catalog.btrim(currency, E' \t\n\r\f\v')) = 'INR'),

  CONSTRAINT chk_consultation_order_drafts_customer_name_nonempty
    CHECK (pg_catalog.btrim(customer_name, E' \t\n\r\f\v') <> ''),

  CONSTRAINT chk_consultation_order_drafts_customer_email_valid
    CHECK (
      pg_catalog.btrim(customer_email, E' \t\n\r\f\v') <> ''
      AND pg_catalog.strpos(customer_email, '@') > 1
    ),

  CONSTRAINT chk_consultation_order_drafts_booking_date_nonempty
    CHECK (pg_catalog.btrim(booking_date, E' \t\n\r\f\v') <> ''),

  CONSTRAINT chk_consultation_order_drafts_booking_time_nonempty
    CHECK (pg_catalog.btrim(booking_time, E' \t\n\r\f\v') <> ''),

  CONSTRAINT chk_consultation_order_drafts_booking_details_object
    CHECK (pg_catalog.jsonb_typeof(booking_details) = 'object'),

  CONSTRAINT chk_consultation_order_drafts_status
    CHECK (status IN ('pending', 'created', 'fulfilled', 'expired', 'failed', 'cancelled')),

  CONSTRAINT chk_consultation_order_drafts_payment_id_nonempty
    CHECK (
      razorpay_payment_id IS NULL
      OR pg_catalog.btrim(razorpay_payment_id, E' \t\n\r\f\v') <> ''
    )
);

-- ------------------------------------------------------------------------------
-- 2. SUPPORTING INDEXES FOR WEBHOOK RECOVERY & OPERATIONAL AUDITING
-- ------------------------------------------------------------------------------
-- Note: Primary key consultation_order_drafts_pkey already provides the unique
-- B-tree index on (razorpay_order_id) used by upsert(onConflict: 'razorpay_order_id')
-- and webhook lookup .eq('razorpay_order_id', cleanOrderId).

CREATE INDEX idx_consultation_order_drafts_status_created_at
  ON public.consultation_order_drafts (status, created_at DESC);

CREATE INDEX idx_consultation_order_drafts_user_id
  ON public.consultation_order_drafts (user_id)
  WHERE user_id IS NOT NULL;

CREATE INDEX idx_consultation_order_drafts_product_id
  ON public.consultation_order_drafts (product_id);

CREATE INDEX idx_consultation_order_drafts_razorpay_payment_id
  ON public.consultation_order_drafts (razorpay_payment_id)
  WHERE razorpay_payment_id IS NOT NULL
    AND pg_catalog.btrim(razorpay_payment_id, E' \t\n\r\f\v') <> '';

-- ------------------------------------------------------------------------------
-- 3. ROW LEVEL SECURITY (RLS) & SERVICE-ROLE-ONLY ACCESS CONTROL
-- ------------------------------------------------------------------------------
ALTER TABLE public.consultation_order_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consultation_order_drafts FORCE ROW LEVEL SECURITY;

CREATE POLICY "Service role full access to consultation_order_drafts"
  ON public.consultation_order_drafts
  AS PERMISSIVE
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Explicitly revoke all table privileges from PUBLIC, anon, and authenticated roles
REVOKE ALL ON TABLE public.consultation_order_drafts FROM PUBLIC;
REVOKE ALL ON TABLE public.consultation_order_drafts FROM anon, authenticated;

-- Grant table privileges exclusively to backend service_role
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.consultation_order_drafts TO service_role;
