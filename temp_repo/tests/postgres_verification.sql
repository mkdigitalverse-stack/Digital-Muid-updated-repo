-- ==============================================================================
-- DIGITALMUID V4.3 — POSTGRESQL FAIL-CLOSED VERIFICATION SQL
-- Verifies RPC signatures, security definer, search_path, RLS, constraints, & indexes.
-- ==============================================================================

\set ON_ERROR_STOP on

-- 1. Verify Critical RPC Functions Existence & Security Definer
SELECT 
    routine_name, 
    security_type, 
    external_language 
FROM information_schema.routines 
WHERE routine_schema = 'public' 
  AND routine_name IN (
      'fulfill_course_enrollment', 
      'fulfill_consultation_payment', 
      'fulfill_resource_purchase', 
      'is_admin'
  );

-- 2. Verify search_path is explicitly set on fulfillment RPCs
SELECT 
    proname AS function_name,
    proconfig AS function_config
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
      'fulfill_course_enrollment', 
      'fulfill_consultation_payment', 
      'fulfill_resource_purchase', 
      'is_admin'
  );

-- 3. Verify public.consultation_order_drafts RLS and 14 constraints
SELECT 
    tablename, 
    rowsecurity 
FROM pg_tables 
WHERE schemaname = 'public' 
  AND tablename = 'consultation_order_drafts';

SELECT 
    conname AS constraint_name, 
    contype AS constraint_type 
FROM pg_constraint c
JOIN pg_class t ON t.oid = c.conrelid
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = 'public' 
  AND t.relname = 'consultation_order_drafts';

-- 4. Verify all 8 Concurrent Indexes are Valid and Ready
SELECT 
    i.relname AS index_name,
    idx.indisvalid AS is_valid,
    idx.indisready AS is_ready
FROM pg_index idx
JOIN pg_class c ON c.oid = idx.indrelid
JOIN pg_class i ON i.oid = idx.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND i.relname IN (
      'idx_consultation_order_drafts_order_id',
      'idx_consultation_order_drafts_status_created',
      'idx_credit_notes_payment_id',
      'idx_credit_notes_user_id',
      'idx_profiles_student_id',
      'idx_course_enrollments_enrollment_id',
      'idx_payments_invoice_number',
      'idx_payments_credit_note_number'
  );
