import {describe,it,expect} from "vitest";
import {mrbPortfolioText} from "../../../praxis/src/lib/mrbPortfolio";
const when="2026-12-25T22:00:00Z";
describe("MRB portfolio text",()=>{
 it("includes saved theory, expectation, outcome and candidate text",()=>{
 const t=mrbPortfolioText("Fictional credential",[{content:"Phenomenon: Team trust\nLens chosen: Psychological safety (research)",created_at:when}],[{stage:"prediction",content:"I expected a response",created_at:when},{stage:"surprise",content:"Colleagues were silent",created_at:when}]);
 expect(t).toContain("Theory chosen: Psychological safety");expect(t).toContain("Expectation (what I expected before the activity)");expect(t).toContain("I expected a response");expect(t).toContain("Outcome (what actually happened or surprised me)");expect(t).toContain("Colleagues were silent");
 });
 it("labels changed theories rather than overwriting earlier selections",()=>{
 const t=mrbPortfolioText("Fictional",[{content:"Lens chosen: Old",created_at:when},{content:"Lens chosen: New",created_at:when}],[]);
 expect(t.indexOf("Theory chosen: New")).toBeLessThan(t.indexOf("Earlier theory choices"));expect(t).toContain("Theory chosen: Old");
 });
 it("does not invent a theory or expectation for unsaved work",()=>expect(mrbPortfolioText("Fictional",[],[])).toBe("Fictional\n"));
});
