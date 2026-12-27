# DigitalMuid V4.3 — Supabase Migration Runbook

## Overview
This runbook guides the application of the 32 chronological database migrations required for DigitalMuid V4.3.

## Prerequisites
- Supabase PostgreSQL database (v15+)
- Required extensions enabled: `uuid-ossp`, `pgcrypto`, `btree_gist`
- Superuser or migration runner privileges

## Chronological Migration List
1. `20260826000001_prevent_duplicate_active_bookings.sql`
2. `20260826000002_create_contact_messages_table.sql`
3. `20260828000001_create_articles_table.sql`
4. `20260830000001_create_videos_table.sql`
5. `20260830000002_create_resources_table.sql`
6. `20260830000003_create_frameworks_table.sql`
7. `20260831000001_create_framework_categories_table.sql`
8. `20260831000002_create_courses_table.sql`
9. `20260906000001_create_course_enrollments_and_lesson_media.sql`
10. `20260918000001_create_student_dashboard_foundation.sql`
11. `20260918000002_harden_is_admin_and_profile_trigger.sql`
12. `20260919000001_create_student_bookmarks_table.sql`
13. `20260919000002_create_certificates_table.sql`
14. `20260919000003_harden_certificate_issuance_rpc.sql`
15. `20260921000001_atomic_course_payment_fulfillment.sql`
16. `20260925000001_create_student_course_wishlist_table.sql`
17. `20260925000002_fulfill_course_enrollment_wishlist_removal.sql`
18. `20260926000001_create_consultation_products_table.sql`
19. `20261107000001_student_id_and_invoices.sql`
20. `20261107000002_concurrent_indexes.sql`
21. `20261116000001_harden_consultation_rpc_amount_validation.sql`
22. `20261116000002_harden_course_fulfillment_published_check.sql`
23. `20261116000003_atomic_resource_payment_fulfillment.sql`
24. `20261117000001_consultation_order_drafts.sql`
25. `20261129000001_crm_boost_sales_coupons_automations.sql`
26. `20261205000002_harden_refund_entitlement_revocation_and_coupon_rls.sql`
27. `20261206000001_harden_admin_auth_and_security_definer_search_path.sql`
28. `20261207000001_lock_down_bookings_client_writes.sql`
29. `20261207000002_create_email_logs_and_atomic_dispatch_lease.sql`
30. `20261208000001_consultation_gist_exclusion.sql`
31. `20261208000003_consultation_reservations_table.sql`
32. `20261208000004_consultation_concurrency_hardening.sql`

## Execution Procedure
- Backup target database (Point-in-Time Recovery enabled).
- Apply migrations sequentially via Supabase CLI (`supabase db push`) or direct SQL runner.
- Verify RPC functions and exclusion constraints exist.
- Run test verification suite (`tests/phase_7_e2e_pg17_journey_test.ts`) against staging database.
