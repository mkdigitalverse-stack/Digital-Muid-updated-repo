-- =============================================================================
-- DIGITALMUID V4.3 — ATOMIC CONSULTATION RESERVATIONS TABLE & IDEMPOTENT UPSERT RPC
-- File: supabase/migrations/20261208000003_consultation_reservations_table.sql
-- Purpose:
--   1. Create public.consultation_reservations for atomic pending checkout slot locking.
--   2. Enforce btree_gist and half-open interval [) exclusion on active 'reserved' status.
--   3. Provide atomic RPC public.acquire_consultation_reservation(...) with scoped expiration
--      and safe upsert handling for retried expired orders (ON CONFLICT (order_id)).
-- =============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS public.consultation_reservations (
  id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  order_id TEXT UNIQUE NOT NULL,
  consultation_id TEXT NOT NULL DEFAULT 'primary_consultation',
  slot_start TIMESTAMPTZ NOT NULL,
  slot_end TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'confirmed', 'expired', 'cancelled', 'released')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_reservation_duration CHECK (slot_end > slot_start)
);

-- Partial GiST exclusion constraint protecting active reservations where status = 'reserved'
ALTER TABLE public.consultation_reservations
  DROP CONSTRAINT IF EXISTS exclude_overlapping_reservations;

ALTER TABLE public.consultation_reservations
  ADD CONSTRAINT exclude_overlapping_reservations
  EXCLUDE USING gist (
    consultation_id WITH =,
    tstzrange(slot_start, slot_end, '[)') WITH &&
  )
  WHERE (status = 'reserved');

CREATE INDEX IF NOT EXISTS idx_consultation_reservations_lookup
  ON public.consultation_reservations (order_id, status);

CREATE INDEX IF NOT EXISTS idx_consultation_reservations_expiry
  ON public.consultation_reservations (status, expires_at);

-- Atomic reservation acquisition RPC with scoped expiration and idempotent upsert support
CREATE OR REPLACE FUNCTION public.acquire_consultation_reservation(
  p_order_id TEXT,
  p_consultation_id TEXT,
  p_slot_start TIMESTAMPTZ,
  p_slot_end TIMESTAMPTZ,
  p_ttl_seconds INT DEFAULT 900
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_clean_order_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_order_id, '')), '');
  v_clean_consultation TEXT := COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_consultation_id, '')), ''), 'primary_consultation');
  v_expires TIMESTAMPTZ := pg_catalog.now() + pg_catalog.make_interval(secs => GREATEST(60, LEAST(COALESCE(p_ttl_seconds, 900), 3600)));
  v_res public.consultation_reservations%ROWTYPE;
BEGIN
  IF v_clean_order_id IS NULL OR p_slot_start IS NULL OR p_slot_end IS NULL OR p_slot_end <= p_slot_start THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'INVALID_PARAMETERS',
      'error', 'Invalid order identifier or time interval.'
    );
  END IF;

  -- 1. Scoped expiration cleanup: expire stale reservations for this consultation calendar/product
  UPDATE public.consultation_reservations
  SET status = 'expired',
      updated_at = pg_catalog.now()
  WHERE consultation_id = v_clean_consultation
    AND status = 'reserved'
    AND expires_at <= pg_catalog.now();

  -- 2. Attempt upsert insertion to handle retried expired orders safely
  BEGIN
    INSERT INTO public.consultation_reservations (
      order_id,
      consultation_id,
      slot_start,
      slot_end,
      status,
      expires_at,
      created_at,
      updated_at
    ) VALUES (
      v_clean_order_id,
      v_clean_consultation,
      p_slot_start,
      p_slot_end,
      'reserved',
      v_expires,
      pg_catalog.now(),
      pg_catalog.now()
    )
    ON CONFLICT (order_id) DO UPDATE
      SET consultation_id = EXCLUDED.consultation_id,
          slot_start = EXCLUDED.slot_start,
          slot_end = EXCLUDED.slot_end,
          status = 'reserved',
          expires_at = EXCLUDED.expires_at,
          updated_at = pg_catalog.now()
      WHERE public.consultation_reservations.status IN ('expired', 'released', 'cancelled')
    RETURNING * INTO v_res;
  EXCEPTION
    WHEN exclusion_violation THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'code', 'SLOT_ALREADY_OCCUPIED',
        'error', 'The requested consultation slot is already reserved or occupied.'
      );
  END;

  IF NOT FOUND THEN
    -- If ON CONFLICT did not update because the existing reservation is still 'reserved' or 'confirmed'
    SELECT * INTO v_res FROM public.consultation_reservations WHERE order_id = v_clean_order_id;
    IF v_res.status = 'confirmed' THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'code', 'ORDER_ALREADY_CONFIRMED',
        'error', 'This order has already been successfully confirmed and paid.'
      );
    ELSE
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'code', 'ORDER_ALREADY_RESERVED',
        'error', 'An active reservation for this order already exists.'
      );
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'id', v_res.id,
    'order_id', v_res.order_id,
    'expires_at', v_res.expires_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.acquire_consultation_reservation(TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_consultation_reservation(TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, INT) TO service_role;

ALTER TABLE public.consultation_reservations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.consultation_reservations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.consultation_reservations TO service_role;

COMMIT;

/*
-- =============================================================================
-- ROLLBACK STRATEGY
-- =============================================================================
BEGIN;
DROP FUNCTION IF EXISTS public.acquire_consultation_reservation(TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, INT);
DROP TABLE IF EXISTS public.consultation_reservations CASCADE;
COMMIT;
*/
