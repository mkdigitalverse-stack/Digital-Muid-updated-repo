import { Course } from '../types';

export interface CoursePricingEvaluation {
  basePrice: number;
  offerPrice: number | null;
  effectivePrice: number;
  amountInPaise: number;
  currency: string;
  isOfferValid: boolean;
  isOfferExpired: boolean;
  hasActiveDiscount: boolean;
  isFree: boolean;
  discountPercentage: number;
  pricingError: string | null;
}

function parseStrictNonNegativeRupees(rawVal: unknown): number | null {
  if (rawVal === null || rawVal === undefined) {
    return null;
  }
  if (typeof rawVal === 'boolean') {
    return NaN;
  }
  if (typeof rawVal === 'string' && rawVal.trim() === '') {
    return null;
  }
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num < 0 || num > 99999999.99) {
    return NaN;
  }
  const scaled = num * 100;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded) || Math.abs(scaled - rounded) > 1e-6) {
    return NaN;
  }
  return rounded / 100;
}

export function parseCourseOfferExpiryTimestamp(rawExpiry: unknown): number | null {
  if (rawExpiry === null || rawExpiry === undefined) {
    return null;
  }
  if (rawExpiry instanceof Date) {
    const ms = rawExpiry.getTime();
    return Number.isFinite(ms) ? ms : NaN;
  }
  if (typeof rawExpiry !== 'string') {
    return NaN;
  }
  const trimmed = rawExpiry.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [yStr, mStr, dStr] = trimmed.split('-');
    const y = Number(yStr);
    const m = Number(mStr);
    const d = Number(dStr);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (
      !Number.isInteger(y) ||
      !Number.isInteger(m) ||
      !Number.isInteger(d) ||
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() + 1 !== m ||
      dt.getUTCDate() !== d
    ) {
      return NaN;
    }
    return Date.parse(`${trimmed}T23:59:59.999+05:30`);
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : NaN;
}

/**
 * Converts a date input (YYYY-MM-DD or ISO timestamp) into a UTC ISO string.
 * Date-only values normalize to end-of-day IST (23:59:59.999+05:30) so offers remain
 * active throughout the selected calendar date instead of expiring at midnight UTC.
 */
export function normalizeOfferExpiryInputToIso(rawExpiry: string | null | undefined): string | null {
  if (!rawExpiry || typeof rawExpiry !== 'string') {
    return null;
  }
  const trimmed = rawExpiry.trim();
  if (!trimmed) {
    return null;
  }
  const ms = parseCourseOfferExpiryTimestamp(trimmed);
  if (ms === null || Number.isNaN(ms)) {
    return null;
  }
  return new Date(ms).toISOString();
}

/**
 * Formats an existing offer_expires_at timestamp back to YYYY-MM-DD in IST for <input type="date">.
 */
export function formatOfferExpiryForDateInput(rawExpiry: string | null | undefined): string {
  if (!rawExpiry || typeof rawExpiry !== 'string') {
    return '';
  }
  const trimmed = rawExpiry.trim();
  if (!trimmed) {
    return '';
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    return '';
  }
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(ms));
}

/**
 * Frontend parity helper matching server/paymentFulfillment.js calculateAuthoritativeCoursePrice.
 * Ensures course listings, detail views, checkout summary modals, and admin previews never show
 * an expired, negative, NaN, or over-base-price offer that disagrees with Razorpay order creation.
 */
export function evaluateCoursePricing(
  course: Partial<Course> | Record<string, any> | null | undefined,
  nowMs: number = Date.now()
): CoursePricingEvaluation {
  const currency = String(course?.currency || 'INR').trim().toUpperCase() || 'INR';
  const parsedBase = parseStrictNonNegativeRupees(course?.price ?? 0);
  const safeBasePrice = parsedBase !== null && !Number.isNaN(parsedBase) ? parsedBase : 0;

  const rawOffer = course?.offerPrice !== undefined ? course.offerPrice : (course as any)?.offer_price;
  const parsedOffer = parseStrictNonNegativeRupees(rawOffer);

  const rawExpiry =
    course?.offerExpiresAt !== undefined ? course.offerExpiresAt : (course as any)?.offer_expires_at;
  const offerExpiresAtMs = parseCourseOfferExpiryTimestamp(rawExpiry);

  let pricingError: string | null = null;
  if (parsedBase === null || Number.isNaN(parsedBase)) {
    pricingError = 'Standard price must be a non-negative INR amount with at most 2 decimals.';
  } else if (Number.isNaN(parsedOffer)) {
    pricingError = 'Special offer price must be a non-negative INR amount with at most 2 decimals.';
  } else if (parsedOffer !== null && parsedOffer > safeBasePrice) {
    pricingError = 'Special offer price cannot exceed the standard price.';
  } else if (Number.isNaN(offerExpiresAtMs)) {
    pricingError = 'Offer expiry date is invalid.';
  }

  const isOfferExpired =
    offerExpiresAtMs !== null && !Number.isNaN(offerExpiresAtMs) && offerExpiresAtMs <= nowMs;
  const isOfferNotExpired = offerExpiresAtMs === null || (!Number.isNaN(offerExpiresAtMs) && offerExpiresAtMs > nowMs);

  const hasValidOfferPrice = parsedOffer !== null && !Number.isNaN(parsedOffer) && parsedOffer <= safeBasePrice;
  const isOfferValid = !pricingError && hasValidOfferPrice && isOfferNotExpired && parsedOffer! < safeBasePrice;

  const effectivePrice =
    !pricingError && hasValidOfferPrice && isOfferNotExpired
      ? (parsedOffer as number)
      : safeBasePrice;

  const hasActiveDiscount = isOfferValid && effectivePrice < safeBasePrice;
  const isFree = !pricingError && effectivePrice === 0;
  const amountInPaise = !pricingError && effectivePrice > 0 ? Math.round(effectivePrice * 100) : 0;
  const discountPercentage =
    hasActiveDiscount && safeBasePrice > 0
      ? Math.round(((safeBasePrice - effectivePrice) / safeBasePrice) * 100)
      : 0;

  return {
    basePrice: safeBasePrice,
    offerPrice: parsedOffer !== null && !Number.isNaN(parsedOffer) ? parsedOffer : null,
    effectivePrice,
    amountInPaise,
    currency,
    isOfferValid,
    isOfferExpired,
    hasActiveDiscount,
    isFree,
    discountPercentage,
    pricingError
  };
}

export function formatCoursePriceDisplay(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) {
    return 'Free';
  }
  const hasDecimals = Math.round(amount * 100) % 100 !== 0;
  return `₹${amount.toLocaleString('en-IN', {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: 2
  })}`;
}
