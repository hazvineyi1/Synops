import React, { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";

interface JoinInfo { role: string; label: string | null; requiresApproval: boolean }

/**
 * MRB hub join page (reached from a link an MRB administrator shares, for example on WhatsApp).
 * A learner or tutor signs themselves up. If the link requires approval they see a waiting message and
 * cannot sign in until an administrator approves them; otherwise they are signed in straight away.
 */
export function MrbJoin({ params }: { params: { code: string } }) {
  const { code } = params;
  const [info, setInfo] = useState<JoinInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState({ firstName: "", lastName: "", email: "", password: "", confirm: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    apiFetch<JoinInfo>(`/mrb-admin/join/${code}`).then(setInfo).catch((e) => setLoadError(e instanceof Error ? e.message : "This link is not valid."));
  }, [code]);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (form.password.length < 10) { setError("Choose a password of at least 10 characters."); return; }
    if (form.password !== form.confirm) { setError("The two passwords do not match."); return; }
    setBusy(true);
    try {
      const r = await apiFetch<{ pending: boolean }>(`/mrb-admin/join/${code}`, {
        method: "POST",
        body: JSON.stringify({ firstName: form.firstName, lastName: form.lastName, email: form.email, password: form.password }),
      });
      if (r.pending) { setWaiting(true); setBusy(false); return; }
      window.location.assign("/");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not complete sign-up.");
      setBusy(false);
    }
  };

  const shell = (children: React.ReactNode) => (
    <div className="min-h-[100dvh] flex items-center justify-center bg-[#353535] px-4 py-10">
      <div className="w-full max-w-md rounded-md bg-white p-6 shadow-xl">{children}</div>
    </div>
  );

  if (loadError) return shell(<><h1 className="text-lg font-semibold text-slate-900">Link not valid</h1><p className="mt-2 text-sm text-slate-600">{loadError}</p><a href="/sign-in" className="mt-4 inline-block text-sm font-medium underline">Go to sign in</a></>);
  if (waiting) return shell(<><h1 className="text-lg font-semibold text-slate-900">Thank you</h1><p className="mt-2 text-sm text-slate-600">Your sign-up has been received. Wait for confirmation that access is open, then sign in with the email and password you just chose.</p></>);
  if (!info) return shell(<><h1 className="text-lg font-semibold text-slate-900">Checking your invitation</h1><p role="status" className="mt-2 text-sm text-slate-600">Please wait while we check your sign-up link.</p></>);

  const input = "h-10 w-full rounded-md border border-slate-300 px-3 text-sm";
  return shell(
    <>
      <div className="text-xs font-medium uppercase tracking-wide text-slate-500">The Manchester Review Board</div>
      <h1 className="mt-1 text-xl font-bold text-slate-900">{info?.label ?? "Join the hub"}</h1>
      <p className="text-sm text-slate-600 mt-1">{info?.role === "coach" ? "Sign up as a tutor." : "Sign up as a learner."}{info?.requiresApproval ? " An administrator approves each sign-up." : ""}</p>
      <form onSubmit={onSubmit} className="mt-4 space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-sm font-medium">First name<input autoComplete="given-name" className={input} value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} /></label>
          <label className="block text-sm font-medium">Last name<input autoComplete="family-name" className={input} value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} /></label>
        </div>
        <label className="block text-sm font-medium">Email address<input autoComplete="email" className={input} type="email" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
        <label className="block text-sm font-medium" htmlFor="join-password">Create a password</label>
        <p id="join-password-hint" className="text-xs text-slate-600">At least 10 characters.</p>
        <input id="join-password" aria-describedby="join-password-hint" autoComplete="new-password" minLength={10} maxLength={200} className={input} type={visible ? "text" : "password"} required value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        <label className="block text-sm font-medium">Confirm password<input autoComplete="new-password" minLength={10} maxLength={200} className={input} type={visible ? "text" : "password"} required value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} /></label>
        <button type="button" aria-pressed={visible} onClick={() => setVisible(!visible)} className="text-sm text-slate-700 underline">{visible ? "Hide passwords" : "Show passwords"}</button>
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <button type="submit" disabled={busy || !info} className="h-10 w-full rounded-md bg-[#353535] text-sm font-semibold text-white disabled:opacity-60">{busy ? "Signing up…" : "Sign up"}</button>
      </form>
      <p className="mt-4 text-center text-xs text-slate-500">Already have an account? <a href="/sign-in" className="font-medium underline">Sign in</a></p>
    </>
  );
}
