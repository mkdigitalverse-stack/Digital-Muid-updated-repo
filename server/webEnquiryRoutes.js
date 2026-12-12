import express from "express";
import crypto from "node:crypto";
import { getSupabaseServerClient, getSupabaseDbClient } from "./supabaseServer.js";
import {
  isValidServerEmail,
  validateServerPhoneInput,
  checkStagingLeadRateLimit
} from "./pgStagingAdapter.js";
import { sendAdminLeadNotificationEmail } from "./mailerService.js";

const router = express.Router();

/**
 * POST /api/web-enquiries
 * Validates required fields, enforces rate limiting, persists enquiry to public.crm_leads
 * with UTM attribution, dispatches an admin notification into the staging email sink,
 * and fails closed (400 / 429 / 503 / 500) rather than returning false success.
 */
router.post("/", async (req, res) => {
  try {
    const rateLimitCheck = checkStagingLeadRateLimit(req);
    if (!rateLimitCheck.allowed) {
      res.setHeader("Retry-After", String(rateLimitCheck.retryAfterSec));
      return res.status(429).json({
        success: false,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Too many enquiry submissions from this client. Please wait and try again."
      });
    }

    const {
      name,
      email,
      phone,
      company,
      service,
      budget,
      message,
      resourceId,
      source,
      interest,
      notes,
      attribution = {},
      utm_source,
      utm_medium,
      utm_campaign,
      utm_content,
      utm_term,
      referrer,
      landing_page
    } = req.body || {};

    const cleanName = typeof name === "string" ? name.trim() : "";
    const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : "";

    if (!cleanName || cleanName.length < 2) {
      return res.status(400).json({
        success: false,
        code: "INVALID_NAME",
        error: "Full name is required (at least 2 characters)."
      });
    }

    if (!isValidServerEmail(cleanEmail)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_EMAIL",
        error: "A valid email address is required."
      });
    }

    let cleanPhone = null;
    if (phone !== undefined && phone !== null && String(phone).trim() !== "") {
      const phoneCheck = validateServerPhoneInput(String(phone), { required: false });
      if (!phoneCheck.valid) {
        return res.status(400).json({
          success: false,
          code: phoneCheck.code || "INVALID_PHONE_NUMBER",
          error: phoneCheck.error
        });
      }
      cleanPhone = phoneCheck.normalized || String(phone).trim();
    }

    const dbClient = getSupabaseServerClient() || getSupabaseDbClient(req.headers.authorization);
    if (!dbClient) {
      return res.status(503).json({
        success: false,
        code: "DATABASE_UNAVAILABLE",
        error: "Database service is temporarily unavailable. Please try again."
      });
    }

    const leadId = `lead_${crypto.randomUUID()}`;
    const resolvedSource =
      (typeof source === "string" && source.trim()) ||
      (resourceId ? "Free Resource Download" : "Web Project Enquiry");
    const resolvedInterest =
      (typeof interest === "string" && interest.trim()) ||
      (typeof service === "string" && service.trim()) ||
      (resourceId ? `Resource: ${String(resourceId).trim()}` : "Web & Conversion Architecture");

    const noteParts = [
      company ? `Company: ${String(company).trim()}` : null,
      service ? `Service: ${String(service).trim()}` : null,
      budget ? `Budget: ${String(budget).trim()}` : null,
      resourceId ? `Resource ID: ${String(resourceId).trim()}` : null,
      message ? `Message: ${String(message).trim()}` : null,
      notes ? String(notes).trim() : null
    ].filter(Boolean);

    const resolvedNotes = noteParts.join(" | ") || "Submitted via /api/web-enquiries";
    const nowIso = new Date().toISOString();

    const leadPayload = {
      id: leadId,
      name: cleanName,
      email: cleanEmail,
      phone: cleanPhone,
      source: resolvedSource.slice(0, 50),
      interest: resolvedInterest,
      notes: resolvedNotes,
      status: "New",
      amount: 0,
      utm_source: attribution?.utm_source || utm_source || null,
      utm_medium: attribution?.utm_medium || utm_medium || null,
      utm_campaign: attribution?.utm_campaign || utm_campaign || null,
      utm_content: attribution?.utm_content || utm_content || null,
      utm_term: attribution?.utm_term || utm_term || null,
      referrer: attribution?.referrer || referrer || null,
      landing_page: attribution?.landing_page || landing_page || null,
      created_at: nowIso,
      updated_at: nowIso
    };

    const { error: insertErr } = await dbClient.from("crm_leads").insert(leadPayload);
    if (insertErr) {
      console.error("[Web Enquiries API] Database insert error:", insertErr.message || insertErr);
      return res.status(503).json({
        success: false,
        code: "LEAD_PERSISTENCE_FAILED",
        error: "Unable to save your enquiry at this time. Please retry."
      });
    }

    await Promise.resolve(
      sendAdminLeadNotificationEmail({
        leadId,
        name: cleanName,
        email: cleanEmail,
        phone: cleanPhone || "",
        source: resolvedSource,
        interest: resolvedInterest,
        notes: resolvedNotes,
        amount: 0,
        attribution: leadPayload
      })
    ).catch((notifyErr) => {
      console.warn("[Web Enquiries API] Non-fatal admin notification warning:", notifyErr?.message || notifyErr);
    });

    return res.status(201).json({
      success: true,
      leadId,
      message: "Enquiry received and saved to CRM."
    });
  } catch (err) {
    console.error("[Web Enquiries API] Unexpected error:", err?.message || err);
    return res.status(500).json({
      success: false,
      code: "INTERNAL_SERVER_ERROR",
      error: "Failed to process web enquiry. Please try again."
    });
  }
});

export default router;
