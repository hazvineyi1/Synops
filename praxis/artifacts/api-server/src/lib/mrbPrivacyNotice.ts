import { createHash } from "node:crypto";

export type PrivacyNotice = { title: string; updated: string; sections: Array<{ heading: string; paragraphs: string[] }> };
type Config = { MRB_PRIVACY_NOTICE_JSON?: string; MRB_PRIVACY_NOTICE_APPROVED_SHA256?: string };
const MAX_POLICY_LENGTH = 50000;

export function parseMrbPrivacyNotice(raw?: string): { notice: PrivacyNotice; sha256: string; version: string } | null {
  if (!raw || raw.length > MAX_POLICY_LENGTH) return null;
  try {
    const o = JSON.parse(raw) as PrivacyNotice;
    if (typeof o.title !== "string" || !o.title.trim() || typeof o.updated !== "string" || !o.updated.trim() ||
      !Array.isArray(o.sections) || o.sections.length < 1 || o.sections.length > 30 ||
      o.sections.some(s=>!s || typeof s.heading !== "string" || !s.heading.trim() ||
        !Array.isArray(s.paragraphs) || s.paragraphs.length < 1 ||
        s.paragraphs.some(p=>typeof p !== "string" || !p.trim()))) return null;
    const notice = { title:o.title, updated:o.updated, sections:o.sections.map(s=>({heading:s.heading, paragraphs:s.paragraphs})) };
    // Hash canonical exact content; any change to notice text/date changes the
    // acceptance version, independent of app deployments or manual version guesses.
    const sha256 = createHash("sha256").update(JSON.stringify(notice), "utf8").digest("hex");
    return { notice, sha256, version: "mrb-" + sha256 };
  } catch { return null; }
}
export function approvedMrbPrivacyNotice(config: Config = process.env): ReturnType<typeof parseMrbPrivacyNotice> {
  const parsed = parseMrbPrivacyNotice(config.MRB_PRIVACY_NOTICE_JSON);
  // Never expose or accept a draft just because it is configured. A precise
  // separate owner-approved hash is required. The hash is NOT legal consent.
  if (!parsed || config.MRB_PRIVACY_NOTICE_APPROVED_SHA256?.trim() !== parsed.sha256) return null;
  return parsed;
}

export function mrbConsentExempt(path: string, method: string): boolean {
  const p = path.toLowerCase().replace(/\/$/,""), m = method.toUpperCase();
  if (m === "GET" && ["/auth/me","/auth/mfa/factors","/brand/public","/brand/theme","/consent/status","/consent/notice",
    "/health","/healthz","/ready","/readyz","/version","/me/data-export"].includes(p)) return true;
  if (m === "POST" && ["/auth/login","/auth/logout","/auth/mfa/challenge","/auth/forgot-password","/auth/reset-password",
    "/auth/change-password","/auth/force-set-password","/consent","/me/deletion-request","/mrb-admin/view-as-stop",
    "/auth/mfa/totp/setup","/auth/mfa/totp/verify","/auth/mfa/email/setup","/auth/mfa/email/verify",
    "/auth/mfa/sms/setup","/auth/mfa/sms/verify","/auth/mfa/recovery/setup","/auth/mfa/recovery/verify",
    "/auth/mfa/passkey/register/options","/auth/mfa/passkey/register/verify"].includes(p)) return true;
  return false;
}
