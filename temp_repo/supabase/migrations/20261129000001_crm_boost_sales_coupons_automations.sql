-- ==============================================================================
-- DIGITALMUID V4.3 — CRM PRICING, CHECKOUT, BUMP OFFERS, COUPONS & AUTOMATIONS MIGRATION
-- ==============================================================================

-- 1. EXTEND COURSES & PRODUCTS FOR ADVANCED PRICING & SETTINGS
ALTER TABLE IF EXISTS public.courses 
  ADD COLUMN IF NOT EXISTS pricing_model TEXT NOT NULL DEFAULT 'fixed' CHECK (pricing_model IN ('fixed', 'discounted', 'pwyw')),
  ADD COLUMN IF NOT EXISTS min_price NUMERIC(10,2) CHECK (min_price IS NULL OR min_price >= 0),
  ADD COLUMN IF NOT EXISTS suggested_price NUMERIC(10,2) CHECK (suggested_price IS NULL OR suggested_price >= 0),
  ADD COLUMN IF NOT EXISTS access_duration_days INTEGER CHECK (access_duration_days IS NULL OR access_duration_days > 0),
  ADD COLUMN IF NOT EXISTS success_redirect_url TEXT,
  ADD COLUMN IF NOT EXISTS send_confirmation_email BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS generate_gst_invoice BOOLEAN NOT NULL DEFAULT true;

-- 2. DISCOUNT COUPONS TABLE
CREATE TABLE IF NOT EXISTS public.coupons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT UNIQUE NOT NULL,
  discount_type TEXT NOT NULL DEFAULT 'percentage' CHECK (discount_type IN ('percentage', 'fixed')),
  discount_value NUMERIC(10,2) NOT NULL CHECK (discount_value > 0),
  applicable_products TEXT[] NOT NULL DEFAULT '{}',
  min_order_amount NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (min_order_amount >= 0),
  max_discount NUMERIC(10,2) CHECK (max_discount IS NULL OR max_discount > 0),
  total_redemption_limit INTEGER CHECK (total_redemption_limit IS NULL OR total_redemption_limit > 0),
  per_customer_limit INTEGER NOT NULL DEFAULT 1 CHECK (per_customer_limit > 0),
  redemption_count INTEGER NOT NULL DEFAULT 0 CHECK (redemption_count >= 0),
  start_date TIMESTAMPTZ,
  expiry_date TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'expired')),
  first_purchase_only BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_coupons_code ON public.coupons (code);
CREATE INDEX IF NOT EXISTS idx_coupons_status ON public.coupons (status);
CREATE INDEX IF NOT EXISTS idx_coupons_expiry ON public.coupons (expiry_date);

-- 3. COUPON REDEMPTIONS TABLE
CREATE TABLE IF NOT EXISTS public.coupon_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  coupon_id UUID NOT NULL REFERENCES public.coupons(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  order_id TEXT NOT NULL,
  discount_amount NUMERIC(10,2) NOT NULL CHECK (discount_amount >= 0),
  redeemed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_coupon_order UNIQUE (coupon_id, order_id)
);

CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_user ON public.coupon_redemptions (user_id);
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon ON public.coupon_redemptions (coupon_id);

-- 4. BUMP OFFERS TABLE
CREATE TABLE IF NOT EXISTS public.bump_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL,
  add_on_product_id UUID NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  headline TEXT NOT NULL,
  description TEXT NOT NULL,
  original_price NUMERIC(10,2) NOT NULL CHECK (original_price >= 0),
  special_price NUMERIC(10,2) NOT NULL CHECK (special_price >= 0),
  checkbox_label TEXT NOT NULL,
  position TEXT NOT NULL DEFAULT 'below_summary' CHECK (position IN ('below_summary', 'above_payment', 'modal')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_bump_offers_product ON public.bump_offers (product_id);
CREATE INDEX IF NOT EXISTS idx_bump_offers_enabled ON public.bump_offers (enabled);

-- 5. EMAIL AUTOMATIONS TABLE
CREATE TABLE IF NOT EXISTS public.email_automations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  trigger_event TEXT NOT NULL CHECK (trigger_event IN ('successful_payment', 'failed_payment', 'abandoned_checkout', 'course_access_granted', 'resource_purchased', 'coupon_expiry_reminder')),
  delay_minutes INTEGER NOT NULL DEFAULT 0 CHECK (delay_minutes >= 0),
  subject TEXT NOT NULL,
  template TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  execution_logs JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_email_automations_trigger ON public.email_automations (trigger_event);
CREATE INDEX IF NOT EXISTS idx_email_automations_enabled ON public.email_automations (enabled);

-- 6. EMAIL DISPATCH LOGS TABLE
CREATE TABLE IF NOT EXISTS public.email_dispatch_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id UUID REFERENCES public.email_automations(id) ON DELETE SET NULL,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'failed', 'skipped', 'pending')),
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_email_dispatch_logs_event ON public.email_dispatch_logs (event_type, email);

-- Enable RLS
ALTER TABLE public.coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coupon_redemptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bump_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_automations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_dispatch_logs ENABLE ROW LEVEL SECURITY;

-- RLS Policies (Admin all, public read active coupons/bump offers)
DROP POLICY IF EXISTS "Public Read Active Coupons" ON public.coupons;
DROP POLICY IF EXISTS "Admin All Coupons" ON public.coupons;
CREATE POLICY "Public Read Active Coupons" ON public.coupons FOR SELECT USING (status = 'active');
CREATE POLICY "Admin All Coupons" ON public.coupons FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "Users Manage Own Redemptions" ON public.coupon_redemptions;
CREATE POLICY "Users Manage Own Redemptions" ON public.coupon_redemptions FOR ALL USING (auth.uid() = user_id OR public.is_admin()) WITH CHECK (auth.uid() = user_id OR public.is_admin());

DROP POLICY IF EXISTS "Public Read Enabled Bump Offers" ON public.bump_offers;
DROP POLICY IF EXISTS "Admin All Bump Offers" ON public.bump_offers;
CREATE POLICY "Public Read Enabled Bump Offers" ON public.bump_offers FOR SELECT USING (enabled = true);
CREATE POLICY "Admin All Bump Offers" ON public.bump_offers FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "Admin All Email Automations" ON public.email_automations;
CREATE POLICY "Admin All Email Automations" ON public.email_automations FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "Admin All Email Dispatch Logs" ON public.email_dispatch_logs;
CREATE POLICY "Admin All Email Dispatch Logs" ON public.email_dispatch_logs FOR ALL USING (public.is_admin()) WITH CHECK (public.is_admin());
