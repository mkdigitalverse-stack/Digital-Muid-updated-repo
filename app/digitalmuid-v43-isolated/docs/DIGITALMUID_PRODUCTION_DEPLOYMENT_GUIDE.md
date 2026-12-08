# DigitalMuid V4.3 — Production Deployment Guide

## Overview
This document specifies the complete production deployment architecture and procedures for DigitalMuid V4.3.

## Architecture
- **Frontend:** React SPA built with Vite, outputting static assets to `dist/`.
- **Backend:** Node.js Express server (`server.ts` compiled to `dist/server.cjs`) mounting API routes (`/api/*`) and serving static assets.
- **Database & Auth:** Supabase PostgreSQL (v15+) with Row Level Security (RLS) and security definer RPC functions.
- **Payments:** Razorpay Webhooks and API integration.
- **Communications:** Resend API for transactional email delivery.

## Hosting Comparison (Render vs. Railway vs. Google Cloud Run)

### 1. Google Cloud Run (Recommended for Enterprise Scale)
- **Pros:** Fully managed serverless container architecture, automatic scaling from zero, native integration with Google Cloud IAM and Cloud SQL, per-request billing.
- **Cons:** Requires container image build (`Dockerfile`).

### 2. Railway (Recommended for Speed & DX)
- **Pros:** Native Node.js deployment, automatic GitHub integration, zero-config environment variable injection, built-in Postgres option (though Supabase is external here).
- **Cons:** Usage-based pricing scaling tier.

### 3. Render (Recommended for Simple PaaS)
- **Pros:** Native Web Service support for Node.js (`npm run build` + `npm start`), free SSL, persistent disks if needed.
- **Cons:** Cold starts on free/starter tiers.

## Production Requirements
- **Node.js Runtime:** Version 18.x or 22.x LTS.
- **Build Command:** `npm run build`
- **Start Command:** `node dist/server.cjs` (or `npm start`)
- **Port:** Configured via `PORT` environment variable (defaults to 3000).
- **Static Files:** Served from `dist/` with fallback to `dist/index.html`.
- **Health Check:** `/api/health` or root route returning HTTP 200.
