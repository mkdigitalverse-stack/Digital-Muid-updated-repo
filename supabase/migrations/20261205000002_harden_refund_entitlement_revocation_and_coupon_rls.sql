-- ==============================================================================
-- DIGITALMUID V4.3 — REFUND ENTITLEMENT REVOCATION & COUPON RLS HARDENING
-- (Authoritative repository migration #26; historically referenced as Migration #27)
-- Migration: 20261205000002_harden_refund_entitlement_revocation_and_coupon_rls.sql
-- ==============================================================================
-- PURPOSE:
--   1. Replaces public.record_credit_note_with_limit() to atomically revoke active
--      course enrollments (and decrement public.courses.enrolled_count safely), active
--      resource purchases, and active consultation bookings ONLY when cumulative refunds
--      reach or exceed the authoritative payment amount (full refund).
--   2. Preserves all existing Phase B verification gates, input validation, GST tax calculation,
--      subtransaction safety, unique_violation idempotency recovery, ownership checks, and ACLs.
--   3. Secures public.coupon_redemptions RLS policies and table privileges (restricting ordinary
--      authenticated students to read-only access on their own redemptions while preserving
--      full admin management and service_role processing).
-- ==============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1. Ensure optional item tracking columns exist on public.payments for enhanced precision
ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS item_type TEXT,
  ADD COLUMN IF NOT EXISTS item_id TEXT;

-- 2. Authoritative record_credit_note_with_limit replacement with full entitlement revocation
CREATE OR REPLACE FUNCTION public.record_credit_note_with_limit(
  p_payment_id TEXT,
  p_refund_id TEXT,
  p_refund_amount NUMERIC,
  p_reason TEXT DEFAULT 'Educational course fee refund',
  p_user_id UUID DEFAULT NULL,
  p_currency TEXT DEFAULT 'INR',
  p_date TIMESTAMPTZ DEFAULT NOW()
)
RETURNS TABLE (
  id UUID,
  credit_note_number TEXT,
  original_invoice_number TEXT,
  payment_id TEXT,
  refund_id TEXT,
  amount NUMERIC,
  base_amount NUMERIC,
  tax_amount NUMERIC,
  is_partial BOOLEAN,
  remaining_balance NUMERIC,
  is_idempotent_duplicate BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_gate_spec RECORD;
  v_gate_attnum SMALLINT;
  v_gate_idx RECORD;
  v_gate_pred_regex TEXT;
  v_gate_ws_pattern TEXT :=
    ' (?:' || pg_catalog.chr(9)  || '|\\t|\\x09|\\011)'
    || '(?:' || pg_catalog.chr(10) || '|\\n|\\x0a|\\012)'
    || '(?:' || pg_catalog.chr(13) || '|\\r|\\x0d|\\015)'
    || '(?:' || pg_catalog.chr(12) || '|\\f|\\x0c|\\014)'
    || '(?:' || pg_catalog.chr(11) || '|\\v|\\x0b|\\013)';
  v_candidate RECORD;
  v_payment RECORD;
  v_match_count INTEGER := 0;
  v_existing_cn RECORD;
  v_unreliable_cn_count INTEGER := 0;
  v_prior_refund_total NUMERIC(12, 2) := 0.00;
  v_remaining NUMERIC(12, 2);
  v_new_cn_num TEXT;
  v_refund_amount NUMERIC(10, 2);
  v_payment_amount NUMERIC(10, 2);
  v_base_amount NUMERIC(10, 2);
  v_tax_amount NUMERIC(10, 2);
  v_is_partial BOOLEAN;
  v_clean_pay_id TEXT := NULLIF(pg_catalog.btrim(p_payment_id, E' \t\n\r\f\v'), '');
  v_clean_rfnd_id TEXT := NULLIF(pg_catalog.btrim(p_refund_id, E' \t\n\r\f\v'), '');
  v_pay_uuid UUID := NULL;
  v_canonical_pay_id TEXT;
  v_payment_uuid_text TEXT;
  v_owner_user_id UUID;
  v_caller_currency TEXT := NULLIF(UPPER(pg_catalog.btrim(p_currency, E' \t\n\r\f\v')), '');
  v_payment_currency TEXT;
  v_effective_currency TEXT;
  v_new_id UUID;
  v_orig_inv_num TEXT;
  v_clean_order_id TEXT;
  v_clean_item_type TEXT;
  v_clean_item_id TEXT;
  v_clean_item_uuid UUID := NULL;
BEGIN
  -- 0. Deployment sequencing gate: validate BOTH Phase B unique partial indexes against
  --    actual schema, target table (public.credit_notes), exact single column, uniqueness,
  --    validity/readiness, and partial BTRIM predicate (never accept name-only matches).
  FOR v_gate_spec IN
    SELECT * FROM (VALUES
      ('idx_credit_notes_number',    'credit_note_number'),
      ('idx_credit_notes_refund_id', 'refund_id')
    ) AS req(idx_name, col_name)
  LOOP
    SELECT a.attnum INTO v_gate_attnum
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class tbl ON tbl.oid = a.attrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace
    WHERE ns.nspname = 'public'
      AND tbl.relname = 'credit_notes'
      AND a.attname = v_gate_spec.col_name
      AND NOT a.attisdropped;
    IF v_gate_attnum IS NULL THEN
      RAISE EXCEPTION 'Credit note processing halted: Expected column public.credit_notes.% not found.', v_gate_spec.col_name;
    END IF;
    SELECT
      nt.nspname AS table_schema,
      t.relname AS table_name,
      i.indisunique,
      i.indisvalid,
      i.indisready,
      i.indkey,
      i.indexprs,
      i.indpred,
      pg_catalog.pg_get_expr(i.indpred, i.indrelid) AS pred_expr,
      pg_catalog.pg_get_indexdef(c.oid) AS idx_def
    INTO v_gate_idx
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace nc ON nc.oid = c.relnamespace
    JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
    JOIN pg_catalog.pg_namespace nt ON nt.oid = t.relnamespace
    WHERE nc.nspname = 'public'
      AND c.relname = v_gate_spec.idx_name;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Credit note processing halted: Required Phase B unique index public.% is missing. Complete Phase B (20261107000002_concurrent_indexes.sql) before resuming refunds.',
        v_gate_spec.idx_name;
    END IF;
    IF v_gate_idx.table_schema IS DISTINCT FROM 'public'
       OR v_gate_idx.table_name IS DISTINCT FROM 'credit_notes' THEN
      RAISE EXCEPTION 'Credit note processing halted: Index public.% targets %.% instead of public.credit_notes (%). Complete Phase B or drop and recreate the index concurrently before resuming refunds.',
        v_gate_spec.idx_name, v_gate_idx.table_schema, v_gate_idx.table_name, v_gate_idx.idx_def;
    END IF;
    IF v_gate_idx.indisunique IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'Credit note processing halted: Index public.% is NOT unique (%). Complete Phase B or replace the non-unique index concurrently before resuming refunds.',
        v_gate_spec.idx_name, v_gate_idx.idx_def;
    END IF;
    IF v_gate_idx.indisvalid IS DISTINCT FROM TRUE
       OR v_gate_idx.indisready IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'Credit note processing halted: Required Phase B index public.% is invalid or not ready (indisvalid=%, indisready=%). Complete Phase B or rebuild concurrently before resuming refunds.',
        v_gate_spec.idx_name, v_gate_idx.indisvalid, v_gate_idx.indisready;
    END IF;
    IF v_gate_idx.indexprs IS NOT NULL
       OR ARRAY(
            SELECT u.attnum
            FROM pg_catalog.unnest(v_gate_idx.indkey::SMALLINT[])
                 WITH ORDINALITY AS u(attnum, ord)
            ORDER BY u.ord
          ) IS DISTINCT FROM ARRAY[v_gate_attnum] THEN
      RAISE EXCEPTION 'Credit note processing halted: Index public.% does not exclusively index column public.credit_notes.(%) (%). Complete Phase B or correct the index definition before resuming refunds.',
        v_gate_spec.idx_name, v_gate_spec.col_name, v_gate_idx.idx_def;
    END IF;
    v_gate_pred_regex :=
      '^\s*\(*\s*' || v_gate_spec.col_name || '\s+IS\s+NOT\s+NULL\s*\)*\s+AND\s+\(*\s*(?:pg_catalog\.)?btrim\(\s*\(*\s*'
      || v_gate_spec.col_name
      || '(?:\)*(?:::text)?)\s*,\s*E?''' || v_gate_ws_pattern || '''(?:::text)?\s*\)(?:::text)?\s*(?:<>|!=)\s*''''(?:::text)?\s*\)*\s*$';
    IF v_gate_idx.indpred IS NULL
       OR v_gate_idx.pred_expr IS NULL
       OR v_gate_idx.pred_expr !~* v_gate_pred_regex THEN
      RAISE EXCEPTION 'Credit note processing halted: Index public.% has missing or incorrect partial predicate (%). Expected non-blank BTRIM predicate on %. Complete Phase B or correct the index definition before resuming refunds.',
        v_gate_spec.idx_name, COALESCE(v_gate_idx.pred_expr, '<none>'), v_gate_spec.col_name;
    END IF;
  END LOOP;

  -- 1. Validate inputs: reject NULL, NaN, <=0, >2 decimals, or NUMERIC(10,2) overflow
  IF p_refund_amount IS NULL
     OR p_refund_amount = 'NaN'::NUMERIC
     OR p_refund_amount <= 0
     OR p_refund_amount > 99999999.99
     OR pg_catalog.round(p_refund_amount, 2) IS DISTINCT FROM p_refund_amount THEN
    RAISE EXCEPTION 'Invalid refund amount %: Amount must be a finite positive number with at most two decimal places.', p_refund_amount;
  END IF;
  v_refund_amount := pg_catalog.round(p_refund_amount, 2)::NUMERIC(10, 2);

  IF v_clean_pay_id IS NULL THEN
    RAISE EXCEPTION 'Missing payment_id: Credit note issuance requires a non-empty payment_id.';
  END IF;

  IF v_clean_rfnd_id IS NULL THEN
    RAISE EXCEPTION 'Missing refund_id: Database idempotency requires a non-empty refund_id.';
  END IF;

  IF v_caller_currency IS NULL OR v_caller_currency NOT IN ('INR') THEN
    RAISE EXCEPTION 'Unsupported or missing currency %: DigitalMuid credit notes strictly require supported currency INR.', p_currency;
  END IF;

  IF v_clean_pay_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_pay_uuid := v_clean_pay_id::UUID;
  END IF;

  -- 2. Resolve unambiguously and acquire row-level FOR UPDATE lock BEFORE idempotency checks
  FOR v_candidate IN
    SELECT p.id, p.razorpay_payment_id, p.razorpay_order_id, p.amount, p.currency, p.status, p.invoice_number, p.user_id, p.credit_note_number, p.item_type, p.item_id
    FROM public.payments p
    WHERE pg_catalog.btrim(COALESCE(p.razorpay_payment_id, ''), E' \t\n\r\f\v') = v_clean_pay_id
       OR (v_pay_uuid IS NOT NULL AND p.id = v_pay_uuid)
    ORDER BY p.id ASC
    FOR UPDATE
  LOOP
    v_match_count := v_match_count + 1;
    IF v_match_count = 1 THEN
      v_payment := v_candidate;
    ELSE
      RAISE EXCEPTION 'Ambiguous payment identifier % matched multiple payment records.', v_clean_pay_id;
    END IF;
  END LOOP;

  IF v_match_count = 0 THEN
    RAISE EXCEPTION 'Payment record % not found in ledger.', v_clean_pay_id;
  END IF;

  v_canonical_pay_id := COALESCE(
    NULLIF(pg_catalog.btrim(v_payment.razorpay_payment_id, E' \t\n\r\f\v'), ''),
    v_payment.id::TEXT
  );
  v_payment_uuid_text := v_payment.id::TEXT;

  -- Validate authoritative payment amount and currency
  IF v_payment.amount IS NULL
     OR v_payment.amount = 'NaN'::NUMERIC
     OR v_payment.amount <= 0
     OR v_payment.amount > 99999999.99
     OR pg_catalog.round(v_payment.amount, 2) IS DISTINCT FROM v_payment.amount THEN
    RAISE EXCEPTION 'Invalid payment amount % on payment %: Cannot establish refundable balance reliably.', v_payment.amount, v_canonical_pay_id;
  END IF;
  v_payment_amount := pg_catalog.round(v_payment.amount, 2)::NUMERIC(10, 2);

  v_payment_currency := NULLIF(UPPER(pg_catalog.btrim(COALESCE(v_payment.currency, ''), E' \t\n\r\f\v')), '');
  IF v_payment_currency IS NULL OR v_payment_currency NOT IN ('INR') THEN
    RAISE EXCEPTION 'Unsupported or missing payment currency % on payment %.', v_payment.currency, v_canonical_pay_id;
  END IF;

  IF v_caller_currency IS DISTINCT FROM v_payment_currency THEN
    RAISE EXCEPTION 'Currency mismatch: requested refund currency % does not match authoritative payment currency % for payment %.',
      v_caller_currency, v_payment_currency, v_canonical_pay_id;
  END IF;
  v_effective_currency := v_payment_currency;

  -- Enforce authoritative payment ownership
  IF p_user_id IS NOT NULL AND v_payment.user_id IS NOT NULL AND p_user_id IS DISTINCT FROM v_payment.user_id THEN
    RAISE EXCEPTION 'Ownership mismatch: caller user_id % does not match authoritative payment owner % for payment %.',
      p_user_id, v_payment.user_id, v_canonical_pay_id;
  END IF;
  v_owner_user_id := COALESCE(v_payment.user_id, p_user_id);

  -- Fail-closed check: refuse refund processing if historical credit_notes contain unreliable/unassociated rows
  SELECT COUNT(*) INTO v_unreliable_cn_count
  FROM public.credit_notes cn
  WHERE cn.payment_id IS NULL
     OR pg_catalog.btrim(cn.payment_id, E' \t\n\r\f\v') = ''
     OR (
       pg_catalog.btrim(cn.payment_id, E' \t\n\r\f\v') IN (v_canonical_pay_id, v_payment_uuid_text)
       AND (
         cn.amount IS NULL
         OR cn.amount = 'NaN'::NUMERIC
         OR cn.amount <= 0
         OR pg_catalog.round(cn.amount, 2) IS DISTINCT FROM cn.amount
         OR cn.refund_id IS NULL
         OR pg_catalog.btrim(cn.refund_id, E' \t\n\r\f\v') = ''
         OR UPPER(pg_catalog.btrim(COALESCE(cn.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM v_effective_currency
       )
     );

  IF v_unreliable_cn_count > 0 THEN
    RAISE EXCEPTION 'Refund processing halted: Found % corrupt or unassociated historical credit_notes row(s) impacting payment %.',
      v_unreliable_cn_count, v_canonical_pay_id;
  END IF;

  -- 3. Post-lock idempotency check (validates payment_id, refund amount, AND currency)
  SELECT cn.id, cn.credit_note_number, cn.original_invoice_number, cn.payment_id,
         cn.refund_id, cn.amount, cn.currency, cn.base_amount, cn.tax_amount, cn.is_partial
  INTO v_existing_cn
  FROM public.credit_notes cn
  WHERE pg_catalog.btrim(cn.refund_id, E' \t\n\r\f\v') = v_clean_rfnd_id
  LIMIT 1;

  IF FOUND THEN
    IF pg_catalog.btrim(COALESCE(v_existing_cn.payment_id, ''), E' \t\n\r\f\v') NOT IN (v_canonical_pay_id, v_payment_uuid_text) THEN
      RAISE EXCEPTION 'Refund ID % is already associated with another payment (%) and cannot be reused for payment %.',
        v_clean_rfnd_id, v_existing_cn.payment_id, v_canonical_pay_id;
    END IF;
    IF v_existing_cn.amount IS DISTINCT FROM v_refund_amount THEN
      RAISE EXCEPTION 'Idempotent retry mismatch for refund_id %: original amount % differs from requested amount %.',
        v_clean_rfnd_id, v_existing_cn.amount, v_refund_amount;
    END IF;
    IF UPPER(pg_catalog.btrim(COALESCE(v_existing_cn.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM v_effective_currency THEN
      RAISE EXCEPTION 'Idempotent retry mismatch for refund_id %: original currency % differs from requested currency %.',
        v_clean_rfnd_id, v_existing_cn.currency, v_effective_currency;
    END IF;

    SELECT COALESCE(SUM(c.amount), 0.00)
    INTO v_prior_refund_total
    FROM public.credit_notes c
    WHERE pg_catalog.btrim(COALESCE(c.payment_id, ''), E' \t\n\r\f\v') IN (v_canonical_pay_id, v_payment_uuid_text);

    v_remaining := GREATEST(0.00, v_payment_amount - v_prior_refund_total);

    RETURN QUERY SELECT
      v_existing_cn.id,
      v_existing_cn.credit_note_number,
      v_existing_cn.original_invoice_number,
      v_existing_cn.payment_id,
      v_existing_cn.refund_id,
      v_existing_cn.amount,
      v_existing_cn.base_amount,
      v_existing_cn.tax_amount,
      v_existing_cn.is_partial,
      v_remaining::NUMERIC,
      TRUE;
    RETURN;
  END IF;

  -- Verify payment status is eligible for refund
  IF LOWER(COALESCE(v_payment.status, '')) NOT IN ('captured', 'paid', 'completed', 'refunded') THEN
    RAISE EXCEPTION 'Payment % is in status %, which is not eligible for refund or credit note issuance.', v_canonical_pay_id, v_payment.status;
  END IF;

  -- 4. Calculate cumulative prior refunds across canonical & legacy UUID keys
  SELECT COALESCE(SUM(cn.amount), 0.00)
  INTO v_prior_refund_total
  FROM public.credit_notes cn
  WHERE pg_catalog.btrim(COALESCE(cn.payment_id, ''), E' \t\n\r\f\v') IN (v_canonical_pay_id, v_payment_uuid_text);

  v_remaining := v_payment_amount - v_prior_refund_total;

  -- 5. Strict financial limit enforcement: Reject excessive refunds (NO silent clamping)
  IF v_refund_amount > v_remaining THEN
    RAISE EXCEPTION 'Refund amount % exceeds remaining eligible refundable balance of % (Original Payment: %, Cumulative Prior Refunds: %). Credit note rejected.',
      v_refund_amount, v_remaining, v_payment_amount, v_prior_refund_total;
  END IF;

  -- 6. Calculate GST tax breakdown using canonical v_refund_amount (18% inclusive)
  v_base_amount := pg_catalog.round((v_refund_amount / 1.18), 2)::NUMERIC(10, 2);
  v_tax_amount := (v_refund_amount - v_base_amount)::NUMERIC(10, 2);
  v_is_partial := (v_prior_refund_total + v_refund_amount) < v_payment_amount;

  v_orig_inv_num := COALESCE(
    NULLIF(pg_catalog.btrim(v_payment.invoice_number, E' \t\n\r\f\v'), ''),
    'DM-INV-' || SUBSTRING(v_canonical_pay_id FROM 5)
  );

  -- 7-8. Subtransaction savepoint protects credit_note_series and validates retry parity on race
  BEGIN
    v_new_cn_num := public.get_next_credit_note_number(COALESCE(p_date, pg_catalog.now()));

    INSERT INTO public.credit_notes (
      credit_note_number,
      original_invoice_number,
      payment_id,
      user_id,
      refund_id,
      reason,
      amount,
      base_amount,
      tax_amount,
      currency,
      is_partial,
      created_at
    ) VALUES (
      v_new_cn_num,
      v_orig_inv_num,
      v_canonical_pay_id,
      v_owner_user_id,
      v_clean_rfnd_id,
      COALESCE(NULLIF(pg_catalog.btrim(p_reason, E' \t\n\r\f\v'), ''), 'Educational course fee refund'),
      v_refund_amount,
      v_base_amount,
      v_tax_amount,
      v_effective_currency,
      v_is_partial,
      COALESCE(p_date, pg_catalog.now())
    )
    RETURNING credit_notes.id INTO v_new_id;
  EXCEPTION WHEN unique_violation THEN
    SELECT cn.id, cn.credit_note_number, cn.original_invoice_number, cn.payment_id,
           cn.refund_id, cn.amount, cn.currency, cn.base_amount, cn.tax_amount, cn.is_partial
    INTO v_existing_cn
    FROM public.credit_notes cn
    WHERE pg_catalog.btrim(cn.refund_id, E' \t\n\r\f\v') = v_clean_rfnd_id
    LIMIT 1;

    IF NOT FOUND THEN
      RAISE;
    END IF;

    IF pg_catalog.btrim(COALESCE(v_existing_cn.payment_id, ''), E' \t\n\r\f\v') NOT IN (v_canonical_pay_id, v_payment_uuid_text) THEN
      RAISE EXCEPTION 'Refund ID % is already associated with another payment (%) and cannot be reused for payment %.',
        v_clean_rfnd_id, v_existing_cn.payment_id, v_canonical_pay_id;
    END IF;

    IF v_existing_cn.amount IS DISTINCT FROM v_refund_amount THEN
      RAISE EXCEPTION 'Idempotent retry mismatch for refund_id %: original amount % differs from requested amount %.',
        v_clean_rfnd_id, v_existing_cn.amount, v_refund_amount;
    END IF;

    IF UPPER(pg_catalog.btrim(COALESCE(v_existing_cn.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM v_effective_currency THEN
      RAISE EXCEPTION 'Idempotent retry mismatch for refund_id %: original currency % differs from requested currency %.',
        v_clean_rfnd_id, v_existing_cn.currency, v_effective_currency;
    END IF;

    SELECT COALESCE(SUM(c.amount), 0.00)
    INTO v_prior_refund_total
    FROM public.credit_notes c
    WHERE pg_catalog.btrim(COALESCE(c.payment_id, ''), E' \t\n\r\f\v') IN (v_canonical_pay_id, v_payment_uuid_text);

    v_remaining := GREATEST(0.00, v_payment_amount - v_prior_refund_total);

    RETURN QUERY SELECT
      v_existing_cn.id,
      v_existing_cn.credit_note_number,
      v_existing_cn.original_invoice_number,
      v_existing_cn.payment_id,
      v_existing_cn.refund_id,
      v_existing_cn.amount,
      v_existing_cn.base_amount,
      v_existing_cn.tax_amount,
      v_existing_cn.is_partial,
      v_remaining::NUMERIC,
      TRUE;
    RETURN;
  END;

  -- 9. Update payment record if balance fully refunded and atomically revoke entitlements
  IF (v_prior_refund_total + v_refund_amount) >= v_payment_amount THEN
    UPDATE public.payments AS pay
    SET status = 'refunded',
        credit_note_number = COALESCE(NULLIF(pg_catalog.btrim(pay.credit_note_number, E' \t\n\r\f\v'), ''), v_new_cn_num),
        updated_at = pg_catalog.now()
    WHERE pay.id = v_payment.id;

    v_clean_order_id := NULLIF(pg_catalog.btrim(COALESCE(v_payment.razorpay_order_id, ''), E' \t\n\r\f\v'), '');
    v_clean_item_type := LOWER(NULLIF(pg_catalog.btrim(COALESCE(v_payment.item_type, ''), E' \t\n\r\f\v'), ''));
    v_clean_item_id := NULLIF(pg_catalog.btrim(COALESCE(v_payment.item_id::TEXT, ''), E' \t\n\r\f\v'), '');
    IF v_clean_item_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      v_clean_item_uuid := v_clean_item_id::UUID;
    END IF;

    -- A. Revoke Course Enrollments (Strict source = 'purchase', owner user_id matching, never admin grants or cohorts)
    IF v_owner_user_id IS NOT NULL THEN
      WITH revoked_enrollments AS (
        UPDATE public.course_enrollments AS ce
        SET status = 'revoked',
            updated_at = pg_catalog.now()
        WHERE ce.status = 'active'
            AND ce.user_id = v_owner_user_id
            AND ce.source = 'purchase'
            AND (
              (v_clean_order_id IS NOT NULL AND ce.order_id IS NOT NULL AND pg_catalog.btrim(ce.order_id, E' \t\n\r\f\v') = v_clean_order_id)
              OR
              (v_canonical_pay_id IS NOT NULL AND ce.payment_id IS NOT NULL AND pg_catalog.btrim(ce.payment_id, E' \t\n\r\f\v') IN (v_canonical_pay_id, v_payment_uuid_text))
              OR
              (
                (v_clean_order_id IS NULL AND ce.order_id IS NULL)
                AND (v_canonical_pay_id IS NULL OR ce.payment_id IS NULL)
                AND v_clean_item_type = 'course'
                AND v_clean_item_uuid IS NOT NULL
                AND (ce.course_id = v_clean_item_uuid OR ce.id = v_clean_item_uuid)
              )
            )
        RETURNING ce.course_id
      )
      UPDATE public.courses AS c
      SET enrolled_count = GREATEST(0, c.enrolled_count - rev.revoked_cnt),
          updated_at = pg_catalog.now()
      FROM (
        SELECT course_id, COUNT(*) AS revoked_cnt
        FROM revoked_enrollments
        GROUP BY course_id
      ) rev
      WHERE c.id = rev.course_id;

      -- B. Revoke Resource Purchases (Strict owner user_id matching, active status, exact order/payment or item linkage)
      UPDATE public.resource_purchases AS rp
      SET status = 'revoked',
          updated_at = pg_catalog.now()
      WHERE rp.status = 'active'
          AND rp.user_id = v_owner_user_id
          AND (
            (v_clean_order_id IS NOT NULL AND rp.razorpay_order_id IS NOT NULL AND pg_catalog.btrim(rp.razorpay_order_id, E' \t\n\r\f\v') = v_clean_order_id)
            OR
            (v_canonical_pay_id IS NOT NULL AND rp.razorpay_payment_id IS NOT NULL AND pg_catalog.btrim(rp.razorpay_payment_id, E' \t\n\r\f\v') IN (v_canonical_pay_id, v_payment_uuid_text))
            OR
            (
              (v_clean_order_id IS NULL AND rp.razorpay_order_id IS NULL)
              AND (v_canonical_pay_id IS NULL OR rp.razorpay_payment_id IS NULL)
              AND v_clean_item_type = 'resource'
              AND v_clean_item_uuid IS NOT NULL
              AND rp.resource_id = v_clean_item_uuid
            )
          );

      -- C. Cancel Consultation Bookings (Strict owner user_id matching, permitted active statuses only)
      UPDATE public.bookings AS b
      SET status = 'cancelled',
          updated_at = pg_catalog.now()
      WHERE b.status IN ('confirmed', 'rescheduled', 'reschedule_pending')
        AND b.user_id = v_owner_user_id
        AND (
          (v_clean_order_id IS NOT NULL AND b.razorpay_order_id IS NOT NULL AND pg_catalog.btrim(b.razorpay_order_id, E' \t\n\r\f\v') = v_clean_order_id)
          OR
          (v_clean_pay_id IS NOT NULL AND b.payment_id IS NOT NULL AND pg_catalog.btrim(b.payment_id, E' \t\n\r\f\v') IN (v_canonical_pay_id, v_payment_uuid_text))
        );
    END IF;
  END IF;

  -- 10. Return canonical credit note details
  RETURN QUERY SELECT
    v_new_id,
    v_new_cn_num,
    v_orig_inv_num,
    v_canonical_pay_id,
    v_clean_rfnd_id,
    v_refund_amount::NUMERIC,
    v_base_amount::NUMERIC,
    v_tax_amount::NUMERIC,
    v_is_partial,
    (v_remaining - v_refund_amount)::NUMERIC,
    FALSE;
END;
$$;

-- Grant execution privileges on record_credit_note_with_limit
REVOKE ALL ON FUNCTION public.record_credit_note_with_limit(TEXT, TEXT, NUMERIC, TEXT, UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_credit_note_with_limit(TEXT, TEXT, NUMERIC, TEXT, UUID, TEXT, TIMESTAMPTZ) TO service_role, postgres;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'postgres') THEN
    ALTER FUNCTION public.record_credit_note_with_limit(TEXT, TEXT, NUMERIC, TEXT, UUID, TEXT, TIMESTAMPTZ) OWNER TO postgres;
  END IF;
END $$;

-- ==============================================================================
-- 3. SECURE PUBLIC.COUPON_REDEMPTIONS RLS POLICIES & TABLE PRIVILEGES
-- ==============================================================================
REVOKE ALL ON public.coupon_redemptions FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.coupon_redemptions TO authenticated, service_role;

DROP POLICY IF EXISTS "Users Manage Own Redemptions" ON public.coupon_redemptions;
DROP POLICY IF EXISTS "Users Read Own Redemptions" ON public.coupon_redemptions;
DROP POLICY IF EXISTS "Admin All Redemptions" ON public.coupon_redemptions;

CREATE POLICY "Users Read Own Redemptions" ON public.coupon_redemptions
  FOR SELECT TO authenticated
  USING ((auth.uid() IS NOT NULL AND auth.uid() = user_id) OR public.is_admin());

CREATE POLICY "Admin All Redemptions" ON public.coupon_redemptions
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

NOTIFY pgrst, 'reload schema';
COMMIT;
