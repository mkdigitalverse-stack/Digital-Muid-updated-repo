import { User, Session } from '@supabase/supabase-js';
import { supabase, isSupabaseConfigured, getSupabaseConfigStatus } from '../lib/supabase';
import { profileService } from './profileService';
import { UserProfile } from '../types';

export interface AuthResult {
  success: boolean;
  user?: User | null;
  session?: Session | null;
  profile?: UserProfile | null;
  isAdmin?: boolean;
  error?: string;
}

const AUTHORIZED_ADMIN_EMAILS = new Set([
  'mkdigitalverse@gmail.com',
  'admin@digitalmuid.com'
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasConfirmedTimestamp = (value: unknown): boolean =>
  (typeof value === 'string' && value.trim() !== '') ||
  (value instanceof Date && !Number.isNaN(value.getTime()));

export const authService = {
  /**
   * Verifies whether a given Supabase user has verified administrative rights.
   * Priority 1 (when Supabase is configured): Server-side PostgreSQL RPC `public.is_admin()`.
   *   Fails closed (returns false) if the RPC returns an error, non-boolean, or throws.
   * Priority 2 (offline/unconfigured mode only): Verified `app_metadata.role === 'admin'`
   *   or confirmed authorized founder/admin email. Never trusts `user_metadata` or `user.role`.
   */
  async checkIsAdmin(user: User | null): Promise<boolean> {
    if (!isPlainObject(user)) return false;

    if (isSupabaseConfigured()) {
      try {
        const { data, error } = await supabase.rpc('is_admin');
        if (error || typeof data !== 'boolean') {
          return false;
        }
        return data;
      } catch {
        return false;
      }
    }

    if (isPlainObject(user.app_metadata)) {
      const appRole =
        typeof user.app_metadata.role === 'string'
          ? user.app_metadata.role.trim().toLowerCase()
          : '';
      if (appRole === 'admin') {
        return true;
      }
    }

    const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
    const isEmailConfirmed = hasConfirmedTimestamp(user.email_confirmed_at);

    return Boolean(email && isEmailConfirmed && AUTHORIZED_ADMIN_EMAILS.has(email));
  },

  /**
   * Register a new student account using Supabase Auth.
   * Automatically creates the corresponding `profiles` row.
   */
  async registerStudent(
    email: string,
    password: string,
    fullName: string
  ): Promise<AuthResult> {
    try {
      const configStatus = getSupabaseConfigStatus();
      if (!configStatus.isConfigured) {
        return {
          success: false,
          error: configStatus.error || 'Authentication service is not configured.'
        };
      }

      const cleanEmail = email.trim().toLowerCase();
      const cleanName = fullName.trim();

      if (!cleanEmail || !password) {
        return { success: false, error: 'Please provide both email address and password.' };
      }

      if (password.length < 6) {
        return { success: false, error: 'Password must be at least 6 characters long.' };
      }

      const { data, error } = await supabase.auth.signUp({
        email: cleanEmail,
        password,
        options: {
          data: {
            full_name: cleanName,
            name: cleanName
          }
        }
      });

      if (error) {
        let friendly = error.message;
        if (error.message.toLowerCase().includes('already registered')) {
          friendly = 'An account with this email address already exists. Please sign in instead.';
        }
        return { success: false, error: friendly };
      }

      if (data.user) {
        // Ensure profile row exists in public.profiles table
        const profileRes = await profileService.ensureProfile(data.user.id, {
          fullName: cleanName
        });

        const isAdmin = await this.checkIsAdmin(data.user);

        return {
          success: true,
          user: data.user,
          session: data.session,
          profile: profileRes.data,
          isAdmin
        };
      }

      return {
        success: false,
        error: 'Unable to complete registration. Please try again.'
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'An unexpected registration error occurred.'
      };
    }
  },

  /**
   * Log in an existing user (student or administrator) using Supabase Auth.
   */
  async login(email: string, password: string): Promise<AuthResult> {
    try {
      const configStatus = getSupabaseConfigStatus();
      if (!configStatus.isConfigured) {
        return {
          success: false,
          error: configStatus.error || 'Authentication service is not configured.'
        };
      }

      const cleanEmail = email.trim().toLowerCase();
      if (!cleanEmail || !password) {
        return { success: false, error: 'Please enter both your email address and password.' };
      }

      const { data, error } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password
      });

      if (error) {
        let friendly = error.message;
        if (error.message.toLowerCase().includes('invalid login credentials')) {
          friendly = 'Invalid email or password. Please check your credentials and try again.';
        } else if (error.message.toLowerCase().includes('email not confirmed')) {
          friendly = 'Your email address has not been confirmed yet. Please check your inbox.';
        }
        return { success: false, error: friendly };
      }

      if (data.user && data.session) {
        // Ensure profile exists
        const profileRes = await profileService.ensureProfile(data.user.id, {
          fullName: data.user.user_metadata?.full_name || data.user.user_metadata?.name
        });

        const isAdmin = await this.checkIsAdmin(data.user);

        return {
          success: true,
          user: data.user,
          session: data.session,
          profile: profileRes.data,
          isAdmin
        };
      }

      return {
        success: false,
        error: 'Login failed. Please verify your credentials.'
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'An unexpected error occurred during login.'
      };
    }
  },

  /**
   * Signs out the current user session from Supabase.
   */
  async logout(): Promise<void> {
    if (isSupabaseConfigured()) {
      try {
        await supabase.auth.signOut();
      } catch (err) {
        console.error('[AuthService] Sign out error:', err);
      }
    }
  },

  /**
   * Classifies Supabase recovery / password update errors into safe user-facing messages.
   */
  classifyRecoveryError(error: any): {
    kind:
      | 'expired'
      | 'reused'
      | 'invalid'
      | 'missing'
      | 'weak_password'
      | 'same_password'
      | 'service_unavailable'
      | 'rate_limited';
    message: string;
  } {
    const rawMessage = String(error?.message || '').trim();
    const rawCode = String(error?.code || '').trim().toLowerCase();
    const status = Number(error?.status || 0);
    const combined = `${rawCode} ${rawMessage}`.toLowerCase();

    if (rawCode === 'staging_recovery_unsupported' || status === 501) {
      return {
        kind: 'service_unavailable',
        message:
          rawMessage ||
          'Password reset email delivery is unavailable in the local PostgreSQL staging adapter. Configure Supabase Auth to issue and verify recovery links.'
      };
    }

    if (
      combined.includes('already been used') ||
      combined.includes('already used') ||
      combined.includes('reused') ||
      combined.includes('consumed') ||
      combined.includes('one-time')
    ) {
      return {
        kind: 'reused',
        message: 'This password reset link has already been used. Please request a new reset link.'
      };
    }

    if (rawCode === 'otp_expired' || combined.includes('expired')) {
      return {
        kind: 'expired',
        message: 'This password reset link is invalid or has expired. Please request a new password reset link.'
      };
    }

    if (combined.includes('different from the old password') || rawCode === 'same_password') {
      return {
        kind: 'same_password',
        message: 'Your new password must be different from your previous password.'
      };
    }

    if (combined.includes('password should be at least') || rawCode === 'weak_password') {
      return {
        kind: 'weak_password',
        message: rawMessage || 'Password does not meet security requirements.'
      };
    }

    if (
      status === 429 ||
      rawCode === 'over_email_send_rate_limit' ||
      combined.includes('rate limit') ||
      combined.includes('too many requests')
    ) {
      return {
        kind: 'rate_limited',
        message: 'Too many password reset requests. Please wait a few minutes and try again.'
      };
    }

    if (
      combined.includes('invalid') ||
      combined.includes('malformed') ||
      combined.includes('bad_jwt') ||
      combined.includes('token') ||
      combined.includes('unauthorized') ||
      combined.includes('session')
    ) {
      return {
        kind: 'invalid',
        message: 'This password reset link is invalid or has expired. Please request a new password reset link.'
      };
    }

    return {
      kind: 'invalid',
      message: rawMessage || 'Unable to process password reset request.'
    };
  },

  /**
   * Requests a password reset link from Supabase with strict same-origin redirect validation.
   * Defaults to the student `/reset-password` route (never `/admin`).
   */
  async requestPasswordReset(
    email: string,
    redirectPath = '/reset-password'
  ): Promise<{ success: boolean; message?: string; error?: string }> {
    try {
      const configStatus = getSupabaseConfigStatus();
      if (!configStatus.isConfigured) {
        return {
          success: false,
          error: configStatus.error || 'Authentication service is not configured.'
        };
      }

      const cleanEmail = String(email || '').trim().toLowerCase();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!cleanEmail || !emailRegex.test(cleanEmail)) {
        return { success: false, error: 'Please enter a valid email address.' };
      }

      const safeRedirectPath =
        typeof redirectPath === 'string' &&
        redirectPath.startsWith('/') &&
        !redirectPath.startsWith('//') &&
        !redirectPath.includes('\\')
          ? redirectPath
          : '/reset-password';

      const redirectUrl =
        typeof window !== 'undefined' && window.location?.origin
          ? `${window.location.origin}${safeRedirectPath}`
          : undefined;

      const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: redirectUrl
      });

      const genericSuccessMessage =
        'If an account exists for that email address, password reset instructions have been sent.';

      if (error) {
        const classified = this.classifyRecoveryError(error);
        const rawLower = String(error?.message || '').toLowerCase();
        if (
          rawLower.includes('user not found') ||
          rawLower.includes('not found') ||
          rawLower.includes('no user')
        ) {
          return { success: true, message: genericSuccessMessage };
        }
        return { success: false, error: classified.message };
      }

      return { success: true, message: genericSuccessMessage };
    } catch (err: any) {
      const classified = this.classifyRecoveryError(err);
      return {
        success: false,
        error: classified.message || 'Failed to send password reset request.'
      };
    }
  },

  /**
   * Verifies a password recovery token_hash via Supabase Auth OTP verification.
   */
  async verifyRecoveryTokenHash(
    tokenHash: string
  ): Promise<{
    success: boolean;
    user?: User | null;
    session?: Session | null;
    error?: string;
    errorKind?: string;
  }> {
    try {
      const configStatus = getSupabaseConfigStatus();
      if (!configStatus.isConfigured) {
        return {
          success: false,
          errorKind: 'service_unavailable',
          error: configStatus.error || 'Authentication service is not configured.'
        };
      }

      const cleanHash = String(tokenHash || '').trim();
      if (!cleanHash) {
        return {
          success: false,
          errorKind: 'missing',
          error: 'Password reset token is missing. Please request a new password reset link.'
        };
      }

      const { data, error } = await supabase.auth.verifyOtp({
        token_hash: cleanHash,
        type: 'recovery'
      });

      if (error) {
        const classified = this.classifyRecoveryError(error);
        return {
          success: false,
          errorKind: classified.kind,
          error: classified.message
        };
      }

      if (!data?.session && !data?.user) {
        return {
          success: false,
          errorKind: 'invalid',
          error: 'This password reset link is invalid or has expired. Please request a new password reset link.'
        };
      }

      return {
        success: true,
        user: data.user ?? data.session?.user ?? null,
        session: data.session ?? null
      };
    } catch (err: any) {
      const classified = this.classifyRecoveryError(err);
      return {
        success: false,
        errorKind: classified.kind,
        error: classified.message
      };
    }
  },

  /**
   * Updates the password for the current authenticated or recovery user session.
   */
  async updatePassword(
    newPassword: string
  ): Promise<{ success: boolean; error?: string; errorKind?: string }> {
    try {
      const configStatus = getSupabaseConfigStatus();
      if (!configStatus.isConfigured) {
        return {
          success: false,
          errorKind: 'service_unavailable',
          error: configStatus.error || 'Authentication service is not configured.'
        };
      }

      if (!newPassword || newPassword.length < 6) {
        return {
          success: false,
          errorKind: 'weak_password',
          error: 'Password must be at least 6 characters long.'
        };
      }

      const { data: sessionData, error: sessionErr } = await supabase.auth.getSession();
      if (sessionErr || !sessionData?.session) {
        return {
          success: false,
          errorKind: 'missing',
          error: 'Active authenticated or recovery session required. Please request a new reset link.'
        };
      }

      const { error } = await supabase.auth.updateUser({
        password: newPassword
      });

      if (error) {
        const classified = this.classifyRecoveryError(error);
        return {
          success: false,
          errorKind: classified.kind,
          error: classified.message
        };
      }

      return { success: true };
    } catch (err: any) {
      const classified = this.classifyRecoveryError(err);
      return {
        success: false,
        errorKind: classified.kind,
        error: classified.message || 'Failed to update password.'
      };
    }
  }
};

