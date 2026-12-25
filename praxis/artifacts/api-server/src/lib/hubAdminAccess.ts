import { ROLE } from "./roles";
import { mfaSetupRequired } from "./mfaPolicy";

/**
 * The pure rule behind the MRB hub lock-down (kept free of database imports so it can be unit tested).
 * See hubLockdown.ts for how it is enforced on every API request.
 */

/** First path segments (after /api) that a hub admin may use. */
export const HUB_ADMIN_ALLOWED = new Set([
  "auth",          // sign in, sign out, who am I, password reset, MFA
  "mfa",
  "mrb-admin",     // the MRB admin tools themselves
  "practice",      // credentials, framework, tutoring (tutor assignment), reviews are read-only here
  "brand",         // theme and logo
  "notifications",
  "health", "healthz", "readyz", "ready",
]);

const GUARDED_ROLES = new Set<string>([ROLE.SUPER_ADMIN, ROLE.MRB_ADMIN]);

export function firstSegment(path: string): string {
  return path.replace(/^\/+/, "").split("/")[0]?.toLowerCase() ?? "";
}

/** Pure decision, exported for tests: may a user with this role call this API path in the MRB hub? */
/** Exact route/method allowlist for the restricted programme lead. */
export function programmeLeadMayCall(path: string, method: string): boolean {
  const p = path.toLowerCase().replace(/\/$/, "");
  const m = method.toUpperCase();
  if (m === "GET" && ["/auth/me","/brand/public","/brand/theme","/consent/status","/mrb-admin/cohort-start","/me/data-export","/healthz","/readyz"].includes(p)) return true;
  if (m === "POST" && ["/auth/logout","/auth/change-password","/auth/force-set-password","/consent","/me/deletion-request"].includes(p)) return true;
  if (m === "GET" && /^\/mrb-admin\/checkin\/cohorts\/[a-z0-9-]+$/.test(p)) return true;
  if (m === "POST" && /^\/mrb-admin\/cohort-start\/[a-z0-9-]+$/.test(p)) return true;
  return false;
}
export function hubAdminMayCall(role: string, path: string, method = "GET"): boolean {
  if (role === ROLE.MRB_PROGRAMME_LEAD) return programmeLeadMayCall(path, method);
  if (!GUARDED_ROLES.has(role)) return true;
  // Self-only download; no other account or data-rights administration route.
  if (method.toUpperCase() === "GET" && /^\/me\/data-export\/?$/i.test(path)) return true;
  return HUB_ADMIN_ALLOWED.has(firstSegment(path));
}


/** MRB owner enrollment is required before any privileged console API, not only in the UI.
 * Keep only the owner's own security setup, session and branding/health requests accessible. */
export function mrbOwnerMfaMayCall(user:{role:string;mfaEnabled?:boolean|null;email?:string|null},path:string,method:string):boolean {
  if (![ROLE.SUPER_ADMIN, ROLE.MRB_ADMIN].some(r=>r===user.role) || !mfaSetupRequired(user)) return true;
  const p = path.toLowerCase().replace(/\/$/, "");
  const m = method.toUpperCase();
  if (m === "GET" && ["/auth/me","/auth/mfa/factors","/brand/public","/brand/theme","/consent/status","/health","/healthz","/ready","/readyz","/notifications/unread-count"].includes(p)) return true;
  if (m === "POST" && ["/auth/logout","/auth/change-password","/auth/force-set-password","/consent",
    "/auth/mfa/totp/setup","/auth/mfa/totp/verify","/auth/mfa/email/setup","/auth/mfa/email/verify",
    "/auth/mfa/sms/setup","/auth/mfa/sms/verify","/auth/mfa/recovery/setup","/auth/mfa/recovery/verify",
    "/auth/mfa/passkey/register/options","/auth/mfa/passkey/register/verify"].includes(p)) return true;
  return false;
}
