import { isStagingEmailIsolationRequired } from "./stagingSecurity.js";

export function developmentSafetyMiddleware(req, res, next) {
  next();
}

export function isProductionEnvironment(env = process.env) {
  return env.NODE_ENV === "production";
}

export const PRODUCTION_SUPABASE_REF = "kpuxtsworzkueyffjaaz";
export const PRODUCTION_SUPABASE_URL = "https://kpuxtsworzkueyffjaaz.supabase.co";

export function isProductionSupabaseUrl(urlInput) {
  if (!urlInput || typeof urlInput !== "string") return false;
  const trimmed = urlInput.trim();
  if (!trimmed) return false;
  try {
    const decoded = decodeURIComponent(trimmed);
    const match = decoded.match(/https?:\/\/[^\s\n\r"'\\]+/);
    const targetUrl = match ? match[0] : decoded;
    const parsed = new URL(targetUrl);
    const host = parsed.hostname.toLowerCase();
    return host.includes(PRODUCTION_SUPABASE_REF) || host === "kpuxtsworzkueyffjaaz.supabase.co";
  } catch {
    return trimmed.toLowerCase().includes(PRODUCTION_SUPABASE_REF);
  }
}

export function isLiveRazorpayKey(keyInput) {
  if (!keyInput || typeof keyInput !== "string") return false;
  const trimmed = keyInput.trim();
  return trimmed.startsWith("rzp_live_");
}

export function evaluateDevelopmentSafety(env = process.env) {
  const supabaseUrl = env.VITE_SUPABASE_URL || env.SUPABASE_URL || "";
  const razorpayKey = env.VITE_RAZORPAY_KEY_ID || env.RAZORPAY_KEY_ID || "";
  
  const isProdRef = isProductionSupabaseUrl(supabaseUrl);
  const isLiveRzp = isLiveRazorpayKey(razorpayKey);

  return {
    isProductionSupabase: isProdRef,
    isLiveRazorpay: isLiveRzp,
  };
}

export function assertSideEffectAllowed(action, env = process.env) {
  const safety = evaluateDevelopmentSafety(env);

  // If non-production environment targets production Supabase or live Razorpay, fail closed for mutations
  if (!isProductionEnvironment(env) && env.NODE_ENV !== "test" && env.ALLOW_STAGING_TEST_WRITES !== "true") {
    if (safety.isProductionSupabase && action === "database_mutation") {
      return { allowed: false, code: "PRODUCTION_MUTATION_FORBIDDEN_IN_NON_PROD" };
    }
    if (safety.isLiveRazorpay && action === "payment_mutation") {
      return { allowed: false, code: "LIVE_RAZORPAY_FORBIDDEN_IN_NON_PROD" };
    }
  }

  // Staging email isolation ALWAYS fails closed for live email dispatch (never allow Resend in staging)
  if (action === "email_dispatch" && isStagingEmailIsolationRequired(env)) {
    return { allowed: false, code: "STAGING_EMAIL_ISOLATED" };
  }

  // In test / allowed staging / production environments, allow non-isolated side effects
  if (env.NODE_ENV === "test" || env.ALLOW_STAGING_TEST_WRITES === "true") {
    return { allowed: true, code: "ALLOWED" };
  }
  if (env.FORCE_DEV_SAFETY === "true") {
    if (action === "database_mutation" && env.NODE_ENV !== "test") {
      return { allowed: false, code: "DEV_SAFETY_BLOCKED" };
    }
  }
  return { allowed: true, code: "ALLOWED" };
}
