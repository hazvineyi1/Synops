import { Router, type Request, type Response, type NextFunction } from "express";
import { db } from "@workspace/db";
import {
  usersTable, partnersTable, organisationsTable, notificationsTable,
  passwordResetsTable, authSessionsTable, loginEventsTable,
} from "@workspace/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { requireAuth, requireSuperAdmin } from "../middlewares/requireAuth";
import { hubMode } from "../lib/hub";
import { ROLE } from "../lib/roles";
import { hashPassword, newSessionToken, cookieOptions, sessionExpiry, clientIp, SESSION_COOKIE, sha256, passwordProblem } from "../lib/auth";
import { logAudit } from "../lib/audit";
import { emailEnabled, sendSetPasswordEmail, sendEmail } from "../lib/email";
import { invitationDisposition, MRB_INVITE_HOURS, MRB_INVITE_TTL_MS } from "../lib/mrbInvitation";
import { CHECKIN_END_WINDOW_DAYS, CHECKIN_VERSION, CHECKIN_QUESTIONS, CHECKIN_OPTIONS, checkinPhase, parseCheckin, summariseCheckins, type Answer } from "../lib/mrbLeadershipCheckin";

/**
 * MRB hub administration. Mounted always, but answers 404 unless HUB_MODE=mrb. Everything here is
 * scoped to ONE tenant, the MRB partner and its organisation, whoever calls it, so even the platform
 * owner can only ever see MRB people and MRB data through these endpoints.
 *
 * Who may call: the MRB administrator (mrb_admin) and the platform owner (super_admin). Both are also
 * confined to the hub by lib/hubLockdown, which is enforced on every API request.
 *
 * Tables owned here are created on first use (CREATE TABLE IF NOT EXISTS), the same approach the
 * practice routes use, so no manual migration is needed on the hub database.
 */

const router = Router();
const MRB_HUB_SLUG = "the-mrb";

async function rows<T = any>(q: any): Promise<T[]> {
  const r: any = await db.execute(q);
  return (r?.rows ?? []) as T[];
}

let ddlDone: Promise<void> | null = null;
function ensureTables(): Promise<void> {
  ddlDone ??= (async () => {
    const stmts = [
      sql`CREATE TABLE IF NOT EXISTS hub_settings (
        partner_id text PRIMARY KEY,
        gradebook_enabled boolean NOT NULL DEFAULT false,
        grading_mode text NOT NULL DEFAULT 'complete_incomplete',
        updated_by text,
        updated_at timestamp NOT NULL DEFAULT now())`,
      sql`CREATE TABLE IF NOT EXISTS hub_join_links (
        code text PRIMARY KEY,
        partner_id text NOT NULL,
        role text NOT NULL DEFAULT 'learner',
        label text,
        requires_approval boolean NOT NULL DEFAULT true,
        active boolean NOT NULL DEFAULT true,
        uses integer NOT NULL DEFAULT 0,
        created_by text,
        created_at timestamp NOT NULL DEFAULT now())`,
      sql`CREATE TABLE IF NOT EXISTS mrb_launch_cohorts (
        id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
        partner_id text NOT NULL,
        label text NOT NULL,
        lead_id text NOT NULL REFERENCES users(id),
        created_by text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        started_by text,
        started_at timestamptz,
        UNIQUE (partner_id, label))`,
      sql`CREATE TABLE IF NOT EXISTS mrb_launch_members (
        cohort_id text NOT NULL REFERENCES mrb_launch_cohorts(id),
        learner_id text PRIMARY KEY REFERENCES users(id))`,
      sql`CREATE TABLE IF NOT EXISTS hub_messages (
        id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
        partner_id text NOT NULL,
        sender_id text NOT NULL,
        kind text NOT NULL DEFAULT 'message',
        audience text NOT NULL,
        target_id text,
        subject text NOT NULL,
        body text NOT NULL,
        link text,
        recipient_count integer NOT NULL DEFAULT 0,
        emailed_count integer NOT NULL DEFAULT 0,
        created_at timestamp NOT NULL DEFAULT now())`,
    ];
    for (const s of stmts) await db.execute(s);
  })().catch((e) => { ddlDone = null; throw e; });
  return ddlDone;
}

/** The MRB tenant every endpoint here is confined to. */
let scopeCache: { partnerId: string; orgId: string | null } | null = null;
async function hubScope(): Promise<{ partnerId: string; orgId: string | null } | null> {
  if (scopeCache) return scopeCache;
  const [partner] = await db.select({ id: partnersTable.id }).from(partnersTable).where(eq(partnersTable.slug, MRB_HUB_SLUG)).limit(1);
  if (!partner) return null;
  const [org] = await db.select({ id: organisationsTable.id }).from(organisationsTable)
    .where(and(eq(organisationsTable.partnerId, partner.id), eq(organisationsTable.name, "The Manchester Review Board"))).limit(1);
  scopeCache = { partnerId: partner.id, orgId: org?.id ?? null };
  return scopeCache;
}

function appBase(req: Request): string {
  return process.env.APP_URL?.replace(/\/$/, "") || `${req.protocol}://${req.get("host") ?? "localhost"}`;
}

const hubOnly = (_req: Request, res: Response, next: NextFunction) => {
  if (hubMode() !== "mrb") { res.status(404).json({ error: "Not found." }); return; }
  next();
};

const requireHubAdmin = (req: Request, res: Response, next: NextFunction) => {
  const role = req.dbUser?.role;
  if (role !== ROLE.MRB_ADMIN && role !== ROLE.SUPER_ADMIN) { res.status(403).json({ error: "Forbidden" }); return; }
  next();
};

const adminChain = [hubOnly, requireAuth, requireHubAdmin];

// Activity is a sign-in, a saved reflection, or a Learning Set contribution.
function learnerActivity(alias: "u" | "l") {
  const id = sql.raw(alias + ".id"), signIn = sql.raw(alias + ".last_login_at");
  return sql`GREATEST(${signIn},
    (SELECT max(r.created_at) FROM reflection_entries r JOIN candidate_credentials cc ON cc.id=r.candidate_credential_id WHERE cc.candidate_id=${id}),
    (SELECT max(p.created_at) FROM learning_set_posts p WHERE p.author_id=${id}))`;
}
function quietActivity(alias: "u" | "l") {
  return sql`(${learnerActivity(alias)} IS NULL OR ${learnerActivity(alias)} <= now() - interval '14 days')`;
}

function personOut(u: any) {
  return {
    id: u.id, email: u.email, firstName: u.firstName ?? null, lastName: u.lastName ?? null,
    role: u.role, status: u.status, lastLoginAt: u.lastLoginAt ?? null, createdAt: u.createdAt ?? null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// VIEW AS (platform owner only): see the hub exactly as an MRB admin, tutor or learner sees it.
// Uses the same short-lived impersonation session as the platform console (the real admin's own
// session is parked in a cookie, every request is attributed to the real admin, one hour limit).
// ─────────────────────────────────────────────────────────────────────────────────────────────────
const IMPERSONATOR_COOKIE = "praxis_impersonator";
const VIEW_AS_ROLES = [ROLE.MRB_ADMIN, ROLE.COACH, ROLE.LEARNER] as string[];

router.get("/mrb-admin/view-as/options", hubOnly, requireAuth, async (req, res) => {
  if (req.dbUser?.role !== ROLE.SUPER_ADMIN || req.impersonatorId) { res.status(403).json({ error: "Forbidden" }); return; }
  const scope = await hubScope();
  if (!scope) { res.json({ mrb_admin: [], coach: [], learner: [] }); return; }
  const people = await rows(sql`SELECT id, email, first_name AS "firstName", last_name AS "lastName", role
    FROM users WHERE partner_id = ${scope.partnerId} AND status = 'active' AND role IN ('mrb_admin','coach','learner')
    ORDER BY role, first_name, email LIMIT 300`);
  const out: Record<string, any[]> = { mrb_admin: [], coach: [], learner: [] };
  for (const p of people) out[p.role]?.push(p);
  res.json(out);
});

router.post("/mrb-admin/view-as/:id", hubOnly, requireAuth, async (req, res) => {
  if (req.dbUser?.role !== ROLE.SUPER_ADMIN || req.impersonatorId) { res.status(403).json({ error: "Forbidden" }); return; }
  const scope = await hubScope();
  if (!scope) { res.status(404).json({ error: "MRB tenant not found." }); return; }
  const [target] = await db.select().from(usersTable)
    .where(and(eq(usersTable.id, String(req.params.id)), eq(usersTable.partnerId, scope.partnerId))).limit(1);
  if (!target || !VIEW_AS_ROLES.includes(target.role) || target.status !== "active") {
    res.status(404).json({ error: "That person is not an active MRB administrator, tutor or learner." }); return;
  }
  const adminToken = req.cookies?.[SESSION_COOKIE];
  const token = newSessionToken();
  await db.insert(authSessionsTable).values({
    token, userId: target.id, impersonatorId: req.userId!,
    ipAddress: clientIp(req as any), userAgent: (req.headers["user-agent"] as string) ?? null,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  await db.insert(loginEventsTable).values({ userId: target.id, email: target.email, outcome: "impersonated", ipAddress: clientIp(req as any), impersonatorId: req.userId! });
  await logAudit(req, "user.impersonate", "user", target.id, { email: target.email, via: "mrb_hub_view_as", role: target.role });
  if (adminToken) res.cookie(IMPERSONATOR_COOKIE, adminToken, cookieOptions(60 * 60 * 1000));
  res.cookie(SESSION_COOKIE, token, cookieOptions(60 * 60 * 1000));
  res.json({ ok: true });
});

/** Back to the platform owner. Open to any signed-in user because, while viewing as someone, the caller IS them. */
router.post("/mrb-admin/view-as-stop", hubOnly, requireAuth, async (req, res) => {
  const adminToken = req.cookies?.[IMPERSONATOR_COOKIE];
  if (!adminToken) { res.status(400).json({ error: "You are not viewing as anyone." }); return; }
  const current = req.cookies?.[SESSION_COOKIE];
  if (current) await db.update(authSessionsTable).set({ revokedAt: new Date() }).where(eq(authSessionsTable.token, current));
  res.cookie(SESSION_COOKIE, adminToken, cookieOptions());
  res.clearCookie(IMPERSONATOR_COOKIE, { path: "/", sameSite: "lax" });
  res.json({ ok: true });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// PUBLIC: join links (a learner or tutor opens /join/:code and signs up).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

/** True for Postgres' unique-violation error: two requests racing to create the same email. */
function isDuplicateEmail(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === "23505" || e?.cause?.code === "23505";
}

router.get("/mrb-admin/join/:code", hubOnly, async (req, res) => {
  await ensureTables();
  const [link] = await rows(sql`SELECT code, role, label, requires_approval, active FROM hub_join_links WHERE code = ${req.params.code} LIMIT 1`);
  if (!link || !link.active) { res.status(404).json({ error: "This link is not valid or has been closed." }); return; }
  res.json({ role: link.role, label: link.label ?? null, requiresApproval: link.requires_approval });
});

router.post("/mrb-admin/join/:code", hubOnly, async (req, res) => {
  await ensureTables();
  const scope = await hubScope();
  const [link] = await rows(sql`SELECT code, role, requires_approval, active FROM hub_join_links WHERE code = ${req.params.code} LIMIT 1`);
  if (!scope || !link || !link.active) { res.status(404).json({ error: "This link is not valid or has been closed." }); return; }

  const email = String(req.body?.email ?? "").toLowerCase().trim();
  const password = String(req.body?.password ?? "");
  const firstName = String(req.body?.firstName ?? "").trim() || null;
  const lastName = String(req.body?.lastName ?? "").trim() || null;
  if (!email || !email.includes("@")) { res.status(400).json({ error: "Enter a valid email address." }); return; }
  const problem = passwordProblem(password);
  if (problem) { res.status(400).json({ error: problem }); return; }
  const existing = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, email)).limit(1);
  if (existing.length) { res.status(409).json({ error: "An account with that email already exists. Please sign in instead." }); return; }

  const role = link.role === "coach" ? "coach" : "learner"; // a link can never create an administrator
  const pending = !!link.requires_approval;
  let created: typeof usersTable.$inferSelect;
  try {
    [created] = await db.insert(usersTable).values({
      email, firstName, lastName, role: role as any, status: pending ? ("pending" as any) : "active",
      passwordHash: hashPassword(password), partnerId: scope.partnerId, organisationId: scope.orgId,
      lastLoginAt: pending ? null : new Date(),
    }).returning();
  } catch (err) {
    if (isDuplicateEmail(err)) { res.status(409).json({ error: "An account with that email already exists. Please sign in instead." }); return; }
    throw err;
  }
  await db.execute(sql`UPDATE hub_join_links SET uses = uses + 1 WHERE code = ${link.code}`);
  await logAudit(req, pending ? "mrb.join_pending" : "mrb.join", "user", created.id, { code: link.code, role });

  if (pending) { res.status(202).json({ ok: true, pending: true }); return; }
  const token = newSessionToken();
  await db.insert(authSessionsTable).values({
    token, userId: created.id, ipAddress: clientIp(req as any),
    userAgent: (req.headers["user-agent"] as string) ?? null, expiresAt: sessionExpiry(),
  });
  res.cookie(SESSION_COOKIE, token, cookieOptions());
  res.status(201).json({ ok: true, pending: false });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Overview
// ─────────────────────────────────────────────────────────────────────────────────────────────────

router.get("/mrb-admin/overview", ...adminChain, async (_req, res) => {
  await ensureTables();
  const scope = await hubScope();
  if (!scope) { res.status(503).json({ error: "The hub has not been set up yet." }); return; }
  const pid = scope.partnerId;
  const [people] = await rows(sql`
    SELECT
      count(*) FILTER (WHERE role = 'learner' AND status IN ('active','invited'))::int AS learners,
      count(*) FILTER (WHERE role = 'coach' AND status IN ('active','invited'))::int AS tutors,
      count(*) FILTER (WHERE status = 'pending')::int AS pending,
      count(*) FILTER (WHERE role = 'learner' AND status = 'active' AND ${learnerActivity('u')} > now() - interval '7 days')::int AS active7,
      count(*) FILTER (WHERE role = 'learner' AND status = 'active' AND ${quietActivity('u')})::int AS inactive14
    FROM users u WHERE partner_id = ${pid}`);
  const [creds] = await rows(sql`
    SELECT count(*)::int AS chosen,
      count(*) FILTER (WHERE status = 'submitted')::int AS submitted,
      count(*) FILTER (WHERE status = 'reviewed')::int AS reviewed
    FROM candidate_credentials WHERE partner_id = ${pid}`).catch(() => [{ chosen: 0, submitted: 0, reviewed: 0 }]);
  const [unassigned] = await rows(sql`
    SELECT count(*)::int AS n FROM users u
    WHERE u.partner_id = ${pid} AND u.role = 'learner' AND u.status IN ('active','invited')
      AND NOT EXISTS (SELECT 1 FROM tutor_assignments ta WHERE ta.candidate_id = u.id)`).catch(() => [{ n: 0 }]);
  res.json({ ...people, ...creds, learnersWithoutTutor: unassigned?.n ?? 0 });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// People: add, approve, suspend, remove
// ─────────────────────────────────────────────────────────────────────────────────────────────────

router.get("/mrb-admin/people", ...adminChain, async (req, res) => {
  const scope = await hubScope();
  if (!scope) { res.status(503).json({ error: "The hub has not been set up yet." }); return; }
  const role = String(req.query.role ?? "");
  const status = String(req.query.status ?? "");
  const q = String(req.query.q ?? "").trim().toLowerCase();
  if ((role && !["learner", "coach", "mrb_admin", "mrb_programme_lead"].includes(role)) ||
      (status && !["pending", "invited", "active", "suspended"].includes(status))) {
    res.status(400).json({ error: "Choose a valid role and status." });
    return;
  }
  await ensureTables();
  const list = await rows(sql`
    SELECT u.id, u.email, u.first_name, u.last_name, u.role, u.status, u.last_login_at, u.created_at,
      EXISTS (SELECT 1 FROM mrb_launch_members lm JOIN mrb_launch_cohorts lc ON lc.id = lm.cohort_id WHERE lm.learner_id = u.id AND lc.started_at IS NULL) AS waiting_for_cohort,
      (SELECT string_agg(coalesce(t.first_name || ' ' || t.last_name, t.email), ', ')
         FROM tutor_assignments ta JOIN users t ON t.id = ta.tutor_id WHERE ta.candidate_id = u.id) AS tutors
    FROM users u
    WHERE u.partner_id = ${scope.partnerId} AND (u.role IN ('learner','coach','mrb_admin') OR (u.role = 'mrb_programme_lead' AND ${req.dbUser!.role === ROLE.SUPER_ADMIN}))
      ${role ? sql`AND u.role = ${role}` : sql.empty()}
      ${status ? sql`AND u.status = ${status}` : sql.empty()}
      AND (${q} = '' OR lower(u.email) LIKE ${"%" + q + "%"} OR lower(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')) LIKE ${"%" + q + "%"})
    ORDER BY (u.status = 'pending') DESC, u.created_at DESC
    LIMIT 500`).catch((err) => {
      req.log?.error({ err }, "MRB People roster query failed");
      return null;
    });
  if (!list) { res.status(503).json({ error: "Could not load People. Please try again." }); return; }
  res.json(list.map((u: any) => ({
    id: u.id, email: u.email, firstName: u.first_name, lastName: u.last_name, role: u.role,
    status: u.status, lastLoginAt: u.last_login_at, createdAt: u.created_at, tutors: u.tutors ?? null, waitingForCohort: !!u.waiting_for_cohort,
  })));
});

router.post("/mrb-admin/people", ...adminChain, async (req, res) => {
  const scope = await hubScope();
  if (!scope) { res.status(503).json({ error: "The hub has not been set up yet." }); return; }
  const email = String(req.body?.email ?? "").toLowerCase().trim();
  const role = String(req.body?.role ?? "learner");
  const firstName = String(req.body?.firstName ?? "").trim() || null;
  const lastName = String(req.body?.lastName ?? "").trim() || null;
  if (!email || !email.includes("@")) { res.status(400).json({ error: "Enter a valid email address." }); return; }
  // An MRB administrator adds learners and tutors. Only the platform owner can add another administrator.
  const allowed: string[] = req.dbUser!.role === ROLE.SUPER_ADMIN ? ["learner", "coach", "mrb_admin", "mrb_programme_lead"] : ["learner", "coach"];
  if (!allowed.includes(role)) { res.status(403).json({ error: `You may add: ${allowed.join(", ")}.` }); return; }
  const existing = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, email)).limit(1);
  if (existing.length) { res.status(409).json({ error: "Someone with that email already exists." }); return; }

  let created: typeof usersTable.$inferSelect;
  try {
    [created] = await db.insert(usersTable).values({
      email, firstName, lastName, role: role as any, status: "invited", partnerId: scope.partnerId, organisationId: scope.orgId,
    }).returning();
  } catch (err) {
    if (isDuplicateEmail(err)) { res.status(409).json({ error: "Someone with that email already exists." }); return; }
    throw err;
  }
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + MRB_INVITE_TTL_MS);
  await db.insert(passwordResetsTable).values({ userId: created.id, tokenHash: sha256(token), issuedBy: "admin", issuedByUserId: req.userId!, expiresAt });
  const link = `${appBase(req)}/reset-password?token=${token}`;
  const emailed = emailEnabled() ? (await sendSetPasswordEmail(email, firstName, link, "invite", MRB_INVITE_HOURS)).ok : false;
  await logAudit(req, "mrb.person_add", "user", created.id, { email, role });
  // The link is returned so the admin can pass it on by WhatsApp when email is not delivered.
  res.status(201).json({ ...personOut(created), link, expiresAt, emailed });
});

async function inHub(rawId: string | string[]) {
  const id = String(rawId);
  const scope = await hubScope();
  if (!scope) return null;
  const [u] = await db.select().from(usersTable)
    .where(and(eq(usersTable.id, id), eq(usersTable.partnerId, scope.partnerId))).limit(1);
  return u ?? null;
}

router.patch("/mrb-admin/people/:id", ...adminChain, async (req, res) => {
  const u = await inHub(req.params.id);
  if (!u || !["learner", "coach", "mrb_admin", "mrb_programme_lead"].includes(u.role)) { res.status(404).json({ error: "Not found." }); return; }
  // An MRB administrator cannot change another administrator. Only the platform owner can.
  if ((u.role === "mrb_admin" || u.role === "mrb_programme_lead") && req.dbUser!.role !== ROLE.SUPER_ADMIN) { res.status(403).json({ error: "Forbidden" }); return; }
  const action = String(req.body?.action ?? "");
  if (action === "approve" || action === "reactivate") {
    await ensureTables();
    const outcome = await db.transaction(async tx => {
      // Same user-row lock as cohort preparation, so approval cannot slip
      // through while a pending person is being put onto a closed roster.
      const [current] = await tx.select().from(usersTable).where(eq(usersTable.id, u.id)).for("update");
      if (!current || (action === "approve" && current.status !== "pending") ||
        (action === "reactivate" && current.status !== "suspended")) return "wrong-status";
      const reserved = (await tx.execute(sql`
        SELECT 1 FROM mrb_launch_members lm JOIN mrb_launch_cohorts lc ON lc.id=lm.cohort_id
        WHERE lm.learner_id=${u.id} AND lc.started_at IS NULL LIMIT 1`)).rows;
      if (reserved.length) return "reserved";
      await tx.update(usersTable).set({ status: action === "approve" || current.passwordHash ? "active" : "invited" })
        .where(eq(usersTable.id, u.id));
      return "ok";
    });
    if (outcome === "reserved") { res.status(409).json({ error: "This learner belongs to a closed cohort. Only its assigned programme lead can start it; contact the Hub owner to change the roster." }); return; }
    if (outcome !== "ok") { res.status(409).json({ error: "This account is not waiting for that action." }); return; }
  } else if (action === "suspend") {
    if (u.id === req.userId) { res.status(400).json({ error: "You cannot suspend yourself." }); return; }
    await db.update(usersTable).set({ status: "suspended" }).where(eq(usersTable.id, u.id));
    await db.update(authSessionsTable).set({ revokedAt: new Date() }).where(eq(authSessionsTable.userId, u.id));
  } else if (action === "rename") {
    await db.update(usersTable).set({
      firstName: String(req.body?.firstName ?? "").trim() || null, lastName: String(req.body?.lastName ?? "").trim() || null,
    }).where(eq(usersTable.id, u.id));
  } else { res.status(400).json({ error: "Unknown action." }); return; }
  await logAudit(req, `mrb.person_${action}`, "user", u.id, {});
  const fresh = await inHub(u.id);
  res.json(personOut(fresh));
});

/** Remove = block sign-in, end sessions and unassign from tutors. Their work is kept (candidate data custody). */
router.delete("/mrb-admin/people/:id", ...adminChain, async (req, res) => {
  const u = await inHub(req.params.id);
  if (!u || !["learner", "coach", "mrb_programme_lead"].includes(u.role) || (u.role === "mrb_programme_lead" && req.dbUser!.role !== ROLE.SUPER_ADMIN)) { res.status(404).json({ error: "Not found." }); return; }
  await db.update(usersTable).set({ status: "suspended" }).where(eq(usersTable.id, u.id));
  await db.update(authSessionsTable).set({ revokedAt: new Date() }).where(eq(authSessionsTable.userId, u.id));
  await db.execute(sql`DELETE FROM tutor_assignments WHERE candidate_id = ${u.id} OR tutor_id = ${u.id}`).catch(() => {});
  await logAudit(req, "mrb.person_remove", "user", u.id, {});
  res.json({ ok: true });
});

/** Re-issue the set-password link (for someone who never received or lost it). */
router.post("/mrb-admin/people/:id/invite-link", ...adminChain, async (req, res) => {
  const u = await inHub(req.params.id);
  const disposition = invitationDisposition(req.dbUser?.role,u);
  if(disposition !== 200) {
    res.status(disposition).json({error:disposition===404?"Not found.":disposition===403?"Only the Hub owner can invite administrators or programme leads.":"Only an invited account can receive a new invitation. An existing learner should use Forgot password."});return;
  }
  if(!u){res.status(404).json({error:"Not found."});return;}
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + MRB_INVITE_TTL_MS);
  const issued = await db.transaction(async tx => {
    const [current] = await tx.select().from(usersTable).where(eq(usersTable.id,u.id)).for("update");
    if (!current || current.status !== "invited" || current.deletedAt || current.archivedAt || current.role !== u.role) return false;
    await tx.update(passwordResetsTable).set({usedAt:new Date()}).where(and(eq(passwordResetsTable.userId,u.id),isNull(passwordResetsTable.usedAt)));
    await tx.insert(passwordResetsTable).values({ userId: u.id, tokenHash: sha256(token), issuedBy: "admin", issuedByUserId: req.userId!, expiresAt });
    return true;
  });
  if (!issued) { res.status(409).json({ error: "This account is no longer awaiting an invitation." }); return; }
  const link = `${appBase(req)}/reset-password?token=${token}`;
  const emailed = emailEnabled() ? (await sendSetPasswordEmail(u.email, u.firstName ?? null, link, "invite", MRB_INVITE_HOURS)).ok : false;
  await logAudit(req, "mrb.invite_link", "user", u.id, {});
  res.json({ link, expiresAt, emailed });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Tutors: assign learners
// ─────────────────────────────────────────────────────────────────────────────────────────────────

router.put("/mrb-admin/learners/:id/tutors", ...adminChain, async (req, res) => {
  const scope = await hubScope();
  const learner = await inHub(req.params.id);
  if (!scope || !learner || learner.role !== "learner") { res.status(404).json({ error: "Not found." }); return; }
  const tutorIds: string[] = Array.isArray(req.body?.tutorIds) ? req.body.tutorIds.map(String) : [];
  if (tutorIds.length) {
    const ok = await db.select({ id: usersTable.id }).from(usersTable)
      .where(and(inArray(usersTable.id, tutorIds), eq(usersTable.partnerId, scope.partnerId), eq(usersTable.role, "coach")));
    if (ok.length !== new Set(tutorIds).size) { res.status(400).json({ error: "Choose tutors from your own tutor list." }); return; }
  }
  await db.execute(sql`DELETE FROM tutor_assignments WHERE candidate_id = ${learner.id}`);
  for (const t of new Set(tutorIds)) {
    await db.execute(sql`INSERT INTO tutor_assignments (candidate_id, tutor_id, partner_id) VALUES (${learner.id}, ${t}, ${scope.partnerId}) ON CONFLICT DO NOTHING`);
  }
  await logAudit(req, "mrb.tutor_assign", "user", learner.id, { tutorIds });
  res.json({ ok: true });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Statistics
// ─────────────────────────────────────────────────────────────────────────────────────────────────

/** One row per learner: progress and recent activity, so the admin can see who needs a nudge. */
router.get("/mrb-admin/learners", ...adminChain, async (_req, res) => {
  const scope = await hubScope();
  if (!scope) { res.json([]); return; }
  const list = await rows(sql`
    SELECT u.id, u.email, u.first_name, u.last_name, u.status, u.last_login_at, u.created_at,
      (SELECT count(*)::int FROM candidate_credentials cc WHERE cc.candidate_id = u.id) AS credentials,
      (SELECT count(*)::int FROM candidate_credentials cc WHERE cc.candidate_id = u.id AND cc.status = 'submitted') AS submitted,
      (SELECT count(*)::int FROM candidate_credentials cc WHERE cc.candidate_id = u.id AND cc.status = 'reviewed') AS reviewed,
      (SELECT count(*)::int FROM candidate_credentials cc WHERE cc.candidate_id = u.id AND cc.plan_approved_at IS NOT NULL) AS plans_approved,
      (SELECT count(*)::int FROM reflection_entries r JOIN candidate_credentials cc ON cc.id = r.candidate_credential_id WHERE cc.candidate_id = u.id) AS reflections,
      (SELECT count(*)::int FROM evidence_items e JOIN candidate_credentials cc ON cc.id = e.candidate_credential_id WHERE cc.candidate_id = u.id) AS evidence,
      ${learnerActivity('u')} AS last_activity,
      (SELECT string_agg(coalesce(t.first_name || ' ' || t.last_name, t.email), ', ')
         FROM tutor_assignments ta JOIN users t ON t.id = ta.tutor_id WHERE ta.candidate_id = u.id) AS tutors
    FROM users u
    WHERE u.partner_id = ${scope.partnerId} AND u.role = 'learner' AND u.status IN ('active','invited','pending')
    ORDER BY last_activity ASC NULLS FIRST
    LIMIT 1000`).catch((err) => { _req.log?.error({err},"MRB list query failed"); return null; });
  if(!list){res.status(503).json({error:"Could not load this list. Please try again."});return;}
  res.json(list.map((r: any) => ({
    id: r.id, email: r.email, firstName: r.first_name, lastName: r.last_name, status: r.status,
    lastLoginAt: r.last_login_at, lastActivity: r.last_activity, credentials: r.credentials, submitted: r.submitted,
    reviewed: r.reviewed, plansApproved: r.plans_approved, reflections: r.reflections, evidence: r.evidence, tutors: r.tutors ?? null,
  })));
});

router.get("/mrb-admin/learners/:id", ...adminChain, async (req, res) => {
  const u = await inHub(req.params.id);
  if (!u || u.role !== "learner") { res.status(404).json({ error: "Not found." }); return; }
  const credentials = await rows(sql`
    SELECT cc.id, pc.title, cc.status, cc.sort, cc.self_g1, cc.self_g2, cc.self_g3, cc.plan_approved_at, cc.submitted_at, cc.reviewed_at,
      (SELECT count(*)::int FROM reflection_entries r WHERE r.candidate_credential_id = cc.id) AS reflections,
      (SELECT count(*)::int FROM evidence_items e WHERE e.candidate_credential_id = cc.id) AS evidence,
      (SELECT max(r.created_at) FROM reflection_entries r WHERE r.candidate_credential_id = cc.id) AS last_reflection
    FROM candidate_credentials cc JOIN practice_credentials pc ON pc.id = cc.credential_id
    WHERE cc.candidate_id = ${u.id} ORDER BY cc.sort, cc.created_at`).catch(() => []);
  const tutors = await rows(sql`
    SELECT t.id, t.first_name, t.last_name, t.email FROM tutor_assignments ta JOIN users t ON t.id = ta.tutor_id WHERE ta.candidate_id = ${u.id}`).catch(() => []);
  const messages = await rows(sql`
    SELECT n.id, n.title, n.body, n.link, n.read, n.created_at FROM notifications n
    WHERE n.user_id = ${u.id} AND n.actor_id IS NOT NULL ORDER BY n.created_at DESC LIMIT 20`).catch(() => []);
  res.json({
    person: personOut(u),
    credentials: credentials.map((c: any) => ({
      id: c.id, title: c.title, status: c.status, sort: c.sort, gateways: [c.self_g1, c.self_g2, c.self_g3],
      planApprovedAt: c.plan_approved_at, submittedAt: c.submitted_at, reviewedAt: c.reviewed_at,
      reflections: c.reflections, evidence: c.evidence, lastReflection: c.last_reflection,
    })),
    tutors: tutors.map((t: any) => ({ id: t.id, name: [t.first_name, t.last_name].filter(Boolean).join(" ") || t.email, email: t.email })),
    messages: messages.map((m: any) => ({ id: m.id, title: m.title, body: m.body, link: m.link, read: m.read, createdAt: m.created_at })),
  });
});

/**
 * Tutor engagement. These are the interactions the hub actually records: assigned learners, learning
 * plans approved, posts in Learning Sets, the tutor's own sign-ins, and how many of their learners have
 * gone quiet. (Conversations that happen outside the hub, such as WhatsApp or calls, are not visible.)
 */
router.get("/mrb-admin/tutors", ...adminChain, async (_req, res) => {
  const scope = await hubScope();
  if (!scope) { res.json([]); return; }
  const list = await rows(sql`
    SELECT t.id, t.email, t.first_name, t.last_name, t.status, t.last_login_at,
      (SELECT count(*)::int FROM tutor_assignments ta WHERE ta.tutor_id = t.id) AS learners,
      (SELECT count(*)::int FROM candidate_credentials cc WHERE cc.plan_approved_by = t.id) AS plans_approved,
      (SELECT max(cc.plan_approved_at) FROM candidate_credentials cc WHERE cc.plan_approved_by = t.id) AS last_plan_approved,
      (SELECT count(*)::int FROM learning_set_posts p WHERE p.author_id = t.id) AS set_posts,
      (SELECT max(p.created_at) FROM learning_set_posts p WHERE p.author_id = t.id) AS last_set_post,
      (SELECT count(*)::int FROM tutor_assignments ta JOIN users l ON l.id = ta.candidate_id
         WHERE ta.tutor_id = t.id AND l.status='active' AND ${quietActivity('l')}) AS quiet_learners,
      (SELECT count(*)::int FROM tutor_assignments ta JOIN candidate_credentials cc ON cc.candidate_id = ta.candidate_id
         WHERE ta.tutor_id = t.id AND cc.plan_approved_at IS NULL) AS plans_waiting
    FROM users t
    WHERE t.partner_id = ${scope.partnerId} AND t.role = 'coach' AND t.status IN ('active','invited')
    ORDER BY t.first_name NULLS LAST`).catch((err) => { _req.log?.error({err},"MRB list query failed"); return null; });
  if(!list){res.status(503).json({error:"Could not load this list. Please try again."});return;}
  res.json(list.map((r: any) => ({
    id: r.id, email: r.email, firstName: r.first_name, lastName: r.last_name, status: r.status, lastLoginAt: r.last_login_at,
    learners: r.learners, plansApproved: r.plans_approved, lastPlanApproved: r.last_plan_approved, setPosts: r.set_posts,
    lastSetPost: r.last_set_post, quietLearners: r.quiet_learners, plansWaiting: r.plans_waiting,
  })));
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Messages: one learner, a group, a nudge, or a redirect. Delivered in the hub (and by email if asked).
// ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Only links inside the hub are allowed, so a message can never send people to an outside site. */
function safeHubLink(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  return /^\/(?!\/)[A-Za-z0-9/_\-?=&.#%]*$/.test(s) ? s : null;
}

const AUDIENCES = ["one", "all_tutors", "inactive_learners", "tutees_of"] as const;
type Audience = (typeof AUDIENCES)[number];

async function handleMessage(req: Request, res: Response, previewOnly: boolean) {
  const scope = await hubScope();
  if (!scope) { res.status(503).json({ error: "The hub has not been set up yet." }); return; }
  const audience = String(req.body?.audience ?? "") as Audience;
  const kind = ["message", "nudge", "redirect"].includes(req.body?.kind) ? String(req.body.kind) : "message";
  const subject = String(req.body?.subject ?? "").trim().slice(0, 140);
  const body = String(req.body?.body ?? "").trim().slice(0, 4000);
  const targetId = req.body?.targetId ? String(req.body.targetId) : null;
  const alsoEmail = req.body?.alsoEmail === true;
  const link = safeHubLink(req.body?.link);
  if (!AUDIENCES.includes(audience)) { res.status(400).json({ error: "Choose who the message is for." }); return; }
  if (!subject || !body) { res.status(400).json({ error: "Write a subject and a message." }); return; }
  if (req.body?.link && !link) { res.status(400).json({ error: "A link must be a page inside the Hub." }); return; }
  if ((audience === "one" || audience === "tutees_of") && !targetId) { res.status(400).json({ error: "Choose a person." }); return; }

  const pid = scope.partnerId;
  const base = sql`SELECT u.id, u.email, u.first_name AS "firstName" FROM users u WHERE u.partner_id = ${pid} AND u.status = 'active'`;
  const filter = audience === "one" ? sql`AND u.id = ${targetId} AND u.role IN ('learner','coach')`
    : audience === "all_tutors" ? sql`AND u.role = 'coach'`
    : audience === "inactive_learners" ? sql`AND u.role = 'learner' AND ${quietActivity('u')}`
    : sql`AND u.role = 'learner' AND EXISTS (SELECT 1 FROM tutor_assignments ta WHERE ta.candidate_id = u.id AND ta.tutor_id = ${targetId})`;
  const recipients = await rows<{ id: string; email: string; firstName: string | null }>(sql`${base} ${filter}`);
  const emailAvailable = alsoEmail && emailEnabled();
  const previewKey = sha256(JSON.stringify([
    pid, req.userId, audience, targetId, kind, subject, body, link, alsoEmail, emailAvailable,
    recipients.map((r) => JSON.stringify([r.id, emailAvailable ? r.email : null])).sort(),
  ]));
  if (previewOnly) { res.json({ count: recipients.length, emailAvailable, previewKey, subject, body, link }); return; }
  if (!recipients.length) { res.status(404).json({ error: "No one matches that audience right now. Refresh the preview." }); return; }
  if (alsoEmail && !emailAvailable) { res.status(409).json({ error: "Email is unavailable. Turn off email and refresh the preview." }); return; }
  if (req.body?.previewKey !== previewKey) {
    res.status(409).json({ error: "The message or audience changed. Refresh the preview before sending." });
    return;
  }
  await ensureTables();
  await db.insert(notificationsTable).values(recipients.map((r) => ({
    userId: r.id, type: "system" as const, title: subject, body, link, actorId: req.userId!,
  })));
  let emailed = 0;
  if (emailAvailable) {
    for (const r of recipients) {
      const safe = body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");
      const ok = await sendEmail({ to: r.email, subject, html: `<p>${r.firstName ? `Hello ${r.firstName.replace(/</g, "")},` : "Hello,"}</p><p>${safe}</p>`, text: body }).catch(() => ({ ok: false }));
      if (ok.ok) emailed++;
    }
  }
  await db.execute(sql`INSERT INTO hub_messages (partner_id, sender_id, kind, audience, target_id, subject, body, link, recipient_count, emailed_count)
    VALUES (${pid}, ${req.userId!}, ${kind}, ${audience}, ${targetId}, ${subject}, ${body}, ${link}, ${recipients.length}, ${emailed})`);
  await logAudit(req, "mrb.message_send", "message", null, { audience, kind, recipients: recipients.length });
  res.status(201).json({ sent: recipients.length, emailed });
}

router.post("/mrb-admin/messages/preview", ...adminChain, (req, res) => handleMessage(req, res, true));
router.post("/mrb-admin/messages", ...adminChain, (req, res) => handleMessage(req, res, false));

router.get("/mrb-admin/messages", ...adminChain, async (_req, res) => {
  await ensureTables();
  const scope = await hubScope();
  if (!scope) { res.json([]); return; }
  const list = await rows(sql`
    SELECT m.id, m.kind, m.audience, m.subject, m.body, m.link, m.recipient_count, m.emailed_count, m.created_at,
      coalesce(s.first_name || ' ' || s.last_name, s.email) AS sender
    FROM hub_messages m LEFT JOIN users s ON s.id = m.sender_id
    WHERE m.partner_id = ${scope.partnerId} ORDER BY m.created_at DESC LIMIT 100`);
  res.json(list.map((m: any) => ({
    id: m.id, kind: m.kind, audience: m.audience, subject: m.subject, body: m.body, link: m.link,
    recipients: m.recipient_count, emailed: m.emailed_count, createdAt: m.created_at, sender: m.sender,
  })));
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Settings: gradebook on/off and how outcomes are shown
// ─────────────────────────────────────────────────────────────────────────────────────────────────

// MRB provides coaching; formal grading is exclusively in the MRB portal.
router.get("/mrb-admin/settings", ...adminChain, async (_req,res) => {
  res.json({gradebookEnabled:false,gradingMode:null,gradingModes:[],formalAssessment:"mrb_portal"});
});
router.put("/mrb-admin/settings", ...adminChain, async (_req,res) => {
  res.status(403).json({error:"The Hub does not grade learners. Formal assessment takes place in the MRB portal."});
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Join links
// ─────────────────────────────────────────────────────────────────────────────────────────────────

function genCode() {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o/1/l/i, easy to read out
  let out = "";
  for (let i = 0; i < 8; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

router.get("/mrb-admin/join-links", ...adminChain, async (req, res) => {
  await ensureTables();
  const scope = await hubScope();
  if (!scope) { res.json([]); return; }
  const list = await rows(sql`SELECT code, role, label, requires_approval, active, uses, created_at FROM hub_join_links WHERE partner_id = ${scope.partnerId} ORDER BY created_at DESC`);
  res.json(list.map((l: any) => ({
    code: l.code, role: l.role, label: l.label, requiresApproval: l.requires_approval, active: l.active, uses: l.uses,
    createdAt: l.created_at, url: `${appBase(req)}/join/${l.code}`,
  })));
});

router.post("/mrb-admin/join-links", ...adminChain, async (req, res) => {
  await ensureTables();
  const scope = await hubScope();
  if (!scope) { res.status(503).json({ error: "The hub has not been set up yet." }); return; }
  const role = req.body?.role === "coach" ? "coach" : "learner";
  const label = String(req.body?.label ?? "").trim().slice(0, 80) || null;
  const requiresApproval = req.body?.requiresApproval !== false; // approval is on unless the admin turns it off
  let code = "";
  for (let i = 0; i < 6 && !code; i++) {
    const c = genCode();
    try { await db.execute(sql`INSERT INTO hub_join_links (code, partner_id, role, label, requires_approval, created_by) VALUES (${c}, ${scope.partnerId}, ${role}, ${label}, ${requiresApproval}, ${req.userId!})`); code = c; } catch { /* collision, retry */ }
  }
  if (!code) { res.status(500).json({ error: "Could not create the link." }); return; }
  await logAudit(req, "mrb.join_link_create", "join_link", code, { role, requiresApproval });
  res.status(201).json({ code, role, label, requiresApproval, active: true, uses: 0, url: `${appBase(req)}/join/${code}` });
});

router.patch("/mrb-admin/join-links/:code", ...adminChain, async (req, res) => {
  await ensureTables();
  const scope = await hubScope();
  if (!scope) { res.status(503).json({ error: "The hub has not been set up yet." }); return; }
  const [l] = await rows(sql`SELECT code, active, requires_approval FROM hub_join_links WHERE code = ${req.params.code} AND partner_id = ${scope.partnerId}`);
  if (!l) { res.status(404).json({ error: "Not found." }); return; }
  const active = typeof req.body?.active === "boolean" ? req.body.active : l.active;
  const requiresApproval = typeof req.body?.requiresApproval === "boolean" ? req.body.requiresApproval : l.requires_approval;
  await db.execute(sql`UPDATE hub_join_links SET active = ${active}, requires_approval = ${requiresApproval} WHERE code = ${l.code}`);
  await logAudit(req, "mrb.join_link_update", "join_link", l.code, { active, requiresApproval });
  res.json({ ok: true, active, requiresApproval });
});

/** Prepared rosters are explicit. A launch grant is not an MRB admin role. */
router.get("/mrb-admin/cohort-start", hubOnly, requireAuth, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const scope = await hubScope();
  if (!scope || req.impersonatorId) { res.status(403).json({ error: "Cohort start is not available to this session." }); return; }
  const owner = req.dbUser?.role === ROLE.SUPER_ADMIN;
  if (!owner && (req.dbUser?.role !== ROLE.MRB_PROGRAMME_LEAD || req.dbUser?.partnerId !== scope.partnerId || req.dbUser.status !== "active")) {
    res.status(403).json({ error: "Cohort start is not available to this account." }); return;
  }
  await ensureTables();
  const cohorts = await rows(sql`
    SELECT c.id, c.label, c.started_at AS "startedAt", count(m.learner_id)::int AS "learnerCount"
    FROM mrb_launch_cohorts c JOIN mrb_launch_members m ON m.cohort_id = c.id
    WHERE c.partner_id = ${scope.partnerId} AND (${owner} OR c.lead_id = ${req.userId})
    GROUP BY c.id ORDER BY c.created_at DESC`);
  res.json({ owner, cohorts });
});

router.post("/mrb-admin/cohort-start", hubOnly, requireAuth, requireSuperAdmin, async (req, res) => {
  if (req.impersonatorId) { res.status(403).json({ error: "Return to your owner account first." }); return; }
  const scope = await hubScope();
  if (!scope) { res.status(503).json({ error: "The hub has not been set up yet." }); return; }
  const label = typeof req.body?.label === "string" ? req.body.label.trim() : "";
  const leadEmail = typeof req.body?.leadEmail === "string" ? req.body.leadEmail.trim().toLowerCase() : "";
  const emails: string[] = Array.isArray(req.body?.emails) && req.body.emails.every((v: unknown) => typeof v === "string")
    ? Array.from(new Set<string>(req.body.emails.map((v: string) => v.trim().toLowerCase()).filter(Boolean))) : [];
  const emailSyntax = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!label || label.length > 120) { res.status(400).json({ error: "Enter a cohort name (up to 120 characters)." }); return; }
  if (!emailSyntax.test(leadEmail)) { res.status(400).json({ error: "Enter a valid programme lead email." }); return; }
  if (emails.length < 1 || emails.length > 200) { res.status(400).json({ error: "Enter 1 to 200 learner emails." }); return; }
  const malformed = emails.filter(email => !emailSyntax.test(email));
  if (malformed.length) { res.status(400).json({error: "Check the format of these learner emails: " + malformed.join(", ")}); return; }
  if (emails.includes(leadEmail)) { res.status(400).json({ error: `The programme lead email (${leadEmail}) cannot also be on the learner roster.` }); return; }
  await ensureTables();
  try {
    const created = await db.transaction(async (tx) => {
      const [lead] = (await tx.execute<{ id: string }>(sql`
        SELECT id FROM users WHERE partner_id = ${scope.partnerId} AND email = ${leadEmail}
          AND role = 'mrb_programme_lead' AND status = 'active' AND deleted_at IS NULL AND archived_at IS NULL
          AND password_hash IS NOT NULL FOR UPDATE`)).rows;
      if (!lead) return { error: `Programme lead email ${leadEmail}: use an active, separate Programme lead account that has set a password.` };
      const pending = (await tx.execute<{ id: string; email: string }>(sql`
        SELECT u.id, u.email FROM users u
        WHERE u.partner_id = ${scope.partnerId} AND u.email IN (${sql.join(emails.map(email => sql`${email}`), sql`, `)})
          AND u.role = 'learner' AND u.status = 'pending' AND u.password_hash IS NOT NULL
          AND u.deleted_at IS NULL AND u.archived_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM candidate_credentials cc WHERE cc.candidate_id = u.id)
          AND NOT EXISTS (SELECT 1 FROM mrb_launch_members m WHERE m.learner_id = u.id)
        ORDER BY u.id FOR UPDATE`)).rows;
      if (pending.length !== emails.length) {
        const eligible = new Set(pending.map(row => row.email));
        const wrong = emails.filter(email => !eligible.has(email));
        return { error: "These learner emails are not eligible for this roster: " + wrong.join(", ") + ". Check that each learner has signed up, is waiting for approval, and is not on another roster." };
      }
      const [cohort] = (await tx.execute<{ id: string }>(sql`
        INSERT INTO mrb_launch_cohorts (partner_id, label, lead_id, created_by)
        VALUES (${scope.partnerId}, ${label}, ${lead.id}, ${req.userId}) RETURNING id`)).rows;
      await tx.execute(sql`
        INSERT INTO mrb_launch_members (cohort_id, learner_id)
        VALUES ${sql.join(pending.map(member => sql`(${cohort.id}, ${member.id})`), sql`, `)}`);
      return cohort;
    });
    if ("error" in created) { res.status(409).json({ error: created.error }); return; }
    await logAudit(req, "mrb.cohort_prepared", "mrb_cohort", created.id, { count: emails.length });
    res.status(201).json({ id: created.id });
  } catch (err) {
    req.log?.error({ err }, "MRB cohort preparation failed");
    res.status(409).json({ error: "The roster could not be saved. Check for a duplicate cohort or a learner already on a roster." });
  }
});

router.delete("/mrb-admin/cohort-start/:id", hubOnly, requireAuth, requireSuperAdmin, async (req, res) => {
  if (req.impersonatorId) { res.status(403).json({ error: "Return to your owner account first." }); return; }
  const scope = await hubScope();
  if (!scope) { res.status(503).json({ error: "The hub has not been set up yet." }); return; }
  await ensureTables();
  const removed = await db.transaction(async (tx) => {
    const [cohort] = (await tx.execute<{ id: string }>(sql`
      SELECT id FROM mrb_launch_cohorts
      WHERE id = ${req.params.id} AND partner_id = ${scope.partnerId} AND started_at IS NULL FOR UPDATE`)).rows;
    if (!cohort) return false;
    await tx.execute(sql`DELETE FROM mrb_launch_members WHERE cohort_id = ${cohort.id}`);
    await tx.execute(sql`DELETE FROM mrb_launch_cohorts WHERE id = ${cohort.id}`);
    return true;
  });
  if (!removed) { res.status(409).json({ error: "Only a cohort that has not started can be removed." }); return; }
  await logAudit(req, "mrb.cohort_roster_removed", "mrb_cohort", req.params.id, {});
  res.json({ ok: true });
});

router.post("/mrb-admin/cohort-start/:id", hubOnly, requireAuth, async (req, res) => {
  const scope = await hubScope();
  if (!scope || req.impersonatorId || req.dbUser?.role !== ROLE.MRB_PROGRAMME_LEAD || req.dbUser.partnerId !== scope.partnerId || req.dbUser.status !== "active") {
    res.status(403).json({ error: "Only the assigned cohort lead can start this cohort." }); return;
  }
  await ensureTables();
  try {
    const result = await db.transaction(async (tx) => {
      const [cohort] = (await tx.execute<{ id: string; started_at: Date | null }>(sql`
        SELECT id, started_at FROM mrb_launch_cohorts
        WHERE id = ${req.params.id} AND partner_id = ${scope.partnerId} AND lead_id = ${req.userId}
        FOR UPDATE`)).rows;
      if (!cohort) return { kind: "not-found" as const };
      if (cohort.started_at) return { kind: "already-started" as const, startedAt: cohort.started_at };
      const learners = (await tx.execute<{ id: string; eligible: boolean }>(sql`
        SELECT u.id, (u.role = 'learner' AND u.status = 'pending' AND u.partner_id = ${scope.partnerId}
          AND u.password_hash IS NOT NULL AND u.deleted_at IS NULL AND u.archived_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM candidate_credentials cc WHERE cc.candidate_id = u.id)) AS eligible
        FROM mrb_launch_members m JOIN users u ON u.id = m.learner_id
        WHERE m.cohort_id = ${cohort.id} ORDER BY u.id FOR UPDATE OF u`)).rows;
      if (!learners.length || learners.some(u => !u.eligible)) return { kind: "roster-changed" as const };
      const activated = (await tx.execute<{ id: string }>(sql`
        UPDATE users SET status = 'active'
        WHERE partner_id = ${scope.partnerId} AND role = 'learner' AND status = 'pending'
          AND id IN (SELECT learner_id FROM mrb_launch_members WHERE cohort_id = ${cohort.id})
        RETURNING id`)).rows;
      if (activated.length !== learners.length) throw new Error("Cohort roster changed during start");
      const [started] = (await tx.execute<{ started_at: Date }>(sql`
        UPDATE mrb_launch_cohorts SET started_at = now(), started_by = ${req.userId}
        WHERE id = ${cohort.id} RETURNING started_at`)).rows;
      return { kind: "started" as const, startedAt: started.started_at, count: activated.length };
    });
    if (result.kind === "not-found") { res.status(404).json({ error: "No assigned cohort was found." }); return; }
    if (result.kind === "roster-changed") { res.status(409).json({ error: "The roster has changed. Ask the Hub owner to review it. No one was activated." }); return; }
    if (result.kind === "started") await logAudit(req, "mrb.cohort_started", "mrb_cohort", req.params.id, { count: result.count });
    res.json({ startedAt: result.startedAt });
  } catch (err) {
    req.log?.error({ err }, "MRB cohort start failed");
    res.status(503).json({ error: "We couldn't confirm the cohort start. Refresh to check its status." });
  }
});

// Optional programme evaluation: independent of the cohort start action and all credentials.
// Enable separately, with the owner choosing the end check-in date before opening the roster.
let checkinDdl: Promise<void> | null = null;
export async function ensureCheckinTables() {
  await ensureTables();
  checkinDdl ??= (async () => {
    await db.execute(sql`CREATE TABLE IF NOT EXISTS mrb_checkin_settings (
      cohort_id text PRIMARY KEY REFERENCES mrb_launch_cohorts(id) ON DELETE CASCADE,
      end_opens_at timestamptz NOT NULL,
      version integer NOT NULL DEFAULT 1)`);
    await db.execute(sql`CREATE TABLE IF NOT EXISTS mrb_checkin_responses (
      cohort_id text NOT NULL REFERENCES mrb_launch_cohorts(id) ON DELETE CASCADE,
      learner_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      phase text NOT NULL CHECK (phase IN ('before','after')),
      version integer NOT NULL,
      answers jsonb NOT NULL,
      reflection text CHECK (char_length(reflection) <= 500),
      saved_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (cohort_id, learner_id, phase, version))`);
    await db.execute(sql`CREATE TABLE IF NOT EXISTS mrb_checkin_reports (
      cohort_id text NOT NULL REFERENCES mrb_launch_cohorts(id) ON DELETE CASCADE,
      version integer NOT NULL, summary jsonb NOT NULL, PRIMARY KEY (cohort_id,version))`);
  })().catch(e => { checkinDdl = null; throw e; });
  return checkinDdl;
}
const checkinLearner = (req: Request, scope: { partnerId: string }) =>
  !req.impersonatorId && req.dbUser?.role === ROLE.LEARNER && req.dbUser.partnerId === scope.partnerId &&
  req.dbUser.status === "active" && !req.dbUser.deletedAt && !req.dbUser.archivedAt;

router.get("/mrb-admin/checkin/me", hubOnly, requireAuth, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const scope = await hubScope();
  if (!scope || !checkinLearner(req, scope)) { res.status(403).json({ error: "Not available to this account." }); return; }
  await ensureCheckinTables();
  const [state] = await rows<any>(sql`
    SELECT c.id, (c.started_at IS NOT NULL AND c.started_at < s.end_opens_at) AS started, (s.cohort_id IS NOT NULL) AS configured,
      (now() >= s.end_opens_at) AS ended,
      (now() >= s.end_opens_at + ${CHECKIN_END_WINDOW_DAYS} * interval '24 hours') AS closed,
      EXISTS (SELECT 1 FROM candidate_credentials cc WHERE cc.candidate_id = ${req.userId} AND cc.partner_id = c.partner_id) AS "hasPractice",
      EXISTS (SELECT 1 FROM mrb_checkin_responses r WHERE r.cohort_id=c.id AND r.learner_id=${req.userId} AND r.phase='before' AND r.version=${CHECKIN_VERSION}) AS "beforeSaved",
      EXISTS (SELECT 1 FROM mrb_checkin_responses r WHERE r.cohort_id=c.id AND r.learner_id=${req.userId} AND r.phase='after' AND r.version=${CHECKIN_VERSION}) AS "afterSaved"
    FROM mrb_launch_members m JOIN mrb_launch_cohorts c ON c.id=m.cohort_id
    LEFT JOIN mrb_checkin_settings s ON s.cohort_id=c.id AND s.version=${CHECKIN_VERSION}
    WHERE m.learner_id=${req.userId} AND c.partner_id=${scope.partnerId}`);
  if (!state || !state.configured || !state.started) { res.json({ phase: null }); return; }
  res.json({ phase: checkinPhase(state), beforeSaved: state.beforeSaved, afterSaved: state.afterSaved, closed:state.closed,
    questions: CHECKIN_QUESTIONS, options: CHECKIN_OPTIONS });
});

router.post("/mrb-admin/checkin/me/:phase", hubOnly, requireAuth, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const scope = await hubScope();
  if (!scope || !checkinLearner(req, scope)) { res.status(403).json({ error: "Not available to this account." }); return; }
  const phase = req.params.phase;
  if (phase !== "before" && phase !== "after") { res.status(400).json({ error: "Invalid check-in." }); return; }
  const input = parseCheckin(req.body, phase);
  if (!input) { res.status(400).json({ error: "Choose one answer to each question. Your optional reflection must be 500 characters or less." }); return; }
  await ensureCheckinTables();
  const result = await db.transaction(async tx => {
    // Membership is derived from the logged-in user, never passed by the client.
    const [state] = (await tx.execute<any>(sql`
      SELECT c.id, (c.started_at IS NOT NULL AND c.started_at < s.end_opens_at) AS started, true AS configured,
        (now() >= s.end_opens_at) AS ended,
      (now() >= s.end_opens_at + ${CHECKIN_END_WINDOW_DAYS} * interval '24 hours') AS closed,
        EXISTS (SELECT 1 FROM candidate_credentials cc WHERE cc.candidate_id=${req.userId} AND cc.partner_id=c.partner_id) AS "hasPractice",
        EXISTS (SELECT 1 FROM mrb_checkin_responses r WHERE r.cohort_id=c.id AND r.learner_id=${req.userId} AND r.phase='before' AND r.version=${CHECKIN_VERSION}) AS "beforeSaved",
        EXISTS (SELECT 1 FROM mrb_checkin_responses r WHERE r.cohort_id=c.id AND r.learner_id=${req.userId} AND r.phase='after' AND r.version=${CHECKIN_VERSION}) AS "afterSaved"
      FROM mrb_launch_members m JOIN mrb_launch_cohorts c ON c.id=m.cohort_id
      JOIN mrb_checkin_settings s ON s.cohort_id=c.id AND s.version=${CHECKIN_VERSION}
      JOIN users u ON u.id=m.learner_id AND u.partner_id=c.partner_id AND u.role='learner' AND u.status='active'
        AND u.deleted_at IS NULL AND u.archived_at IS NULL
      WHERE m.learner_id=${req.userId} AND c.partner_id=${scope.partnerId}
      FOR UPDATE OF c, u`)).rows;
    if (!state || !state.started) return "unavailable";
    if (phase === "before" ? state.beforeSaved : state.afterSaved) return "saved";
    if (checkinPhase(state) !== phase) return "unavailable";
    // Re-read the deadline after acquiring the cohort lock: no late response
    // may race with the one-time final report.
    const [window] = (await tx.execute<{open:boolean}>(sql`
      SELECT (clock_timestamp() < end_opens_at + ${CHECKIN_END_WINDOW_DAYS} * interval '24 hours'
        AND (CASE WHEN ${phase}='before' THEN clock_timestamp() < end_opens_at ELSE clock_timestamp() >= end_opens_at END)) AS open
      FROM mrb_checkin_settings WHERE cohort_id=${state.id} AND version=${CHECKIN_VERSION}`)).rows;
    if (!window?.open) return "unavailable";
    await tx.execute(sql`
      INSERT INTO mrb_checkin_responses (cohort_id,learner_id,phase,version,answers,reflection)
      VALUES (${state.id},${req.userId},${phase},${CHECKIN_VERSION},${JSON.stringify(input.answers)}::jsonb,${input.reflection})
      ON CONFLICT (cohort_id,learner_id,phase,version) DO NOTHING`);
    return "saved";
  });
  if (result !== "saved") { res.status(409).json({ error: "This check-in is no longer available. You can continue your practice." }); return; }
  res.json({ saved: true });
});

router.get("/mrb-admin/checkin/cohorts/:id", hubOnly, requireAuth, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const scope = await hubScope();
  const owner = !req.impersonatorId && req.dbUser?.role === ROLE.SUPER_ADMIN;
  if (!scope || (!owner && (req.impersonatorId || req.dbUser?.role !== ROLE.MRB_PROGRAMME_LEAD || req.dbUser.partnerId !== scope.partnerId || req.dbUser.status !== "active" || req.dbUser.deletedAt || req.dbUser.archivedAt))) { res.status(403).json({ error: "Not available to this account." }); return; }
  await ensureCheckinTables();
  const payload = await db.transaction(async tx => {
    const [c] = (await tx.execute<any>(sql`
      SELECT c.id,c.started_at AS "startedAt",s.end_opens_at AS "endOpensAt",
        s.end_opens_at + ${CHECKIN_END_WINDOW_DAYS} * interval '24 hours' AS "reportAt"
      FROM mrb_launch_cohorts c LEFT JOIN mrb_checkin_settings s ON s.cohort_id=c.id AND s.version=${CHECKIN_VERSION}
      WHERE c.id=${req.params.id} AND c.partner_id=${scope.partnerId} AND (${owner} OR c.lead_id=${req.userId})
      FOR UPDATE OF c`)).rows;
    if (!c) return null;
    const pending = {owner,
      endOpensAt:c.endOpensAt ? new Date(c.endOpensAt).toISOString() : null,
      reportAt:c.reportAt ? new Date(c.reportAt).toISOString() : null,summary:null};
    if (!c.endOpensAt || !c.startedAt || Date.now() < new Date(c.reportAt).valueOf()) return pending;
    // Freeze one final aggregate (even when suppressed). Never expose live counts,
    // recalculate after roster changes, or show individual rows or free text.
    const [existing] = (await tx.execute<{summary:ReturnType<typeof summariseCheckins>}>(sql`
      SELECT summary FROM mrb_checkin_reports WHERE cohort_id=${c.id} AND version=${CHECKIN_VERSION}`)).rows;
    if (existing) return {...pending,summary:existing.summary};
    const result = (await tx.execute<{before:Answer[]|null;after:Answer[]|null}>(sql`
      SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM candidate_credentials cc
        WHERE cc.candidate_id=m.learner_id AND cc.partner_id=u.partner_id AND cc.created_at < b.saved_at)
        THEN b.answers ELSE NULL END AS before, a.answers AS after
      FROM mrb_launch_members m JOIN users u ON u.id=m.learner_id
      LEFT JOIN mrb_checkin_responses b ON b.cohort_id=m.cohort_id AND b.learner_id=m.learner_id AND b.phase='before' AND b.version=${CHECKIN_VERSION}
      LEFT JOIN mrb_checkin_responses a ON a.cohort_id=m.cohort_id AND a.learner_id=m.learner_id AND a.phase='after' AND a.version=${CHECKIN_VERSION}
      WHERE m.cohort_id=${c.id} AND u.partner_id=${scope.partnerId} AND u.role='learner' AND u.status='active'
        AND u.deleted_at IS NULL AND u.archived_at IS NULL`)).rows;
    const summary = summariseCheckins(result);
    await tx.execute(sql`INSERT INTO mrb_checkin_reports (cohort_id,version,summary)
      VALUES (${c.id},${CHECKIN_VERSION},${JSON.stringify(summary)}::jsonb)`);
    return {...pending,summary};
  });
  if (!payload) { res.status(404).json({error:"No assigned cohort was found."}); return; }
  res.json(payload);
});

router.put("/mrb-admin/checkin/cohorts/:id", hubOnly, requireAuth, requireSuperAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const scope = await hubScope();
  if (!scope || req.impersonatorId) { res.status(403).json({ error: "Return to the Hub owner account first." }); return; }
  const date = req.body?.endDate;
  const end = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + "T00:00:00Z") : null;
  if (!end || Number.isNaN(end.valueOf()) || end.toISOString().slice(0,10) !== date || end.valueOf() <= Date.now()) {
    res.status(400).json({ error: "Choose a future date for the end check-in." }); return;
  }
  await ensureCheckinTables();
  const configured = await db.transaction(async tx => {
    const [c] = (await tx.execute<{id:string}>(sql`
      SELECT id FROM mrb_launch_cohorts WHERE id=${req.params.id} AND partner_id=${scope.partnerId}
        AND started_at IS NULL FOR UPDATE`)).rows;
    if (!c) return false;
    await tx.execute(sql`INSERT INTO mrb_checkin_settings (cohort_id,end_opens_at,version)
      VALUES (${c.id},${end.toISOString()},${CHECKIN_VERSION})
      ON CONFLICT (cohort_id) DO UPDATE SET end_opens_at=EXCLUDED.end_opens_at,version=EXCLUDED.version`);
    return true;
  });
  if (!configured) { res.status(409).json({ error: "Check-ins must be configured before starting an assigned roster." }); return; }
  res.json({ saved: true, endOpensAt: end.toISOString() });
});

export default router;
