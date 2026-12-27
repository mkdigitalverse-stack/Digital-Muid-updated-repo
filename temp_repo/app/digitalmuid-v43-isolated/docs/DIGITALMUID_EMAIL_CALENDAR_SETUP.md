# DigitalMuid V4.3 — Email & Calendar Setup Guide

## Overview
Instructions for configuring Resend transactional emails and Google Calendar/Meet provisioning.

## Resend Configuration
1. **Domain Setup:** Add custom sending domain (`digitalmuid.com`) in Resend.
2. **DNS Records:** Configure SPF, DKIM, and DMARC records.
3. **API Key:** Generate production Resend API key and set `RESEND_API_KEY`.
4. **Sender Email:** Set `RESEND_FROM_EMAIL=noreply@digitalmuid.com`.

## Google Calendar & Meet Integration
1. **Google Cloud Console:** Create project and enable Google Calendar API.
2. **Service Account:** Create service account with domain-wide delegation or calendar access.
3. **Admin Provisioning:** Use `/api/payments/admin/provision-booking-meeting-link` to attach Google Meet URLs to consultation bookings.
4. **Fallback:** Manual calendar invite creation if API rate limits or connection failures occur.
