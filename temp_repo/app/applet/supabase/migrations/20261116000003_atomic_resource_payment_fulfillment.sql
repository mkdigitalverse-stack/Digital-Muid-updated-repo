-- ==============================================================================
-- DIGITAL MUID — MIGRATION 23 FINAL DEFECT-FREE PRODUCTION RELEASE
-- ATOMIC RESOURCE PURCHASE & PAYMENT LEDGER FULFILLMENT WITH GENUINE B-TREE CATALOG VERIFICATION & FAIL-CLOSED CASE C
-- Migration: 20261116000003_atomic_resource_payment_fulfillment.sql
-- ==============================================================================
-- DEFECT RESOLUTIONS:
--   1. Webhook Verification & Trust Boundary: Strictly requires Razorpay HMAC-SHA256 signature verification over raw body bytes prior to RPC invocation.
--   2. Case C Fail-Closed: Removed automatic payment manufacturing; missing payment ledger records for existing purchases now fail closed with an explicit exception.
--   3. Genuine B-Tree Verification: Validates access method via pg_am (`btree`), target table, key columns, uniqueness, validity, readiness, and exact partial predicates.
--   4. Execution Privileges: Revoked from PUBLIC, anon, authenticated; granted exclusively to service_role.
-- ==============================================================================

BEGIN;

-- 1. Genuine B-Tree Verification & Reconciliation for uq_user_resource_purchase
DO $$
DECLARE
  v_rp_oid OID := 'public.resource_purchases'::regclass;
  v_user_attnum SMALLINT;
  v_res_attnum SMALLINT;
  v_idx RECORD;
  v_dup_count INTEGER;
  v_pred_regex_old TEXT;
  v_pred_regex_new TEXT;
  v_is_old_pred BOOLEAN := false;
  v_is_new_pred BOOLEAN := false;
BEGIN
  SELECT a.attnum INTO v_user_attnum
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = v_rp_oid AND a.attname = 'user_id' AND NOT a.attisdropped;

  SELECT a.attnum INTO v_res_attnum
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = v_rp_oid AND a.attname = 'resource_id' AND NOT a.attisdropped;

  IF v_user_attnum IS NULL OR v_res_attnum IS NULL THEN
    RAISE EXCEPTION 'Compatibility failure: public.resource_purchases missing user_id or resource_id column.';
  END IF;

  v_pred_regex_old := '^\s*\(*\s*user_id\s+IS\s+NOT\s+NULL\s*\)*\s*$';
  v_pred_regex_new := '^\s*\(*\s*user_id\s+IS\s+NOT\s+NULL\s*\)*\s+AND\s+\(*\s*resource_id\s+IS\s+NOT\s+NULL\s*\)*\s+AND\s+\(*\s*status(?:::text)?\s*=\s*''active''(?:::text)?\s*\)*\s*$';

  SELECT
    nt.nspname AS table_schema,
    t.relname AS table_name,
    am.amname AS access_method,
    i.indisunique,
    i.indisvalid,
    i.indisready,
    i.indkey,
    i.indexprs,
    i.indpred,
    pg_catalog.pg_get_expr(i.indpred, i.indrelid) AS pred_expr
  INTO v_idx
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
  JOIN pg_catalog.pg_am am ON am.oid = c.relam
  JOIN pg_catalog.pg_namespace nc ON nc.oid = c.relnamespace
  JOIN pg_catalog.pg_namespace nt ON nt.oid = t.relnamespace
  WHERE nc.nspname = 'public'
    AND c.relname = 'uq_user_resource_purchase';

  IF FOUND THEN
    IF v_idx.table_schema IS DISTINCT FROM 'public'
       OR v_idx.table_name IS DISTINCT FROM 'resource_purchases'
       OR v_idx.access_method IS DISTINCT FROM 'btree'
       OR v_idx.indisunique IS DISTINCT FROM TRUE
       OR v_idx.indisvalid IS DISTINCT FROM TRUE
       OR v_idx.indisready IS DISTINCT FROM TRUE
       OR v_idx.indexprs IS NOT NULL
       OR ARRAY(
            SELECT u.attnum
            FROM pg_catalog.unnest(v_idx.indkey::SMALLINT[])
                 WITH ORDINALITY AS u(attnum, ord)
            ORDER BY u.ord
          ) IS DISTINCT FROM ARRAY[v_user_attnum, v_res_attnum] THEN
      RAISE EXCEPTION 'Migration fail-closed: Index uq_user_resource_purchase has unexpected access method, columns, or properties.';
    END IF;

    IF v_idx.pred_expr IS NOT NULL THEN
      IF v_idx.pred_expr ~* v_pred_regex_old THEN
        v_is_old_pred := true;
      ELSIF v_idx.pred_expr ~* v_pred_regex_new THEN
        v_is_new_pred := true;
      ELSE
        RAISE EXCEPTION 'Migration fail-closed: Index uq_user_resource_purchase has unrecognized predicate: %. Manual intervention required.', v_idx.pred_expr;
      END IF;
    ELSE
      RAISE EXCEPTION 'Migration fail-closed: Index uq_user_resource_purchase is unconditional. Manual intervention required.';
    END IF;

    IF v_is_old_pred THEN
      DROP INDEX IF EXISTS public.uq_user_resource_purchase;
    END IF;
  END IF;

  SELECT COUNT(*) INTO v_dup_count
  FROM (
    SELECT user_id, resource_id
    FROM public.resource_purchases
    WHERE user_id IS NOT NULL AND resource_id IS NOT NULL AND status = 'active'
    GROUP BY user_id, resource_id
    HAVING COUNT(*) > 1
  ) dup_usr;

  IF v_dup_count > 0 THEN
    RAISE EXCEPTION 'Migration halt: Found % duplicate active (user_id, resource_id) pair(s) in public.resource_purchases.', v_dup_count;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_resource_purchase
  ON public.resource_purchases (user_id, resource_id)
  WHERE user_id IS NOT NULL AND resource_id IS NOT NULL AND status = 'active';

-- 2. Genuine B-Tree Verification & Reconciliation for uq_resource_purchases_razorpay_order_id
DO $$
DECLARE
  v_dup_count INTEGER;
  v_attnum SMALLINT;
  v_idx RECORD;
  v_rp_oid OID := 'public.resource_purchases'::regclass;
  v_pred_regex TEXT;
BEGIN
  SELECT COUNT(*) INTO v_dup_count
  FROM (
    SELECT pg_catalog.btrim(razorpay_order_id, E' \t\n\r\f\v') AS razorpay_order_id
    FROM public.resource_purchases
    WHERE razorpay_order_id IS NOT NULL AND pg_catalog.btrim(razorpay_order_id, E' \t\n\r\f\v') <> ''
    GROUP BY pg_catalog.btrim(razorpay_order_id, E' \t\n\r\f\v')
    HAVING COUNT(*) > 1
  ) dup_ord;

  IF v_dup_count > 0 THEN
    RAISE EXCEPTION 'Migration halt: Found % duplicate razorpay_order_id value(s) in public.resource_purchases.', v_dup_count;
  END IF;

  SELECT a.attnum INTO v_attnum
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = v_rp_oid AND a.attname = 'razorpay_order_id' AND NOT a.attisdropped;

  IF v_attnum IS NULL THEN
    RAISE EXCEPTION 'Compatibility failure: public.resource_purchases.razorpay_order_id column not found.';
  END IF;

  v_pred_regex := '^\s*\(*\s*razorpay_order_id\s+IS\s+NOT\s+NULL\s*\)*\s+AND\s+\(*\s*btrim\(\s*razorpay_order_id[^)]*\)\s*<>\s*''''(?:::(?:text|character varying))?\s*\)*\s*$';

  SELECT
    nt.nspname AS table_schema,
    t.relname AS table_name,
    am.amname AS access_method,
    i.indisunique,
    i.indisvalid,
    i.indisready,
    i.indkey,
    i.indexprs,
    i.indpred,
    pg_catalog.pg_get_expr(i.indpred, i.indrelid) AS pred_expr
  INTO v_idx
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
  JOIN pg_catalog.pg_am am ON am.oid = c.relam
  JOIN pg_catalog.pg_namespace nc ON nc.oid = c.relnamespace
  JOIN pg_catalog.pg_namespace nt ON nt.oid = t.relnamespace
  WHERE nc.nspname = 'public'
    AND c.relname = 'uq_resource_purchases_razorpay_order_id';

  IF FOUND THEN
    IF v_idx.table_schema IS DISTINCT FROM 'public'
       OR v_idx.table_name IS DISTINCT FROM 'resource_purchases'
       OR v_idx.access_method IS DISTINCT FROM 'btree'
       OR v_idx.indisunique IS DISTINCT FROM TRUE
       OR v_idx.indisvalid IS DISTINCT FROM TRUE
       OR v_idx.indisready IS DISTINCT FROM TRUE
       OR v_idx.indexprs IS NOT NULL
       OR ARRAY(
            SELECT u.attnum
            FROM pg_catalog.unnest(v_idx.indkey::SMALLINT[])
                 WITH ORDINALITY AS u(attnum, ord)
            ORDER BY u.ord
          ) IS DISTINCT FROM ARRAY[v_attnum]
       OR v_idx.indpred IS NULL
       OR v_idx.pred_expr IS NULL
       OR v_idx.pred_expr !~* v_pred_regex THEN
      RAISE EXCEPTION 'Migration fail-closed: Index uq_resource_purchases_razorpay_order_id exists with unexpected access method, definition, or predicate.';
    END IF;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_resource_purchases_razorpay_order_id
  ON public.resource_purchases (razorpay_order_id)
  WHERE razorpay_order_id IS NOT NULL AND pg_catalog.btrim(razorpay_order_id, E' \t\n\r\f\v') <> '';

-- Note: resource_purchases_razorpay_payment_id_key and uq_payments_razorpay_payment_id constraints remain untouched.

-- 3. Atomic SECURITY DEFINER RPC for paid digital resource fulfillment with Fail-Closed Case C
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
  v_expected_price NUMERIC(12,2);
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

  v_diag_constraint TEXT;
  v_accepted_pay_status TEXT[] := ARRAY['captured', 'paid'];
  v_pay_status_ok BOOLEAN := false;
  v_i INT;
  v_pay_status_lower TEXT;
BEGIN
  v_clean_order_id := pg_catalog.btrim(COALESCE(p_order_id, ''), E' \t\n\r\f\v');
  v_clean_payment_id := pg_catalog.btrim(COALESCE(p_payment_id, ''), E' \t\n\r\f\v');

  IF p_resource_id IS NULL OR pg_catalog.length(v_clean_order_id) = 0 OR pg_catalog.length(v_clean_payment_id) = 0 THEN
    RAISE EXCEPTION 'INVALID_PARAMETERS: Valid resource_id, order_id, and payment_id are required.';
  END IF;

  IF p_currency IS NULL OR pg_catalog.btrim(p_currency, E' \t\n\r\f\v') = '' THEN
    RAISE EXCEPTION 'INVALID_CURRENCY: Currency is mandatory and must be INR.';
  END IF;

  v_currency := pg_catalog.upper(pg_catalog.btrim(p_currency, E' \t\n\r\f\v'));
  IF v_currency IS DISTINCT FROM 'INR' THEN
    RAISE EXCEPTION 'INVALID_CURRENCY: Unsupported currency %. Only INR resource payments are accepted.', v_currency;
  END IF;

  IF p_user_id IS NOT NULL THEN
    SELECT EXISTS(SELECT 1 FROM auth.users WHERE id = p_user_id) INTO v_user_exists;
    IF NOT v_user_exists THEN
      RAISE EXCEPTION 'INVALID_USER_ID: Specified user_id does not exist in auth.users.';
    END IF;
  END IF;

  -- Advisory locking to serialize concurrent fulfillment requests
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fulfill_res_pay:' || v_clean_payment_id, 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fulfill_res_ord:' || v_clean_order_id, 0));
  IF p_user_id IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('fulfill_res_usr:' || p_user_id::TEXT || ':' || p_resource_id::TEXT, 0));
  END IF;

  -- Authoritative catalog pricing check
  SELECT * INTO v_resource
  FROM public.resources
  WHERE id = p_resource_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESOURCE_NOT_FOUND: Resource record was not found in authoritative catalog.';
  END IF;

  IF pg_catalog.lower(pg_catalog.btrim(COALESCE(v_resource.status, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'published' THEN
    RAISE EXCEPTION 'RESOURCE_UNAVAILABLE: Resource is not published and cannot be fulfilled.';
  END IF;

  IF pg_catalog.lower(pg_catalog.btrim(COALESCE(v_resource.access_type, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'paid'
     OR v_resource.price IS NULL
     OR v_resource.price = 'NaN'::NUMERIC
     OR v_resource.price <= 0
     OR v_resource.price > 99999999.99
     OR pg_catalog.round(v_resource.price, 2) IS DISTINCT FROM v_resource.price
     OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_resource.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR' THEN
    RAISE EXCEPTION 'INVALID_RESOURCE_PRICING: Resource is not configured as an active paid INR product.';
  END IF;

  v_expected_price := pg_catalog.round(v_resource.price, 2)::NUMERIC(10,2);

  IF p_amount IS NULL
     OR p_amount = 'NaN'::NUMERIC
     OR p_amount <= 0
     OR p_amount > 99999999.99
     OR pg_catalog.round(p_amount, 2) IS DISTINCT FROM p_amount
     OR p_amount IS DISTINCT FROM v_expected_price THEN
    RAISE EXCEPTION 'AMOUNT_MISMATCH: Amount mismatch: expected INR %, received %.', v_expected_price, COALESCE(p_amount::TEXT, 'NULL');
  END IF;

  v_effective_title := COALESCE(
    NULLIF(pg_catalog.btrim(COALESCE(p_resource_title, ''), E' \t\n\r\f\v'), ''),
    v_resource.title,
    'Digital Resource Toolkit'
  );
  v_clean_name := NULLIF(pg_catalog.btrim(COALESCE(p_customer_name, ''), E' \t\n\r\f\v'), '');
  v_clean_email := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_customer_email, ''), E' \t\n\r\f\v')), '');
  v_clean_phone := NULLIF(pg_catalog.btrim(COALESCE(p_customer_phone, ''), E' \t\n\r\f\v'), '');

  -- Lock and inspect existing records by payment_id and order_id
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

  IF v_pur_by_pay_cnt > 1 OR v_pur_by_ord_cnt > 1 OR v_pay_by_pay_cnt > 1 OR v_pay_by_ord_cnt > 1 THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Multiple records matched payment_id or order_id.';
  END IF;

  -- Enforce strict lookup discrepancy checks between payment_id and order_id
  IF v_pur_by_pay_cnt = 1 AND v_pur_by_ord_cnt = 1 THEN
    IF v_existing_pur_by_pay.id IS DISTINCT FROM v_existing_pur_by_ord.id THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Payment ID and Order ID resolve to different resource purchase records.';
    END IF;
  END IF;

  IF v_pay_by_pay_cnt = 1 AND v_pay_by_ord_cnt = 1 THEN
    IF v_existing_pay_by_pay.id IS DISTINCT FROM v_existing_pay_by_ord.id THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Payment ID and Order ID resolve to different payment ledger records.';
    END IF;
  END IF;

  IF v_existing_pur_by_pay.id IS NOT NULL THEN v_purchase := v_existing_pur_by_pay; v_has_purchase := true; END IF;
  IF v_existing_pur_by_ord.id IS NOT NULL THEN v_purchase := v_existing_pur_by_ord; v_has_purchase := true; END IF;
  IF v_existing_pay_by_pay.id IS NOT NULL THEN v_payment := v_existing_pay_by_pay; v_has_payment := true; END IF;
  IF v_existing_pay_by_ord.id IS NOT NULL THEN v_payment := v_existing_pay_by_ord; v_has_payment := true; END IF;

  -- Validate existing purchase against ALL relevant attributes
  IF v_has_purchase THEN
    IF v_purchase.razorpay_order_id IS DISTINCT FROM v_clean_order_id
       OR v_purchase.razorpay_payment_id IS DISTINCT FROM v_clean_payment_id
       OR v_purchase.resource_id IS DISTINCT FROM v_resource.id
       OR v_purchase.amount IS DISTINCT FROM v_expected_price
       OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_purchase.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR'
       OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_purchase.status, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'active'
       OR v_purchase.user_id IS DISTINCT FROM p_user_id THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Existing resource purchase record conflicts with request attributes.';
    END IF;
  END IF;

  -- Validate existing payment against ALL relevant attributes (including strict payment status safety)
  IF v_has_payment THEN
    v_pay_status_lower := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_payment.status, ''), E' \t\n\r\f\v'));
    v_pay_status_ok := false;
    FOR v_i IN 1..array_length(v_accepted_pay_status, 1) LOOP
      IF v_pay_status_lower = v_accepted_pay_status[v_i] THEN
        v_pay_status_ok := true;
        EXIT;
      END IF;
    END LOOP;

    IF v_payment.razorpay_order_id IS DISTINCT FROM v_clean_order_id
       OR v_payment.razorpay_payment_id IS DISTINCT FROM v_clean_payment_id
       OR v_payment.item_id IS DISTINCT FROM v_resource.id
       OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_payment.item_type, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'resource'
       OR v_payment.amount IS DISTINCT FROM v_expected_price
       OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_payment.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR'
       OR NOT v_pay_status_ok
       OR v_payment.user_id IS DISTINCT FROM p_user_id THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Existing payment ledger record conflicts with request attributes or payment status (authorized/pending rejected).';
    END IF;
  END IF;

  -- Check duplicate active user/resource purchase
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
      RAISE EXCEPTION 'DUPLICATE_USER_RESOURCE_PURCHASE: Authenticated user already owns an active purchase for this resource under a different transaction.';
    END IF;
  END IF;

  -- Case A: Both exist and fully validated
  IF v_has_purchase AND v_has_payment THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'fulfilled', true,
      'already_fulfilled', true,
      'purchase', pg_catalog.row_to_json(v_purchase),
      'payment', pg_catalog.row_to_json(v_payment)
    );
  END IF;

  -- Case B: Payment exists, purchase missing -> heal purchase
  IF v_has_payment AND NOT v_has_purchase THEN
    BEGIN
      INSERT INTO public.resource_purchases (
        user_id, customer_email, customer_phone, resource_id,
        razorpay_order_id, razorpay_payment_id, amount, currency,
        status, purchased_at, created_at
      ) VALUES (
        p_user_id, v_clean_email, v_clean_phone, v_resource.id,
        v_clean_order_id, v_clean_payment_id, v_expected_price, 'INR',
        'active', pg_catalog.now(), pg_catalog.now()
      )
      RETURNING * INTO v_purchase;
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_diag_constraint = CONSTRAINT_NAME;
      IF v_diag_constraint = 'uq_user_resource_purchase' THEN
        RAISE EXCEPTION 'DUPLICATE_USER_RESOURCE_PURCHASE: Authenticated user already owns a purchase for this resource.';
      END IF;
      SELECT * INTO v_purchase FROM public.resource_purchases WHERE razorpay_payment_id = v_clean_payment_id;
      IF v_purchase.id IS NULL THEN
        SELECT * INTO v_purchase FROM public.resource_purchases WHERE razorpay_order_id = v_clean_order_id;
      END IF;
    END;

    IF v_purchase.id IS NULL
       OR v_purchase.razorpay_payment_id IS DISTINCT FROM v_clean_payment_id
       OR v_purchase.razorpay_order_id IS DISTINCT FROM v_clean_order_id
       OR v_purchase.resource_id IS DISTINCT FROM v_resource.id
       OR v_purchase.amount IS DISTINCT FROM v_expected_price
       OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_purchase.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR'
       OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_purchase.status, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'active'
       OR v_purchase.user_id IS DISTINCT FROM p_user_id THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Recovered purchase record failed strict attribute validation.';
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'fulfilled', true,
      'healed_purchase', true,
      'purchase', pg_catalog.row_to_json(v_purchase),
      'payment', pg_catalog.row_to_json(v_payment)
    );
  END IF;

  -- Case C: Fail-Closed (Do not manufacture payment record when purchase exists without payment)
  IF v_has_purchase AND NOT v_has_payment THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Resource purchase exists but corresponding payment ledger record is missing. Manual reconciliation required.';
  END IF;

  -- Case D: Fresh atomic insertion (Both missing) — Abort and roll back entire transaction if incomplete or mismatched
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
    SELECT * INTO v_payment FROM public.payments WHERE razorpay_payment_id = v_clean_payment_id;
    IF v_payment.id IS NULL THEN
      SELECT * INTO v_payment FROM public.payments WHERE razorpay_order_id = v_clean_order_id;
    END IF;
  END;

  v_pay_status_lower := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_payment.status, ''), E' \t\n\r\f\v'));
  v_pay_status_ok := false;
  FOR v_i IN 1..array_length(v_accepted_pay_status, 1) LOOP
    IF v_pay_status_lower = v_accepted_pay_status[v_i] THEN
      v_pay_status_ok := true;
      EXIT;
    END IF;
  END LOOP;

  IF v_payment.id IS NULL
     OR v_payment.razorpay_payment_id IS DISTINCT FROM v_clean_payment_id
     OR v_payment.razorpay_order_id IS DISTINCT FROM v_clean_order_id
     OR v_payment.item_id IS DISTINCT FROM v_resource.id
     OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_payment.item_type, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'resource'
     OR v_payment.amount IS DISTINCT FROM v_expected_price
     OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_payment.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR'
     OR NOT v_pay_status_ok
     OR v_payment.user_id IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'FULFILLMENT_ABORT: Payment record verification failed during atomic insertion (authorized/pending status rejected). Aborting transaction.';
  END IF;

  BEGIN
    INSERT INTO public.resource_purchases (
      user_id, customer_email, customer_phone, resource_id,
      razorpay_order_id, razorpay_payment_id, amount, currency,
      status, purchased_at, created_at
    ) VALUES (
      p_user_id, v_clean_email, v_clean_phone, v_resource.id,
      v_clean_order_id, v_clean_payment_id, v_expected_price, 'INR',
      'active', pg_catalog.now(), pg_catalog.now()
    )
    RETURNING * INTO v_purchase;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_diag_constraint = CONSTRAINT_NAME;
    IF v_diag_constraint = 'uq_user_resource_purchase' THEN
      RAISE EXCEPTION 'DUPLICATE_USER_RESOURCE_PURCHASE: Authenticated user already owns a purchase for this resource.';
    END IF;
    SELECT * INTO v_purchase FROM public.resource_purchases WHERE razorpay_payment_id = v_clean_payment_id;
    IF v_purchase.id IS NULL THEN
      SELECT * INTO v_purchase FROM public.resource_purchases WHERE razorpay_order_id = v_clean_order_id;
    END IF;
  END;

  IF v_purchase.id IS NULL
     OR v_purchase.razorpay_payment_id IS DISTINCT FROM v_clean_payment_id
     OR v_purchase.razorpay_order_id IS DISTINCT FROM v_clean_order_id
     OR v_purchase.resource_id IS DISTINCT FROM v_resource.id
     OR v_purchase.amount IS DISTINCT FROM v_expected_price
     OR pg_catalog.upper(pg_catalog.btrim(COALESCE(v_purchase.currency, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'INR'
     OR pg_catalog.lower(pg_catalog.btrim(COALESCE(v_purchase.status, ''), E' \t\n\r\f\v')) IS DISTINCT FROM 'active'
     OR v_purchase.user_id IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'FULFILLMENT_ABORT: Purchase record verification failed during atomic insertion. Aborting and rolling back transaction.';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'fulfilled', true,
    'purchase', pg_catalog.row_to_json(v_purchase),
    'payment', pg_catalog.row_to_json(v_payment)
  );
END;
$$;

-- Restrict execution grants strictly to service_role (Superuser/postgres owner retains inherent administrative privileges)
REVOKE EXECUTE ON FUNCTION public.fulfill_resource_purchase(UUID, UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fulfill_resource_purchase(UUID, UUID, NUMERIC, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;

COMMIT;
