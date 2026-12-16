import { ROLE } from "./roles";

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
export function hubAdminMayCall(role: string, path: string): boolean {
  if (!GUARDED_ROLES.has(role)) return true;
  return HUB_ADMIN_ALLOWED.has(firstSegment(path));
}

