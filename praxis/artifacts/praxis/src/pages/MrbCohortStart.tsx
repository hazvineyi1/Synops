import { useState, type FormEvent } from 'react';
import { Link } from 'wouter';
import { useMutation, useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { useSession } from '@/context/SessionContext';
import { Button } from '@/components/ui/button';
import { isMrbHub } from '@/lib/hub';
import { MrbCohortCheckin } from '@/components/MrbLeadershipCheckin';

type Cohort = { id: string; label: string; startedAt: string | null; learnerCount: number };
type CohortData = { owner: boolean; cohorts: Cohort[] };

export function MrbCohortStart() {
  const { user, signOut } = useSession();
  const [label, setLabel] = useState('');
  const [leadEmail, setLeadEmail] = useState('');
  const [emails, setEmails] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const data = useQuery({
    queryKey: ['mrb-cohort-start', user?.id],
    queryFn: () => apiFetch<CohortData>('/mrb-admin/cohort-start'),
    enabled: isMrbHub && !!user,
    retry: false,
  });
  const prepare = useMutation({
    mutationFn: () => apiFetch('/mrb-admin/cohort-start', { method: 'POST', body: JSON.stringify({ label, leadEmail, emails: emails.split(/[\n,;]+/) }) }),
    onSuccess: () => {
      setLabel(''); setLeadEmail(''); setEmails(''); setNotice('Cohort prepared. Learners are still waiting.');
      void data.refetch();
    },
  });
  const start = useMutation({
    mutationFn: (id: string) => apiFetch('/mrb-admin/cohort-start/' + encodeURIComponent(id), { method: 'POST', body: '{}' }),
    onSuccess: () => { setSelected(null); setNotice('Cohort started. Learners on this roster can now sign in.'); void data.refetch(); },
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiFetch('/mrb-admin/cohort-start/' + encodeURIComponent(id), { method: 'DELETE' }),
    onSuccess: () => { setSelected(null); setNotice('Prepared roster removed. No learner access changed.'); void data.refetch(); },
  });
  if (!isMrbHub) return <p>Not available.</p>;
  const owner = data.data?.owner;
  const busy = prepare.isPending || start.isPending || remove.isPending;
  const failure = prepare.error || start.error || remove.error;
  function prepareRoster(e: FormEvent) {
    e.preventDefault();
    setNotice('');
    prepare.mutate();
  }
  return <main className="mx-auto max-w-2xl space-y-5 px-4 py-8">
    <div className="flex flex-wrap items-center justify-between gap-3"><h1 className="text-2xl font-semibold">Cohort start</h1>{user?.role === 'mrb_programme_lead' && <Button variant="outline" onClick={() => void signOut()}>Sign out</Button>}</div>
    {owner && <Link to="/mrb-admin" className="underline">Back to Hub administration</Link>}
    {data.isLoading && <p role="status">Loading cohorts…</p>}
    {data.isError && <div><p role="alert">{data.error.message}</p><Button variant="outline" onClick={() => void data.refetch()}>Try again</Button></div>}
    {notice && <p role="status">{notice}</p>}
    {failure && <p role="alert">{failure.message}</p>}
    {owner && <form className="space-y-3 rounded-md border p-4" onSubmit={prepareRoster}>
      <h2 className="font-semibold">Prepare a cohort</h2>
      <p className="text-sm">Use a separate active Programme lead account, created through People. Add only learners who have signed up and are waiting for approval. Preparing the roster does not open access.</p>
      <label className="block">Cohort name
        <input className="block w-full rounded border p-2" value={label} onChange={e => setLabel(e.target.value)} maxLength={120} required />
      </label>
      <label className="block">Lead’s Hub email
        <input className="block w-full rounded border p-2" type="email" value={leadEmail} onChange={e => setLeadEmail(e.target.value)} required />
      </label>
      <label className="block">Learner emails, one per line
        <textarea className="block w-full rounded border p-2" rows={5} value={emails} onChange={e => setEmails(e.target.value)} required />
      </label>
      <Button type="submit" disabled={busy}>Prepare cohort</Button>
    </form>}
    {data.isSuccess && !data.data.cohorts.length && (owner ? <p>No cohorts are prepared yet.</p> : <section className="space-y-3 rounded-md border p-4">
      <h2 className="font-semibold">Programme lead preview</h2>
      <p>No cohorts have been assigned to your programme yet. Synops will prepare the roster before you can start the cohort.</p>
      <Button disabled>Start this cohort</Button>
      <p className="text-sm">No learner access has been opened. Hub maintenance and configuration remain with Synops.</p>
    </section>)}
    {data.data?.cohorts.map(c => <section className="space-y-3 rounded-md border p-4" key={c.id}>
      <h2 className="font-semibold">{c.label}</h2>
      <p>{c.learnerCount} {c.learnerCount === 1 ? 'learner' : 'learners'} · {c.startedAt ? 'Started' : 'Ready to start'}</p>
      {!c.startedAt && selected !== c.id && <Button variant={owner ? 'outline' : 'default'} disabled={busy}
        onClick={() => { start.reset(); remove.reset(); setNotice(''); setSelected(c.id); }}>{owner ? 'Remove prepared roster' : 'Start this cohort'}</Button>}
      {!c.startedAt && selected === c.id && <div className="space-y-3">
        <p role="status">{owner
          ? `Remove the prepared roster for ${c.label}? Learners will stay pending.`
          : `Open access for the ${c.learnerCount} learners on ${c.label}’s roster? No other cohort or Hub content will change.`}</p>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={() => owner ? remove.mutate(c.id) : start.mutate(c.id)}>{owner ? 'Confirm removal' : 'Confirm start'}</Button>
          <Button variant="outline" disabled={busy} onClick={() => setSelected(null)}>Cancel</Button>
        </div>
      </div>}
      <MrbCohortCheckin id={c.id} started={!!c.startedAt} />
    </section>)}
  </main>;
}
