-- =============================================================================
-- DIGITALMUID V4.3 — STAGE 2.4 PROPOSED SQL MIGRATION (FOR REVIEW ONLY — DO NOT EXECUTE)
-- File: supabase/migrations/20261207000002_create_email_logs_and_atomic_dispatch_lease.sql
-- Purpose:
--   1. Create public.email_logs matching the exact column contract queried and upserted
--      by server/mailerService.js (payment_id, order_id, recipient_email, template_type,
--      status, provider, provider_message_id, error_message, metadata, claim_token,
--      lease_expires_at, created_at, updated_at).
--   2. Enforce UNIQUE (payment_id, template_type) for onConflict upserts and deduplication.
--   3. Enable RLS and restrict all reads and writes exclusively to service_role.
--   4. Provide atomic claim/lease RPC public.claim_email_dispatch_lease(...) so concurrent
--      server instances cannot dispatch duplicate emails while allowing safe retries after
--      provider failures or expired leases.
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.email_logs (
  id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  payment_id TEXT NOT NULL,
  order_id TEXT,
  recipient_email TEXT NOT NULL,
  template_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  provider TEXT NOT NULL DEFAULT 'resend',
  provider_message_id TEXT,
  error_message TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  claim_token TEXT,
  lease_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT uq_email_logs_payment_template UNIQUE (payment_id, template_type)
);

CREATE INDEX IF NOT EXISTS idx_email_logs_payment_template_status
  ON public.email_logs (payment_id, template_type, status);

ALTER TABLE public.email_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.email_logs FROM PUBLIC;
REVOKE ALL ON TABLE public.email_logs FROM anon;
REVOKE ALL ON TABLE public.email_logs FROM authenticated;
GRANT ALL ON TABLE public.email_logs TO service_role;

-- Atomic dispatch lease acquisition RPC for multi-worker concurrency control.
-- Acquires or refreshes a 'pending' lease ONLY when no row exists, or when the existing
-- row is in ('failed', 'skipped'), or when an existing 'pending' lease has expired.
-- Never overwrites a row with status = 'sent'.
CREATE OR REPLACE FUNCTION public.claim_email_dispatch_lease(
  p_payment_id TEXT,
  p_template_type TEXT,
  p_recipient_email TEXT,
  p_order_id TEXT DEFAULT NULL,
  p_claim_token TEXT DEFAULT NULL,
  p_lease_seconds INTEGER DEFAULT 60
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_clean_payment_id TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_payment_id, '')), '');
  v_clean_template   TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_template_type, '')), '');
  v_clean_recipient  TEXT := COALESCE(NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_recipient_email, ''))), ''), 'unknown');
  v_token            TEXT := COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_claim_token, '')), ''), pg_catalog.gen_random_uuid()::text);
  v_lease_interval   INTERVAL := pg_catalog.make_interval(secs => GREATEST(5, LEAST(COALESCE(p_lease_seconds, 60), 600)));
  v_row              public.email_logs%ROWTYPE;
BEGIN
  IF v_clean_payment_id IS NULL OR v_clean_template IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'claimed', false,
      'reason', 'INVALID_PARAMETERS'
    );
  END IF;

  INSERT INTO public.email_logs (
    payment_id,
    order_id,
    recipient_email,
    template_type,
    status,
    provider,
    claim_token,
    lease_expires_at,
    metadata,
    created_at,
    updated_at
  ) VALUES (
    v_clean_payment_id,
    p_order_id,
    v_clean_recipient,
    v_clean_template,
    'pending',
    'resend',
    v_token,
    pg_catalog.now() + v_lease_interval,
    pg_catalog.jsonb_build_object(
      'claim_token', v_token,
      'lease_expires_at', (pg_catalog.now() + v_lease_interval)
    ),
    pg_catalog.now(),
    pg_catalog.now()
  )
  ON CONFLICT (payment_id, template_type) DO UPDATE
    SET status = 'pending',
        claim_token = EXCLUDED.claim_token,
        lease_expires_at = EXCLUDED.lease_expires_at,
        recipient_email = EXCLUDED.recipient_email,
        order_id = COALESCE(EXCLUDED.order_id, public.email_logs.order_id),
        metadata = COALESCE(public.email_logs.metadata, '{}'::jsonb) || EXCLUDED.metadata,
        updated_at = pg_catalog.now()
  WHERE public.email_logs.status IN ('failed', 'skipped')
     OR (
       public.email_logs.status = 'pending'
       AND (
         public.email_logs.lease_expires_at IS NULL
         OR public.email_logs.lease_expires_at <= pg_catalog.now()
       )
     )
  RETURNING * INTO v_row;

  IF FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'claimed', true,
      'id', v_row.id,
      'status', v_row.status,
      'claim_token', v_row.claim_token,
      'lease_expires_at', v_row.lease_expires_at
    );
  END IF;

  SELECT * INTO v_row
  FROM public.email_logs
  WHERE payment_id = v_clean_payment_id
    AND template_type = v_clean_template;

  RETURN pg_catalog.jsonb_build_object(
    'claimed', false,
    'reason', CASE
      WHEN v_row.status = 'sent' THEN 'ALREADY_SENT'
      WHEN v_row.status = 'pending' THEN 'LEASE_ACTIVE'
      ELSE 'UNABLE_TO_CLAIM'
    END,
    'status', v_row.status,
    'id', v_row.id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_email_dispatch_lease(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_email_dispatch_lease(TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER) TO service_role;

COMMIT;
