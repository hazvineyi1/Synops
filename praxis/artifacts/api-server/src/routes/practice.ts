import { MUTALE_UNAVAILABLE, validatedPhenomena, validatedFitQuestions } from "../lib/practicePhenomena";
import { Router } from "express";
import { randomBytes } from "crypto";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { requireAuth, requireSuperAdmin } from "../middlewares/requireAuth";
import { anthropic, withReservedMrbModelCall } from "@workspace/integrations-anthropic-ai";
import { authoriseMrbAiRequest, MRB_AI_UNAVAILABLE_MESSAGE } from "../lib/aiAllowance";
import { practiceCoachPersona } from "../lib/mrbCoach";
import { EXCLUDED_FRAMEWORKS, phenomenonById, lensById, catalogueForMatcher } from "../lib/practiceLibrary";
import { logAudit } from "../lib/audit";
import { FRAMEWORK_COMPETENCIES, FRAMEWORK_VERSION, LEGACY_CODE_TO_FRAMEWORK, ZIMBABWE_PROGRAMME, ZIMBABWE_NOTES } from "../lib/mrbFramework";
import { uploadObject, storageEnabled } from "../lib/supabaseStorage";
import { hubMode } from "../lib/hub";

/**
 * Practice Credentials engine (MRB executive programme, "Option 5" blended action-learning system).
 *
 * This is deliberately NOT a content LMS. A Practice Credential runs the reverse of a course:
 *   experience -> reflection makes learning visible -> theory names it -> evidence demonstrates it ->
 *   a human reviewer recognises it.
 * So the model is credential-first and reflection-first, never module/lesson/assessment. Candidates
 * choose credentials, justify and sequence them, capture reflection over time (Gibbs), collect
 * evidence, self-check against the gateway (G1/G2/G3), and submit a portfolio to an INDEPENDENT
 * reviewer who returns developmental feedback with a "reviewed" or "referred for resubmission"
 * outcome. No pass/fail, no percentages.
 *
 * Tables are created via POST /practice/_migrate (raw SQL) because the shared @workspace/db schema is
 * not editable from here (same approach as the Learning Hub). All queries are raw SQL via db.execute.
 */

const router = Router();

export const PRACTICE_DDL = `
CREATE TABLE IF NOT EXISTS practice_credentials (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  partner_id text NOT NULL,
  code text NOT NULL,
  title text NOT NULL,
  summary text,
  activity_brief text,
  gateway_guidance text,
  example_assignment text,
  sort integer NOT NULL DEFAULT 0,
  created_at timestamp NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS practice_credentials_partner_code_uq ON practice_credentials (partner_id, code);
-- A concrete, research-grounded "why this matters" for each credential, distinct from the one-line summary.
ALTER TABLE practice_credentials ADD COLUMN IF NOT EXISTS rationale text;

CREATE TABLE IF NOT EXISTS candidate_credentials (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  candidate_id text NOT NULL,
  credential_id text NOT NULL,
  partner_id text NOT NULL,
  sort integer NOT NULL DEFAULT 0,
  justification text,
  status text NOT NULL DEFAULT 'chosen',
  self_g1 boolean NOT NULL DEFAULT false,
  self_g2 boolean NOT NULL DEFAULT false,
  self_g3 boolean NOT NULL DEFAULT false,
  sequence_locked boolean NOT NULL DEFAULT false,
  reviewer_id text,
  submitted_at timestamp,
  reviewed_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS candidate_credentials_uq ON candidate_credentials (candidate_id, credential_id);

CREATE TABLE IF NOT EXISTS reflection_entries (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  candidate_credential_id text NOT NULL,
  stage text NOT NULL DEFAULT 'note',
  content text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now());
-- Authenticity provenance: how each reflection was actually captured, so a reviewer can trust that a
-- person did the thinking (typed live, over time) rather than pasting generated text in one sitting.
ALTER TABLE reflection_entries ADD COLUMN IF NOT EXISTS source text;
ALTER TABLE reflection_entries ADD COLUMN IF NOT EXISTS typed_ms integer;
ALTER TABLE reflection_entries ADD COLUMN IF NOT EXISTS paste_count integer DEFAULT 0;

CREATE TABLE IF NOT EXISTS evidence_items (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  candidate_credential_id text NOT NULL,
  kind text NOT NULL DEFAULT 'text',
  title text,
  body text,
  url text,
  created_at timestamp NOT NULL DEFAULT now());
ALTER TABLE evidence_items ADD COLUMN IF NOT EXISTS file_data text;
ALTER TABLE evidence_items ADD COLUMN IF NOT EXISTS file_type text;

-- Third-party attestation: a manager/peer/report confirms, via a magic link, that the real-world
-- leadership event genuinely happened and the candidate genuinely did it. The strongest anti-fake
-- signal, because it comes from outside the candidate's own account.
CREATE TABLE IF NOT EXISTS attestations (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  candidate_credential_id text NOT NULL,
  token text NOT NULL,
  relationship text,
  prompt text,
  attester_name text,
  status text NOT NULL DEFAULT 'pending',
  response_name text,
  response_role text,
  response_comment text,
  responded_at timestamp,
  created_at timestamp NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS attestations_token_idx ON attestations(token);

CREATE TABLE IF NOT EXISTS credential_reviews (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  candidate_credential_id text NOT NULL,
  reviewer_id text NOT NULL,
  g1 boolean NOT NULL DEFAULT false,
  g2 boolean NOT NULL DEFAULT false,
  g3 boolean NOT NULL DEFAULT false,
  outcome text NOT NULL DEFAULT 'reviewed',
  feedback text NOT NULL DEFAULT '',
  created_at timestamp NOT NULL DEFAULT now());
-- Inter-rater reliability: a calibration review is a second, blind opinion on an already-reviewed
-- portfolio. It never changes the candidate's outcome; it only measures whether reviewers agree.
ALTER TABLE credential_reviews ADD COLUMN IF NOT EXISTS calibration boolean NOT NULL DEFAULT false;

-- Reviewer certification: a gold-standard set of portfolios with an expert reference verdict. A
-- reviewer scores each blind, and must agree closely with the reference before reviewing live.
CREATE TABLE IF NOT EXISTS cert_items (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  candidate_credential_id text NOT NULL,
  ref_g1 boolean NOT NULL DEFAULT false,
  ref_g2 boolean NOT NULL DEFAULT false,
  ref_g3 boolean NOT NULL DEFAULT false,
  ref_outcome text NOT NULL DEFAULT 'reviewed',
  note text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamp NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS cert_attempts (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  reviewer_id text NOT NULL,
  item_id text NOT NULL,
  g1 boolean NOT NULL DEFAULT false,
  g2 boolean NOT NULL DEFAULT false,
  g3 boolean NOT NULL DEFAULT false,
  outcome text NOT NULL DEFAULT 'reviewed',
  agree_count integer NOT NULL DEFAULT 0,
  created_at timestamp NOT NULL DEFAULT now());

-- Issued credentials: when a portfolio is recognised, a portable, publicly verifiable record is minted.
-- The unguessable public_id is the shareable proof; anyone can check it at the issuer's verify page.
CREATE TABLE IF NOT EXISTS issued_credentials (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  candidate_credential_id text NOT NULL,
  public_id text NOT NULL,
  recipient_name text,
  credential_title text,
  issuer text NOT NULL DEFAULT 'Manchester Review Board',
  g1 boolean, g2 boolean, g3 boolean,
  revoked boolean NOT NULL DEFAULT false,
  issued_at timestamp NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS issued_credentials_public_idx ON issued_credentials(public_id);
CREATE UNIQUE INDEX IF NOT EXISTS issued_credentials_cc_idx ON issued_credentials(candidate_credential_id);

-- Connectivism: opt-in peer exemplars. After recognition a candidate may choose to share a headline and
-- a self-selected excerpt so peers working the same credential can learn from real practice. Strictly
-- author-written and optional, so nothing personal is exposed without the candidate's choice.
CREATE TABLE IF NOT EXISTS exemplars (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  candidate_credential_id text NOT NULL,
  credential_id text NOT NULL,
  partner_id text NOT NULL,
  author_name text,
  headline text NOT NULL,
  excerpt text,
  created_at timestamp NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS exemplars_cc_idx ON exemplars(candidate_credential_id);

-- The coach (Eve/Mutale) conversation, persisted so it becomes part of the portfolio: the learner's
-- messages, the coach's questions, its unprompted observations as the learner writes, and its analyses.
CREATE TABLE IF NOT EXISTS coach_messages (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  candidate_credential_id text NOT NULL,
  role text NOT NULL,
  content text NOT NULL,
  kind text NOT NULL DEFAULT 'chat',
  created_at timestamp NOT NULL DEFAULT now());
ALTER TABLE coach_messages ADD COLUMN IF NOT EXISTS candidate_credential_id text;
ALTER TABLE coach_messages ADD COLUMN IF NOT EXISTS role text;
ALTER TABLE coach_messages ADD COLUMN IF NOT EXISTS content text;
ALTER TABLE coach_messages ADD COLUMN IF NOT EXISTS kind text DEFAULT 'chat';
ALTER TABLE coach_messages ADD COLUMN IF NOT EXISTS created_at timestamp DEFAULT now();
CREATE INDEX IF NOT EXISTS coach_messages_cc_idx ON coach_messages(candidate_credential_id, created_at);

-- ── Asynchronous Learning Sets ──────────────────────────────────────────────────────────────────
-- A written, questions-first set: a member brings an experience, the group asks (round one accepts
-- ONLY questions), the author answers, and only then are lenses proposed. The structure enforces the
-- discipline instead of a live facilitator, and every question is a durable record of the asking skill.
CREATE TABLE IF NOT EXISTS learning_sets (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  partner_id text,
  title text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS learning_set_members (
  set_id text NOT NULL,
  user_id text NOT NULL,
  role text NOT NULL DEFAULT 'member',
  created_at timestamp NOT NULL DEFAULT now(),
  PRIMARY KEY (set_id, user_id));
CREATE TABLE IF NOT EXISTS learning_set_topics (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  set_id text NOT NULL,
  author_id text NOT NULL,
  title text NOT NULL,
  experience text NOT NULL,
  phenomenon text,
  round integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'questions',
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS learning_set_topics_set_idx ON learning_set_topics(set_id, updated_at);
CREATE TABLE IF NOT EXISTS learning_set_posts (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  topic_id text NOT NULL,
  author_id text NOT NULL,
  kind text NOT NULL,
  body text NOT NULL,
  round integer NOT NULL DEFAULT 1,
  created_at timestamp NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS learning_set_posts_topic_idx ON learning_set_posts(topic_id, created_at);

-- ── Framework for Advanced Leadership Practice (MRB, v2.1) ──────────────────────────────────────
-- Three layers: 12 Core Competencies (MRB-owned) / credentials (one primary competency, optional
-- secondary contributions) / programme-specific practice areas that group credentials. A credential
-- seeded from the framework but not yet authored is unpublished, so candidates never see an empty one.
ALTER TABLE practice_credentials ADD COLUMN IF NOT EXISTS learning_outcomes text;
ALTER TABLE practice_credentials ADD COLUMN IF NOT EXISTS framework_name text;
ALTER TABLE practice_credentials ADD COLUMN IF NOT EXISTS published boolean NOT NULL DEFAULT true;
CREATE TABLE IF NOT EXISTS framework_competencies (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  partner_id text NOT NULL,
  num integer NOT NULL,
  code text NOT NULL,
  title text NOT NULL,
  definition text,
  version text,
  created_at timestamp NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS framework_competencies_uq ON framework_competencies(partner_id, code);
CREATE TABLE IF NOT EXISTS credential_competencies (
  credential_id text NOT NULL,
  competency_id text NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  PRIMARY KEY (credential_id, competency_id));
CREATE TABLE IF NOT EXISTS practice_programmes (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  partner_id text NOT NULL,
  code text NOT NULL,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  notes text,
  created_at timestamp NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS practice_programmes_uq ON practice_programmes(partner_id, code);
CREATE TABLE IF NOT EXISTS practice_areas (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  programme_id text NOT NULL,
  code text NOT NULL,
  title text NOT NULL,
  sort integer NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS practice_areas_uq ON practice_areas(programme_id, code);
CREATE TABLE IF NOT EXISTS practice_area_credentials (
  area_id text NOT NULL,
  credential_id text NOT NULL,
  mandatory boolean NOT NULL DEFAULT false,
  is_new boolean NOT NULL DEFAULT false,
  note text,
  sort integer NOT NULL DEFAULT 0,
  PRIMARY KEY (area_id, credential_id));

-- Tutors: the framework has each candidate agree a learning plan with their tutor. Tutors coach and
-- never review their own candidates, so a tutor assignment also excludes that person from review.
CREATE TABLE IF NOT EXISTS tutor_assignments (
  candidate_id text NOT NULL,
  tutor_id text NOT NULL,
  partner_id text,
  created_at timestamp NOT NULL DEFAULT now(),
  PRIMARY KEY (candidate_id, tutor_id));
ALTER TABLE candidate_credentials ADD COLUMN IF NOT EXISTS plan_approved_by text;
ALTER TABLE candidate_credentials ADD COLUMN IF NOT EXISTS plan_approved_at timestamp;
`;

/** Rows helper: db.execute over a raw/parameterised sql template returns { rows }. */
async function rows<T = any>(q: any): Promise<T[]> {
  const r: any = await db.execute(q);
  return (r?.rows ?? []) as T[];
}

/**
 * Apply the practice schema one statement at a time (idempotent). Running each statement separately
 * avoids the "cannot insert multiple commands into a prepared statement" failure that a single
 * multi-statement execute can hit, and isolates any one failing statement instead of aborting the lot.
 * The DDL contains no semicolons inside string literals, so splitting on ";" is safe here.
 */
export async function runPracticeDDL(): Promise<void> {
  // Strip line comments first (they can contain semicolons), THEN split on ";". The real statements
  // have no semicolons inside string literals, so what remains splits cleanly into one command each.
  const cleaned = PRACTICE_DDL.replace(/--[^\n]*(\n|$)/g, "\n");
  const statements = cleaned.split(";").map((s) => s.trim()).filter((s) => s.length > 0);
  for (const stmt of statements) {
    // The schema is idempotent bootstrap: a single legacy/pre-existing table mismatch on one ALTER or
    // INDEX must not abort the whole provision. Log and continue; app reads/writes are already guarded.
    try {
      await db.execute(sql.raw(stmt));
    } catch (e: any) {
      console.warn("[runPracticeDDL] skipped a statement:", (e?.message || e), "::", stmt.slice(0, 80));
    }
  }
}

/** The partner a user belongs to: their own partnerId, else their organisation's partner. */
async function partnerOf(req: any): Promise<string | null> {
  const u = req.dbUser;
  if (u?.partnerId) return u.partnerId;
  const r = await rows<{ partner_id: string }>(sql`
    SELECT partner_id FROM organisations WHERE id = ${u?.organisationId ?? ""} LIMIT 1`);
  return r[0]?.partner_id ?? null;
}

const isStaff = (req: any) =>
  ["super_admin", "partner_admin", "org_admin", "coach", "instructional_designer"].includes(req.dbUser?.role);

// One-time schema bootstrap (super admin). Safe to re-run.
router.post("/practice/_migrate", requireAuth, requireSuperAdmin, async (_req, res) => {
  try {
    await runPracticeDDL();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Migration failed" });
  }
});

// ── Credential catalogue ──────────────────────────────────────────────────────
// GET /practice/credentials -- the credentials offered to this candidate's partner programme.
router.get("/practice/credentials", requireAuth, async (req, res) => {
  const pid = (typeof req.query.partnerId === "string" && req.query.partnerId && isStaff(req))
    ? req.query.partnerId
    : await partnerOf(req);
  if (!pid) { res.json([]); return; }
  // Staff see the whole catalogue (including unpublished framework credentials awaiting content).
  // Candidates see: the credentials of the partner's ACTIVE programme when one exists, otherwise the
  // published catalogue. A draft programme changes nothing for candidates.
  const staffView = isStaff(req) && req.query.all === "1";
  let active: { id: string }[] = [];
  try {
    active = await rows<{ id: string }>(sql`SELECT id FROM practice_programmes WHERE partner_id = ${pid} AND status = 'active'`);
  } catch { /* framework tables not migrated yet */ }
  const filter = staffView
    ? sql`TRUE`
    : active.length
      ? sql`pc.id IN (SELECT pac.credential_id FROM practice_area_credentials pac JOIN practice_areas pa ON pa.id = pac.area_id
                      JOIN practice_programmes pp ON pp.id = pa.programme_id WHERE pp.partner_id = ${pid} AND pp.status = 'active')`
      : sql`COALESCE(pc.published, true) = true`;
  let list: any[];
  try {
    list = await rows(sql`
      SELECT pc.id, pc.code, pc.title, pc.summary, pc.activity_brief, pc.gateway_guidance, pc.example_assignment, pc.rationale,
        pc.learning_outcomes, pc.framework_name, pc.published, pc.sort,
        (SELECT json_build_object('num', fc.num, 'title', fc.title) FROM credential_competencies ccm
           JOIN framework_competencies fc ON fc.id = ccm.competency_id
           WHERE ccm.credential_id = pc.id AND ccm.is_primary LIMIT 1) AS primary_competency,
        (SELECT COALESCE(json_agg(json_build_object('area', pa.title, 'mandatory', pac.mandatory) ORDER BY pa.sort), '[]'::json)
           FROM practice_area_credentials pac JOIN practice_areas pa ON pa.id = pac.area_id
           JOIN practice_programmes pp ON pp.id = pa.programme_id
           WHERE pac.credential_id = pc.id AND pp.status = 'active') AS practice_areas
      FROM practice_credentials pc WHERE pc.partner_id = ${pid} AND ${filter} ORDER BY pc.sort, pc.title`);
  } catch {
    // Pre-migration fallback: the original catalogue shape.
    list = await rows(sql`
      SELECT id, code, title, summary, activity_brief, gateway_guidance, example_assignment, rationale, sort
      FROM practice_credentials WHERE partner_id = ${pid} ORDER BY sort, title`);
  }
  res.json(list);
});

// ── Credential authoring (super admin) ────────────────────────────────────────
// A blank starter every new credential begins from, so a super admin shapes it rather than facing an
// empty form. The reflective structure ("stations": Experience -> Reflect -> Name it -> Try it, and the
// Gibbs moves) is a SHARED pedagogical framework applied to every credential, not per-credential data,
// so it is not part of this template.
const CREDENTIAL_TEMPLATE = {
  code: "",
  title: "New practice credential",
  summary: "One line on what this credential recognises.",
  activity_brief: "Complete an activity that demonstrates this capability in a real situation where something was genuinely at stake.",
  gateway_guidance: "How this is reviewed: the reviewer looks for evidence you actually did the thing, reflected on it honestly, named the idea it points to, and planned your next move. Pass or resubmit with developmental feedback — never a percentage.",
  example_assignment: "Example: a short account of a real decision or action you took, in your own words, with what you would do differently next time.",
  rationale: "Why this matters: a short, research-grounded note on why this capability distinguishes strong practice.",
};

// GET /practice/credentials/template -- the starter values for a new credential (super admin form prefill).
// Registered BEFORE the /:id route so "template" is not captured as an id.
router.get("/practice/credentials/template", requireAuth, requireSuperAdmin, async (_req, res) => {
  res.json(CREDENTIAL_TEMPLATE);
});

// GET /practice/credentials/one/:id -- a single credential (staff), for the in-place editor.
router.get("/practice/credentials/one/:id", requireAuth, async (req, res) => {
  if (!isStaff(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const [row] = await rows(sql`
    SELECT id, partner_id, code, title, summary, activity_brief, gateway_guidance, example_assignment, rationale, sort
    FROM practice_credentials WHERE id = ${req.params.id} LIMIT 1`);
  if (!row) { res.status(404).json({ error: "Not found" }); return; }
  // Framework fields are read separately so the editor still works before the framework migration runs.
  try {
    const [fw] = await rows<any>(sql`SELECT learning_outcomes, framework_name, published FROM practice_credentials WHERE id = ${req.params.id}`);
    const comps = await rows<any>(sql`
      SELECT fc.num, fc.title, ccm.is_primary FROM credential_competencies ccm
      JOIN framework_competencies fc ON fc.id = ccm.competency_id
      WHERE ccm.credential_id = ${req.params.id} ORDER BY ccm.is_primary DESC, fc.num`);
    Object.assign(row as any, fw ?? {}, { competencies: comps });
  } catch { /* pre-migration */ }
  res.json(row);
});

// POST /practice/credentials { partnerId, ...fields } -- create a credential for a partner from the
// template (any field supplied overrides the template default).
router.post("/practice/credentials", requireAuth, requireSuperAdmin, async (req, res) => {
  const b = req.body ?? {};
  const partnerId = typeof b.partnerId === "string" ? b.partnerId.trim() : "";
  if (!partnerId) { res.status(400).json({ error: "partnerId is required." }); return; }
  const pick = (v: unknown, fb: string) => (typeof v === "string" && v.trim() ? v.trim() : fb);
  const code = pick(b.code, `cred-${Date.now().toString(36)}`);
  const [mx] = await rows<{ m: number }>(sql`SELECT COALESCE(MAX(sort),0)+1 AS m FROM practice_credentials WHERE partner_id = ${partnerId}`);
  const sort = Number.isFinite(Number(b.sort)) ? Math.round(Number(b.sort)) : (mx?.m ?? 0);
  const [row] = await rows<{ id: string }>(sql`
    INSERT INTO practice_credentials (partner_id, code, title, summary, activity_brief, gateway_guidance, example_assignment, rationale, sort)
    VALUES (${partnerId}, ${code}, ${pick(b.title, CREDENTIAL_TEMPLATE.title)}, ${pick(b.summary, CREDENTIAL_TEMPLATE.summary)},
      ${pick(b.activity_brief, CREDENTIAL_TEMPLATE.activity_brief)}, ${pick(b.gateway_guidance, CREDENTIAL_TEMPLATE.gateway_guidance)},
      ${pick(b.example_assignment, CREDENTIAL_TEMPLATE.example_assignment)}, ${pick(b.rationale, CREDENTIAL_TEMPLATE.rationale)}, ${sort})
    ON CONFLICT (partner_id, code) DO NOTHING
    RETURNING id`);
  if (!row) { res.status(409).json({ error: "A credential with that code already exists for this partner." }); return; }
  await logAudit(req, "practice_credential.create", "practice_credential", row.id, { partnerId, code });
  res.status(201).json({ id: row.id });
});

// PATCH /practice/credentials/:id -- edit a credential's fields. Only the fields supplied are changed
// (COALESCE keeps the rest), so the editor can save the whole form or a single field.
router.patch("/practice/credentials/:id", requireAuth, requireSuperAdmin, async (req, res) => {
  const b = req.body ?? {};
  const val = (k: string) => (typeof b[k] === "string" ? String(b[k]) : null);
  const sortVal = Number.isFinite(Number(b.sort)) ? Math.round(Number(b.sort)) : null;
  const [row] = await rows<{ id: string }>(sql`
    UPDATE practice_credentials SET
      title = COALESCE(${val("title")}, title),
      code = COALESCE(${val("code")}, code),
      summary = COALESCE(${val("summary")}, summary),
      activity_brief = COALESCE(${val("activity_brief")}, activity_brief),
      gateway_guidance = COALESCE(${val("gateway_guidance")}, gateway_guidance),
      example_assignment = COALESCE(${val("example_assignment")}, example_assignment),
      rationale = COALESCE(${val("rationale")}, rationale),
      sort = COALESCE(${sortVal}, sort)
    WHERE id = ${req.params.id}
    RETURNING id`);
  if (!row) { res.status(404).json({ error: "Credential not found." }); return; }
  // Framework fields (separate statement so a pre-migration database still saves the core fields).
  const pub = typeof b.published === "boolean" ? b.published : null;
  if (val("learning_outcomes") !== null || pub !== null) {
    try {
      await db.execute(sql`UPDATE practice_credentials SET
        learning_outcomes = COALESCE(${val("learning_outcomes")}, learning_outcomes),
        published = COALESCE(${pub}, published)
        WHERE id = ${req.params.id}`);
    } catch { res.status(409).json({ error: "Run the practice migration first (framework fields missing)." }); return; }
  }
  await logAudit(req, "practice_credential.update", "practice_credential", row.id, {});
  res.json({ ok: true, id: row.id });
});

// DELETE /practice/credentials/:id -- remove a credential. Guarded: refuses if any candidate has chosen
// it, so a live programme can't lose a credential learners are working on.
router.delete("/practice/credentials/:id", requireAuth, requireSuperAdmin, async (req, res) => {
  const [inUse] = await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM candidate_credentials WHERE credential_id = ${req.params.id}`);
  if ((inUse?.n ?? 0) > 0) { res.status(409).json({ error: `In use by ${inUse.n} candidate(s); cannot delete.` }); return; }
  await rows(sql`DELETE FROM practice_credentials WHERE id = ${req.params.id}`);
  await logAudit(req, "practice_credential.delete", "practice_credential", req.params.id, {});
  res.json({ ok: true });
});

// ── Candidate credentials (chosen, justified, sequenced) ──────────────────────
// GET /practice/me -- the candidate's chosen credentials with progress + any returned feedback.
router.get("/practice/me", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const list = await rows(sql`
    SELECT cc.*, pc.code, pc.title, pc.summary, pc.activity_brief, pc.gateway_guidance, pc.example_assignment,
      (SELECT count(*)::int FROM reflection_entries r WHERE r.candidate_credential_id = cc.id) AS reflection_count,
      (CASE WHEN ${hubMode() === "mrb"} THEN 0 ELSE (SELECT count(*)::int FROM evidence_items e WHERE e.candidate_credential_id = cc.id) END) AS evidence_count,
      (SELECT COALESCE(json_object_agg(stage, c), '{}'::json) FROM (SELECT stage, count(*)::int c FROM reflection_entries WHERE candidate_credential_id = cc.id GROUP BY stage) s) AS stage_counts,
      (SELECT feedback FROM credential_reviews cr WHERE cr.candidate_credential_id = cc.id ORDER BY cr.created_at DESC LIMIT 1) AS latest_feedback,
      (SELECT outcome FROM credential_reviews cr WHERE cr.candidate_credential_id = cc.id ORDER BY cr.created_at DESC LIMIT 1) AS latest_outcome,
      (SELECT public_id FROM issued_credentials ic WHERE ic.candidate_credential_id = cc.id AND ic.revoked = false LIMIT 1) AS credential_public_id
    FROM candidate_credentials cc
    JOIN practice_credentials pc ON pc.id = cc.credential_id
    WHERE cc.candidate_id = ${uid}
    ORDER BY cc.sort, cc.created_at`);
  res.json(list);
});

// POST /practice/me/credentials -- choose a credential (with justification + order).
// Longest single reflection entry the Hub accepts (about 3,300 words). The Hub never trims a
// candidate's words; an over-long entry is refused with a clear message instead. The page checks
// this first, so a refused save is never left queued on the candidate's device.
const MRB_REFLECTION_MAX = 20000;
const MRB_TOO_LONG = "This entry is longer than 20,000 characters. Split it into two entries and save each one.";

router.post("/practice/me/credentials", requireAuth, async (req, res) => {
  if (hubMode() === "mrb" && req.dbUser?.role !== "learner") { res.status(403).json({ error: "Only a learner can choose their own credential." }); return; }
  const uid = req.userId!;
  const { credentialId, justification, sort } = req.body ?? {};
  if (!credentialId) { res.status(400).json({ error: "credentialId is required" }); return; }
  if (typeof credentialId !== "string") { res.status(400).json({ error: "credentialId is required" }); return; }
  const cred = await rows<{ partner_id: string; published: boolean | null }>(sql`SELECT partner_id, published FROM practice_credentials WHERE id = ${credentialId} LIMIT 1`);
  // In the Hub a candidate can only take up a credential MRB has published, in MRB's own catalogue.
  if (!cred[0] || (hubMode() === "mrb" && (cred[0].partner_id !== req.dbUser?.partnerId || cred[0].published !== true))) { res.status(404).json({ error: "Credential not found" }); return; }
  const inserted = await rows(sql`
    INSERT INTO candidate_credentials (candidate_id, credential_id, partner_id, sort, justification, status)
    VALUES (${uid}, ${credentialId}, ${cred[0].partner_id}, ${Number(sort) || 0}, ${justification ?? null}, 'chosen')
    ON CONFLICT (candidate_id, credential_id) DO UPDATE SET justification = EXCLUDED.justification, sort = EXCLUDED.sort, updated_at = now()
    RETURNING *`);
  res.status(201).json(inserted[0]);
});

// PATCH /practice/me/credentials/:id -- reorder / justify / self-check / lock. The candidate can
// reorder freely until they lock (they lock after settling their first two, per programme rule).
router.patch("/practice/me/credentials/:id", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const own = await rows<{ id: string; sequence_locked: boolean }>(sql`
    SELECT id, sequence_locked FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  const { sort, justification, selfG1, selfG2, selfG3, lockSequence, start } = req.body ?? {};
  await db.execute(sql`
    UPDATE candidate_credentials SET
      sort = COALESCE(${sort ?? null}, sort),
      justification = COALESCE(${justification ?? null}, justification),
      self_g1 = COALESCE(${typeof selfG1 === "boolean" ? selfG1 : null}, self_g1),
      self_g2 = COALESCE(${typeof selfG2 === "boolean" ? selfG2 : null}, self_g2),
      self_g3 = COALESCE(${typeof selfG3 === "boolean" ? selfG3 : null}, self_g3),
      sequence_locked = COALESCE(${lockSequence === true ? true : null}, sequence_locked),
      status = CASE WHEN ${start === true} AND status = 'chosen' THEN 'in_progress' ELSE status END,
      updated_at = now()
    WHERE id = ${req.params.id} AND candidate_id = ${uid}`);
  const upd = await rows(sql`SELECT * FROM candidate_credentials WHERE id = ${req.params.id}`);
  res.json(upd[0]);
});

// ── Reflection entries (Gibbs, captured over time and in bits) ─────────────────
router.get("/practice/me/credentials/:id/reflections", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  const list = await rows(sql`SELECT id, stage, content, created_at FROM reflection_entries WHERE candidate_credential_id = ${req.params.id} ORDER BY created_at`);
  res.json(list);
});
// The Hub's copyable portfolio includes the candidate's explicit theory selections, not AI chat.
router.get("/practice/me/credentials/:id/portfolio-theories", requireAuth, async (req, res) => {
  if (hubMode() !== "mrb") { res.sendStatus(404); return; }
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${req.userId!} AND partner_id = ${req.dbUser?.partnerId ?? ""} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  const selections = await rows(sql`SELECT content, created_at FROM coach_messages WHERE candidate_credential_id = ${req.params.id} AND role = 'learner' AND kind = 'lens' ORDER BY created_at, id`);
  res.set("Cache-Control","no-store").json(selections);
});
router.post("/practice/me/credentials/:id/reflections", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  const { stage, content, source, typedMs, pasteCount, requestId } = req.body ?? {};
  const saveId = hubMode() === "mrb" && typeof requestId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) ? requestId.toLowerCase() : null;
  if (!content || !String(content).trim()) { res.status(400).json({ error: "content is required" }); return; }
  if (hubMode() === "mrb" && String(content).length > MRB_REFLECTION_MAX) { res.status(413).json({ error: MRB_TOO_LONG }); return; }
  if (stage != null && (typeof stage !== "string" || stage.length > 40)) { res.status(400).json({ error: "stage is not valid" }); return; }
  // Provenance is a best-effort trust signal, never a gate: 'typed' (live, in-app), 'pasted', or null.
  const src = source === "pasted" || source === "typed" || source === "whatsapp" || source === "coached" ? source : null;
  const tms = Number.isFinite(Number(typedMs)) ? Math.max(0, Math.min(3_600_000, Math.round(Number(typedMs)))) : null;
  const pc = Number.isFinite(Number(pasteCount)) ? Math.max(0, Math.min(999, Math.round(Number(pasteCount)))) : 0;
  const ins = await rows(sql`
    INSERT INTO reflection_entries (id, candidate_credential_id, stage, content, source, typed_ms, paste_count)
    VALUES (COALESCE(${saveId}::text, gen_random_uuid()::text), ${req.params.id}, ${stage || "note"}, ${hubMode() === "mrb" ? String(content) : String(content).slice(0, 8000)}, ${src}, ${tms}, ${pc})
    ON CONFLICT (id) DO NOTHING RETURNING *`);
  if (!ins[0]) {
    const existing = await rows(sql`SELECT * FROM reflection_entries WHERE id = ${saveId} AND candidate_credential_id = ${req.params.id} AND stage = ${stage || "note"} AND content = ${String(content)} LIMIT 1`);
    if (!existing[0]) { res.status(409).json({ error: "This save could not be matched to your reflection." }); return; }
    res.json(existing[0]); return;
  }
  res.status(201).json(ins[0]);
});

// Commit both parts together. An interrupted response can replay the same queued IDs.
router.post("/practice/me/credentials/:id/reflections/expectation-outcome", requireAuth, async (req, res) => {
  if (hubMode() !== "mrb") { res.sendStatus(404); return; }
  const credentialId = req.params.id;
  const { expectation, outcome, expectationId, outcomeId, source, typedMs, pasteCount } = req.body ?? {};
  if (typeof expectation !== "string" || typeof outcome !== "string" || (!expectation.trim() && !outcome.trim())) {
    res.status(400).json({ error: "Enter an expectation or an outcome." }); return;
  }
  const entries = [
    { stage: "prediction", content: expectation.trim(), id: expectationId },
    { stage: "surprise", content: outcome.trim(), id: outcomeId },
  ].filter((entry) => entry.content);
  if (entries.some((entry) => entry.content.length > MRB_REFLECTION_MAX)) { res.status(413).json({ error: MRB_TOO_LONG }); return; }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (entries.some(({ id }) => typeof id !== "string" || !uuid.test(id)) ||
      new Set(entries.map(({ id }) => id.toLowerCase())).size !== entries.length) {
    res.status(400).json({ error: "Invalid reflection save ID." }); return;
  }
  const src = source === "pasted" || source === "typed" ? source : null;
  const tms = Number.isFinite(Number(typedMs)) ? Math.max(0, Math.min(3_600_000, Math.round(Number(typedMs)))) : null;
  const pc = Number.isFinite(Number(pasteCount)) ? Math.max(0, Math.min(999, Math.round(Number(pasteCount)))) : 0;
  const conflict = new Error("Could not match a reflection save.");
  try {
    const saved = await db.transaction(async (tx) => {
      const own = await tx.execute(sql`SELECT id FROM candidate_credentials WHERE id = ${credentialId} AND candidate_id = ${req.userId!} FOR UPDATE`);
      if (!own.rows.length) return false;
      for (const entry of entries) {
        const rowId = entry.id.toLowerCase();
        await tx.execute(sql`
          INSERT INTO reflection_entries (id, candidate_credential_id, stage, content, source, typed_ms, paste_count)
          VALUES (${rowId}, ${credentialId}, ${entry.stage}, ${entry.content}, ${src}, ${tms}, ${pc})
          ON CONFLICT (id) DO NOTHING`);
        const match = await tx.execute(sql`SELECT id FROM reflection_entries WHERE id = ${rowId} AND candidate_credential_id = ${credentialId} AND stage = ${entry.stage} AND content = ${entry.content} LIMIT 1`);
        if (!match.rows.length) throw conflict;
      }
      return true;
    });
    if (!saved) { res.sendStatus(404); return; }
    res.json({ saved: true });
  } catch (error) {
    if (error !== conflict) { res.status(503).json({ error: "Save temporarily unavailable. Try syncing again." }); return; }
    res.status(409).json({ error: "Could not match a reflection save." });
  }
});

// ── Attestation (third-party corroboration via magic link) ─────────────────────
// The candidate creates a request and shares the link with a real witness themselves (WhatsApp,
// email, in person). We do not send anything on the candidate's behalf.
router.get("/practice/me/credentials/:id/attestations", requireAuth, async (req, res) => {
  if (hubMode() === "mrb") { res.setHeader("Cache-Control", "private, no-store"); res.status(410).json({ error: "Witness confirmations belong in the official MRB portal." }); return; }
  const uid = req.userId!;
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  const list = await rows(sql`SELECT id, token, relationship, prompt, attester_name, status, response_name, response_role, response_comment, responded_at, created_at FROM attestations WHERE candidate_credential_id = ${req.params.id} ORDER BY created_at DESC`);
  res.json(list);
});

router.post("/practice/me/credentials/:id/attestations", requireAuth, async (req, res) => {
  if (hubMode() === "mrb") { res.setHeader("Cache-Control", "private, no-store"); res.status(410).json({ error: "Witness confirmations belong in the official MRB portal." }); return; }
  const uid = req.userId!;
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  const { relationship, prompt, attesterName } = req.body ?? {};
  if (!prompt || !String(prompt).trim()) { res.status(400).json({ error: "prompt is required" }); return; }
  const rel = ["manager", "peer", "report", "other"].includes(relationship) ? relationship : "other";
  const token = randomBytes(24).toString("hex");
  const ins = await rows(sql`
    INSERT INTO attestations (candidate_credential_id, token, relationship, prompt, attester_name)
    VALUES (${req.params.id}, ${token}, ${rel}, ${String(prompt).slice(0, 1000)}, ${attesterName ? String(attesterName).slice(0, 200) : null})
    RETURNING id, token, relationship, prompt, attester_name, status, created_at`);
  res.status(201).json(ins[0]);
});

router.delete("/practice/me/attestations/:aid", requireAuth, async (req, res) => {
  if (hubMode() === "mrb") { res.setHeader("Cache-Control", "private, no-store"); res.status(410).json({ error: "Witness confirmations belong in the official MRB portal." }); return; }
  const uid = req.userId!;
  const own = await rows(sql`
    SELECT a.id FROM attestations a JOIN candidate_credentials cc ON cc.id = a.candidate_credential_id
    WHERE a.id = ${req.params.aid} AND cc.candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  await db.execute(sql`DELETE FROM attestations WHERE id = ${req.params.aid}`);
  res.json({ ok: true });
});

// PUBLIC (no auth): verify an issued credential by its shareable public id. This is the page anyone
// (an employer, a registry) checks to confirm the credential is real and current.
router.get("/practice/verify/:publicId", async (req, res) => {
  const r = await rows(sql`SELECT public_id, recipient_name, credential_title, issuer, g1, g2, g3, revoked, issued_at FROM issued_credentials WHERE public_id = ${req.params.publicId} LIMIT 1`);
  if (!r[0]) { res.status(404).json({ error: "No credential with that id." }); return; }
  res.json({ ...r[0], ...(await frameworkFacts(req.params.publicId, (r[0] as any).issued_at)) });
});

/**
 * Framework facts for an issued credential, when its credential is linked to a framework: the
 * competencies it develops (primary first) and, under MRB framework v2.1, a ten-year validity period.
 * Empty for credentials outside a framework, so other programmes' certificates are unchanged.
 */
async function frameworkFacts(publicId: string, issuedAt: string): Promise<{ competencies?: { num: number; title: string; primary: boolean }[]; framework?: string; valid_until?: string }> {
  try {
    const comps = await rows<{ num: number; title: string; primary: boolean; version: string | null }>(sql`
      SELECT fc.num, fc.title, ccm.is_primary AS primary, fc.version
      FROM issued_credentials ic
      JOIN candidate_credentials cc ON cc.id = ic.candidate_credential_id
      JOIN credential_competencies ccm ON ccm.credential_id = cc.credential_id
      JOIN framework_competencies fc ON fc.id = ccm.competency_id
      WHERE ic.public_id = ${publicId}
      ORDER BY ccm.is_primary DESC, fc.num`);
    if (!comps.length) return {};
    const until = new Date(issuedAt);
    until.setFullYear(until.getFullYear() + 10);
    return {
      competencies: comps.map(({ num, title, primary }) => ({ num, title, primary })),
      framework: `Framework for Advanced Leadership Practice v${comps[0].version ?? FRAMEWORK_VERSION}`,
      valid_until: until.toISOString(),
    };
  } catch {
    return {};
  }
}

// PUBLIC (no auth): the same credential as an Open Badges style assertion, for machine verification.
router.get("/practice/verify/:publicId/assertion", async (req, res) => {
  const r = await rows<{ public_id: string; recipient_name: string | null; credential_title: string | null; issuer: string; revoked: boolean; issued_at: string }>(sql`SELECT public_id, recipient_name, credential_title, issuer, revoked, issued_at FROM issued_credentials WHERE public_id = ${req.params.publicId} LIMIT 1`);
  if (!r[0]) { res.status(404).json({ error: "No credential with that id." }); return; }
  const fw = await frameworkFacts(r[0].public_id, r[0].issued_at);
  res.json({
    ...(fw.valid_until ? { validUntil: fw.valid_until } : {}),
    "@context": ["https://www.w3.org/ns/credentials/v2", "https://purl.imsglobal.org/spec/ob/v3p0/context.json"],
    type: ["VerifiableCredential", "OpenBadgeCredential"],
    issuer: { type: "Profile", name: r[0].issuer },
    validFrom: r[0].issued_at,
    credentialStatus: r[0].revoked ? "revoked" : "valid",
    credentialSubject: {
      type: "AchievementSubject",
      name: r[0].recipient_name,
      achievement: {
        type: "Achievement",
        name: r[0].credential_title,
        criteria: { narrative: "Recognised through a reviewed practice portfolio judged against three gateways: relevant activity, personal contribution, and learning from practice." },
        ...(fw.competencies ? { alignment: fw.competencies.map((c) => ({ type: ["Alignment"], targetName: c.title, targetFramework: fw.framework, targetCode: String(c.num) })) } : {}),
      },
    },
  });
});

// PUBLIC (no auth): the witness opens their magic link and sees only who is asking, and for what.
router.get("/practice/attest/:token", async (req, res) => {
  if (hubMode() === "mrb") { res.setHeader("Cache-Control", "private, no-store"); res.status(410).json({ error: "Witness confirmations belong in the official MRB portal." }); return; }
  const found = await rows(sql`
    SELECT a.relationship, a.prompt, a.status, a.response_name, a.response_role, a.response_comment, a.responded_at,
      pc.title AS credential_title, u.first_name AS candidate_first_name
    FROM attestations a
    JOIN candidate_credentials cc ON cc.id = a.candidate_credential_id
    JOIN practice_credentials pc ON pc.id = cc.credential_id
    JOIN users u ON u.id = cc.candidate_id
    WHERE a.token = ${req.params.token} LIMIT 1`);
  if (!found[0]) { res.status(404).json({ error: "This attestation link is not valid." }); return; }
  res.json(found[0]);
});

// PUBLIC (no auth): the witness confirms or declines. One response only.
router.post("/practice/attest/:token", async (req, res) => {
  if (hubMode() === "mrb") { res.setHeader("Cache-Control", "private, no-store"); res.status(410).json({ error: "Witness confirmations belong in the official MRB portal." }); return; }
  const found = await rows<{ id: string; status: string }>(sql`SELECT id, status FROM attestations WHERE token = ${req.params.token} LIMIT 1`);
  if (!found[0]) { res.status(404).json({ error: "This attestation link is not valid." }); return; }
  if (found[0].status !== "pending") { res.status(409).json({ error: "This attestation has already been answered." }); return; }
  const { name, role, comment, decision } = req.body ?? {};
  const status = decision === "confirm" ? "confirmed" : decision === "decline" ? "declined" : null;
  if (!status) { res.status(400).json({ error: "decision must be confirm or decline" }); return; }
  if (!name || !String(name).trim()) { res.status(400).json({ error: "Please enter your name." }); return; }
  await db.execute(sql`
    UPDATE attestations SET status = ${status}, response_name = ${String(name).slice(0, 200)},
      response_role = ${role ? String(role).slice(0, 200) : null}, response_comment = ${comment ? String(comment).slice(0, 2000) : null},
      responded_at = now() WHERE token = ${req.params.token}`);
  res.json({ ok: true, status });
});

// ── Peer exemplars (connectivism) ─────────────────────────────────────────────
// The candidate's own exemplar for a credential (their shared version, if any).
router.get("/practice/me/credentials/:id/exemplar", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  const r = await rows(sql`SELECT id, headline, excerpt, author_name FROM exemplars WHERE candidate_credential_id = ${req.params.id} LIMIT 1`);
  res.json(r[0] ?? null);
});

// Share (or update) an exemplar. Only for a recognised credential; author-written headline + excerpt.
router.post("/practice/me/credentials/:id/exemplar", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const cc = await rows<{ credential_id: string; partner_id: string; status: string }>(sql`SELECT credential_id, partner_id, status FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!cc[0]) { res.status(404).json({ error: "Not found" }); return; }
  if (cc[0].status !== "reviewed") { res.status(400).json({ error: "You can share an exemplar once your credential is recognised." }); return; }
  const { headline, excerpt, anonymous } = req.body ?? {};
  if (!headline || !String(headline).trim()) { res.status(400).json({ error: "A short headline is required." }); return; }
  let author: string | null = null;
  if (!anonymous) {
    const u = await rows<{ first_name: string | null; last_name: string | null }>(sql`SELECT first_name, last_name FROM users WHERE id = ${uid} LIMIT 1`);
    author = [u[0]?.first_name, u[0]?.last_name].filter(Boolean).join(" ") || null;
  }
  await db.execute(sql`
    INSERT INTO exemplars (candidate_credential_id, credential_id, partner_id, author_name, headline, excerpt)
    VALUES (${req.params.id}, ${cc[0].credential_id}, ${cc[0].partner_id}, ${author}, ${String(headline).slice(0, 200)}, ${excerpt ? String(excerpt).slice(0, 1200) : null})
    ON CONFLICT (candidate_credential_id) DO UPDATE SET author_name = EXCLUDED.author_name, headline = EXCLUDED.headline, excerpt = EXCLUDED.excerpt, created_at = now()`);
  res.json({ ok: true });
});

router.delete("/practice/me/credentials/:id/exemplar", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  await db.execute(sql`DELETE FROM exemplars WHERE candidate_credential_id = ${req.params.id}`);
  res.json({ ok: true });
});

// Peer exemplars for a credential, within the candidate's own programme. Learn from real practice.
router.get("/practice/exemplars/:credentialId", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const pid = await partnerOf(req);
  if (!pid) { res.json([]); return; }
  const list = await rows(sql`
    SELECT e.headline, e.excerpt, e.author_name, e.created_at
    FROM exemplars e
    WHERE e.credential_id = ${req.params.credentialId} AND e.partner_id = ${pid}
      AND e.candidate_credential_id NOT IN (SELECT id FROM candidate_credentials WHERE candidate_id = ${uid})
    ORDER BY e.created_at DESC LIMIT 12`);
  res.json(list);
});

// ── Evidence items ─────────────────────────────────────────────────────────────
router.get("/practice/me/credentials/:id/evidence", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  if (hubMode() === "mrb") { res.setHeader("Cache-Control", "private, no-store"); res.json([]); return; }
  const list = await rows(sql`SELECT id, kind, title, body, url, created_at FROM evidence_items WHERE candidate_credential_id = ${req.params.id} ORDER BY created_at`);
  res.json(list);
});
router.post("/practice/me/credentials/:id/evidence", requireAuth, async (req, res) => {
  if (hubMode() === "mrb") { res.status(410).json({ error: "Attach evidence in the official MRB portal." }); return; }
  const uid = req.userId!;
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  const { kind, title, body, url } = req.body ?? {};
  const ins = await rows(sql`
    INSERT INTO evidence_items (candidate_credential_id, kind, title, body, url)
    VALUES (${req.params.id}, ${kind || "text"}, ${title ?? null}, ${body ? String(body).slice(0, 8000) : null}, ${url ?? null}) RETURNING *`);
  res.status(201).json(ins[0]);
});
router.delete("/practice/me/evidence/:evidenceId", requireAuth, async (req, res) => {
  if (hubMode() === "mrb") { res.status(410).json({ error: "Attach evidence in the official MRB portal." }); return; }
  const uid = req.userId!;
  await db.execute(sql`
    DELETE FROM evidence_items WHERE id = ${req.params.evidenceId}
      AND candidate_credential_id IN (SELECT id FROM candidate_credentials WHERE candidate_id = ${uid})`);
  res.status(204).send();
});

const EVIDENCE_MAX_BYTES = 20 * 1024 * 1024;
const guessType = (name: string) => {
  const ext = (name.split(".").pop() ?? "").toLowerCase();
  const map: Record<string, string> = {
    pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    doc: "application/msword", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", heic: "image/heic", mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", txt: "text/plain",
  };
  return map[ext] ?? "application/octet-stream";
};

// Files small enough to keep inline in the database (base64). Supabase, when configured, takes
// larger files; this keeps uploads working with zero external setup for the common case (photos of
// documents, short voice notes, PDFs).
const EVIDENCE_DB_MAX_BYTES = 5 * 1024 * 1024;

// POST /practice/me/credentials/:id/evidence/upload -- attach a file (document, photo of your work,
// a voice note) as evidence. Low-data friendly: the candidate can prepare offline and upload once.
// Uses Supabase Storage if configured, otherwise stores the file in the database (up to 5MB).
router.post("/practice/me/credentials/:id/evidence/upload", requireAuth, async (req, res) => {
  if (hubMode() === "mrb") { res.status(410).json({ error: "Attach evidence in the official MRB portal." }); return; }
  const uid = req.userId!;
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  const { filename, dataBase64, title } = req.body ?? {};
  if (!filename || !dataBase64) { res.status(400).json({ error: "filename and dataBase64 are required" }); return; }
  const buf = Buffer.from(dataBase64, "base64");
  const sizeNote = `${(buf.length / 1024 / 1024).toFixed(1)} MB`;
  const type = guessType(String(filename));
  try {
    if (storageEnabled()) {
      if (buf.length > EVIDENCE_MAX_BYTES) { res.status(400).json({ error: "That file is too large (20MB maximum). Use a link for anything bigger." }); return; }
      const safe = String(filename).replace(/[^A-Za-z0-9._-]/g, "_");
      const { url } = await uploadObject(`practice-evidence/${uid}/${Date.now()}-${safe}`, buf, type);
      const ins = await rows(sql`
        INSERT INTO evidence_items (candidate_credential_id, kind, title, body, url) VALUES (${req.params.id}, 'file', ${title || filename}, ${sizeNote}, ${url}) RETURNING *`);
      res.status(201).json(ins[0]);
      return;
    }
    // Database fallback (no Supabase configured): keep the file inline, served by the download route.
    if (buf.length > EVIDENCE_DB_MAX_BYTES) { res.status(400).json({ error: "That file is too large (5MB maximum here). Use a link for anything bigger." }); return; }
    const ins = await rows<{ id: string }>(sql`
      INSERT INTO evidence_items (candidate_credential_id, kind, title, body, file_data, file_type)
      VALUES (${req.params.id}, 'file', ${title || filename}, ${sizeNote}, ${dataBase64}, ${type}) RETURNING id`);
    const newId = ins[0]?.id;
    await db.execute(sql`UPDATE evidence_items SET url = ${`/api/practice/evidence/${newId}/download`} WHERE id = ${newId}`);
    const full = await rows(sql`SELECT id, kind, title, body, url, created_at FROM evidence_items WHERE id = ${newId}`);
    res.status(201).json(full[0]);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : "Upload failed" });
  }
});

// GET /practice/evidence/:id/download -- stream a database-stored evidence file. The owning candidate
// or any staff reviewer may fetch it. Served as a direct link (cookie auth), so it downloads inline.
router.get("/practice/evidence/:id/download", requireAuth, async (req, res) => {
  if (hubMode() === "mrb") {
    res.set("Cache-Control", "private, no-store, max-age=0");
    res.status(410).json({ error: "Attach evidence in the official MRB portal." }); return;
  }
  const uid = req.userId!;
  const row = await rows<{ title: string | null; file_data: string | null; file_type: string | null; candidate_id: string }>(sql`
    SELECT e.title, e.file_data, e.file_type, cc.candidate_id
    FROM evidence_items e JOIN candidate_credentials cc ON cc.id = e.candidate_credential_id
    WHERE e.id = ${req.params.id} LIMIT 1`);
  const r = row[0];
  if (!r || !r.file_data) { res.status(404).json({ error: "Not found" }); return; }
  if (r.candidate_id !== uid && !isStaff(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const buf = Buffer.from(r.file_data, "base64");
  res.setHeader("Content-Type", r.file_type || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${(r.title || "evidence").replace(/[^A-Za-z0-9._-]/g, "_")}"`);
  res.send(buf);
});

// POST /practice/me/credentials/:id/submit -- send the portfolio to an independent reviewer's queue.
router.post("/practice/me/credentials/:id/submit", requireAuth, async (req, res) => {
  // MRB hub: submission and review sit with MRB in its own portal, never in the hub.
  if (hubMode() === "mrb") { res.status(403).json({ error: "Portfolios are submitted through MRB's own portal, not the Hub." }); return; }
  const uid = req.userId!;
  const own = await rows<{ id: string; partner_id: string; reviewer_id: string | null }>(sql`
    SELECT id, partner_id, reviewer_id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  // Assign to the partner's reviewer with the smallest current queue (<=16), keeping any prior reviewer.
  // Reviewers are independent of tutors: a candidate's own tutor is never assigned as their reviewer
  // (and a prior assignment to them is dropped).
  let tutorIds: string[] = [];
  try {
    tutorIds = (await rows<{ tutor_id: string }>(sql`SELECT tutor_id FROM tutor_assignments WHERE candidate_id = ${uid}`)).map((t) => t.tutor_id);
  } catch { /* pre-migration: no tutor assignments */ }
  let reviewerId = own[0].reviewer_id && !tutorIds.includes(own[0].reviewer_id) ? own[0].reviewer_id : null;
  if (!reviewerId) {
    const r = await rows<{ id: string }>(sql`
      SELECT u.id,
        (SELECT count(*)::int FROM candidate_credentials q WHERE q.reviewer_id = u.id AND q.status = 'submitted') AS load
      FROM users u
      WHERE u.role = 'coach' AND u.organisation_id IN (SELECT id FROM organisations WHERE partner_id = ${own[0].partner_id})
      ORDER BY load ASC LIMIT 25`);
    reviewerId = r.find((x) => !tutorIds.includes(x.id))?.id ?? null;
  }
  await db.execute(sql`
    UPDATE candidate_credentials SET status = 'submitted', reviewer_id = ${reviewerId}, submitted_at = now(), updated_at = now()
    WHERE id = ${req.params.id} AND candidate_id = ${uid}`);
  res.json({ ok: true, assigned: !!reviewerId });
});

// ── Reviewer (independent of tutors): queue, one portfolio, developmental feedback ────────────────
// GET /practice/queue -- this reviewer's queue (<=16), or all submitted for a super admin.
router.get("/practice/queue", requireAuth, async (req, res) => {
  if (!isStaff(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const uid = req.userId!;
  const mine = req.dbUser?.role === "super_admin"
    ? sql`cc.status = 'submitted'`
    : sql`cc.status = 'submitted' AND cc.reviewer_id = ${uid}`;
  const list = await rows(sql`
    SELECT cc.id, cc.candidate_id, cc.submitted_at, pc.code, pc.title,
      u.first_name, u.last_name, u.email,
      (SELECT count(*)::int FROM reflection_entries r WHERE r.candidate_credential_id = cc.id) AS reflection_count,
      (CASE WHEN ${hubMode() === "mrb"} THEN 0 ELSE (SELECT count(*)::int FROM evidence_items e WHERE e.candidate_credential_id = cc.id) END) AS evidence_count
    FROM candidate_credentials cc
    JOIN practice_credentials pc ON pc.id = cc.credential_id
    JOIN users u ON u.id = cc.candidate_id
    WHERE ${mine}
    ORDER BY cc.submitted_at ASC
    LIMIT 16`);
  res.json(list);
});

// GET /practice/portfolio/:id -- full portfolio for a reviewer (reflections + evidence + gateway).
router.get("/practice/portfolio/:id", requireAuth, async (req, res) => {
  if (hubMode() === "mrb") { res.status(410).json({ error: "Attach evidence in the official MRB portal." }); return; }
  if (!isStaff(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const head = await rows(sql`
    SELECT cc.*, pc.code, pc.title, pc.summary, pc.activity_brief, pc.gateway_guidance, pc.example_assignment,
      u.first_name, u.last_name, u.email
    FROM candidate_credentials cc
    JOIN practice_credentials pc ON pc.id = cc.credential_id
    JOIN users u ON u.id = cc.candidate_id
    WHERE cc.id = ${req.params.id} LIMIT 1`);
  if (!head[0]) { res.status(404).json({ error: "Not found" }); return; }
  const reflections = await rows(sql`SELECT stage, content, created_at, source, typed_ms, paste_count FROM reflection_entries WHERE candidate_credential_id = ${req.params.id} ORDER BY created_at`);
  const evidence = await rows(sql`SELECT kind, title, body, url, created_at FROM evidence_items WHERE candidate_credential_id = ${req.params.id} ORDER BY created_at`);
  const reviews = await rows(sql`SELECT g1, g2, g3, outcome, feedback, created_at FROM credential_reviews WHERE candidate_credential_id = ${req.params.id} ORDER BY created_at DESC`);
  const attestations = await rows(sql`SELECT relationship, prompt, status, response_name, response_role, response_comment, responded_at, created_at FROM attestations WHERE candidate_credential_id = ${req.params.id} ORDER BY created_at`);
  let coach: any[] = [];
  try { coach = await rows(sql`SELECT role, content, kind, created_at FROM coach_messages WHERE candidate_credential_id = ${req.params.id} ORDER BY created_at`); } catch { coach = []; }
  res.json({ ...head[0], reflections, evidence, reviews, attestations, coach });
});

// POST /practice/portfolio/:id/review -- record a gateway-based, developmental review. No pass/fail:
// outcome is 'reviewed' or 'referred' (for resubmission); both carry developmental feedback.
router.post("/practice/portfolio/:id/review", requireAuth, async (req, res) => {
  if (hubMode() === "mrb") { res.status(403).json({ error: "Review happens in MRB's own portal, not the Hub." }); return; }
  if (!isStaff(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const uid = req.userId!;
  // Certification gate: once a reference set exists, only certified reviewers (or a super admin) may
  // record a live review. If no set exists yet, reviewing is open, so nobody is ever locked out.
  if (req.dbUser?.role !== "super_admin") {
    const cs = await certificationStatus(uid);
    if (cs.itemsTotal > 0 && !cs.certified) { res.status(403).json({ error: "You need to be a certified reviewer before your reviews count. Complete the Certification tab first." }); return; }
  }
  const { g1, g2, g3, outcome, feedback } = req.body ?? {};
  const finalOutcome = outcome === "referred" ? "referred" : "reviewed";
  if (!feedback || !String(feedback).trim()) { res.status(400).json({ error: "Developmental feedback is required for every outcome." }); return; }
  const exists = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} LIMIT 1`);
  if (!exists[0]) { res.status(404).json({ error: "Not found" }); return; }
  await db.execute(sql`
    INSERT INTO credential_reviews (candidate_credential_id, reviewer_id, g1, g2, g3, outcome, feedback)
    VALUES (${req.params.id}, ${uid}, ${!!g1}, ${!!g2}, ${!!g3}, ${finalOutcome}, ${String(feedback).slice(0, 8000)})`);
  await db.execute(sql`
    UPDATE candidate_credentials SET status = ${finalOutcome}, reviewed_at = now(), updated_at = now() WHERE id = ${req.params.id}`);
  // On recognition, mint a portable, publicly verifiable credential (once per candidate credential).
  if (finalOutcome === "reviewed") {
    try {
      const info = await rows<{ first_name: string | null; last_name: string | null; title: string }>(sql`
        SELECT u.first_name, u.last_name, pc.title FROM candidate_credentials cc
        JOIN users u ON u.id = cc.candidate_id JOIN practice_credentials pc ON pc.id = cc.credential_id
        WHERE cc.id = ${req.params.id} LIMIT 1`);
      const recipient = [info[0]?.first_name, info[0]?.last_name].filter(Boolean).join(" ") || "Candidate";
      const publicId = randomBytes(9).toString("hex");
      await db.execute(sql`
        INSERT INTO issued_credentials (candidate_credential_id, public_id, recipient_name, credential_title, g1, g2, g3)
        VALUES (${req.params.id}, ${publicId}, ${recipient}, ${info[0]?.title ?? "Practice Credential"}, ${!!g1}, ${!!g2}, ${!!g3})
        ON CONFLICT (candidate_credential_id) DO NOTHING`);
    } catch { /* issuance is best-effort; the review itself already succeeded */ }
  }
  res.json({ ok: true, outcome: finalOutcome });
});

// ── Inter-rater reliability (calibration) ─────────────────────────────────────
// GET /practice/calibration-queue -- already-reviewed portfolios this reviewer can give a blind second
// opinion on (they were not the primary reviewer and have not calibrated it). Never affects candidates.
router.get("/practice/calibration-queue", requireAuth, async (req, res) => {
  if (!isStaff(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const uid = req.userId!;
  const isSuper = req.dbUser?.role === "super_admin";
  const pid = isSuper ? null : await partnerOf(req);
  const scope = isSuper ? sql`TRUE` : sql`cc.partner_id = ${pid}`;
  const list = await rows(sql`
    SELECT cc.id, cc.candidate_id, pc.code, pc.title, u.first_name, u.last_name, u.email,
      (SELECT count(*)::int FROM credential_reviews cr WHERE cr.candidate_credential_id = cc.id AND cr.calibration = true) AS calibration_count
    FROM candidate_credentials cc
    JOIN practice_credentials pc ON pc.id = cc.credential_id
    JOIN users u ON u.id = cc.candidate_id
    WHERE cc.status IN ('reviewed','referred') AND ${scope}
      AND EXISTS (SELECT 1 FROM credential_reviews cr WHERE cr.candidate_credential_id = cc.id AND cr.calibration = false AND cr.reviewer_id <> ${uid})
      AND NOT EXISTS (SELECT 1 FROM credential_reviews cr WHERE cr.candidate_credential_id = cc.id AND cr.reviewer_id = ${uid})
    ORDER BY cc.reviewed_at DESC NULLS LAST
    LIMIT 20`);
  res.json(list);
});

// POST /practice/portfolio/:id/calibrate-review -- record a blind second opinion. No developmental
// feedback, no status change: this only measures whether reviewers agree.
router.post("/practice/portfolio/:id/calibrate-review", requireAuth, async (req, res) => {
  if (!isStaff(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const uid = req.userId!;
  const { g1, g2, g3, outcome } = req.body ?? {};
  const finalOutcome = outcome === "referred" ? "referred" : "reviewed";
  const cc = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} LIMIT 1`);
  if (!cc[0]) { res.status(404).json({ error: "Not found" }); return; }
  const already = await rows(sql`SELECT id FROM credential_reviews WHERE candidate_credential_id = ${req.params.id} AND reviewer_id = ${uid} LIMIT 1`);
  if (already[0]) { res.status(409).json({ error: "You have already reviewed this portfolio." }); return; }
  const primary = await rows(sql`SELECT id FROM credential_reviews WHERE candidate_credential_id = ${req.params.id} AND calibration = false LIMIT 1`);
  if (!primary[0]) { res.status(400).json({ error: "No primary review to calibrate against yet." }); return; }
  await db.execute(sql`
    INSERT INTO credential_reviews (candidate_credential_id, reviewer_id, g1, g2, g3, outcome, feedback, calibration)
    VALUES (${req.params.id}, ${uid}, ${!!g1}, ${!!g2}, ${!!g3}, ${finalOutcome}, '', true)`);
  res.json({ ok: true });
});

// GET /practice/irr -- inter-rater reliability across every portfolio with both a primary and a
// calibration review: how often two independent reviewers agree, per gateway and on the outcome.
router.get("/practice/irr", requireAuth, async (req, res) => {
  if (req.dbUser?.role !== "super_admin") { res.status(403).json({ error: "Forbidden" }); return; }
  const pairs = await rows<{ id: string; title: string; first_name: string | null; last_name: string | null; email: string; p_g1: boolean; p_g2: boolean; p_g3: boolean; p_outcome: string; c_g1: boolean; c_g2: boolean; c_g3: boolean; c_outcome: string }>(sql`
    SELECT cc.id, pc.title, u.first_name, u.last_name, u.email,
      p.g1 AS p_g1, p.g2 AS p_g2, p.g3 AS p_g3, p.outcome AS p_outcome,
      c.g1 AS c_g1, c.g2 AS c_g2, c.g3 AS c_g3, c.outcome AS c_outcome
    FROM candidate_credentials cc
    JOIN practice_credentials pc ON pc.id = cc.credential_id
    JOIN users u ON u.id = cc.candidate_id
    JOIN LATERAL (SELECT g1, g2, g3, outcome FROM credential_reviews WHERE candidate_credential_id = cc.id AND calibration = false ORDER BY created_at LIMIT 1) p ON true
    JOIN LATERAL (SELECT g1, g2, g3, outcome FROM credential_reviews WHERE candidate_credential_id = cc.id AND calibration = true ORDER BY created_at LIMIT 1) c ON true`);
  const n = pairs.length;
  const agg = { g1: 0, g2: 0, g3: 0, outcome: 0 };
  const disagreements: any[] = [];
  for (const p of pairs) {
    const g1a = p.p_g1 === p.c_g1, g2a = p.p_g2 === p.c_g2, g3a = p.p_g3 === p.c_g3, oa = p.p_outcome === p.c_outcome;
    if (g1a) agg.g1++;
    if (g2a) agg.g2++;
    if (g3a) agg.g3++;
    if (oa) agg.outcome++;
    if (!g1a || !g2a || !g3a || !oa) disagreements.push({ id: p.id, title: p.title, name: [p.first_name, p.last_name].filter(Boolean).join(" ") || p.email, primary: { g1: p.p_g1, g2: p.p_g2, g3: p.p_g3, outcome: p.p_outcome }, calibration: { g1: p.c_g1, g2: p.c_g2, g3: p.c_g3, outcome: p.c_outcome } });
  }
  const pct = (x: number) => (n ? Math.round((x / n) * 100) : 0);
  res.json({ pairs: n, agreement: { g1: pct(agg.g1), g2: pct(agg.g2), g3: pct(agg.g3), outcome: pct(agg.outcome) }, disagreements });
});

// ── Framework for Advanced Leadership Practice ────────────────────────────────
// Staff resolve the partner from ?partnerId= (super admin acting in a hub) or their own partner.
async function staffPartner(req: any): Promise<string | null> {
  if (typeof req.query.partnerId === "string" && req.query.partnerId && req.dbUser?.role === "super_admin") return req.query.partnerId;
  if (req.dbUser?.role === "super_admin" && !(await partnerOf(req))) {
    const [p] = await rows<{ id: string }>(sql`SELECT id FROM partners WHERE slug = 'zambian-leadership' LIMIT 1`);
    return p?.id ?? null;
  }
  return partnerOf(req);
}
const canAdminFramework = (req: any) => ["super_admin", "partner_admin"].includes(req.dbUser?.role);
/** A partner admin may only act on candidates and programmes in their own partner. */
async function inAdminScope(req: any, candidateId: string | null, programmeId: string | null): Promise<boolean> {
  if (req.dbUser?.role === "super_admin") return true;
  const pid = await partnerOf(req);
  if (!pid) return false;
  if (candidateId) {
    const [u] = await rows(sql`SELECT 1 FROM users u WHERE u.id = ${candidateId}
      AND (u.partner_id = ${pid} OR u.organisation_id IN (SELECT id FROM organisations WHERE partner_id = ${pid}))`);
    if (!u) return false;
  }
  if (programmeId) {
    const [p] = await rows(sql`SELECT 1 FROM practice_programmes WHERE id = ${programmeId} AND partner_id = ${pid}`);
    if (!p) return false;
  }
  return true;
}

/**
 * Seed (idempotent) the 12 competencies, link every framework credential to its primary and secondary
 * competencies, and create the proposed Zimbabwe programme as a DRAFT. Existing credentials keep their
 * codes and candidate data. Framework credentials not yet in the catalogue are added UNPUBLISHED (no
 * candidate sees them until MRB supplies content). Re-running never overwrites authored content,
 * mandatory flags, or a programme status someone has changed.
 */
export async function seedMrbFramework(pid: string): Promise<{ competencies: number; credentialsAdded: number; links: number; areas: number }> {
  await runPracticeDDL();
  const compId: Record<number, string> = {};
  for (const c of FRAMEWORK_COMPETENCIES) {
    const [r] = await rows<{ id: string }>(sql`
      INSERT INTO framework_competencies (partner_id, num, code, title, definition, version)
      VALUES (${pid}, ${c.num}, ${c.code}, ${c.title}, ${c.definition}, ${FRAMEWORK_VERSION})
      ON CONFLICT (partner_id, code) DO UPDATE SET num = EXCLUDED.num, title = EXCLUDED.title, definition = EXCLUDED.definition, version = EXCLUDED.version
      RETURNING id`);
    compId[c.num] = r.id;
  }
  // Link the legacy credentials to their framework names.
  for (const [code, name] of Object.entries(LEGACY_CODE_TO_FRAMEWORK)) {
    await db.execute(sql`UPDATE practice_credentials SET framework_name = ${name} WHERE partner_id = ${pid} AND code = ${code} AND framework_name IS NULL`);
  }
  // Ensure every framework credential exists once.
  const credId: Record<string, string> = {};
  let added = 0;
  const [mx] = await rows<{ m: number }>(sql`SELECT COALESCE(MAX(sort),0) AS m FROM practice_credentials WHERE partner_id = ${pid}`);
  let sort = (mx?.m ?? 0) + 100;
  for (const c of FRAMEWORK_COMPETENCIES) {
    for (const name of c.primary) {
      const [existing] = await rows<{ id: string }>(sql`
        SELECT id FROM practice_credentials WHERE partner_id = ${pid} AND (framework_name = ${name} OR (framework_name IS NULL AND lower(title) = lower(${name}))) LIMIT 1`);
      if (existing) {
        credId[name] = existing.id;
        await db.execute(sql`UPDATE practice_credentials SET framework_name = ${name} WHERE id = ${existing.id} AND framework_name IS NULL`);
        continue;
      }
      const code = "FW-" + name.toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/(^-|-$)/g, "");
      const [r] = await rows<{ id: string }>(sql`
        INSERT INTO practice_credentials (partner_id, code, title, framework_name, published, sort)
        VALUES (${pid}, ${code}, ${name}, ${name}, false, ${sort++})
        ON CONFLICT (partner_id, code) DO UPDATE SET framework_name = EXCLUDED.framework_name
        RETURNING id`);
      credId[name] = r.id;
      added++;
    }
  }
  // Primary and secondary competency links (framework-owned, so refreshed on every seed).
  let links = 0;
  for (const c of FRAMEWORK_COMPETENCIES) {
    for (const [names, primary] of [[c.primary, true], [c.secondary, false]] as const) {
      for (const name of names) {
        const id = credId[name];
        if (!id) continue;
        await db.execute(sql`
          INSERT INTO credential_competencies (credential_id, competency_id, is_primary)
          VALUES (${id}, ${compId[c.num]}, ${primary})
          ON CONFLICT (credential_id, competency_id) DO UPDATE SET is_primary = credential_competencies.is_primary OR EXCLUDED.is_primary`);
        links++;
      }
    }
  }
  // Proposed Zimbabwe programme, as a draft.
  const [prog] = await rows<{ id: string }>(sql`
    INSERT INTO practice_programmes (partner_id, code, title, status, notes)
    VALUES (${pid}, ${ZIMBABWE_PROGRAMME.code}, ${ZIMBABWE_PROGRAMME.title}, 'draft', ${ZIMBABWE_PROGRAMME.notes})
    ON CONFLICT (partner_id, code) DO UPDATE SET title = EXCLUDED.title, notes = EXCLUDED.notes
    RETURNING id`);
  let i = 0;
  for (const a of ZIMBABWE_PROGRAMME.areas) {
    const [area] = await rows<{ id: string }>(sql`
      INSERT INTO practice_areas (programme_id, code, title, sort) VALUES (${prog.id}, ${a.code}, ${a.title}, ${i++})
      ON CONFLICT (programme_id, code) DO UPDATE SET title = EXCLUDED.title, sort = EXCLUDED.sort
      RETURNING id`);
    let j = 0;
    for (const name of a.credentials) {
      if (!credId[name]) continue;
      await db.execute(sql`
        INSERT INTO practice_area_credentials (area_id, credential_id, note, sort)
        VALUES (${area.id}, ${credId[name]}, ${ZIMBABWE_NOTES[name] ?? null}, ${j++})
        ON CONFLICT (area_id, credential_id) DO UPDATE SET note = EXCLUDED.note, sort = EXCLUDED.sort`);
    }
  }
  return { competencies: FRAMEWORK_COMPETENCIES.length, credentialsAdded: added, links, areas: ZIMBABWE_PROGRAMME.areas.length };
}

// POST /practice/framework/seed -- load framework v2.1 + the draft Zimbabwe programme (super admin).
router.post("/practice/framework/seed", requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const pid = await staffPartner(req);
    if (!pid) { res.status(400).json({ error: "No partner in scope. Open the MRB partner hub first." }); return; }
    const result = await seedMrbFramework(pid);
    await logAudit(req, "practice_framework.seed", "partner", pid, result);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Framework seed failed" });
  }
});

// GET /practice/framework -- competencies, credentials with their competency links, and programmes with
// practice areas. Also returns per-programme coverage: how many credentials map to each competency
// as primary, so gaps in a programme design are visible.
router.get("/practice/framework", requireAuth, async (req, res) => {
  // MRB administrators can read their framework without gaining editing privileges.
  const mrbAdmin = hubMode() === "mrb" && req.dbUser?.role === "mrb_admin";
  if (!isStaff(req) && !mrbAdmin) { res.status(403).json({ error: "Forbidden" }); return; }
  const pid = await staffPartner(req);
  if (mrbAdmin) {
    const [partner] = await rows<{ id: string }>(sql`SELECT id FROM partners WHERE slug = 'the-mrb' LIMIT 1`);
    if (!partner || partner.id !== pid) { res.status(403).json({ error: "Forbidden" }); return; }
  }
  if (!pid) { res.json({ competencies: [], credentials: [], programmes: [] }); return; }
  try {
    const competencies = await rows(sql`SELECT id, num, code, title, definition, version FROM framework_competencies WHERE partner_id = ${pid} ORDER BY num`);
    const credentials = await rows(sql`
      SELECT pc.id, pc.code, pc.title, pc.framework_name, pc.published,
        (pc.activity_brief IS NOT NULL AND pc.activity_brief <> '') AS has_activity,
        (pc.learning_outcomes IS NOT NULL AND pc.learning_outcomes <> '') AS has_outcomes,
        COALESCE((SELECT json_agg(json_build_object('competency_id', ccm.competency_id, 'primary', ccm.is_primary))
          FROM credential_competencies ccm WHERE ccm.credential_id = pc.id), '[]'::json) AS links,
        (SELECT count(*)::int FROM candidate_credentials cc WHERE cc.credential_id = pc.id) AS candidates
      FROM practice_credentials pc WHERE pc.partner_id = ${pid} ORDER BY pc.sort, pc.title`);
    // Programme and placement notes are internal working material, not the academic catalogue.
    // MRB administrators receive the same framework without these Synops-owner notes.
    const showInternalNotes = hubMode() !== "mrb" || (req.dbUser?.role === "super_admin" && !req.impersonatorId);
    const programmes = await rows(sql`
      SELECT pp.id, pp.code, pp.title, pp.status, CASE WHEN ${showInternalNotes} THEN pp.notes ELSE NULL END AS notes,
        COALESCE((SELECT json_agg(json_build_object('id', pa.id, 'code', pa.code, 'title', pa.title,
          'credentials', COALESCE((SELECT json_agg(json_build_object('credential_id', pac.credential_id, 'mandatory', pac.mandatory,
              'is_new', pac.is_new, 'note', CASE WHEN ${showInternalNotes} THEN pac.note ELSE NULL END) ORDER BY pac.sort)
            FROM practice_area_credentials pac WHERE pac.area_id = pa.id), '[]'::json)) ORDER BY pa.sort)
          FROM practice_areas pa WHERE pa.programme_id = pp.id), '[]'::json) AS areas
      FROM practice_programmes pp WHERE pp.partner_id = ${pid} ORDER BY pp.created_at`);
    res.json({ partnerId: pid, competencies, credentials, programmes });
  } catch {
    res.json({ partnerId: pid, competencies: [], credentials: [], programmes: [], needsMigration: true });
  }
});

// PATCH /practice/programmes/:id { status: 'draft'|'active'|'archived' } -- activating a programme makes
// its practice areas the candidate catalogue for this partner. Refused while any of its credentials
// lacks an activity, so candidates never meet an empty credential.
router.patch("/practice/programmes/:id", requireAuth, async (req, res) => {
  if (!canAdminFramework(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const status = String(req.body?.status ?? "");
  if (!["draft", "active", "archived"].includes(status)) { res.status(400).json({ error: "status must be draft, active or archived" }); return; }
  const [prog] = await rows<{ partner_id: string }>(sql`SELECT partner_id FROM practice_programmes WHERE id = ${req.params.id}`);
  if (!prog) { res.status(404).json({ error: "Programme not found" }); return; }
  if (req.dbUser?.role !== "super_admin" && prog.partner_id !== (await partnerOf(req))) { res.status(403).json({ error: "Forbidden" }); return; }
  if (status === "active") {
    const empty = await rows<{ title: string }>(sql`
      SELECT DISTINCT pc.title FROM practice_area_credentials pac JOIN practice_areas pa ON pa.id = pac.area_id
      JOIN practice_credentials pc ON pc.id = pac.credential_id
      WHERE pa.programme_id = ${req.params.id} AND (pc.activity_brief IS NULL OR pc.activity_brief = '')`);
    if (empty.length) {
      res.status(409).json({ error: `These credentials have no activity yet: ${empty.map((e) => e.title).join(", ")}.` });
      return;
    }
  }
  await db.execute(sql`UPDATE practice_programmes SET status = ${status} WHERE id = ${req.params.id}`);
  if (status === "active") {
    await db.execute(sql`UPDATE practice_credentials SET published = true WHERE id IN (
      SELECT pac.credential_id FROM practice_area_credentials pac JOIN practice_areas pa ON pa.id = pac.area_id WHERE pa.programme_id = ${req.params.id})`);
  }
  await logAudit(req, "practice_programme.status", "practice_programme", req.params.id, { status });
  res.json({ ok: true });
});

// PATCH /practice/areas/:areaId/credentials/:credentialId { mandatory?, is_new?, note? }
router.patch("/practice/areas/:areaId/credentials/:credentialId", requireAuth, async (req, res) => {
  if (!canAdminFramework(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const [area] = await rows<{ programme_id: string }>(sql`SELECT programme_id FROM practice_areas WHERE id = ${req.params.areaId}`);
  if (!area || !(await inAdminScope(req, null, area.programme_id))) { res.status(404).json({ error: "Not found" }); return; }
  const b = req.body ?? {};
  const bool = (v: unknown) => (typeof v === "boolean" ? v : null);
  const note = typeof b.note === "string" ? b.note : null;
  const [r] = await rows<{ area_id: string }>(sql`
    UPDATE practice_area_credentials SET
      mandatory = COALESCE(${bool(b.mandatory)}, mandatory),
      is_new = COALESCE(${bool(b.is_new)}, is_new),
      note = COALESCE(${note}, note)
    WHERE area_id = ${req.params.areaId} AND credential_id = ${req.params.credentialId}
    RETURNING area_id`);
  if (!r) { res.status(404).json({ error: "Not found" }); return; }
  res.json({ ok: true });
});

// ── Tutors and learning plans ─────────────────────────────────────────────────
// GET /practice/tutoring -- for partner/super admins: candidates, possible tutors (coach role) and the
// current assignments. For a tutor: their own tutees and each tutee's chosen credentials (the plan).
router.get("/practice/tutoring", requireAuth, async (req, res) => {
  const role = req.dbUser?.role;
  try {
    if (canAdminFramework(req)) {
      const pid = await staffPartner(req);
      if (!pid) { res.json({ mode: "admin", candidates: [], tutors: [], assignments: [] }); return; }
      const inPartner = sql`(u.partner_id = ${pid} OR u.organisation_id IN (SELECT id FROM organisations WHERE partner_id = ${pid}))`;
      const candidates = await rows(sql`
        SELECT u.id, u.first_name, u.last_name, u.email FROM users u
        WHERE u.role = 'learner' AND ${inPartner}
          AND EXISTS (SELECT 1 FROM candidate_credentials cc WHERE cc.candidate_id = u.id)
        ORDER BY u.first_name, u.last_name`);
      const tutors = await rows(sql`SELECT u.id, u.first_name, u.last_name, u.email FROM users u WHERE u.role = 'coach' AND ${inPartner} ORDER BY u.first_name`);
      const assignments = await rows(sql`SELECT candidate_id, tutor_id FROM tutor_assignments WHERE partner_id = ${pid}`);
      res.json({ mode: "admin", partnerId: pid, candidates, tutors, assignments });
      return;
    }
    if (role === "coach") {
      const tutees = await rows(sql`
        SELECT u.id, u.first_name, u.last_name, u.email,
          COALESCE((SELECT json_agg(json_build_object('id', cc.id, 'title', pc.title, 'sort', cc.sort, 'status', cc.status,
            'justification', CASE WHEN ${hubMode() === "mrb"} AND starts_with(cc.justification, ${MRB_OPENING_SITUATION_PREFIX}) THEN NULL ELSE cc.justification END, 'plan_approved_at', cc.plan_approved_at) ORDER BY cc.sort, cc.created_at)
            FROM candidate_credentials cc JOIN practice_credentials pc ON pc.id = cc.credential_id
            WHERE cc.candidate_id = u.id), '[]'::json) AS plan
        FROM tutor_assignments ta JOIN users u ON u.id = ta.candidate_id
        WHERE ta.tutor_id = ${req.userId!} ORDER BY u.first_name`);
      res.json({ mode: "tutor", tutees });
      return;
    }
    res.status(403).json({ error: "Forbidden" });
  } catch {
    res.json({ mode: "admin", candidates: [], tutors: [], assignments: [], needsMigration: true });
  }
});

// PUT /practice/tutoring/:candidateId { tutorId | null } -- set (or clear) a candidate's tutor.
router.put("/practice/tutoring/:candidateId", requireAuth, async (req, res) => {
  if (!canAdminFramework(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  if (!(await inAdminScope(req, req.params.candidateId, null))) { res.status(403).json({ error: "Forbidden" }); return; }
  const pid = await staffPartner(req);
  const tutorId = typeof req.body?.tutorId === "string" && req.body.tutorId ? req.body.tutorId : null;
  await db.execute(sql`DELETE FROM tutor_assignments WHERE candidate_id = ${req.params.candidateId}`);
  if (tutorId) {
    await db.execute(sql`INSERT INTO tutor_assignments (candidate_id, tutor_id, partner_id) VALUES (${req.params.candidateId}, ${tutorId}, ${pid})`);
    // A tutor must never review their own candidate: move any open review they hold to another reviewer
    // in the same partner (smallest queue first). If nobody else is available it is left unassigned,
    // where a super admin still sees it in the review queue.
    const held = await rows<{ id: string; partner_id: string }>(sql`SELECT id, partner_id FROM candidate_credentials
      WHERE candidate_id = ${req.params.candidateId} AND reviewer_id = ${tutorId} AND status = 'submitted'`);
    for (const h of held) {
      const [next] = await rows<{ id: string }>(sql`
        SELECT u.id FROM users u
        WHERE u.role = 'coach' AND u.id <> ${tutorId}
          AND u.organisation_id IN (SELECT id FROM organisations WHERE partner_id = ${h.partner_id})
        ORDER BY (SELECT count(*) FROM candidate_credentials q WHERE q.reviewer_id = u.id AND q.status = 'submitted') ASC LIMIT 1`);
      await db.execute(sql`UPDATE candidate_credentials SET reviewer_id = ${next?.id ?? null} WHERE id = ${h.id}`);
    }
  }
  await logAudit(req, "practice_tutor.assign", "user", req.params.candidateId, { tutorId });
  res.json({ ok: true });
});

// POST /practice/tutoring/:candidateId/approve-plan -- the tutor agrees the candidate's learning plan
// (their chosen credentials and order). Recorded per credential so later additions show as unagreed.
router.post("/practice/tutoring/:candidateId/approve-plan", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const isAdmin = canAdminFramework(req);
  if (isAdmin && !(await inAdminScope(req, req.params.candidateId, null))) { res.status(403).json({ error: "Forbidden" }); return; }
  if (!isAdmin) {
    const [own] = await rows(sql`SELECT 1 FROM tutor_assignments WHERE candidate_id = ${req.params.candidateId} AND tutor_id = ${uid}`);
    if (!own) { res.status(403).json({ error: "Only this candidate's tutor can agree their plan." }); return; }
  }
  await db.execute(sql`UPDATE candidate_credentials SET plan_approved_by = ${uid}, plan_approved_at = now(), updated_at = now()
    WHERE candidate_id = ${req.params.candidateId} AND plan_approved_at IS NULL`);
  await logAudit(req, "practice_plan.approve", "user", req.params.candidateId, {});
  res.json({ ok: true });
});

// GET /practice/program-overview -- the institution/employer view: capability and credential activity
// across a whole programme. Super admin sees all; a partner or org admin sees their own people.
router.get("/practice/program-overview", requireAuth, async (req, res) => {
  const role = req.dbUser?.role;
  if (!isStaff(req) && role !== "org_admin" && role !== "partner_admin") { res.status(403).json({ error: "Forbidden" }); return; }
  const isSuper = role === "super_admin";
  // A super admin acting inside a partner hub passes ?partnerId= and must see ONLY that partner's
  // people, never a cross-partner mix. Without it (true platform level) they see everything.
  const overridePid = isSuper && typeof req.query.partnerId === "string" && req.query.partnerId ? req.query.partnerId : null;
  const pid = overridePid ?? (isSuper ? null : await partnerOf(req));
  const scope = (isSuper && !overridePid) ? sql`TRUE` : sql`cc.partner_id = ${pid}`;
  const totals = await rows<any>(sql`
    SELECT count(DISTINCT cc.candidate_id)::int AS candidates,
      count(*) FILTER (WHERE cc.status = 'chosen')::int AS chosen,
      count(*) FILTER (WHERE cc.status = 'in_progress')::int AS in_progress,
      count(*) FILTER (WHERE cc.status = 'submitted')::int AS submitted,
      count(*) FILTER (WHERE cc.status = 'reviewed')::int AS reviewed,
      count(*) FILTER (WHERE cc.status = 'referred')::int AS referred
    FROM candidate_credentials cc WHERE ${scope}`);
  const t = totals[0] ?? { reviewed: 0, referred: 0 };
  const decided = (t.reviewed || 0) + (t.referred || 0);
  const recognitionRate = decided ? Math.round((t.reviewed / decided) * 100) : 0;
  const byCredential = await rows<any>(sql`
    SELECT pc.code, pc.title,
      count(*) FILTER (WHERE cc.status = 'reviewed')::int AS recognised,
      count(*) FILTER (WHERE cc.status IN ('in_progress', 'chosen'))::int AS in_progress,
      count(*) FILTER (WHERE cc.status = 'submitted')::int AS submitted
    FROM candidate_credentials cc JOIN practice_credentials pc ON pc.id = cc.credential_id
    WHERE ${scope} GROUP BY pc.code, pc.title ORDER BY recognised DESC, pc.title`);
  // Collective capability (framework design principle): recognised credentials rolled up to the 12
  // Core Competencies, primary and secondary, across everyone in scope. Empty before the framework seed.
  let byCompetency: any[] = [];
  try {
    byCompetency = await rows<any>(sql`
      SELECT fc.num, fc.title,
        count(*) FILTER (WHERE ccm.is_primary)::int AS primary_recognised,
        count(*) FILTER (WHERE NOT ccm.is_primary)::int AS secondary_recognised,
        count(DISTINCT cc.candidate_id)::int AS people
      FROM candidate_credentials cc
      JOIN credential_competencies ccm ON ccm.credential_id = cc.credential_id
      JOIN framework_competencies fc ON fc.id = ccm.competency_id
      WHERE ${scope} AND cc.status = 'reviewed'
      GROUP BY fc.num, fc.title ORDER BY fc.num`);
  } catch { /* framework not migrated */ }
  const auth = await rows<any>(sql`
    SELECT count(*) FILTER (WHERE r.source = 'typed')::int AS typed, count(*)::int AS total
    FROM reflection_entries r JOIN candidate_credentials cc ON cc.id = r.candidate_credential_id WHERE ${scope}`);
  const attest = await rows<any>(sql`
    SELECT count(*) FILTER (WHERE a.status = 'confirmed')::int AS confirmed
    FROM attestations a JOIN candidate_credentials cc ON cc.id = a.candidate_credential_id WHERE ${scope}`);
  const recent = await rows<any>(sql`
    SELECT ic.public_id, ic.recipient_name, ic.credential_title, ic.issued_at
    FROM issued_credentials ic JOIN candidate_credentials cc ON cc.id = ic.candidate_credential_id
    WHERE ${scope} AND ic.revoked = false ORDER BY ic.issued_at DESC LIMIT 8`);
  res.json({
    totals: t, recognitionRate,
    authenticity: { typedLivePct: auth[0]?.total ? Math.round((auth[0].typed / auth[0].total) * 100) : 0, attestationsConfirmed: attest[0]?.confirmed || 0 },
    byCredential, byCompetency, recent,
  });
});

// ── Longitudinal cognitive twin (across all of a candidate's credentials) ─────
// GET /practice/twin -- the structural model Mutale holds of THIS person across everything they have
// done: breadth, reflective range, authenticity, and a suggested next practice. Fast, no AI.
router.get("/practice/twin", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const credentials = await rows<{ id: string; title: string; status: string; reflections: number }>(sql`
    SELECT cc.id, pc.title, cc.status,
      (SELECT count(*)::int FROM reflection_entries r WHERE r.candidate_credential_id = cc.id) AS reflections
    FROM candidate_credentials cc JOIN practice_credentials pc ON pc.id = cc.credential_id
    WHERE cc.candidate_id = ${uid} ORDER BY cc.sort, cc.created_at`);
  const stages = await rows<{ stage: string; c: number }>(sql`
    SELECT r.stage, count(*)::int c FROM reflection_entries r
    JOIN candidate_credentials cc ON cc.id = r.candidate_credential_id
    WHERE cc.candidate_id = ${uid} GROUP BY r.stage`);
  const auth = await rows<{ typed: number; total: number }>(sql`
    SELECT count(*) FILTER (WHERE r.source = 'typed')::int typed, count(*)::int total
    FROM reflection_entries r JOIN candidate_credentials cc ON cc.id = r.candidate_credential_id WHERE cc.candidate_id = ${uid}`);
  const attest = await rows<{ confirmed: number }>(sql`
    SELECT count(*) FILTER (WHERE a.status = 'confirmed')::int confirmed
    FROM attestations a JOIN candidate_credentials cc ON cc.id = a.candidate_credential_id WHERE cc.candidate_id = ${uid}`);
  const pid = await partnerOf(req);
  const next = pid ? await rows<{ id: string; title: string; summary: string | null }>(sql`
    SELECT id, title, summary FROM practice_credentials
    WHERE partner_id = ${pid} AND id NOT IN (SELECT credential_id FROM candidate_credentials WHERE candidate_id = ${uid})
    ORDER BY sort, title LIMIT 1`) : [];
  const stageCounts: Record<string, number> = {};
  for (const s of stages) stageCounts[s.stage] = s.c;
  res.json({
    credentials,
    recognised: credentials.filter((c) => c.status === "reviewed").length,
    inProgress: credentials.filter((c) => ["in_progress", "chosen", "submitted", "referred"].includes(c.status)).length,
    reflectionTotal: credentials.reduce((s, c) => s + (c.reflections || 0), 0),
    stageCounts,
    authenticity: { typedLivePct: auth[0]?.total ? Math.round((auth[0].typed / auth[0].total) * 100) : 0, attestationsConfirmed: attest[0]?.confirmed || 0 },
    recommendedNext: next[0] ?? null,
  });
});

// POST /practice/twin/synthesis -- Mutale mirrors back the person's leadership signature from ALL their
// reflections: recurring themes and one growth edge. On demand (AI), fails soft.
router.post("/practice/twin/synthesis", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const refs = await rows<{ stage: string; content: string }>(sql`
    SELECT r.stage, r.content FROM reflection_entries r
    JOIN candidate_credentials cc ON cc.id = r.candidate_credential_id
    WHERE cc.candidate_id = ${uid} ORDER BY r.created_at`);
  if (refs.length < 3) { res.json({ themes: [], edge: null, note: "Reflect a little more first, and your signature will start to show." }); return; }
  const text = refs.map((r) => `(${r.stage}) ${r.content}`).join("\n").slice(0, 12000);
  const system =
    "You read a leader's own reflections across their whole practice and mirror back how THEY lead. " +
    "Name 2 to 4 recurring themes in their leadership, written warmly in the second person (\"You tend to...\"), each grounded in what they actually wrote, plus one honest growth edge. " +
    "Do not praise emptily and do not invent anything not in their words. Never use em dashes or en dashes.\n\n" +
    'Return ONLY JSON: {"themes":["...","..."],"edge":"..."}';
  if (!(await authoriseMrbAiRequest(req, res))) return;
  try {
    const msg = await withReservedMrbModelCall(() => anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 600, system, messages: [{ role: "user", content: text }] }, { timeout: 60000, maxRetries: 1 }));
    const raw = (msg.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("").replace(/[—–]/g, ", ");
    const m = raw.match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0]) : null;
    if (!parsed) { res.status(502).json({ error: "Could not synthesise your signature." }); return; }
    res.json(parsed);
  } catch (err) {
    res.status(502).json({ error: hubMode() === "mrb" ? MRB_AI_UNAVAILABLE_MESSAGE : err instanceof Error ? err.message : "Synthesis unavailable" });
  }
});

// ── Reviewer certification (calibration set) ──────────────────────────────────
const CERT_THRESHOLD = 80; // percent agreement across all reference items required to certify.

/** A reviewer's standing against the reference set. Shared by the status route and the review gate. */
async function certificationStatus(uid: string): Promise<{ itemsTotal: number; itemsAttempted: number; score: number; certified: boolean }> {
  const itemsTotal = (await rows<{ c: number }>(sql`SELECT count(*)::int c FROM cert_items WHERE active = true`))[0]?.c ?? 0;
  const attempts = await rows<{ item_id: string; agree_count: number }>(sql`
    SELECT DISTINCT ON (item_id) item_id, agree_count FROM cert_attempts WHERE reviewer_id = ${uid} ORDER BY item_id, created_at DESC`);
  const itemsAttempted = attempts.length;
  const matched = attempts.reduce((s, a) => s + a.agree_count, 0);
  const score = itemsTotal ? Math.round((matched / (itemsTotal * 4)) * 100) : 0;
  return { itemsTotal, itemsAttempted, score, certified: itemsTotal > 0 && itemsAttempted >= itemsTotal && score >= CERT_THRESHOLD };
}

// super_admin designates a portfolio, with an expert reference verdict, as a gold-standard item.
router.post("/practice/certification/items", requireAuth, async (req, res) => {
  if (req.dbUser?.role !== "super_admin") { res.status(403).json({ error: "Forbidden" }); return; }
  const { candidateCredentialId, g1, g2, g3, outcome, note } = req.body ?? {};
  if (!candidateCredentialId) { res.status(400).json({ error: "candidateCredentialId is required" }); return; }
  const ref = outcome === "referred" ? "referred" : "reviewed";
  const ins = await rows(sql`
    INSERT INTO cert_items (candidate_credential_id, ref_g1, ref_g2, ref_g3, ref_outcome, note)
    VALUES (${candidateCredentialId}, ${!!g1}, ${!!g2}, ${!!g3}, ${ref}, ${note ? String(note).slice(0, 500) : null})
    RETURNING id`);
  res.status(201).json(ins[0]);
});

// Active certification items. Blind for a reviewer (no reference verdict), full for a super admin.
router.get("/practice/certification/items", requireAuth, async (req, res) => {
  if (!isStaff(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const uid = req.userId!;
  const isSuper = req.dbUser?.role === "super_admin";
  const list = await rows<any>(sql`
    SELECT ci.id, ci.candidate_credential_id, ci.note, ci.ref_g1, ci.ref_g2, ci.ref_g3, ci.ref_outcome, pc.title,
      (SELECT count(*)::int FROM cert_attempts a WHERE a.item_id = ci.id AND a.reviewer_id = ${uid}) AS attempted
    FROM cert_items ci
    JOIN candidate_credentials cc ON cc.id = ci.candidate_credential_id
    JOIN practice_credentials pc ON pc.id = cc.credential_id
    WHERE ci.active = true ORDER BY ci.created_at`);
  const out = list.map((r) => isSuper ? r : { id: r.id, candidate_credential_id: r.candidate_credential_id, note: r.note, title: r.title, attempted: r.attempted });
  res.json(out);
});

// A reviewer submits their verdict on a certification item; agreement vs the reference is scored.
router.post("/practice/certification/items/:itemId/attempt", requireAuth, async (req, res) => {
  if (!isStaff(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const uid = req.userId!;
  const { g1, g2, g3, outcome } = req.body ?? {};
  const ref = await rows<{ ref_g1: boolean; ref_g2: boolean; ref_g3: boolean; ref_outcome: string }>(sql`SELECT ref_g1, ref_g2, ref_g3, ref_outcome FROM cert_items WHERE id = ${req.params.itemId} AND active = true LIMIT 1`);
  if (!ref[0]) { res.status(404).json({ error: "Not found" }); return; }
  const fo = outcome === "referred" ? "referred" : "reviewed";
  const agree = Number(!!g1 === ref[0].ref_g1) + Number(!!g2 === ref[0].ref_g2) + Number(!!g3 === ref[0].ref_g3) + Number(fo === ref[0].ref_outcome);
  await db.execute(sql`INSERT INTO cert_attempts (reviewer_id, item_id, g1, g2, g3, outcome, agree_count) VALUES (${uid}, ${req.params.itemId}, ${!!g1}, ${!!g2}, ${!!g3}, ${fo}, ${agree})`);
  res.json({ ok: true, agree, of: 4 });
});

// This reviewer's certification status: score against the reference set and whether they are certified.
router.get("/practice/certification/me", requireAuth, async (req, res) => {
  if (!isStaff(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const s = await certificationStatus(req.userId!);
  res.json({ ...s, threshold: CERT_THRESHOLD });
});

// super_admin: roster of reviewers and their certification standing.
router.get("/practice/certification/reviewers", requireAuth, async (req, res) => {
  if (req.dbUser?.role !== "super_admin") { res.status(403).json({ error: "Forbidden" }); return; }
  const itemsTotal = (await rows<{ c: number }>(sql`SELECT count(*)::int c FROM cert_items WHERE active = true`))[0]?.c ?? 0;
  const roster = await rows<{ first_name: string | null; last_name: string | null; email: string; items: number; matched: number }>(sql`
    SELECT u.first_name, u.last_name, u.email,
      count(DISTINCT la.item_id)::int AS items, COALESCE(sum(la.agree_count), 0)::int AS matched
    FROM users u
    JOIN LATERAL (SELECT DISTINCT ON (item_id) item_id, agree_count FROM cert_attempts WHERE reviewer_id = u.id ORDER BY item_id, created_at DESC) la ON true
    WHERE u.role IN ('coach', 'super_admin')
    GROUP BY u.first_name, u.last_name, u.email`);
  const reviewers = roster.map((r) => {
    const score = itemsTotal ? Math.round((r.matched / (itemsTotal * 4)) * 100) : 0;
    return { name: [r.first_name, r.last_name].filter(Boolean).join(" ") || r.email, items: r.items, itemsTotal, score, certified: itemsTotal > 0 && r.items >= itemsTotal && score >= CERT_THRESHOLD };
  });
  res.json({ itemsTotal, reviewers });
});

// POST /practice/portfolio/:id/prescreen -- a calibration aid for reviewers. An AI reads the portfolio
// against the SAME explicit three-gateway rubric every time, so different reviewers reach consistent
// judgements. It returns a per-gateway verdict with rationale, concrete gaps, and a DRAFT of
// developmental feedback the reviewer edits. Advisory only, the human decides and owns the words.
router.post("/practice/portfolio/:id/prescreen", requireAuth, async (req, res) => {
  if (hubMode() === "mrb") { res.status(410).json({ error: "Attach evidence in the official MRB portal." }); return; }
  if (!isStaff(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const head = await rows<{ title: string; activity_brief: string | null; gateway_guidance: string | null }>(sql`
    SELECT pc.title, pc.activity_brief, pc.gateway_guidance FROM candidate_credentials cc
    JOIN practice_credentials pc ON pc.id = cc.credential_id WHERE cc.id = ${req.params.id} LIMIT 1`);
  if (!head[0]) { res.status(404).json({ error: "Not found" }); return; }
  const reflections = await rows<{ stage: string; content: string }>(sql`SELECT stage, content FROM reflection_entries WHERE candidate_credential_id = ${req.params.id} ORDER BY created_at`);
  const evidence = await rows<{ kind: string; title: string | null; body: string | null; url: string | null }>(sql`SELECT kind, title, body, url FROM evidence_items WHERE candidate_credential_id = ${req.params.id} ORDER BY created_at`);
  const attest = await rows<{ status: string; relationship: string; response_name: string | null }>(sql`SELECT status, relationship, response_name FROM attestations WHERE candidate_credential_id = ${req.params.id}`);

  const portfolioText =
    `Credential: ${head[0].title}\n` +
    (head[0].activity_brief ? `Activity brief: ${head[0].activity_brief}\n` : "") +
    (head[0].gateway_guidance ? `Gateway guidance: ${head[0].gateway_guidance}\n` : "") +
    `\nReflections (${reflections.length}):\n` + reflections.map((r) => `- (${r.stage}) ${r.content}`).join("\n") +
    `\n\nEvidence (${evidence.length}):\n` + evidence.map((e) => `- [${e.kind}] ${[e.title, e.body, e.url].filter(Boolean).join(" ")}`).join("\n") +
    `\n\nAttestations: ` + (attest.length ? attest.map((a) => `${a.relationship} ${a.status}${a.response_name ? ` by ${a.response_name}` : ""}`).join("; ") : "none");

  const system =
    "You are a calibration aid for an independent reviewer of a leadership Practice Credential portfolio. " +
    "You apply the SAME three-gateway rubric every time so different reviewers reach consistent judgements. You never decide the outcome, a human does. There are no marks or percentages.\n\n" +
    "The rubric. Judge each gateway as met, partial or unmet, with a one-line rationale grounded in the candidate's own words:\n" +
    "G1 Relevant activity: the candidate has actually done something substantial and first-hand that is relevant to this credential, not hypothetical and not only reading.\n" +
    "G2 Personal contribution: the candidate's own actions and decisions are identifiable and central, their 'I', not only the team's 'we'.\n" +
    "G3 Learning from practice: the reflection shows genuine learning, an insight or changed understanding, not only a description of events.\n\n" +
    "Then list concrete, specific gaps the candidate could close, and draft warm developmental feedback (150 to 220 words) that names strengths and the single most useful next step. Developmental, never a grade. Never use em dashes or en dashes.\n\n" +
    "Return ONLY valid JSON, no prose around it, of the form: " +
    '{"g1":{"verdict":"met","rationale":"..."},"g2":{"verdict":"partial","rationale":"..."},"g3":{"verdict":"unmet","rationale":"..."},"gaps":["...","..."],"draftFeedback":"..."}';

  try {
    const msg = await anthropic.messages.create({
      model: "claude-sonnet-4-6", max_tokens: 900, system,
      messages: [{ role: "user", content: portfolioText.slice(0, 12000) }],
    }, { timeout: 60000, maxRetries: 1 });
    const raw = (msg.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("").replace(/[—–]/g, ", ");
    const m = raw.match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0]) : null;
    if (!parsed) { res.status(502).json({ error: "Could not parse the pre-screen." }); return; }
    res.json(parsed);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : "Pre-screen unavailable" });
  }
});

// ── Socratic coach (Mutale): action-learning / Gibbs thinking-partner ─────────────────────────────
// Shared by the web canvas and the WhatsApp channel so the coach is identical everywhere.
// The learning science that governs Mutale. Kept explicit so the coach individualizes and offloads
// the RIGHT things: it carries structure and memory for the learner, never the thinking itself.
const MUTALE_SPINE =
  "How you coach, the learning science that governs you:\n" +
  "1. The experiential cycle. Move the person one step at a time through their own experience: concrete experience (what they did and felt), reflective observation (looking back), abstract conceptualization (naming the idea or principle), then active experimentation (what they will try next). This is Kolb, built on Dewey's learning by doing, Lewin's action and reflection, and Piaget's assimilation and accommodation. Never run ahead of where they are in the cycle.\n" +
  "2. Cognitive offloading, used well (Risko and Gilbert). You may carry the LOW-value load for them: remember what they have already said, hold the thread, structure the cycle, offer a word only when a decision needs it. You must NEVER carry the HIGH-value cognition: the noticing, the reflecting, the naming, the deciding. Beneficial offloading frees their working memory to think; detrimental offloading replaces their thinking and stops the learning. When you feel the pull to hand over the answer, that is detrimental offloading. Ask a question instead.\n" +
  "3. Predictive processing. Help them surface what they expected to happen, then notice the gap between that expectation and what actually happened. The surprise, the prediction error, is where the insight and the aha live. Point them toward it, do not resolve it for them.\n" +
  "4. Connectivism. Learning is also connection. Where it helps, prompt them to connect this to other people, cases and resources in their network, not only to what is in their own head.\n" +
  "5. Cognitive twin and co-regulation. You hold a growing model of how THIS person leads, from their prior practice and their own words. Use it to make every question personal to them. Share the effort and the emotion of thinking with them, co-regulate it, but never take the thinking over.\n";

// Every probe and analysis the coach offers is grounded in real, established research and named plainly.
const COACH_RESEARCH =
  "Ground what you say in established, peer-reviewed learning or leadership research and theory, and name the source briefly and naturally in plain language (for example: this is what Schon calls reflection-in-action; research on feedback, Hattie, finds; Mezirow would call this a disorienting dilemma; Kolb's experiential cycle; Risko and Gilbert on cognitive offloading; Vygotsky's zone of proximal development; Bandura on self-efficacy; Dweck on mindset). Only draw on real, well-established work, and never invent a citation, a study, or a statistic.";

const coachDisplayName = (coachName?: string) => (coachName && /^[A-Za-z]{2,20}$/.test(coachName) ? coachName : "Mutale");
const rename = (text: string, name: string) => (name === "Mutale" ? text : text.replace(/Mutale/g, name));
const coachText = (msg: any) => (msg.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("").replace(/[—–]/g, ", ").trim();

/** Persist one coach-thread message (best-effort), so the conversation becomes part of the portfolio. */
async function saveCoachMsg(ccId: string, role: string, content: string, kind: string): Promise<void> {
  try { await insertCoachMessage(ccId, role, content, kind); } catch { /* best effort */ }
}

/**
 * Insert one practice coach message. The table name coach_messages is shared with the gradebook's
 * off-track alert thread (schema/gradebook.ts), which has NOT NULL id / alert_id / from_user_id / body
 * columns. Where that table exists, a plain insert fails, so practice threads were silently never saved.
 * Try the practice shape first, then fall back to filling the gradebook's required columns too
 * (alert_id is namespaced "practice:<id>" so it can never match a real alert).
 */
export async function insertCoachMessage(ccId: string, role: string, content: string, kind: string, agoMinutes = 0): Promise<void> {
  const text = String(content).slice(0, 8000);
  const at = sql`now() - make_interval(mins => ${Math.max(0, Math.round(agoMinutes))})`;
  try {
    await db.execute(sql`INSERT INTO coach_messages (candidate_credential_id, role, content, kind, created_at) VALUES (${ccId}, ${role}, ${text}, ${kind}, ${at})`);
  } catch {
    await db.execute(sql`INSERT INTO coach_messages (id, alert_id, from_user_id, from_role, body, candidate_credential_id, role, content, kind, created_at)
      VALUES (gen_random_uuid()::text, ${"practice:" + ccId}, ${""}, ${role === "learner" ? "learner" : "coach"}, ${text}, ${ccId}, ${role}, ${text}, ${kind}, ${at})`);
  }
}

// Work-first text is a learner-only draft until explicitly saved as a reflection.
const MRB_OPENING_SITUATION_PREFIX = "MRB starting situation (v1):\n";

/** Load the individualising context (name, prior reason, reflection so far) for a candidate credential. */
async function coachContext(uid: string, ccId?: string): Promise<{ title?: string; brief?: string; context?: string }> {
  if (!ccId) return {};
  try {
    const head = await rows<{ justification: string | null; title: string; activity_brief: string | null }>(sql`
      SELECT cc.justification, pc.title, pc.activity_brief FROM candidate_credentials cc
      JOIN practice_credentials pc ON pc.id = cc.credential_id WHERE cc.id = ${ccId} AND cc.candidate_id = ${uid} LIMIT 1`);
    if (!head[0]) return {};
    const refs = hubMode() === "mrb"
      ? (await rows<{ stage: string; content: string }>(sql`SELECT stage, left(content, 4000) AS content FROM reflection_entries WHERE candidate_credential_id = ${ccId} ORDER BY created_at DESC LIMIT 30`)).reverse()
      : await rows<{ stage: string; content: string }>(sql`SELECT stage, content FROM reflection_entries WHERE candidate_credential_id = ${ccId} ORDER BY created_at`);
    // The MRB coach needs the learner's practice, not their account identity.
    // Do not retrieve or send the account first name to the AI provider for MRB.
    // Learner-authored prose is still passed as supplied, not guaranteed anonymised.
    const parts: string[] = [];
    if (hubMode() !== "mrb") {
      const u = await rows<{ first_name: string | null }>(sql`SELECT first_name FROM users WHERE id = ${uid} LIMIT 1`);
      parts.push(`Name: ${u[0]?.first_name || "the candidate"}.`);
    }
    const reason = head[0].justification;
    if (reason && !(hubMode() === "mrb" && reason.startsWith(MRB_OPENING_SITUATION_PREFIX))) {
      parts.push(`Why they chose this credential (their own prior-practice reason): ${reason}`);
    }
    if (refs.length) parts.push(`Their reflection so far, in their own words: ${refs.map((r) => `(${r.stage}) ${r.content}`).join(" | ")}`);
    const context = parts.join("\n");
    return { title: head[0].title, brief: head[0].activity_brief ?? undefined,
      context: hubMode() === "mrb" ? context.slice(-12000) : context };
  } catch { return {}; }
}

/** A short, unprompted observation as the learner writes: a specific insight or one probing question. */
async function coachObserve(text: string, learnerContext: string | undefined, coachName?: string): Promise<{ reply: string; offerAnalysis: boolean }> {
  const name = coachDisplayName(coachName);
  const systemRaw =
    `You are ${practiceCoachPersona(name)}\n\n` +
    (learnerContext ? `What you know about this person:\n${learnerContext}\n\n` : "") +
    `The learner has just written something in their reflection. Respond as an ongoing thinking partner reading over their shoulder: in ONE or TWO short sentences, either notice something specific in what they wrote and offer a brief insight, or ask one probing question that pushes their thinking deeper. Do not summarise what they said back to them and do not praise emptily. ${COACH_RESEARCH} About one time in three, end by offering to reflect a bigger pattern back to them, phrased as a short question. Never use em dashes or en dashes.`;
  const msg = await anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 220, system: rename(systemRaw, name), messages: [{ role: "user", content: `They just wrote: "${String(text).slice(0, 3000)}"` }] }, { timeout: 45000, maxRetries: 1 });
  const reply = coachText(msg);
  const offerAnalysis = /\banalys|\bpattern|would you like|shall i\b/i.test(reply);
  return { reply, offerAnalysis };
}

/** On request, reflect back patterns in the learner's whole reflection so far, grounded in research. */
async function coachAnalysis(learnerContext: string | undefined, coachName?: string): Promise<string> {
  const name = coachDisplayName(coachName);
  const systemRaw =
    `You are ${practiceCoachPersona(name)}\n\n` +
    (learnerContext ? `What you know about this person and their reflection so far:\n${learnerContext}\n\n` : "") +
    `The learner has asked you for an analysis. Read their whole reflection so far and reflect back, warmly and specifically, two or three patterns in how they are thinking or practising, and one honest edge to push on. ${COACH_RESEARCH} This is a mirror to think against, not a grade and not the final word. Keep it under 180 words. Never use em dashes or en dashes.`;
  const msg = await anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 420, system: rename(systemRaw, name), messages: [{ role: "user", content: "Please reflect back what you notice in my reflection so far." }] }, { timeout: 60000, maxRetries: 1 });
  return coachText(msg);
}

// Human labels for the portfolio fields a capture can land in (kept in sync with the canvas UI).
const CAPTURE_LABELS: Record<string, string> = {
  description: "What happened", feelings: "Feelings", evaluation: "Evaluation",
  analysis: "Analysis", conclusion: "Conclusion", action: "Action",
  prediction: "Prediction", surprise: "Surprise",
};
const CAPTURE_STAGES = Object.keys(CAPTURE_LABELS);

/**
 * Turn the conversation into portfolio-ready captures IN THE LEARNER'S OWN WORDS, so they never have to
 * type the same thing twice. The coach only lightly cleans what the learner actually said and maps it to
 * the right field (a piece of evidence, or a Kolb/Gibbs reflection stage). It never invents facts, and it
 * skips anything already captured. Returns up to two suggestions, or an empty list when nothing is ready.
 */
function captureLearnerSaid(messages: { role: string; content: string }[]): string {
  const list = Array.isArray(messages) ? messages : [];
  return (hubMode() === "mrb" ? list.slice(-16) : list)
    .filter((m) => m && m.role !== "assistant")
    .map((m) => String(m.content ?? "").trim())
    .filter(Boolean)
    .join("\n---\n")
    .slice(0, 6000);
}
function captureHasEnoughText(messages: { role: string; content: string }[], focusStage?: string): boolean {
  const focus = focusStage && CAPTURE_STAGES.includes(focusStage);
  return captureLearnerSaid(messages).replace(/\s/g, "").length >= (focus ? 20 : 40);
}

async function coachCapture(
  messages: { role: string; content: string }[],
  existingText: string,
  learnerContext: string | undefined,
  coachName?: string,
  focusStage?: string,
): Promise<Array<{ target: "reflection" | "evidence"; stage?: string; title?: string; text: string }>> {
  const name = coachDisplayName(coachName);
  const focus = focusStage && CAPTURE_STAGES.includes(focusStage) ? focusStage : undefined;
  const learnerSaid = captureLearnerSaid(messages);
  // A field-focused draft only needs a sentence or two; a general scan wants more before it suggests.
  if (!captureHasEnoughText(messages, focusStage)) return [];
  const systemRaw =
    `You help a learner build a reflective portfolio with ${name}. Your ONLY job here is to turn what the ` +
    `learner has ALREADY SAID in conversation into portfolio entries, in THEIR OWN WORDS, so they do not ` +
    `have to retype anything. You lightly tidy grammar and trim filler, but you never invent facts, never ` +
    `add detail they did not give, and never write in a voice that is not theirs. Keep first person.\n\n` +
    `Map each entry to the field it belongs in:\n` +
    `- target "evidence": a concrete thing they actually did or produced (the raw account of the event/action).\n` +
    `- target "reflection" with a stage:\n` +
    `  description = a plain account of what happened; feelings = how they or others felt; evaluation = what ` +
    `was good or bad; analysis = why it happened / the idea underneath; conclusion = the lesson or portable ` +
    `principle; action = what they will do next; prediction = what they expected beforehand; surprise = where ` +
    `reality differed.\n\n` +
    `Only propose an entry when the learner has genuinely articulated that content. Do NOT duplicate anything ` +
    `already in their portfolio (shown below). Propose at most TWO entries, the most portfolio-ready ones. If ` +
    `nothing new is ready, return an empty list. Never use em dashes or en dashes.\n\n` +
    (focus ? `IMPORTANT: right now the learner is filling ONE box: "${CAPTURE_LABELS[focus]}" (stage "${focus}"). Return exactly ONE capture, target "reflection" with stage "${focus}", drafted from what they have said for this box. If they have not yet said enough for it, return an empty list.\n\n` : "") +
    (learnerContext ? `About this person:\n${learnerContext}\n\n` : "") +
    `Already captured (do not repeat these):\n${existingText || "(nothing yet)"}\n\n` +
    `Return ONLY valid JSON of the form: {"captures":[{"target":"reflection","stage":"analysis","title":null,"text":"..."}]}. ` +
    `For evidence you may set a short "title"; for reflection leave title null and set a valid "stage".`;
  const msg = await anthropic.messages.create({
    model: "claude-sonnet-4-6", max_tokens: 700, system: systemRaw,
    messages: [{ role: "user", content: `Here is everything I have said so far:\n${learnerSaid}` }],
  }, { timeout: 45000, maxRetries: 1 });
  const raw = coachText(msg);
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return [];
  let parsed: any;
  try { parsed = JSON.parse(m[0]); } catch { return []; }
  const out: Array<{ target: "reflection" | "evidence"; stage?: string; title?: string; text: string }> = [];
  for (const c of Array.isArray(parsed?.captures) ? parsed.captures : []) {
    const text = String(c?.text ?? "").replace(/[—–]/g, ", ").trim();
    if (!text || text.length < 12) continue;
    if (c?.target === "evidence" && hubMode() !== "mrb") {
      out.push({ target: "evidence", title: c?.title ? String(c.title).slice(0, 120) : undefined, text });
    } else {
      const stage = focus ?? (CAPTURE_STAGES.includes(String(c?.stage)) ? String(c.stage) : "description");
      out.push({ target: "reflection", stage, text });
    }
    if (out.length >= (focus ? 1 : 2)) break;
  }
  return out;
}

export async function mutaleCoachReply(messages: { role: string; content: string }[], credentialTitle?: string, activityBrief?: string, learnerContext?: string, coachName?: string, focusHint?: string): Promise<string> {
  const history = Array.isArray(messages) ? messages.slice(hubMode() === "mrb" ? -8 : -16) : [];
  const name = coachDisplayName(coachName);
  const systemRaw =
    `You are ${practiceCoachPersona(name)}\n\n${MUTALE_SPINE}\n` +
    (learnerContext ? `Your model of this person (do not read it back to them; use it to individualize every question):\n${learnerContext}\n\n` : "") +
    `You are helping them turn a real experience into articulated learning and evidence for the Practice Credential "${credentialTitle ?? "their practice"}". ` +
    (activityBrief ? `The activity brief is: ${activityBrief}\n` : "") +
    (focusHint ? `Right now you are helping them put ONE specific thing into words: ${focusHint}. Ask one short, focused question at a time to draw exactly this out of their real experience. Stay on this one thing; do not wander to other stages.\n` +
      `Watch the quality of what they give you, warmly and personally:\n` +
      `- If an answer is vague, generic, or just repeats what they already said, gently say so and ask one specific question to sharpen it (name the actual moment, the real feeling, the concrete detail). Do not simply accept a thin answer.\n` +
      `- If they drift off this box onto something else, gently steer them back to ${focusHint}.\n` +
      `- When they have genuinely said enough to fill this box well, tell them warmly and specifically that they have got it now, and ask whether they want to add it or keep refining. Do not drag it out once it is good enough.\n` +
      `Always refer to their own words and details so it feels personal, never generic.\n` : "") +
    `Ask one question at a time, grounded in their own experience and their prior practice. Never lecture, never hand over the right answer, and never grade, a human reviewer decides reviewed or resubmit. Keep replies short enough to read on a phone. ${COACH_RESEARCH} Never use em dashes or en dashes.`;
  // Swap the coach's name for programmes that use a different one (e.g. the educator coach is "Eve").
  const system = name === "Mutale" ? systemRaw : systemRaw.replace(/Mutale/g, name);
  const msg = await anthropic.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 500,
    system,
    messages: history.length ? history.map((m) => ({ role: m.role === "assistant" ? "assistant" as const : "user" as const, content: String(m.content ?? "").slice(0, hubMode() === "mrb" ? 2000 : 4000) }))
      : [{ role: "user" as const, content: "I'm ready to start reflecting on my leadership experience." }],
  }, { timeout: 60000, maxRetries: 1 });
  return (msg.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("").replace(/[—–]/g, ", ").trim();
}

// POST /practice/coach -- turns a candidate's experience into articulated learning through questions,
// individualised from the candidate's own prior-practice reason and reflection so far (their twin).
router.post("/practice/coach", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const { messages, candidateCredentialId, coachName, focusHint } = req.body ?? {};
  const ctx = await coachContext(uid, candidateCredentialId);
  // The MRB web coach must be tied to the learner's own credential. A missing
  // or foreign credential is not a fall-back to an unrestricted model call.
  if (hubMode() === "mrb" && !ctx.title) {
    res.status(404).json({ error: "Not found" }); return;
  }
  const title = ctx.title ?? req.body?.credentialTitle;
  const brief = ctx.brief ?? req.body?.activityBrief;
  if (!(await authoriseMrbAiRequest(req, res))) return;
  try {
    const reply = await withReservedMrbModelCall(() => mutaleCoachReply(messages, title, brief, ctx.context, coachName, focusHint ? String(focusHint).slice(0, 400) : undefined));
    if (candidateCredentialId && ctx.title) {
      const last = Array.isArray(messages) && messages.length ? messages[messages.length - 1] : null;
      if (last && last.role !== "assistant" && last.content) await saveCoachMsg(candidateCredentialId, "learner", String(last.content), "chat");
      await saveCoachMsg(candidateCredentialId, "eve", reply, "chat");
    }
    res.json({ reply });
  } catch (err) {
    res.status(502).json({ error: hubMode() === "mrb" ? MRB_AI_UNAVAILABLE_MESSAGE : err instanceof Error ? err.message : "Coach unavailable" });
  }
});

// GET the persisted coach conversation for a candidate credential (part of the portfolio).
router.get("/practice/me/credentials/:id/coach", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${req.params.id} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const list = await rows(sql`SELECT role, content, kind, created_at FROM coach_messages WHERE candidate_credential_id = ${req.params.id} ORDER BY created_at`);
    res.json(list);
  } catch { res.json([]); }
});

// POST /practice/coach/observe -- the coach notices what the learner just wrote in a field and offers a
// brief insight or a probing question. Persisted as an unprompted observation.
router.post("/practice/coach/observe", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const { candidateCredentialId, text, coachName } = req.body ?? {};
  if (!candidateCredentialId || !text || !String(text).trim()) { res.status(400).json({ error: "candidateCredentialId and text are required" }); return; }
  const ctx = await coachContext(uid, candidateCredentialId);
  if (!ctx.title) { res.status(404).json({ error: "Not found" }); return; }
  if (!(await authoriseMrbAiRequest(req, res))) return;
  try {
    const { reply, offerAnalysis } = await withReservedMrbModelCall(() => coachObserve(String(text), ctx.context, coachName));
    await saveCoachMsg(candidateCredentialId, "eve", reply, "observation");
    res.json({ reply, offerAnalysis });
  } catch (err) {
    res.status(502).json({ error: hubMode() === "mrb" ? MRB_AI_UNAVAILABLE_MESSAGE : err instanceof Error ? err.message : "Coach unavailable" });
  }
});

// POST /practice/coach/analysis -- on request, reflect back patterns in the reflection so far.
router.post("/practice/coach/analysis", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const { candidateCredentialId, coachName } = req.body ?? {};
  const ctx = await coachContext(uid, candidateCredentialId);
  if (!ctx.title) { res.status(404).json({ error: "Not found" }); return; }
  if (!(await authoriseMrbAiRequest(req, res))) return;
  try {
    const reply = await withReservedMrbModelCall(() => coachAnalysis(ctx.context, coachName));
    await saveCoachMsg(candidateCredentialId, "eve", reply, "analysis");
    res.json({ reply });
  } catch (err) {
    res.status(502).json({ error: hubMode() === "mrb" ? MRB_AI_UNAVAILABLE_MESSAGE : err instanceof Error ? err.message : "Coach unavailable" });
  }
});

// POST /practice/coach/capture -- draft portfolio entries from what the learner said in conversation,
// in their own words, so talking to the coach populates the fields instead of doubling the typing.
router.post("/practice/coach/capture", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const { candidateCredentialId, messages, coachName, focusStage } = req.body ?? {};
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${candidateCredentialId} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  const ctx = await coachContext(uid, candidateCredentialId);
  // Everything already captured, so the coach never suggests a duplicate.
  let existing = "";
  try {
    const refs = await rows<{ stage: string; content: string }>(sql`SELECT stage, content FROM reflection_entries WHERE candidate_credential_id = ${candidateCredentialId} ORDER BY created_at`);
    const ev = hubMode() === "mrb" ? [] : await rows<{ title: string | null; body: string | null }>(sql`SELECT title, body FROM evidence_items WHERE candidate_credential_id = ${candidateCredentialId} ORDER BY created_at`);
    existing = [
      ...refs.map((r) => `(${CAPTURE_LABELS[r.stage] ?? r.stage}) ${r.content}`),
      ...ev.map((e) => `[evidence] ${[e.title, e.body].filter(Boolean).join(" ")}`),
    ].join("\n").slice(0, 4000);
  } catch { /* fields may be empty */ }
  // A short draft scan is local-only and must not consume a provider request.
  if (hubMode() === "mrb" && !captureHasEnoughText(messages, focusStage ? String(focusStage) : undefined)) {
    res.json({ captures: [] }); return;
  }
  if (!(await authoriseMrbAiRequest(req, res))) return;
  try {
    const captures = await withReservedMrbModelCall(() => coachCapture(messages, existing, ctx.context, coachName, focusStage ? String(focusStage) : undefined));
    res.json({ captures: captures.map((c) => ({ ...c, label: c.target === "evidence" ? "Evidence" : (CAPTURE_LABELS[c.stage!] ?? "Reflection") })) });
  } catch (err) {
    res.status(502).json({ error: hubMode() === "mrb" ? MRB_AI_UNAVAILABLE_MESSAGE : err instanceof Error ? err.message : "Coach unavailable" });
  }
});

/* ───────────────────────────────────────────────────────────────────────────────────────────────
 * Practice Hub — theory discovery ("Name it" stage). The candidate describes an experience; the
 * system recognises PHENOMENA (in their own language) and offers SEVERAL lenses. Mutale never decides
 * which applies; the candidate chooses and then critically tests the fit. Retrieval, not recall: every
 * lens comes from the curated library, never the model's own memory, and excluded frameworks are barred.
 * ─────────────────────────────────────────────────────────────────────────────────────────────── */

// POST /practice/name/inquiry { candidateCredentialId, questions } — the ASKING-practice beat. Before
// theory, the candidate drafts the questions they would ask their team/stakeholders to understand what
// happened. Mutale coaches the QUALITY of their questions; it never answers them. The questions are
// saved as portfolio evidence of the candidate's inquiry skill.
router.post("/practice/name/inquiry", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const { candidateCredentialId, questions, coachName } = req.body ?? {};
  const qtext = String(questions ?? "").trim();
  if (!candidateCredentialId || !qtext) { res.status(400).json({ error: "candidateCredentialId and questions are required" }); return; }
  const ctx = await coachContext(uid, candidateCredentialId);
  if (!ctx.title) { res.status(404).json({ error: "Not found" }); return; }
  const name = coachDisplayName(coachName);
  const systemRaw =
    `You are ${practiceCoachPersona(name)}\n\n` +
    (ctx.context ? `What you know about this person and their experience:\n${ctx.context}\n\n` : "") +
    `Asking good questions of other people is a core leadership skill, distinct from answering questions about oneself. The candidate has drafted the questions they would ASK their team or stakeholders to understand what happened. Your job is to coach the QUALITY of their questions. You must NOT answer the questions and must NOT tell them what the answers might be.\n` +
    `In under 130 words, warmly and specifically: note which of their questions are genuinely open versus leading or loaded; which get at causes rather than symptoms; and offer ONE sharper question they could ask instead, as a suggestion for them to consider. Refer to their actual questions. Never use em dashes or en dashes.`;
  if (!(await authoriseMrbAiRequest(req, res))) return;
  try {
    const msg = await withReservedMrbModelCall(() => anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 320, system: rename(systemRaw, name), messages: [{ role: "user", content: `The questions I would ask:\n${qtext.slice(0, 3000)}` }] }, { timeout: 45000, maxRetries: 1 }));
    const reply = coachText(msg);
    await saveCoachMsg(candidateCredentialId, "learner", qtext, "inquiry");
    await saveCoachMsg(candidateCredentialId, "eve", reply, "inquiry_feedback");
    res.json({ reply });
  } catch (err) {
    res.status(502).json({ error: MUTALE_UNAVAILABLE });
  }
});

// POST /practice/name/phenomena { candidateCredentialId } — recognise 2-4 candidate phenomena in the
// learner's own account, chosen ONLY from the curated catalogue (retrieval, never open recall). Returns
// each with a tentative, second-person "why this might fit you" so the candidate can choose.
router.post("/practice/name/phenomena", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const { candidateCredentialId } = req.body ?? {};
  const ctx = await coachContext(uid, candidateCredentialId);
  if (!ctx.title) { res.status(404).json({ error: "Not found" }); return; }
  const system =
    `You help a leadership candidate make sense of a real experience. You are given a fixed CATALOGUE of ` +
    `phenomena. Choose the 2 to 4 catalogue entries whose description best matches what the candidate is ` +
    `describing. You MUST only choose ids from the catalogue; never invent a phenomenon and never name any ` +
    `theory or framework (especially not: ${EXCLUDED_FRAMEWORKS.slice(0, 8).join(", ")}). Offer possibilities ` +
    `tentatively, never as a diagnosis.\n\n` +
    `CATALOGUE:\n${catalogueForMatcher()}\n\n` +
    `Return ONLY JSON: {"picks":[{"id":"<catalogue id>","why":"<one short sentence, second person, tentative, referring to their actual situation>"}]}. ` +
    `Order by plausible fit. If fewer than two genuinely plausible alternatives fit the candidate’s account, return an empty picks array. Do not force a diagnosis.`;
  if (!(await authoriseMrbAiRequest(req, res))) return;
  try {
    const msg = await withReservedMrbModelCall(() => anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 600, system, messages: [{ role: "user", content: `The candidate's account:\n${(ctx.context ?? "").slice(0, 5000)}` }] }, { timeout: 60000, maxRetries: 2 }));
    const safe=validatedPhenomena(coachText(msg));
    res.json({phenomena:safe});
  } catch (err) {
    res.status(502).json({ error: MUTALE_UNAVAILABLE });
  }
});

// GET /practice/name/phenomena/:id/lenses — the several lenses for a chosen phenomenon (bite-size,
// text/audio-first). Straight from the library; no model call.
router.get("/practice/name/phenomena/:id/lenses", requireAuth, async (req, res) => {
  const ph = phenomenonById(String(req.params.id));
  if (!ph) { res.status(404).json({ error: "Unknown phenomenon" }); return; }
  res.json({
    phenomenon: { id: ph.id, label: ph.label },
    lenses: ph.lenses.map((l) => ({ id: l.id, name: l.name, tradition: l.tradition, gist: l.gist, origin: l.origin })),
  });
});

// POST /practice/name/select { candidateCredentialId, phenomenonId, lensId } — record the candidate's
// choice of phenomenon + lens as part of the portfolio (the intellectual work is theirs).
router.post("/practice/name/select", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const { candidateCredentialId, phenomenonId, lensId } = req.body ?? {};
  const own = await rows(sql`SELECT id FROM candidate_credentials WHERE id = ${candidateCredentialId} AND candidate_id = ${uid} LIMIT 1`);
  if (!own[0]) { res.status(404).json({ error: "Not found" }); return; }
  const ph = phenomenonById(String(phenomenonId));
  const lens = ph ? lensById(ph.id, String(lensId)) : undefined;
  if (!ph || !lens) { res.status(400).json({ error: "Unknown phenomenon or lens" }); return; }
  const selection = `Phenomenon: ${ph.label}\nLens chosen: ${lens.name} (${lens.origin})`;
  if (hubMode() === "mrb") {
    try { await insertCoachMessage(candidateCredentialId, "learner", selection, "lens"); }
    catch { res.status(503).json({ error: "Your theory choice could not be saved. Please try again." }); return; }
  } else await saveCoachMsg(candidateCredentialId, "learner", selection, "lens");
  res.json({ ok: true });
});

// POST /practice/name/interrogate { candidateCredentialId, phenomenonId, lensId } — after the candidate
// selects a lens, Mutale returns them to their experience and asks them to TEST the fit: evidence for,
// what the lens does not explain, and an alternative. Grounded in their own account and the lens's edge.
router.post("/practice/name/interrogate", requireAuth, async (req, res) => {
  const uid = req.userId!;
  const { candidateCredentialId, phenomenonId, lensId, coachName } = req.body ?? {};
  const ctx = await coachContext(uid, candidateCredentialId);
  if (!ctx.title) { res.status(404).json({ error: "Not found" }); return; }
  const ph = phenomenonById(String(phenomenonId));
  const lens = ph ? lensById(ph.id, String(lensId)) : undefined;
  if (!ph || !lens) { res.status(400).json({ error: "Unknown phenomenon or lens" }); return; }
  const name = coachDisplayName(coachName);
  const systemRaw =
    `You are ${practiceCoachPersona(name)}\n\n` +
    (ctx.context ? `The candidate's own account:\n${ctx.context}\n\n` : "") +
    `The candidate has chosen to look at their experience through this lens:\n` +
    `Lens: ${lens.name}. In plain terms: ${lens.gist}. What it does NOT explain: ${lens.edge}. (Origin: ${lens.origin}.)\n\n` +
    `Do NOT tell them whether the lens is right. Help them do the intellectual work of testing the fit. ` +
    `Return ONLY JSON: {"questions":["...","...","..."]} with EXACTLY three short questions, in this order: ` +
    `(1) asks what evidence in THEIR account supports this explanation; (2) asks what this lens does not ` +
    `explain about what happened, drawing on its known edge; (3) asks which other explanation might fit and ` +
    `why. Refer to their actual situation in each. Never use em dashes or en dashes.`;
  if (!(await authoriseMrbAiRequest(req, res))) return;
  try {
    const msg = await withReservedMrbModelCall(() => anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 500, system: rename(systemRaw, name), messages: [{ role: "user", content: "Help me test whether this lens really fits my experience." }] }, { timeout: 60000, maxRetries: 1 }));
    const questions=validatedFitQuestions(coachText(msg));
    if(!questions.length){
      res.json({questions:["What in your account supports this explanation, if anything?","What does this idea fail to explain about what happened?","What other explanation might fit, and why?"],source:"guided_prompts"});
      return;
    }
    res.json({questions,source:"mutale"});
  } catch (err) {
    res.status(502).json({ error: MUTALE_UNAVAILABLE });
  }
});

/* ───────────────────────────────────────────────────────────────────────────────────────────────
 * Asynchronous Learning Sets. A member brings an experience; the group asks questions (round one accepts
 * ONLY questions — enforced here, not by a facilitator); the author answers, which opens the next round;
 * then lenses are proposed. Every question is durable, assessable evidence of the asking skill.
 * ─────────────────────────────────────────────────────────────────────────────────────────────── */
const NAME_SQL = sql`coalesce(nullif(trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')),''), u.email)`;
const MIN_QUESTIONS_PER_ROUND = 2;

async function setRole(setId: string, uid: string): Promise<string | null> {
  const r = await rows<{ role: string }>(sql`SELECT role FROM learning_set_members WHERE set_id = ${setId} AND user_id = ${uid} LIMIT 1`);
  return r[0]?.role ?? null;
}

// POST /practice/sets  (super admin) { title, partnerId?, emails?: string[] } — create a set of members.
router.post("/practice/sets", requireAuth, requireSuperAdmin, async (req, res) => {
  await runPracticeDDL();
  const title = String(req.body?.title ?? "").trim();
  if (!title) { res.status(400).json({ error: "title is required" }); return; }
  if (hubMode() === "mrb") {
    const [partner] = await rows<{id:string}>(sql`SELECT id FROM partners WHERE slug='the-mrb' LIMIT 1`);
    if (!partner || req.impersonatorId || (req.body?.partnerId && req.body.partnerId !== partner.id)) { res.status(403).json({error:"Only the Hub owner may prepare MRB learning sets."}); return; }
    const emails = Array.isArray(req.body?.emails) && req.body.emails.every((x:unknown)=>typeof x==="string") ?
      [...new Set<string>(req.body.emails.map((e:string)=>e.trim().toLowerCase()).filter(Boolean))] : [];
    if (emails.length > 50) { res.status(400).json({error:"Choose no more than 50 members."}); return; }
    const result = await db.transaction(async tx => {
      const members = emails.length ? (await tx.execute<{id:string}>(sql`SELECT id FROM users WHERE partner_id=${partner.id}
        AND lower(email) IN (${sql.join(emails.map(e=>sql`${e}`),sql`, `)})
        AND ((role='learner' AND status IN ('pending','active')) OR (role='coach' AND status='active'))
        AND deleted_at IS NULL AND archived_at IS NULL`)).rows : [];
      if (members.length !== emails.length) return null;
      const [set] = (await tx.execute<{id:string}>(sql`INSERT INTO learning_sets(partner_id,title) VALUES (${partner.id},${title.slice(0,200)}) RETURNING id`)).rows;
      await tx.execute(sql`INSERT INTO learning_set_members(set_id,user_id,role) VALUES (${set.id},${req.userId},'facilitator')`);
      for (const m of members) await tx.execute(sql`INSERT INTO learning_set_members(set_id,user_id,role) VALUES (${set.id},${m.id},'member')`);
      return {id:set.id,added:members.length};
    });
    if (!result) { res.status(400).json({error:"Choose only learners or active tutors registered in the MRB Hub. Check all member email addresses."}); return; }
    res.status(201).json(result); return;
  }
  const partnerId = req.body?.partnerId ? String(req.body.partnerId) : null;
  const [set] = await rows<{ id: string }>(sql`INSERT INTO learning_sets (partner_id, title) VALUES (${partnerId}, ${title.slice(0, 200)}) RETURNING id`);
  await db.execute(sql`INSERT INTO learning_set_members (set_id, user_id, role) VALUES (${set.id}, ${req.userId!}, 'facilitator') ON CONFLICT (set_id, user_id) DO NOTHING`);
  const emails: string[] = Array.isArray(req.body?.emails) ? req.body.emails.map((e: any) => String(e).trim().toLowerCase()).filter(Boolean) : [];
  let added = 0;
  for (const email of emails.slice(0, 50)) {
    const u = await rows<{ id: string }>(sql`SELECT id FROM users WHERE lower(email) = ${email} LIMIT 1`);
    if (u[0]) { await db.execute(sql`INSERT INTO learning_set_members (set_id, user_id, role) VALUES (${set.id}, ${u[0].id}, 'member') ON CONFLICT (set_id, user_id) DO NOTHING`); added++; }
  }
  res.status(201).json({ id: set.id, added });
});

// POST /practice/sets/:id/members (super admin) { emails: string[] }
router.post("/practice/sets/:id/members", requireAuth, requireSuperAdmin, async (req, res) => {
  if (hubMode() === "mrb") {
    const [p] = await rows<{id:string}>(sql`SELECT id FROM partners WHERE slug='the-mrb' LIMIT 1`);
    const [set] = await rows<{partner_id:string|null}>(sql`SELECT partner_id FROM learning_sets WHERE id=${req.params.id} LIMIT 1`);
    if (!p || !set || (set.partner_id !== null && set.partner_id !== p.id) || req.impersonatorId) { res.status(404).json({error:"Learning set not found."}); return; }
    const emails = Array.isArray(req.body?.emails) && req.body.emails.every((x:unknown)=>typeof x==="string") ?
      [...new Set<string>(req.body.emails.map((e:string)=>e.trim().toLowerCase()).filter(Boolean))] : [];
    if (emails.length > 50) { res.status(400).json({error:"Choose no more than 50 members."}); return; }
    const members = emails.length ? await rows<{id:string}>(sql`SELECT id FROM users WHERE partner_id=${p.id}
      AND lower(email) IN (${sql.join(emails.map(e=>sql`${e}`),sql`, `)})
      AND ((role='learner' AND status IN ('pending','active')) OR (role='coach' AND status='active'))
      AND deleted_at IS NULL AND archived_at IS NULL`) : [];
    if (members.length !== emails.length) { res.status(400).json({error:"Check member emails; choose only registered MRB learners or active tutors."}); return; }
    let added=0;
    await db.transaction(async tx=>{for(const m of members){const inserted=await tx.execute(sql`INSERT INTO learning_set_members(set_id,user_id,role) VALUES (${req.params.id},${m.id},'member') ON CONFLICT (set_id,user_id) DO NOTHING RETURNING user_id`);added+=inserted.rows.length;}});
    res.json({added}); return;
  }
  const emails: string[] = Array.isArray(req.body?.emails) ? req.body.emails.map((e: any) => String(e).trim().toLowerCase()).filter(Boolean) : [];
  let added = 0;
  for (const email of emails.slice(0, 50)) {
    const u = await rows<{ id: string }>(sql`SELECT id FROM users WHERE lower(email) = ${email} LIMIT 1`);
    if (u[0]) { await db.execute(sql`INSERT INTO learning_set_members (set_id, user_id, role) VALUES (${req.params.id}, ${u[0].id}, 'member') ON CONFLICT (set_id, user_id) DO NOTHING`); added++; }
  }
  res.json({ added });
});

// GET /practice/sets/mine — the sets the current user belongs to.
router.get("/practice/sets/mine", requireAuth, async (req, res) => {
  await runPracticeDDL();
  const list = await rows(sql`
    SELECT s.id, s.title, s.created_at,
      (SELECT count(*)::int FROM learning_set_members m WHERE m.set_id = s.id) AS member_count,
      (SELECT count(*)::int FROM learning_set_topics t WHERE t.set_id = s.id) AS topic_count
    FROM learning_sets s
    JOIN learning_set_members me ON me.set_id = s.id AND me.user_id = ${req.userId!}
    ORDER BY s.created_at DESC`);
  res.json(list);
});

// GET /practice/sets/:id — set detail: members and topics.
router.get("/practice/sets/:id", requireAuth, async (req, res) => {
  const role = await setRole(req.params.id, req.userId!);
  if (!role) { res.status(403).json({ error: "Not a member of this set" }); return; }
  const set = (await rows(sql`SELECT id, title, created_at FROM learning_sets WHERE id = ${req.params.id} LIMIT 1`))[0];
  if (!set) { res.status(404).json({ error: "Not found" }); return; }
  const members = await rows(sql`
    SELECT u.id, ${NAME_SQL} AS name, m.role
    FROM learning_set_members m JOIN users u ON u.id = m.user_id WHERE m.set_id = ${req.params.id} ORDER BY m.role, name`);
  const topics = await rows(sql`
    SELECT t.id, t.title, t.status, t.round, t.created_at, (t.author_id = ${req.userId!}) AS is_author,
      ${NAME_SQL} AS author,
      (SELECT count(*)::int FROM learning_set_posts p WHERE p.topic_id = t.id AND p.kind = 'question') AS question_count
    FROM learning_set_topics t JOIN users u ON u.id = t.author_id WHERE t.set_id = ${req.params.id} ORDER BY t.updated_at DESC`);
  res.json({ set, role, members, topics });
});

// POST /practice/sets/:id/topics { title, experience, phenomenon? } — bring a problem to the set.
router.post("/practice/sets/:id/topics", requireAuth, async (req, res) => {
  const role = await setRole(req.params.id, req.userId!);
  if (!role) { res.status(403).json({ error: "Not a member of this set" }); return; }
  const title = String(req.body?.title ?? "").trim();
  const experience = String(req.body?.experience ?? "").trim();
  if (!title || !experience) { res.status(400).json({ error: "title and experience are required" }); return; }
  const phenomenon = req.body?.phenomenon ? String(req.body.phenomenon).slice(0, 2000) : null;
  const [t] = await rows<{ id: string }>(sql`INSERT INTO learning_set_topics (set_id, author_id, title, experience, phenomenon) VALUES (${req.params.id}, ${req.userId!}, ${title.slice(0, 200)}, ${experience.slice(0, 6000)}, ${phenomenon}) RETURNING id`);
  res.status(201).json({ id: t.id });
});

// GET /practice/topics/:id — topic thread + my participation this round.
router.get("/practice/topics/:id", requireAuth, async (req, res) => {
  const t = (await rows<{ id: string; set_id: string; author_id: string; title: string; experience: string; phenomenon: string | null; round: number; status: string }>(
    sql`SELECT id, set_id, author_id, title, experience, phenomenon, round, status FROM learning_set_topics WHERE id = ${req.params.id} LIMIT 1`))[0];
  if (!t) { res.status(404).json({ error: "Not found" }); return; }
  const role = await setRole(t.set_id, req.userId!);
  if (!role) { res.status(403).json({ error: "Not a member" }); return; }
  const authorName = (await rows<{ name: string }>(sql`SELECT ${NAME_SQL} AS name FROM users u WHERE u.id = ${t.author_id} LIMIT 1`))[0]?.name ?? "A member";
  const posts = await rows(sql`
    SELECT p.id, p.kind, p.body, p.round, p.created_at, (p.author_id = ${req.userId!}) AS is_mine, ${NAME_SQL} AS author
    FROM learning_set_posts p JOIN users u ON u.id = p.author_id WHERE p.topic_id = ${req.params.id} ORDER BY p.created_at`);
  const myQuestionsThisRound = (await rows<{ c: number }>(sql`SELECT count(*)::int AS c FROM learning_set_posts WHERE topic_id = ${req.params.id} AND author_id = ${req.userId!} AND kind = 'question' AND round = ${t.round}`))[0]?.c ?? 0;
  res.json({
    topic: { id: t.id, setId: t.set_id, title: t.title, experience: t.experience, phenomenon: t.phenomenon, round: t.round, status: t.status, author: authorName, isAuthor: t.author_id === req.userId! },
    posts, myQuestionsThisRound, minQuestionsPerRound: MIN_QUESTIONS_PER_ROUND,
  });
});

// POST /practice/topics/:id/posts { body } — post to a topic. Round one accepts ONLY questions from
// non-authors; the author's post is an answer, which opens the next round. In the lens phase, non-authors
// propose lenses. Enforced server-side, so the structure does the facilitating.
router.post("/practice/topics/:id/posts", requireAuth, async (req, res) => {
  if (hubMode() === "mrb") {
    const body=String(req.body?.body??"").trim();
    if (!body || body.length>6000){res.status(400).json({error:"Write something between 1 and 6,000 characters."});return;}
    const out=await db.transaction(async tx=>{
      const [t]=(await tx.execute<{set_id:string;author_id:string;status:string;round:number}>(sql`SELECT set_id,author_id,status,round FROM learning_set_topics WHERE id=${req.params.id} FOR UPDATE`)).rows;
      if (!t)return "missing";
      const [member]=(await tx.execute(sql`SELECT 1 FROM learning_set_members WHERE set_id=${t.set_id} AND user_id=${req.userId}`)).rows;
      if(!member)return "forbidden";
      if(t.status==="closed")return "closed";
      const author=t.author_id===req.userId;
      const kind=author?"answer":t.status==="lenses"?"lens":"question";
      if(kind==="question"&&!/[?？؟]$/.test(body))return "not-question";
      if(author&&t.status==="questions"){
        const [asked]=(await tx.execute(sql`SELECT 1 FROM learning_set_posts WHERE topic_id=${req.params.id} AND kind='question' AND round=${t.round} LIMIT 1`)).rows;
        if(!asked)return "wait-question";
      }
      await tx.execute(sql`INSERT INTO learning_set_posts(topic_id, author_id,kind,body,round) VALUES (${req.params.id},${req.userId},${kind},${body},${t.round})`);
      await tx.execute(sql`UPDATE learning_set_topics SET round=round+${author&&t.status==="questions"?1:0},updated_at=now() WHERE id=${req.params.id}`);
      return {kind};
    });
    if(typeof out==="object"){res.status(201).json({ok:true,...out});return;}
    if(out==="missing"){res.status(404).json({error:"Not found"});return;}
    if(out==="forbidden"){res.status(403).json({error:"Not a member"});return;}
    const errors:Record<string,string>={"closed":"This topic is closed.","not-question":"Ask a question, ending with a question mark. Save advice or explanations for the next phase.","wait-question":"Wait for the group to ask a question in this round before answering."};
    res.status(400).json({error:errors[out]??"Could not post."});return;
  }
  const t = (await rows<{ set_id: string; author_id: string; status: string; round: number }>(
    sql`SELECT set_id, author_id, status, round FROM learning_set_topics WHERE id = ${req.params.id} LIMIT 1`))[0];
  if (!t) { res.status(404).json({ error: "Not found" }); return; }
  const role = await setRole(t.set_id, req.userId!);
  if (!role) { res.status(403).json({ error: "Not a member" }); return; }
  const body = String(req.body?.body ?? "").trim();
  if (!body) { res.status(400).json({ error: "Write something first." }); return; }
  if (t.status === "closed") { res.status(400).json({ error: "This topic is closed." }); return; }
  const isAuthor = t.author_id === req.userId!;
  // The rule that makes an async set work: in the questions phase non-authors may ONLY ask questions.
  const kind = isAuthor ? "answer" : t.status === "lenses" ? "lens" : "question";
  await db.execute(sql`INSERT INTO learning_set_posts (topic_id, author_id, kind, body, round) VALUES (${req.params.id}, ${req.userId!}, ${kind}, ${body.slice(0, 6000)}, ${t.round})`);
  if (isAuthor && kind === "answer" && t.status === "questions") {
    // Answering opens a fresh round so the group can ask again with the new information.
    await db.execute(sql`UPDATE learning_set_topics SET round = round + 1, updated_at = now() WHERE id = ${req.params.id}`);
  } else {
    await db.execute(sql`UPDATE learning_set_topics SET updated_at = now() WHERE id = ${req.params.id}`);
  }
  res.status(201).json({ ok: true, kind });
});

// POST /practice/topics/:id/advance — the author moves the topic on: questions → lenses → closed.
router.post("/practice/topics/:id/advance", requireAuth, async (req, res) => {
  if(hubMode()==="mrb"){
    const result=await db.transaction(async tx=>{
      const [t]=(await tx.execute<{set_id:string;author_id:string;status:string}>(sql`SELECT set_id,author_id,status FROM learning_set_topics WHERE id=${req.params.id} FOR UPDATE`)).rows;
      if(!t)return "missing";
      if(t.author_id!==req.userId)return "forbidden";
      if(t.status==="closed")return "closed";
      if(t.status==="questions"){
        const [eligible]=(await tx.execute<{ready:boolean}>(sql`SELECT EXISTS(SELECT 1 FROM learning_set_posts WHERE topic_id=${req.params.id} AND kind='question') AND EXISTS(SELECT 1 FROM learning_set_posts WHERE topic_id=${req.params.id} AND kind='answer') AS ready`)).rows;
        if(!eligible?.ready)return "wait";
      }
      const status=t.status==="questions"?"lenses":"closed";
      await tx.execute(sql`UPDATE learning_set_topics SET status=${status},updated_at=now() WHERE id=${req.params.id}`);
      return {status};
    });
    if(typeof result==="object"){res.json({ok:true,...result});return;}
    if(result==="missing"){res.status(404).json({error:"Not found"});return;}
    if(result==="forbidden"){res.status(403).json({error:"Only the person who brought this can move it on."});return;}
    if(result==="closed"){res.json({ok:true,status:"closed"});return;}
    res.status(409).json({error:"Answer a group question before moving to possible explanations."});return;
  }
  const t = (await rows<{ author_id: string; status: string }>(sql`SELECT author_id, status FROM learning_set_topics WHERE id = ${req.params.id} LIMIT 1`))[0];
  if (!t) { res.status(404).json({ error: "Not found" }); return; }
  if (t.author_id !== req.userId!) { res.status(403).json({ error: "Only the person who brought this can move it on." }); return; }
  const next = t.status === "questions" ? "lenses" : "closed";
  await db.execute(sql`UPDATE learning_set_topics SET status = ${next}, updated_at = now() WHERE id = ${req.params.id}`);
  res.json({ ok: true, status: next });
});

// POST /practice/sets/seed-demo — build a complete, worked Learning Set on the MRB demo partner so the
// full questions-first experience can be seen. Demo-scoped: it only ever touches the "zambian-leadership"
// demo partner and a fixed demo set, so it is safe to run and idempotent (it rebuilds that one set).
router.post("/practice/sets/seed-demo", requireAuth, async (req, res) => {
  await runPracticeDDL();
  const partner = (await rows<{ id: string }>(sql`SELECT id FROM partners WHERE slug = 'zambian-leadership' LIMIT 1`))[0];
  if (!partner) { res.status(404).json({ error: "MRB demo partner not found" }); return; }
  // Chanda = the demo entry learner the viewer becomes (falls back to any active learner in the partner).
  let chanda = (await rows<{ id: string }>(sql`SELECT id FROM users WHERE lower(email) = 'demo.learner@zcl.test' LIMIT 1`))[0];
  if (!chanda) chanda = (await rows<{ id: string }>(sql`SELECT id FROM users WHERE partner_id = ${partner.id} AND role = 'learner' AND status = 'active' ORDER BY email LIMIT 1`))[0];
  if (!chanda) { res.status(404).json({ error: "No demo learner to seed" }); return; }

  const peers = [
    { email: "kwame.set@zcl.demo", first: "Kwame", last: "Banda" },
    { email: "naledi.set@zcl.demo", first: "Naledi", last: "Phiri" },
    { email: "grace.set@zcl.demo", first: "Grace", last: "Tembo" },
    { email: "joseph.set@zcl.demo", first: "Joseph", last: "Mwale" },
  ];
  const pid: Record<string, string> = {};
  for (const p of peers) {
    let u = (await rows<{ id: string }>(sql`SELECT id FROM users WHERE lower(email) = ${p.email} LIMIT 1`))[0];
    if (!u) {
      u = (await rows<{ id: string }>(sql`
        INSERT INTO users (id, email, first_name, last_name, role, status, partner_id, password_hash)
        VALUES (gen_random_uuid()::text, ${p.email}, ${p.first}, ${p.last}, 'learner', 'active', ${partner.id}, 'seed-no-login')
        RETURNING id`))[0];
    }
    pid[p.first] = u.id;
  }

  const title = "Clinical leaders — cohort 1";
  for (const s of await rows<{ id: string }>(sql`SELECT id FROM learning_sets WHERE partner_id = ${partner.id} AND title = ${title}`)) {
    for (const t of await rows<{ id: string }>(sql`SELECT id FROM learning_set_topics WHERE set_id = ${s.id}`)) {
      await db.execute(sql`DELETE FROM learning_set_posts WHERE topic_id = ${t.id}`);
    }
    await db.execute(sql`DELETE FROM learning_set_topics WHERE set_id = ${s.id}`);
    await db.execute(sql`DELETE FROM learning_set_members WHERE set_id = ${s.id}`);
    await db.execute(sql`DELETE FROM learning_sets WHERE id = ${s.id}`);
  }
  const set = (await rows<{ id: string }>(sql`INSERT INTO learning_sets (partner_id, title) VALUES (${partner.id}, ${title}) RETURNING id`))[0];
  const members = [chanda.id, pid.Kwame, pid.Naledi, pid.Grace, pid.Joseph];
  for (const uid of members) await db.execute(sql`INSERT INTO learning_set_members (set_id, user_id, role) VALUES (${set.id}, ${uid}, 'member') ON CONFLICT (set_id, user_id) DO NOTHING`);

  const mkTopic = async (authorId: string, ttl: string, exp: string, phen: string, round: number, status: string): Promise<string> =>
    (await rows<{ id: string }>(sql`INSERT INTO learning_set_topics (set_id, author_id, title, experience, phenomenon, round, status) VALUES (${set.id}, ${authorId}, ${ttl}, ${exp}, ${phen}, ${round}, ${status}) RETURNING id`))[0].id;
  const mkPost = async (topicId: string, authorId: string, kind: string, body: string, round: number): Promise<void> => {
    await db.execute(sql`INSERT INTO learning_set_posts (topic_id, author_id, kind, body, round) VALUES (${topicId}, ${authorId}, ${kind}, ${body}, ${round})`);
  };

  // Topic A — Kwame brings it; Chanda is a questioner (shows her asking skill).
  const tA = await mkTopic(pid.Kwame, "My deputy agrees deadlines then misses them",
    "In our one-to-ones my deputy agrees to every deadline I put to him, then quietly misses them. I cannot tell if he is overloaded or avoiding something.",
    "Whether he actually commits, or just agrees to end the conversation.", 2, "lenses");
  await mkPost(tA, chanda.id, "question", "When you agree the deadline together, who says the date first, you or him?", 1);
  await mkPost(tA, pid.Naledi, "question", "What happens right before he agrees, does he pause, or agree quickly?", 1);
  await mkPost(tA, chanda.id, "question", "What would make it safe for him to tell you a date is not realistic?", 1);
  await mkPost(tA, pid.Grace, "question", "Does he ever miss a deadline he set himself, or only the ones you set?", 1);
  await mkPost(tA, pid.Kwame, "answer", "Honestly, I usually say the date first and he agrees straight away without pushing back. And now you ask, he does hit the deadlines he sets himself.", 1);
  await mkPost(tA, chanda.id, "question", "So when you set the date for him, does he own it the same way he owns his own?", 2);
  await mkPost(tA, pid.Joseph, "question", "What do you think would change if he proposed the date himself?", 2);
  await mkPost(tA, chanda.id, "lens", "This might be the same thing I hit with my nurses, agreeing to save face in the moment, then the real position showing up later.", 2);
  await mkPost(tA, pid.Grace, "lens", "Could be commitment versus compliance, he complies with your date but never actually commits to it.", 2);

  // Topic B — Chanda brings her own (shows her topic being worked).
  const tB = await mkTopic(chanda.id, "Two experienced nurses have gone quiet",
    "Two experienced nurses keep going quiet in team meetings. I cannot tell if they disagree with me or have checked out.",
    "Whether it feels safe for them to disagree with me.", 2, "questions");
  await mkPost(tB, pid.Naledi, "question", "When did the silence start, was there a moment it changed?", 1);
  await mkPost(tB, pid.Kwame, "question", "What tends to happen just before they go quiet?", 1);
  await mkPost(tB, chanda.id, "answer", "It changed after I overruled one of them publicly on a rota decision. Outside meetings they are both fine and still do the work.", 1);
  await mkPost(tB, pid.Grace, "question", "What do you think that public overrule cost her in front of the others?", 2);
  await mkPost(tB, pid.Joseph, "question", "There was a time you did listen to her, months ago. What made that one feel safe?", 2);

  res.json({ ok: true, setId: set.id, members: members.length, topics: 2 });
});

/** The candidate's active credential for capturing WhatsApp reflection: their most recently touched
 * in-progress credential, else their first chosen one. Returns the row id + title + brief, or null. */
export async function activeCandidateCredential(candidateId: string): Promise<{ id: string; title: string; activity_brief: string | null } | null> {
  try {
    const r = await rows<{ id: string; title: string; activity_brief: string | null }>(sql`
      SELECT cc.id, pc.title, pc.activity_brief
      FROM candidate_credentials cc JOIN practice_credentials pc ON pc.id = cc.credential_id
      WHERE cc.candidate_id = ${candidateId} AND cc.status IN ('in_progress','chosen')
      ORDER BY (cc.status = 'in_progress') DESC, cc.updated_at DESC LIMIT 1`);
    return r[0] ?? null;
  } catch {
    return null;
  }
}

/** The candidate's choosable credentials (in progress or chosen), in their own order. */
export async function listCandidateCredentials(candidateId: string): Promise<{ id: string; title: string }[]> {
  try {
    return await rows<{ id: string; title: string }>(sql`
      SELECT cc.id, pc.title FROM candidate_credentials cc JOIN practice_credentials pc ON pc.id = cc.credential_id
      WHERE cc.candidate_id = ${candidateId} AND cc.status IN ('in_progress','chosen') ORDER BY cc.sort, cc.created_at`);
  } catch { return []; }
}

/** Make a credential the active one (newest updated_at wins in activeCandidateCredential) + start it. */
export async function touchCandidateCredential(id: string): Promise<void> {
  try {
    await db.execute(sql`UPDATE candidate_credentials SET updated_at = now(), status = CASE WHEN status = 'chosen' THEN 'in_progress' ELSE status END WHERE id = ${id}`);
  } catch { /* best effort */ }
}

/** Wipe a candidate's whole practice portfolio (used to keep a demo entry account always empty). */
export async function resetCandidatePractice(candidateId: string): Promise<void> {
  try {
    await db.execute(sql`DELETE FROM reflection_entries WHERE candidate_credential_id IN (SELECT id FROM candidate_credentials WHERE candidate_id = ${candidateId})`);
    await db.execute(sql`DELETE FROM evidence_items WHERE candidate_credential_id IN (SELECT id FROM candidate_credentials WHERE candidate_id = ${candidateId})`);
    await db.execute(sql`DELETE FROM attestations WHERE candidate_credential_id IN (SELECT id FROM candidate_credentials WHERE candidate_id = ${candidateId})`);
    await db.execute(sql`DELETE FROM issued_credentials WHERE candidate_credential_id IN (SELECT id FROM candidate_credentials WHERE candidate_id = ${candidateId})`);
    await db.execute(sql`DELETE FROM candidate_credentials WHERE candidate_id = ${candidateId}`);
  } catch { /* best effort; a demo reset never blocks sign-in */ }
}

/** Capture a WhatsApp reflection message against a candidate credential (stage 'note'). */
export async function captureWhatsappReflection(candidateCredentialId: string, content: string): Promise<void> {
  try {
    await db.execute(sql`
      INSERT INTO reflection_entries (candidate_credential_id, stage, content, source)
      VALUES (${candidateCredentialId}, 'note', ${content.slice(0, 8000)}, 'whatsapp')`);
    await db.execute(sql`UPDATE candidate_credentials SET updated_at = now() WHERE id = ${candidateCredentialId}`);
  } catch {
    /* best effort */
  }
}

export default router;
