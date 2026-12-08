# DigitalMuid V4.3 — Controlled Pilot Checklist

## Overview
Checklist for conducting a controlled live/staging pilot of DigitalMuid V4.3.

## Test Cases
- [ ] **1. Digital Resource Purchase:** Buy single PDF workbook, verify instant download and email delivery.
- [ ] **2. Bundle Purchase:** Buy 4-file bundle, verify all deliverables unlock.
- [ ] **3. Course Purchase:** Enroll in masterclass course, verify dashboard access and YouTube lesson playback.
- [ ] **4. Consultation Booking:** Select IST slot, reserve, complete payment, verify booking confirmation and pending meeting state.
- [ ] **5. Invoice Generation:** Verify correct CGST/SGST or IGST calculation and PDF generation.
- [ ] **6. Refund & Credit Note:** Process partial/full refund, verify credit note generation and entitlement revocation.
- [ ] **7. Protected Download:** Test signed token download and 403 expiration/tamper blocking.
- [ ] **8. Email Delivery:** Verify transactional email dispatch via Resend.
- [ ] **9. Meeting-Link Provisioning:** Test admin assignment of Google Meet link.

## Execution Notes
- Use test mode (Razorpay test keys or micro-transactions) for initial pilot runs.
- Monitor server logs and `email_logs` table for delivery failures.
