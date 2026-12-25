import Anthropic from "@anthropic-ai/sdk";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Anthropic client, lazily constructed.
 *
 * This used to `throw` at MODULE LOAD if the AI env vars were missing. Because the
 * routes import it at the top level, that throw happened during boot -- so the ENTIRE
 * platform (login, courses, enrolments, progress, the admin console) refused to start
 * without an AI key, even though AI is only needed for Socratic sessions and Studio.
 *
 * Now the client is built on first use. A missing key breaks exactly the AI features
 * and nothing else, and the error surfaces on the request that needed it rather than
 * as a cryptic crash loop at startup.
 */

// TRIM IS LOAD-BEARING. Secrets pasted into a hosting dashboard routinely pick up a
// leading space or a trailing newline. The key goes straight into an Authorization
// header, and a header value containing whitespace is rejected outright -- the SDK then
// reports it as a generic connection error, which looks exactly like a network outage.
// This is not hypothetical: it silently killed every AI call in Synops Coach for weeks.
const baseURL = process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL?.trim();
const apiKey = process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY?.trim();

export function isAiConfigured(): boolean {
  return Boolean(baseURL && apiKey);
}

let client: Anthropic | null = null;

function getClient(): Anthropic {
  if (!isAiConfigured()) {
    throw new Error(
      "AI is not configured on this server. Set AI_INTEGRATIONS_ANTHROPIC_BASE_URL and " +
        "AI_INTEGRATIONS_ANTHROPIC_API_KEY to enable Socratic sessions and Studio.",
    );
  }
  if (!client) {
    client = new Anthropic({
      apiKey,
      baseURL,
      // Cap a stalled call instead of letting a request hang indefinitely.
      timeout: 60_000,
      maxRetries: 1,
    });
  }
  return client;
}

/**
 * Proxy so existing call sites (`anthropic.messages.create(...)`) keep working
 * unchanged, while construction — and any "not configured" error — is deferred until
 * the moment an AI feature is actually used.
 */
// MRB only: an outgoing model call must be scoped to exactly one successfully
// reserved user allowance. All other product routes keep the original proxy.
const mrbPermit = new AsyncLocalStorage<{ used: boolean }>();
const isMrbService = () => (process.env.HUB_MODE ?? "").trim().toLowerCase() === "mrb";
export function withReservedMrbModelCall<T>(invoke: () => T): T {
  if (!isMrbService()) return invoke();
  return mrbPermit.run({ used: false }, invoke);
}

export const anthropic = new Proxy({} as Anthropic, {
  get(_target, prop, receiver) {
    if (isMrbService()) {
      const permit = mrbPermit.getStore();
      if (!permit || prop !== "messages") throw new Error("Mutale is unavailable for this request. You can continue writing manually.");
      // The allow-listed MRB adapter only supports one non-streaming create per
      // reservation. Disable SDK retries so attempts cannot silently multiply.
      return {
        create: (body: unknown, options?: Record<string, unknown>) => {
          if (permit.used || mrbPermit.getStore() !== permit) throw new Error("Mutale is unavailable for this request. You can continue writing manually.");
          permit.used = true;
          const messages = getClient().messages;
          return (messages.create as (...a: any[]) => any).call(messages, body, { ...options, maxRetries: 0 });
        },
      };
    }
    return Reflect.get(getClient() as object, prop, receiver);
  },
});
