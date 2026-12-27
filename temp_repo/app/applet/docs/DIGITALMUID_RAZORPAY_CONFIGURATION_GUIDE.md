# DigitalMuid V4.3 — Razorpay Configuration Guide

## Overview
Instructions for setting up and configuring Razorpay live payments and webhooks.

## Steps
1. **Merchant Account Activation:** Complete KYC on Razorpay Dashboard (Business entity, GSTIN, bank details).
2. **Live Keys Generation:** Generate live API keys (`rzp_live_*` and secret).
3. **Secret Storage:** Store `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` in production environment variables.
4. **Webhook Endpoint Registration:** Register `https://<your-domain>/api/payments/webhook` in Razorpay Webhook settings.
5. **Event Subscriptions:** Select:
   - `payment.captured`
   - `order.paid`
   - `refund.processed`
   - `refund.failed`
6. **Signature Verification:** Server validates HMAC SHA256 signature using `RAZORPAY_WEBHOOK_SECRET`.
7. **Reconciliation & Refunds:** Automatic credit notes and entitlement revocations triggered via webhook events.
