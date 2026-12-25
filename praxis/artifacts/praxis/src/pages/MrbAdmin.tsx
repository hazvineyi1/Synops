import { Link } from "wouter";
import React, { useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { useSession } from '@/context/SessionContext';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Copy, UserPlus, Check, Send, Link2, Loader2 } from 'lucide-react';

/**
 * MRB hub administration: one place for the MRB administrator to run the hub. Everything here talks to
 * /api/mrb-admin/*, which is confined to MRB's own people and data on the server.
 */

type Person = { id: string; email: string; firstName: string | null; lastName: string | null; role: string; status: string; lastLoginAt: string | null; createdAt: string | null; tutors: string | null; waitingForCohort?: boolean };
type LearnerRow = { id: string; email: string; firstName: string | null; lastName: string | null; status: string; lastLoginAt: string | null; lastActivity: string | null; credentials: number; submitted: number; reviewed: number; plansApproved: number; reflections: number; evidence: number; tutors: string | null };
type TutorRow = { id: string; email: string; firstName: string | null; lastName: string | null; lastLoginAt: string | null; learners: number; plansApproved: number; lastPlanApproved: string | null; setPosts: number; lastSetPost: string | null; quietLearners: number; plansWaiting: number };
type Overview = { learners: number; tutors: number; pending: number; active7: number; inactive14: number; chosen: number; submitted: number; reviewed: number; learnersWithoutTutor: number };
type JoinLink = { code: string; role: string; label: string | null; requiresApproval: boolean; active: boolean; uses: number; url: string };
type Msg = { id: string; kind: string; audience: string; subject: string; body: string; link: string | null; recipients: number; emailed: number; createdAt: string; sender: string };
type Settings = { gradebookEnabled: boolean; gradingMode: string; gradingModes: string[] };

const name = (p: { firstName: string | null; lastName: string | null; email: string }) => [p.firstName, p.lastName].filter(Boolean).join(' ') || p.email;
const when = (d: string | null) => (d ? new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'Never');
const daysAgo = (d: string | null) => {
  const time = d ? Date.parse(d) : NaN;
  return Number.isFinite(time) ? Math.max(0, Math.floor((Date.now() - time) / 86_400_000)) : null;
};
const GRADING_LABEL: Record<string, string> = { points: 'Points', pass_fail: 'Pass or fail', complete_incomplete: 'Complete or incomplete' };
const AUDIENCE_LABEL: Record<string, string> = { one: 'One person', all_learners: 'All learners', all_tutors: 'All tutors', inactive_learners: 'Learners quiet for 14 days', tutees_of: "A tutor's learners" };

function errText(e: unknown) { return e instanceof Error ? e.message : 'Something went wrong.'; }

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <Card className="rounded-none p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-2xl font-semibold mt-1">{value}</div>
      {hint && <div className="text-xs text-muted-foreground mt-1">{hint}</div>}
    </Card>
  );
}

function CopyButton({ text, label = 'Copy link' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button size="sm" variant="outline" className="rounded-none gap-1.5" onClick={async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 2000); } catch { /* clipboard blocked */ } }}>
      {done ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />} {done ? 'Copied' : label}
    </Button>
  );
}

// ── Overview ────────────────────────────────────────────────────────────────────────────────────
function OverviewTab({ go }: { go: (t: string) => void }) {
  const { data, isLoading, error } = useQuery({ queryKey: ['mrb-overview'], queryFn: () => apiFetch<Overview>('/mrb-admin/overview') });
  if (isLoading) return <Loader2 className="h-5 w-5 animate-spin" />;
  if (error || !data) return <p className="text-sm text-red-600">{errText(error)}</p>;
  return (
    <div className="space-y-4">
      {data.pending > 0 && (
        <Card className="rounded-none p-4 flex items-center justify-between gap-3">
          <div className="text-sm"><b>{data.pending}</b> {data.pending === 1 ? 'person is' : 'people are'} waiting for your approval.</div>
          <Button size="sm" className="rounded-none" onClick={() => go('people')}>Review sign-ups</Button>
        </Card>
      )}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Stat label="Learners" value={data.learners} />
        <Stat label="Tutors" value={data.tutors} />
        <Stat label="Active in the last 7 days" value={data.active7} />
        <Stat label="Quiet for 14 days or more" value={data.inactive14} hint="No recorded sign-in, reflection or Learning Set post" />
        <Stat label="Credentials chosen" value={data.chosen} />
        <Stat label="Learner marked as submitted" value={data.submitted} hint="Not confirmed by the MRB portal" />
        <Stat label="Hub records marked reviewed" value={data.reviewed} hint="Official review is in the MRB portal" />
        <Stat label="Learners without a tutor" value={data.learnersWithoutTutor} />
      </div>
    </div>
  );
}

// ── People ──────────────────────────────────────────────────────────────────────────────────────
function PeopleTab() { const isOwner = useSession().user?.role === 'super_admin';
  const qc = useQueryClient();
  const [role, setRole] = useState('');
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [add, setAdd] = useState({ email: '', firstName: '', lastName: '', role: 'learner' });
  const [lastLink, setLastLink] = useState<{ email: string; link: string; emailed: boolean } | null>(null);
  const qs = new URLSearchParams({ role, status, q }).toString();
  const { data = [], isLoading, isError, refetch } = useQuery({ queryKey: ['mrb-people', qs], queryFn: () => apiFetch<Person[]>(`/mrb-admin/people?${qs}`) });
  const tutorList = useQuery({ queryKey: ['mrb-people', 'tutors'], queryFn: () => apiFetch<Person[]>('/mrb-admin/people?role=coach&status=active') });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['mrb-people'] }); qc.invalidateQueries({ queryKey: ['mrb-overview'] }); qc.invalidateQueries({ queryKey: ['mrb-learners'] }); };

  const addPerson = useMutation({
    mutationFn: () => apiFetch<any>('/mrb-admin/people', { method: 'POST', body: JSON.stringify(add) }),
    onSuccess: (r) => { setLastLink({ email: r.email, link: r.link, emailed: r.emailed }); setAdd({ email: '', firstName: '', lastName: '', role: add.role }); setMsg(null); refresh(); },
    onError: (e) => setMsg(errText(e)),
  });
  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: string }) => apiFetch(`/mrb-admin/people/${id}`, { method: 'PATCH', body: JSON.stringify({ action }) }),
    onSuccess: refresh, onError: (e) => setMsg(errText(e)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiFetch(`/mrb-admin/people/${id}`, { method: 'DELETE' }),
    onSuccess: refresh, onError: (e) => setMsg(errText(e)),
  });
  const assign = useMutation({
    mutationFn: ({ id, tutorIds }: { id: string; tutorIds: string[] }) => apiFetch(`/mrb-admin/learners/${id}/tutors`, { method: 'PUT', body: JSON.stringify({ tutorIds }) }),
    onSuccess: refresh, onError: (e) => setMsg(errText(e)),
  });
  const reinvite = useMutation({
    mutationFn: (p: Person) => apiFetch<any>(`/mrb-admin/people/${p.id}/invite-link`, { method: 'POST' }).then((r) => ({ p, r })),
    onSuccess: ({ p, r }) => setLastLink({ email: p.email, link: r.link, emailed: r.emailed }),
    onError: (e) => setMsg(errText(e)),
  });

  return (
    <div className="space-y-4">
      <Card className="rounded-none p-4 space-y-3">
        <div className="text-sm font-medium flex items-center gap-2"><UserPlus className="h-4 w-4" /> Add a person</div>
        <div className="grid md:grid-cols-5 gap-2">
          <label className="space-y-1 text-xs font-medium md:col-span-2">
            <span>Email</span>
            <Input value={add.email} onChange={(e) => setAdd({ ...add, email: e.target.value })} />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>First name</span>
            <Input value={add.firstName} onChange={(e) => setAdd({ ...add, firstName: e.target.value })} />
          </label>
          <label className="space-y-1 text-xs font-medium">
            <span>Last name</span>
            <Input value={add.lastName} onChange={(e) => setAdd({ ...add, lastName: e.target.value })} />
          </label>
          <select aria-label="Account role" className="border rounded-none px-2 text-sm bg-background" value={add.role} onChange={(e) => setAdd({ ...add, role: e.target.value })}>
            <option value="learner">Learner</option><option value="coach">Tutor</option>{isOwner && <><option value="mrb_admin">Administrator</option><option value="mrb_programme_lead">Programme lead (cohort access only)</option></>}
          </select>
        </div>
        <div className="flex items-center gap-3">
          <Button size="sm" className="rounded-none" disabled={!add.email || addPerson.isPending} onClick={() => addPerson.mutate()}>Add and send invitation</Button>
          {msg && <span className="text-sm text-red-600">{msg}</span>}
        </div>
        {lastLink && (
          <div className="text-sm border p-3 space-y-2">
            <div>{lastLink.emailed ? `An invitation email was sent to ${lastLink.email}.` : `No email was sent to ${lastLink.email}. Pass this link on yourself (for example by WhatsApp). It works once and expires in one hour.`}</div>
            <div className="flex gap-2 items-center"><code className="text-xs break-all">{lastLink.link}</code><CopyButton text={lastLink.link} /></div>
          </div>
        )}
      </Card>

      <div className="flex flex-wrap gap-2">
        <Input aria-label="Search people" placeholder="Search name or email" value={q} onChange={(e) => setQ(e.target.value)} className="max-w-xs" />
        <select aria-label="Filter by role" className="border rounded-none px-2 text-sm bg-background" value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="">Everyone</option><option value="learner">Learners</option><option value="coach">Tutors</option><option value="mrb_admin">Administrators</option>{isOwner && <option value="mrb_programme_lead">Programme leads</option>}
        </select>
        <select aria-label="Filter by status" className="border rounded-none px-2 text-sm bg-background" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Any status</option><option value="pending">Waiting for approval</option><option value="invited">Invited</option><option value="active">Active</option><option value="suspended">Suspended or removed</option>
        </select>
      </div>

      <Card className="rounded-none overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground"><tr><th className="p-3">Name</th><th>Role</th><th>Status</th><th>Last sign-in</th><th>Tutor</th><th className="text-right pr-3">Actions</th></tr></thead>
          <tbody>
            {isLoading && <tr><td className="p-3" colSpan={6}><Loader2 className="h-4 w-4 animate-spin" /></td></tr>}
            {isError && <tr><td className="p-3" colSpan={6}><span role="alert">Could not load People.</span> <Button size="sm" variant="outline" onClick={() => void refetch()}>Try again</Button></td></tr>}
            {!isError && !isLoading && data.length === 0 && <tr><td className="p-3 text-muted-foreground" colSpan={6}>No one matches.</td></tr>}
            {data.map((p) => (
              <tr key={p.id} className="border-t align-top">
                <td className="p-3"><div className="font-medium">{name(p)}</div><div className="text-xs text-muted-foreground">{p.email}</div></td>
                <td>{p.role === 'coach' ? 'Tutor' : p.role === 'mrb_admin' ? 'Administrator' : p.role === 'mrb_programme_lead' ? 'Programme lead' : 'Learner'}</td>
                <td><Badge variant={p.status === 'pending' ? 'default' : 'outline'}>{p.status === 'suspended' ? 'Suspended' : p.status === 'pending' ? (p.waitingForCohort ? 'Waiting for cohort start' : 'Waiting for approval') : p.status === 'invited' ? 'Invited' : 'Active'}</Badge></td>
                <td>{when(p.lastLoginAt)}</td>
                <td>
                  {p.role === 'learner' ? (
                    <select aria-label={`Tutor for ${name(p)}`} className="border rounded-none px-1 py-1 text-xs bg-background max-w-[10rem]" value="" onChange={(e) => { if (e.target.value) assign.mutate({ id: p.id, tutorIds: [e.target.value] }); }}>
                      <option value="">{p.tutors ?? 'Assign a tutor'}</option>
                      {(tutorList.data ?? []).map((t) => <option key={t.id} value={t.id}>{name(t)}</option>)}
                    </select>
                  ) : null}
                </td>
                <td className="text-right pr-3 space-x-1 whitespace-nowrap">
                  {p.status === 'pending' && !p.waitingForCohort && <Button size="sm" className="rounded-none" onClick={() => act.mutate({ id: p.id, action: 'approve' })}>Approve</Button>}
                  {(p.status === 'invited') && <Button size="sm" variant="outline" className="rounded-none" onClick={() => reinvite.mutate(p)}>New invitation link</Button>}
                  {p.status === 'suspended' && !p.waitingForCohort && <Button size="sm" variant="outline" className="rounded-none" onClick={() => act.mutate({ id: p.id, action: 'reactivate' })}>Restore</Button>}
                  {p.status !== 'suspended' && p.role !== 'mrb_admin' && (
                    <Button size="sm" variant="outline" className="rounded-none" onClick={() => { if (window.confirm(`Remove ${name(p)} from the hub? They can no longer sign in. Their work is kept and you can restore them later.`)) remove.mutate(p.id); }}>Remove</Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

// ── Learners (statistics) ───────────────────────────────────────────────────────────────────────
function LearnersTab({ onMessage }: { onMessage: (id: string, label: string) => void }) {
  const { data = [], isLoading, isError: learnersError, refetch: reloadLearners } = useQuery({ queryKey: ['mrb-learners'], queryFn: () => apiFetch<LearnerRow[]>('/mrb-admin/learners') });
  const [open, setOpen] = useState<string | null>(null);
  const detail = useQuery({ queryKey: ['mrb-learner', open], enabled: !!open, queryFn: () => apiFetch<any>(`/mrb-admin/learners/${open}`) });
  return (
    <div className="space-y-3">
      {learnersError && <p role="alert">Could not load learners. <button onClick={()=>void reloadLearners()} className="underline">Try again</button></p>}
      <p className="text-sm text-muted-foreground">Sorted with the quietest learners first. Activity means a sign-in, saved reflection or Learning Set contribution. "Submitted" counts credentials a learner has marked as handed over; review itself happens in MRB's portal.</p>
      <Card className="rounded-none overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground"><tr><th className="p-3">Learner</th><th>Last activity</th><th>Credentials</th><th>Reflections</th><th>Plan approved</th><th>Submitted</th><th>Tutor</th><th></th></tr></thead>
          <tbody>
            {isLoading && <tr><td className="p-3" colSpan={8}><Loader2 className="h-4 w-4 animate-spin" /></td></tr>}
            {data.map((l) => {
              const d = daysAgo(l.lastActivity);
              const expanded = open === l.id;
              const toggleDetails = () => setOpen(expanded ? null : l.id);
              return (
                <React.Fragment key={l.id}>
                  <tr className="border-t cursor-pointer hover:bg-muted/40" onClick={toggleDetails}>
                    <td className="p-3">
                      <button type="button" className="font-medium text-left underline-offset-4 hover:underline focus-visible:underline"
                        aria-expanded={expanded} aria-controls={expanded ? `mrb-learner-${l.id}` : undefined}
                        onClick={(event) => { event.stopPropagation(); toggleDetails(); }}>{name(l)}</button>
                      <div className="text-xs text-muted-foreground">{l.status === 'pending' ? 'Waiting for approval' : l.email}</div>
                    </td>
                    <td>{d === null ? 'Never' : d === 0 ? 'Today' : `${d} days ago`}{l.status === 'active' && (d === null || d >= 14) && <Badge variant="outline" className="ml-2">Quiet</Badge>}</td>
                    <td>{l.credentials}</td><td>{l.reflections}</td><td>{l.plansApproved}/{l.credentials}</td><td>{l.submitted + l.reviewed}</td><td>{l.tutors ?? <span className="text-muted-foreground">None</span>}</td>
                    <td className="pr-3"><Button size="sm" variant="outline" className="rounded-none" onClick={(e) => { e.stopPropagation(); onMessage(l.id, name(l)); }}>Message</Button></td>
                  </tr>
                  {expanded && (
                    <tr id={`mrb-learner-${l.id}`} className="bg-muted/30"><td colSpan={8} className="p-4">
                      {detail.isError ? <p role="alert">Could not load learner details. <button onClick={()=>void detail.refetch()} className="underline">Try again</button></p> : detail.isLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : detail.data && (
                        <div className="grid md:grid-cols-2 gap-4">
                          <div className="space-y-2">
                            <div className="text-xs font-medium text-muted-foreground">Credentials</div>
                            {detail.data.credentials.length === 0 && <div className="text-sm text-muted-foreground">Has not chosen a credential yet.</div>}
                            {detail.data.credentials.map((c: any) => (
                              <div key={c.id} className="text-sm border p-2 bg-background">
                                <div className="font-medium">{c.title}</div>
                                <div className="text-xs text-muted-foreground">Status: {c.status} · {c.reflections} reflections · gateways {c.gateways.map((g: boolean) => (g ? '✓' : '·')).join(' ')} · plan {c.planApprovedAt ? 'approved' : 'not yet approved'}</div>
                              </div>
                            ))}
                          </div>
                          <div className="space-y-2">
                            <div className="text-xs font-medium text-muted-foreground">Messages you have sent them</div>
                            {detail.data.messages.length === 0 && <div className="text-sm text-muted-foreground">None yet.</div>}
                            {detail.data.messages.map((m: any) => <div key={m.id} className="text-sm border p-2 bg-background"><div className="font-medium">{m.title}</div><div className="text-xs text-muted-foreground">{when(m.createdAt)} · {m.read ? 'Read' : 'Not read yet'}</div></div>)}
                          </div>
                        </div>
                      )}
                    </td></tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

// ── Tutors (engagement) ─────────────────────────────────────────────────────────────────────────
function TutorsTab({ onMessage }: { onMessage: (id: string, label: string) => void }) {
  const { data = [], isLoading, isError: tutorsError, refetch: reloadTutors } = useQuery({ queryKey: ['mrb-tutors'], queryFn: () => apiFetch<TutorRow[]>('/mrb-admin/tutors') });
  return (
    <div className="space-y-3">
      {tutorsError && <p role="alert">Could not load tutors. <button onClick={()=>void reloadTutors()} className="underline">Try again</button></p>}
      <p className="text-sm text-muted-foreground">These are the tutor interactions the hub records: learners assigned, learning plans approved, Learning Set posts, sign-ins, and how many of their learners have gone quiet. Calls and WhatsApp conversations outside the hub are not visible here.</p>
      <Card className="rounded-none overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground"><tr><th className="p-3">Tutor</th><th>Learners</th><th>Quiet learners</th><th>Plans approved</th><th>Plans waiting</th><th>Learning Set posts</th><th>Last sign-in</th><th></th></tr></thead>
          <tbody>
            {isLoading && <tr><td className="p-3" colSpan={8}><Loader2 className="h-4 w-4 animate-spin" /></td></tr>}
            {!isLoading && !tutorsError && data.length === 0 && <tr><td className="p-3 text-muted-foreground" colSpan={8}>No tutors yet.</td></tr>}
            {data.map((t) => (
              <tr key={t.id} className="border-t">
                <td className="p-3"><div className="font-medium">{name(t)}</div><div className="text-xs text-muted-foreground">{t.email}</div></td>
                <td>{t.learners}</td>
                <td>{t.quietLearners > 0 ? <Badge variant="outline">{t.quietLearners}</Badge> : 0}</td>
                <td>{t.plansApproved}{t.lastPlanApproved ? <span className="text-xs text-muted-foreground"> (last {when(t.lastPlanApproved)})</span> : null}</td>
                <td>{t.plansWaiting}</td>
                <td>{t.setPosts}{t.lastSetPost ? <span className="text-xs text-muted-foreground"> (last {when(t.lastSetPost)})</span> : null}</td>
                <td>{when(t.lastLoginAt)}</td>
                <td className="pr-3"><Button size="sm" variant="outline" className="rounded-none" onClick={() => onMessage(t.id, name(t))}>Message</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

// ── Messages ────────────────────────────────────────────────────────────────────────────────────
function MessagesTab({ target, clearTarget }: { target: { id: string; label: string } | null; clearTarget: () => void }) {
  const qc = useQueryClient();
  const tutors = useQuery({ queryKey: ['mrb-tutors'], queryFn: () => apiFetch<TutorRow[]>('/mrb-admin/tutors') });
  const history = useQuery({ queryKey: ['mrb-messages'], queryFn: () => apiFetch<Msg[]>('/mrb-admin/messages') });
  const emptyForm = { audience: '', kind: 'message', subject: '', body: '', link: '', targetId: '', alsoEmail: false };
  const [form, setForm] = useState(emptyForm);
  type Preview = { count: number; emailAvailable: boolean; previewKey: string; subject: string; body: string; link: string | null };
  const [preview, setPreview] = useState<(Preview & { draft: string }) | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  React.useEffect(() => { if (target) setForm((f) => ({ ...f, audience: 'one', targetId: target.id })); }, [target]);
  const needsTarget = form.audience === 'one' || form.audience === 'tutees_of';
  const draft = JSON.stringify({ ...form, link: form.link || undefined, targetId: form.targetId || undefined });
  const currentPreview = preview?.draft === draft ? preview : null;
  const requestPreview = useMutation({
    mutationFn: async (snapshot: string) => ({
      ...await apiFetch<Preview>('/mrb-admin/messages/preview', { method: 'POST', body: snapshot }), draft: snapshot,
    }),
    onSuccess: (r) => { setErr(null); setResult(null); setPreview(r); },
    onError: (e) => { setPreview(null); setResult(null); setErr(errText(e)); },
  });
  const send = useMutation({
    mutationFn: ({ snapshot, previewKey }: { snapshot: string; previewKey: string }) =>
      apiFetch<{ sent: number; emailed: number }>('/mrb-admin/messages', { method: 'POST', body: JSON.stringify({ ...JSON.parse(snapshot), previewKey }) }),
    onSuccess: (r) => { setPreview(null); setErr(null); setResult('Sent in the Hub to ' + r.sent + (r.sent === 1 ? ' person' : ' people') + (form.alsoEmail ? '. Email delivered to ' + r.emailed + ' of ' + r.sent + '.' : '.')); setForm(emptyForm); clearTarget(); qc.invalidateQueries({ queryKey: ['mrb-messages'] }); },
    onError: (e) => { setPreview(null); setResult(null); setErr(errText(e)); },
  });
  const kinds = useMemo(() => [['message', 'Message'], ['nudge', 'Nudge'], ['redirect', 'Redirect']], []);
  const redirects = [['', 'No link'], ['/practice', 'Their credentials'], ['/practice/sets', 'Learning Sets']];
  return (
    <div className="grid lg:grid-cols-2 gap-4">
      <Card className="rounded-none p-4 space-y-3">
        <div className="text-sm font-medium flex items-center gap-2"><Send className="h-4 w-4" /> Send a message</div>
        <div className="flex gap-2">
          {kinds.map(([k, l]) => <Button key={k} size="sm" variant={form.kind === k ? 'default' : 'outline'} className="rounded-none" onClick={() => setForm({ ...form, kind: k, ...(k === 'nudge' ? { subject: form.subject || 'Checking in', body: form.body || 'We have not seen you in the hub for a while. Even a few lines of reflection on something from your work this week would help. Come back when you can.' } : {}) })}>{l}</Button>)}
        </div>
        <label className="text-xs text-muted-foreground block">Who is it for
          <select className="mt-1 w-full border rounded-none px-2 py-2 text-sm bg-background text-foreground" value={form.audience} onChange={(e) => setForm({ ...form, audience: e.target.value, targetId: e.target.value === 'one' ? target?.id ?? '' : '' })}>
            <option value="" disabled>Choose an audience</option>
            {Object.entries(AUDIENCE_LABEL).filter(([key]) => key !== 'all_learners').map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </label>
        {form.audience === 'one' && <p className="text-sm">{target ? <>To <b>{target.label}</b></> : <span className="text-muted-foreground">Use the Message button on the Learners or Tutors tab to choose a person.</span>}</p>}
        {form.audience === 'tutees_of' && (
          <label className="text-xs text-muted-foreground block">Choose a tutor
            <select className="mt-1 w-full border rounded-none px-2 py-2 text-sm bg-background text-foreground" value={form.targetId} onChange={(e) => setForm({ ...form, targetId: e.target.value })}>
              <option value="">Select a tutor</option>
              {(tutors.data ?? []).map((t) => <option key={t.id} value={t.id}>{name(t)}</option>)}
            </select>
          </label>
        )}
        <label className="text-xs text-muted-foreground block">Subject<Input value={form.subject} maxLength={140} onChange={(e) => setForm({ ...form, subject: e.target.value })} /></label>
        <label className="text-xs text-muted-foreground block">Message<Textarea rows={5} maxLength={4000} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} /></label>
        <label className="text-xs text-muted-foreground block">Send them to (optional)
          <select className="mt-1 w-full border rounded-none px-2 py-2 text-sm bg-background text-foreground" value={form.link} onChange={(e) => setForm({ ...form, link: e.target.value, kind: e.target.value ? 'redirect' : form.kind })}>
            {redirects.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        <label className="text-sm flex items-center gap-2"><input type="checkbox" checked={form.alsoEmail} onChange={(e) => setForm({ ...form, alsoEmail: e.target.checked })} /> Also send by email</label>
        <Button size="sm" variant="outline" disabled={send.isPending || requestPreview.isPending || !form.audience || !form.subject.trim() || !form.body.trim() || (needsTarget && !form.targetId)} onClick={() => { setPreview(null); requestPreview.mutate(draft); }}>
          {requestPreview.isPending ? 'Checking recipients…' : 'Preview message'}
        </Button>
        {currentPreview && (
          <section aria-label="Message preview" aria-live="polite" className="border p-3 space-y-2">
            <h3 className="font-medium">Review before sending</h3>
            <p className="text-sm">{AUDIENCE_LABEL[form.audience]} · {currentPreview.count} {currentPreview.count === 1 ? 'recipient' : 'recipients'}</p>
            <p className="text-sm">{!form.alsoEmail ? 'Hub only.' : currentPreview.emailAvailable ? 'Hub and email.' : 'Email is unavailable. Turn off “Also send by email” and preview again.'}</p>
            <p className="text-sm font-medium">{currentPreview.subject}</p>
            <p className="text-sm whitespace-pre-wrap break-words">{currentPreview.body}</p>
            {currentPreview.link && <p className="text-sm">Includes the link: {currentPreview.link}</p>}
            {currentPreview.count === 0 && <p className="text-sm">No active people match this audience.</p>}
            <Button size="sm" disabled={send.isPending || currentPreview.count === 0 || (form.alsoEmail && !currentPreview.emailAvailable)} onClick={() => send.mutate({ snapshot: draft, previewKey: currentPreview.previewKey })}>
              {send.isPending ? 'Sending…' : 'Confirm and send'}
            </Button>
          </section>
        )}
        {result && <p role="status" className="text-sm text-green-700">{result}</p>}
        {err && <p role="alert" className="text-sm text-red-600">{err}</p>}
      </Card>
      <Card className="rounded-none p-4 space-y-2 max-h-[34rem] overflow-y-auto">
        <div className="text-sm font-medium">Sent</div>
        {(history.data ?? []).length === 0 && <div className="text-sm text-muted-foreground">Nothing sent yet.</div>}
        {(history.data ?? []).map((m) => (
          <div key={m.id} className="border p-2 text-sm">
            <div className="font-medium">{m.subject} <Badge variant="outline" className="ml-1">{m.kind}</Badge></div>
            <div className="text-xs text-muted-foreground">{when(m.createdAt)} · {AUDIENCE_LABEL[m.audience] ?? m.audience} · {m.recipients} {m.recipients === 1 ? 'person' : 'people'}{m.emailed ? ' · ' + m.emailed + ' emailed' : ''} · by {m.sender}</div>
            <div className="mt-1 whitespace-pre-wrap">{m.body}</div>
          </div>
        ))}
      </Card>
    </div>
  );
}

// ── Join links ──────────────────────────────────────────────────────────────────────────────────
function JoinLinksTab() {
  const qc = useQueryClient();
  const { data = [] } = useQuery({ queryKey: ['mrb-join'], queryFn: () => apiFetch<JoinLink[]>('/mrb-admin/join-links') });
  const [label, setLabel] = useState('');
  const [role, setRole] = useState('learner');
  const [approval, setApproval] = useState(true);
  const refresh = () => qc.invalidateQueries({ queryKey: ['mrb-join'] });
  const create = useMutation({ mutationFn: () => apiFetch('/mrb-admin/join-links', { method: 'POST', body: JSON.stringify({ label, role, requiresApproval: approval }) }), onSuccess: () => { setLabel(''); refresh(); } });
  const patch = useMutation({ mutationFn: ({ code, body }: { code: string; body: object }) => apiFetch(`/mrb-admin/join-links/${code}`, { method: 'PATCH', body: JSON.stringify(body) }), onSuccess: refresh });
  return (
    <div className="space-y-4">
      <Card className="rounded-none p-4 space-y-3">
        <div className="text-sm font-medium flex items-center gap-2"><Link2 className="h-4 w-4" /> New join link</div>
        <p className="text-sm text-muted-foreground">Share a link, for example on WhatsApp, and people sign themselves up. With approval on, people wait for access. For a cohort, prepare its roster first and let the assigned programme lead start it. Do not approve pilot learners individually.</p>
        <div className="flex flex-wrap gap-2 items-center">
          <Input aria-label="Join link name" placeholder="Label, for example Pilot cohort 2" value={label} onChange={(e) => setLabel(e.target.value)} className="max-w-xs" />
          <select aria-label="Join link role" className="border rounded-none px-2 py-2 text-sm bg-background" value={role} onChange={(e) => setRole(e.target.value)}><option value="learner">For learners</option><option value="coach">For tutors</option></select>
          <label className="text-sm flex items-center gap-2"><input type="checkbox" checked={approval} onChange={(e) => setApproval(e.target.checked)} /> I approve each person</label>
          <Button size="sm" className="rounded-none" disabled={create.isPending} onClick={() => create.mutate()}>Create link</Button>
          {!approval && <p role="status" className="text-sm text-amber-700">Anyone holding this link could sign in immediately. Do not use it for a closed cohort.</p>}
          {(create.error || patch.error) && <p role="alert" className="text-sm text-red-600">{errText(create.error || patch.error)}</p>}
        </div>
      </Card>
      <Card className="rounded-none overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground"><tr><th className="p-3">Link</th><th>For</th><th>Approval</th><th>Sign-ups</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {data.length === 0 && <tr><td className="p-3 text-muted-foreground" colSpan={6}>No links yet.</td></tr>}
            {data.map((l) => (
              <tr key={l.code} className="border-t">
                <td className="p-3"><div className="font-medium">{l.label ?? l.code}</div><code className="text-xs break-all">{l.url}</code></td>
                <td>{l.role === 'coach' ? 'Tutors' : 'Learners'}</td>
                <td>{l.requiresApproval ? 'Required' : 'Not required'}</td>
                <td>{l.uses}</td>
                <td><Badge variant="outline">{l.active ? 'Open' : 'Closed'}</Badge></td>
                <td className="pr-3 text-right space-x-1 whitespace-nowrap">
                  <CopyButton text={l.url} />
                  <Button size="sm" variant="outline" className="rounded-none" onClick={() => patch.mutate({ code: l.code, body: { active: !l.active } })}>{l.active ? 'Close' : 'Reopen'}</Button>
                  <Button size="sm" variant="outline" className="rounded-none" onClick={() => patch.mutate({ code: l.code, body: { requiresApproval: !l.requiresApproval } })}>{l.requiresApproval ? 'Stop requiring approval' : 'Require approval'}</Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

// ── Settings ────────────────────────────────────────────────────────────────────────────────────
function SettingsTab() {
  const owner=useSession().user?.role === "super_admin";
  const qc = useQueryClient();
  const { data, error, refetch } = useQuery({ queryKey: ['mrb-settings'], queryFn: () => apiFetch<Settings>('/mrb-admin/settings') });
  const save = useMutation({ mutationFn: (body: object) => apiFetch<Settings>('/mrb-admin/settings', { method: 'PUT', body: JSON.stringify(body) }), onSuccess: (r) => qc.setQueryData(['mrb-settings'], r) });
  if (error) return <p role="alert">Could not load settings. <button className="underline" onClick={()=>void refetch()}>Try again</button></p>;
  if (!data) return <Loader2 className="h-5 w-5 animate-spin" />;
  return (
    <Card className="rounded-none p-4 space-y-4 max-w-2xl">
      <div>
        <div className="text-sm font-medium">Gradebook</div>
        <p className="text-sm text-muted-foreground mt-1">{owner ? "Hub configuration is managed by Synops. MRB’s own portal controls formal credential decisions." : "Read-only settings. Synops controls Hub configuration; MRB controls formal review in its own portal."}</p>
      </div>
      <label className="text-sm flex items-center gap-2"><input type="checkbox" disabled={!owner || save.isPending} checked={data.gradebookEnabled} onChange={(e) => save.mutate({ gradebookEnabled: e.target.checked })} /> Gradebook is {data.gradebookEnabled ? 'on' : 'off'}</label>
      <div className="space-y-1">
        <div className="text-xs text-muted-foreground">How outcomes are recorded</div>
        <div className="flex flex-wrap gap-2">
          {data.gradingModes.map((m) => <Button key={m} disabled={!owner || save.isPending} size="sm" variant={data.gradingMode === m ? 'default' : 'outline'} className="rounded-none" onClick={() => save.mutate({ gradingMode: m })}>{GRADING_LABEL[m] ?? m}</Button>)}
        </div>
      </div>
      {save.error && <p role="alert">{errText(save.error)}</p>}
      <p className="text-xs text-muted-foreground">These settings do not grade any learner reflection or determine MRB credential outcomes.</p>
    </Card>
  );
}

// ── View as (platform owner only) ───────────────────────────────────────────────────────────────
function ViewAsPanel() {
  const { data } = useQuery({ queryKey: ['mrb-viewas'], queryFn: () => apiFetch<Record<string, { id: string; email: string; firstName: string | null; lastName: string | null }[]>>('/mrb-admin/view-as/options') });
  const [err, setErr] = useState<string | null>(null);
  const go = useMutation({
    mutationFn: (id: string) => apiFetch('/mrb-admin/view-as/' + id, { method: 'POST' }),
    onSuccess: () => { window.location.href = '/'; },
    onError: (e) => setErr(errText(e)),
  });
  const groups: [string, string][] = [['mrb_admin', 'MRB administrator'], ['coach', 'Tutor'], ['learner', 'Learner']];
  return (
    <Card className="rounded-none p-4 space-y-3">
      <div className="text-sm font-medium">View the hub as someone else</div>
      <p className="text-sm text-muted-foreground">You see exactly what that person sees. Your own session is kept safe, a banner shows who you are viewing as, the view ends after one hour, and the visit is recorded in the audit log. Passwords cannot be changed while viewing.</p>
      <div className="grid md:grid-cols-3 gap-3">
        {groups.map(([role, label]) => {
          const list = data?.[role] ?? [];
          return (
            <label key={role} className="text-xs text-muted-foreground block">{label}
              <select className="mt-1 w-full border rounded-none px-2 py-2 text-sm bg-background text-foreground" value="" disabled={go.isPending || list.length === 0} onChange={(e) => { if (e.target.value) go.mutate(e.target.value); }}>
                <option value="">{list.length === 0 ? `No active ${label.toLowerCase()} accounts yet` : `View as a ${label.toLowerCase()}...`}</option>
                {list.map((p) => <option key={p.id} value={p.id}>{name({ ...p, firstName: p.firstName, lastName: p.lastName })}</option>)}
              </select>
            </label>
          );
        })}
      </div>
      {err && <p className="text-sm text-red-600">{err}</p>}
    </Card>
  );
}

export function MrbAdmin() {
  const { user } = useSession();
  const [tab, setTab] = useState('overview');
  const [target, setTarget] = useState<{ id: string; label: string } | null>(null);
  const message = (id: string, label: string) => { setTarget({ id, label }); setTab('messages'); };
  return (
    <div className="p-4 md:p-8 space-y-4 max-w-7xl">
      <div>
        <div className="ed-overline text-muted-foreground">The Manchester Review Board</div>
        <h1 className="text-2xl font-semibold">Hub administration</h1>
      </div>
      {user?.role === 'super_admin' && <>
        <div className="flex flex-wrap gap-4"><Link to="/cohort-start" className="text-sm underline">Prepare a cohort</Link><Link to="/practice/sets" className="text-sm underline">Manage learning sets</Link></div>
        <ViewAsPanel />
      </>}
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="flex-wrap h-auto">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="people">People</TabsTrigger>
          <TabsTrigger value="learners">Learners</TabsTrigger>
          <TabsTrigger value="tutors">Tutors</TabsTrigger>
          <TabsTrigger value="messages">Messages</TabsTrigger>
          <TabsTrigger value="join">Join links</TabsTrigger>
          <TabsTrigger value="settings">Settings</TabsTrigger>
        </TabsList>
        <div className="mt-4">
          <TabsContent value="overview"><OverviewTab go={setTab} /></TabsContent>
          <TabsContent value="people"><PeopleTab /></TabsContent>
          <TabsContent value="learners"><LearnersTab onMessage={message} /></TabsContent>
          <TabsContent value="tutors"><TutorsTab onMessage={message} /></TabsContent>
          <TabsContent value="messages"><MessagesTab target={target} clearTarget={() => setTarget(null)} /></TabsContent>
          <TabsContent value="join"><JoinLinksTab /></TabsContent>
          <TabsContent value="settings"><SettingsTab /></TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
