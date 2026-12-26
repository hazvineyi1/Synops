import { formatPracticeDate } from "./mrbDates";
export type PortfolioReflection = { stage: string; content: string; created_at: string };
export type PortfolioTheory = { content: string; created_at: string };
const LABELS: Record<string,string> = { description: "What happened", feelings: "Feelings", evaluation: "Evaluation", analysis: "Analysis", conclusion: "Conclusion", action: "Action", note: "Quick note", prediction: "Expectation (what I expected before the activity)", surprise: "Outcome (what actually happened or surprised me)" };
export function mrbPortfolioText(title:string, theories:PortfolioTheory[], reflections:PortfolioReflection[]):string {
  const lines = [title, ""];
  if (theories.length) {
    const current=theories.at(-1)!;
    lines.push("Chosen theory / explanation", current.content.replace(/^Lens chosen:/m,"Theory chosen:"), "");
    if(theories.length>1) {
      lines.push("Earlier theory choices");
      for(const previous of theories.slice(0,-1))lines.push(`(${formatPracticeDate(previous.created_at,true)}) ${previous.content.replace(/^Lens chosen:/m,"Theory chosen:")}`);
      lines.push("");
    }
  }
  if(reflections.length) {
    lines.push("Reflections");
    for(const r of reflections)lines.push(`${LABELS[r.stage] ?? "Note"} (${formatPracticeDate(r.created_at,true)}): ${r.content}`);
    lines.push("");
  }
  return lines.join("\n");
}
