# DigitalMuid V4.3 — Release Notes

## Overview
DigitalMuid V4.3 brings critical concurrency hardening, payment verification improvements, course playback support for YouTube Unlisted items, mobile/tablet viewport layout enhancements, and comprehensive end-to-end PG17 and browser acceptance test suites.

## Key Changes
1. **Consultation Concurrency Hardening:** Implemented atomic transaction advisory locks and robust unique slot conflict handling (`idx_unique_active_booking_slot`).
2. **Protected Download Fix:** Resolved ESM `__dirname` reference errors in `server/paymentRoutes.js`.
3. **Course Player Support:** Extended player verification to support YouTube Unlisted lessons (`youtube_unlisted`).
4. **Responsive UI Fixes:** Corrected tablet (`768px`) horizontal overflows on Student Dashboard.
5. **Robust Test Coverage:** Added Phase 7 E2E PG17 Journey Test suite and Phase 8 Headless Chromium Browser Acceptance suite.
