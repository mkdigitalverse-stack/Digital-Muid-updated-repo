import { isStagingEmailIsolationRequired } from "./stagingSecurity.js";

export function developmentSafetyMiddleware(req, res, next) {
  next();
}

export function isProductionEnvironment() {
  return process.env.NODE_ENV === "production";
}

export function evaluateDevelopmentSafety() {
  return { isProductionSupabase: false };
}

export function assertSideEffectAllowed(action) {
  // Staging email isolation ALWAYS fails closed for live email dispatch (never allow Resend in staging)
  if (action === "email_dispatch" && isStagingEmailIsolationRequired(process.env)) {
    return { allowed: false, code: "STAGING_EMAIL_ISOLATED" };
  }

  // In test / allowed staging / production environments, allow non-isolated side effects
  if (process.env.NODE_ENV === "test" || process.env.ALLOW_STAGING_TEST_WRITES === "true") {
    return { allowed: true, code: "ALLOWED" };
  }
  if (process.env.FORCE_DEV_SAFETY === "true") {
    // If explicitly forcing safety in dev without bypass
    if (action === "database_mutation" && process.env.NODE_ENV !== "test") {
      return { allowed: false, code: "DEV_SAFETY_BLOCKED" };
    }
  }
  return { allowed: true, code: "ALLOWED" };
}
