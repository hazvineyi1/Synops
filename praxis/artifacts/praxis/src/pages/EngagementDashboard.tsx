import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { useSession } from '@/context/SessionContext';
import { getActivePartnerId } from '@/lib/partnerHubData';
import { PageHeader } from '@/components/PageHeader';
import { Card } from '@/components/ui/card';
import { Activity, Lock } from 'lucide-react';

/**
 * Engagement in the Hub, for the staff who run it. Review happens in MRB's portal, so this page
 * describes how candidates use the Hub rather than outcomes: adoption, reflection depth, Mutale usage
 * and cost, Learning Sets, tutors' caseloads, evidence and competency coverage. No figure describes
 * a group smaller than the minimum, and nothing shows what a candidate wrote.
 */
type Row = Record<string, string | number | null>;
type Data = {
  minGroup: number;
  suppressed?: boolean;
  generatedAt?: string;
  adoption: {
    invited: number; activated: number; activeLast7Days?: number; medianDaysToFirstReflection?: number | null;
    funnel?: Array<{ step: string; count: number }>; weeklyActive?: Array<{ week: string; active: number }>;
  };
  reflection?: {
    weekly: Array<{ week: string; reflections: number; words: number; writers: number }>;
    medianWordsPerWriterWeek: number | null; stageMix: Array<{ stage: string; count: number }>;
    provenance: Array<{ source: string; count: number }>; mutaleTurnsPerReflection: number | null;
  };
  mutale?: {
    conversations: number; messages: number; candidatesUsing: number; calls: number; inputTokens: number; outputTokens: number;
    estimatedCostUsd: number; costPerCandidateUsd: number | null; recordingSince: string | null;
    byFeature: Array<{ feature: string; calls: number; cost_usd: number }>;
    phenomena: Array<{ label: string; count: number }> | null; phenomenaNamers: number;
  };
  learningSets?: Row & { suppressed?: boolean };
  tutors?: { inactive14Days: number; unassigned: number; byTutor: Array<{ name: string; candidates: number; inactive14Days: number | null }> };
  evidence?: {
    items: number; kinds: Array<{ kind: string; count: number }>; attestationsRequested: number; attestationsConfirmed: number;
    attestationsDeclined: number; medianDaysToConfirm: number | null;
  };
  competencies?: Array<{ num: number; title: string; candidates: number; reflections: number }>;
};

const STAGE: Record<string, string> = {
  description: 'What happened', feelings: 'Feelings', evaluation: 'Evaluation', analysis: 'Analysis',
  conclusion: 'Conclusion', action: 'Action plan', note: 'Note', prediction: 'Prediction', surprise: 'Surprise',
};
const SOURCE: Record<string, string> = { typed: 'Typed in the Hub', pasted: 'Pasted in', whatsapp: 'By WhatsApp', 'not recorded': 'Not recorded' };
const fmt = (n: number | null | undefined, unit = '') => (n == null ? 'Not enough data' : `${n.toLocaleString()}${unit}`);
const weekLabel = (w: string) => new Date(w + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

function Stat({ label, value, note }: { label: string; value: React.ReactNode; note?: string }) {
  return (
    <Card className="rounded-none p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-2xl font-semibold mt-1 ed-num">{value}</div>
      {note && <div className="text-xs text-muted-foreground mt-1">{note}</div>}
    </Card>
  );
}

function Bars({ items, max, unit = '' }: { items: Array<{ label: string; value: number }>; max?: number; unit?: string }) {
  const top = max ?? Math.max(1, ...items.map((i) => i.value));
  return (
    <div className="space-y-2">
      {items.map((i) => (
        <div key={i.label} className="grid grid-cols-[minmax(8rem,18rem)_1fr_auto] items-center gap-3 text-sm">
          <span className="leading-snug">{i.label}</span>
          <div className="h-2.5 bg-muted"><div className="h-2.5 bg-primary" style={{ width: `${Math.round((i.value / top) * 100)}%` }} /></div>
          <span className="ed-num text-muted-foreground w-14 text-right">{i.value.toLocaleString()}{unit}</span>
        </div>
      ))}
    </div>
  );
}

function Section({ title, why, children }: { title: string; why: string; children: React.ReactNode }) {
  return (
    <Card className="rounded-none p-5 space-y-4">
      <div>
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="text-xs text-muted-foreground mt-0.5">{why}</p>
      </div>
      {children}
    </Card>
  );
}

function Held({ minGroup }: { minGroup: number }) {
  return <p className="text-sm text-muted-foreground flex items-center gap-2"><Lock className="h-4 w-4" /> Shown once at least {minGroup} people take part, so no one can be singled out.</p>;
}

export function EngagementDashboard({ embedded = false }: { embedded?: boolean } = {}) {
  const { user } = useSession();
  const pid = user?.partnerId ?? getActivePartnerId() ?? '';
  const q = pid ? `?partnerId=${encodeURIComponent(pid)}` : '';
  const { data, error } = useQuery({ queryKey: ['hub-engagement', pid], queryFn: () => apiFetch<Data>(`/practice/engagement${q}`) });

  return (
    <div className={embedded ? 'space-y-6' : 'max-w-5xl mx-auto space-y-6'}>
      {embedded
        ? <p className="text-sm text-muted-foreground">How candidates are using the Hub. Review happens in MRB&apos;s portal, so these figures describe engagement, not results.</p>
        : <PageHeader title="Engagement" icon={Activity}
            subtitle="How candidates are using the Hub. Review happens in MRB's portal, so these figures describe engagement, not results." />}

      {error ? <Card className="rounded-none p-6 text-sm text-muted-foreground">These statistics could not be loaded.</Card>
      : !data ? <Card className="rounded-none p-10 text-center text-sm text-muted-foreground">Loading...</Card>
      : (
        <>
          <p className="text-xs text-muted-foreground">
            Figures are totals and typical values for the whole group, never rankings. Any figure that would describe fewer than {data.minGroup} people is held back, and nothing here shows what a candidate wrote.
          </p>

          <Section title="Adoption" why="Where candidates stall before they ever reach MRB's portal.">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <Stat label="Candidates loaded" value={data.adoption.invited} />
              <Stat label="Signed in at least once" value={data.adoption.activated} />
              {!data.suppressed && <Stat label="Active in the last 7 days" value={data.adoption.activeLast7Days ?? 0} />}
              {!data.suppressed && <Stat label="Typical days to a first reflection" value={fmt(data.adoption.medianDaysToFirstReflection)} />}
            </div>
            {data.suppressed ? <Held minGroup={data.minGroup} /> : (
              <>
                <div>
                  <div className="text-xs font-medium text-muted-foreground mb-2">How far candidates have got</div>
                  <Bars items={(data.adoption.funnel ?? []).map((f) => ({ label: f.step, value: f.count }))} max={Math.max(1, data.adoption.invited)} />
                </div>
                {(data.adoption.weeklyActive ?? []).length > 0 && (
                  <div>
                    <div className="text-xs font-medium text-muted-foreground mb-2">Candidates active each week</div>
                    <Bars items={(data.adoption.weeklyActive ?? []).map((w) => ({ label: `Week of ${weekLabel(w.week)}`, value: w.active }))} max={Math.max(1, data.adoption.invited)} />
                  </div>
                )}
              </>
            )}
          </Section>

          {!data.suppressed && data.reflection && (
            <Section title="Reflection depth" why="Whether the thinking is the candidate's own, and whether it is deepening over time.">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                <Stat label="Typical words per writer per week" value={fmt(data.reflection.medianWordsPerWriterWeek)} />
                <Stat label="Mutale turns per reflection" value={fmt(data.reflection.mutaleTurnsPerReflection)} />
                <Stat label="Reflections in the last 12 weeks" value={data.reflection.weekly.reduce((a, w) => a + w.reflections, 0)} />
              </div>
              {data.reflection.weekly.length > 0 && (
                <div>
                  <div className="text-xs font-medium text-muted-foreground mb-2">Words written each week</div>
                  <Bars items={data.reflection.weekly.map((w) => ({ label: `Week of ${weekLabel(w.week)}`, value: w.words }))} />
                </div>
              )}
              <div className="grid sm:grid-cols-2 gap-6">
                <div>
                  <div className="text-xs font-medium text-muted-foreground mb-2">Stages of reflection</div>
                  <Bars items={data.reflection.stageMix.map((s) => ({ label: STAGE[s.stage] ?? s.stage, value: s.count }))} />
                </div>
                <div>
                  <div className="text-xs font-medium text-muted-foreground mb-2">How reflections were written</div>
                  <Bars items={data.reflection.provenance.map((s) => ({ label: SOURCE[s.source] ?? s.source, value: s.count }))} />
                </div>
              </div>
            </Section>
          )}

          {!data.suppressed && data.mutale && (
            <Section title="Mutale" why="How much the AI coach is used, and what it costs to run.">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <Stat label="Conversations" value={data.mutale.conversations} note={`${data.mutale.messages.toLocaleString()} messages`} />
                <Stat label="Candidates using Mutale" value={data.mutale.candidatesUsing} />
                <Stat label="Estimated cost so far" value={`$${data.mutale.estimatedCostUsd.toFixed(2)}`}
                  note={data.mutale.recordingSince ? `Recorded since ${new Date(data.mutale.recordingSince).toLocaleDateString()}` : 'No usage recorded yet'} />
                <Stat label="Estimated cost per candidate" value={data.mutale.costPerCandidateUsd == null ? 'Not enough data' : `$${data.mutale.costPerCandidateUsd.toFixed(2)}`} />
              </div>
              <p className="text-xs text-muted-foreground">
                {data.mutale.calls.toLocaleString()} coach requests, {data.mutale.inputTokens.toLocaleString()} tokens read and {data.mutale.outputTokens.toLocaleString()} written. Cost is an estimate at published prices, for planning rather than invoicing.
              </p>
              <div>
                <div className="text-xs font-medium text-muted-foreground mb-2">Situations candidates name most often</div>
                {data.mutale.phenomena && data.mutale.phenomena.length > 0
                  ? <Bars items={data.mutale.phenomena.map((p) => ({ label: p.label, value: p.count }))} />
                  : <Held minGroup={data.minGroup} />}
              </div>
            </Section>
          )}

          {!data.suppressed && data.learningSets && (
            <Section title="Learning Sets" why="Whether the questions-first design is working and everyone is taking part.">
              {data.learningSets.suppressed ? <Held minGroup={data.minGroup} /> : (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <Stat label="Questions per member" value={fmt(data.learningSets.questionsPerMember as number | null)} />
                  <Stat label="First rounds that stayed questions only" value={fmt(data.learningSets.roundOneQuestionsOnlyPct as number | null, '%')} />
                  <Stat label="Typical hours to a first response" value={fmt(data.learningSets.medianHoursToFirstResponse as number | null)} />
                  <Stat label="Posts by the busiest fifth" value={fmt(data.learningSets.busiestFifthSharePct as number | null, '%')} note="Near 20% means participation is even" />
                </div>
              )}
            </Section>
          )}

          {!data.suppressed && data.tutors && (
            <Section title="Tutors" why="Lets staff act on stalled candidates early.">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                <Stat label="Candidates inactive for 14 days" value={data.tutors.inactive14Days} />
                <Stat label="Candidates without a tutor" value={data.tutors.unassigned} />
              </div>
              {data.tutors.byTutor.length > 0 && (
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-xs text-muted-foreground"><th className="py-1 font-medium">Tutor</th><th className="font-medium">Candidates</th><th className="font-medium">Inactive for 14 days</th></tr></thead>
                  <tbody>
                    {data.tutors.byTutor.map((t) => (
                      <tr key={t.name} className="border-t border-border">
                        <td className="py-1.5">{t.name}</td><td className="ed-num">{t.candidates}</td>
                        <td className="ed-num">{t.inactive14Days ?? <span className="text-muted-foreground">Held back (fewer than {data.minGroup})</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Section>
          )}

          {!data.suppressed && data.evidence && (
            <Section title="Evidence" why="Confirmation from someone who was there is the strongest sign the work really happened.">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <Stat label="Evidence items" value={data.evidence.items} />
                <Stat label="Confirmations requested" value={data.evidence.attestationsRequested} />
                <Stat label="Confirmed" value={data.evidence.attestationsConfirmed} note={data.evidence.attestationsDeclined ? `${data.evidence.attestationsDeclined} declined` : undefined} />
                <Stat label="Typical days to confirm" value={fmt(data.evidence.medianDaysToConfirm)} />
              </div>
            </Section>
          )}

          {!data.suppressed && data.competencies && data.competencies.length > 0 && (
            <Section title="Competency coverage" why="Collective capability across the twelve Core Competencies, without waiting for review results.">
              <div className="text-xs font-medium text-muted-foreground">Candidates working on a credential that develops each competency</div>
              <Bars items={data.competencies.map((c) => ({ label: `${c.num}. ${c.title}`, value: c.candidates }))} max={Math.max(1, data.adoption.invited)} />
            </Section>
          )}

          {!data.suppressed && (
            <Section title="Outcomes" why="Whether reflection depth relates to MRB's review results.">
              <p className="text-sm text-muted-foreground">Review results stay in MRB's portal. Once the first reviews exist, MRB's reviewed and referred results can be imported here and linked to Hub activity.</p>
            </Section>
          )}
        </>
      )}
    </div>
  );
}

export default EngagementDashboard;
