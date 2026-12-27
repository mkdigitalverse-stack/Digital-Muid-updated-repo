-- ============================================================================
-- Migration: 20261210000001_remediate_subscribers_attribution_and_lead_rls.sql
-- Purpose:
--   1. Create public.newsletter_subscribers idempotently with RLS and least-privilege grants.
--   2. Add UTM/referrer/landing_page attribution columns to crm_leads,
--      contact_messages, and newsletter_subscribers.
--   3. Harden public.contact_messages and public.crm_leads RLS & table grants so
--      anonymous users can INSERT leads/messages/subscribers but NEVER SELECT/UPDATE/DELETE,
--      and only admins (public.is_admin()) can read/manage rows.
--   4. Update fulfill_consultation_payment (7-arg) and fulfill_resource_purchase (10-arg)
--      RPCs so pre-checkout abandoned leads ('Consultation Checkout Initiated' /
--      'Resource Paid Checkout Initiated') are promoted in-place to
--      status = 'Converted' upon verified payment fulfillment.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Create public.newsletter_subscribers idempotently
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.newsletter_subscribers (
  id TEXT PRIMARY KEY DEFAULT (gen_random_uuid())::text,
  email TEXT UNIQUE NOT NULL,
  name TEXT,
  source VARCHAR(100) NOT NULL DEFAULT 'Homepage Brief',
  is_active BOOLEAN NOT NULL DEFAULT true,
  subscribed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  utm_content TEXT,
  utm_term TEXT,
  referrer TEXT,
  landing_page TEXT
);

ALTER TABLE public.newsletter_subscribers
  ADD COLUMN IF NOT EXISTS name TEXT,
  ADD COLUMN IF NOT EXISTS source VARCHAR(100) NOT NULL DEFAULT 'Homepage Brief',
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS subscribed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS utm_source TEXT,
  ADD COLUMN IF NOT EXISTS utm_medium TEXT,
  ADD COLUMN IF NOT EXISTS utm_campaign TEXT,
  ADD COLUMN IF NOT EXISTS utm_content TEXT,
  ADD COLUMN IF NOT EXISTS utm_term TEXT,
  ADD COLUMN IF NOT EXISTS referrer TEXT,
  ADD COLUMN IF NOT EXISTS landing_page TEXT;

CREATE INDEX IF NOT EXISTS idx_newsletter_subscribers_email
  ON public.newsletter_subscribers (email);

CREATE UNIQUE INDEX IF NOT EXISTS idx_newsletter_subscribers_email_lower
  ON public.newsletter_subscribers (lower(btrim(email)));

ALTER TABLE public.newsletter_subscribers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public Insert Subscribers" ON public.newsletter_subscribers;
CREATE POLICY "Public Insert Subscribers"
  ON public.newsletter_subscribers
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (true);

DROP POLICY IF EXISTS "Admin All Subscribers" ON public.newsletter_subscribers;
CREATE POLICY "Admin All Subscribers"
  ON public.newsletter_subscribers
  FOR ALL
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

REVOKE ALL ON public.newsletter_subscribers FROM PUBLIC, anon, authenticated;
GRANT INSERT ON public.newsletter_subscribers TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.newsletter_subscribers TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 2. Add attribution columns to crm_leads and contact_messages
-- ----------------------------------------------------------------------------
ALTER TABLE public.crm_leads
  ADD COLUMN IF NOT EXISTS utm_source TEXT,
  ADD COLUMN IF NOT EXISTS utm_medium TEXT,
  ADD COLUMN IF NOT EXISTS utm_campaign TEXT,
  ADD COLUMN IF NOT EXISTS utm_content TEXT,
  ADD COLUMN IF NOT EXISTS utm_term TEXT,
  ADD COLUMN IF NOT EXISTS referrer TEXT,
  ADD COLUMN IF NOT EXISTS landing_page TEXT;

ALTER TABLE public.contact_messages
  ADD COLUMN IF NOT EXISTS utm_source TEXT,
  ADD COLUMN IF NOT EXISTS utm_medium TEXT,
  ADD COLUMN IF NOT EXISTS utm_campaign TEXT,
  ADD COLUMN IF NOT EXISTS utm_content TEXT,
  ADD COLUMN IF NOT EXISTS utm_term TEXT,
  ADD COLUMN IF NOT EXISTS referrer TEXT,
  ADD COLUMN IF NOT EXISTS landing_page TEXT;

-- ----------------------------------------------------------------------------
-- 3. Harden RLS and Privileges on public.contact_messages and public.crm_leads
-- ----------------------------------------------------------------------------
ALTER TABLE public.contact_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public Insert Contact Messages" ON public.contact_messages;
CREATE POLICY "Public Insert Contact Messages"
  ON public.contact_messages
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (true);

DROP POLICY IF EXISTS "Admin All Contact Messages" ON public.contact_messages;
CREATE POLICY "Admin All Contact Messages"
  ON public.contact_messages
  FOR ALL
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

REVOKE ALL ON public.contact_messages FROM PUBLIC, anon, authenticated;
GRANT INSERT ON public.contact_messages TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact_messages TO authenticated, service_role;

ALTER TABLE public.crm_leads ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public Insert Leads" ON public.crm_leads;
DROP POLICY IF EXISTS "Public Insert CRM Leads" ON public.crm_leads;
CREATE POLICY "Public Insert CRM Leads"
  ON public.crm_leads
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (true);

DROP POLICY IF EXISTS "Admin All Leads" ON public.crm_leads;
DROP POLICY IF EXISTS "Admin All CRM Leads" ON public.crm_leads;
CREATE POLICY "Admin All CRM Leads"
  ON public.crm_leads
  FOR ALL
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

REVOKE ALL ON public.crm_leads FROM PUBLIC, anon, authenticated;
GRANT INSERT ON public.crm_leads TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.crm_leads TO authenticated, service_role;

-- Drop any unused multi-arg overloads if present
DROP FUNCTION IF EXISTS public.fulfill_consultation_payment(
  UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, TEXT, TEXT, TEXT, TEXT
);
DROP FUNCTION IF EXISTS public.fulfill_resource_purchase(
  UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT, NUMERIC, JSONB
);

-- ----------------------------------------------------------------------------
-- 4. Update fulfill_consultation_payment (7-arg) to promote pre-checkout leads
--    ('Consultation Checkout Initiated') in-place to status = 'Converted'
-- ----------------------------------------------------------------------------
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
  v_precheckout_lead_id TEXT;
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

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('primary_consultation'));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fulfill_consult_pay:' || v_clean_payment_id, 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fulfill_consult_ord:' || v_clean_order_id, 0));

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

  -- Case A: Already fulfilled idempotent replay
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

    UPDATE public.crm_leads
    SET status = 'Converted',
        source = 'Consultation Intake (Paid)',
        amount = v_expected_total,
        updated_at = pg_catalog.now()
    WHERE notes IS NOT NULL
      AND (pg_catalog.strpos(notes, v_clean_payment_id) > 0 OR pg_catalog.strpos(notes, v_clean_order_id) > 0);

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

  -- 6. Atomic CRM Lead Synchronization (promotes pre-checkout lead to 'Converted' or inserts 'Converted')
  SELECT id::text INTO v_existing_lead_id
  FROM public.crm_leads
  WHERE notes IS NOT NULL AND pg_catalog.strpos(notes, v_clean_payment_id) > 0
  LIMIT 1;

  IF v_existing_lead_id IS NOT NULL THEN
    UPDATE public.crm_leads
    SET status = 'Converted',
        source = 'Consultation Intake (Paid)',
        amount = v_expected_total,
        updated_at = pg_catalog.now()
    WHERE id::text = v_existing_lead_id;
    v_lead_status := 'already_exists';
  ELSE
    SELECT id::text INTO v_precheckout_lead_id
    FROM public.crm_leads
    WHERE notes IS NOT NULL AND pg_catalog.strpos(notes, v_clean_order_id) > 0
    ORDER BY created_at DESC
    LIMIT 1
    FOR UPDATE;

    IF v_precheckout_lead_id IS NOT NULL THEN
      UPDATE public.crm_leads
      SET name = v_customer_name,
          email = v_customer_email,
          phone = v_customer_phone,
          source = 'Consultation Intake (Paid)',
          interest = '1-on-1 Business Growth Consultation',
          notes = ('Booking Code: ' || v_existing_booking.booking_code || ', Date: ' || v_existing_booking.booking_date::text || ' at ' || v_existing_booking.booking_time ||
                   ', Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id),
          status = 'Converted',
          amount = v_expected_total,
          updated_at = pg_catalog.now()
      WHERE id::text = v_precheckout_lead_id;
      v_existing_lead_id := v_precheckout_lead_id;
      v_lead_status := 'saved';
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
           ', Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id),
          'Converted',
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
           ', Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id),
          'Converted',
          v_expected_total,
          pg_catalog.now(),
          pg_catalog.now();
        v_existing_lead_id := v_crm_lead_text;
      END IF;
      v_lead_status := 'saved';
    END IF;
  END IF;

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

-- ----------------------------------------------------------------------------
-- 5. Update fulfill_resource_purchase (10-arg) to promote pre-checkout leads
--    ('Resource Paid Checkout Initiated') in-place to status = 'Converted'
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fulfill_resource_purchase(
  p_user_id UUID,
  p_resource_id UUID,
  p_amount NUMERIC,
  p_currency TEXT,
  p_order_id TEXT,
  p_payment_id TEXT,
  p_customer_name TEXT DEFAULT NULL,
  p_customer_email TEXT DEFAULT NULL,
  p_customer_phone TEXT DEFAULT NULL,
  p_resource_title TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_clean_order_id TEXT;
  v_clean_payment_id TEXT;
  v_currency TEXT;
  v_user_exists BOOLEAN := false;
  v_resource public.resources%ROWTYPE;
  v_expected_price NUMERIC(10,2);
  v_effective_title TEXT;
  v_clean_name TEXT;
  v_clean_email TEXT;
  v_clean_phone TEXT;

  v_rec RECORD;
  v_existing_pur_by_pay public.resource_purchases%ROWTYPE;
  v_existing_pur_by_ord public.resource_purchases%ROWTYPE;
  v_pur_by_pay_cnt INTEGER := 0;
  v_pur_by_ord_cnt INTEGER := 0;

  v_existing_pay_by_pay public.payments%ROWTYPE;
  v_existing_pay_by_ord public.payments%ROWTYPE;
  v_pay_by_pay_cnt INTEGER := 0;
  v_pay_by_ord_cnt INTEGER := 0;

  v_existing_user_pur public.resource_purchases%ROWTYPE;

  v_purchase public.resource_purchases%ROWTYPE;
  v_payment public.payments%ROWTYPE;
  v_has_purchase BOOLEAN := false;
  v_has_payment BOOLEAN := false;

  v_existing_lead_id TEXT;
  v_precheckout_lead_id TEXT;
  v_crm_id_type TEXT;
  v_crm_lead_uuid UUID;
  v_crm_lead_text TEXT;
  v_lead_status TEXT := 'skipped';

  v_diag_constraint TEXT;
  v_diag_message TEXT;
BEGIN
  v_clean_order_id := pg_catalog.btrim(COALESCE(p_order_id, ''), E' \t\n\r\f\v');
  v_clean_payment_id := pg_catalog.btrim(COALESCE(p_payment_id, ''), E' \t\n\r\f\v');

  IF p_resource_id IS NULL OR pg_catalog.length(v_clean_order_id) = 0 OR pg_catalog.length(v_clean_payment_id) = 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'INVALID_PARAMETERS',
      'error', 'Valid resource_id, order_id, and payment_id are required for resource fulfillment.'
    );
  END IF;

  IF p_currency IS NULL OR pg_catalog.btrim(p_currency, E' \t\n\r\f\v') = '' THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'INVALID_CURRENCY',
      'error', 'Currency is mandatory and must be INR.'
    );
  END IF;

  v_currency := pg_catalog.upper(pg_catalog.btrim(p_currency, E' \t\n\r\f\v'));
  IF v_currency IS DISTINCT FROM 'INR' THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'INVALID_CURRENCY',
      'error', pg_catalog.format('Unsupported currency %s. Only INR resource payments are accepted.', v_currency)
    );
  END IF;

  IF p_user_id IS NOT NULL THEN
    SELECT EXISTS(SELECT 1 FROM auth.users WHERE id = p_user_id) INTO v_user_exists;
    IF NOT v_user_exists THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'code', 'INVALID_USER_ID',
        'error', 'Specified user_id does not exist in auth.users.'
      );
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fulfill_res_pay:' || v_clean_payment_id, 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fulfill_res_ord:' || v_clean_order_id, 0));
  IF p_user_id IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fulfill_res_usr:' || p_user_id::TEXT || ':' || p_resource_id::TEXT, 0));
  END IF;

  SELECT * INTO v_resource
  FROM public.resources
  WHERE id = p_resource_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'RESOURCE_NOT_FOUND',
      'error', 'Resource record was not found in authoritative catalog.'
    );
  END IF;

  IF pg_catalog.lower(pg_catalog.btrim(COALESCE(v_resource.status, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'published' THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'RESOURCE_UNAVAILABLE',
      'error', 'Resource is not published and cannot be fulfilled.'
    );
  END IF;

  IF pg_catalog.lower(pg_catalog.btrim(COALESCE(v_resource.access_type, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'paid'
     OR v_resource.price IS NULL
     OR v_resource.price = 'NaN'::NUMERIC
     OR v_resource.price <= 0
     OR v_resource.price > 99999999.99
     OR pg_catalog.round(v_resource.price, 2) IS DISTINCT FROM v_resource.price
     OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_resource.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR' THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'INVALID_RESOURCE_PRICING',
      'error', 'Resource is not configured as an active paid INR product.'
    );
  END IF;

  v_expected_price := pg_catalog.round(v_resource.price, 2)::NUMERIC(10,2);

  IF p_amount IS NULL
     OR p_amount = 'NaN'::NUMERIC
     OR p_amount <= 0
     OR p_amount > 99999999.99
     OR pg_catalog.round(p_amount, 2) IS DISTINCT FROM p_amount
     OR p_amount IS DISTINCT FROM v_expected_price THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'AMOUNT_MISMATCH',
      'error', pg_catalog.format('Amount mismatch: expected INR %s, received %s.', v_expected_price, COALESCE(p_amount::TEXT, 'NULL'))
    );
  END IF;

  v_effective_title := COALESCE(
    NULLIF(pg_catalog.btrim(COALESCE(p_resource_title, ''), E' \t\n\r\f\v'), ''),
    v_resource.title,
    'Digital Resource Toolkit'
  );
  v_clean_name := NULLIF(pg_catalog.btrim(COALESCE(p_customer_name, ''), E' \t\n\r\f\v'), '');
  v_clean_email := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_customer_email, ''), E' \t\n\r\f\v')), '');
  v_clean_phone := NULLIF(pg_catalog.btrim(COALESCE(p_customer_phone, ''), E' \t\n\r\f\v'), '');

  FOR v_rec IN SELECT * FROM public.resource_purchases WHERE razorpay_payment_id = v_clean_payment_id FOR UPDATE LOOP
    v_pur_by_pay_cnt := v_pur_by_pay_cnt + 1;
    IF v_pur_by_pay_cnt = 1 THEN v_existing_pur_by_pay := v_rec; END IF;
  END LOOP;

  FOR v_rec IN SELECT * FROM public.resource_purchases WHERE razorpay_order_id = v_clean_order_id FOR UPDATE LOOP
    v_pur_by_ord_cnt := v_pur_by_ord_cnt + 1;
    IF v_pur_by_ord_cnt = 1 THEN v_existing_pur_by_ord := v_rec; END IF;
  END LOOP;

  FOR v_rec IN SELECT * FROM public.payments WHERE razorpay_payment_id = v_clean_payment_id FOR UPDATE LOOP
    v_pay_by_pay_cnt := v_pay_by_pay_cnt + 1;
    IF v_pay_by_pay_cnt = 1 THEN v_existing_pay_by_pay := v_rec; END IF;
  END LOOP;

  FOR v_rec IN SELECT * FROM public.payments WHERE razorpay_order_id = v_clean_order_id FOR UPDATE LOOP
    v_pay_by_ord_cnt := v_pay_by_ord_cnt + 1;
    IF v_pay_by_ord_cnt = 1 THEN v_existing_pay_by_ord := v_rec; END IF;
  END LOOP;

  IF v_pur_by_pay_cnt > 1 OR v_pur_by_ord_cnt > 1 THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Multiple resource purchase rows matched payment_id or order_id.'
    );
  END IF;

  IF v_pay_by_pay_cnt > 1 OR v_pay_by_ord_cnt > 1 THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Multiple payment ledger rows matched payment_id or order_id.'
    );
  END IF;

  IF v_existing_pur_by_pay.id IS NOT NULL
     AND v_existing_pur_by_ord.id IS NOT NULL
     AND v_existing_pur_by_pay.id IS DISTINCT FROM v_existing_pur_by_ord.id THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Payment ID and Order ID resolve to different resource_purchases records.'
    );
  END IF;

  IF v_existing_pay_by_pay.id IS NOT NULL
     AND v_existing_pay_by_ord.id IS NOT NULL
     AND v_existing_pay_by_pay.id IS DISTINCT FROM v_existing_pay_by_ord.id THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Payment ID and Order ID resolve to different payment ledger records.'
    );
  END IF;

  IF v_existing_pur_by_ord.id IS NOT NULL
     AND pg_catalog.btrim(COALESCE(v_existing_pur_by_ord.razorpay_payment_id, ''), E' \t\n\r\f\v') IS DISTINCT FROM v_clean_payment_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Existing resource purchase for this order_id is bound to a different payment_id.'
    );
  END IF;

  IF v_existing_pur_by_pay.id IS NOT NULL
     AND pg_catalog.btrim(COALESCE(v_existing_pur_by_pay.razorpay_order_id, ''), E' \t\n\r\f\v') IS DISTINCT FROM v_clean_order_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Existing resource purchase for this payment_id is bound to a different order_id.'
    );
  END IF;

  IF v_existing_pay_by_ord.id IS NOT NULL
     AND pg_catalog.btrim(COALESCE(v_existing_pay_by_ord.razorpay_payment_id, ''), E' \t\n\r\f\v') IS DISTINCT FROM v_clean_payment_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Existing payment ledger record for this order_id is bound to a different payment_id.'
    );
  END IF;

  IF v_existing_pay_by_pay.id IS NOT NULL
     AND pg_catalog.btrim(COALESCE(v_existing_pay_by_pay.razorpay_order_id, ''), E' \t\n\r\f\v') IS DISTINCT FROM v_clean_order_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Existing payment ledger record for this payment_id is bound to a different order_id.'
    );
  END IF;

  IF v_existing_pur_by_pay.id IS NOT NULL THEN
    v_purchase := v_existing_pur_by_pay;
    v_has_purchase := true;
  ELSIF v_existing_pur_by_ord.id IS NOT NULL THEN
    v_purchase := v_existing_pur_by_ord;
    v_has_purchase := true;
  END IF;

  IF v_existing_pay_by_pay.id IS NOT NULL THEN
    v_payment := v_existing_pay_by_pay;
    v_has_payment := true;
  ELSIF v_existing_pay_by_ord.id IS NOT NULL THEN
    v_payment := v_existing_pay_by_ord;
    v_has_payment := true;
  END IF;

  IF v_has_purchase THEN
    IF v_purchase.razorpay_order_id IS DISTINCT FROM v_clean_order_id
       OR v_purchase.razorpay_payment_id IS DISTINCT FROM v_clean_payment_id
       OR v_purchase.resource_id IS DISTINCT FROM v_resource.id
       OR v_purchase.amount IS NULL
       OR v_purchase.amount = 'NaN'::NUMERIC
       OR pg_catalog.round(v_purchase.amount, 2) IS DISTINCT FROM v_purchase.amount
       OR v_purchase.amount IS DISTINCT FROM v_expected_price
       OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_purchase.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR'
       OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_purchase.status, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'active'
       OR v_purchase.user_id IS DISTINCT FROM p_user_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'code', 'IDEMPOTENCY_CONFLICT',
        'error', 'Existing resource_purchases record conflicts with order, payment, resource, currency, user ownership, status, or amount.'
      );
    END IF;
  END IF;

  IF v_has_payment THEN
    IF v_payment.razorpay_order_id IS DISTINCT FROM v_clean_order_id
       OR v_payment.razorpay_payment_id IS DISTINCT FROM v_clean_payment_id
       OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_payment.item_type, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'resource'
       OR NULLIF(pg_catalog.btrim(COALESCE(v_payment.item_id::TEXT, ''), E' \t\n\r\f\v'), '') IS DISTINCT FROM v_resource.id::TEXT
       OR v_payment.amount IS NULL
       OR v_payment.amount = 'NaN'::NUMERIC
       OR pg_catalog.round(v_payment.amount, 2) IS DISTINCT FROM v_payment.amount
       OR v_payment.amount IS DISTINCT FROM v_expected_price
       OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_payment.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR'
       OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_payment.status, ''), E' \t\n\r\f\v')) NOT IN ('captured', 'paid')
       OR v_payment.user_id IS DISTINCT FROM p_user_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'code', 'IDEMPOTENCY_CONFLICT',
        'error', 'Existing payment ledger record conflicts with order, payment, resource, item type, currency, user ownership, status, or amount.'
      );
    END IF;
  END IF;

  IF NOT v_has_purchase AND p_user_id IS NOT NULL THEN
    SELECT * INTO v_existing_user_pur
    FROM public.resource_purchases
    WHERE user_id = p_user_id
      AND resource_id = v_resource.id
      AND status = 'active'
    FOR UPDATE;

    IF v_existing_user_pur.id IS NOT NULL
       AND (v_existing_user_pur.razorpay_order_id IS DISTINCT FROM v_clean_order_id
            OR v_existing_user_pur.razorpay_payment_id IS DISTINCT FROM v_clean_payment_id) THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'code', 'DUPLICATE_USER_RESOURCE_PURCHASE',
        'error', 'Authenticated user already owns an active purchase for this resource under a different transaction.'
      );
    END IF;
  END IF;

  -- 5A. Case A: Both records exist and match all invariants
  IF v_has_purchase AND v_has_payment THEN
    IF v_payment.invoice_number IS NOT NULL
       AND (v_purchase.invoice_number IS NULL OR pg_catalog.btrim(v_purchase.invoice_number, E' \t\n\r\f\v') = '') THEN
      UPDATE public.resource_purchases
      SET invoice_number = v_payment.invoice_number
      WHERE id = v_purchase.id
      RETURNING * INTO v_purchase;
    END IF;

    UPDATE public.crm_leads
    SET status = 'Converted',
        source = 'Resource Purchase (Paid)',
        amount = v_expected_price,
        updated_at = pg_catalog.now()
    WHERE notes IS NOT NULL
      AND (pg_catalog.strpos(notes, v_clean_payment_id) > 0 OR pg_catalog.strpos(notes, v_clean_order_id) > 0);

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'fulfilled', true,
      'already_fulfilled', true,
      'healed_ledger', false,
      'healed_purchase', false,
      'purchase', pg_catalog.row_to_json(v_purchase),
      'payment', pg_catalog.row_to_json(v_payment),
      'lead_status', 'already_exists',
      'order_id', v_clean_order_id,
      'payment_id', v_clean_payment_id,
      'resource_id', v_resource.id
    );
  END IF;

  -- 5B. Case B: Payment exists, resource_purchases missing -> heal purchase inside subtransaction
  IF v_has_payment AND NOT v_has_purchase THEN
    BEGIN
      INSERT INTO public.resource_purchases (
        user_id, customer_email, customer_phone, resource_id,
        razorpay_order_id, razorpay_payment_id, amount, currency,
        status, invoice_number, purchased_at, created_at
      ) VALUES (
        p_user_id, v_clean_email, v_clean_phone, v_resource.id,
        v_clean_order_id, v_clean_payment_id, v_expected_price, 'INR',
        'active', v_payment.invoice_number, pg_catalog.now(), pg_catalog.now()
      )
      RETURNING * INTO v_purchase;
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_diag_constraint = CONSTRAINT_NAME, v_diag_message = MESSAGE_TEXT;
      IF v_diag_constraint = 'uq_user_resource_purchase' OR v_diag_message LIKE '%uq_user_resource_purchase%' THEN
        RETURN pg_catalog.jsonb_build_object(
          'success', false,
          'code', 'DUPLICATE_USER_RESOURCE_PURCHASE',
          'error', 'Authenticated user already owns a purchase for this resource.'
        );
      END IF;

      v_existing_pur_by_pay := NULL;
      v_existing_pur_by_ord := NULL;
      v_pur_by_pay_cnt := 0;
      v_pur_by_ord_cnt := 0;

      FOR v_rec IN SELECT * FROM public.resource_purchases WHERE razorpay_payment_id = v_clean_payment_id FOR UPDATE LOOP
        v_pur_by_pay_cnt := v_pur_by_pay_cnt + 1;
        IF v_pur_by_pay_cnt = 1 THEN v_existing_pur_by_pay := v_rec; END IF;
      END LOOP;

      FOR v_rec IN SELECT * FROM public.resource_purchases WHERE razorpay_order_id = v_clean_order_id FOR UPDATE LOOP
        v_pur_by_ord_cnt := v_pur_by_ord_cnt + 1;
        IF v_pur_by_ord_cnt = 1 THEN v_existing_pur_by_ord := v_rec; END IF;
      END LOOP;

      IF v_pur_by_pay_cnt > 1 OR v_pur_by_ord_cnt > 1
         OR (v_existing_pur_by_pay.id IS NOT NULL AND v_existing_pur_by_ord.id IS NOT NULL AND v_existing_pur_by_pay.id IS DISTINCT FROM v_existing_pur_by_ord.id) THEN
        RETURN pg_catalog.jsonb_build_object(
          'success', false,
          'code', 'IDEMPOTENCY_CONFLICT',
          'error', 'Concurrent resource purchase insertion resolved ambiguously across payment_id and order_id.'
        );
      END IF;

      IF v_existing_pur_by_pay.id IS NOT NULL THEN
        v_purchase := v_existing_pur_by_pay;
      ELSE
        v_purchase := v_existing_pur_by_ord;
      END IF;

      IF v_purchase.id IS NULL
         OR v_purchase.razorpay_order_id IS DISTINCT FROM v_clean_order_id
         OR v_purchase.razorpay_payment_id IS DISTINCT FROM v_clean_payment_id
         OR v_purchase.resource_id IS DISTINCT FROM v_resource.id
         OR v_purchase.amount IS NULL
         OR v_purchase.amount = 'NaN'::NUMERIC
         OR pg_catalog.round(v_purchase.amount, 2) IS DISTINCT FROM v_purchase.amount
         OR v_purchase.amount IS DISTINCT FROM v_expected_price
         OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_purchase.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR'
         OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_purchase.status, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'active'
         OR v_purchase.user_id IS DISTINCT FROM p_user_id THEN
        RETURN pg_catalog.jsonb_build_object(
          'success', false,
          'code', 'IDEMPOTENCY_CONFLICT',
          'error', 'Concurrent resource purchase insertion conflicted with transaction invariants.'
        );
      END IF;
    END;

    IF v_payment.invoice_number IS NOT NULL
       AND (v_purchase.invoice_number IS NULL OR pg_catalog.btrim(v_purchase.invoice_number, E' \t\n\r\f\v') = '') THEN
      UPDATE public.resource_purchases
      SET invoice_number = v_payment.invoice_number
      WHERE id = v_purchase.id
      RETURNING * INTO v_purchase;
    END IF;

    IF v_clean_email IS NOT NULL OR v_clean_name IS NOT NULL THEN
      SELECT id::TEXT INTO v_existing_lead_id
      FROM public.crm_leads
      WHERE notes IS NOT NULL AND pg_catalog.strpos(notes, v_clean_payment_id) > 0
      LIMIT 1;

      IF v_existing_lead_id IS NOT NULL THEN
        v_lead_status := 'already_exists';
      ELSE
        SELECT id::TEXT INTO v_precheckout_lead_id
        FROM public.crm_leads
        WHERE notes IS NOT NULL AND pg_catalog.strpos(notes, v_clean_order_id) > 0
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE;

        IF v_precheckout_lead_id IS NOT NULL THEN
          UPDATE public.crm_leads
          SET name = COALESCE(v_clean_name, name, 'Resource Buyer'),
              email = COALESCE(v_clean_email, email, ''),
              phone = COALESCE(v_clean_phone, phone),
              source = 'Resource Purchase (Paid)',
              interest = 'Purchased: ' || v_effective_title,
              notes = 'Paid INR ' || v_expected_price::TEXT || '. Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id,
              status = 'Converted',
              amount = v_expected_price,
              updated_at = pg_catalog.now()
          WHERE id::TEXT = v_precheckout_lead_id;
          v_existing_lead_id := v_precheckout_lead_id;
          v_lead_status := 'saved';
        ELSE
          SELECT data_type INTO v_crm_id_type
          FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'crm_leads' AND column_name = 'id';

          IF v_crm_id_type = 'uuid' THEN
            v_crm_lead_uuid := pg_catalog.gen_random_uuid();
            EXECUTE $crm_uuid_rb$
              INSERT INTO public.crm_leads (
                id, name, email, phone, source, interest, notes, status, amount, created_at, updated_at
              ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
              )
            $crm_uuid_rb$
            USING
              v_crm_lead_uuid,
              COALESCE(v_clean_name, 'Resource Buyer'),
              COALESCE(v_clean_email, ''),
              v_clean_phone,
              'Resource Purchase (Paid)',
              'Purchased: ' || v_effective_title,
              'Paid INR ' || v_expected_price::TEXT || '. Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id,
              'Converted',
              v_expected_price,
              pg_catalog.now(),
              pg_catalog.now();
            v_existing_lead_id := v_crm_lead_uuid::TEXT;
          ELSE
            v_crm_lead_text := 'lead_' || pg_catalog.gen_random_uuid()::TEXT;
            EXECUTE $crm_text_rb$
              INSERT INTO public.crm_leads (
                id, name, email, phone, source, interest, notes, status, amount, created_at, updated_at
              ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
              )
            $crm_text_rb$
            USING
              v_crm_lead_text,
              COALESCE(v_clean_name, 'Resource Buyer'),
              COALESCE(v_clean_email, ''),
              v_clean_phone,
              'Resource Purchase (Paid)',
              'Purchased: ' || v_effective_title,
              'Paid INR ' || v_expected_price::TEXT || '. Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id,
              'Converted',
              v_expected_price,
              pg_catalog.now(),
              pg_catalog.now();
            v_existing_lead_id := v_crm_lead_text;
          END IF;
          v_lead_status := 'saved';
        END IF;
      END IF;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'fulfilled', true,
      'already_fulfilled', true,
      'healed_ledger', false,
      'healed_purchase', true,
      'purchase', pg_catalog.row_to_json(v_purchase),
      'payment', pg_catalog.row_to_json(v_payment),
      'lead_status', v_lead_status,
      'lead_id', v_existing_lead_id,
      'order_id', v_clean_order_id,
      'payment_id', v_clean_payment_id,
      'resource_id', v_resource.id
    );
  END IF;

  -- 5C. Case C: Purchase exists, payment ledger missing -> heal payment inside subtransaction
  IF v_has_purchase AND NOT v_has_payment THEN
    BEGIN
      INSERT INTO public.payments (
        user_id, item_type, item_id, item_title, amount, currency,
        razorpay_order_id, razorpay_payment_id, status, created_at
      ) VALUES (
        p_user_id, 'resource', v_resource.id, v_effective_title,
        v_expected_price, 'INR', v_clean_order_id, v_clean_payment_id, 'captured', pg_catalog.now()
      )
      RETURNING * INTO v_payment;
    EXCEPTION WHEN unique_violation THEN
      v_existing_pay_by_pay := NULL;
      v_existing_pay_by_ord := NULL;
      v_pay_by_pay_cnt := 0;
      v_pay_by_ord_cnt := 0;

      FOR v_rec IN SELECT * FROM public.payments WHERE razorpay_payment_id = v_clean_payment_id FOR UPDATE LOOP
        v_pay_by_pay_cnt := v_pay_by_pay_cnt + 1;
        IF v_pay_by_pay_cnt = 1 THEN v_existing_pay_by_pay := v_rec; END IF;
      END LOOP;

      FOR v_rec IN SELECT * FROM public.payments WHERE razorpay_order_id = v_clean_order_id FOR UPDATE LOOP
        v_pay_by_ord_cnt := v_pay_by_ord_cnt + 1;
        IF v_pay_by_ord_cnt = 1 THEN v_existing_pay_by_ord := v_rec; END IF;
      END LOOP;

      IF v_pay_by_pay_cnt > 1 OR v_pay_by_ord_cnt > 1
         OR (v_existing_pay_by_pay.id IS NOT NULL AND v_existing_pay_by_ord.id IS NOT NULL AND v_existing_pay_by_pay.id IS DISTINCT FROM v_existing_pay_by_ord.id) THEN
        RETURN pg_catalog.jsonb_build_object(
          'success', false,
          'code', 'IDEMPOTENCY_CONFLICT',
          'error', 'Concurrent payment insertion resolved ambiguously across payment_id and order_id.'
        );
      END IF;

      IF v_existing_pay_by_pay.id IS NOT NULL THEN
        v_payment := v_existing_pay_by_pay;
      ELSE
        v_payment := v_existing_pay_by_ord;
      END IF;

      IF v_payment.id IS NULL
         OR v_payment.razorpay_order_id IS DISTINCT FROM v_clean_order_id
         OR v_payment.razorpay_payment_id IS DISTINCT FROM v_clean_payment_id
         OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_payment.item_type, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'resource'
         OR NULLIF(pg_catalog.btrim(COALESCE(v_payment.item_id::TEXT, ''), E' \t\n\r\f\v'), '') IS DISTINCT FROM v_resource.id::TEXT
         OR v_payment.amount IS NULL
         OR v_payment.amount = 'NaN'::NUMERIC
         OR pg_catalog.round(v_payment.amount, 2) IS DISTINCT FROM v_payment.amount
         OR v_payment.amount IS DISTINCT FROM v_expected_price
         OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_payment.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR'
         OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_payment.status, ''), E' \t\n\r\f\v')) NOT IN ('captured', 'paid')
         OR v_payment.user_id IS DISTINCT FROM p_user_id THEN
        RETURN pg_catalog.jsonb_build_object(
          'success', false,
          'code', 'IDEMPOTENCY_CONFLICT',
          'error', 'Concurrent payment insertion conflicted with transaction invariants.'
        );
      END IF;
    END;

    IF v_payment.invoice_number IS NOT NULL
       AND (v_purchase.invoice_number IS NULL OR pg_catalog.btrim(v_purchase.invoice_number, E' \t\n\r\f\v') = '') THEN
      UPDATE public.resource_purchases
      SET invoice_number = v_payment.invoice_number
      WHERE id = v_purchase.id
      RETURNING * INTO v_purchase;
    END IF;

    IF v_clean_email IS NOT NULL OR v_clean_name IS NOT NULL THEN
      SELECT id::TEXT INTO v_existing_lead_id
      FROM public.crm_leads
      WHERE notes IS NOT NULL AND pg_catalog.strpos(notes, v_clean_payment_id) > 0
      LIMIT 1;

      IF v_existing_lead_id IS NOT NULL THEN
        v_lead_status := 'already_exists';
      ELSE
        SELECT id::TEXT INTO v_precheckout_lead_id
        FROM public.crm_leads
        WHERE notes IS NOT NULL AND pg_catalog.strpos(notes, v_clean_order_id) > 0
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE;

        IF v_precheckout_lead_id IS NOT NULL THEN
          UPDATE public.crm_leads
          SET name = COALESCE(v_clean_name, name, 'Resource Buyer'),
              email = COALESCE(v_clean_email, email, ''),
              phone = COALESCE(v_clean_phone, phone),
              source = 'Resource Purchase (Paid)',
              interest = 'Purchased: ' || v_effective_title,
              notes = 'Paid INR ' || v_expected_price::TEXT || '. Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id,
              status = 'Converted',
              amount = v_expected_price,
              updated_at = pg_catalog.now()
          WHERE id::TEXT = v_precheckout_lead_id;
          v_existing_lead_id := v_precheckout_lead_id;
          v_lead_status := 'saved';
        ELSE
          SELECT data_type INTO v_crm_id_type
          FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'crm_leads' AND column_name = 'id';

          IF v_crm_id_type = 'uuid' THEN
            v_crm_lead_uuid := pg_catalog.gen_random_uuid();
            EXECUTE $crm_uuid_rc$
              INSERT INTO public.crm_leads (
                id, name, email, phone, source, interest, notes, status, amount, created_at, updated_at
              ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
              )
            $crm_uuid_rc$
            USING
              v_crm_lead_uuid,
              COALESCE(v_clean_name, 'Resource Buyer'),
              COALESCE(v_clean_email, ''),
              v_clean_phone,
              'Resource Purchase (Paid)',
              'Purchased: ' || v_effective_title,
              'Paid INR ' || v_expected_price::TEXT || '. Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id,
              'Converted',
              v_expected_price,
              pg_catalog.now(),
              pg_catalog.now();
            v_existing_lead_id := v_crm_lead_uuid::TEXT;
          ELSE
            v_crm_lead_text := 'lead_' || pg_catalog.gen_random_uuid()::TEXT;
            EXECUTE $crm_text_rc$
              INSERT INTO public.crm_leads (
                id, name, email, phone, source, interest, notes, status, amount, created_at, updated_at
              ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
              )
            $crm_text_rc$
            USING
              v_crm_lead_text,
              COALESCE(v_clean_name, 'Resource Buyer'),
              COALESCE(v_clean_email, ''),
              v_clean_phone,
              'Resource Purchase (Paid)',
              'Purchased: ' || v_effective_title,
              'Paid INR ' || v_expected_price::TEXT || '. Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id,
              'Converted',
              v_expected_price,
              pg_catalog.now(),
              pg_catalog.now();
            v_existing_lead_id := v_crm_lead_text;
          END IF;
          v_lead_status := 'saved';
        END IF;
      END IF;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'fulfilled', true,
      'already_fulfilled', true,
      'healed_ledger', true,
      'healed_purchase', false,
      'purchase', pg_catalog.row_to_json(v_purchase),
      'payment', pg_catalog.row_to_json(v_payment),
      'lead_status', v_lead_status,
      'lead_id', v_existing_lead_id,
      'order_id', v_clean_order_id,
      'payment_id', v_clean_payment_id,
      'resource_id', v_resource.id
    );
  END IF;

  -- 5D. Case D: Fresh atomic fulfillment across payments, resource_purchases, and crm_leads
  BEGIN
    INSERT INTO public.payments (
      user_id, item_type, item_id, item_title, amount, currency,
      razorpay_order_id, razorpay_payment_id, status, created_at
    ) VALUES (
      p_user_id, 'resource', v_resource.id, v_effective_title,
      v_expected_price, 'INR', v_clean_order_id, v_clean_payment_id, 'captured', pg_catalog.now()
    )
    RETURNING * INTO v_payment;
  EXCEPTION WHEN unique_violation THEN
    v_existing_pay_by_pay := NULL;
    v_existing_pay_by_ord := NULL;
    v_existing_pur_by_pay := NULL;
    v_existing_pur_by_ord := NULL;
    v_pay_by_pay_cnt := 0;
    v_pay_by_ord_cnt := 0;
    v_pur_by_pay_cnt := 0;
    v_pur_by_ord_cnt := 0;

    FOR v_rec IN SELECT * FROM public.payments WHERE razorpay_payment_id = v_clean_payment_id FOR UPDATE LOOP
      v_pay_by_pay_cnt := v_pay_by_pay_cnt + 1;
      IF v_pay_by_pay_cnt = 1 THEN v_existing_pay_by_pay := v_rec; END IF;
    END LOOP;
    FOR v_rec IN SELECT * FROM public.payments WHERE razorpay_order_id = v_clean_order_id FOR UPDATE LOOP
      v_pay_by_ord_cnt := v_pay_by_ord_cnt + 1;
      IF v_pay_by_ord_cnt = 1 THEN v_existing_pay_by_ord := v_rec; END IF;
    END LOOP;
    FOR v_rec IN SELECT * FROM public.resource_purchases WHERE razorpay_payment_id = v_clean_payment_id FOR UPDATE LOOP
      v_pur_by_pay_cnt := v_pur_by_pay_cnt + 1;
      IF v_pur_by_pay_cnt = 1 THEN v_existing_pur_by_pay := v_rec; END IF;
    END LOOP;
    FOR v_rec IN SELECT * FROM public.resource_purchases WHERE razorpay_order_id = v_clean_order_id FOR UPDATE LOOP
      v_pur_by_ord_cnt := v_pur_by_ord_cnt + 1;
      IF v_pur_by_ord_cnt = 1 THEN v_existing_pur_by_ord := v_rec; END IF;
    END LOOP;

    IF v_pay_by_pay_cnt > 1 OR v_pay_by_ord_cnt > 1 OR v_pur_by_pay_cnt > 1 OR v_pur_by_ord_cnt > 1
       OR (v_existing_pay_by_pay.id IS NOT NULL AND v_existing_pay_by_ord.id IS NOT NULL AND v_existing_pay_by_pay.id IS DISTINCT FROM v_existing_pay_by_ord.id)
       OR (v_existing_pur_by_pay.id IS NOT NULL AND v_existing_pur_by_ord.id IS NOT NULL AND v_existing_pur_by_pay.id IS DISTINCT FROM v_existing_pur_by_ord.id) THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'code', 'IDEMPOTENCY_CONFLICT',
        'error', 'Concurrent resource records resolved ambiguously across payment_id and order_id.'
      );
    END IF;

    IF v_existing_pay_by_pay.id IS NOT NULL THEN
      v_payment := v_existing_pay_by_pay;
    ELSE
      v_payment := v_existing_pay_by_ord;
    END IF;

    IF v_existing_pur_by_pay.id IS NOT NULL THEN
      v_purchase := v_existing_pur_by_pay;
    ELSE
      v_purchase := v_existing_pur_by_ord;
    END IF;

    IF v_payment.id IS NOT NULL
       AND v_purchase.id IS NOT NULL
       AND v_payment.razorpay_order_id IS NOT DISTINCT FROM v_clean_order_id
       AND v_payment.razorpay_payment_id IS NOT DISTINCT FROM v_clean_payment_id
       AND pg_catalog.lower(pg_catalog.btrim(COALESCE(v_payment.item_type, ''), E' \t\n\r\f\v')) IS NOT DISTINCT FROM 'resource'
       AND NULLIF(pg_catalog.btrim(COALESCE(v_payment.item_id::TEXT, ''), E' \t\n\r\f\v'), '') IS NOT DISTINCT FROM v_resource.id::TEXT
       AND v_payment.amount IS NOT NULL
       AND v_payment.amount <> 'NaN'::NUMERIC
       AND pg_catalog.round(v_payment.amount, 2) IS NOT DISTINCT FROM v_payment.amount
       AND v_payment.amount IS NOT DISTINCT FROM v_expected_price
       AND pg_catalog.upper(pg_catalog.btrim(COALESCE(v_payment.currency, ''), E' \t\n\r\f\v')) IS NOT DISTINCT FROM 'INR'
       AND pg_catalog.lower(pg_catalog.btrim(COALESCE(v_payment.status, ''), E' \t\n\r\f\v')) IN ('captured', 'paid')
       AND v_payment.user_id IS NOT DISTINCT FROM p_user_id
       AND v_purchase.razorpay_order_id IS NOT DISTINCT FROM v_clean_order_id
       AND v_purchase.razorpay_payment_id IS NOT DISTINCT FROM v_clean_payment_id
       AND v_purchase.resource_id IS NOT DISTINCT FROM v_resource.id
       AND v_purchase.amount IS NOT NULL
       AND v_purchase.amount <> 'NaN'::NUMERIC
       AND pg_catalog.round(v_purchase.amount, 2) IS NOT DISTINCT FROM v_purchase.amount
       AND v_purchase.amount IS NOT DISTINCT FROM v_expected_price
       AND pg_catalog.upper(pg_catalog.btrim(COALESCE(v_purchase.currency, ''), E' \t\n\r\f\v')) IS NOT DISTINCT FROM 'INR'
       AND pg_catalog.lower(pg_catalog.btrim(COALESCE(v_purchase.status, ''), E' \t\n\r\f\v')) IS NOT DISTINCT FROM 'active'
       AND v_purchase.user_id IS NOT DISTINCT FROM p_user_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'fulfilled', true,
        'already_fulfilled', true,
        'concurrency_deduplicated', true,
        'purchase', pg_catalog.row_to_json(v_purchase),
        'payment', pg_catalog.row_to_json(v_payment),
        'lead_status', 'already_exists',
        'order_id', v_clean_order_id,
        'payment_id', v_clean_payment_id,
        'resource_id', v_resource.id
      );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'code', 'IDEMPOTENCY_CONFLICT',
      'error', 'Concurrent payment record violates resource purchase invariants.'
    );
  END;

  BEGIN
    INSERT INTO public.resource_purchases (
      user_id, customer_email, customer_phone, resource_id,
      razorpay_order_id, razorpay_payment_id, amount, currency,
      status, invoice_number, purchased_at, created_at
    ) VALUES (
      p_user_id, v_clean_email, v_clean_phone, v_resource.id,
      v_clean_order_id, v_clean_payment_id, v_expected_price, 'INR',
      'active', v_payment.invoice_number, pg_catalog.now(), pg_catalog.now()
    )
    RETURNING * INTO v_purchase;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_diag_constraint = CONSTRAINT_NAME, v_diag_message = MESSAGE_TEXT;
    IF v_diag_constraint = 'uq_user_resource_purchase' OR v_diag_message LIKE '%uq_user_resource_purchase%' THEN
      RAISE EXCEPTION 'DUPLICATE_USER_RESOURCE_PURCHASE: Authenticated user already owns an active purchase for this resource.';
    END IF;

    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Concurrent resource_purchases insertion prevented atomic completion (%).',
      COALESCE(v_diag_constraint, v_diag_message);
  END;

  -- Atomic CRM lead synchronization (promotes pre-checkout lead to 'Converted' or inserts 'Converted')
  IF v_clean_email IS NOT NULL OR v_clean_name IS NOT NULL THEN
    SELECT id::TEXT INTO v_existing_lead_id
    FROM public.crm_leads
    WHERE notes IS NOT NULL AND pg_catalog.strpos(notes, v_clean_payment_id) > 0
    LIMIT 1;

    IF v_existing_lead_id IS NOT NULL THEN
      v_lead_status := 'already_exists';
    ELSE
      SELECT id::TEXT INTO v_precheckout_lead_id
      FROM public.crm_leads
      WHERE notes IS NOT NULL AND pg_catalog.strpos(notes, v_clean_order_id) > 0
      ORDER BY created_at DESC
      LIMIT 1
      FOR UPDATE;

      IF v_precheckout_lead_id IS NOT NULL THEN
        UPDATE public.crm_leads
        SET name = COALESCE(v_clean_name, name, 'Resource Buyer'),
            email = COALESCE(v_clean_email, email, ''),
            phone = COALESCE(v_clean_phone, phone),
            source = 'Resource Purchase (Paid)',
            interest = 'Purchased: ' || v_effective_title,
            notes = 'Paid INR ' || v_expected_price::TEXT || '. Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id,
            status = 'Converted',
            amount = v_expected_price,
            updated_at = pg_catalog.now()
        WHERE id::TEXT = v_precheckout_lead_id;
        v_existing_lead_id := v_precheckout_lead_id;
        v_lead_status := 'saved';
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
            COALESCE(v_clean_name, 'Resource Buyer'),
            COALESCE(v_clean_email, ''),
            v_clean_phone,
            'Resource Purchase (Paid)',
            'Purchased: ' || v_effective_title,
            'Paid INR ' || v_expected_price::TEXT || '. Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id,
            'Converted',
            v_expected_price,
            pg_catalog.now(),
            pg_catalog.now();
          v_existing_lead_id := v_crm_lead_uuid::TEXT;
        ELSE
          v_crm_lead_text := 'lead_' || pg_catalog.gen_random_uuid()::TEXT;
          EXECUTE $crm_text$
            INSERT INTO public.crm_leads (
              id, name, email, phone, source, interest, notes, status, amount, created_at, updated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
            )
          $crm_text$
          USING
            v_crm_lead_text,
            COALESCE(v_clean_name, 'Resource Buyer'),
            COALESCE(v_clean_email, ''),
            v_clean_phone,
            'Resource Purchase (Paid)',
            'Purchased: ' || v_effective_title,
            'Paid INR ' || v_expected_price::TEXT || '. Order: ' || v_clean_order_id || ', Payment: ' || v_clean_payment_id,
            'Converted',
            v_expected_price,
            pg_catalog.now(),
            pg_catalog.now();
          v_existing_lead_id := v_crm_lead_text;
        END IF;
        v_lead_status := 'saved';
      END IF;
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'fulfilled', true,
    'already_fulfilled', false,
    'healed_ledger', false,
    'healed_purchase', false,
    'purchase', pg_catalog.row_to_json(v_purchase),
    'payment', pg_catalog.row_to_json(v_payment),
    'lead_status', v_lead_status,
    'lead_id', v_existing_lead_id,
    'order_id', v_clean_order_id,
    'payment_id', v_clean_payment_id,
    'resource_id', v_resource.id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fulfill_resource_purchase(UUID, UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fulfill_resource_purchase(UUID, UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;
