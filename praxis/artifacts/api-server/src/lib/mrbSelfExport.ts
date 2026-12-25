import { db, auditEventsTable } from "@workspace/db";
import { sql } from "drizzle-orm";
import { ROLE } from "./roles";

/**
 * A deliberately limited self-service record download, not a complete subject
 * access response. Authenticate the same active real session again inside a
 * consistent snapshot; never accept a target ID from the browser. Select only
 * named fields, never shared rosters, other people's private posts, witness
 * links, attachments, secret/auth records, or generic grades.
 */
export async function mrbSelfExport(userId: string, sessionId: string) {
  return db.transaction(async (tx) => {
    const run = async (query: ReturnType<typeof sql>) => (await tx.execute(query)).rows;
    const [subject] = await run(sql`
      SELECT u.id, u.email, u.first_name, u.last_name, u.role, u.status, u.phone,
        u.learning_style, u.accommodations, u.consent_version, u.consented_at,
        u.created_at, u.last_login_at
      FROM users u JOIN auth_sessions s ON s.user_id=u.id
      WHERE u.id=${userId} AND s.id=${sessionId}
        AND s.impersonator_id IS NULL AND s.revoked_at IS NULL AND s.expires_at>now()
        AND u.status='active' AND u.archived_at IS NULL AND u.deleted_at IS NULL
        AND (u.role=${ROLE.SUPER_ADMIN} OR u.partner_id IN (SELECT id FROM partners WHERE slug='the-mrb'))`);
    if (!subject) return null;
    const credentials = await run(sql`
      SELECT cc.id, pc.code, pc.title, cc.justification, cc.status,
        cc.self_g1, cc.self_g2, cc.self_g3, cc.sequence_locked,
        cc.created_at, cc.updated_at, cc.submitted_at, cc.reviewed_at
      FROM candidate_credentials cc JOIN practice_credentials pc ON pc.id=cc.credential_id AND pc.partner_id=cc.partner_id
      JOIN partners p ON p.id=cc.partner_id AND p.slug='the-mrb'
      WHERE cc.candidate_id=${userId} ORDER BY cc.created_at, cc.id`);
    const reflections = await run(sql`
      SELECT r.id, r.candidate_credential_id, r.stage, r.content, r.created_at, r.source, r.typed_ms, r.paste_count
      FROM reflection_entries r JOIN candidate_credentials cc ON cc.id=r.candidate_credential_id
      JOIN partners p ON p.id=cc.partner_id AND p.slug='the-mrb'
      WHERE cc.candidate_id=${userId} ORDER BY r.created_at, r.id`);
    // Only the practice conversation's persisted learner/Mutale roles.
    // The overloaded coach_messages table also stores generic staff messages.
    const mutaleInteractions = await run(sql`
      SELECT m.id, m.candidate_credential_id, CASE WHEN m.role='eve' THEN 'mutale' ELSE m.role END AS role,
        m.content, m.kind, m.created_at
      FROM coach_messages m JOIN candidate_credentials cc ON cc.id=m.candidate_credential_id
      JOIN partners p ON p.id=cc.partner_id AND p.slug='the-mrb'
      WHERE cc.candidate_id=${userId} AND m.role IN ('learner','eve','mutale')
        AND (m.from_user_id IS NULL OR m.from_user_id='' OR m.from_user_id=${userId})
      ORDER BY m.created_at, m.id`);
    const learningSetMemberships = await run(sql`
      SELECT m.set_id, m.role, m.created_at FROM learning_set_members m
      JOIN learning_sets s ON s.id=m.set_id JOIN partners p ON p.id=s.partner_id AND p.slug='the-mrb'
      WHERE m.user_id=${userId} ORDER BY m.created_at, m.set_id`);
    const ownLearningSetTopics = await run(sql`
      SELECT t.id, t.set_id, t.title, t.experience, t.phenomenon, t.round, t.status, t.created_at, t.updated_at
      FROM learning_set_topics t JOIN learning_sets s ON s.id=t.set_id
      JOIN partners p ON p.id=s.partner_id AND p.slug='the-mrb'
      WHERE t.author_id=${userId} ORDER BY t.created_at, t.id`);
    const ownLearningSetContributions = await run(sql`
      SELECT a.id, a.topic_id, a.kind, a.body, a.round, a.created_at
      FROM learning_set_posts a JOIN learning_set_topics t ON t.id=a.topic_id
      JOIN learning_sets s ON s.id=t.set_id JOIN partners p ON p.id=s.partner_id AND p.slug='the-mrb'
      WHERE a.author_id=${userId} ORDER BY a.created_at, a.id`);
    const checkins = await run(sql`
      SELECT r.cohort_id, r.phase, r.version, r.answers, r.reflection, r.saved_at
      FROM mrb_checkin_responses r JOIN mrb_launch_cohorts c ON c.id=r.cohort_id
      JOIN partners p ON p.id=c.partner_id AND p.slug='the-mrb'
      WHERE r.learner_id=${userId} ORDER BY r.saved_at, r.cohort_id, r.phase`);
    const aiUsage = await run(sql`SELECT day_start, month_start, day_requests, month_requests FROM mrb_ai_usage WHERE user_id=${userId}`);
    const consentHistory = await run(sql`SELECT policy_version, consented_at FROM consent_events WHERE user_id=${userId} AND app='praxis' ORDER BY consented_at`);
    const deletionRequests = await run(sql`SELECT id, status, reason, requested_at, decided_at FROM deletion_requests WHERE user_id=${userId} AND app='praxis' ORDER BY requested_at`);
    const auditSummary = await run(sql`SELECT action, resource_type, created_at FROM audit_events WHERE actor_id=${userId} ORDER BY created_at`);
    // An unsuccessful audit is an unsuccessful download. No private contents
    // or third-party information is stored in the audit event.
    await tx.insert(auditEventsTable).values({ action: "data_export", resourceType: "user",
      resourceId: userId, actorId: userId, actorRole: String(subject.role), metadata: '{"self":true,"scope":"mrb-hub-records"}' });
    return { exportedAt: new Date().toISOString(), app: "mrb-hub", scope: "self-service-hub-records",
      limitations: "This download contains selected records from your own Hub account. It is not a complete response to a privacy request and does not include MRB's formal portal records, third-party records, security secrets, backup copies, or provider-side records. It may contain private workplace reflections; store it securely.",
      subject, credentials, reflections, mutaleInteractions, learningSetMemberships, ownLearningSetTopics,
      ownLearningSetContributions, checkins, aiUsage, consentHistory, deletionRequests, auditSummary };
  }, { isolationLevel: "repeatable read" });
}
