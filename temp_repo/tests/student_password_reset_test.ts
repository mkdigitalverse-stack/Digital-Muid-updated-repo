/**
 * DIGITALMUID V4.3 — STUDENT PASSWORD RESET REGRESSION & SECURITY SUITE
 *
 * Strictly offline test suite (no external Supabase, no database, no Resend, no network calls).
 * Verifies all 13 required password-reset & regression scenarios across:
 *   - src/lib/supabase.ts (URL inspection + staging adapter fail-closed behavior)
 *   - src/services/authService.ts (student redirect, non-enumeration, OTP verification, error classification)
 *   - src/context/AppContext.tsx (PASSWORD_RECOVERY, refresh persistence, session isolation, completion)
 *   - src/pages/AuthPage.tsx & src/App.tsx (dedicated UI states, /forgot-password & /reset-password routing)
 *   - src/pages/AdminPage.tsx (preserved /admin login & admin reset isolation)
 *   - server.ts & server/pgStagingAdapter.js (SPA fallback paths & HTTP 501 staging endpoint)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import express from "express";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Configure offline environment BEFORE importing app modules
process.env.NODE_ENV = "test";
process.env.VITE_SUPABASE_URL = "https://mock-project-ref.supabase.co";
process.env.VITE_SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1vY2siLCJyb2xlIjoiYW5vbiJ9.mock_signature_1234567890";

// Minimal browser environment polyfill for offline Node testing
function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => {
      map.clear();
    }
  };
}

const mockLocalStorage = createMemoryStorage();
const mockSessionStorage = createMemoryStorage();
const replacedUrls: string[] = [];
const pushedUrls: string[] = [];

(globalThis as any).window = {
  __ENV__: {},
  localStorage: mockLocalStorage,
  sessionStorage: mockSessionStorage,
  location: {
    origin: "https://digitalmuid.in",
    pathname: "/",
    search: "",
    hash: ""
  },
  history: {
    replaceState: (_s: any, _t: string, url: string) => {
      replacedUrls.push(String(url));
    },
    pushState: (_s: any, _t: string, url: string) => {
      pushedUrls.push(String(url));
    }
  },
  addEventListener: () => {},
  removeEventListener: () => {},
  scrollTo: () => {}
};
(globalThis as any).document = { title: "Digital Muid" };
(globalThis as any).localStorage = mockLocalStorage;
(globalThis as any).sessionStorage = mockSessionStorage;

import {
  supabase,
  inspectRecoveryUrlState
} from "../src/lib/supabase";
import { authService } from "../src/services/authService";
import { AppContext } from "../src/context/AppContext";
import { AuthPage } from "../src/pages/AuthPage";
import { createStagingApiRouter } from "../server/pgStagingAdapter.js";

function withTimeout<T>(promise: Promise<T>, label: string, ms = 5000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`Timed out during ${label}`)), ms)
    )
  ]);
}

async function runTests() {
  console.log("=== STARTING STUDENT PASSWORD RESET REGRESSION SUITE ===");

  // -------------------------------------------------------------------------
  // Scenario 1 & 2: Student forgot-password request + /reset-password redirect
  // -------------------------------------------------------------------------
  {
    const calls: Array<{ email: string; options: any }> = [];
    const origReset = supabase.auth.resetPasswordForEmail;
    supabase.auth.resetPasswordForEmail = async (email: string, options?: any) => {
      calls.push({ email, options });
      return { data: {}, error: null };
    };

    try {
      const res = await authService.requestPasswordReset("  Student.One@Example.com ");
      assert.equal(res.success, true, "Valid student email should succeed");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].email, "student.one@example.com");
      assert.equal(
        calls[0].options?.redirectTo,
        "https://digitalmuid.in/reset-password",
        "Student reset must redirect strictly to /reset-password, never /admin"
      );
      assert.ok(
        res.message?.includes("If an account exists"),
        "Response must be non-enumerating"
      );

      // Malformed email rejected locally without network call
      const badEmail = await authService.requestPasswordReset("not-an-email");
      assert.equal(badEmail.success, false);
      assert.equal(calls.length, 1, "Invalid email must not call Supabase");

      // Open redirect attempts must fall back safely to /reset-password
      await authService.requestPasswordReset("student@example.com", "//evil.attacker.example/steal");
      assert.equal(
        calls[1].options?.redirectTo,
        "https://digitalmuid.in/reset-password",
        "Protocol-relative external redirect path must be rejected"
      );

      await authService.requestPasswordReset("student@example.com", "\\evil.example");
      assert.equal(
        calls[2].options?.redirectTo,
        "https://digitalmuid.in/reset-password",
        "Backslash redirect path must be rejected"
      );

      // Admin reset path stays /admin when requested explicitly
      await authService.requestPasswordReset("admin@digitalmuid.com", "/admin");
      assert.equal(
        calls[3].options?.redirectTo,
        "https://digitalmuid.in/admin",
        "Admin flow must preserve /admin redirect when explicitly requested"
      );

      // Non-existent account returns non-enumerating success
      supabase.auth.resetPasswordForEmail = async () => ({
        data: null,
        error: { message: "User not found" }
      });
      const unknownEmailRes = await authService.requestPasswordReset("nobody@example.com");
      assert.equal(unknownEmailRes.success, true);
      assert.ok(unknownEmailRes.message?.includes("If an account exists"));
    } finally {
      supabase.auth.resetPasswordForEmail = origReset;
    }
    console.log("PASS 1-2: Student forgot-password validation, non-enumeration, and /reset-password redirect");
  }

  // -------------------------------------------------------------------------
  // Scenario 3, 6, 7, 8, 9: URL token & error inspection + OTP verification
  // -------------------------------------------------------------------------
  {
    const hashRecovery = inspectRecoveryUrlState({
      pathname: "/reset-password",
      search: "",
      hash: "#access_token=secret_jwt_abc&refresh_token=ref_123&type=recovery"
    });
    assert.equal(hashRecovery.hasRecoveryToken, true);
    assert.equal(hashRecovery.hasError, false);
    assert.ok(
      !JSON.stringify(hashRecovery).includes("secret_jwt_abc"),
      "inspectRecoveryUrlState must never retain or expose raw tokens"
    );

    const tokenHashRecovery = inspectRecoveryUrlState({
      pathname: "/reset-password",
      search: "?token_hash=pkce_hash_xyz&type=recovery",
      hash: ""
    });
    assert.equal(tokenHashRecovery.hasRecoveryToken, true);
    assert.equal(tokenHashRecovery.hasTokenHash, true);

    const pkceCodeRecovery = inspectRecoveryUrlState({
      pathname: "/reset-password",
      search: "?code=auth_code_999",
      hash: ""
    });
    assert.equal(pkceCodeRecovery.hasRecoveryToken, true);
    assert.equal(pkceCodeRecovery.hasRecoveryCode, true);

    const expiredError = inspectRecoveryUrlState({
      pathname: "/reset-password",
      search: "",
      hash: "#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired"
    });
    assert.equal(expiredError.hasRecoveryToken, false);
    assert.equal(expiredError.hasError, true);
    assert.equal(expiredError.errorKind, "expired");

    const reusedError = inspectRecoveryUrlState({
      pathname: "/reset-password",
      search: "",
      hash: "#error=access_denied&error_description=This+token+has+already+been+used"
    });
    assert.equal(reusedError.hasError, true);
    assert.equal(reusedError.errorKind, "reused");

    const invalidError = inspectRecoveryUrlState({
      pathname: "/reset-password",
      search: "?error=invalid_request&error_description=Malformed+token",
      hash: ""
    });
    assert.equal(invalidError.hasError, true);
    assert.equal(invalidError.errorKind, "invalid");

    const missingToken = inspectRecoveryUrlState({
      pathname: "/reset-password",
      search: "",
      hash: ""
    });
    assert.equal(missingToken.hasRecoveryToken, false);
    assert.equal(missingToken.hasError, false);

    // authService.verifyRecoveryTokenHash checks
    const origVerifyOtp = supabase.auth.verifyOtp;
    try {
      const missingRes = await authService.verifyRecoveryTokenHash("");
      assert.equal(missingRes.success, false);
      assert.equal(missingRes.errorKind, "missing");

      supabase.auth.verifyOtp = async () => ({
        data: { user: null, session: null },
        error: { code: "otp_expired", message: "Token has expired or is invalid" }
      });
      const expiredVerifyRes = await authService.verifyRecoveryTokenHash("expired_hash_123");
      assert.equal(expiredVerifyRes.success, false);
      assert.equal(expiredVerifyRes.errorKind, "expired");

      supabase.auth.verifyOtp = async () => ({
        data: { user: null, session: null },
        error: { message: "Token has already been used" }
      });
      const reusedVerifyRes = await authService.verifyRecoveryTokenHash("reused_hash_123");
      assert.equal(reusedVerifyRes.success, false);
      assert.equal(reusedVerifyRes.errorKind, "reused");

      const mockRecoveryUser = { id: "user-rec-1", email: "student@example.com" };
      const mockRecoverySession = { access_token: "rec-tok", user: mockRecoveryUser };
      supabase.auth.verifyOtp = async (params: any) => {
        assert.equal(params.type, "recovery");
        return {
          data: { user: mockRecoveryUser, session: mockRecoverySession },
          error: null
        };
      };
      const validVerifyRes = await authService.verifyRecoveryTokenHash("valid_hash_123");
      assert.equal(validVerifyRes.success, true);
      assert.equal(validVerifyRes.user?.id, "user-rec-1");
    } finally {
      supabase.auth.verifyOtp = origVerifyOtp;
    }
    console.log("PASS 3/6/7/8/9 (URL/OTP): Recovery link classification and token verification");
  }

  // -------------------------------------------------------------------------
  // Scenario 5: authService.updatePassword & session enforcement
  // -------------------------------------------------------------------------
  {
    const origGetSession = supabase.auth.getSession;
    const origUpdateUser = supabase.auth.updateUser;
    try {
      // Missing session must fail closed
      supabase.auth.getSession = async () => ({ data: { session: null }, error: null });
      const noSessRes = await authService.updatePassword("ValidPass123!");
      assert.equal(noSessRes.success, false);
      assert.equal(noSessRes.errorKind, "missing");

      // Short password rejected
      const shortRes = await authService.updatePassword("12345");
      assert.equal(shortRes.success, false);
      assert.equal(shortRes.errorKind, "weak_password");

      // Valid recovery session updates password
      let updatedPwd: string | null = null;
      supabase.auth.getSession = async () => ({
        data: { session: { access_token: "rec-sess", user: { id: "user-rec-1" } } },
        error: null
      });
      supabase.auth.updateUser = async (attrs: any) => {
        updatedPwd = attrs.password;
        return { data: { user: { id: "user-rec-1" } }, error: null };
      };
      const okRes = await authService.updatePassword("StrongNewPass#2026");
      assert.equal(okRes.success, true);
      assert.equal(updatedPwd, "StrongNewPass#2026");

      // Same-password error from Supabase is cleanly classified
      supabase.auth.updateUser = async () => ({
        data: { user: null },
        error: { code: "same_password", message: "New password should be different from the old password." }
      });
      const sameRes = await authService.updatePassword("StrongNewPass#2026");
      assert.equal(sameRes.success, false);
      assert.equal(sameRes.errorKind, "same_password");
    } finally {
      supabase.auth.getSession = origGetSession;
      supabase.auth.updateUser = origUpdateUser;
    }
    console.log("PASS 5: authService.updatePassword guards and recovery password update");
  }

  // -------------------------------------------------------------------------
  // Scenario 10 & 11: Student login & Admin login separation & functionality
  // -------------------------------------------------------------------------
  {
    const origSignIn = supabase.auth.signInWithPassword;
    const origRpc = supabase.rpc;
    const origFrom = supabase.from;
    try {
      const studentUser = {
        id: "student-uuid-1",
        email: "student@example.com",
        app_metadata: {},
        user_metadata: { full_name: "Student One", role: "admin" }, // adversarial user_metadata!
        email_confirmed_at: "2026-01-01T00:00:00Z"
      };
      const studentSession = { access_token: "stud-jwt", user: studentUser };

      supabase.auth.signInWithPassword = async ({ email }: any) => ({
        data: { user: { ...studentUser, email }, session: studentSession },
        error: null
      });
      supabase.rpc = async () => ({ data: false, error: null });
      supabase.from = () => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: "student-uuid-1", full_name: "Student One" }, error: null }) }) }),
        upsert: () => ({ select: () => ({ single: async () => ({ data: { id: "student-uuid-1", full_name: "Student One" }, error: null }) }) })
      });

      const stuLogin = await authService.login("student@example.com", "StrongNewPass#2026");
      assert.equal(stuLogin.success, true, "Student login must succeed");
      assert.equal(stuLogin.isAdmin, false, "Student with spoofed user_metadata.role='admin' must NOT be admin");

      // Admin login check
      supabase.rpc = async () => ({ data: true, error: null });
      const adminUser = {
        id: "admin-uuid-1",
        email: "admin@digitalmuid.com",
        app_metadata: { role: "admin" },
        user_metadata: {},
        email_confirmed_at: "2026-01-01T00:00:00Z"
      };
      const adminIsAdmin = await authService.checkIsAdmin(adminUser as any);
      assert.equal(adminIsAdmin, true, "Verified admin login RPC must succeed");
    } finally {
      supabase.auth.signInWithPassword = origSignIn;
      supabase.rpc = origRpc;
      supabase.from = origFrom;
    }
    console.log("PASS 10-11: Student login and Admin login functional & role-isolated");
  }

  // -------------------------------------------------------------------------
  // Scenario 4 & 12: AuthPage SSR + App.tsx & server.ts route/refresh contracts
  // -------------------------------------------------------------------------
  {
    const authPageSrc = fs.readFileSync(path.resolve("src/pages/AuthPage.tsx"), "utf8");
    const appContextSrc = fs.readFileSync(path.resolve("src/context/AppContext.tsx"), "utf8");
    const appSrc = fs.readFileSync(path.resolve("src/App.tsx"), "utf8");
    const adminPageSrc = fs.readFileSync(path.resolve("src/pages/AdminPage.tsx"), "utf8");
    const serverSrc = fs.readFileSync(path.resolve("server.ts"), "utf8");

    // Verify Admin error string removed from student flow
    assert.ok(
      !appContextSrc.includes("Please provide an administrator email address"),
      "AppContext must not return administrator error copy in student flow"
    );
    // Verify AppContext never defaults requestPasswordReset to /admin
    assert.ok(
      appContextSrc.includes("redirectPath = '/reset-password'"),
      "AppContext requestPasswordReset default redirect must be /reset-password"
    );
    // Verify AuthPage uses requestStudentPasswordReset (not admin flow) and renders Set New Password before currentUser
    assert.ok(authPageSrc.includes("requestStudentPasswordReset"));
    assert.ok(authPageSrc.includes("completePasswordRecovery"));
    const resetBlockIdx = authPageSrc.indexOf("if (mode === 'reset' || isPasswordRecovery)");
    const currentUserBlockIdx = authPageSrc.indexOf("if (currentUser)");
    assert.ok(resetBlockIdx > 0 && currentUserBlockIdx > resetBlockIdx, "Recovery render branch must execute before normal currentUser portal branch");

    // Verify App.tsx has /forgot-password and /reset-password routes + recovery guard excluding /admin
    assert.ok(appSrc.includes("path === '/forgot-password'"));
    assert.ok(appSrc.includes("path === '/reset-password'"));
    assert.ok(appSrc.includes("isPasswordRecovery") && appSrc.includes("!isAdminRoute"));

    // Verify AdminPage explicitly scopes admin reset to '/admin'
    assert.ok(adminPageSrc.includes("requestPasswordReset(emailInput.trim(), '/admin')"));

    // Verify server.ts serves SPA HTML on direct refresh for both routes in dev and prod
    const forgotMatches = serverSrc.match(/"\/forgot-password"/g) || [];
    const resetMatches = serverSrc.match(/"\/reset-password"/g) || [];
    assert.ok(forgotMatches.length >= 2, "server.ts must serve /forgot-password in both dev and prod SPA allowlists");
    assert.ok(resetMatches.length >= 2, "server.ts must serve /reset-password in both dev and prod SPA allowlists");

    const baseContext: any = {
      currentUser: null,
      userProfile: null,
      isStudentAuthenticated: false,
      isAdminAuthenticated: false,
      isAuthLoading: false,
      isPasswordRecovery: false,
      passwordRecoveryError: null,
      clearPasswordRecoveryState: () => {},
      studentLogin: async () => ({ success: false }),
      studentRegister: async () => ({ success: false }),
      studentLogout: async () => {},
      requestStudentPasswordReset: async () => ({ success: true }),
      completePasswordRecovery: async () => ({ success: false }),
      adminLogout: async () => {}
    };

    const renderAuth = (mode: "login" | "register" | "forgot" | "reset", overrides: Record<string, any> = {}) =>
      renderToStaticMarkup(
        React.createElement(
          AppContext.Provider,
          { value: { ...baseContext, ...overrides } },
          React.createElement(AuthPage, {
            initialMode: mode,
            navigate: () => {}
          })
        )
      );

    // 1. Forgot password screen
    const forgotHtml = renderAuth("forgot");
    assert.ok(forgotHtml.includes("Forgot Password"), "Forgot route should render Forgot Password screen");
    assert.ok(forgotHtml.includes("Send Password Reset Link"));
    assert.ok(!forgotHtml.includes("administrator email"), "Student forgot screen must never ask for admin email");

    // 2. Active PASSWORD_RECOVERY session renders Set New Password form (NOT Student Learning Portal / Admin CMS)
    const activeRecoveryHtml = renderAuth("reset", {
      isPasswordRecovery: true,
      currentUser: { id: "user-rec-1", email: "student@example.com", user_metadata: {} }
    });
    assert.ok(activeRecoveryHtml.includes("Set New Password"), "Active PASSWORD_RECOVERY must render Set New Password screen");
    assert.ok(activeRecoveryHtml.includes("New Password"));
    assert.ok(activeRecoveryHtml.includes("Confirm New Password"));
    assert.ok(activeRecoveryHtml.includes("Update Password"));
    assert.ok(!activeRecoveryHtml.includes("Student Learning Portal"), "Recovery session must not fall through to Student Portal card");
    assert.ok(!activeRecoveryHtml.includes("Open Admin CMS"), "Student reset view must never render Admin CMS screen");

    // 3. Expired/invalid/reused link fails closed (does not render password form)
    const expiredResetHtml = renderAuth("reset", {
      isPasswordRecovery: false,
      passwordRecoveryError: "This password reset link is invalid or has expired. Please request a new password reset link."
    });
    assert.ok(expiredResetHtml.includes("Reset Link Unavailable"));
    assert.ok(expiredResetHtml.includes("invalid or has expired"));
    assert.ok(expiredResetHtml.includes("Request New Reset Link"));
    assert.ok(!expiredResetHtml.includes("Set New Password"), "Expired link must NEVER render password reset form");

    // 4. Missing token fails closed
    const missingResetHtml = renderAuth("reset");
    assert.ok(missingResetHtml.includes("Reset Link Unavailable"));
    assert.ok(!missingResetHtml.includes("Set New Password"), "Missing token must NEVER render password reset form");

    // 5. Ordinary logged-in student visiting /reset-password is NOT treated as recovery session
    const ordinaryLoggedInResetHtml = renderAuth("reset", {
      isPasswordRecovery: false,
      isStudentAuthenticated: true,
      currentUser: { id: "user-normal-1", email: "student@example.com", user_metadata: {} }
    });
    assert.ok(
      ordinaryLoggedInResetHtml.includes("No active password recovery link was detected"),
      "Ordinary logged-in session must NOT bypass recovery check on /reset-password"
    );
    assert.ok(ordinaryLoggedInResetHtml.includes("Go to Account Security"));
    assert.ok(!ordinaryLoggedInResetHtml.includes("Set New Password"));

    console.log("PASS 4 & 12: AuthPage SSR across all recovery/non-recovery states, App.tsx routing, and server.ts SPA contracts verified");
  }

  // -------------------------------------------------------------------------
  // Scenario 3, 4, 5, 8, 9 at AppContext Runtime State-Machine Contract Level
  // -------------------------------------------------------------------------
  {
    const appCtxSrc = fs.readFileSync(path.resolve("src/context/AppContext.tsx"), "utf8");
    // Verify PASSWORD_RECOVERY handling, ordinary SIGNED_IN clearing recovery, and refresh persistence
    assert.ok(appCtxSrc.includes("event === 'PASSWORD_RECOVERY'"));
    assert.ok(appCtxSrc.includes("dm_password_recovery_session"));
    assert.ok(
      appCtxSrc.includes("readRecoveryMarker()") && appCtxSrc.includes("writeRecoveryMarker("),
      "Recovery marker must persist across /reset-password refresh without storing raw tokens"
    );
    // Ensure recovery marker stores ONLY { active, userId, expiresAt } — never access_token / password
    const markerFnBlock = appCtxSrc.slice(
      appCtxSrc.indexOf("interface RecoverySessionMarker"),
      appCtxSrc.indexOf("function clearRecoveryMarker")
    );
    assert.ok(!markerFnBlock.includes("access_token") && !markerFnBlock.includes("password"));

    // Verify completePasswordRecovery fails closed if !isPasswordRecovery and logs out after success
    const completeBlock = appCtxSrc.slice(
      appCtxSrc.indexOf("const completePasswordRecovery"),
      appCtxSrc.indexOf("// Availability calculation")
    );
    assert.ok(completeBlock.includes("if (!isPasswordRecovery)"));
    assert.ok(completeBlock.includes("await authService.logout()"));
    assert.ok(completeBlock.includes("await handleSessionResolution(null)"));
    console.log("PASS 3/4/5/8/9 (AppContext state machine): Recovery session isolation & single-use logout verified");
  }

  // -------------------------------------------------------------------------
  // Scenario 13: Staging adapter explicit fail-closed behavior (client + server)
  // -------------------------------------------------------------------------
  {
    // 13a. Frontend staging transport
    (globalThis as any).window.__ENV__.STAGING_PG_ADAPTER = true;
    try {
      const resetRes = await supabase.auth.resetPasswordForEmail("student@example.com", {
        redirectTo: "https://digitalmuid.in/reset-password"
      });
      assert.equal(resetRes.data, null);
      assert.equal(resetRes.error?.status, 501);
      assert.equal(resetRes.error?.code, "STAGING_RECOVERY_UNSUPPORTED");

      const otpRes = await supabase.auth.verifyOtp({
        token_hash: "fake_hash",
        type: "recovery"
      });
      assert.equal(otpRes.data?.session, null);
      assert.equal(otpRes.error?.status, 501);
      assert.equal(otpRes.error?.code, "STAGING_RECOVERY_UNSUPPORTED");

      const serviceRes = await authService.requestPasswordReset("student@example.com");
      assert.equal(serviceRes.success, false, "authService must NOT silently succeed in staging adapter mode");
      assert.ok(serviceRes.error?.includes("staging adapter"));
    } finally {
      (globalThis as any).window.__ENV__.STAGING_PG_ADAPTER = false;
    }

    // 13b. Backend pgStagingAdapter Express router endpoints
    const prevAdapter = process.env.STAGING_PG_ADAPTER;
    const prevDbUrl = process.env.STAGING_DATABASE_URL;
    process.env.STAGING_PG_ADAPTER = "true";
    process.env.STAGING_DATABASE_URL = "postgresql://postgres:offline_test@127.0.0.1:5432/digitalmuid_v43_isolated_test";

    const app = express();
    app.use(express.json());
    app.use("/api/staging", createStagingApiRouter());

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });

    try {
      const addr = server.address() as any;
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const stagingResetResp = await withTimeout(
        fetch(`${baseUrl}/api/staging/auth/reset-password`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "student@example.com" })
        }),
        "staging reset-password POST"
      );
      assert.equal(stagingResetResp.status, 501);
      const stagingResetJson: any = await stagingResetResp.json();
      assert.equal(stagingResetJson.data, null);
      assert.equal(stagingResetJson.error?.code, "STAGING_RECOVERY_UNSUPPORTED");

      // Unauthenticated update-user must fail with 401
      const unauthUpdateResp = await withTimeout(
        fetch(`${baseUrl}/api/staging/auth/update-user`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: "ValidPassword123" })
        }),
        "staging unauthenticated update-user POST"
      );
      assert.equal(unauthUpdateResp.status, 401);
    } finally {
      if (prevAdapter === undefined) delete process.env.STAGING_PG_ADAPTER;
      else process.env.STAGING_PG_ADAPTER = prevAdapter;
      if (prevDbUrl === undefined) delete process.env.STAGING_DATABASE_URL;
      else process.env.STAGING_DATABASE_URL = prevDbUrl;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    console.log("PASS 13: Staging frontend transport and backend adapter fail closed with HTTP 501");
  }

  console.log("=== ALL STUDENT PASSWORD RESET TESTS PASSED ===");
}

runTests().catch((err) => {
  console.error("TEST FAILURE:", err);
  process.exit(1);
});
