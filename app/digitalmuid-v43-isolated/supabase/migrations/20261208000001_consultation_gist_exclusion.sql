-- =============================================================================
-- DIGITALMUID V4.3 — STRICT CORRECTED CONSULTATION GIST EXCLUSION MIGRATION
-- File: supabase/migrations/20261208000001_consultation_gist_exclusion.sql
-- Purpose:
--   1. Enable btree_gist extension.
--   2. Add stored TIMESTAMPTZ slot_start and slot_end columns to public.bookings.
--   3. Strictly validate booking_date, booking_time, and duration_minutes (NO silent defaults or fallbacks).
--   4. Backfill slot_start and slot_end using explicit Asia/Kolkata timezone conversion.
--   5. Enforce strict validation that slot_end > slot_start.
--   6. Preflight validate that zero overlapping active appointments exist before creating exclusion constraint.
--   7. Create GiST exclusion constraint on tstzrange(slot_start, slot_end, '[)') for active statuses ('confirmed', 'rescheduled').
--   8. Create performance indexes and document rollback / rerun safety.
-- =============================================================================

BEGIN;

-- 1. Enable btree_gist extension for range exclusion indexing
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- 2. Add immutable TIMESTAMPTZ range boundary columns
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS slot_start TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS slot_end TIMESTAMPTZ;

-- 3. Strict preflight validation: ensure zero NULL/missing dates, times, or non-positive durations (NO silent replacements)
DO $$
DECLARE
  v_invalid_count INT;
BEGIN
  SELECT COUNT(*)
  INTO v_invalid_count
  FROM public.bookings
  WHERE booking_date IS NULL
     OR booking_time IS NULL
     OR BTRIM(booking_time) = ''
     OR duration_minutes IS NULL
     OR duration_minutes <= 0;

  IF v_invalid_count > 0 THEN
    RAISE EXCEPTION 'Migration halted: Found % booking record(s) with NULL dates, missing times, or non-positive durations. Zero silent defaults are permitted. Fix legacy data before applying range constraint.', v_invalid_count;
  END IF;
END
$$;

-- 4. Backfill existing records using explicit Asia/Kolkata timezone conversion (strictly requiring valid source fields)
UPDATE public.bookings
SET 
  slot_start = COALESCE(
    slot_start, 
    (booking_date::text || ' ' || BTRIM(booking_time))::timestamp AT TIME ZONE 'Asia/Kolkata'
  ),
  slot_end = COALESCE(
    slot_end, 
    (booking_date::text || ' ' || BTRIM(booking_time))::timestamp AT TIME ZONE 'Asia/Kolkata' 
    + (duration_minutes || ' minutes')::interval
  )
WHERE slot_start IS NULL OR slot_end IS NULL;

-- 5. Strict validation: ensure every backfilled record has slot_end > slot_start
DO $$
DECLARE
  v_inverted_count INT;
BEGIN
  SELECT COUNT(*)
  INTO v_inverted_count
  FROM public.bookings
  WHERE slot_end <= slot_start;

  IF v_inverted_count > 0 THEN
    RAISE EXCEPTION 'Migration halted: Found % booking record(s) where slot_end is not strictly after slot_start.', v_inverted_count;
  END IF;
END
$$;

-- 6. Enforce NOT NULL constraints on slot boundaries
ALTER TABLE public.bookings
  ALTER COLUMN slot_start SET NOT NULL,
  ALTER COLUMN slot_end SET NOT NULL;

-- 7. Preflight check for existing overlaps before applying exclusion constraint
DO $$
DECLARE
  v_overlap_count INT;
BEGIN
  SELECT COUNT(*)
  INTO v_overlap_count
  FROM public.bookings b1
  JOIN public.bookings b2 ON b1.id <> b2.id
    AND b1.status IN ('confirmed', 'rescheduled')
    AND b2.status IN ('confirmed', 'rescheduled')
    AND tstzrange(b1.slot_start, b1.slot_end, '[)') && tstzrange(b2.slot_start, b2.slot_end, '[)');

  IF v_overlap_count > 0 THEN
    RAISE EXCEPTION 'Migration halted: Found % overlapping active bookings. Conflicting appointments must be resolved before applying exclusion constraint.', v_overlap_count;
  END IF;
END
$$;

-- 8. Drop legacy or existing constraint if present
ALTER TABLE public.bookings
  DROP CONSTRAINT IF EXISTS exclude_overlapping_consultation_slots;

-- 9. Create immutable GiST exclusion constraint supporting half-open intervals [)
-- Prevents exact start time collisions as well as partial/full overlapping durations across any dates (including cross-midnight).
ALTER TABLE public.bookings
  ADD CONSTRAINT exclude_overlapping_consultation_slots
  EXCLUDE USING gist (
    ('primary_consultation'::text) WITH =,
    tstzrange(slot_start, slot_end, '[)') WITH &&
  )
  WHERE (status IN ('confirmed', 'rescheduled'));

-- 10. Create supporting indexes for efficient range queries and dashboard filtering
CREATE INDEX IF NOT EXISTS idx_bookings_slot_range
  ON public.bookings USING gist (tstzrange(slot_start, slot_end, '[)'));

CREATE INDEX IF NOT EXISTS idx_bookings_status_date
  ON public.bookings (status, booking_date);

COMMIT;

/*
-- =============================================================================
-- ROLLBACK STRATEGY (For administrative reversion if required)
-- =============================================================================
BEGIN;
ALTER TABLE public.bookings DROP CONSTRAINT IF EXISTS exclude_overlapping_consultation_slots;
DROP INDEX IF EXISTS public.idx_bookings_slot_range;
DROP INDEX IF EXISTS public.idx_bookings_status_date;
ALTER TABLE public.bookings DROP COLUMN IF EXISTS slot_start, DROP COLUMN IF EXISTS slot_end;
COMMIT;
*/
