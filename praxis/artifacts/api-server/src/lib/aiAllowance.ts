import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import type { Request, Response } from "express";
import { hubMode } from "./hub";
import { consentRequired } from "./popia";
import { isAiConfigured } from "@workspace/integrations-anthropic-ai";

export const MRB_AI_LIMIT_MESSAGE =
  "You have reached your Mutale allowance for this period. You can continue writing and saving your own reflection without AI.";
export const MRB_AI_UNAVAILABLE_MESSAGE =
  "Mutale is temporarily unavailable. You can continue writing and saving your own reflection without AI.";

// Configurable guardrails; zero intentionally disables AI. Invalid inputs fail
// closed, rather than falling back to an unlimited allowance. One interaction
// may make two provider requests (guidance and optional draft capture).
export function parseMrbAiAllowance(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error("Invalid MRB AI allowance");
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n > max) throw new Error("Invalid MRB AI allowance");
  return n;
}

export const MRB_AI_USAGE_DDL = sql`CREATE TABLE IF NOT EXISTS mrb_ai_usage (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  day_start date NOT NULL,
  month_start date NOT NULL,
  day_requests integer NOT NULL CHECK (day_requests >= 0),
  month_requests integer NOT NULL CHECK (month_requests >= 0)
)`;

// One UPSERT takes the unique-row lock and checks BOTH counters atomically.
// Concurrent requests for a user cannot overspend; other users have separate rows.
// Use the database's UTC calendar, not the browser or the application clock.
export async function reserveMrbAiRequest(userId: string, dailyLimit: number, monthlyLimit: number): Promise<boolean> {
  if (dailyLimit < 1 || monthlyLimit < 1) return false;
  const result = await db.execute(sql`
    INSERT INTO mrb_ai_usage AS usage (user_id, day_start, month_start, day_requests, month_requests)
    VALUES (${userId}, (now() AT TIME ZONE 'UTC')::date,
      date_trunc('month', now() AT TIME ZONE 'UTC')::date, 1, 1)
    ON CONFLICT (user_id) DO UPDATE SET
      day_requests = CASE WHEN usage.day_start = EXCLUDED.day_start THEN usage.day_requests + 1 ELSE 1 END,
      month_requests = CASE WHEN usage.month_start = EXCLUDED.month_start THEN usage.month_requests + 1 ELSE 1 END,
      day_start = EXCLUDED.day_start, month_start = EXCLUDED.month_start
    WHERE EXCLUDED.day_start >= usage.day_start AND EXCLUDED.month_start >= usage.month_start
      AND (usage.day_start <> EXCLUDED.day_start OR usage.day_requests < ${dailyLimit})
      AND (usage.month_start <> EXCLUDED.month_start OR usage.month_requests < ${monthlyLimit})
    RETURNING user_id`);
  return result.rows.length === 1;
}

export async function authoriseMrbAiRequest(req: Request, res: Response): Promise<boolean> {
  if (hubMode() !== "mrb") return true;
  // Route ownership/input validation precedes this call. Charge only a real
  // authenticated user, never a support impersonation or an obsolete notice.
  if (!req.userId || !req.dbUser || req.impersonatorId || req.dbUser.status !== "active" ||
      req.dbUser.archivedAt || req.dbUser.deletedAt || consentRequired(req.dbUser.consentVersion)) {
    res.status(403).json({ error: "To use Mutale, sign into your own active account and acknowledge the current privacy notice. You can write manually." });
    return false;
  }
  try {
    if (!isAiConfigured()) throw new Error("MRB AI is not configured");
    const daily = parseMrbAiAllowance(process.env.MRB_AI_DAILY_REQUEST_LIMIT, 30, 100);
    const monthly = parseMrbAiAllowance(process.env.MRB_AI_MONTHLY_REQUEST_LIMIT, 300, 3000);
    if (!(await reserveMrbAiRequest(req.userId, daily, monthly))) {
      res.status(429).json({ error: MRB_AI_LIMIT_MESSAGE, code: "MRB_AI_ALLOWANCE_REACHED" });
      return false;
    }
    return true;
  } catch {
    // Missing migration, DB outage or invalid configuration: no provider call.
    res.status(503).json({ error: MRB_AI_UNAVAILABLE_MESSAGE, code: "MRB_AI_UNAVAILABLE" });
    return false;
  }
}
