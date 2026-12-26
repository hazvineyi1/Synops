import React, { useEffect, useState } from 'react';
import { isMrbHub } from '@/lib/hub';
import { useLocation } from 'wouter';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useGetMe } from '@workspace/api-client-react';
import { apiFetch } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { MrbLeadershipCheckin } from '@/components/MrbLeadershipCheckin';
import { useAdaptive } from '@/lib/adaptive';
import { nextMove, overallProgress } from '@/lib/adaptive';
import { useBrandTheme } from '@/context/ThemeProvider';
import { Overline, Rule, EditorialCard, Meter, ModeToggle, NextMoveBanner, CycleRing } from '@/components/editorial';
import { demoProfile, type Audience } from '@/lib/demoProfile';
import {
  Plus, ArrowRight, Lock, CheckCircle2, MessageSquareQuote, ChevronUp, ChevronDown, ShieldCheck, Copy,
} from 'lucide-react';

/**
 * The Cockpit, revamped in the editorial design system. Practice-first, not a course. Type-led and
 * high-contrast: each credential is a Kolb cycle shown as a four-cell strip that fills as your own
 * practice moves through experience, reflection, naming and trying. The interface adapts, guided or
 * pro density, one recommended next move up top, and a masthead that reads your overall progress.
 */
type Credential = {
  id: string; code: string; title: string; summary: string | null; activity_brief: string | null; gateway_guidance: string | null; example_assignment: string | null; rationale: string | null;
  // Framework v2.1 (present once the framework is loaded): the competency this credential primarily
  // develops, its learning outcomes, and the practice areas it belongs to in a live programme.
  primary_competency?: { num: number; title: string } | null; learning_outcomes?: string | null;
  practice_areas?: Array<{ area: string; mandatory: boolean }>;
};
type Mine = Credential & {
  credential_id: string; status: string; sort: number; justification: string | null;
  sequence_locked: boolean; reflection_count: number; evidence_count: number;
  stage_counts: Record<string, number> | null;
  latest_feedback: string | null; latest_outcome: string | null;
  credential_public_id: string | null;
};

const STATUS_LABEL: Record<string, string> = {
  chosen: 'Not yet started', in_progress: 'In the cycle', submitted: 'With a reviewer', reviewed: 'Accepted', referred: 'Resubmission invited',
};
const statusColor = (s: string) =>
  s === 'reviewed' ? 'text-emerald-600' : s === 'referred' ? 'text-amber-600' : s === 'submitted' ? 'text-primary' : 'text-muted-foreground';

const STAGES = [
  { key: 'e', label: 'Experience' },
  { key: 'r', label: 'Reflect' },
  { key: 'n', label: 'Name it' },
  { key: 't', label: 'Try it' },
] as const;

/** Which Kolb stages this credential's practice has reached, from evidence + reflection stages. */
function litStages(m: Mine) {
  const sc = m.stage_counts ?? {};
  return {
    e: (m.evidence_count ?? 0) > 0 || (sc.description ?? 0) > 0,
    r: (sc.feelings ?? 0) > 0 || (sc.evaluation ?? 0) > 0 || (sc.note ?? 0) > 0 || (sc.surprise ?? 0) > 0,
    n: (sc.analysis ?? 0) > 0 || (sc.conclusion ?? 0) > 0,
    t: (sc.action ?? 0) > 0,
  };
}

type Twin = {
  credentials: Array<{ id: string; title: string; status: string; reflections: number }>;
  recognised: number; inProgress: number; reflectionTotal: number;
  stageCounts: Record<string, number>;
  authenticity: { typedLivePct: number; attestationsConfirmed: number };
  recommendedNext: { id: string; title: string; summary: string | null } | null;
};
const TWIN_MOVES = ['description', 'feelings', 'evaluation', 'analysis', 'conclusion', 'action', 'prediction', 'surprise'];

function LongitudinalTwin({ coachName = 'Mutale' }: { coachName?: string }) {
  const { data } = useQuery({ queryKey: ['practice-twin'], queryFn: () => apiFetch<Twin>('/practice/twin') });
  const [syn, setSyn] = useState<{ themes: string[]; edge: string | null; note?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!data || data.reflectionTotal === 0) return null;
  const movesWorked = TWIN_MOVES.filter((k) => (data.stageCounts?.[k] || 0) > 0).length;
  const reveal = async () => {
    setBusy(true); setErr(null);
    try { setSyn(await apiFetch('/practice/twin/synthesis', { method: 'POST', body: JSON.stringify({}) })); }
    catch (e: any) { setErr(e?.message || 'Could not synthesise just now.'); }
    finally { setBusy(false); }
  };
  const stats = [
    { label: 'Accepted', value: data.recognised },
    { label: 'In progress', value: data.inProgress },
    { label: 'Reflection areas explored', value: `${movesWorked}/8` },
    { label: 'Typed in the Hub', value: `${data.authenticity.typedLivePct}%` },
  ];
  return (
    <EditorialCard accent className="p-6 space-y-4">
      <div>
        <Overline>Patterns in your reflections</Overline>
        <h2 className="ed-h2 mt-1">How you lead, over time</h2>
        <p className="text-sm text-muted-foreground mt-1">{coachName} looks for patterns in what you write across your credentials. This is for reflection, not a grade.</p>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {stats.map((s) => (
          <div key={s.label} className="border border-border p-3">
            <div className="ed-num text-2xl">{s.value}</div>
            <div className="ed-overline text-muted-foreground mt-0.5">{s.label}</div>
          </div>
        ))}
      </div>
      {syn ? (
        <div className="space-y-2">
          {syn.themes?.length ? (
            <>
              <Overline>Patterns in how you lead</Overline>
              <ul className="space-y-1.5">
                {syn.themes.map((t, i) => <li key={i} className="text-sm border-l-2 border-primary pl-3">{t}</li>)}
              </ul>
              {syn.edge && <p className="text-sm text-muted-foreground border-l-2 border-amber-500 pl-3">Something to work on next: {syn.edge}</p>}
            </>
          ) : <p className="text-sm text-muted-foreground">{syn.note}</p>}
        </div>
      ) : (
        <div>
          <button onClick={reveal} disabled={busy} className="ed-overline text-foreground underline ed-underline inline-flex items-center gap-1.5">{busy ? 'Reading your reflections...' : 'See patterns in my reflections'}</button>
          {err && <p className="text-xs text-rose-600 mt-1">{err}</p>}
        </div>
      )}
      {data.recommendedNext && (
        <p className="text-xs text-muted-foreground border-t border-border pt-3">A practice that could be next for you: <span className="text-foreground font-medium">{data.recommendedNext.title}</span>. Choose it above when you are ready.</p>
      )}
    </EditorialCard>
  );
}

// Audience-specific copy so the guided practice class reads right for educators, justice-sector
// professionals (PEJ) or leaders, without changing the engine underneath.
const AUD: Record<Audience, {
  goal: string; steps: (coach: string) => [string, string][]; cycleDo: string; pickFit: string;
  mastheadOverline: string; mastheadSub?: string; guidedIntro: string; chooseIntro: string;
  chooseRowFit: string; choosePlaceholder: string;
}> = {
  educator: {
    goal: 'Your goal is to earn your first credential: recognition that you can genuinely do one thing in your teaching. You earn it by trying one real thing with your students, reflecting on what happened with your coach, and adding a little evidence. No courses, no grades. Why bother? Because these credentials are proof of what you can actually do, built from your real classroom rather than a certificate of attendance, and you can show them to your school, a registration body, or a new employer.',
    steps: (coach) => [
      ['Choose a focus', 'Pick a credential below that fits something you already do, or want to try, with your students.'],
      ['Do something real', 'Try it in your own classroom. It does not have to be new, use something from this term.'],
      [`Reflect with ${coach}`, `Talk it through with your coach. ${coach} asks the questions; you do the thinking. Capture what you did, what surprised you, and what you learned.`],
      ['Get recognised', 'When your portfolio is ready, submit it. A reviewer recognises it or refers it back, always with feedback, and issues your verifiable credential.'],
    ],
    cycleDo: 'try something real with your students', pickFit: 'already do with your students',
    mastheadOverline: 'Professional learning, from your own classroom',
    mastheadSub: 'Grow your teaching one real classroom experiment at a time.',
    guidedIntro: 'You are not sitting a course. You earn each credential by trying something real with your own students, reflecting on what happened, and gathering a little evidence. Work at your own pace; the cycle fills as you go.',
    chooseIntro: 'Each one below is a single thing you can get recognised for in your teaching. Open one to see why it matters, what it asks of you, and what you will be able to show at the end. Work through them one at a time, in any order, at your own pace.',
    chooseRowFit: 'teaching', choosePlaceholder: 'e.g. I already plan with AI every week and want to be clearer about it.',
  },
  justice: {
    goal: 'Your goal is to earn your first credential: recognition that you can genuinely do one thing to a defensible standard. You earn it by taking something real from your own casework, reconstructed as a composite, reflecting on it with your coach, and adding a little evidence. No courses, no grades. These credentials are proof of a professional standard you actually hold, built from real work rather than a certificate, and nothing here is reported to your institution.',
    steps: (coach) => [
      ['Choose a focus', 'Pick a credential below that fits something you already do in your casework, or want to sharpen.'],
      ['Do something real', 'Use a real situation from your own files, reconstructed as a composite with initials only. Never enter real case material.'],
      [`Reflect with ${coach}`, `Talk it through with your coach. ${coach} asks the questions; you do the thinking. Capture what you did, what surprised you, and what you learned.`],
      ['Get recognised', 'When your portfolio is ready, submit it. A reviewer recognises it or refers it back, always with feedback, and issues your verifiable credential.'],
    ],
    cycleDo: 'take something real from your casework', pickFit: 'already do in your casework',
    mastheadOverline: 'Practice, from your own casework',
    mastheadSub: 'Sharpen one part of your scene and case work at a time.',
    guidedIntro: 'You are not sitting a course. You earn each credential by taking something real from your own casework, reconstructed as a composite, reflecting on what happened, and gathering a little evidence. Work at your own pace; the cycle fills as you go.',
    chooseIntro: 'Each one below is a single thing you can get recognised for in your casework. Open one to see why it matters, what it asks of you, and what you will be able to show at the end. Work through them one at a time, in any order, at your own pace.',
    chooseRowFit: 'casework', choosePlaceholder: 'e.g. A witness account nearly went in through a leading question of mine last month.',
  },
  leadership: {
    goal: 'Your goal is to earn Practice Credentials: recognition of real leadership you already exercise through and with other people. You earn each one by using something real from your work, reflecting on it with your coach, and adding evidence. No courses, no grades. Each credential develops one of the twelve Core Competencies in the Framework for Advanced Leadership Practice, and accepted credentials can be shared and verified by anyone who needs to trust them.',
    steps: (coach) => [
      ['Choose and agree your plan', 'Pick the credentials you want recognised, say in a line why, and agree the plan with your tutor.'],
      ['Do the work', 'Use something real from your practice, from the last six months if you like. Use roles, not names.'],
      [`Reflect with ${coach}`, 'Your coach asks rather than tells, helping you see what happened for you and for the people around you.'],
      ['Submit for review', 'An independent reviewer, never your tutor, accepts it or invites a resubmission, with developmental feedback either way.'],
    ],
    cycleDo: 'do something real in your practice', pickFit: 'already do in your work',
    mastheadOverline: 'Practice, not courses', mastheadSub: undefined,
    guidedIntro: 'You are not taking a course. Each credential is a cycle you move through in your own practice: have an experience, reflect on it, name what it means, and try it again. The strip fills as you go.',
    chooseIntro: 'Each one below is a single leadership practice you can get recognised for. Open one to see why it matters, what it asks of you, and what you will be able to show at the end. Work through them one at a time, in any order.',
    chooseRowFit: 'work', choosePlaceholder: 'e.g. I reshaped a struggling team under real pressure last month.',
  },
};

function Orientation({ name, programName, audience, coachName, guided, hasCredentials, onStart }: { name?: string; programName: string; audience: Audience; coachName: string; guided: boolean; hasCredentials: boolean; onStart: () => void }) {
  const [open, setOpen] = useState(!hasCredentials || guided);
  const a = isMrbHub ? MRB_HUB_AUD : AUD[audience];
  const goal = a.goal;
  const steps: [string, string][] = a.steps(coachName);
  return (
    <EditorialCard accent className="p-6 sm:p-8 space-y-4">
      <div>
        <Overline>{hasCredentials ? 'How this works' : 'Start here'}</Overline>
        <h2 className="ed-h2 mt-1">{name ? `Welcome, ${name}` : `Welcome to ${programName}`}</h2>
        <p className="text-sm text-muted-foreground mt-2 max-w-2xl">{goal}</p>
      </div>
      <button onClick={() => setOpen((o) => !o)} className="ed-overline text-foreground underline ed-underline">
        {open ? 'Hide the steps' : 'Show me the four steps'}
      </button>
      {open && (
        <ol className="space-y-3">
          {steps.map(([title, detail], i) => (
            <li key={i} className="flex gap-3">
              <span className="ed-num text-lg text-primary w-6 shrink-0">{i + 1}</span>
              <div><div className="text-sm font-medium">{title}</div><div className="text-sm text-muted-foreground">{detail}</div></div>
            </li>
          ))}
        </ol>
      )}
      <div className="border-t border-border pt-3 space-y-1.5 text-xs text-muted-foreground">
        <div><span className="font-medium text-foreground">A credential</span> is recognition that you can genuinely do one thing in practice, earned by showing real evidence, not by sitting a course or passing a test.</div>
        <div><span className="font-medium text-foreground">The cycle</span> is the four moves inside every credential: {a.cycleDo}, reflect on it, name what you learned, and try it again. The progress bar fills as you work them.</div>
        <div><span className="font-medium text-foreground">Guided and Pro</span> (top right) change how much help you see: Guided explains each step, Pro is a denser view once you know your way around.</div>
      </div>
      {!hasCredentials && !isMrbHub && (
        <div className="pt-1">
          <div className="ed-overline text-muted-foreground mb-2">Your first step</div>
          <Button onClick={onStart} className="rounded-none gap-2">
            Choose your first credential
            <ArrowRight className="h-4 w-4" />
          </Button>
          <p className="text-xs text-muted-foreground mt-2">Pick one that fits something you {a.pickFit}. You can change your mind later.</p>
        </div>
      )}
    </EditorialCard>
  );
}

function CredentialLink({ publicId }: { publicId: string }) {
  const [copied, setCopied] = useState(false);
  const url = `${typeof window !== 'undefined' ? window.location.origin : ''}/verify/${publicId}`;
  const copy = async () => { try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* clipboard blocked */ } };
  return (
    <div className="mt-2 flex items-center gap-3 flex-wrap">
      <a href={url} target="_blank" rel="noreferrer" className="ed-overline text-primary underline ed-underline inline-flex items-center gap-1"><ShieldCheck className="h-3.5 w-3.5" /> Your verified credential</a>
      <button onClick={copy} className="ed-overline text-muted-foreground hover:text-foreground inline-flex items-center gap-1">{copied ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}{copied ? 'Copied' : 'Copy link'}</button>
    </div>
  );
}

function StageDots({ lit }: { lit: Record<string, boolean> }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1.5">
      {STAGES.map((st) => {
        const on = lit[st.key];
        return (
          <span key={st.key} className={`inline-flex items-center gap-1.5 text-xs ${on ? '' : 'text-muted-foreground'}`}>
            <span className={`h-1.5 w-1.5 rounded-full transition-colors duration-500 ${on ? 'bg-primary' : 'bg-muted-foreground/30'}`} /> {st.label}
          </span>
        );
      })}
    </div>
  );
}

// MRB Practice Hub (its own deployment): a space for making sense of practice. Choosing which
// credential to claim, submitting and review all sit with MRB in its own portal, so the hub's wording
// never promises submission, review or a verifiable credential here.
const MRB_HUB_AUD = {
  ...AUD.leadership,
  goal: 'This is your space to make sense of your practice. Start with a situation from work, choose a credential that fits it, and reflect on it over time, on your own or with Mutale, your optional AI thinking partner. Save your reflections here. When your portfolio is ready, submit it and attach your evidence in MRB\'s own portal, as your programme handbook explains.',
  steps: (coach: string) => [
    ['Start with a situation from work', 'Think of a real moment when you made a decision or helped others act. Use roles, not names.'],
    ['Choose a credential that fits', 'Pick the leadership practice that best matches your situation.'],
    [`Reflect on your practice`, `${coach} is an optional AI thinking partner that asks questions rather than tells you what to think. You can reflect without it.`],
    ['Submit in MRB’s portal', 'Copy your portfolio text, then submit it and attach your evidence in MRB\'s portal.'],
  ] as [string, string][],
};

export function PracticeHome() {
  const [, navigate] = useLocation();
  const qc = useQueryClient();
  const { guided } = useAdaptive(); // adaptive Guided/Pro density (unrelated to the demo audience)
  const { data: brand } = useBrandTheme();
  const prof = demoProfile(brand?.displayName);
  const { audience, themeClass, showWhatsApp } = prof;
  const coachName = isMrbHub ? 'Mutale' : prof.coachName;
  const guidedDemo = prof.guided; // the guided practice UX (educator PD, PEJ Justice)
  const aud = isMrbHub ? MRB_HUB_AUD : AUD[audience];
  const programName = brand?.displayName || 'Practice';
  const { data: me } = useGetMe();
  const { data: mine = [], isSuccess: hasLoadedCredentials } = useQuery({ queryKey: ['practice-me'], queryFn: () => apiFetch<Mine[]>('/practice/me') });
  const { data: catalogue = [] } = useQuery({ queryKey: ['practice-credentials'], queryFn: () => apiFetch<Credential[]>('/practice/credentials') });

  const [picking, setPicking] = useState(false);
  const [situation, setSituation] = useState('');
  const firstMrbCredential = isMrbHub && hasLoadedCredentials && mine.length === 0;
  const showFirstChooser = firstMrbCredential && picking && !!situation.trim();
  useEffect(() => {
    if (showFirstChooser) document.getElementById('choose-credentials-heading')?.focus();
  }, [showFirstChooser]);
  const chosenIds = new Set(mine.map((m) => m.credential_id));
  const available = catalogue.filter((c) => !chosenIds.has(c.id));
  // In the MRB hub the order and lock of credentials is MRB's process, so the hub never offers them.
  const anyLocked = isMrbHub || mine.some((m) => m.sequence_locked);
  const progress = overallProgress(mine as any);
  const next = nextMove(mine as any);
  const move = isMrbHub && next.cta === 'Review and submit' && next.href
    ? { ...next, overline: 'Portfolio ready to review', cta: 'Review portfolio',
        detail: 'Check your saved reflections before submitting them separately in MRB’s portal.',
        href: next.href + '?view=portfolio' }
    : isMrbHub && next.tone === 'start' ? { ...next, detail: 'Start with a real moment from your practice. Reflect on your own or with Mutale, your optional AI thinking partner.' } : next;
  const stateWord = mine.length === 0 ? 'Not started' : progress === 0 ? 'Beginning' : progress < 0.5 ? 'Underway' : progress < 1 ? 'Deep in practice' : 'Full range';
  // Guided demos are one-at-a-time: an in-flight credential (anything not yet recognised) locks the rest.
  const activeMine = mine.find((m) => m.status !== 'reviewed');
  const guidedLocked = guidedDemo && !!activeMine;
  const statusLabelFor = (s: string) => guidedDemo
    ? ({ chosen: 'Not started', in_progress: 'In progress', submitted: 'With a reviewer', reviewed: 'Completed', referred: 'Needs more' } as Record<string, string>)[s] ?? s
    : STATUS_LABEL[s] ?? s;

  const choose = useMutation({
    mutationFn: (b: { credentialId: string; justification: string }) =>
      apiFetch<{ id: string }>('/practice/me/credentials', { method: 'POST', body: JSON.stringify({ credentialId: b.credentialId, justification: b.justification, sort: mine.length }) }),
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ['practice-me'] });
      setPicking(false);
      if (firstMrbCredential) setSituation('');
      // Choosing and saying why takes the learner straight into the cycle, not back to the list.
      if (created?.id) navigate(`/practice/c/${created.id}`);
    },
  });
  const patch = useMutation({
    mutationFn: (b: { id: string; body: any }) => apiFetch(`/practice/me/credentials/${b.id}`, { method: 'PATCH', body: JSON.stringify(b.body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['practice-me'] }),
  });
  const reorder = (idx: number, dir: -1 | 1) => {
    const j = idx + dir;
    if (j < 0 || j >= mine.length || anyLocked) return;
    const a = mine[idx], b = mine[j];
    patch.mutate({ id: a.id, body: { sort: b.sort } });
    patch.mutate({ id: b.id, body: { sort: a.sort } });
  };
  const goToChoose = () => { setPicking(true); setTimeout(() => document.getElementById('choose-credentials')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60); };
  const onNextMove = () => { if (move.href) navigate(move.href); else goToChoose(); };

  return (
    <div className={`max-w-4xl mx-auto space-y-8 ${themeClass}`}>
      {/* Masthead */}
      <div>
        <div className="flex items-end justify-between gap-4 flex-wrap">
          <div>
            <Overline>{aud.mastheadOverline}</Overline>
            <h1 className="ed-display mt-3">{me?.firstName ? `${me.firstName}'s practice` : 'My practice'}</h1>
            {aud.mastheadSub && <p className="text-sm text-muted-foreground mt-2">{aud.mastheadSub}</p>}
          </div>
          <div className="flex items-center gap-3">
            <ModeToggle />
            {(!isMrbHub || mine.length > 0) && (guidedLocked
              ? <Button className="gap-1.5 rounded-none" onClick={() => navigate(`/practice/c/${activeMine!.id}`)}><ArrowRight className="h-4 w-4" /> Continue your credential</Button>
              : <Button className="gap-1.5 rounded-none" onClick={() => setPicking((p) => !p)}><Plus className="h-4 w-4" /> Choose a credential</Button>)}
          </div>
        </div>
        <Rule strong className="mt-6" />
        {mine.length > 0 && (
          <div className="mt-4">
            <div className="flex items-center gap-4">
              <Overline>{stateWord}</Overline>
              <div className="flex-1"><Meter value={progress} /></div>
              <div className="ed-num text-sm text-muted-foreground w-10 text-right">{Math.round(progress * 100)}%</div>
            </div>
            <p className="text-xs text-muted-foreground mt-1.5">This shows how many steps you have worked through across your credentials. It is not a grade{isMrbHub ? '.' : ', and it does not need to reach 100 percent to submit.'}</p>
          </div>
        )}
        {guided && (
          <p className="text-sm text-muted-foreground mt-4 max-w-2xl">{aud.guidedIntro}</p>
        )}
      </div>

      <MrbLeadershipCheckin />

      {firstMrbCredential && (
        <EditorialCard accent className="p-6 sm:p-8 space-y-3">
          <form aria-labelledby="first-situation-heading" onSubmit={(event) => { event.preventDefault(); if (situation.trim()) setPicking(true); }}>
            <Overline>Your first step</Overline>
            <h2 id="first-situation-heading" className="ed-h2 mt-1">Start with a situation from work</h2>
            <p id="first-situation-hint" className="text-sm text-muted-foreground mt-2 max-w-2xl">In one or two sentences, describe a real situation where you made a decision or helped others act. Use roles, not names, and leave out details that could identify anyone.</p>
            <label htmlFor="first-situation" className="mt-4 block text-sm font-medium">What happened?</label>
            <textarea id="first-situation" aria-describedby="first-situation-hint first-situation-save" value={situation} disabled={choose.isPending} onChange={(event) => { setSituation(event.target.value); setPicking(false); choose.reset(); }} maxLength={1000} rows={3} className="mt-1 w-full rounded-none border border-input bg-background px-3 py-2 text-sm" />
            <p id="first-situation-save" className="text-xs text-muted-foreground mt-1">Your situation is kept when you add a credential. You can reuse it in Experience and edit it before saving your reflection.</p>
            <Button type="submit" disabled={!situation.trim() || choose.isPending} className="mt-3 rounded-none gap-2">Choose a credential <ArrowRight className="h-4 w-4" /></Button>
          </form>
        </EditorialCard>
      )}

      {/* Start here: a warm orientation with clear goals and steps, especially for new candidates. */}
      {(!firstMrbCredential || !picking) && <Orientation name={me?.firstName ?? undefined} programName={programName} audience={audience} coachName={coachName} guided={guidedDemo} hasCredentials={mine.length > 0} onStart={goToChoose} />}

      {/* Adaptive next move, only once they have credentials (a new user starts from the picker below). */}
      {mine.length > 0 && <NextMoveBanner move={move} onCta={onNextMove} />}

      {guided && mine.length > 0 && showWhatsApp && !isMrbHub && (
        <EditorialCard className="p-5 flex items-start gap-3">
          <MessageSquareQuote className="h-5 w-5 text-primary shrink-0 mt-0.5" />
          <div className="text-sm">
            <div className="font-medium">Reflect on WhatsApp</div>
            <div className="text-xs text-muted-foreground">Once your number is linked, message {coachName} to reflect on the go, on cheap data. It flows straight into your active credential's cycle.</div>
          </div>
        </EditorialCard>
      )}

      {(isMrbHub ? (mine.length > 0 && picking) || showFirstChooser : picking) && (
        <div id="choose-credentials">
          <EditorialCard accent className="p-6 space-y-4">
            <div>
              <Overline>{mine.length === 0 ? 'Start here' : 'Add a credential'}</Overline>
              <h2 id="choose-credentials-heading" tabIndex={firstMrbCredential ? -1 : undefined} className="ed-h2 mt-1">{firstMrbCredential ? 'Choose a credential that fits' : mine.length === 0 ? 'Where do you want to start?' : 'Choose another credential'}</h2>
              <p className="text-sm text-muted-foreground mt-2 max-w-2xl">{aud.chooseIntro}</p>
            </div>
            {firstMrbCredential && choose.isError && <p role="alert" className="text-sm text-destructive">Your credential couldn’t be saved. Your situation is still here. Try adding the credential again.</p>}
            {available.length === 0 && <p className="text-sm text-muted-foreground">You have chosen every credential in this programme.</p>}
            {guidedLocked && (
              <div className="flex items-start gap-2 border border-amber-500/40 bg-amber-500/5 p-3 text-sm text-amber-800">
                <Lock className="h-4 w-4 shrink-0 mt-0.5" />
                <span>You work one credential at a time. Finish <span className="font-medium">{activeMine!.title}</span> to get it recognised, then the others open up. <button onClick={() => navigate(`/practice/c/${activeMine!.id}`)} className="underline ed-underline">Continue it now</button>.</span>
              </div>
            )}
            <div className="space-y-2">
              {available.map((c) => <ChooseRow key={c.id} cred={c} audience={audience} guided={guidedDemo} disabled={guidedLocked} firstSituation={firstMrbCredential ? situation.trim() : undefined} onChoose={(justification) => choose.mutate({ credentialId: c.id, justification: firstMrbCredential ? `MRB starting situation (v1):\n${justification}` : justification })} busy={choose.isPending} />)}
            </div>
          </EditorialCard>
        </div>
      )}

      {/* The cockpit: an editorial Kolb strip per credential */}
      {mine.length > 0 && (
        <div>
          <Overline className="mb-3">Your credentials</Overline>
          <div className="space-y-4">
            {mine.map((m, idx) => {
              const lit = litStages(m);
              const cta = m.status === 'referred' ? 'Take another turn' : m.status === 'submitted' ? 'View portfolio' : m.status === 'reviewed' ? 'Revisit portfolio' : 'Enter the cycle';
              return (
                <EditorialCard key={m.id} hover className="p-6">
                  <div className="flex items-start gap-5">
                    <div className="flex flex-col items-center gap-1 shrink-0">
                      <CycleRing e={lit.e} r={lit.r} n={lit.n} t={lit.t} />
                      <span className="ed-num text-xs text-muted-foreground/50">{String(idx + 1).padStart(2, '0')}</span>
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <Overline className={statusColor(m.status)}>{statusLabelFor(m.status)}</Overline>
                          <h3 className="ed-h2 mt-1.5">{m.title}</h3>
                        </div>
                        {!anyLocked && mine.length > 1 && (
                          <div className="flex flex-col shrink-0">
                            <button onClick={() => reorder(idx, -1)} disabled={idx === 0} className="text-muted-foreground hover:text-foreground disabled:opacity-30" title="Move up"><ChevronUp className="h-4 w-4" /></button>
                            <button onClick={() => reorder(idx, 1)} disabled={idx === mine.length - 1} className="text-muted-foreground hover:text-foreground disabled:opacity-30" title="Move down"><ChevronDown className="h-4 w-4" /></button>
                          </div>
                        )}
                      </div>

                      {m.justification && guided && <p className="mt-3 border-l-2 border-foreground/25 pl-3 text-sm italic text-muted-foreground">"{m.justification}"</p>}

                      <div className="mt-4"><StageDots lit={lit} /></div>

                      {m.status === 'reviewed' && (
                        <div className="mt-4">
                          <div className="inline-flex items-center gap-1.5 border border-emerald-500/40 text-emerald-700 px-2.5 py-1 ed-overline">
                            <CheckCircle2 className="h-3.5 w-3.5" /> Accepted
                          </div>
                          {m.credential_public_id && <CredentialLink publicId={m.credential_public_id} />}
                        </div>
                      )}

                      {m.latest_feedback && (m.status === 'reviewed' || m.status === 'referred') && (
                        <div className={`mt-4 border-l-2 pl-3 text-sm ${m.status === 'reviewed' ? 'border-emerald-500' : 'border-amber-500'}`}>
                          <div className="flex items-center gap-1.5 font-medium mb-1">
                            {m.status === 'reviewed' ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : <ArrowRight className="h-4 w-4 text-amber-600" />}
                            {m.status === 'reviewed' ? 'Reviewed and accepted' : 'Reviewed, resubmission invited'} · developmental feedback
                          </div>
                          <p className="whitespace-pre-wrap text-muted-foreground">{m.latest_feedback}</p>
                        </div>
                      )}

                      <div className="mt-5 flex items-center justify-between gap-3">
                        <button onClick={() => navigate(`/practice/c/${m.id}`)} className="group inline-flex items-center gap-2 ed-overline text-foreground underline ed-underline">
                          {cta}
                          <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-1" />
                        </button>
                        {!isMrbHub && m.sequence_locked && <span className="ed-overline text-muted-foreground inline-flex items-center gap-1"><Lock className="h-3 w-3" /> Locked</span>}
                      </div>
                    </div>
                  </div>
                </EditorialCard>
              );
            })}
          </div>
        </div>
      )}

      <LongitudinalTwin coachName={coachName} />

      {!isMrbHub && mine.length >= 2 && !anyLocked && (
        <EditorialCard className="p-5 flex items-center justify-between gap-3">
          <div className="text-sm text-muted-foreground">Happy with your credentials and their order? Locking sets your sequence for the programme. You can still work them in any order.</div>
          <Button size="sm" variant="outline" className="gap-1.5 shrink-0 rounded-none" onClick={() => mine.forEach((m) => patch.mutate({ id: m.id, body: { lockSequence: true } }))}><Lock className="h-4 w-4" /> Lock my sequence</Button>
        </EditorialCard>
      )}
    </div>
  );
}

function ChooseRow({ cred, audience, guided, onChoose, busy, disabled, firstSituation }: { cred: Credential; audience: Audience; guided: boolean; onChoose: (justification: string) => void; busy: boolean; disabled?: boolean; firstSituation?: string }) {
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState('');
  const a = isMrbHub ? MRB_HUB_AUD : AUD[audience];
  const outcome = audience === 'educator'
    ? 'At the end: a verifiable credential recognising you can do this, that you can show your school, a registration body, or a new employer.'
    : 'At the end: a verifiable credential recognising you can do this, that you can share and verify.';
  if (disabled) {
    return (
      <div className="border border-foreground/10 bg-muted/20 p-3 flex items-start justify-between gap-3 opacity-60" aria-disabled>
        <div className="min-w-0">
          <div className="font-medium text-sm">{cred.title}</div>
          {cred.summary && <div className="text-xs text-muted-foreground mt-0.5">{cred.summary}</div>}
        </div>
        <Lock className="h-4 w-4 shrink-0 mt-0.5 text-muted-foreground" />
      </div>
    );
  }
  return (
    <div className={`border transition-colors ${open ? 'border-primary/40' : 'border-foreground/15'}`}>
      {/* Header row: click to expand this credential, so you open and read them one at a time. */}
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="w-full text-left flex items-start justify-between gap-3 p-3 hover:bg-muted/30">
        <div className="min-w-0">
          <div className="font-medium text-sm">{cred.title}</div>
          {cred.summary && <div className="text-xs text-muted-foreground mt-0.5">{cred.summary}</div>}
          {(cred.primary_competency || (cred.practice_areas && cred.practice_areas.length > 0)) && (
            <div className="flex flex-wrap gap-1.5 mt-1.5 text-[10px]">
              {cred.practice_areas?.map((pa) => (
                <span key={pa.area} className="border border-foreground/15 px-1.5 py-0.5">{pa.area}{pa.mandatory ? ' · required' : ''}</span>
              ))}
              {cred.primary_competency && <span className="text-muted-foreground px-0.5 py-0.5">Develops: {cred.primary_competency.title}</span>}
            </div>
          )}
        </div>
        <ChevronDown className={`h-4 w-4 shrink-0 mt-0.5 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="px-3 pb-3 pt-3 border-t border-border space-y-3">
          {cred.rationale && (
            <div>
              <div className="ed-overline text-muted-foreground">Why this matters</div>
              <p className="text-sm mt-0.5">{cred.rationale}</p>
            </div>
          )}
          {cred.activity_brief && (
            <div>
              <div className="ed-overline text-muted-foreground">What you'll do</div>
              <p className="text-sm text-muted-foreground mt-0.5">{cred.activity_brief}</p>
            </div>
          )}
          {cred.learning_outcomes && (
            <div>
              <div className="ed-overline text-muted-foreground">What reviewers look for</div>
              <ul className="text-sm text-muted-foreground mt-0.5 list-disc pl-5 space-y-0.5">
                {cred.learning_outcomes.split('\n').map((l) => l.trim()).filter(Boolean).map((l, i) => <li key={i}>{l}</li>)}
              </ul>
            </div>
          )}
          {!guided && <p className="text-xs text-primary border-l-2 border-primary/40 pl-2.5">{outcome}</p>}
          <div>
            {firstSituation === undefined && <>
              <label className="text-xs font-medium">In a line, why does this fit your {a.chooseRowFit}?</label>
            <textarea value={why} onChange={(e) => setWhy(e.target.value)} rows={2}
              placeholder={a.choosePlaceholder}
                className="mt-1 w-full rounded-none border border-input bg-background px-3 py-2 text-sm" />
            </> }
            <div className="flex justify-end mt-2">
              <Button size="sm" disabled={!(firstSituation ?? why).trim() || busy} onClick={() => onChoose((firstSituation ?? why).trim())} className="gap-1.5 rounded-none"><Plus className="h-4 w-4" /> Add this credential</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
