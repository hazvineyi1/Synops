import { Router } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { requireAuth } from "../middlewares/requireAuth";
import { ensureUsageTables } from "../lib/hubUsage";
import { hubMode } from "../lib/hub";

/**
 * GET /practice/engagement -- how a cohort is using the Hub, for the staff who run it.
 *
 * The Hub does not hold review outcomes (MRB's portal does), so these statistics describe engagement:
 * adoption, reflection depth, Mutale usage and cost, Learning Sets, tutors' caseloads, evidence and
 * competency coverage. They are distributions and totals, never rankings: a cohort of about 25 is too
 * small for anything more.
 *
 * Privacy: no figure describes a group of fewer than MIN_GROUP people, and nothing here returns what a
 * candidate wrote. Only counts, labels MRB chose (credentials, competencies, phenomena) and timings.
 */
export const MIN_GROUP = 5;

const router = Router();

async function rows<T = Record<string, unknown>>(q: ReturnType<typeof sql>): Promise<T[]> {
  const r = (await db.execute(q)) as unknown as { rows?: T[] };
  return r?.rows ?? [];
}
const num = (v: unknown) => (v == null ? 0 : Number(v));
const numOrNull = (v: unknown) => (v == null ? null : Math.round(Number(v) * 10) / 10);

async function resolvePartner(req: any): Promise<string | null> {
  const role = req.dbUser?.role;
  // MRB hub: one partner, MRB, for every admin.
  if (hubMode() === "mrb") {
    const [p] = await rows<{ id: string }>(sql`SELECT id FROM partners WHERE slug = 'the-mrb' LIMIT 1`);
    if (p) return p.id;
  }
  if (role === "super_admin") {
    if (typeof req.query.partnerId === "string" && req.query.partnerId) return req.query.partnerId;
    if (hubMode() === "mrb") {
      const [p] = await rows<{ id: string }>(sql`SELECT id FROM partners WHERE slug = 'the-mrb' LIMIT 1`);
      if (p) return p.id;
    }
  }
  const u = req.dbUser;
  if (u?.partnerId) return u.partnerId;
  const [o] = await rows<{ partner_id: string }>(sql`SELECT partner_id FROM organisations WHERE id = ${u?.organisationId ?? ""} LIMIT 1`);
  return o?.partner_id ?? null;
}

router.get("/practice/engagement", requireAuth, async (req: any, res) => {
  if (!["super_admin", "mrb_admin", "partner_admin", "org_admin"].includes(req.dbUser?.role)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const pid = await resolvePartner(req);
  if (!pid) { res.status(400).json({ error: "No partner in scope" }); return; }
  await ensureUsageTables();

  // Candidates in this partner: learners belonging to it directly or through one of its organisations.
  const cand = sql`SELECT u.id FROM users u WHERE u.role::text IN ('learner', 'student')
    AND (u.partner_id = ${pid} OR u.organisation_id IN (SELECT id FROM organisations WHERE partner_id = ${pid}))`;
  const ccs = sql`SELECT cc.id FROM candidate_credentials cc WHERE cc.candidate_id IN (${cand})`;

  // ── Adoption ────────────────────────────────────────────────────────────────
  const [ad] = await rows(sql`
    SELECT
      (SELECT count(*) FROM (${cand}) c) AS invited,
      (SELECT count(*) FROM users u WHERE u.id IN (${cand})
        AND (u.last_login_at IS NOT NULL OR EXISTS (SELECT 1 FROM hub_activity_events e WHERE e.user_id = u.id AND e.kind = 'sign_in')
          OR EXISTS (SELECT 1 FROM hub_activity_days d WHERE d.user_id = u.id))) AS activated,
      (SELECT count(DISTINCT user_id) FROM hub_activity_days WHERE user_id IN (${cand}) AND day >= current_date - 6) AS active_7d,
      (SELECT count(DISTINCT candidate_id) FROM candidate_credentials WHERE candidate_id IN (${cand})) AS chosen,
      (SELECT count(DISTINCT cc.candidate_id) FROM reflection_entries r JOIN candidate_credentials cc ON cc.id = r.candidate_credential_id WHERE cc.candidate_id IN (${cand})) AS reflected,
      (SELECT count(DISTINCT cc.candidate_id) FROM evidence_items e JOIN candidate_credentials cc ON cc.id = e.candidate_credential_id WHERE cc.candidate_id IN (${cand})) AS evidenced,
      (SELECT count(DISTINCT candidate_id) FROM candidate_credentials WHERE candidate_id IN (${cand}) AND self_g1 AND self_g2 AND self_g3) AS self_checked,
      (SELECT count(DISTINCT user_id) FROM hub_activity_events WHERE kind = 'copied_for_mrb' AND user_id IN (${cand})) AS copied,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY d) FROM (
         SELECT EXTRACT(EPOCH FROM (min(r.created_at) - u.created_at)) / 86400 AS d
         FROM users u JOIN candidate_credentials cc ON cc.candidate_id = u.id JOIN reflection_entries r ON r.candidate_credential_id = cc.id
         WHERE u.id IN (${cand}) GROUP BY u.id, u.created_at) t) AS median_days_to_first_reflection`);
  const invited = num(ad?.invited);
  const weeklyActive = await rows<{ week: string; active: number }>(sql`
    SELECT to_char(date_trunc('week', day), 'YYYY-MM-DD') AS week, count(DISTINCT user_id)::int AS active
    FROM hub_activity_days WHERE user_id IN (${cand}) AND day >= current_date - 83 GROUP BY 1 ORDER BY 1`);
  const adoption = {
    invited,
    activated: num(ad?.activated),
    activeLast7Days: num(ad?.active_7d),
    medianDaysToFirstReflection: numOrNull(ad?.median_days_to_first_reflection),
    funnel: [
      { step: "Chose a credential", count: num(ad?.chosen) },
      { step: "Wrote a first reflection", count: num(ad?.reflected) },
      { step: "Added evidence", count: num(ad?.evidenced) },
      { step: "Completed the three-gateway self-check", count: num(ad?.self_checked) },
      { step: "Copied their work for MRB's portal", count: num(ad?.copied) },
    ],
    weeklyActive,
  };

  // Too few candidates to say anything about the group without pointing at individuals.
  if (invited < MIN_GROUP) {
    res.json({ minGroup: MIN_GROUP, suppressed: true, adoption: { invited, activated: adoption.activated } });
    return;
  }

  // ── Reflection depth ─────────────────────────────────────────────────────────
  const words = sql`coalesce(array_length(regexp_split_to_array(btrim(r.content), '\\s+'), 1), 0)`;
  const reflWeekly = await rows<{ week: string; reflections: number; words: number; writers: number }>(sql`
    SELECT to_char(date_trunc('week', r.created_at), 'YYYY-MM-DD') AS week, count(*)::int AS reflections,
      sum(${words})::int AS words, count(DISTINCT cc.candidate_id)::int AS writers
    FROM reflection_entries r JOIN candidate_credentials cc ON cc.id = r.candidate_credential_id
    WHERE cc.candidate_id IN (${cand}) AND r.created_at >= now() - interval '84 days' GROUP BY 1 ORDER BY 1`);
  const [rd] = await rows(sql`
    SELECT
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY w) FROM (
         SELECT cc.candidate_id, date_trunc('week', r.created_at), sum(${words}) AS w
         FROM reflection_entries r JOIN candidate_credentials cc ON cc.id = r.candidate_credential_id
         WHERE cc.candidate_id IN (${cand}) GROUP BY 1, 2) t) AS median_words_per_writer_week,
      (SELECT count(*) FROM reflection_entries r WHERE r.candidate_credential_id IN (${ccs})) AS reflections,
      (SELECT count(*) FROM coach_messages m WHERE m.candidate_credential_id IN (${ccs}) AND m.role = 'learner') AS learner_turns`);
  const stageMix = await rows<{ stage: string; count: number }>(sql`
    SELECT r.stage, count(*)::int AS count FROM reflection_entries r WHERE r.candidate_credential_id IN (${ccs}) GROUP BY 1 ORDER BY 2 DESC`);
  const provenance = await rows<{ source: string; count: number }>(sql`
    SELECT coalesce(r.source, 'not recorded') AS source, count(*)::int AS count FROM reflection_entries r WHERE r.candidate_credential_id IN (${ccs}) GROUP BY 1 ORDER BY 2 DESC`);
  const reflections = num(rd?.reflections);
  const reflection = {
    weekly: reflWeekly,
    medianWordsPerWriterWeek: numOrNull(rd?.median_words_per_writer_week),
    stageMix,
    provenance,
    mutaleTurnsPerReflection: reflections ? Math.round((num(rd?.learner_turns) / reflections) * 10) / 10 : null,
  };

  // ── Mutale ───────────────────────────────────────────────────────────────────
  const [mu] = await rows(sql`
    SELECT
      (SELECT count(DISTINCT m.candidate_credential_id) FROM coach_messages m WHERE m.candidate_credential_id IN (${ccs})) AS conversations,
      (SELECT count(*) FROM coach_messages m WHERE m.candidate_credential_id IN (${ccs})) AS messages,
      (SELECT count(DISTINCT user_id) FROM hub_ai_usage WHERE user_id IN (${cand})) AS users,
      (SELECT coalesce(sum(input_tokens), 0) FROM hub_ai_usage WHERE user_id IN (${cand})) AS input_tokens,
      (SELECT coalesce(sum(output_tokens), 0) FROM hub_ai_usage WHERE user_id IN (${cand})) AS output_tokens,
      (SELECT coalesce(sum(cost_usd), 0) FROM hub_ai_usage WHERE user_id IN (${cand})) AS cost_usd,
      (SELECT count(*) FROM hub_ai_usage WHERE user_id IN (${cand})) AS calls,
      (SELECT min(created_at) FROM hub_ai_usage WHERE user_id IN (${cand})) AS since`);
  const byFeature = await rows<{ feature: string; calls: number; cost_usd: number }>(sql`
    SELECT feature, count(*)::int AS calls, round(sum(cost_usd)::numeric, 4)::float AS cost_usd
    FROM hub_ai_usage WHERE user_id IN (${cand}) GROUP BY 1 ORDER BY 3 DESC LIMIT 12`);
  const phenomenaNamers = num((await rows(sql`SELECT count(DISTINCT user_id) AS n FROM hub_activity_events WHERE kind = 'phenomenon_named' AND user_id IN (${cand})`))[0]?.n);
  const phenomena = phenomenaNamers >= MIN_GROUP
    ? await rows<{ label: string; count: number }>(sql`
        SELECT label, count(DISTINCT user_id)::int AS count FROM hub_activity_events
        WHERE kind = 'phenomenon_named' AND user_id IN (${cand}) AND label IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 10`)
    : null;
  const muUsers = num(mu?.users);
  const cost = num(mu?.cost_usd);
  const mutale = {
    conversations: num(mu?.conversations),
    messages: num(mu?.messages),
    candidatesUsing: muUsers,
    calls: num(mu?.calls),
    inputTokens: num(mu?.input_tokens),
    outputTokens: num(mu?.output_tokens),
    estimatedCostUsd: Math.round(cost * 100) / 100,
    costPerCandidateUsd: muUsers >= MIN_GROUP ? Math.round((cost / muUsers) * 100) / 100 : null,
    recordingSince: mu?.since ?? null,
    byFeature,
    phenomena,
    phenomenaNamers,
  };

  // ── Learning Sets ────────────────────────────────────────────────────────────
  const setIds = sql`SELECT id FROM learning_sets WHERE partner_id = ${pid}`;
  const topicIds = sql`SELECT id FROM learning_set_topics WHERE set_id IN (${setIds})`;
  const [ls] = await rows(sql`
    SELECT
      (SELECT count(*) FROM learning_sets WHERE partner_id = ${pid}) AS sets,
      (SELECT count(DISTINCT user_id) FROM learning_set_members WHERE set_id IN (${setIds}) AND role = 'member') AS members,
      (SELECT count(*) FROM learning_set_topics WHERE set_id IN (${setIds})) AS topics,
      (SELECT count(*) FROM learning_set_posts WHERE topic_id IN (${topicIds})) AS posts,
      (SELECT count(*) FROM learning_set_posts WHERE topic_id IN (${topicIds}) AND kind = 'question') AS questions,
      (SELECT count(*) FROM (SELECT topic_id FROM learning_set_posts WHERE topic_id IN (${topicIds}) AND round = 1 GROUP BY topic_id) t) AS topics_with_round_one,
      (SELECT count(*) FROM (SELECT topic_id FROM learning_set_posts WHERE topic_id IN (${topicIds}) AND round = 1
         GROUP BY topic_id HAVING bool_and(kind = 'question')) t) AS round_one_questions_only,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY h) FROM (
         SELECT EXTRACT(EPOCH FROM (min(p.created_at) - t.created_at)) / 3600 AS h
         FROM learning_set_topics t JOIN learning_set_posts p ON p.topic_id = t.id AND p.author_id <> t.author_id
         WHERE t.set_id IN (${setIds}) GROUP BY t.id, t.created_at) x) AS median_hours_to_first_response`);
  const posters = await rows<{ posts: number }>(sql`
    SELECT count(*)::int AS posts FROM learning_set_posts WHERE topic_id IN (${topicIds}) GROUP BY author_id ORDER BY 1 DESC`);
  const totalPosts = posters.reduce((a, p) => a + p.posts, 0);
  const top = Math.max(1, Math.ceil(posters.length * 0.2));
  const lsMembers = num(ls?.members);
  const withR1 = num(ls?.topics_with_round_one);
  const learningSets = lsMembers < MIN_GROUP ? { suppressed: true, sets: num(ls?.sets), members: lsMembers } : {
    sets: num(ls?.sets),
    members: lsMembers,
    topics: num(ls?.topics),
    posts: num(ls?.posts),
    questionsPerMember: Math.round((num(ls?.questions) / lsMembers) * 10) / 10,
    roundOneQuestionsOnlyPct: withR1 ? Math.round((num(ls?.round_one_questions_only) / withR1) * 100) : null,
    medianHoursToFirstResponse: numOrNull(ls?.median_hours_to_first_response),
    // Share of all posts written by the busiest fifth of posters: near 20 percent is even participation.
    busiestFifthSharePct: totalPosts && posters.length >= MIN_GROUP ? Math.round((posters.slice(0, top).reduce((a, p) => a + p.posts, 0) / totalPosts) * 100) : null,
  };

  // ── Tutors ───────────────────────────────────────────────────────────────────
  const tutorRows = await rows<{ tutor_id: string; name: string; candidates: number; inactive: number }>(sql`
    SELECT ta.tutor_id, trim(coalesce(t.first_name, '') || ' ' || coalesce(t.last_name, '')) AS name,
      count(*)::int AS candidates,
      count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM hub_activity_days d WHERE d.user_id = ta.candidate_id AND d.day >= current_date - 13)
        AND NOT EXISTS (SELECT 1 FROM reflection_entries r JOIN candidate_credentials cc ON cc.id = r.candidate_credential_id
          WHERE cc.candidate_id = ta.candidate_id AND r.created_at >= now() - interval '14 days'))::int AS inactive
    FROM tutor_assignments ta JOIN users t ON t.id = ta.tutor_id
    WHERE ta.candidate_id IN (${cand}) GROUP BY 1, 2 ORDER BY 2`);
  const [unas] = await rows(sql`SELECT count(*) AS n FROM users u WHERE u.id IN (${cand}) AND NOT EXISTS (SELECT 1 FROM tutor_assignments ta WHERE ta.candidate_id = u.id)`);
  const [inact] = await rows(sql`
    SELECT count(*) AS n FROM users u WHERE u.id IN (${cand})
      AND NOT EXISTS (SELECT 1 FROM hub_activity_days d WHERE d.user_id = u.id AND d.day >= current_date - 13)
      AND NOT EXISTS (SELECT 1 FROM reflection_entries r JOIN candidate_credentials cc ON cc.id = r.candidate_credential_id
        WHERE cc.candidate_id = u.id AND r.created_at >= now() - interval '14 days')`);
  const tutors = {
    inactive14Days: num(inact?.n),
    unassigned: num(unas?.n),
    byTutor: tutorRows.map((t) => ({
      name: t.name || "Unnamed tutor",
      candidates: t.candidates,
      inactive14Days: t.candidates >= MIN_GROUP ? t.inactive : null,
    })),
  };

  // ── Evidence ─────────────────────────────────────────────────────────────────
  const [ev] = await rows(sql`
    SELECT
      (SELECT count(*) FROM evidence_items WHERE candidate_credential_id IN (${ccs})) AS items,
      (SELECT count(*) FROM attestations WHERE candidate_credential_id IN (${ccs})) AS requested,
      (SELECT count(*) FROM attestations WHERE candidate_credential_id IN (${ccs}) AND status = 'confirmed') AS confirmed,
      (SELECT count(*) FROM attestations WHERE candidate_credential_id IN (${ccs}) AND status = 'declined') AS declined,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (responded_at - created_at)) / 86400)
         FROM attestations WHERE candidate_credential_id IN (${ccs}) AND status = 'confirmed' AND responded_at IS NOT NULL) AS median_days_to_confirm`);
  const evidenceKinds = await rows<{ kind: string; count: number }>(sql`
    SELECT kind, count(*)::int AS count FROM evidence_items WHERE candidate_credential_id IN (${ccs}) GROUP BY 1 ORDER BY 2 DESC`);
  const evidence = {
    items: num(ev?.items),
    kinds: evidenceKinds,
    attestationsRequested: num(ev?.requested),
    attestationsConfirmed: num(ev?.confirmed),
    attestationsDeclined: num(ev?.declined),
    medianDaysToConfirm: numOrNull(ev?.median_days_to_confirm),
  };

  // ── Competency coverage ──────────────────────────────────────────────────────
  const competencies = await rows<{ num: number; title: string; candidates: number; reflections: number }>(sql`
    SELECT fc.num, fc.title,
      count(DISTINCT cc.candidate_id)::int AS candidates,
      count(DISTINCT r.id)::int AS reflections
    FROM framework_competencies fc
    LEFT JOIN credential_competencies k ON k.competency_id = fc.id
    LEFT JOIN candidate_credentials cc ON cc.credential_id = k.credential_id AND cc.candidate_id IN (${cand})
    LEFT JOIN reflection_entries r ON r.candidate_credential_id = cc.id
    WHERE fc.partner_id = ${pid}
    GROUP BY fc.num, fc.title ORDER BY fc.num`);

  res.json({
    minGroup: MIN_GROUP,
    generatedAt: new Date().toISOString(),
    adoption,
    reflection,
    mutale,
    learningSets,
    tutors,
    evidence,
    competencies,
    // MRB's reviewed and referred results live in MRB's portal; an import is planned once reviews exist.
    outcomes: { available: false },
  });
});

export default router;
