-- ==============================================================================
-- MIGRATION: 20261206000001_harden_admin_auth_and_security_definer_search_path.sql
-- DESCRIPTION:
--   1. Remediate mutable user_metadata / unconfirmed email privilege escalation
--      in public.is_admin().
--   2. Harden search_path = pg_catalog, pg_temp, full schema qualification,
--      explicit least-privilege EXECUTE grants (revoking PUBLIC), and postgres
--      ownership for non-payment SECURITY DEFINER functions.
--   3. Intentionally leaves all payment, invoice, credit-note, refund, and
--      fulfillment functions untouched.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- ==============================================================================
-- 1. HARDEN public.is_admin()
-- Authority model (fail-closed):
--   - Requires auth.role() = 'authenticated' and non-NULL auth.uid().
--   - Requires auth.jwt() to be a JSON object.
--   - Authority A: Server-controlled app_metadata.role = 'admin' (case/ws normalized).
--   - Authority B: Authorized founder/admin email allowlist ONLY when verified
--     against a confirmed auth.users record (email_confirmed_at IS NOT NULL).
--   - Strictly ignores user_metadata / raw_user_meta_data and top-level jwt.role.
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_role TEXT;
  v_uid UUID;
  v_jwt JSONB;
  v_app_metadata JSONB;
  v_app_role TEXT;
  v_jwt_email TEXT;
BEGIN
  v_role := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(auth.role(), ''), E' \t\n\r\f\v')), '');
  IF v_role IS DISTINCT FROM 'authenticated' THEN
    RETURN FALSE;
  END IF;

  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RETURN FALSE;
  END IF;

  v_jwt := auth.jwt();
  IF v_jwt IS NULL OR pg_catalog.jsonb_typeof(v_jwt) IS DISTINCT FROM 'object' THEN
    RETURN FALSE;
  END IF;

  -- Authority A: Server-controlled app_metadata.role = 'admin' (never user_metadata)
  v_app_metadata := v_jwt -> 'app_metadata';
  IF v_app_metadata IS NOT NULL AND pg_catalog.jsonb_typeof(v_app_metadata) = 'object' THEN
    v_app_role := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(v_app_metadata ->> 'role', ''), E' \t\n\r\f\v')), '');
    IF v_app_role = 'admin' THEN
      RETURN TRUE;
    END IF;
  END IF;

  -- Authority B: Existing founder/admin email allowlist ONLY when confirmed in auth.users
  v_jwt_email := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(v_jwt ->> 'email', ''), E' \t\n\r\f\v')), '');
  IF v_jwt_email IN ('mkdigitalverse@gmail.com', 'admin@digitalmuid.com') THEN
    IF EXISTS (
      SELECT 1
      FROM auth.users u
      WHERE u.id = v_uid
        AND u.email_confirmed_at IS NOT NULL
        AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''), E' \t\n\r\f\v')) = v_jwt_email
    ) THEN
      RETURN TRUE;
    END IF;
  END IF;

  RETURN FALSE;
EXCEPTION
  WHEN OTHERS THEN
    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_admin() TO anon, authenticated, service_role;

-- ==============================================================================
-- 2. HARDEN public.handle_new_user()
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.profiles (id, full_name, avatar_url)
  VALUES (
    NEW.id,
    COALESCE(
      NEW.raw_user_meta_data ->> 'full_name',
      NEW.raw_user_meta_data ->> 'name',
      pg_catalog.split_part(COALESCE(NEW.email, ''), '@', 1)
    ),
    COALESCE(NEW.raw_user_meta_data ->> 'avatar_url', '')
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handle_new_user() TO service_role;

-- ==============================================================================
-- 3. HARDEN public.increment_resource_downloads(UUID)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.increment_resource_downloads(resource_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE public.resources
  SET download_count = download_count + 1
  WHERE id = resource_id;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_resource_downloads(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.increment_resource_downloads(UUID) TO anon, authenticated, service_role;

-- ==============================================================================
-- 4. HARDEN public.get_course_lesson_playback(UUID, TEXT)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.get_course_lesson_playback(
  p_course_id UUID,
  p_lesson_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_media RECORD;
  v_is_enrolled BOOLEAN := false;
  v_is_admin BOOLEAN := false;
  v_user_id UUID := auth.uid();
  v_playback_token TEXT;
  v_playback_url TEXT;
BEGIN
  -- 1. Locate the lesson media record
  SELECT * INTO v_media
  FROM public.course_lesson_media
  WHERE course_id = p_course_id AND lesson_id = p_lesson_id;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'authorized', false,
      'error', 'Lesson media not found or not configured'
    );
  END IF;

  -- 2. Rule 1: Free Preview allows instant authorization
  IF v_media.is_preview = true THEN
    RETURN pg_catalog.jsonb_build_object(
      'authorized', true,
      'is_preview', true,
      'provider', v_media.provider,
      'asset_id', v_media.asset_id,
      'playback_type', 'preview',
      'expires_at', (pg_catalog.now() + interval '15 minutes')
    );
  END IF;

  -- 3. Check for Admin Privileges
  v_is_admin := public.is_admin();
  IF v_is_admin THEN
    RETURN pg_catalog.jsonb_build_object(
      'authorized', true,
      'is_admin', true,
      'provider', v_media.provider,
      'asset_id', v_media.asset_id,
      'playback_type', 'admin_preview',
      'expires_at', (pg_catalog.now() + interval '30 minutes')
    );
  END IF;

  -- 4. Check for Authenticated User
  IF v_user_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'authorized', false,
      'error', 'Authentication required for paid course lessons'
    );
  END IF;

  -- 5. Rule 3: Check Active Course Enrollment
  SELECT EXISTS (
    SELECT 1
    FROM public.course_enrollments
    WHERE user_id = v_user_id
      AND course_id = p_course_id
      AND status = 'active'
      AND (expires_at IS NULL OR expires_at > pg_catalog.now())
  ) INTO v_is_enrolled;

  IF v_is_enrolled THEN
    RETURN pg_catalog.jsonb_build_object(
      'authorized', true,
      'is_enrolled', true,
      'provider', v_media.provider,
      'asset_id', v_media.asset_id,
      'playback_type', 'enrolled_student',
      'expires_at', (pg_catalog.now() + interval '15 minutes')
    );
  END IF;

  -- 6. Rule 4: Not Authorized
  RETURN pg_catalog.jsonb_build_object(
    'authorized', false,
    'error', 'Active enrollment required to access this lesson'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_course_lesson_playback(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_course_lesson_playback(UUID, TEXT) TO anon, authenticated, service_role;

-- ==============================================================================
-- 5. HARDEN public.issue_student_certificate(UUID)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.issue_student_certificate(
  p_course_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_cert public.certificates%ROWTYPE;
  v_enrollment RECORD;
  v_course RECORD;
  v_total_lessons INT := 0;
  v_completed_lessons INT := 0;
  v_recipient_name TEXT;
  v_cert_number TEXT;
  v_verification_hash TEXT;
  v_is_admin BOOLEAN := false;
BEGIN
  -- 1. Authentication Check
  IF v_user_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'error', 'Authentication required to issue certificate.'
    );
  END IF;

  v_is_admin := public.is_admin();

  -- 2. Check for Pre-Existing Certificate (Idempotency)
  SELECT * INTO v_cert
  FROM public.certificates
  WHERE user_id = v_user_id AND course_id = p_course_id;

  IF FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'is_new', false,
      'certificate', pg_catalog.row_to_json(v_cert)
    );
  END IF;

  -- 3. Verify Course Existence
  SELECT * INTO v_course
  FROM public.courses
  WHERE id = p_course_id;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'error', 'Course not found.'
    );
  END IF;

  -- 4. Verify Active Enrollment (unless admin)
  IF NOT v_is_admin THEN
    SELECT * INTO v_enrollment
    FROM public.course_enrollments
    WHERE user_id = v_user_id
      AND course_id = p_course_id
      AND status = 'active'
      AND (expires_at IS NULL OR expires_at > pg_catalog.now());

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'error', 'An active course enrollment is required to earn an official certificate.'
      );
    END IF;
  END IF;

  -- 5. Calculate Total and Completed Lessons from courses.curriculum JSONB
  WITH course_lessons AS (
    SELECT
      COALESCE(
        NULLIF(l.lesson ->> 'id', ''),
        'lsn-' || m.mod_ord::text || '-' || l.lsn_ord::text
      ) AS lesson_id
    FROM pg_catalog.jsonb_array_elements(v_course.curriculum) WITH ORDINALITY AS m(module, mod_ord),
         pg_catalog.jsonb_array_elements(
           CASE
             WHEN pg_catalog.jsonb_typeof(m.module -> 'lessons') = 'array' THEN m.module -> 'lessons'
             ELSE '[]'::jsonb
           END
         ) WITH ORDINALITY AS l(lesson, lsn_ord)
  )
  SELECT
    COUNT(*),
    COUNT(*) FILTER (
      WHERE EXISTS (
        SELECT 1
        FROM public.lesson_progress lp
        WHERE lp.user_id = v_user_id
          AND lp.course_id = p_course_id
          AND lp.lesson_id = cl.lesson_id
          AND lp.completed = true
      )
    )
  INTO v_total_lessons, v_completed_lessons
  FROM course_lessons cl;

  IF v_total_lessons = 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'error', 'This course curriculum does not contain any lessons eligible for certification.'
    );
  END IF;

  -- 6. Enforce 100% Completion Requirement (unless admin)
  IF NOT v_is_admin AND v_completed_lessons < v_total_lessons THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'error', pg_catalog.format(
        'Course completion is at %s of %s lessons. Complete 100%% of curriculum to earn your certificate.',
        v_completed_lessons,
        v_total_lessons
      )
    );
  END IF;

  -- 7. Snapshot Recipient Name from Verified Profile / Auth Meta
  SELECT full_name INTO v_recipient_name
  FROM public.profiles
  WHERE id = v_user_id;

  IF v_recipient_name IS NULL OR pg_catalog.btrim(v_recipient_name) = '' THEN
    SELECT COALESCE(
      raw_user_meta_data ->> 'full_name',
      raw_user_meta_data ->> 'name',
      pg_catalog.split_part(email, '@', 1)
    ) INTO v_recipient_name
    FROM auth.users
    WHERE id = v_user_id;
  END IF;

  IF v_recipient_name IS NULL OR pg_catalog.btrim(v_recipient_name) = '' THEN
    v_recipient_name := 'Valued Student';
  END IF;

  -- 8. Generate Certificate Identifiers
  v_cert_number := 'DM-' || pg_catalog.to_char(pg_catalog.now(), 'YYYY') || '-' || pg_catalog.lpad(pg_catalog.floor(10000 + pg_catalog.random() * 90000)::TEXT, 5, '0');
  v_verification_hash := 'DMV-' || pg_catalog.upper(pg_catalog.substr(pg_catalog.md5(pg_catalog.gen_random_uuid()::TEXT || pg_catalog.now()::TEXT), 1, 12));

  -- 9. Insert Verified Certificate Record
  BEGIN
    INSERT INTO public.certificates (
      user_id,
      course_id,
      certificate_number,
      recipient_name,
      course_title,
      issued_at,
      verification_hash,
      metadata
    ) VALUES (
      v_user_id,
      p_course_id,
      v_cert_number,
      v_recipient_name,
      v_course.title,
      pg_catalog.now(),
      v_verification_hash,
      pg_catalog.jsonb_build_object(
        'instructorName', COALESCE(v_course.instructor, 'Digital Muid'),
        'completionDate', pg_catalog.now(),
        'totalLessons', v_total_lessons
      )
    )
    RETURNING * INTO v_cert;
  EXCEPTION
    WHEN unique_violation THEN
      SELECT * INTO v_cert
      FROM public.certificates
      WHERE user_id = v_user_id AND course_id = p_course_id;

      RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'is_new', false,
        'certificate', pg_catalog.row_to_json(v_cert)
      );
  END;

  -- 10. Idempotent In-App Notification
  BEGIN
    INSERT INTO public.notifications (
      user_id,
      title,
      message,
      type,
      link_url,
      is_read
    ) VALUES (
      v_user_id,
      'Official Certificate of Completion Issued!',
      pg_catalog.format(
        'Congratulations! You have completed all curriculum requirements for %s. Your official credential is now available.',
        v_course.title
      ),
      'success',
      '/my-courses?tab=certificates',
      false
    );
  EXCEPTION
    WHEN OTHERS THEN
      NULL;
  END;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'is_new', true,
    'certificate', pg_catalog.row_to_json(v_cert)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.issue_student_certificate(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.issue_student_certificate(UUID) TO authenticated, service_role;

-- ==============================================================================
-- 6. TIGHTEN NON-PAYMENT IDENTIFIER GENERATOR & TRIGGER FUNCTIONS TO pg_catalog, pg_temp
-- ==============================================================================
ALTER FUNCTION public.generate_student_id() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION public.generate_enrollment_id() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION public.trigger_set_student_id() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION public.trigger_set_enrollment_id() SET search_path = pg_catalog, pg_temp;

-- ==============================================================================
-- 7. EXPLICIT OWNERSHIP & POSTGRES EXECUTE GRANTS WHEN postgres ROLE EXISTS
-- ==============================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'postgres') THEN
    GRANT EXECUTE ON FUNCTION public.is_admin() TO postgres;
    GRANT EXECUTE ON FUNCTION public.handle_new_user() TO postgres;
    GRANT EXECUTE ON FUNCTION public.increment_resource_downloads(UUID) TO postgres;
    GRANT EXECUTE ON FUNCTION public.get_course_lesson_playback(UUID, TEXT) TO postgres;
    GRANT EXECUTE ON FUNCTION public.issue_student_certificate(UUID) TO postgres;

    ALTER FUNCTION public.is_admin() OWNER TO postgres;
    ALTER FUNCTION public.handle_new_user() OWNER TO postgres;
    ALTER FUNCTION public.increment_resource_downloads(UUID) OWNER TO postgres;
    ALTER FUNCTION public.get_course_lesson_playback(UUID, TEXT) OWNER TO postgres;
    ALTER FUNCTION public.issue_student_certificate(UUID) OWNER TO postgres;
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
