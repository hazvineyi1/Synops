import type { RequestHandler } from "express";
import { db } from "@workspace/db";
import { usersTable, authSessionsTable } from "@workspace/db";
import { and, eq, gt, isNull } from "drizzle-orm";
import { SESSION_COOKIE } from "./auth";
import { hubMode } from "./hub";
import { hubAdminMayCall, mrbOwnerMfaMayCall } from "./hubAdminAccess";
import { consentRequired } from "./popia";
import { mrbConsentExempt } from "./mrbPrivacyNotice";

/**
 * MRB hub only (HUB_MODE=mrb). The platform owner (super_admin) and the MRB administrator (mrb_admin)
 * must see and reach the MRB hub and nothing else: no platform console, no partners, no other
 * organisations, no course authoring. This is enforced HERE, on the server, for every API request, so
 * hiding menu items in the web app is never the only protection.
 *
 * It is an allow-list: an admin may only call the paths below. Anything else answers 403. Non-admin learners and tutors retain all prior permissions. Signed-out requests are unchanged.
 * Every signed-in MRB request is checked so the dedicated programme-lead role cannot use any other API segment.
 */

export const hubAdminLockdown: RequestHandler = async (req, res, next) => {
  if (hubMode() !== "mrb") { next(); return; }
  // Consent is required for every signed-in role. These routes authenticate
  // the caller themselves and only read or write that caller's consent.
  if (
    (req.method === "POST" && /^\/consent\/?$/i.test(req.path)) ||
    (req.method === "GET" && /^\/consent\/(status|notice)\/?$/i.test(req.path))
  ) { next(); return; }
  // Restricted programme leads must be checked even on otherwise allowed segments.

  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) { next(); return; } // signed out: the route's own auth answers
  try {
    const [row] = await db
      .select({ role: usersTable.role, mfaEnabled: usersTable.mfaEnabled, email: usersTable.email, consentVersion: usersTable.consentVersion })
      .from(authSessionsTable)
      .innerJoin(usersTable, eq(usersTable.id, authSessionsTable.userId))
      .where(and(eq(authSessionsTable.token, token), isNull(authSessionsTable.revokedAt), gt(authSessionsTable.expiresAt, new Date())))
      .limit(1);
    if (row && !hubAdminMayCall(row.role, req.path, req.method)) {
      res.status(403).json({ error: "This area is not part of the MRB hub." });
      return;
    }
    if (row && !mrbOwnerMfaMayCall(row, req.path, req.method)) {
      res.status(403).json({ error: "Set up two-factor authentication before accessing Hub administration." });
      return;
    }
    if (row && consentRequired(row.consentVersion) && !mrbConsentExempt(req.path, req.method)) {
      res.status(403).json({error:"Read and acknowledge the current MRB privacy notice to continue.",code:"MRB_PRIVACY_ACKNOWLEDGEMENT_REQUIRED"});
      return;
    }
    next();
  } catch (err) {
    // Fail closed for admins is impossible without knowing the role; failing the request is safer
    // than letting an unknown session through to platform routes.
    req.log?.error({ err }, "hubAdminLockdown lookup failed");
    res.status(503).json({ error: "Please try again." });
  }
};
