import React, { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useSession } from "@/context/SessionContext";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { isMrbHub } from "@/lib/hub";
import { formatMrbDate } from "@/lib/mrbDates";

type LearnerCheckin = {
  phase: "before" | "after" | null;
  questions?: string[];
  options?: string[];
  beforeSaved?: boolean;
  afterSaved?: boolean;
  closed?: boolean;
};
export function MrbLeadershipCheckin() {
  const { user } = useSession();
  const query = useQuery({
    queryKey: ["mrb-leadership-checkin",user?.id],
    queryFn:()=>apiFetch<LearnerCheckin>("/mrb-admin/checkin/me"),
    enabled: isMrbHub && user?.role === "learner" && !user.impersonating,
    retry:false,
  });
  if (!isMrbHub || user?.role !== "learner") return null;
  if (user.impersonating) return <p className="text-sm" role="status">Leadership check-ins are private and only available when the learner signs in themselves.</p>;
  if (query.isError) return <p className="text-sm" role="status">Optional leadership check-in unavailable right now. <button className="underline" onClick={()=>void query.refetch()}>Try again</button>. You can continue your practice.</p>;
  if (query.data?.phase) return <CheckinForm key={user.id + query.data.phase} data={query.data} onSaved={()=>void query.refetch()}/>;
  if (query.data?.afterSaved) return <p role="status" className="text-sm">Your end-of-programme leadership check-in is saved.</p>;
  if (query.data?.closed) return <p role="status" className="text-sm">This programme’s optional leadership check-ins have closed.</p>;
  if (query.data?.beforeSaved) return <p role="status" className="text-sm">Your starting leadership check-in is saved. The next one will appear at the end of the programme.</p>;
  return null;
}
function CheckinForm({data,onSaved}:{data:LearnerCheckin,onSaved:()=>void}) {
  const [show,setShow]=useState(false);
  const [answers,setAnswers]=useState<Record<number,string>>({});
  const [reflection,setReflection]=useState("");
  const [saved,setSaved]=useState(false);
  const submit=useMutation({
    mutationFn:()=>apiFetch("/mrb-admin/checkin/me/"+data.phase,{
      method:"POST",body:JSON.stringify({answers:(data.questions||[]).map((_,i)=>Number(answers[i])),
        ...(data.phase==="after" && reflection.trim() ? {reflection} : {})})
    }),
    onSuccess:()=>{setSaved(true);onSaved();}
  });
  const questions=data.questions||[];
  const ready=questions.length===4 && questions.every((_,i)=>answers[i]!==undefined && answers[i]!=="");
  function handleSubmit(e:FormEvent){e.preventDefault();if(ready&&!submit.isPending) submit.mutate();}
  if(saved)return <p role="status">Your leadership check-in is saved. You can continue your practice.</p>;
  return <section aria-labelledby="leadership-checkin-title" className="space-y-3 rounded-md border p-4">
    <h2 id="leadership-checkin-title" className="text-lg font-semibold">{data.phase==="before"?"Before you begin: leadership check-in":"End-of-programme leadership check-in"}</h2>
    <p className="text-sm">About 2 minutes. Help us understand how the programme supports your development. This is optional and is not a test or part of your credential assessment.</p>
    <p className="text-sm">Your individual responses stay private. Programme leads see only one combined report after the end check-in closes, if enough learners completed both.</p>
    {!show?<Button variant="outline" onClick={()=>setShow(true)}>Start check-in</Button>:
      <form className="space-y-4" onSubmit={handleSubmit}>
        <p className="font-medium">In the past four weeks, how often did you do the following?</p>
        {questions.map((q,i)=><label key={i} className="block space-y-1">
          <span className="block font-medium">{i+1}. {q}</span>
          <select className="block w-full rounded-md border bg-background p-2" value={answers[i]??""}
            onChange={e=>setAnswers(prev=>({...prev,[i]:e.target.value}))} required>
            <option value="">Choose a response</option>
            {data.options?.map((label,n)=><option value={n} key={n}>{label}</option>)}
          </select>
        </label>)}
        {data.phase==="after"&&<label className="block space-y-1">
          <span className="font-medium">What have you changed in your professional practice? (Optional)</span>
          <span className="block text-sm">One short sentence is enough. Do not include names, patient, client or other identifying details.</span>
          <textarea className="block w-full rounded-md border bg-background p-2" rows={3} maxLength={500}
            value={reflection} onChange={e=>setReflection(e.target.value)} />
        </label>}
        {submit.error&&<p role="alert">{submit.error.message} Your answers are still on this screen. Please try again.</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={!ready||submit.isPending}>{submit.isPending?"Saving…":"Save check-in"}</Button>
          <Button type="button" variant="outline" disabled={submit.isPending} onClick={()=>setShow(false)}>Not now</Button>
        </div>
      </form>}
  </section>;
}
type Summary={suppressed:boolean;
  questions:Array<{label:string;suppressed:boolean;matched?:number;beforeOften?:number;afterOften?:number}>};
type CohortCheckinData={owner:boolean;endOpensAt:string|null;reportAt:string|null;summary:Summary|null};
export function MrbCohortCheckin({id,started}:{id:string;started:boolean}) {
  const {user}=useSession();
  const [endDate,setEndDate]=useState("");
  const selectedDateId=useId();
  const [notice,setNotice]=useState("");
  const route="/mrb-admin/checkin/cohorts/"+encodeURIComponent(id);
  const data=useQuery({queryKey:["mrb-cohort-checkin",user?.id,id],queryFn:()=>apiFetch<CohortCheckinData>(route),retry:false});
  const save=useMutation({
    mutationFn:()=>apiFetch(route,{method:"PUT",body:JSON.stringify({endDate})}),
    onSuccess:()=>{setNotice("Leadership check-ins configured.");void data.refetch()}
  });
  if(data.isLoading)return <p className="text-sm" role="status">Loading evaluations…</p>;
  if(data.error)return <p className="text-sm" role="alert">Could not load leadership check-ins. <button className="underline" onClick={()=>void data.refetch()}>Try again</button></p>;
  if(!data.data)return null;
  const {owner,endOpensAt,reportAt,summary}=data.data;
  if(!owner&&!endOpensAt)return null;
  return <div className="border-t pt-3 space-y-2 text-sm">
    <h3 className="font-semibold">Leadership check-ins</h3>
    {endOpensAt && <p>End check-in opens on {formatMrbDate(endOpensAt, true)} (UTC) and is available for 14 days.</p>}
    {owner&&!started&&<form className="space-y-2" onSubmit={e=>{e.preventDefault();if(endDate)save.mutate()}}>
      <p>Optional evaluation. Set the end date before starting this cohort. Learners can skip without losing access.</p>
      <label className="block">End check-in opens on (UTC)
        <input type="date" lang="en-GB" aria-describedby={selectedDateId} className="block rounded border p-2 bg-background" required value={endDate} min={new Date(Date.now()+86400000).toISOString().slice(0,10)} onChange={e=>setEndDate(e.target.value)}/>
      </label>
      <p id={selectedDateId} className="text-sm text-muted-foreground">{endDate ? `Selected: ${formatMrbDate(endDate, true)} (UTC)` : "Choose the date in the calendar."}</p>
      <Button type="submit" variant="outline" disabled={save.isPending||!endDate}>Save check-in date</Button>
      {save.error&&<p role="alert">{save.error.message}</p>}
      {notice&&<p role="status">{notice}</p>}
    </form>}
    {started&&!endOpensAt&&<p>Check-ins were not enabled for this cohort.</p>}
    {started&&reportAt&&!summary&&<p>Combined results will only be available after {formatMrbDate(reportAt, true)} (UTC), if enough learners complete both check-ins.</p>}
    {summary?.suppressed&&<p>Not enough paired responses to report safely (minimum 10).</p>}
    {summary&&!summary.suppressed&&<div className="space-y-2">
      <p>Self-reported behaviour, not evidence of causation or a credential grade. Comparison uses only learners who answered both, excluding “No opportunity”. Percentages are rounded.</p>
      {summary.questions.map(q=><div key={q.label} className="rounded border p-2">
        <p className="font-medium">{q.label}</p>{q.suppressed?<p>Not enough paired responses to report privately.</p>:<p>Often or consistently: {q.beforeOften}% before · {q.afterOften}% after ({q.matched} pairs)</p>}
      </div>)}
    </div>}
  </div>;
}
