import express from "express";

const router = express.Router();

/**
 * Legacy mock /api/auth/* endpoints are permanently disabled for security.
 * Authentication is handled exclusively by Supabase Auth in production
 * and by /api/staging/auth/* (signed HMAC-SHA256 JWTs) in isolated staging.
 */
router.use((_req, res) => {
  return res.status(410).json({
    success: false,
    code: "LEGACY_MOCK_AUTH_DISABLED",
    error: "Legacy mock authentication endpoints are disabled. Please use official authentication routes."
  });
});

export default router;
