-- =============================================================================
-- DIGITALMUID V4.3 — PRODUCTION DATABASE READ-ONLY PREFLIGHT INSPECTION
-- Purpose: Fail-safe audit of PostgreSQL / Supabase catalog state prior to V4.3 release.
--
-- SAFETY CONSTITUTION:
--   - STRICTLY SELECT-ONLY (READ-ONLY).
--   - ZERO DDL (NO CREATE, NO ALTER, NO DROP).
--   - ZERO DML (NO INSERT, NO UPDATE, NO DELETE).
--   - ZERO DCL (NO GRANT, NO REVOKE).
--   - ZERO REGCLASS CASTS: No direct '...'::regclass casts on optional objects.
--     Uses safe LEFT JOINs against pg_class and pg_namespace so missing objects
--     report cleanly as 'MISSING' without aborting transaction or script.
--   - ZERO TEMPORARY TABLES OR USER-DEFINED FUNCTIONS.
--   - Dynamic ledger inspection with catalog and privilege guards to prevent permission aborts.
--   - Strict fail-closed checks against NULL catalog entries (never producing accidental PASS).
--   - Explicitly distinguishes NOT VERIFIED from PASS.
--   - Safe to execute on production Supabase via SQL Editor at any time.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- SECTION 1: REQUIRED EXTENSIONS (btree_gist)
-- -----------------------------------------------------------------------------
SELECT 
  'Extension: btree_gist' AS audit_item,
  CASE WHEN e.extname IS NOT NULL THEN 'PASS (INSTALLED)' ELSE 'MISSING' END AS status,
  COALESCE(e.extversion, 'NOT INSTALLED') AS installed_version
FROM (SELECT 'btree_gist' AS extname) AS exp
LEFT JOIN pg_extension e ON e.extname = exp.extname;

-- -----------------------------------------------------------------------------
-- SECTION 2: MIGRATION HISTORY RECONCILIATION (VERSIONS 1 TO 32)
-- -----------------------------------------------------------------------------
-- 2.1 Migration tracking table presence, schema and SELECT privilege check
SELECT 
  exp.tbl_name AS audit_item,
  CASE 
    WHEN t.oid IS NULL THEN 'NOT PRESENT'
    WHEN a.attname IS NULL THEN 'INVALID SCHEMA (MISSING EXPECTED COLUMN ' || exp.req_col || ')'
    WHEN NOT has_table_privilege(current_user, t.oid, 'SELECT') THEN 'PERMISSION DENIED (CURRENT USER LACKS SELECT PRIVILEGE)'
    ELSE 'PASS (SCHEMA & READ PRIVILEGE VERIFIED)'
  END AS status,
  exp.description AS details,
  COALESCE(a.attname, 'COLUMN NOT FOUND') AS verified_column,
  CASE WHEN t.oid IS NOT NULL THEN has_table_privilege(current_user, t.oid, 'SELECT')::text ELSE 'false' END AS can_select
FROM (
  VALUES
    ('public', '_migrations_ledger', 'filename', 'Custom repository migrations ledger table'),
    ('supabase_migrations', 'schema_migrations', 'version', 'Supabase CLI migration table')
) AS exp(schema_name, tbl_name, req_col, description)
LEFT JOIN pg_namespace n ON n.nspname = exp.schema_name
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = exp.tbl_name
LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = exp.req_col AND NOT a.attisdropped;

-- 2.2 Complete Migration History Reconciliation (Versions 1 to 32)
WITH ledger_meta AS (
  SELECT
    EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = '_migrations_ledger'
    ) AS has_raw_public_ledger,
    EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = 'public' AND c.relname = '_migrations_ledger' AND a.attname = 'filename' AND NOT a.attisdropped
    ) AS has_valid_public_column,
    EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = '_migrations_ledger'
        AND has_table_privilege(current_user, c.oid, 'SELECT')
    ) AS has_public_select_privilege,
    
    EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'supabase_migrations' AND c.relname = 'schema_migrations'
    ) AS has_raw_supabase_ledger,
    EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = 'supabase_migrations' AND c.relname = 'schema_migrations' AND a.attname = 'version' AND NOT a.attisdropped
    ) AS has_valid_supabase_column,
    EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'supabase_migrations' AND c.relname = 'schema_migrations'
        AND has_table_privilege(current_user, c.oid, 'SELECT')
    ) AS has_supabase_select_privilege
),
ledger_status AS (
  SELECT
    m.*,
    (m.has_raw_public_ledger AND m.has_valid_public_column AND m.has_public_select_privilege) AS can_read_public,
    (m.has_raw_supabase_ledger AND m.has_valid_supabase_column AND m.has_supabase_select_privilege) AS can_read_supabase
  FROM ledger_meta m
),
applied AS (
  SELECT 
    CASE 
      WHEN (SELECT can_read_public FROM ledger_status) THEN
        (xpath('//row/filename/text()', query_to_xml('SELECT filename FROM public._migrations_ledger', true, false, '')))::text[]
      ELSE ARRAY[]::text[]
    END AS ledger_files,
    CASE 
      WHEN (SELECT can_read_supabase FROM ledger_status) THEN
        (xpath('//row/version/text()', query_to_xml('SELECT version FROM supabase_migrations.schema_migrations', true, false, '')))::text[]
      ELSE ARRAY[]::text[]
    END AS supabase_versions
),
expected(order_num, filename, ver) AS (
  VALUES
    (1, '20260826000001_prevent_duplicate_active_bookings.sql', '20260826000001'),
    (2, '20260826000002_create_contact_messages_table.sql', '20260826000002'),
    (3, '20260828000001_create_articles_table.sql', '20260828000001'),
    (4, '20260830000001_create_videos_table.sql', '20260830000001'),
    (5, '20260830000002_create_resources_table.sql', '20260830000002'),
    (6, '20260830000003_create_frameworks_table.sql', '20260830000003'),
    (7, '20260831000001_create_framework_categories_table.sql', '20260831000001'),
    (8, '20260831000002_create_courses_table.sql', '20260831000002'),
    (9, '20260906000001_create_course_enrollments_and_lesson_media.sql', '20260906000001'),
    (10, '20260918000001_create_student_dashboard_foundation.sql', '20260918000001'),
    (11, '20260918000002_harden_is_admin_and_profile_trigger.sql', '20260918000002'),
    (12, '20260919000001_create_student_bookmarks_table.sql', '20260919000001'),
    (13, '20260919000002_create_certificates_table.sql', '20260919000002'),
    (14, '20260919000003_harden_certificate_issuance_rpc.sql', '20260919000003'),
    (15, '20260921000001_atomic_course_payment_fulfillment.sql', '20260921000001'),
    (16, '20260925000001_create_student_course_wishlist_table.sql', '20260925000001'),
    (17, '20260925000002_fulfill_course_enrollment_wishlist_removal.sql', '20260925000002'),
    (18, '20260926000001_create_consultation_products_table.sql', '20260926000001'),
    (19, '20261107000001_student_id_and_invoices.sql', '20261107000001'),
    (20, '20261107000002_concurrent_indexes.sql', '20261107000002'),
    (21, '20261116000001_harden_consultation_rpc_amount_validation.sql', '20261116000001'),
    (22, '20261116000002_harden_course_fulfillment_published_check.sql', '20261116000002'),
    (23, '20261116000003_atomic_resource_payment_fulfillment.sql', '20261116000003'),
    (24, '20261117000001_consultation_order_drafts.sql', '20261117000001'),
    (25, '20261129000001_crm_boost_sales_coupons_automations.sql', '20261129000001'),
    (26, '20261205000002_harden_refund_entitlement_revocation_and_coupon_rls.sql', '20261205000002'),
    (27, '20261206000001_harden_admin_auth_and_security_definer_search_path.sql', '20261206000001'),
    (28, '20261207000001_lock_down_bookings_client_writes.sql', '20261207000001'),
    (29, '20261207000002_create_email_logs_and_atomic_dispatch_lease.sql', '20261207000002'),
    (30, '20261208000001_consultation_gist_exclusion.sql', '20261208000001'),
    (31, '20261208000003_consultation_reservations_table.sql', '20261208000003'),
    (32, '20261208000004_consultation_concurrency_hardening.sql', '20261208000004')
)
SELECT 
  e.order_num,
  e.filename,
  CASE 
    -- Case 1: Both ledgers can be read
    WHEN s.can_read_public AND s.can_read_supabase THEN
      CASE
        WHEN e.filename = ANY(a.ledger_files) AND e.ver = ANY(a.supabase_versions) THEN 'PASS (RECORDED IN BOTH LEDGERS)'
        WHEN e.filename = ANY(a.ledger_files) THEN 'PASS (RECORDED IN _migrations_ledger)'
        WHEN e.ver = ANY(a.supabase_versions) THEN 'PASS (RECORDED IN schema_migrations)'
        ELSE 'GENUINELY UNAPPLIED (NOT FOUND IN EITHER LEDGER)'
      END

    -- Case 2: Only public ledger can be read
    WHEN s.can_read_public AND NOT s.can_read_supabase THEN
      CASE
        WHEN e.filename = ANY(a.ledger_files) THEN 'PASS (RECORDED IN _migrations_ledger)'
        WHEN s.has_raw_supabase_ledger AND NOT s.has_valid_supabase_column THEN 'NOT VERIFIED (NOT IN _migrations_ledger, AND schema_migrations LACKS version COLUMN)'
        WHEN s.has_raw_supabase_ledger AND NOT s.has_supabase_select_privilege THEN 'NOT VERIFIED (NOT IN _migrations_ledger, AND LACKS SELECT PERMISSION ON schema_migrations)'
        ELSE 'GENUINELY UNAPPLIED (NOT FOUND IN _migrations_ledger)'
      END

    -- Case 3: Only Supabase ledger can be read
    WHEN s.can_read_supabase AND NOT s.can_read_public THEN
      CASE
        WHEN e.ver = ANY(a.supabase_versions) THEN 'PASS (RECORDED IN schema_migrations)'
        WHEN s.has_raw_public_ledger AND NOT s.has_valid_public_column THEN 'NOT VERIFIED (NOT IN schema_migrations, AND _migrations_ledger LACKS filename COLUMN)'
        WHEN s.has_raw_public_ledger AND NOT s.has_public_select_privilege THEN 'NOT VERIFIED (NOT IN schema_migrations, AND LACKS SELECT PERMISSION ON _migrations_ledger)'
        ELSE 'GENUINELY UNAPPLIED (NOT FOUND IN schema_migrations)'
      END

    -- Case 4: Neither ledger can be read
    ELSE
      CASE
        WHEN NOT s.has_raw_public_ledger AND NOT s.has_raw_supabase_ledger THEN 'NOT VERIFIED (NO MIGRATION LEDGER PRESENT)'
        WHEN s.has_raw_public_ledger AND NOT s.has_valid_public_column THEN 'NOT VERIFIED (public._migrations_ledger LACKS filename COLUMN)'
        WHEN s.has_raw_public_ledger AND NOT s.has_public_select_privilege THEN 'NOT VERIFIED (LACKS SELECT PERMISSION ON public._migrations_ledger)'
        WHEN s.has_raw_supabase_ledger AND NOT s.has_valid_supabase_column THEN 'NOT VERIFIED (supabase_migrations.schema_migrations LACKS version COLUMN)'
        WHEN s.has_raw_supabase_ledger AND NOT s.has_supabase_select_privilege THEN 'NOT VERIFIED (LACKS SELECT PERMISSION ON supabase_migrations.schema_migrations)'
        ELSE 'NOT VERIFIED (MIGRATION LEDGERS UNREADABLE)'
      END
  END AS status,
  CASE 
    WHEN (s.can_read_public AND e.filename = ANY(a.ledger_files)) OR (s.can_read_supabase AND e.ver = ANY(a.supabase_versions)) THEN 'APPLIED'
    WHEN NOT s.can_read_public AND NOT s.can_read_supabase THEN 'UNVERIFIABLE'
    WHEN (s.can_read_public AND NOT s.can_read_supabase AND s.has_raw_supabase_ledger) OR (s.can_read_supabase AND NOT s.can_read_public AND s.has_raw_public_ledger) THEN 'UNVERIFIABLE'
    ELSE 'PENDING'
  END AS execution_state
FROM expected e, applied a, ledger_status s
ORDER BY e.order_num;

-- -----------------------------------------------------------------------------
-- SECTION 3: MIGRATION 26 AUDIT (Refund Entitlements & Coupons RLS)
-- -----------------------------------------------------------------------------
-- 3.1 Migration 26 item tracking columns on payments
SELECT 
  'Migration 26: payments.' || exp.col || ' Column' AS audit_item,
  CASE 
    WHEN t.oid IS NULL THEN 'MISSING (TABLE payments DOES NOT EXIST)'
    WHEN a.attname IS NOT NULL THEN 'PASS (PRESENT)' 
    ELSE 'MISSING (COLUMN ' || exp.col || ' NOT FOUND)' 
  END AS status,
  COALESCE(format_type(a.atttypid, a.atttypmod), 'NOT PRESENT') AS data_type,
  'Migration 26 adds item_type & item_id to payments for item-level refund tracking' AS rationale
FROM (
  VALUES 
    ('item_type'),
    ('item_id')
) AS exp(col)
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = 'payments'
LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = exp.col AND NOT a.attisdropped;

-- 3.2 Credit notes refund_id column (authoritative refund tracking relation)
SELECT 
  'credit_notes.refund_id Column' AS audit_item,
  CASE 
    WHEN t.oid IS NULL THEN 'MISSING (TABLE credit_notes DOES NOT EXIST)'
    WHEN a.attname IS NULL THEN 'MISSING (COLUMN refund_id NOT FOUND)'
    WHEN format_type(a.atttypid, a.atttypmod) <> 'text' THEN 'FAIL: DATA TYPE IS NOT TEXT (' || format_type(a.atttypid, a.atttypmod) || ')'
    WHEN a.attnotnull IS NOT TRUE THEN 'FAIL: NOT NULL CONSTRAINT MISSING (NULLABLE)'
    ELSE 'PASS (TEXT NOT NULL VERIFIED)' 
  END AS status,
  COALESCE(format_type(a.atttypid, a.atttypmod), 'NOT PRESENT') AS data_type,
  COALESCE(a.attnotnull::text, 'false') AS is_not_null,
  'Refunds are tracked 1:N per payment via credit_notes.refund_id (NOT payments.refund_id)' AS rationale
FROM (SELECT 'credit_notes' AS tbl, 'refund_id' AS col) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = exp.tbl
LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = exp.col AND NOT a.attisdropped;

-- 3.3 Credit notes refund_id unique index verification (Strict Fail-Closed)
SELECT 
  'credit_notes unique index on refund_id' AS audit_item,
  CASE 
    WHEN n.oid IS NULL THEN 'FAIL: SCHEMA public DOES NOT EXIST'
    WHEN t.oid IS NULL THEN 'FAIL: TABLE credit_notes DOES NOT EXIST'
    WHEN a.attnum IS NULL THEN 'FAIL: COLUMN refund_id DOES NOT EXIST ON TABLE credit_notes'
    WHEN c.oid IS NULL THEN 'FAIL: INDEX idx_credit_notes_refund_id NOT FOUND IN SCHEMA public'
    WHEN i.indexrelid IS NULL THEN 'FAIL: INDEX CATALOG ENTRY MISSING'
    WHEN i.indrelid <> t.oid THEN 'FAIL: INDEX DOES NOT BELONG TO TABLE credit_notes'
    WHEN c.relnamespace <> n.oid THEN 'FAIL: INDEX DOES NOT BELONG TO SCHEMA public'
    WHEN i.indisunique IS NOT TRUE THEN 'FAIL: INDEX NOT UNIQUE'
    WHEN i.indisvalid IS NOT TRUE THEN 'FAIL: INDEX IS INVALID (indisvalid=false)'
    WHEN i.indnatts <> 1 THEN 'FAIL: INDEX DOES NOT HAVE EXACTLY 1 COLUMN'
    WHEN i.indkey[0] <> a.attnum THEN 'FAIL: INDEX DOES NOT TARGET refund_id EXCLUSIVELY'
    WHEN i.indpred IS NULL THEN 'FAIL: INDEX LACKS EXPECTED PARTIAL PREDICATE'
    ELSE 'PASS (UNIQUE VALID INDEX ON credit_notes.refund_id IN public VERIFIED)'
  END AS status,
  COALESCE(c.relname, 'NOT FOUND') AS index_name,
  COALESCE(i.indisunique::text, 'false') AS is_unique,
  COALESCE(i.indisvalid::text, 'false') AS is_valid,
  COALESCE(pg_get_indexdef(c.oid), 'NOT PRESENT') AS index_definition
FROM (SELECT 'credit_notes' AS tbl, 'refund_id' AS col, 'idx_credit_notes_refund_id' AS idx_name) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = exp.tbl
LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = exp.col AND NOT a.attisdropped
LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = exp.idx_name
LEFT JOIN pg_index i ON i.indexrelid = c.oid AND i.indrelid = t.oid;

-- 3.4 Credit notes table & RLS status
SELECT 
  'Migration 26: credit_notes Table' AS audit_item,
  CASE 
    WHEN t.relname IS NULL THEN 'MISSING (TABLE credit_notes DOES NOT EXIST)'
    WHEN t.relrowsecurity IS TRUE THEN 'PASS (TABLE PRESENT & RLS ENABLED)'
    ELSE 'FAIL (TABLE PRESENT BUT RLS DISABLED)'
  END AS status,
  COALESCE(t.relrowsecurity::text, 'NOT PRESENT') AS rls_enabled
FROM (SELECT 'credit_notes' AS tbl) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = exp.tbl;

-- 3.5 Credit notes RLS policies and definitions (Strict Fail-Closed polroles & expressions)
SELECT 
  'Migration 26: credit_notes RLS Policy (' || exp.policy_name || ')' AS audit_item,
  CASE 
    WHEN t.oid IS NULL THEN 'FAIL: TABLE credit_notes DOES NOT EXIST'
    WHEN t.relrowsecurity IS NOT TRUE THEN 'FAIL: RLS NOT ENABLED ON credit_notes'
    WHEN p.polname IS NULL THEN 'FAIL: POLICY NOT FOUND'
    WHEN p.polcmd::text <> exp.expected_cmd THEN 'FAIL: COMMAND MISMATCH (EXPECTED ' || exp.expected_cmd || ', GOT ' || COALESCE(p.polcmd::text, 'NULL') || ')'
    WHEN p.polroles IS NULL OR p.polroles <> exp.expected_roles THEN 'FAIL: ROLES MISMATCH (EXPECTED ' || exp.expected_roles::text || ', GOT ' || COALESCE(p.polroles::text, 'NULL') || ')'
    WHEN p.polqual IS NULL OR pg_get_expr(p.polqual, p.polrelid) IS NULL THEN 'FAIL: MISSING OR NULL USING EXPRESSION'
    WHEN pg_get_expr(p.polqual, p.polrelid) NOT LIKE exp.using_pattern THEN 'FAIL: USING EXPR MISMATCH'
    WHEN exp.check_pattern IS NOT NULL AND (p.polwithcheck IS NULL OR pg_get_expr(p.polwithcheck, p.polrelid) IS NULL OR pg_get_expr(p.polwithcheck, p.polrelid) NOT LIKE exp.check_pattern) THEN 'FAIL: WITH CHECK EXPR MISMATCH OR NULL'
    WHEN exp.check_pattern IS NULL AND p.polwithcheck IS NOT NULL THEN 'FAIL: UNEXPECTED WITH CHECK EXPR PRESENT'
    ELSE 'PASS (POLICY COMMAND, EXACT ROLES, USING & WITH CHECK VERIFIED)'
  END AS status,
  COALESCE(p.polcmd::text, 'N/A') AS command,
  COALESCE(p.polroles::text, 'N/A') AS roles,
  COALESCE(pg_get_expr(p.polqual, p.polrelid), 'N/A') AS using_expression,
  COALESCE(pg_get_expr(p.polwithcheck, p.polrelid), 'N/A') AS with_check_expression
FROM (
  VALUES 
    (
      'Users can view their own credit notes', 
      'r', 
      ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'authenticated') -- 17150 approx
      ], 
      '%auth.uid()%user_id%', 
      NULL::text
    ),
    (
      'Service role full access on credit notes', 
      '*', 
      ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'service_role') -- 17151 approx
      ], 
      'true', 
      'true'
    )
) AS exp(policy_name, expected_cmd, expected_roles, using_pattern, check_pattern)
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = 'credit_notes'
LEFT JOIN pg_policy p ON p.polrelid = t.oid AND p.polname = exp.policy_name;

-- 3.6 Coupons RLS policies and definitions (Strict Fail-Closed polroles & expressions)
SELECT 
  'Migration 26: coupons RLS Policy (' || exp.policy_name || ')' AS audit_item,
  CASE 
    WHEN t.oid IS NULL THEN 'FAIL: TABLE coupons DOES NOT EXIST'
    WHEN t.relrowsecurity IS NOT TRUE THEN 'FAIL: RLS NOT ENABLED ON coupons'
    WHEN p.polname IS NULL THEN 'FAIL: POLICY NOT FOUND'
    WHEN p.polcmd::text <> exp.expected_cmd THEN 'FAIL: COMMAND MISMATCH (EXPECTED ' || exp.expected_cmd || ', GOT ' || COALESCE(p.polcmd::text, 'NULL') || ')'
    WHEN p.polroles IS NULL OR p.polroles <> exp.expected_roles THEN 'FAIL: ROLES MISMATCH (EXPECTED ' || exp.expected_roles::text || ', GOT ' || COALESCE(p.polroles::text, 'NULL') || ')'
    WHEN p.polqual IS NULL OR pg_get_expr(p.polqual, p.polrelid) IS NULL THEN 'FAIL: MISSING OR NULL USING EXPRESSION'
    WHEN pg_get_expr(p.polqual, p.polrelid) NOT LIKE exp.using_pattern THEN 'FAIL: USING EXPR MISMATCH'
    WHEN exp.check_pattern IS NOT NULL AND (p.polwithcheck IS NULL OR pg_get_expr(p.polwithcheck, p.polrelid) IS NULL OR pg_get_expr(p.polwithcheck, p.polrelid) NOT LIKE exp.check_pattern) THEN 'FAIL: WITH CHECK EXPR MISMATCH OR NULL'
    WHEN exp.check_pattern IS NULL AND p.polwithcheck IS NOT NULL THEN 'FAIL: UNEXPECTED WITH CHECK EXPR PRESENT'
    ELSE 'PASS (POLICY COMMAND, EXACT ROLES, USING & WITH CHECK VERIFIED)'
  END AS status,
  COALESCE(p.polcmd::text, 'N/A') AS command,
  COALESCE(p.polroles::text, 'N/A') AS roles,
  COALESCE(pg_get_expr(p.polqual, p.polrelid), 'N/A') AS using_expression,
  COALESCE(pg_get_expr(p.polwithcheck, p.polrelid), 'N/A') AS with_check_expression
FROM (
  VALUES 
    (
      'Public Read Active Coupons', 
      'r', 
      ARRAY[0::oid], -- PUBLIC role OID 0
      '%status = ''active''%', 
      NULL::text
    ),
    (
      'Admin All Coupons', 
      '*', 
      ARRAY[0::oid], -- PUBLIC role OID 0
      '%is_admin()%', 
      '%is_admin()%'
    )
) AS exp(policy_name, expected_cmd, expected_roles, using_pattern, check_pattern)
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = 'coupons'
LEFT JOIN pg_policy p ON p.polrelid = t.oid AND p.polname = exp.policy_name;

-- 3.7 Coupon redemptions RLS policies and definitions (Strict Fail-Closed polroles & expressions)
SELECT 
  'Migration 26: coupon_redemptions RLS Policy (' || exp.policy_name || ')' AS audit_item,
  CASE 
    WHEN t.oid IS NULL THEN 'FAIL: TABLE coupon_redemptions DOES NOT EXIST'
    WHEN t.relrowsecurity IS NOT TRUE THEN 'FAIL: RLS NOT ENABLED ON coupon_redemptions'
    WHEN p.polname IS NULL THEN 'FAIL: POLICY NOT FOUND'
    WHEN p.polcmd::text <> exp.expected_cmd THEN 'FAIL: COMMAND MISMATCH (EXPECTED ' || exp.expected_cmd || ', GOT ' || COALESCE(p.polcmd::text, 'NULL') || ')'
    WHEN p.polroles IS NULL OR p.polroles <> exp.expected_roles THEN 'FAIL: ROLES MISMATCH (EXPECTED ' || exp.expected_roles::text || ', GOT ' || COALESCE(p.polroles::text, 'NULL') || ')'
    WHEN p.polqual IS NULL OR pg_get_expr(p.polqual, p.polrelid) IS NULL THEN 'FAIL: MISSING OR NULL USING EXPRESSION'
    WHEN pg_get_expr(p.polqual, p.polrelid) NOT LIKE exp.using_pattern THEN 'FAIL: USING EXPR MISMATCH'
    WHEN exp.check_pattern IS NOT NULL AND (p.polwithcheck IS NULL OR pg_get_expr(p.polwithcheck, p.polrelid) IS NULL OR pg_get_expr(p.polwithcheck, p.polrelid) NOT LIKE exp.check_pattern) THEN 'FAIL: WITH CHECK EXPR MISMATCH OR NULL'
    WHEN exp.check_pattern IS NULL AND p.polwithcheck IS NOT NULL THEN 'FAIL: UNEXPECTED WITH CHECK EXPR PRESENT'
    ELSE 'PASS (POLICY COMMAND, EXACT ROLES, USING & WITH CHECK VERIFIED)'
  END AS status,
  COALESCE(p.polcmd::text, 'N/A') AS command,
  COALESCE(p.polroles::text, 'N/A') AS roles,
  COALESCE(pg_get_expr(p.polqual, p.polrelid), 'N/A') AS using_expression,
  COALESCE(pg_get_expr(p.polwithcheck, p.polrelid), 'N/A') AS with_check_expression
FROM (
  VALUES 
    (
      'Users Read Own Redemptions', 
      'r', 
      ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'authenticated')], 
      '%auth.uid()%user_id%', 
      NULL::text
    ),
    (
      'Admin All Redemptions', 
      '*', 
      ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'authenticated')], 
      '%is_admin()%', 
      '%is_admin()%'
    )
) AS exp(policy_name, expected_cmd, expected_roles, using_pattern, check_pattern)
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = 'coupon_redemptions'
LEFT JOIN pg_policy p ON p.polrelid = t.oid AND p.polname = exp.policy_name;

-- -----------------------------------------------------------------------------
-- SECTION 4: MIGRATION 27 AUDIT (Security-Definer Search Path & Admin Auth)
-- -----------------------------------------------------------------------------
SELECT 
  'Migration 27: Function ' || exp.func_name AS audit_item,
  CASE 
    WHEN p.oid IS NULL THEN 'MISSING (EXACT SIGNATURE NOT FOUND)'
    WHEN p.prosecdef IS NOT TRUE THEN 'FAIL: NOT SECURITY DEFINER'
    WHEN p.proconfig IS NULL OR NOT (p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']) THEN 'FAIL: UNHARDENED SEARCH PATH'
    ELSE 'PASS (HARDENED SECURITY DEFINER)'
  END AS status,
  CASE 
    WHEN p.oid IS NULL THEN 'NOT PRESENT'
    WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      CASE WHEN has_function_privilege('service_role', p.oid, 'EXECUTE') THEN 'PASS (SERVICE_ROLE_GRANTED)' ELSE 'FAIL: SERVICE_ROLE LACKS EXECUTE' END
    ELSE 'NOT VERIFIED (ROLE service_role NOT IN DB)'
  END AS service_role_execution,
  COALESCE(array_to_string(p.proconfig, ', '), 'DEFAULT') AS active_search_path,
  exp.identity_args AS expected_arguments,
  COALESCE(pg_get_function_identity_arguments(p.oid), 'NOT PRESENT') AS actual_arguments
FROM (
  VALUES 
    ('is_admin', '', 'Security definer auth check (no args)'),
    ('handle_new_user', '', 'Trigger function for new user profile'),
    ('increment_resource_downloads', 'resource_id uuid', 'Resource download counter increment'),
    ('get_course_lesson_playback', 'p_course_id uuid, p_lesson_id text', 'Lesson playback media verification'),
    ('issue_student_certificate', 'p_course_id uuid', 'Certificate issuance RPC')
) AS exp(func_name, identity_args, description)
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_proc p ON p.pronamespace = n.oid 
  AND p.proname = exp.func_name 
  AND pg_get_function_identity_arguments(p.oid) = exp.identity_args;

-- -----------------------------------------------------------------------------
-- SECTION 5: MIGRATION 28 AUDIT (Bookings Client-Write Lockdown & RLS)
-- -----------------------------------------------------------------------------
-- 5.1 Client-side direct write privileges (anon and authenticated must have NO write grants)
-- Uses has_table_privilege to evaluate effective privileges, including PUBLIC grants.
SELECT 
  'Migration 28: bookings Client Write Privileges (' || exp.grantee || ' ' || exp.privilege_type || ')' AS audit_item,
  exp.grantee,
  exp.privilege_type,
  CASE 
    WHEN t.oid IS NULL THEN 'MISSING (TABLE bookings DOES NOT EXIST)'
    WHEN r.oid IS NULL THEN 'NOT VERIFIED (ROLE ' || exp.grantee || ' NOT IN DB)'
    WHEN has_table_privilege(r.rolname, t.oid, exp.privilege_type) THEN 'FAIL: CLIENT WRITE PRIVILEGE PERMITTED (EFFECTIVE GRANT PRESENT)'
    ELSE 'PASS (NO CLIENT WRITE PRIVILEGE)'
  END AS status
FROM (
  VALUES 
    ('anon', 'INSERT'),
    ('anon', 'UPDATE'),
    ('anon', 'DELETE'),
    ('authenticated', 'INSERT'),
    ('authenticated', 'UPDATE'),
    ('authenticated', 'DELETE')
) AS exp(grantee, privilege_type)
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = 'bookings'
LEFT JOIN pg_roles r ON r.rolname = exp.grantee;

-- 5.2 Bookings table and RLS status
SELECT 
  'Migration 28: bookings Row Level Security' AS audit_item,
  CASE 
    WHEN t.relname IS NULL THEN 'MISSING (TABLE bookings DOES NOT EXIST)'
    WHEN t.relrowsecurity IS TRUE THEN 'PASS (RLS_ENABLED)'
    ELSE 'FAIL (RLS_DISABLED)'
  END AS status,
  COALESCE(t.relrowsecurity::text, 'NOT PRESENT') AS rls_enabled
FROM (SELECT 'bookings' AS tbl) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = exp.tbl;

-- 5.3 Bookings RLS policies and definitions (Strict Fail-Closed polroles & expressions)
SELECT 
  'Migration 28: bookings RLS Policy (' || exp.policy_name || ')' AS audit_item,
  CASE 
    WHEN t.oid IS NULL THEN 'FAIL: TABLE bookings DOES NOT EXIST'
    WHEN t.relrowsecurity IS NOT TRUE THEN 'FAIL: RLS NOT ENABLED ON bookings'
    WHEN p.polname IS NULL THEN 'FAIL: POLICY NOT FOUND'
    WHEN p.polcmd::text <> exp.expected_cmd THEN 'FAIL: COMMAND MISMATCH (EXPECTED ' || exp.expected_cmd || ', GOT ' || COALESCE(p.polcmd::text, 'NULL') || ')'
    WHEN p.polroles IS NULL OR p.polroles <> exp.expected_roles THEN 'FAIL: ROLES MISMATCH (EXPECTED ' || exp.expected_roles::text || ', GOT ' || COALESCE(p.polroles::text, 'NULL') || ')'
    WHEN p.polqual IS NULL OR pg_get_expr(p.polqual, p.polrelid) IS NULL THEN 'FAIL: MISSING OR NULL USING EXPRESSION'
    WHEN pg_get_expr(p.polqual, p.polrelid) NOT LIKE exp.using_pattern THEN 'FAIL: USING EXPR MISMATCH'
    WHEN exp.check_pattern IS NOT NULL AND (p.polwithcheck IS NULL OR pg_get_expr(p.polwithcheck, p.polrelid) IS NULL OR pg_get_expr(p.polwithcheck, p.polrelid) NOT LIKE exp.check_pattern) THEN 'FAIL: WITH CHECK EXPR MISMATCH OR NULL'
    WHEN exp.check_pattern IS NULL AND p.polwithcheck IS NOT NULL THEN 'FAIL: UNEXPECTED WITH CHECK EXPR PRESENT'
    ELSE 'PASS (POLICY COMMAND, EXACT ROLES, USING & WITH CHECK VERIFIED)'
  END AS status,
  COALESCE(p.polcmd::text, 'N/A') AS command,
  COALESCE(p.polroles::text, 'N/A') AS roles,
  COALESCE(pg_get_expr(p.polqual, p.polrelid), 'N/A') AS using_expression,
  COALESCE(pg_get_expr(p.polwithcheck, p.polrelid), 'N/A') AS with_check_expression
FROM (
  VALUES 
    (
      'Users can view own bookings', 
      'r', 
      ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'authenticated')], 
      '%auth.uid()%user_id%', 
      NULL::text
    ),
    (
      'Admin All Bookings', 
      '*', 
      ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'authenticated')], 
      '%is_admin()%', 
      '%is_admin()%'
    )
) AS exp(policy_name, expected_cmd, expected_roles, using_pattern, check_pattern)
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = 'bookings'
LEFT JOIN pg_policy p ON p.polrelid = t.oid AND p.polname = exp.policy_name;

-- -----------------------------------------------------------------------------
-- SECTION 6: MIGRATION 29 AUDIT (Email Logs Table & Atomic Lease RPC)
-- -----------------------------------------------------------------------------
-- 6.1 Email logs table and RLS
SELECT 
  'Migration 29: email_logs Table' AS audit_item,
  CASE 
    WHEN t.relname IS NULL THEN 'MISSING (TABLE email_logs DOES NOT EXIST)'
    WHEN t.relrowsecurity IS TRUE THEN 'PASS (TABLE PRESENT & RLS ENABLED)'
    ELSE 'FAIL (TABLE PRESENT BUT RLS DISABLED)'
  END AS status,
  COALESCE(t.relrowsecurity::text, 'NOT PRESENT') AS rls_enabled
FROM (SELECT 'email_logs' AS tbl) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = exp.tbl;

-- 6.2 Email logs unique constraint (payment_id, template_type)
SELECT 
  'Migration 29: email_logs Unique Constraint' AS audit_item,
  exp.conname,
  CASE 
    WHEN t.oid IS NULL THEN 'MISSING (TABLE email_logs DOES NOT EXIST)'
    WHEN c.conname IS NULL THEN 'MISSING (CONSTRAINT NOT FOUND)'
    WHEN c.contype = 'u' AND pg_get_constraintdef(c.oid) LIKE '%UNIQUE (payment_id, template_type)%' THEN 'PASS (UNIQUE_DEFINITION_VERIFIED)'
    ELSE 'FAIL (CONSTRAINT DEFINITION MISMATCH)'
  END AS status,
  COALESCE(pg_get_constraintdef(c.oid), 'NOT PRESENT') AS definition
FROM (SELECT 'email_logs' AS tbl, 'uq_email_logs_payment_template' AS conname) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = exp.tbl
LEFT JOIN pg_constraint c ON c.conrelid = t.oid AND c.conname = exp.conname;

-- 6.3 claim_email_dispatch_lease RPC joined on exact identity signature
SELECT 
  'Migration 29: claim_email_dispatch_lease RPC' AS audit_item,
  CASE 
    WHEN p.oid IS NULL THEN 'MISSING (EXACT SIGNATURE NOT FOUND)'
    WHEN p.prosecdef IS NOT TRUE THEN 'FAIL: NOT SECURITY DEFINER'
    WHEN p.proconfig IS NULL OR NOT (p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']) THEN 'FAIL: UNHARDENED SEARCH PATH'
    ELSE 'PASS (SIGNATURE_AND_SECURITY_VERIFIED)'
  END AS status,
  CASE 
    WHEN p.oid IS NULL THEN 'NOT PRESENT'
    WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      CASE WHEN has_function_privilege('service_role', p.oid, 'EXECUTE') THEN 'PASS (SERVICE_ROLE_GRANTED)' ELSE 'FAIL: SERVICE_ROLE LACKS EXECUTE' END
    ELSE 'NOT VERIFIED (ROLE service_role NOT IN DB)'
  END AS service_role_execution,
  COALESCE(pg_get_function_identity_arguments(p.oid), 'NOT PRESENT') AS arguments
FROM (
  SELECT 
    'claim_email_dispatch_lease' AS proname,
    'p_payment_id text, p_template_type text, p_recipient_email text, p_order_id text, p_claim_token text, p_lease_seconds integer' AS identity_args
) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_proc p ON p.pronamespace = n.oid 
  AND p.proname = exp.proname 
  AND pg_get_function_identity_arguments(p.oid) = exp.identity_args;

-- -----------------------------------------------------------------------------
-- SECTION 7: MIGRATION 30 AUDIT (Bookings Slot Columns & GiST Exclusion)
-- -----------------------------------------------------------------------------
-- 7.1 Bookings slot_start and slot_end columns
SELECT 
  exp.col AS audit_column,
  CASE 
    WHEN t.oid IS NULL THEN 'MISSING (TABLE bookings DOES NOT EXIST)'
    WHEN a.attname IS NULL THEN 'MISSING (COLUMN NOT FOUND)'
    WHEN a.attnotnull IS NOT TRUE THEN 'FAIL: NOT NULL CONSTRAINT MISSING'
    WHEN format_type(a.atttypid, a.atttypmod) != 'timestamp with time zone' THEN 'FAIL: INVALID DATA TYPE'
    ELSE 'PASS (TIMESTAMPTZ NOT NULL)'
  END AS status,
  COALESCE(format_type(a.atttypid, a.atttypmod), 'NOT PRESENT') AS data_type,
  COALESCE(a.attnotnull::text, 'false') AS is_not_null
FROM (
  VALUES 
    ('slot_start'),
    ('slot_end')
) AS exp(col)
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = 'bookings'
LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = exp.col AND NOT a.attisdropped;

-- 7.2 Bookings GiST exclusion constraint
SELECT 
  'Migration 30: exclude_overlapping_consultation_slots' AS audit_item,
  CASE 
    WHEN t.oid IS NULL THEN 'MISSING (TABLE bookings DOES NOT EXIST)'
    WHEN c.conname IS NULL THEN 'MISSING (CONSTRAINT NOT FOUND)'
    WHEN c.contype != 'x' THEN 'FAIL: NOT EXCLUSION CONSTRAINT'
    WHEN pg_get_constraintdef(c.oid) LIKE '%EXCLUDE USING gist%' 
     AND pg_get_constraintdef(c.oid) LIKE '%tstzrange(slot_start, slot_end%' 
     THEN 'PASS (EXCLUSION_GIST_DEFINITION_VERIFIED)'
    ELSE 'FAIL: CONSTRAINT DEFINITION MISMATCH'
  END AS status,
  COALESCE(pg_get_constraintdef(c.oid), 'NOT PRESENT') AS actual_definition
FROM (SELECT 'bookings' AS tbl, 'exclude_overlapping_consultation_slots' AS conname) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = exp.tbl
LEFT JOIN pg_constraint c ON c.conrelid = t.oid AND c.conname = exp.conname;

-- -----------------------------------------------------------------------------
-- SECTION 8: MIGRATION 31 AUDIT (Consultation Reservations Table & Exclusion)
-- -----------------------------------------------------------------------------
-- 8.1 Consultation reservations table and RLS
SELECT 
  'Migration 31: consultation_reservations Table' AS audit_item,
  CASE 
    WHEN t.relname IS NULL THEN 'MISSING (TABLE DOES NOT EXIST)'
    WHEN t.relrowsecurity IS TRUE THEN 'PASS (TABLE PRESENT & RLS ENABLED)'
    ELSE 'FAIL (TABLE PRESENT BUT RLS DISABLED)'
  END AS status,
  COALESCE(t.relrowsecurity::text, 'NOT PRESENT') AS rls_enabled
FROM (SELECT 'consultation_reservations' AS tbl) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = exp.tbl;

-- 8.2 Consultation reservations constraints
SELECT 
  'Migration 31: Constraint ' || exp.conname AS audit_item,
  CASE 
    WHEN t.oid IS NULL THEN 'MISSING (TABLE consultation_reservations DOES NOT EXIST)'
    WHEN c.conname IS NULL THEN 'MISSING (CONSTRAINT NOT FOUND)'
    WHEN exp.expected_type = 'x' AND c.contype = 'x' AND pg_get_constraintdef(c.oid) LIKE '%EXCLUDE USING gist%' THEN 'PASS (EXCLUSION_GIST_DEFINITION_VERIFIED)'
    WHEN exp.expected_type = 'u' AND c.contype = 'u' AND pg_get_constraintdef(c.oid) LIKE '%UNIQUE (order_id)%' THEN 'PASS (UNIQUE_DEFINITION_VERIFIED)'
    ELSE 'FAIL: CONSTRAINT DEFINITION MISMATCH'
  END AS status,
  COALESCE(pg_get_constraintdef(c.oid), 'NOT PRESENT') AS actual_definition
FROM (
  VALUES 
    ('exclude_overlapping_reservations', 'x'),
    ('consultation_reservations_order_id_key', 'u')
) AS exp(conname, expected_type)
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = 'consultation_reservations'
LEFT JOIN pg_constraint c ON c.conrelid = t.oid AND c.conname = exp.conname;

-- 8.3 acquire_consultation_reservation RPC joined on exact identity signature
SELECT 
  'Migration 31: acquire_consultation_reservation RPC' AS audit_item,
  CASE 
    WHEN p.oid IS NULL THEN 'MISSING (EXACT SIGNATURE NOT FOUND)'
    WHEN p.prosecdef IS NOT TRUE THEN 'FAIL: NOT SECURITY DEFINER'
    WHEN p.proconfig IS NULL OR NOT (p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']) THEN 'FAIL: UNHARDENED SEARCH PATH'
    ELSE 'PASS (SIGNATURE_AND_SECURITY_VERIFIED)'
  END AS status,
  CASE 
    WHEN p.oid IS NULL THEN 'NOT PRESENT'
    WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      CASE WHEN has_function_privilege('service_role', p.oid, 'EXECUTE') THEN 'PASS (SERVICE_ROLE_GRANTED)' ELSE 'FAIL: SERVICE_ROLE LACKS EXECUTE' END
    ELSE 'NOT VERIFIED (ROLE service_role NOT IN DB)'
  END AS service_role_execution,
  COALESCE(pg_get_function_identity_arguments(p.oid), 'NOT PRESENT') AS arguments
FROM (
  SELECT 
    'acquire_consultation_reservation' AS proname,
    'p_order_id text, p_consultation_id text, p_slot_start timestamp with time zone, p_slot_end timestamp with time zone, p_ttl_seconds integer' AS identity_args
) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_proc p ON p.pronamespace = n.oid 
  AND p.proname = exp.proname 
  AND pg_get_function_identity_arguments(p.oid) = exp.identity_args;

-- -----------------------------------------------------------------------------
-- SECTION 9: MIGRATION 32 AUDIT (Consultation Concurrency Hardening)
-- -----------------------------------------------------------------------------
-- 9.1 fulfill_consultation_payment exact 7-argument signature
SELECT 
  'Migration 32: fulfill_consultation_payment Signature' AS audit_item,
  CASE 
    WHEN p.oid IS NULL THEN 'MISSING (EXACT SIGNATURE NOT FOUND)'
    WHEN p.prosecdef IS NOT TRUE THEN 'FAIL: NOT SECURITY DEFINER'
    WHEN p.proconfig IS NULL OR NOT (p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']) THEN 'FAIL: UNHARDENED SEARCH PATH'
    ELSE 'PASS (EXACT_7_ARG_SIGNATURE_VERIFIED)'
  END AS status,
  COALESCE(pg_get_function_identity_arguments(p.oid), 'NOT PRESENT') AS actual_signature
FROM (
  SELECT 
    'fulfill_consultation_payment' AS proname,
    'p_user_id uuid, p_order_id text, p_payment_id text, p_amount numeric, p_currency text, p_booking_details jsonb, p_product_id uuid' AS identity_args
) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_proc p ON p.pronamespace = n.oid 
  AND p.proname = exp.proname 
  AND pg_get_function_identity_arguments(p.oid) = exp.identity_args;

-- 9.2 fulfill_consultation_payment advisory locking and definition check
SELECT 
  'Migration 32: fulfill_consultation_payment Advisory Lock' AS audit_item,
  CASE 
    WHEN p.oid IS NULL THEN 'MISSING (EXACT SIGNATURE NOT FOUND)'
    WHEN pg_get_functiondef(p.oid) LIKE '%pg_advisory_xact_lock%' THEN 'PASS (ADVISORY_LOCK_PRESENT)'
    ELSE 'FAIL: ADVISORY LOCK MISSING FROM FUNCTION DEF'
  END AS status
FROM (
  SELECT 
    'fulfill_consultation_payment' AS proname,
    'p_user_id uuid, p_order_id text, p_payment_id text, p_amount numeric, p_currency text, p_booking_details jsonb, p_product_id uuid' AS identity_args
) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_proc p ON p.pronamespace = n.oid 
  AND p.proname = exp.proname 
  AND pg_get_function_identity_arguments(p.oid) = exp.identity_args;

-- 9.3 fulfill_consultation_payment service_role execution privilege
SELECT 
  'Migration 32: fulfill_consultation_payment Service Role Grant' AS audit_item,
  CASE 
    WHEN p.oid IS NULL THEN 'MISSING (EXACT SIGNATURE NOT FOUND)'
    WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      CASE WHEN has_function_privilege('service_role', p.oid, 'EXECUTE') THEN 'PASS (SERVICE_ROLE_GRANTED)' ELSE 'FAIL: SERVICE_ROLE LACKS EXECUTE' END
    ELSE 'NOT VERIFIED (ROLE service_role NOT IN DB)'
  END AS status
FROM (
  SELECT 
    'fulfill_consultation_payment' AS proname,
    'p_user_id uuid, p_order_id text, p_payment_id text, p_amount numeric, p_currency text, p_booking_details jsonb, p_product_id uuid' AS identity_args
) AS exp
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_proc p ON p.pronamespace = n.oid 
  AND p.proname = exp.proname 
  AND pg_get_function_identity_arguments(p.oid) = exp.identity_args;
