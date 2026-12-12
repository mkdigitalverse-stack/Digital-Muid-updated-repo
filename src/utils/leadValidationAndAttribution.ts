export interface LeadAttribution {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  utm_term?: string;
  referrer?: string;
  landing_page?: string;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const ATTRIBUTION_STORAGE_KEY = 'dm_lead_attribution_v43';

export function isValidEmail(rawEmail: string): boolean {
  if (typeof rawEmail !== 'string') return false;
  const trimmed = rawEmail.trim();
  if (!trimmed || trimmed.length > 254) return false;
  return EMAIL_REGEX.test(trimmed);
}

/**
 * Standardized phone validation across Free Resource modals, Bundle Checkout,
 * Consultation Intake, Contact Enquiries, and Course Corporate Inquiries.
 * Accepts:
 *  - 10-digit Indian mobile numbers starting with 6, 7, 8, or 9 (e.g., 9876543210)
 *  - E.164 / international numbers with 10 to 15 digits (e.g., +919876543210, +91 98765 43210)
 */
export function validatePhoneInput(
  rawPhone: string | undefined | null,
  options: { required?: boolean } = {}
): { valid: boolean; normalized: string; error?: string } {
  const str = typeof rawPhone === 'string' ? rawPhone.trim() : '';
  if (!str) {
    if (options.required) {
      return {
        valid: false,
        normalized: '',
        error: 'Please enter a valid 10-digit mobile or WhatsApp number (e.g. +91 98765 43210).'
      };
    }
    return { valid: true, normalized: '' };
  }

  const compact = str.replace(/[\s\-().]/g, '');
  if (!/^\+?[0-9]+$/.test(compact)) {
    return {
      valid: false,
      normalized: '',
      error: 'Phone number must contain only digits (e.g. 9876543210 or +91 98765 43210).'
    };
  }

  const digits = compact.replace(/^\+/, '');
  if (digits.length < 10 || digits.length > 15) {
    return {
      valid: false,
      normalized: '',
      error: 'Please enter a valid 10-digit mobile number or international E.164 number (10–15 digits).'
    };
  }

  if (digits.length === 10 && !/^[6-9][0-9]{9}$/.test(digits)) {
    return {
      valid: false,
      normalized: '',
      error: '10-digit Indian mobile numbers must start with 6, 7, 8, or 9.'
    };
  }

  const normalized = compact.startsWith('+')
    ? compact
    : digits.length === 10
    ? `+91${digits}`
    : `+${digits}`;

  return { valid: true, normalized };
}

/**
 * Captures UTM parameters, HTTP referrer, and landing page URL from the browser
 * and persists first-touch / current-session attribution in sessionStorage.
 */
export function captureLeadAttribution(): LeadAttribution {
  if (typeof window === 'undefined') {
    return {};
  }

  let stored: LeadAttribution = {};
  try {
    const raw = window.sessionStorage?.getItem(ATTRIBUTION_STORAGE_KEY);
    if (raw) {
      stored = JSON.parse(raw) || {};
    }
  } catch {
    // Ignore storage read errors
  }

  const params = new URLSearchParams(window.location.search || '');
  const currentPathWithQuery = `${window.location.pathname || '/'}${window.location.search || ''}`;

  const merged: LeadAttribution = {
    utm_source: params.get('utm_source')?.trim() || stored.utm_source || undefined,
    utm_medium: params.get('utm_medium')?.trim() || stored.utm_medium || undefined,
    utm_campaign: params.get('utm_campaign')?.trim() || stored.utm_campaign || undefined,
    utm_content: params.get('utm_content')?.trim() || stored.utm_content || undefined,
    utm_term: params.get('utm_term')?.trim() || stored.utm_term || undefined,
    referrer:
      (typeof document !== 'undefined' && document.referrer ? document.referrer.trim() : '') ||
      stored.referrer ||
      undefined,
    landing_page: stored.landing_page || currentPathWithQuery
  };

  try {
    window.sessionStorage?.setItem(ATTRIBUTION_STORAGE_KEY, JSON.stringify(merged));
  } catch {
    // Ignore storage write errors
  }

  return merged;
}
