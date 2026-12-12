import { createClient } from '@supabase/supabase-js';

// Safe unconfigured mock URL strictly to prevent createClient constructor from crashing at bundle load time
const UNCONFIGURED_PLACEHOLDER_URL = 'https://unconfigured-project.supabase.co';
const UNCONFIGURED_PLACEHOLDER_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.e30.unconfigured_key';

const STAGING_AUTH_STORAGE_KEY = 'digital_muid_supabase_auth_token';

export type RecoveryUrlErrorKind = 'expired' | 'reused' | 'invalid';

export interface InitialRecoveryUrlState {
  hasRecoveryToken: boolean;
  hasRecoveryCode: boolean;
  hasTokenHash: boolean;
  hasError: boolean;
  errorKind: RecoveryUrlErrorKind | null;
  errorMessage: string | null;
}

function classifyUrlRecoveryError(errorCode: string, errorDescription: string): {
  errorKind: RecoveryUrlErrorKind;
  errorMessage: string;
} {
  const combined = `${errorCode} ${errorDescription}`.toLowerCase();
  if (
    combined.includes('already been used') ||
    combined.includes('already used') ||
    combined.includes('reused') ||
    combined.includes('consumed')
  ) {
    return {
      errorKind: 'reused',
      errorMessage: 'This password reset link has already been used. Please request a new reset link.'
    };
  }
  if (
    errorCode.toLowerCase() === 'otp_expired' ||
    combined.includes('expired')
  ) {
    return {
      errorKind: 'expired',
      errorMessage: 'This password reset link is invalid or has expired. Please request a new password reset link.'
    };
  }
  return {
    errorKind: 'invalid',
    errorMessage: 'This password reset link is invalid. Please request a new password reset link.'
  };
}

export function inspectRecoveryUrlState(
  loc?: { pathname?: string; search?: string; hash?: string } | null
): InitialRecoveryUrlState {
  const empty: InitialRecoveryUrlState = {
    hasRecoveryToken: false,
    hasRecoveryCode: false,
    hasTokenHash: false,
    hasError: false,
    errorKind: null,
    errorMessage: null
  };

  if (!loc) return empty;

  try {
    const pathname = String(loc.pathname || '').split('?')[0].replace(/\/+$/, '') || '/';
    const searchStr = String(loc.search || '');
    const hashStr = String(loc.hash || '');

    const searchParams = new URLSearchParams(searchStr.startsWith('?') ? searchStr.slice(1) : searchStr);
    const rawHashBody = hashStr.startsWith('#') ? hashStr.slice(1) : hashStr;
    const hashParams = new URLSearchParams(rawHashBody.includes('=') ? rawHashBody : '');

    const errorVal = (hashParams.get('error') || searchParams.get('error') || '').trim();
    const errorCode = (hashParams.get('error_code') || searchParams.get('error_code') || '').trim();
    const errorDesc = (hashParams.get('error_description') || searchParams.get('error_description') || '').trim();

    if (errorVal || errorCode || errorDesc) {
      const classified = classifyUrlRecoveryError(errorCode, errorDesc || errorVal);
      return {
        hasRecoveryToken: false,
        hasRecoveryCode: false,
        hasTokenHash: false,
        hasError: true,
        errorKind: classified.errorKind,
        errorMessage: classified.errorMessage
      };
    }

    const hashType = (hashParams.get('type') || '').trim().toLowerCase();
    const searchType = (searchParams.get('type') || '').trim().toLowerCase();
    const hasAccessToken = Boolean((hashParams.get('access_token') || '').trim());
    const hasTokenHash = Boolean((searchParams.get('token_hash') || '').trim()) && searchType === 'recovery';
    const hasCodeOnReset =
      Boolean((searchParams.get('code') || '').trim()) &&
      (pathname === '/reset-password' || searchType === 'recovery');

    const hasHashRecovery = hasAccessToken && hashType === 'recovery';

    return {
      hasRecoveryToken: hasHashRecovery || hasTokenHash || hasCodeOnReset,
      hasRecoveryCode: hasCodeOnReset,
      hasTokenHash,
      hasError: false,
      errorKind: null,
      errorMessage: null
    };
  } catch {
    return empty;
  }
}

const capturedInitialRecoveryUrlState: InitialRecoveryUrlState =
  typeof window !== 'undefined' && window.location
    ? inspectRecoveryUrlState(window.location)
    : inspectRecoveryUrlState(null);

export function getInitialRecoveryUrlState(): InitialRecoveryUrlState {
  return { ...capturedInitialRecoveryUrlState };
}

/**
 * Checks whether the Option C staging backend adapter is enabled in the browser runtime.
 */
export const isStagingFrontendAdapterEnabled = (): boolean => {
  try {
    if (typeof window !== 'undefined' && (window as any).__ENV__?.STAGING_PG_ADAPTER === true) {
      return true;
    }
  } catch {}
  try {
    if (typeof process !== 'undefined' && process.env?.STAGING_PG_ADAPTER === 'true') {
      return true;
    }
  } catch {}
  return false;
};

/**
 * Validates whether the runtime environment has supplied a valid Supabase project URL.
 */
export const getEnvSupabaseUrl = (): string | null => {
  let envUrl: any = undefined;
  try {
    if (typeof import.meta !== 'undefined' && import.meta.env) {
      envUrl = import.meta.env.VITE_SUPABASE_URL;
    }
  } catch {}
  if (!envUrl && typeof window !== 'undefined' && (window as any).__ENV__) {
    envUrl = (window as any).__ENV__.VITE_SUPABASE_URL;
  }
  if (!envUrl && typeof process !== 'undefined' && process.env) {
    envUrl = process.env.VITE_SUPABASE_URL;
  }

  if (typeof envUrl === 'string' && envUrl.trim().length > 0) {
    try {
      envUrl = decodeURIComponent(envUrl);
    } catch {}
    const match = envUrl.match(/https?:\/\/[^\s\n\r"'\\]+/);
    if (match) {
      try {
        new URL(match[0]);
        return match[0];
      } catch {
        return null;
      }
    }
  }
  return null;
};

/**
 * Validates whether the runtime environment has supplied a valid Supabase client anon key.
 */
export const getEnvSupabaseAnonKey = (): string | null => {
  let envKey: any = undefined;
  try {
    if (typeof import.meta !== 'undefined' && import.meta.env) {
      envKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
    }
  } catch {}
  if (!envKey && typeof window !== 'undefined' && (window as any).__ENV__) {
    envKey = (window as any).__ENV__.VITE_SUPABASE_ANON_KEY;
  }
  if (!envKey && typeof process !== 'undefined' && process.env) {
    envKey = process.env.VITE_SUPABASE_ANON_KEY;
  }

  if (typeof envKey === 'string' && envKey.trim().length > 0) {
    try {
      envKey = decodeURIComponent(envKey);
    } catch {}
    const match = envKey.match(/(?:sb_publishable_[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[A-Za-z0-9_.-]{30,})/);
    const key = match ? match[0] : envKey.trim();
    if (
      key !== 'YOUR_SUPABASE_ANON_KEY' &&
      key.length > 20 &&
      !key.includes('unconfigured') &&
      !key.includes('placeholder')
    ) {
      return key;
    }
  }
  return null;
};

/**
 * Checks if Supabase authentication and backend are properly configured.
 */
export const getSupabaseConfigStatus = (): { isConfigured: boolean; error?: string } => {
  if (isStagingFrontendAdapterEnabled()) {
    return { isConfigured: true };
  }

  const validUrl = getEnvSupabaseUrl();
  const validKey = getEnvSupabaseAnonKey();

  if (!validUrl) {
    return {
      isConfigured: false,
      error: 'VITE_SUPABASE_URL is missing or is not a valid HTTP/HTTPS URL.'
    };
  }

  if (!validKey) {
    return {
      isConfigured: false,
      error: 'VITE_SUPABASE_ANON_KEY is missing or invalid in environment variables.'
    };
  }

  return { isConfigured: true };
};

export const isSupabaseConfigured = (): boolean => {
  return getSupabaseConfigStatus().isConfigured;
};

/**
 * Creates the staging frontend transport that communicates exclusively with Express `/api/staging/*`.
 * Used ONLY when `isStagingFrontendAdapterEnabled()` is true.
 */
function createStagingFrontendTransport() {
  const authListeners = new Set<(event: string, session: any) => void>();

  function getStoredSession(): any | null {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return null;
      const raw = window.localStorage.getItem(STAGING_AUTH_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.access_token || !parsed.user) return null;
      if (typeof parsed.expires_at === 'number' && parsed.expires_at * 1000 <= Date.now()) {
        window.localStorage.removeItem(STAGING_AUTH_STORAGE_KEY);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function setStoredSession(session: any | null) {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      if (!session) {
        window.localStorage.removeItem(STAGING_AUTH_STORAGE_KEY);
      } else {
        window.localStorage.setItem(STAGING_AUTH_STORAGE_KEY, JSON.stringify(session));
      }
    } catch {}
  }

  function notifyListeners(event: string, session: any | null) {
    for (const listener of authListeners) {
      try {
        listener(event, session);
      } catch {}
    }
  }

  function getAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const session = getStoredSession();
    if (session?.access_token) {
      headers['Authorization'] = `Bearer ${session.access_token}`;
    }
    return headers;
  }

  return {
    auth: {
      async getSession() {
        const session = getStoredSession();
        return { data: { session }, error: null };
      },
      async getUser() {
        const session = getStoredSession();
        if (!session?.access_token) {
          return { data: { user: null }, error: null };
        }
        try {
          const res = await fetch('/api/staging/auth/user', {
            method: 'GET',
            credentials: 'same-origin',
            headers: getAuthHeaders()
          });
          const body = await res.json();
          if (!res.ok || body?.error) {
            setStoredSession(null);
            return { data: { user: null }, error: body?.error || { message: 'Session expired' } };
          }
          return { data: { user: body?.data?.user || session.user }, error: null };
        } catch {
          return { data: { user: session.user }, error: null };
        }
      },
      async signInWithPassword(credentials: { email: string; password: string }) {
        try {
          const res = await fetch('/api/staging/auth/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(credentials)
          });
          const body = await res.json();
          if (!res.ok || body?.error || !body?.data?.session) {
            return {
              data: { user: null, session: null },
              error: body?.error || { message: 'Invalid login credentials' }
            };
          }
          setStoredSession(body.data.session);
          notifyListeners('SIGNED_IN', body.data.session);
          return { data: body.data, error: null };
        } catch (err: any) {
          return {
            data: { user: null, session: null },
            error: { message: err?.message || 'Staging login request failed' }
          };
        }
      },
      async signUp(credentials: { email: string; password: string; options?: any }) {
        try {
          const res = await fetch('/api/staging/auth/signup', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(credentials)
          });
          const body = await res.json();
          if (!res.ok || body?.error || !body?.data?.user) {
            return {
              data: { user: null, session: null },
              error: body?.error || { message: 'Staging registration failed' }
            };
          }
          if (body.data.session) {
            setStoredSession(body.data.session);
            notifyListeners('SIGNED_IN', body.data.session);
          }
          return { data: body.data, error: null };
        } catch (err: any) {
          return {
            data: { user: null, session: null },
            error: { message: err?.message || 'Staging signup request failed' }
          };
        }
      },
      async signOut() {
        setStoredSession(null);
        notifyListeners('SIGNED_OUT', null);
        return { error: null };
      },
      async resetPasswordForEmail(_email: string, _options?: any) {
        return {
          data: null,
          error: {
            status: 501,
            code: 'STAGING_RECOVERY_UNSUPPORTED',
            message:
              'Password reset email delivery is unavailable in the local PostgreSQL staging adapter. Configure Supabase Auth to issue and verify recovery links.'
          }
        };
      },
      async verifyOtp(_params: any) {
        return {
          data: { user: null, session: null },
          error: {
            status: 501,
            code: 'STAGING_RECOVERY_UNSUPPORTED',
            message:
              'Password recovery token verification is unavailable in the local PostgreSQL staging adapter.'
          }
        };
      },
      async updateUser(attributes: any) {
        try {
          const res = await fetch('/api/staging/auth/update-user', {
            method: 'POST',
            credentials: 'same-origin',
            headers: getAuthHeaders(),
            body: JSON.stringify(attributes)
          });
          const body = await res.json();
          if (!res.ok || body?.error) {
            return { data: { user: null }, error: body?.error || { message: 'Failed to update user' } };
          }
          return { data: { user: body?.data?.user }, error: null };
        } catch (err: any) {
          return { data: { user: null }, error: { message: err?.message || 'Update failed' } };
        }
      },
      onAuthStateChange(callback: (event: string, session: any) => void) {
        authListeners.add(callback);
        return {
          data: {
            subscription: {
              unsubscribe() {
                authListeners.delete(callback);
              }
            }
          }
        };
      }
    },

    from(table: string) {
      const filters: Array<{ op: string; col: string; val: any }> = [];
      const orFilters: string[] = [];
      const orders: Array<{ col: string; ascending?: boolean; nullsFirst?: boolean }> = [];
      let action = 'select';
      let selectCols = '*';
      let selectOpts: any = {};
      let returning = false;
      let payload: any = null;
      let upsertOpts: any = {};
      let limitVal: number | null = null;
      let expectMode = 'many';

      const execute = async () => {
        try {
          const res = await fetch('/api/staging/query', {
            method: 'POST',
            credentials: 'same-origin',
            headers: getAuthHeaders(),
            body: JSON.stringify({
              table,
              action,
              selectCols,
              selectOpts,
              returning,
              payload,
              upsertOpts,
              filters,
              orFilters,
              orders,
              limitVal,
              expectMode
            })
          });
          return await res.json();
        } catch (err: any) {
          return { data: null, error: { message: err?.message || 'Staging query network error' } };
        }
      };

      const builder: any = {
        select(cols = '*', opts = {}) {
          selectCols = cols;
          selectOpts = opts;
          if (action !== 'select') {
            returning = true;
          }
          return builder;
        },
        insert(data: any) {
          action = 'insert';
          payload = data;
          return builder;
        },
        upsert(data: any, opts = {}) {
          action = 'upsert';
          payload = data;
          upsertOpts = opts;
          return builder;
        },
        update(data: any) {
          action = 'update';
          payload = data;
          return builder;
        },
        delete() {
          action = 'delete';
          return builder;
        },
        eq(col: string, val: any) {
          filters.push({ op: 'eq', col, val });
          return builder;
        },
        neq(col: string, val: any) {
          filters.push({ op: 'neq', col, val });
          return builder;
        },
        gt(col: string, val: any) {
          filters.push({ op: 'gt', col, val });
          return builder;
        },
        gte(col: string, val: any) {
          filters.push({ op: 'gte', col, val });
          return builder;
        },
        lt(col: string, val: any) {
          filters.push({ op: 'lt', col, val });
          return builder;
        },
        lte(col: string, val: any) {
          filters.push({ op: 'lte', col, val });
          return builder;
        },
        ilike(col: string, val: any) {
          filters.push({ op: 'ilike', col, val });
          return builder;
        },
        like(col: string, val: any) {
          filters.push({ op: 'like', col, val });
          return builder;
        },
        in(col: string, val: any[]) {
          filters.push({ op: 'in', col, val });
          return builder;
        },
        is(col: string, val: any) {
          filters.push({ op: 'is', col, val });
          return builder;
        },
        or(expr: string) {
          orFilters.push(expr);
          return builder;
        },
        order(col: string, opts: { ascending?: boolean; nullsFirst?: boolean } = {}) {
          orders.push({ col, ascending: opts.ascending, nullsFirst: opts.nullsFirst });
          return builder;
        },
        limit(n: number) {
          limitVal = n;
          return builder;
        },
        single() {
          expectMode = 'single';
          return execute();
        },
        maybeSingle() {
          expectMode = 'maybeSingle';
          return execute();
        },
        then(resolve: any, reject: any) {
          return execute().then(resolve, reject);
        }
      };
      return builder;
    },

    async rpc(fnName: string, args: Record<string, any> = {}) {
      try {
        const res = await fetch('/api/staging/rpc', {
          method: 'POST',
          credentials: 'same-origin',
          headers: getAuthHeaders(),
          body: JSON.stringify({ fnName, args })
        });
        return await res.json();
      } catch (err: any) {
        return { data: null, error: { message: err?.message || 'Staging RPC network error' } };
      }
    },

    storage: {
      from(_bucket: string) {
        return {
          async upload() {
            return { data: null, error: { message: 'Storage upload disabled in staging adapter' } };
          },
          getPublicUrl(pathStr: string) {
            return { data: { publicUrl: `/downloads/${pathStr}` } };
          },
          async createSignedUrl(pathStr: string) {
            return { data: { signedUrl: `/downloads/${pathStr}` }, error: null };
          }
        };
      }
    }
  };
}

const activeUrl = getEnvSupabaseUrl() || UNCONFIGURED_PLACEHOLDER_URL;
const activeKey = getEnvSupabaseAnonKey() || UNCONFIGURED_PLACEHOLDER_KEY;
const stagingModeAtBoot = isStagingFrontendAdapterEnabled();

const productionSupabaseClient = createClient(activeUrl, activeKey, {
  auth: {
    persistSession: !stagingModeAtBoot,
    autoRefreshToken: !stagingModeAtBoot,
    detectSessionInUrl: !stagingModeAtBoot,
    storageKey: stagingModeAtBoot ? 'digital_muid_unused_placeholder_key' : STAGING_AUTH_STORAGE_KEY
  }
});

const stagingFrontendClient = createStagingFrontendTransport();

/**
 * Singleton Supabase Client instance for client-side operations.
 * Routes dynamically to the staging Express adapter ONLY when window.__ENV__.STAGING_PG_ADAPTER === true.
 * Otherwise uses the unmodified production @supabase/supabase-js client.
 */
export const supabase: any = new Proxy(productionSupabaseClient as any, {
  get(target, prop, receiver) {
    if (isStagingFrontendAdapterEnabled() && prop in stagingFrontendClient) {
      return (stagingFrontendClient as any)[prop];
    }
    const val = Reflect.get(target, prop, receiver);
    return typeof val === 'function' ? val.bind(target) : val;
  }
});
