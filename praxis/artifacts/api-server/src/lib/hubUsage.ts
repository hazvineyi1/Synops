import { AsyncLocalStorage } from "node:async_hooks";
import type { Request, Response, NextFunction } from "express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { logger } from "./logger";

/**
 * Usage and activity recording for the Practice Hub.
 *
 * Two things a professional learning space must record from day one, because data that is not
 * recorded before a cohort starts cannot be recovered later:
 *
 * - AI usage: tokens and an estimated cost for every coach (Mutale) call, attributed to the person and
 *   the credential it served, so the running cost per candidate and per cohort is known.
 * - Activity: the days each person was active, sign-ins, and a few journey events the existing tables
 *   do not already hold (a phenomenon named, the three-gateway self-check completed, work copied out
 *   for MRB's portal).
 *
 * Everything here is best effort: a recording failure is logged and never breaks the request it
 * belongs to. Recording stores counts and labels, never the text a candidate writes.
 */

export const USAGE_DDL = `
CREATE TABLE IF NOT EXISTS hub_ai_usage (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  user_id text,
  candidate_credential_id text,
  feature text NOT NULL,
  model text,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  cache_read_tokens integer NOT NULL DEFAULT 0,
  cache_write_tokens integer NOT NULL DEFAULT 0,
  cost_usd numeric(12,6) NOT NULL DEFAULT 0,
  created_at timestamp NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS hub_ai_usage_user_idx ON hub_ai_usage (user_id, created_at);
CREATE TABLE IF NOT EXISTS hub_activity_days (
  user_id text NOT NULL,
  day date NOT NULL,
  requests integer NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, day));
CREATE TABLE IF NOT EXISTS hub_activity_events (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  user_id text NOT NULL,
  kind text NOT NULL,
  candidate_credential_id text,
  label text,
  created_at timestamp NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS hub_activity_events_kind_idx ON hub_activity_events (kind, created_at)
`;

let ensured: Promise<void> | null = null;
/** Create the recording tables once per process (idempotent). */
export function ensureUsageTables(): Promise<void> {
  if (!ensured) {
    ensured = (async () => {
      for (const stmt of USAGE_DDL.split(";").map((s) => s.trim()).filter(Boolean)) {
        await db.execute(sql.raw(stmt));
      }
    })().catch((err) => {
      ensured = null;
      logger.warn({ err }, "usage: could not create recording tables");
    });
  }
  return ensured;
}

// Price per million tokens, in US dollars. Defaults are Anthropic's published Sonnet prices; set the
// AI_PRICE_* variables if the model or the price changes. The cost is an estimate for planning, not an
// invoice.
const price = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};
const PRICE = {
  input: price("AI_PRICE_INPUT_PER_MTOK", 3),
  output: price("AI_PRICE_OUTPUT_PER_MTOK", 15),
  cacheRead: price("AI_PRICE_CACHE_READ_PER_MTOK", 0.3),
  cacheWrite: price("AI_PRICE_CACHE_WRITE_PER_MTOK", 3.75),
};

export function estimateCostUsd(u: { input: number; output: number; cacheRead: number; cacheWrite: number }): number {
  return (u.input * PRICE.input + u.output * PRICE.output + u.cacheRead * PRICE.cacheRead + u.cacheWrite * PRICE.cacheWrite) / 1_000_000;
}

// The request a coach call belongs to, so usage can be attributed without threading the user through
// every helper. Set by usageContext() for each request that passes through the practice router.
const store = new AsyncLocalStorage<{ req: Request }>();

/** Turn /practice/coach/observe or /practice/name/phenomena/abc/lenses into a short feature label. */
export function featureFromPath(path: string): string {
  const parts = path.replace(/^\/+/, "").split("/").filter(Boolean);
  if (parts[0] === "practice") parts.shift();
  const words = parts.filter((p) => !/\d/.test(p) && p !== "me" && p !== "credentials");
  return (words.join(".") || "practice").slice(0, 60);
}

export function usageContext(req: Request, res: Response, next: NextFunction) {
  // Count a person as active on a day when they use the hub's practice features.
  res.on("finish", () => {
    const uid = (req as { userId?: string }).userId;
    if (uid && res.statusCode < 400 && req.path.startsWith("/practice")) void touchActiveDay(uid);
  });
  store.run({ req }, next);
}

const seenToday = new Set<string>();
let seenDay = "";
async function touchActiveDay(userId: string) {
  const day = new Date().toISOString().slice(0, 10);
  if (day !== seenDay) { seenDay = day; seenToday.clear(); }
  const key = `${userId}:${day}`;
  try {
    await ensureUsageTables();
    if (seenToday.has(key)) {
      await db.execute(sql`UPDATE hub_activity_days SET requests = requests + 1 WHERE user_id = ${userId} AND day = ${day}`);
      return;
    }
    seenToday.add(key);
    await db.execute(sql`INSERT INTO hub_activity_days (user_id, day) VALUES (${userId}, ${day})
      ON CONFLICT (user_id, day) DO UPDATE SET requests = hub_activity_days.requests + 1`);
  } catch (err) {
    logger.warn({ err }, "usage: could not record an active day");
  }
}

type Usage = { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };

/** Record the tokens and estimated cost of one AI call made while serving the current request. */
export async function recordAiUsage(msg: { usage?: Usage; model?: string } | null | undefined, modelHint?: string) {
  try {
    const u = msg?.usage;
    if (!u) return;
    const req = store.getStore()?.req as (Request & { userId?: string }) | undefined;
    const body = (req?.body ?? {}) as Record<string, unknown>;
    const ccId = typeof body.candidateCredentialId === "string" ? body.candidateCredentialId
      : typeof req?.params?.id === "string" ? req.params.id : null;
    const tokens = {
      input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
    };
    await ensureUsageTables();
    await db.execute(sql`INSERT INTO hub_ai_usage (user_id, candidate_credential_id, feature, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
      VALUES (${req?.userId ?? null}, ${ccId}, ${req ? featureFromPath(req.path) : "background"}, ${msg?.model ?? modelHint ?? null},
        ${tokens.input}, ${tokens.output}, ${tokens.cacheRead}, ${tokens.cacheWrite}, ${estimateCostUsd(tokens)})`);
  } catch (err) {
    logger.warn({ err }, "usage: could not record AI usage");
  }
}

/** Record a journey event. Labels are short and never hold what a candidate wrote. */
export async function recordActivity(userId: string, kind: string, candidateCredentialId?: string | null, label?: string | null) {
  try {
    await ensureUsageTables();
    await db.execute(sql`INSERT INTO hub_activity_events (user_id, kind, candidate_credential_id, label)
      VALUES (${userId}, ${kind.slice(0, 40)}, ${candidateCredentialId ?? null}, ${label ? label.slice(0, 200) : null})`);
  } catch (err) {
    logger.warn({ err }, "usage: could not record an activity event");
  }
}

// ── Per-person AI allowance ──────────────────────────────────────────────────────────────────────
// A signed-in person (or a script holding their session) could otherwise call the coach hundreds of
// times a minute on the Synops key. Generous for real reflection, which is a question every minute
// or two at most. Platform owners are exempt so support and previews are never blocked.
const AI_PER_HOUR = Number(process.env.AI_USER_LIMIT_PER_HOUR) || 60;
const AI_PER_DAY = Number(process.env.AI_USER_LIMIT_PER_DAY) || 300;
const aiCalls = new Map<string, number[]>();

export class AiAllowanceError extends Error {
  status = 429;
  constructor() { super("Mutale needs a short break. You have asked a lot of questions in a short time; please come back in a little while."); }
}

/** Throws AiAllowanceError when the person making the current request is over their allowance. */
export function checkAiAllowance(): void {
  const req = store.getStore()?.req as (Request & { userId?: string; dbUser?: { role?: string } }) | undefined;
  const uid = req?.userId;
  if (!uid || req?.dbUser?.role === "super_admin") return;
  const now = Date.now();
  const recent = (aiCalls.get(uid) ?? []).filter((t) => now - t < 86_400_000);
  const lastHour = recent.filter((t) => now - t < 3_600_000).length;
  if (lastHour >= AI_PER_HOUR || recent.length >= AI_PER_DAY) { aiCalls.set(uid, recent); throw new AiAllowanceError(); }
  recent.push(now);
  aiCalls.set(uid, recent);
  if (aiCalls.size > 5000) for (const [k, v] of aiCalls) if (!v.some((t) => now - t < 86_400_000)) aiCalls.delete(k);
}
