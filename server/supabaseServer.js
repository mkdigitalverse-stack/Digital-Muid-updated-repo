import { createClient } from "@supabase/supabase-js";
import {
  isStagingPgAdapterEnabled,
  getSharedStagingServiceAdapter,
  verifyStagingJwt
} from "./pgStagingAdapter.js";

/**
 * UUID v4 validation regex
 */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let mockSupabaseServerClient = null;
export function setMockSupabaseServerClient(client) {
  mockSupabaseServerClient = client;
}

/**
 * Validates if a string is a standard UUID.
 * @param {string} id
 * @returns {boolean}
 */
export function isValidUUID(id) {
  return typeof id === "string" && UUID_REGEX.test(id.trim());
}

/**
 * Cached singleton instance of the privileged Supabase server client.
 */
let supabaseServerInstance = null;

function getValidServerUrl() {
  const envUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  if (!envUrl || typeof envUrl !== "string") return null;
  const trimmed = envUrl.trim();
  if (!trimmed || trimmed === "YOUR_SUPABASE_URL" || trimmed.includes("unconfigured")) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return trimmed;
    }
  } catch {}
  return null;
}

/**
 * Checks whether the privileged Supabase Service Role client can be initialized.
 * @returns {boolean}
 */
export function isSupabaseServerConfigured() {
  if (mockSupabaseServerClient) return true;
  if (isStagingPgAdapterEnabled()) return true;
  const url = getValidServerUrl();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return Boolean(url && serviceRoleKey);
}

/**
 * Lazily retrieves or initializes the privileged Supabase client using SUPABASE_SERVICE_ROLE_KEY.
 * This client bypasses RLS and must strictly be kept on the server.
 * Returns null if unconfigured, preventing startup crashes.
 * @returns {import('@supabase/supabase-js').SupabaseClient|null}
 */
export function getSupabaseServerClient() {
  if (mockSupabaseServerClient) return mockSupabaseServerClient;
  if (isStagingPgAdapterEnabled()) {
    return getSharedStagingServiceAdapter();
  }

  const url = getValidServerUrl();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceRoleKey) {
    return null;
  }

  if (!supabaseServerInstance) {
    try {
      supabaseServerInstance = createClient(url, serviceRoleKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      });
      if (supabaseServerInstance && typeof supabaseServerInstance === "object") {
        supabaseServerInstance.enableEmailLeaseRpc = true;
      }
    } catch {
      return null;
    }
  }

  return supabaseServerInstance;
}

/**
 * Verifies a Supabase JWT access token and returns the authenticated user record.
 * Never trusts a client-supplied user ID; authenticates against Supabase Auth.
 *
 * @param {string} token - Bearer JWT from Authorization header
 * @returns {Promise<{ user: import('@supabase/supabase-js').User|null, error: any }>}
 */
export async function verifySupabaseToken(token) {
  if (!token || typeof token !== "string") {
    return { user: null, error: new Error("Authentication token is missing") };
  }

  const cleanToken = token.replace(/^Bearer\s+/i, "").trim();
  if (!cleanToken) {
    return { user: null, error: new Error("Malformed Bearer token") };
  }

  if (mockSupabaseServerClient && mockSupabaseServerClient.auth) {
    const { data, error } = await mockSupabaseServerClient.auth.getUser(cleanToken);
    if (error || !data?.user) {
      return { user: null, error: error || new Error("User session invalid or expired") };
    }
    return { user: data.user, error: null };
  }

  if (isStagingPgAdapterEnabled()) {
    const verified = verifyStagingJwt(cleanToken);
    if (!verified.valid || !verified.user) {
      return { user: null, error: new Error(verified.error || "User session invalid or expired") };
    }
    return { user: verified.user, error: null };
  }

  const url = getValidServerUrl();
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    process.env.SUPABASE_ANON_KEY;

  if (!url || !key) {
    return { user: null, error: new Error("Supabase is not configured on the server") };
  }

  try {
    const authClient = createClient(url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const { data, error } = await authClient.auth.getUser(cleanToken);
    if (error || !data?.user) {
      return { user: null, error: error || new Error("User session invalid or expired") };
    }

    return { user: data.user, error: null };
  } catch (err) {
    return { user: null, error: err };
  }
}

/**
 * Returns a Supabase database client for server queries.
 * Prefers the privileged Service Role client if configured.
 * Otherwise, falls back to the public anon key client authenticated with the user's Bearer token.
 *
 * @param {string} [userToken] - Optional user Bearer token for RLS policy enforcement
 * @returns {import('@supabase/supabase-js').SupabaseClient|null}
 */
export function getSupabaseDbClient(userToken = null) {
  if (mockSupabaseServerClient) return mockSupabaseServerClient;
  if (isStagingPgAdapterEnabled()) {
    return getSharedStagingServiceAdapter();
  }

  // 1. If service role key is available, use privileged client
  const serviceClient = getSupabaseServerClient();
  if (serviceClient) {
    return serviceClient;
  }

  // 2. Fall back to user-scoped client using public anon key
  const url = getValidServerUrl();
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;

  if (!url || !anonKey) {
    return null;
  }

  const cleanToken = userToken ? userToken.replace(/^Bearer\s+/i, "").trim() : null;

  const clientOptions = {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  };

  if (cleanToken) {
    clientOptions.global = {
      headers: {
        Authorization: `Bearer ${cleanToken}`,
      },
    };
  }

  try {
    return createClient(url, anonKey, clientOptions);
  } catch {
    return null;
  }
}

const AUTHORIZED_ADMIN_EMAILS = new Set([
  "mkdigitalverse@gmail.com",
  "admin@digitalmuid.com",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasConfirmedTimestamp(value) {
  return (
    (typeof value === "string" && value.trim() !== "") ||
    (value instanceof Date && !Number.isNaN(value.getTime()))
  );
}

/**
 * Checks whether an authenticated Supabase user has server-verified admin privileges.
 * Strictly ignores user-editable `user_metadata` and top-level Supabase DB role (`user.role`).
 * Fails closed on missing, non-object, array, or malformed user/metadata inputs.
 * @param {import('@supabase/supabase-js').User|null} user
 * @returns {boolean}
 */
export function checkIsAdmin(user) {
  if (!isPlainObject(user)) return false;

  if (isPlainObject(user.app_metadata)) {
    const appRole = typeof user.app_metadata.role === "string"
      ? user.app_metadata.role.trim().toLowerCase()
      : "";
    if (appRole === "admin") {
      return true;
    }
  }

  const email = typeof user.email === "string" ? user.email.trim().toLowerCase() : "";
  const isEmailConfirmed = hasConfirmedTimestamp(user.email_confirmed_at);

  if (email && isEmailConfirmed && AUTHORIZED_ADMIN_EMAILS.has(email)) {
    return true;
  }

  return false;
}
