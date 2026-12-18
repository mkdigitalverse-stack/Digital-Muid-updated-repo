-- ==============================================================================
-- DIGITALMUID V4.3 — HARDENED SAFE POSTGRESQL TEST ENVIRONMENT CLEANUP
-- Fails closed if not connected to the designated isolated test database,
-- if the host is not an approved local test host, or if destroy flags are missing.
-- ==============================================================================

DO $$
DECLARE
    current_db TEXT;
    current_host TEXT;
    expected_db TEXT := current_setting('digitalmuid.expected_test_db', true);
    allow_destructive TEXT := current_setting('digitalmuid.allow_destructive_cleanup', true);
BEGIN
    SELECT current_database() INTO current_db;
    SELECT inet_server_addr()::text INTO current_host;
    
    IF allow_destructive IS NULL OR LOWER(BTRIM(allow_destructive)) <> 'true' THEN
        RAISE EXCEPTION 'SAFETY GUARD TRIGGERED: digitalmuid.allow_destructive_cleanup session setting is not enabled. Aborting cleanup to prevent accidental data loss!';
    END IF;

    IF expected_db IS NULL OR expected_db = '' THEN
        RAISE EXCEPTION 'SAFETY GUARD TRIGGERED: expected_test_db session setting is missing or empty. Aborting cleanup!';
    END IF;

    IF current_db <> expected_db THEN
        RAISE EXCEPTION 'SAFETY GUARD TRIGGERED: Cleanup attempted on database "%", but expected isolated test database "%". Aborting!', current_db, expected_db;
    END IF;

    IF current_host IS NULL OR current_host NOT IN ('127.0.0.1', '::1', 'localhost', 'postgres') THEN
        RAISE EXCEPTION 'SAFETY GUARD TRIGGERED: Connected database host "%" is not an approved local test host. Aborting!', current_host;
    END IF;

    RAISE NOTICE 'Safety check passed: Connected to designated local isolated test database "%" on host "%". Proceeding with safe cleanup.', current_db, current_host;
END
$$;

DROP SCHEMA IF EXISTS public CASCADE;
CREATE SCHEMA public;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
