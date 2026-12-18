-- ==============================================================================
-- DIGITALMUID V4.3 — SAFE POSTGRESQL TEST ENVIRONMENT CLEANUP
-- Fails closed if not connected to the designated isolated test database or if setting is missing.
-- ==============================================================================

DO $$
DECLARE
    current_db TEXT;
    expected_db TEXT := current_setting('digitalmuid.expected_test_db', true);
BEGIN
    SELECT current_database() INTO current_db;
    
    IF expected_db IS NULL OR expected_db = '' THEN
        RAISE EXCEPTION 'SAFETY GUARD TRIGGERED: expected_test_db session setting is missing or empty. Aborting cleanup to prevent data loss!';
    END IF;

    IF current_db <> expected_db THEN
        RAISE EXCEPTION 'SAFETY GUARD TRIGGERED: Cleanup attempted on database "%", but expected isolated test database "%". Aborting cleanup to prevent data loss!', current_db, expected_db;
    END IF;

    RAISE NOTICE 'Safety check passed: Connected to designated isolated test database "%". Proceeding with safe cleanup.', current_db;
END
$$;

DROP SCHEMA IF EXISTS public CASCADE;
CREATE SCHEMA public;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
