# DigitalMuid V4.3 — Environment Variables Reference

## Required Production Variables

| Variable Name | Scope | Description | Example / Format |
| :--- | :--- | :--- | :--- |
| `PORT` | Server | Port for Express server | `3000` |
| `NODE_ENV` | Server | Runtime environment | `production` |
| `SUPABASE_URL` | Server | Supabase project REST endpoint | `https://your-project.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | Server | Supabase privileged service role key | `eyJ...` (Secret) |
| `VITE_SUPABASE_URL` | Client | Public Supabase project REST endpoint | `https://your-project.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | Client | Public Supabase anonymous API key | `eyJ...` (Public) |
| `RAZORPAY_KEY_ID` | Server | Razorpay Merchant Key ID | `rzp_live_...` |
| `RAZORPAY_KEY_SECRET` | Server | Razorpay Merchant Key Secret | `secret_...` (Secret) |
| `RAZORPAY_WEBHOOK_SECRET` | Server | Razorpay Webhook Signing Secret | `whsec_...` (Secret) |
| `RESEND_API_KEY` | Server | Resend transactional email API key | `re_...` (Secret) |
| `RESEND_FROM_EMAIL` | Server | Authorized sender email address (fallback) | `noreply@digitalmuid.com` |
| `TRANSACTIONAL_SENDER_EMAIL` | Server | Primary authorized transactional sender email | `DigitalMuid Support <support@digitalmuid.in>` |
| `ASSET_TOKEN_HMAC_SECRET` | Server | Dedicated HMAC secret (>= 32 bytes) for paid assets | `random_secret_string_32_bytes_min...` (Secret) |
| `RESOURCE_TOKEN_HMAC_SECRET` | Server | Dedicated HMAC secret (>= 32 bytes) for guest resource tokens | `random_secret_string_32_bytes_min...` (Secret) |
| `INVOICE_TOKEN_HMAC_SECRET` | Server | Dedicated HMAC secret (>= 32 bytes) for invoice PDF tokens | `random_secret_string_32_bytes_min...` (Secret) |
| `SUPPLIER_GSTIN` | Server | Legal 15-character registered supplier GSTIN | `09ABCDE1234F1Z5` |
| `SUPPLIER_GSTIN_UP` | Server | Uttar Pradesh establishment GSTIN | `09ABCDE1234F1Z5` |

## Security Rules
- Never commit `.env` or secrets to version control.
- `SUPABASE_SERVICE_ROLE_KEY`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RESEND_API_KEY`, and all `*_TOKEN_HMAC_SECRET` variables must remain strictly server-side (`process.env`).

