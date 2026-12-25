/** Programme evaluation only. No grade, credential decision, or clinical data. */
export const CHECKIN_VERSION = 1;
export const CHECKIN_MIN_PAIRS = 10;
export const CHECKIN_END_WINDOW_DAYS = 14;
export const CHECKIN_QUESTIONS = [
  "Seek a different perspective before making a decision",
  "Use clear values and relevant evidence when making a decision",
  "Try a different leadership approach after reflecting on your work",
  "Follow up to see whether your action helped colleagues or the work",
] as const;
export const CHECKIN_OPTIONS = ["Never", "Rarely", "Sometimes", "Often", "Consistently", "No opportunity"] as const;
export type Answer = 0 | 1 | 2 | 3 | 4 | 5;
export type Phase = "before" | "after";
export type SurveyInput = { answers: Answer[]; reflection: string | null };
export function parseCheckin(body: unknown, phase: Phase): SurveyInput | null {
  if (typeof body !== "object" || body === null) return null;
  const input = body as Record<string, unknown>;
  // No user ID, cohort ID, or hidden fields accepted from the learner.
  if (Object.keys(input).some(k => !["answers", "reflection"].includes(k))) return null;
  if (!Array.isArray(input.answers) || input.answers.length !== CHECKIN_QUESTIONS.length ||
      !input.answers.every(n => Number.isInteger(n) && n >= 0 && n <= 5)) return null;
  if (input.reflection !== undefined && input.reflection !== null &&
      (typeof input.reflection !== "string" || input.reflection.length > 500)) return null;
  if (phase === "before" && input.reflection) return null;
  return { answers: input.answers as Answer[], reflection: typeof input.reflection === "string" ? input.reflection.trim() || null : null };
}
export function checkinPhase(input: {
  started: boolean; configured: boolean; ended: boolean; closed?: boolean; hasPractice: boolean;
  beforeSaved: boolean; afterSaved: boolean;
}): Phase | null {
  if (!input.started || !input.configured || input.closed) return null;
  if (input.ended) return input.afterSaved ? null : "after";
  return !input.hasPractice && !input.beforeSaved ? "before" : null;
}
type MatchedRecord = { before: Answer[] | null; after: Answer[] | null };
/** Only matched observations, with no-opportunity excluded question by question.
 * Return rounded percentages, never individual answers, names or free text. */
export function summariseCheckins(records: MatchedRecord[]) {
  const paired = records.filter(r => r.before && r.after);
  if (paired.length < CHECKIN_MIN_PAIRS) return { suppressed: true as const, questions: [] };
  const roundedPercent = (n: number, total: number) => Math.round(n / total * 20) * 5;
  return {
    suppressed: false as const,
    questions: CHECKIN_QUESTIONS.map((label, ix) => {
      const valid = paired.filter(r => r.before![ix] !== 5 && r.after![ix] !== 5);
      if (valid.length < CHECKIN_MIN_PAIRS) return { label, suppressed: true as const };
      return { label, suppressed: false as const, matched: valid.length,
        beforeOften: roundedPercent(valid.filter(r => r.before![ix] >= 3).length, valid.length),
        afterOften: roundedPercent(valid.filter(r => r.after![ix] >= 3).length, valid.length) };
    }),
  };
}
