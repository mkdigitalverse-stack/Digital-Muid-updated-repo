import { CheckoutConfig, CheckoutFaqItem, CheckoutTestimonialItem } from '../types';

export interface CheckoutConfigNormalizeOptions {
  allowDemoDataUrl?: boolean;
}

const CONTROL_OR_BACKSLASH_REGEX = /[\x00-\x1f\x7f\\]/;
const DEMO_RASTER_DATA_URL_REGEX = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i;

/**
 * Validates and sanitizes checkout cover image URLs.
 * - Rejects javascript:, data:, file:, vbscript:, blob:, http:, protocol-relative (//), and control chars.
 * - Allows HTTPS URLs and safe root-relative paths (/...).
 * - Allows raster PNG/JPEG/WebP base64 data URLs ONLY when allowDemoDataUrl === true (isolated demo state).
 */
export const sanitizeCheckoutCoverImageUrl = (
  val: unknown,
  options: CheckoutConfigNormalizeOptions = {}
): string | undefined => {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (CONTROL_OR_BACKSLASH_REGEX.test(trimmed)) return undefined;

  if (options.allowDemoDataUrl === true && DEMO_RASTER_DATA_URL_REGEX.test(trimmed)) {
    return trimmed;
  }

  // Allow safe root-relative paths (must start with single '/', never '//' protocol-relative)
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return undefined;
    if (trimmed.split('/').some((seg) => seg === '..')) return undefined;
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return undefined;
    if (!parsed.hostname) return undefined;
    if (parsed.username || parsed.password) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
};

const normalizeString = (val: unknown): string | undefined => {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const normalizeMarkdown = (val: unknown): string | undefined => {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const normalizeStringArray = (val: unknown): string[] | undefined => {
  if (!Array.isArray(val)) return undefined;
  const items = val
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        return String(obj.title || obj.text || obj.label || '').trim();
      }
      return '';
    })
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
};

const normalizeFaqs = (val: unknown): CheckoutFaqItem[] | undefined => {
  if (!Array.isArray(val)) return undefined;
  const items: CheckoutFaqItem[] = [];
  for (const rawItem of val) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const obj = rawItem as Record<string, unknown>;
    const q = String(obj.q ?? obj.question ?? '').trim();
    const a = String(obj.a ?? obj.answer ?? '').trim();
    if (q && a) {
      items.push({ q, a });
    }
  }
  return items.length > 0 ? items : undefined;
};

const normalizeTestimonials = (val: unknown): CheckoutTestimonialItem[] | undefined => {
  if (!Array.isArray(val)) return undefined;
  const items: CheckoutTestimonialItem[] = [];
  for (const rawItem of val) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const obj = rawItem as Record<string, unknown>;
    const quote = String(obj.quote ?? obj.text ?? '').trim();
    const author = String(obj.author ?? obj.name ?? '').trim();
    const role = String(obj.role ?? obj.title ?? '').trim();
    if (quote && author) {
      items.push({ quote, author, role });
    }
  }
  return items.length > 0 ? items : undefined;
};

/**
 * Normalizes raw checkout_config JSONB or partial editor state into a clean
 * CheckoutConfig object, or returns null when no fields are populated.
 */
export const normalizeCheckoutConfig = (
  raw: unknown,
  options: CheckoutConfigNormalizeOptions = {}
): CheckoutConfig | null => {
  if (raw === null || raw === undefined || raw === '') return null;

  let source: unknown = raw;
  if (typeof source === 'string') {
    const trimmed = source.trim();
    if (!trimmed) return null;
    try {
      source = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return null;
  }

  const obj = source as Record<string, unknown>;

  const checkoutTitle = normalizeString(obj.checkoutTitle ?? obj.checkout_title ?? obj.title);
  const coverImage = sanitizeCheckoutCoverImageUrl(obj.coverImage ?? obj.cover_image, options);
  const richDescription = normalizeMarkdown(obj.richDescription ?? obj.rich_description);
  const ctaButtonText = normalizeString(obj.ctaButtonText ?? obj.cta_button_text);
  const highlights = normalizeStringArray(obj.highlights);
  const whatsIncluded = normalizeStringArray(obj.whatsIncluded ?? obj.whats_included);
  const faqs = normalizeFaqs(obj.faqs);
  const testimonials = normalizeTestimonials(obj.testimonials);

  const cleaned: CheckoutConfig = {};
  if (checkoutTitle !== undefined) cleaned.checkoutTitle = checkoutTitle;
  if (coverImage !== undefined) cleaned.coverImage = coverImage;
  if (richDescription !== undefined) cleaned.richDescription = richDescription;
  if (ctaButtonText !== undefined) cleaned.ctaButtonText = ctaButtonText;
  if (highlights !== undefined) cleaned.highlights = highlights;
  if (whatsIncluded !== undefined) cleaned.whatsIncluded = whatsIncluded;
  if (faqs !== undefined) cleaned.faqs = faqs;
  if (testimonials !== undefined) cleaned.testimonials = testimonials;

  return Object.keys(cleaned).length > 0 ? cleaned : null;
};

export const hasCheckoutConfigContent = (
  config: unknown,
  options: CheckoutConfigNormalizeOptions = {}
): boolean => {
  return normalizeCheckoutConfig(config, options) !== null;
};

export const createEmptyCheckoutConfigDraft = (
  config?: CheckoutConfig | null,
  options: CheckoutConfigNormalizeOptions = {}
): {
  checkoutTitle: string;
  coverImage: string;
  richDescription: string;
  ctaButtonText: string;
  highlights: string[];
  whatsIncluded: string[];
  faqs: CheckoutFaqItem[];
  testimonials: CheckoutTestimonialItem[];
} => {
  const normalized = normalizeCheckoutConfig(config, options);
  return {
    checkoutTitle: normalized?.checkoutTitle || '',
    coverImage: normalized?.coverImage || '',
    richDescription: normalized?.richDescription || '',
    ctaButtonText: normalized?.ctaButtonText || '',
    highlights: normalized?.highlights ? [...normalized.highlights] : [],
    whatsIncluded: normalized?.whatsIncluded ? [...normalized.whatsIncluded] : [],
    faqs: normalized?.faqs ? normalized.faqs.map((f) => ({ ...f })) : [],
    testimonials: normalized?.testimonials ? normalized.testimonials.map((t) => ({ ...t })) : []
  };
};
