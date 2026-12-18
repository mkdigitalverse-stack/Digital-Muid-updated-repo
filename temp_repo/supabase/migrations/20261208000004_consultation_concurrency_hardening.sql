-- =============================================================================
-- DIGITALMUID V4.3 — HARDENED CONSULTATION CONCURRENCY & CROSS-TABLE SYNCHRONIZATION
-- File: supabase/migrations/20261208000004_consultation_concurrency_hardening.sql
-- Purpose:
--   1. Harden public.acquire_consultation_reservation with advisory locks and cross-table checks.
--   2. Harden public.fulfill_consultation_payment preserving exact 7-argument signature with DEFAULT p_product_id,
--      advisory locks, idempotent replay checks (payments + bookings), active reservation verification
--      (checking order_id, consultation_id, status='reserved', and expires_at > now()),
--      cross-table overlap protection, pricing/GST validation, payment ledger / invoice creation,
--      PENDING_CALENDAR_PROVISIONING protection, and CRM lead sync.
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

  -- Attempt upsert insertion (allowing retry of expired, released, or cancelled order IDs)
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

REVOKE ALL ON FUNCTION public.acquire_consultation_reservation(TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_consultation_reservation(TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, INT) TO service_role;

-- 2. Hardened fulfill_consultation_payment with advisory lock, idempotency, reservation verification & cross-table synchronization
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
  v_clean_order_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_order_id, ''), E' \t\n\r\f\v'), '');
  v_clean_payment_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_payment_id, ''), E' \t\n\r\f\v'), '');
  v_currency TEXT;
  v_user_exists BOOLEAN := false;
  v_target_product_id UUID := COALESCE(p_product_id, '31bbb9bf-ce10-4da4-a517-dfc673f9b875'::uuid);
  v_product public.consultation_products%ROWTYPE;
  v_base_price NUMERIC(10,2);
  v_gst_rate NUMERIC(4,2);
  v_gst_amount NUMERIC(10,2);
  v_expected_total NUMERIC(10,2);
  v_res public.consultation_reservations%ROWTYPE;
  v_slot_start TIMESTAMPTZ;
  v_slot_end TIMESTAMPTZ;
  v_customer_name TEXT;
  v_customer_email TEXT;
  v_customer_phone TEXT;
  v_business_name TEXT;
  v_primary_challenge TEXT;
  v_desired_outcome TEXT;
  v_website TEXT;
  v_linkedin TEXT;
  v_booking_date DATE;
  v_booking_time TEXT;
  v_duration_minutes INT;
  v_meeting_link TEXT := 'PENDING_CALENDAR_PROVISIONING';
  v_rec RECORD;
  v_pay_by_pay public.payments%ROWTYPE;
  v_pay_by_ord public.payments%ROWTYPE;
  v_pay_by_pay_cnt INT := 0;
  v_pay_by_ord_cnt INT := 0;
  v_bkg_by_pay public.bookings%ROWTYPE;
  v_bkg_by_ord public.bookings%ROWTYPE;
  v_bkg_by_pay_cnt INT := 0;
  v_bkg_by_ord_cnt INT := 0;
  v_existing_payment public.payments%ROWTYPE;
  v_new_payment public.payments%ROWTYPE;
  v_existing_booking public.bookings%ROWTYPE;
  v_has_payment BOOLEAN := false;
  v_has_booking BOOLEAN := false;
  v_booking_id TEXT;
  v_booking_code TEXT;
  v_booking_status TEXT := 'confirmed';
  v_booking_notes TEXT := 'Booked online with verified Razorpay payment. Official calendar meeting link pending host synchronization.';
  v_is_slot_conflicted BOOLEAN := false;
  v_diag_constraint TEXT;
  v_diag_message TEXT;
  v_existing_lead_id TEXT;
  v_crm_lead_uuid UUID;
  v_crm_lead_text TEXT;
  v_crm_id_type TEXT;
  v_lead_status TEXT := 'skipped';
BEGIN
  IF v_clean_order_id IS NULL OR v_clean_payment_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'INVALID_PARAMETERS',
      'error', 'Order ID and Payment ID are required for consultation fulfillment.'
    );
  END IF;

  -- Amount & Currency Validation
  IF p_amount IS NULL OR p_amount = 'NaN'::numeric OR p_amount = 'Infinity'::numeric OR p_amount = '-Infinity'::numeric OR p_amount <= 0 OR p_amount > 1000000.00 OR pg_catalog.scale(p_amount) > 2 THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'INVALID_AMOUNT',
      'error', 'Invalid consultation payment amount. Amount must be a positive number with at most two decimal places.'
    );
  END IF;

  IF p_currency IS NULL OR pg_catalog.btrim(p_currency, E' \t\n\r\f\v') = '' THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'INVALID_CURRENCY',
      'error', 'Currency is mandatory and must not be empty.'
    );
  END IF;

  v_currency := pg_catalog.upper(pg_catalog.btrim(p_currency, E' \t\n\r\f\v'));
  IF v_currency <> 'INR' THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'INVALID_CURRENCY',
      'error', 'Invalid currency. Consultation payments must be denominated in INR.'
    );
  END IF;

  IF p_user_id IS NOT NULL THEN
    SELECT EXISTS(SELECT 1 FROM auth.users WHERE id = p_user_id) INTO v_user_exists;
    IF NOT v_user_exists THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'fulfilled', false,
        'code', 'INVALID_USER_ID',
        'error', 'Specified user_id does not exist in auth.users.'
      );
    END IF;
  END IF;

  -- Extract and validate intake brief parameters
  v_customer_name := COALESCE(
    NULLIF(pg_catalog.btrim(COALESCE(p_booking_details->>'customer_name', p_booking_details->>'customerName', ''), E' \t\n\r\f\v'), ''),
    'Valued Client'
  );
  v_customer_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_booking_details->>'customer_email', p_booking_details->>'customerEmail', ''), E' \t\n\r\f\v'));
  v_customer_phone := pg_catalog.substr(pg_catalog.btrim(COALESCE(p_booking_details->>'customer_phone', p_booking_details->>'customerPhone', ''), E' \t\n\r\f\v'), 1, 30);
  v_business_name := pg_catalog.btrim(COALESCE(p_booking_details->>'business_name', p_booking_details->>'businessName', ''), E' \t\n\r\f\v');
  v_primary_challenge := COALESCE(
    NULLIF(pg_catalog.btrim(COALESCE(p_booking_details->>'primary_challenge', p_booking_details->>'primaryChallenge', ''), E' \t\n\r\f\v'), ''),
    'Business Growth Strategy'
  );
  v_desired_outcome := pg_catalog.btrim(COALESCE(p_booking_details->>'desired_outcome', p_booking_details->>'desiredOutcome', ''), E' \t\n\r\f\v');
  v_website := NULLIF(pg_catalog.btrim(COALESCE(p_booking_details->>'website', ''), E' \t\n\r\f\v'), '');
  v_linkedin := NULLIF(pg_catalog.btrim(COALESCE(p_booking_details->>'linkedin', ''), E' \t\n\r\f\v'), '');

  BEGIN
    v_booking_date := (p_booking_details->>'date')::date;
  EXCEPTION WHEN OTHERS THEN
    BEGIN
      v_booking_date := (p_booking_details->>'booking_date')::date;
    EXCEPTION WHEN OTHERS THEN
      v_booking_date := NULL;
    END;
  END;

  v_booking_time := pg_catalog.substr(pg_catalog.btrim(COALESCE(p_booking_details->>'time', p_booking_details->>'booking_time', ''), E' \t\n\r\f\v'), 1, 20);

  IF v_customer_email = '' OR v_booking_date IS NULL OR v_booking_time = '' THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'INVALID_BOOKING_DETAILS',
      'error', 'Missing required intake brief data: customer_email, date, and time slot are mandatory.'
    );
  END IF;

  -- Advisory locks for shared calendar and transaction serialization
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('primary_consultation'));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fulfill_consult_pay:' || v_clean_payment_id, 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fulfill_consult_ord:' || v_clean_order_id, 0));

  -- Authoritative catalog product & pricing validation (FOR SHARE)
  SELECT * INTO v_product
  FROM public.consultation_products
  WHERE id = v_target_product_id AND active = true
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'PRODUCT_NOT_FOUND',
      'error', 'Consultation product not found or inactive.'
    );
  END IF;

  v_base_price := v_product.base_price;
  v_gst_rate := v_product.gst_rate;
  v_gst_amount := pg_catalog.round(v_base_price * v_gst_rate, 2);
  v_expected_total := v_base_price + v_gst_amount;

  IF p_amount <> v_expected_total THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'AMOUNT_MISMATCH',
      'error', pg_catalog.format('Amount mismatch: expected %s INR (Base: %s + GST: %s), received %s INR.', v_expected_total, v_base_price, v_gst_amount, p_amount)
    );
  END IF;

  v_duration_minutes := COALESCE(v_product.duration_minutes, 30);

  -- 1. Idempotency & Security Invariant Checks FIRST (before reservation status check)
  FOR v_rec IN SELECT * FROM public.payments WHERE razorpay_payment_id = v_clean_payment_id FOR UPDATE LOOP
    v_pay_by_pay_cnt := v_pay_by_pay_cnt + 1;
    IF v_pay_by_pay_cnt = 1 THEN v_pay_by_pay := v_rec; END IF;
  END LOOP;

  FOR v_rec IN SELECT * FROM public.payments WHERE razorpay_order_id = v_clean_order_id FOR UPDATE LOOP
    v_pay_by_ord_cnt := v_pay_by_ord_cnt + 1;
    IF v_pay_by_ord_cnt = 1 THEN v_pay_by_ord := v_rec; END IF;
  END LOOP;

  IF v_pay_by_pay_cnt > 1 OR v_pay_by_ord_cnt > 1 THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Multiple payment ledger rows matched payment_id or order_id.'
    );
  END IF;

  IF v_pay_by_pay.id IS NOT NULL AND v_pay_by_ord.id IS NOT NULL AND v_pay_by_pay.id IS DISTINCT FROM v_pay_by_ord.id THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Payment ID and Order ID resolve to different payment rows.'
    );
  END IF;

  IF v_pay_by_pay.id IS NOT NULL THEN
    v_existing_payment := v_pay_by_pay;
    v_has_payment := true;
  ELSIF v_pay_by_ord.id IS NOT NULL THEN
    v_existing_payment := v_pay_by_ord;
    v_has_payment := true;
  END IF;

  FOR v_rec IN SELECT * FROM public.bookings WHERE payment_id = v_clean_payment_id FOR UPDATE LOOP
    v_bkg_by_pay_cnt := v_bkg_by_pay_cnt + 1;
    IF v_bkg_by_pay_cnt = 1 THEN v_bkg_by_pay := v_rec; END IF;
  END LOOP;

  FOR v_rec IN SELECT * FROM public.bookings WHERE razorpay_order_id = v_clean_order_id FOR UPDATE LOOP
    v_bkg_by_ord_cnt := v_bkg_by_ord_cnt + 1;
    IF v_bkg_by_ord_cnt = 1 THEN v_bkg_by_ord := v_rec; END IF;
  END LOOP;

  IF v_bkg_by_pay_cnt > 1 OR v_bkg_by_ord_cnt > 1 THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Multiple booking rows matched payment_id or order_id.'
    );
  END IF;

  IF v_bkg_by_pay.id IS NOT NULL AND v_bkg_by_ord.id IS NOT NULL AND v_bkg_by_pay.id IS DISTINCT FROM v_bkg_by_ord.id THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Payment ID and Order ID resolve to different booking rows.'
    );
  END IF;

  IF v_bkg_by_pay.id IS NOT NULL THEN
    v_existing_booking := v_bkg_by_pay;
    v_has_booking := true;
  ELSIF v_bkg_by_ord.id IS NOT NULL THEN
    v_existing_booking := v_bkg_by_ord;
    v_has_booking := true;
  END IF;

  IF v_has_payment THEN
    IF v_existing_payment.razorpay_order_id IS DISTINCT FROM v_clean_order_id
       OR v_existing_payment.razorpay_payment_id IS DISTINCT FROM v_clean_payment_id
       OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_existing_payment.item_type, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'consultation'
       OR NULLIF(pg_catalog.btrim(COALESCE(v_existing_payment.item_id::text, ''), E' \t\n\r\f\v'), '') IS DISTINCT FROM v_target_product_id::text
       OR v_existing_payment.amount IS NULL
       OR v_existing_payment.amount IS DISTINCT FROM v_expected_total
       OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_existing_payment.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR'
       OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_existing_payment.status, ''), E' \t\n\r\f\v')) NOT IN ('captured', 'paid', 'completed')
       OR v_existing_payment.user_id IS DISTINCT FROM p_user_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'fulfilled', false,
        'code', 'IDEMPOTENCY_CONFLICT',
        'error', 'Security violation: existing payment record conflicts with order, payment, product, amount, currency, status, or user ownership.'
      );
    END IF;
  END IF;

  IF v_has_booking THEN
    IF v_existing_booking.razorpay_order_id IS DISTINCT FROM v_clean_order_id
       OR v_existing_booking.payment_id IS DISTINCT FROM v_clean_payment_id
       OR v_existing_booking.total_amount IS NULL
       OR v_existing_booking.total_amount IS DISTINCT FROM v_expected_total
       OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_existing_booking.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR'
       OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_existing_booking.customer_email, ''), E' \t\n\r\f\v')) IS DISTINCT FROM v_customer_email
       OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_existing_booking.status, ''), E' \t\n\r\f\v')) NOT IN ('confirmed', 'reschedule_pending', 'rescheduled', 'completed')
       OR v_existing_booking.user_id IS DISTINCT FROM p_user_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'fulfilled', false,
        'code', 'IDEMPOTENCY_CONFLICT',
        'error', 'Security violation: existing booking record conflicts with order, payment, amount, currency, email, status, or user ownership.'
      );
    END IF;
  END IF;

  -- Case A: Already fulfilled idempotent replay (duplicate webhook or browser verify after webhook)
  IF v_has_booking AND v_has_payment THEN
    IF v_existing_payment.invoice_number IS NOT NULL
       AND (v_existing_booking.invoice_number IS NULL OR pg_catalog.btrim(v_existing_booking.invoice_number, E' \t\n\r\f\v') = '') THEN
      UPDATE public.bookings
      SET invoice_number = v_existing_payment.invoice_number,
          updated_at = pg_catalog.now()
      WHERE id = v_existing_booking.id
      RETURNING * INTO v_existing_booking;
    END IF;

    UPDATE public.consultation_reservations
    SET status = 'confirmed', updated_at = pg_catalog.now()
    WHERE order_id = v_clean_order_id AND status = 'reserved';

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'fulfilled', true,
      'already_fulfilled', true,
      'booking', pg_catalog.row_to_json(v_existing_booking),
      'payment', pg_catalog.row_to_json(v_existing_payment),
      'booking_id', v_existing_booking.id,
      'booking_code', v_existing_booking.booking_code,
      'order_id', v_clean_order_id,
      'payment_id', v_clean_payment_id,
      'invoice_number', v_existing_payment.invoice_number
    );
  END IF;

  -- 2. Verify active matching reservation exists, matches calendar, is 'reserved', and is unexpired
  SELECT * INTO v_res
  FROM public.consultation_reservations
  WHERE order_id = v_clean_order_id
    AND consultation_id = 'primary_consultation'
    AND status = 'reserved'
    AND expires_at > pg_catalog.now()
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'fulfilled', false,
      'code', 'RESERVATION_EXPIRED_OR_MISSING',
      'error', 'Consultation reservation has expired, does not exist, or was already fulfilled.'
    );
  END IF;

  v_slot_start := v_res.slot_start;
  v_slot_end := v_res.slot_end;

  -- 3. Final cross-table overlap check against confirmed/rescheduled bookings
  IF EXISTS (
    SELECT 1 FROM public.bookings
    WHERE status IN ('confirmed', 'rescheduled')
      AND tstzrange(slot_start, slot_end, '[)') && tstzrange(v_slot_start, v_slot_end, '[)')
  ) THEN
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

  -- 4. Insert payment record (if not already healed)
  IF NOT v_has_payment THEN
    INSERT INTO public.payments (
      user_id, item_type, item_id, item_title,
      amount, currency, razorpay_order_id, razorpay_payment_id, status, created_at, updated_at
    ) VALUES (
      p_user_id,
      'consultation',
      v_product.id,
      COALESCE(v_product.name, 'Business Growth & Scaling Consultation'),
      v_expected_total,
      'INR',
      v_clean_order_id,
      v_clean_payment_id,
      'captured',
      pg_catalog.now(),
      pg_catalog.now()
    )
    RETURNING * INTO v_new_payment;
  ELSE
    v_new_payment := v_existing_payment;
  END IF;

  -- 5. Insert Booking Record (if not already present) with unconfirmed meeting_link = 'PENDING_CALENDAR_PROVISIONING'
  IF NOT v_has_booking THEN
    FOR i IN 1..5 LOOP
      BEGIN
        v_booking_id := 'bkg_' || pg_catalog.gen_random_uuid()::text;
        v_booking_code := 'DM-' || pg_catalog.to_char(pg_catalog.now(), 'YYYY') || '-' ||
                          pg_catalog.upper(pg_catalog.substr(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 8));

        INSERT INTO public.bookings (
          id, booking_code, customer_name, customer_email, customer_phone, business_name,
          primary_challenge, desired_outcome, website, linkedin, booking_date,
          booking_time, duration_minutes, base_amount, gst_rate, gst_amount,
          total_amount, currency, payment_id, razorpay_order_id, invoice_number,
          meeting_link, meet_url, status, user_id, slot_start, slot_end, notes, created_at, updated_at
        ) VALUES (
          v_booking_id,
          v_booking_code,
          v_customer_name,
          v_customer_email,
          v_customer_phone,
          v_business_name,
          v_primary_challenge,
          v_desired_outcome,
          v_website,
          v_linkedin,
          v_booking_date,
          v_booking_time,
          v_duration_minutes,
          v_base_price,
          v_gst_rate,
          v_gst_amount,
          v_expected_total,
          'INR',
          v_clean_payment_id,
          v_clean_order_id,
          v_new_payment.invoice_number,
          v_meeting_link,
          v_meeting_link,
          v_booking_status,
          p_user_id,
          v_slot_start,
          v_slot_end,
          v_booking_notes,
          pg_catalog.now(),
          pg_catalog.now()
        )
        RETURNING * INTO v_existing_booking;

        v_has_booking := true;
        EXIT;
      EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_diag_constraint = CONSTRAINT_NAME, v_diag_message = MESSAGE_TEXT;
        IF (v_diag_constraint = 'idx_unique_active_booking_slot' OR v_diag_message LIKE '%idx_unique_active_booking_slot%')
           AND NOT v_is_slot_conflicted THEN
          v_is_slot_conflicted := true;
          v_booking_status := 'reschedule_pending';
          v_booking_notes := 'SLOT_CONFLICT: Concurrent checkout won active slot. Payment captured safely (Razorpay ' || v_clean_payment_id || '). Priority reschedule required.';
        ELSIF v_diag_constraint IN ('bookings_booking_code_key', 'bookings_pkey')
           OR v_diag_message LIKE '%bookings_booking_code%'
           OR v_diag_message LIKE '%bookings_pkey%' THEN
          CONTINUE;
        ELSE
          RAISE;
        END IF;
      END;
    END LOOP;

    IF NOT v_has_booking THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Exhausted retry attempts while creating consultation booking.';
    END IF;
  END IF;

  -- 6. Atomic CRM Lead Synchronization
  SELECT id::text INTO v_existing_lead_id
  FROM public.crm_leads
  WHERE notes IS NOT NULL AND pg_catalog.strpos(notes, v_clean_payment_id) > 0
  LIMIT 1;

  IF v_existing_lead_id IS NOT NULL THEN
    v_lead_status := 'already_exists';
  ELSE
    SELECT data_type INTO v_crm_id_type
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'crm_leads'
      AND column_name = 'id';

    IF v_crm_id_type = 'uuid' THEN
      v_crm_lead_uuid := pg_catalog.gen_random_uuid();
      EXECUTE $crm_uuid$
        INSERT INTO public.crm_leads (
          id, name, email, phone, source, interest, notes, status, amount, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
        )
      $crm_uuid$
      USING
        v_crm_lead_uuid,
        v_customer_name,
        v_customer_email,
        v_customer_phone,
        'Consultation Intake (Paid)',
        '1-on-1 Business Growth Consultation',
        ('Booking Code: ' || v_existing_booking.booking_code || ', Date: ' || v_existing_booking.booking_date::text || ' at ' || v_existing_booking.booking_time ||
         ', Payment: ' || v_clean_payment_id),
        'New',
        v_expected_total,
        pg_catalog.now(),
        pg_catalog.now();
      v_existing_lead_id := v_crm_lead_uuid::text;
    ELSE
      v_crm_lead_text := 'lead_' || pg_catalog.gen_random_uuid()::text;
      EXECUTE $crm_text$
        INSERT INTO public.crm_leads (
          id, name, email, phone, source, interest, notes, status, amount, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
        )
      $crm_text$
      USING
        v_crm_lead_text,
        v_customer_name,
        v_customer_email,
        v_customer_phone,
        'Consultation Intake (Paid)',
        '1-on-1 Business Growth Consultation',
        ('Booking Code: ' || v_existing_booking.booking_code || ', Date: ' || v_existing_booking.booking_date::text || ' at ' || v_existing_booking.booking_time ||
         ', Payment: ' || v_clean_payment_id),
        'New',
        v_expected_total,
        pg_catalog.now(),
        pg_catalog.now();
      v_existing_lead_id := v_crm_lead_text;
    END IF;
    v_lead_status := 'saved';
  END IF;

  -- 7. Confirm the reservation atomically in the same transaction
  UPDATE public.consultation_reservations
  SET status = 'confirmed',
      updated_at = pg_catalog.now()
  WHERE id = v_res.id;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'fulfilled', true,
    'already_fulfilled', false,
    'slot_conflict', v_is_slot_conflicted,
    'action_required', CASE WHEN v_is_slot_conflicted THEN 'reschedule_required' ELSE NULL END,
    'booking', pg_catalog.row_to_json(v_existing_booking),
    'payment', pg_catalog.row_to_json(v_new_payment),
    'booking_id', v_existing_booking.id,
    'booking_code', v_existing_booking.booking_code,
    'order_id', v_clean_order_id,
    'payment_id', v_clean_payment_id,
    'invoice_number', v_new_payment.invoice_number,
    'meeting_link', v_meeting_link,
    'lead_status', v_lead_status,
    'lead_id', v_existing_lead_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fulfill_consultation_payment(UUID, TEXT, TEXT, NUMERIC, TEXT, JSONB, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fulfill_consultation_payment(UUID, TEXT, TEXT, NUMERIC, TEXT, JSONB, UUID) TO service_role;

COMMIT;
