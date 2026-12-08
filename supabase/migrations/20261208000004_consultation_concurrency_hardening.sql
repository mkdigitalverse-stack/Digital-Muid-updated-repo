-- =============================================================================
-- DIGITALMUID V4.3 — HARDENED CONSULTATION CONCURRENCY & CROSS-TABLE SYNCHRONIZATION
-- File: supabase/migrations/20261208000004_consultation_concurrency_hardening.sql
-- Purpose:
--   1. Harden public.acquire_consultation_reservation and public.fulfill_consultation_payment
--      with advisory transaction-level locks (pg_advisory_xact_lock) keyed by consultation calendar hash.
--   2. Enforce cross-table checks: reservations check bookings; fulfillment checks unexpired reservations.
--   3. Ensure atomic booking insertion and reservation confirmation.
-- =============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- 1. Hardened acquire_consultation_reservation with advisory locking and cross-table checks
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
  v_overlap_booking_count INT;
  v_overlap_reservation_count INT;
BEGIN
  IF v_clean_order_id IS NULL OR p_slot_start IS NULL OR p_slot_end IS NULL OR p_slot_end <= p_slot_start THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'INVALID_PARAMETERS',
      'error', 'Invalid order identifier or time interval.'
    );
  END IF;

  -- Acquire transaction-level advisory lock serialized by consultation calendar hash
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_clean_consultation));

  -- Expire stale reservations
  UPDATE public.consultation_reservations
  SET status = 'expired',
      updated_at = pg_catalog.now()
  WHERE consultation_id = v_clean_consultation
    AND status = 'reserved'
    AND expires_at <= pg_catalog.now();

  -- Check cross-table overlap against confirmed/rescheduled bookings
  SELECT COUNT(*)
  INTO v_overlap_booking_count
  FROM public.bookings
  WHERE status IN ('confirmed', 'rescheduled')
    AND tstzrange(slot_start, slot_end, '[)') && tstzrange(p_slot_start, p_slot_end, '[)');

  IF v_overlap_booking_count > 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'SLOT_ALREADY_OCCUPIED',
      'error', 'The requested consultation slot is already confirmed in bookings.'
    );
  END IF;

  -- Check cross-table overlap against active unexpired reservations
  SELECT COUNT(*)
  INTO v_overlap_reservation_count
  FROM public.consultation_reservations
  WHERE consultation_id = v_clean_consultation
    AND status = 'reserved'
    AND expires_at > pg_catalog.now()
    AND order_id <> v_clean_order_id
    AND tstzrange(slot_start, slot_end, '[)') && tstzrange(p_slot_start, p_slot_end, '[)');

  IF v_overlap_reservation_count > 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'SLOT_ALREADY_OCCUPIED',
      'error', 'The requested consultation slot is currently reserved by another active customer.'
    );
  END IF;

  -- Attempt upsert insertion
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

-- 2. Hardened fulfill_consultation_payment with advisory lock & reservation verification
-- Replacing/hardening the 7-argument fulfill_consultation_payment signature
CREATE OR REPLACE FUNCTION public.fulfill_consultation_payment(
  p_user_id UUID,
  p_order_id TEXT,
  p_payment_id TEXT,
  p_amount NUMERIC,
  p_currency TEXT,
  p_booking_details JSONB,
  p_product_id UUID DEFAULT '31bbb9bf-ce10-4da4-a517-dfc673f9b875'::uuid
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_clean_order_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_order_id, '')), '');
  v_clean_payment_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_payment_id, '')), '');
  v_res public.consultation_reservations%ROWTYPE;
  v_booking_id TEXT;
  v_slot_start TIMESTAMPTZ;
  v_slot_end TIMESTAMPTZ;
BEGIN
  IF v_clean_order_id IS NULL OR v_clean_payment_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'INVALID_PARAMETERS',
      'error', 'Order ID and Payment ID are required for consultation fulfillment.'
    );
  END IF;

  -- Acquire calendar advisory lock
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('primary_consultation'));

  -- Verify matching reservation exists, is 'reserved', and is unexpired
  SELECT * INTO v_res
  FROM public.consultation_reservations
  WHERE order_id = v_clean_order_id
    AND status = 'reserved'
    AND expires_at > pg_catalog.now();

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'RESERVATION_EXPIRED_OR_MISSING',
      'error', 'Consultation reservation has expired, does not exist, or was already fulfilled.'
    );
  END IF;

  -- Check overlap against bookings one final time
  IF EXISTS (
    SELECT 1 FROM public.bookings
    WHERE status IN ('confirmed', 'rescheduled')
      AND tstzrange(slot_start, slot_end, '[)') && tstzrange(v_res.slot_start, v_res.slot_end, '[)')
  ) THEN
    -- Slot taken; release reservation and fail closed for reconciliation/refund
    UPDATE public.consultation_reservations
    SET status = 'released', updated_at = pg_catalog.now()
    WHERE id = v_res.id;

    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'retryable', false,
      'code', 'SLOT_ALREADY_OCCUPIED',
      'error', 'Slot was occupied by a prior confirmed booking. Initiating reconciliation/refund.'
    );
  END IF;

  -- Insert confirmed booking and update reservation in the same transaction
  INSERT INTO public.bookings (
    booking_code,
    customer_name,
    customer_email,
    customer_phone,
    business_name,
    primary_challenge,
    desired_outcome,
    booking_date,
    booking_time,
    duration_minutes,
    base_amount,
    total_amount,
    currency,
    payment_id,
    razorpay_order_id,
    payment_status,
    status,
    user_id,
    slot_start,
    slot_end
  ) VALUES (
    'BK-' || pg_catalog.substr(pg_catalog.gen_random_uuid()::text, 1, 8),
    COALESCE(p_booking_details->>'customer_name', p_booking_details->>'name', 'Valued Customer'),
    COALESCE(p_booking_details->>'customer_email', p_booking_details->>'email', 'customer@example.com'),
    COALESCE(p_booking_details->>'customer_phone', p_booking_details->>'phone', '0000000000'),
    COALESCE(p_booking_details->>'business_name', ''),
    COALESCE(p_booking_details->>'primary_challenge', ''),
    COALESCE(p_booking_details->>'desired_outcome', ''),
    v_res.slot_start AT TIME ZONE 'Asia/Kolkata',
    to_char(v_res.slot_start AT TIME ZONE 'Asia/Kolkata', 'HH24:MI'),
    EXTRACT(EPOCH FROM (v_res.slot_end - v_res.slot_start)) / 60,
    p_amount,
    p_amount,
    COALESCE(p_currency, 'INR'),
    v_clean_payment_id,
    v_clean_order_id,
    'captured',
    'confirmed',
    p_user_id,
    v_res.slot_start,
    v_res.slot_end
  )
  RETURNING id INTO v_booking_id;

  -- Confirm the reservation atomically
  UPDATE public.consultation_reservations
  SET status = 'confirmed',
      updated_at = pg_catalog.now()
  WHERE id = v_res.id;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'fulfilled', true,
    'booking_id', v_booking_id,
    'order_id', v_clean_order_id,
    'payment_id', v_clean_payment_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.acquire_consultation_reservation(TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_consultation_reservation(TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, INT) TO service_role;

REVOKE ALL ON FUNCTION public.fulfill_consultation_payment(UUID, TEXT, TEXT, NUMERIC, TEXT, JSONB, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fulfill_consultation_payment(UUID, TEXT, TEXT, NUMERIC, TEXT, JSONB, UUID) TO service_role;

COMMIT;
