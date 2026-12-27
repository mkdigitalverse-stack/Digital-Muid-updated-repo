/**
 * Browser-safe Razorpay Checkout SDK loader and client helpers.
 *
 * CRITICAL SECURITY GUARANTEES:
 * - Only uses public browser key: VITE_RAZORPAY_KEY_ID.
 * - NEVER imports or handles server secrets (RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET, SUPABASE_SERVICE_ROLE_KEY).
 * - All order pricing and parameters originate strictly from server endpoints.
 */

declare global {
  interface Window {
    Razorpay?: any;
    __ENV__?: Record<string, any>;
  }
}

function isClientStagingRuntime(): boolean {
  if (typeof window === 'undefined' || !window.__ENV__) {
    return false;
  }
  const env = window.__ENV__;
  const appEnv = typeof env.APP_ENV === 'string' ? env.APP_ENV.trim().toLowerCase() : '';
  return (
    env.STAGING_PG_ADAPTER === true ||
    env.STAGING_PG_ADAPTER === 'true' ||
    appEnv === 'staging' ||
    appEnv.includes('staging')
  );
}

function isValidStagingTestRazorpayKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed.startsWith('rzp_test_')) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (
    trimmed.length < 14 ||
    lower.includes('placeholder') ||
    lower.includes('your_') ||
    lower.includes('example') ||
    lower.includes('dummy')
  ) {
    return false;
  }
  return true;
}

/**
 * Loads the official Razorpay Checkout SDK script dynamically.
 * Resolves to true if window.Razorpay is ready, or false if the network request fails.
 */
export function loadRazorpayCheckoutScript(): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined') {
      resolve(false);
      return;
    }

    if (window.Razorpay && typeof window.Razorpay === 'function') {
      resolve(true);
      return;
    }

    const SCRIPT_URL = 'https://checkout.razorpay.com/v1/checkout.js';
    const existingScript = document.querySelector(`script[src="${SCRIPT_URL}"]`);

    let isResolved = false;
    const timeoutId = setTimeout(() => {
      if (!isResolved) {
        isResolved = true;
        console.warn('[Razorpay Loader] Script loading timed out after 10s.');
        resolve(false);
      }
    }, 10000);

    const finish = (status: boolean) => {
      if (!isResolved) {
        isResolved = true;
        clearTimeout(timeoutId);
        resolve(status);
      }
    };

    if (existingScript) {
      if (window.Razorpay && typeof window.Razorpay === 'function') {
        finish(true);
      } else {
        existingScript.addEventListener('load', () => finish(true), { once: true });
        existingScript.addEventListener('error', () => finish(false), { once: true });
      }
      return;
    }

    const script = document.createElement('script');
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () => finish(true);
    script.onerror = () => {
      console.error('[Razorpay Loader] Failed to load Razorpay Checkout SDK script.');
      finish(false);
    };

    document.body.appendChild(script);
  });
}

/**
 * Returns the public Razorpay Key ID configured for the frontend environment.
 *
 * In staging (`window.__ENV__.APP_ENV === "staging"` or `STAGING_PG_ADAPTER === true`):
 * - Strictly reads runtime `window.__ENV__.VITE_RAZORPAY_KEY_ID` (never falls back to
 *   build-time `import.meta.env.VITE_RAZORPAY_KEY_ID`).
 * - Rejects every `rzp_live_*`, non-`rzp_test_*`, and placeholder key.
 *
 * Outside staging (production/local dev), preserves standard key resolution unchanged.
 */
export function getClientRazorpayKeyId(): string | null {
  if (isClientStagingRuntime()) {
    const runtimeKey =
      typeof window !== 'undefined' && window.__ENV__
        ? window.__ENV__.VITE_RAZORPAY_KEY_ID
        : undefined;

    if (typeof runtimeKey !== 'string') {
      return null;
    }

    const trimmed = runtimeKey.trim();
    if (!trimmed || !isValidStagingTestRazorpayKey(trimmed)) {
      return null;
    }

    return trimmed;
  }

  let key: any = undefined;

  try {
    if (typeof import.meta !== 'undefined' && import.meta.env) {
      key = import.meta.env.VITE_RAZORPAY_KEY_ID;
    }
  } catch {}

  if (!key && typeof window !== 'undefined' && window.__ENV__) {
    key = window.__ENV__.VITE_RAZORPAY_KEY_ID;
  }

  if (typeof key === 'string' && key.trim().length > 0) {
    return key.trim();
  }

  return null;
}
