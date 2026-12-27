-- =============================================================================
-- DIGITALMUID V4.3 — STAGE 2.4 PROPOSED SQL MIGRATION (FOR REVIEW ONLY — DO NOT EXECUTE)
-- File: supabase/migrations/20261207000001_lock_down_bookings_client_writes.sql
-- Purpose:
--   1. Reconcile public.bookings meeting-link columns (meeting_link and legacy meet_url)
--      so every NOT NULL column has a valid default ('PENDING_CALENDAR_PROVISIONING')
--      and both columns remain synchronized on INSERT and UPDATE.
--   2. Drop the permissive "Public Insert Bookings" RLS policy on public.bookings.
--   3. Revoke direct browser-role (PUBLIC, anon, authenticated) INSERT, UPDATE, and DELETE
--      privileges on public.bookings so no client can bypass server-side payment verification.
--   4. Preserve authenticated customer SELECT access to their own bookings via RLS.
--   5. Preserve exact 7-argument public.fulfill_consultation_payment(UUID, TEXT, TEXT, NUMERIC, TEXT, JSONB, UUID)
--      signature and service_role execution grants.
-- =============================================================================

BEGIN;

-- 1. Reconcile meeting_link (written by fulfill_consultation_payment) and legacy meet_url
--    (NOT NULL in baseline schema.sql:65) so INSERTs never violate NOT NULL constraints
--    and both fields always reflect the same canonical value.
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS meeting_link TEXT DEFAULT 'PENDING_CALENDAR_PROVISIONING',
  ADD COLUMN IF NOT EXISTS meet_url TEXT NOT NULL DEFAULT 'PENDING_CALENDAR_PROVISIONING';

ALTER TABLE public.bookings
  ALTER COLUMN meeting_link SET DEFAULT 'PENDING_CALENDAR_PROVISIONING',
  ALTER COLUMN meet_url SET DEFAULT 'PENDING_CALENDAR_PROVISIONING';

-- Backfill any existing rows where meeting_link and meet_url diverged
UPDATE public.bookings
SET
  meeting_link = CASE
    WHEN meeting_link IS NOT NULL
         AND pg_catalog.btrim(meeting_link) <> ''
         AND pg_catalog.upper(pg_catalog.btrim(meeting_link)) <> 'PENDING_CALENDAR_PROVISIONING'
      THEN pg_catalog.btrim(meeting_link)
    WHEN meet_url IS NOT NULL
         AND pg_catalog.btrim(meet_url) <> ''
      THEN pg_catalog.btrim(meet_url)
    ELSE 'PENDING_CALENDAR_PROVISIONING'
  END,
  meet_url = CASE
    WHEN meet_url IS NOT NULL
         AND pg_catalog.btrim(meet_url) <> ''
         AND pg_catalog.upper(pg_catalog.btrim(meet_url)) <> 'PENDING_CALENDAR_PROVISIONING'
      THEN pg_catalog.btrim(meet_url)
    WHEN meeting_link IS NOT NULL
         AND pg_catalog.btrim(meeting_link) <> ''
      THEN pg_catalog.btrim(meeting_link)
    ELSE 'PENDING_CALENDAR_PROVISIONING'
  END
WHERE meeting_link IS DISTINCT FROM meet_url
   OR meeting_link IS NULL
   OR pg_catalog.btrim(meet_url) = '';

CREATE OR REPLACE FUNCTION public.trg_sync_bookings_meeting_link()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link TEXT;
  v_url  TEXT;
BEGIN
  v_link := NULLIF(pg_catalog.btrim(COALESCE(NEW.meeting_link, '')), '');
  v_url  := NULLIF(pg_catalog.btrim(COALESCE(NEW.meet_url, '')), '');

  IF TG_OP = 'INSERT' THEN
    IF v_link IS NOT NULL AND pg_catalog.upper(v_link) <> 'PENDING_CALENDAR_PROVISIONING' THEN
      NEW.meeting_link := v_link;
      NEW.meet_url := v_link;
    ELSIF v_url IS NOT NULL AND pg_catalog.upper(v_url) <> 'PENDING_CALENDAR_PROVISIONING' THEN
      NEW.meeting_link := v_url;
      NEW.meet_url := v_url;
    ELSE
      NEW.meeting_link := COALESCE(v_link, v_url, 'PENDING_CALENDAR_PROVISIONING');
      NEW.meet_url := COALESCE(v_link, v_url, 'PENDING_CALENDAR_PROVISIONING');
    END IF;
  ELSE
    IF NEW.meeting_link IS DISTINCT FROM OLD.meeting_link
       AND NEW.meet_url IS NOT DISTINCT FROM OLD.meet_url THEN
      NEW.meeting_link := COALESCE(v_link, 'PENDING_CALENDAR_PROVISIONING');
      NEW.meet_url := NEW.meeting_link;
    ELSIF NEW.meet_url IS DISTINCT FROM OLD.meet_url
       AND NEW.meeting_link IS NOT DISTINCT FROM OLD.meeting_link THEN
      NEW.meet_url := COALESCE(v_url, 'PENDING_CALENDAR_PROVISIONING');
      NEW.meeting_link := NEW.meet_url;
    ELSE
      NEW.meeting_link := COALESCE(v_link, v_url, 'PENDING_CALENDAR_PROVISIONING');
      NEW.meet_url := COALESCE(v_url, v_link, 'PENDING_CALENDAR_PROVISIONING');
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_bookings_sync_meeting_link ON public.bookings;
CREATE TRIGGER trg_bookings_sync_meeting_link
  BEFORE INSERT OR UPDATE ON public.bookings
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_sync_bookings_meeting_link();

-- 2. Ensure Row-Level Security remains enabled on public.bookings
ALTER TABLE public.bookings ENABLE ROW LEVEL SECURITY;

-- 3. Drop the existing unsafe permissive insert policy ("Public Insert Bookings" in schema.sql:436)
DROP POLICY IF EXISTS "Public Insert Bookings" ON public.bookings;

-- 4. Revoke direct browser-role mutation privileges on public.bookings
REVOKE INSERT, UPDATE, DELETE ON TABLE public.bookings FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.bookings FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.bookings FROM authenticated;

-- 5. Revoke direct anon table access; grant read-only SELECT to authenticated users (governed by RLS)
--    and full table access to service_role (used by server-side fulfillment & admin endpoints)
REVOKE ALL ON TABLE public.bookings FROM anon;
GRANT SELECT ON TABLE public.bookings TO authenticated;
GRANT ALL ON TABLE public.bookings TO service_role;

-- 6. Recreate customer read-only RLS policy ("Users can view own bookings" in schema.sql:437 / 20260918000001:201)
DROP POLICY IF EXISTS "Users can view own bookings" ON public.bookings;
CREATE POLICY "Users can view own bookings"
  ON public.bookings
  FOR SELECT
  TO authenticated
  USING (
    (auth.uid() IS NOT NULL AND user_id = auth.uid())
    OR (
      customer_email IS NOT NULL
      AND pg_catalog.lower(customer_email) = pg_catalog.lower(COALESCE(auth.jwt() ->> 'email', ''))
    )
    OR public.is_admin()
  );

-- 7. Preserve admin policy ("Admin All Bookings" in schema.sql:443)
DROP POLICY IF EXISTS "Admin All Bookings" ON public.bookings;
CREATE POLICY "Admin All Bookings"
  ON public.bookings
  FOR ALL
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- 8. Enforce exact 7-argument consultation fulfillment RPC grants:
--    public.fulfill_consultation_payment(UUID, TEXT, TEXT, NUMERIC, TEXT, JSONB, UUID)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'fulfill_consultation_payment'
      AND pg_catalog.pg_get_function_identity_arguments(p.oid) = 'p_user_id uuid, p_order_id text, p_payment_id text, p_amount numeric, p_currency text, p_booking_details jsonb, p_product_id uuid'
  ) THEN
    REVOKE ALL ON FUNCTION public.fulfill_consultation_payment(UUID, TEXT, TEXT, NUMERIC, TEXT, JSONB, UUID) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.fulfill_consultation_payment(UUID, TEXT, TEXT, NUMERIC, TEXT, JSONB, UUID) TO service_role;
  END IF;
END
$$;

COMMIT;

