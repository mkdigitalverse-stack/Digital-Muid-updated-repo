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
| `RESEND_FROM_EMAIL` | Server | Authorized sender email address | `noreply@digitalmuid.com` |

## Security Rules
- Never commit `.env` or secrets to version control.
- `SUPABASE_SERVICE_ROLE_KEY`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, and `RESEND_API_KEY` must remain strictly server-side (`process.env`).
