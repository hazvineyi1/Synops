import { useState } from "react";
import { Link } from "wouter";
import { useSession } from "@/context/SessionContext";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ShieldCheck } from "lucide-react";
import { isMrbHub } from "@/lib/hub";

/**
 * POPIA consent gate. Rendered in place of the app for a signed-in user who has
 * not accepted the current privacy-policy version. Blocks all protected content
 * until they accept; on accept it records consent server-side and refreshes the
 * session, which clears consentRequired and lets the app render. Re-prompts
 * automatically whenever the server's PRIVACY_POLICY_VERSION changes.
 */
export function ConsentGate() {
  const { refresh, user, stopImpersonating, signOut } = useSession();
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (user?.impersonating) {
    return (
      <main className="fixed inset-0 z-50 flex items-center justify-center bg-background p-4">
        <div className="w-full max-w-lg rounded-xl border border-border bg-card p-8 shadow-lg">
          <h1 className="mb-4 font-serif text-2xl font-bold">{isMrbHub ? "Privacy acknowledgement required" : "Privacy acceptance required"}</h1>
          <p className="mb-6 text-sm text-muted-foreground">{isMrbHub ? "Only this account holder can acknowledge the current Hub privacy notice. Return to your account to continue." : "This person has not accepted the current privacy policy. Only they can accept it. Return to your account to continue."}</p>
          <Button type="button" onClick={() => void stopImpersonating()}>Return to my account</Button>
        </div>
      </main>
    );
  }

  if (isMrbHub && !user?.privacyNoticeAvailable) {
    return <main className="fixed inset-0 z-50 flex items-center justify-center bg-background p-4">
      <div className="w-full max-w-lg rounded-xl border border-border bg-card p-8">
        <h1 className="mb-4 font-serif text-2xl font-bold">Hub by Synops Consulting privacy notice</h1>
        <p className="mb-6 text-sm">The Hub privacy notice is being finalised. Hub practice remains unavailable until it has been approved. You can sign out and return later.</p>
        <Link href="/privacy" className="underline">View privacy information</Link>
        <Button type="button" className="mt-4 w-full" onClick={() => void signOut()}>Sign out</Button>
      </div>
    </main>;
  }
  async function accept() {
    if (user?.impersonating || !checked || saving) return;
    setSaving(true);
    setError(null);
    try {
      await apiFetch("/consent", { method: "POST", ...(isMrbHub ? { body: JSON.stringify({ policyVersion: user?.privacyPolicyVersion }) } : {}) });
      await refresh();
    } catch (e) {
      setError(isMrbHub && e instanceof Error ? e.message : "Could not record your consent. Please try again.");
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/95 p-4">
      <div className="w-full max-w-lg rounded-xl border border-border bg-card p-8 shadow-lg">
        <div className="mb-4 flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
            <ShieldCheck className="h-5 w-5" />
          </span>
          <h1 className="font-serif text-2xl font-bold text-foreground">Before you continue</h1>
        </div>
        <p className="mb-6 text-sm leading-relaxed text-muted-foreground">
          {isMrbHub ? "Please read the Hub by Synops Consulting privacy notice and acknowledge that you have read it. This is not agreement to optional AI assistance; you can write manually." : "We have updated how we describe the handling and protection of your personal information. Please review our privacy policy and confirm that you accept it. Your learning data is processed to run your courses and is kept in line with that policy."}
        </p>

        <label className="mb-6 flex cursor-pointer items-start gap-3 text-sm text-foreground">
          <Checkbox
            checked={checked}
            onCheckedChange={(v) => setChecked(v === true)}
            className="mt-0.5"
            aria-label={isMrbHub ? "I have read and acknowledge the Hub by Synops Consulting privacy notice" : "I have read and accept the privacy policy"}
          />
          <span>
            {isMrbHub ? "I have read and acknowledge the" : "I have read and accept the"}{" "}
            <Link href="/privacy" className="font-medium text-primary underline">
              {isMrbHub ? "Hub Privacy Notice (Synops Consulting)" : "Privacy Policy"}
            </Link>
            .
          </span>
        </label>

        {error && <p className="mb-4 text-sm text-destructive">{error}</p>}

        <Button onClick={accept} disabled={!checked || saving} className="w-full">
          {saving ? "Saving..." : isMrbHub ? "Acknowledge and continue" : "Accept and continue"}
        </Button>
        {isMrbHub && <Button variant="ghost" className="w-full mt-2" onClick={() => void signOut()}>Sign out</Button>}
      </div>
    </div>
  );
}

export default ConsentGate;
