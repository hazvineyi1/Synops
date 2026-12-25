import React, { useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { API } from "@/lib/api";

export function ResetPasswordPage() {
  const search = useSearch();
  const token = new URLSearchParams(search).get("token") ?? "";
  const [, setLocation] = useLocation();

  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [canSignIn, setCanSignIn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState(false);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password !== confirm) {
      setError("The two passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`${API}/auth/reset-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((body as { error?: string }).error ?? "Could not reset password.");
      setCanSignIn((body as { canSignIn?: boolean }).canSignIn !== false);
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reset password.");
    } finally {
      setBusy(false);
    }
  };

  if (!token) {
    return (
      <div className="min-h-[100dvh] flex items-center justify-center bg-slate-950 px-4">
        <div className="w-full max-w-sm text-center">
          <h1 className="text-xl font-bold text-white mb-2">Invalid reset link</h1>
          <p className="text-sm text-slate-400 mb-6">
            This link is missing its token. Request a new one.
          </p>
          <Link href="/forgot-password" className="text-sm text-indigo-400 hover:text-indigo-300">
            Request a new link
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-[100dvh] flex items-center justify-center bg-slate-950 px-4">
      <div className="w-full max-w-sm">
        <h1 className="text-2xl font-bold text-white mb-1">Set a new password</h1>

        {done ? (
          <>
            <p className="text-sm text-slate-400 my-6">
              Your password has been updated and every other session was signed out. {!canSignIn && "Your account still needs approval or reactivation; contact your programme administrator if needed."}
            </p>
            <button
              onClick={() => setLocation("/sign-in")}
              className="w-full rounded-lg bg-indigo-600 px-4 py-2.5 font-medium text-white hover:bg-indigo-500"
            >
              Go to sign in
            </button>
          </>
        ) : (
          <form onSubmit={onSubmit} className="space-y-4 mt-6">
            <div>
              <label htmlFor="new-password" className="block text-sm font-medium text-slate-300 mb-1.5">New password</label>
              <input
                id="new-password"
                type={visible ? "text" : "password"}
                required
                minLength={10} maxLength={200}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-white focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
              />
              <p className="mt-1 text-xs text-slate-500">At least 10 characters; avoid common or easy-to-guess passwords.</p>
            </div>
            <div>
              <label htmlFor="confirm-password" className="block text-sm font-medium text-slate-300 mb-1.5">
                Confirm password
              </label>
              <input
                id="confirm-password"
                type={visible ? "text" : "password"}
                required
                minLength={10} maxLength={200}
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-white focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
              />
            </div>

            <button type="button" aria-pressed={visible} onClick={() => setVisible(!visible)} className="text-sm text-indigo-300 underline">{visible ? "Hide passwords" : "Show passwords"}</button>
            {error && (
              <div
                role="alert"
                className="rounded-lg border border-red-900 bg-red-950/50 px-3 py-2 text-sm text-red-300"
              >
                {error}
                <p className="mt-2">If your invitation or reset link is expired, select <Link href="/forgot-password" className="underline font-medium">Forgot password</Link> to request a new link. If you do not receive an email, ask your programme administrator for help.</p>
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-lg bg-indigo-600 px-4 py-2.5 font-medium text-white hover:bg-indigo-500 disabled:opacity-60"
            >
              {busy ? "Updating..." : "Update password"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
