import { Router } from "express";
import { db } from "@workspace/db";
import { usersTable, consentEventsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { clientIp } from "../lib/auth";
import { currentPrivacyPolicyVersion, privacyNoticeAvailable, consentRequired } from "../lib/popia";
import { approvedMrbPrivacyNotice } from "../lib/mrbPrivacyNotice";
import { hubMode } from "../lib/hub";

const router = Router();
router.get("/consent/notice", (_req, res) => {
  if (hubMode() !== "mrb") { res.status(404).json({error:"Not found"}); return; }
  res.setHeader("Cache-Control","no-store");
  const n = approvedMrbPrivacyNotice();
  res.json(n ? {available:true,version:n.version,notice:n.notice} : {available:false});
});

/**
 * GET /consent/status - what the signed-in user needs to accept.
 * The SPA also gets this via /auth/me; this is a lightweight direct check.
 */
router.get("/consent/status", requireAuth, (req, res) => {
  const version = req.dbUser?.consentVersion ?? null;
  res.json({
    privacyPolicyVersion: currentPrivacyPolicyVersion(),
    privacyNoticeAvailable: privacyNoticeAvailable(),
    consentVersion: version,
    consentRequired: consentRequired(version),
  });
});

/**
 * POST /consent - record that the signed-in user accepted the current privacy
 * policy. Writes an append-only consent_events row (with ip + user agent) and
 * denormalises the accepted version onto the user so the gate clears. Idempotent
 * per version: re-accepting the same version just logs another event.
 */
router.post("/consent", requireAuth, async (req, res) => {
  if(req.impersonatorId){res.status(403).json({error:"Only the account holder can acknowledge the privacy notice."});return;}
  const userId = req.userId!;
  const version = currentPrivacyPolicyVersion();
  if (hubMode() === "mrb") {
    if (!privacyNoticeAvailable()) {res.status(503).json({error:"The MRB privacy notice is not yet approved."});return;}
    if (req.body?.policyVersion !== version) {res.status(409).json({error:"The privacy notice has changed. Reload and read the new version."});return;}
  }

  const record = {
    userId,
    app: hubMode() === "mrb" ? "mrb" : "praxis",
    policyVersion: version,
    ip: clientIp(req as never),
    userAgent: (req.headers["user-agent"] as string | undefined) ?? null,
  };
  if (hubMode() === "mrb") {
    await db.transaction(async tx=>{
      await tx.insert(consentEventsTable).values(record);
      await tx.update(usersTable)
        .set({ consentVersion: version, consentedAt: new Date(), updatedAt: new Date() })
        .where(eq(usersTable.id, userId));
    });
  } else {
    await db.insert(consentEventsTable).values(record);
    await db.update(usersTable)
      .set({ consentVersion: version, consentedAt: new Date(), updatedAt: new Date() })
      .where(eq(usersTable.id, userId));
  }

  res.json({ ok: true, privacyPolicyVersion: version });
});

export default router;
