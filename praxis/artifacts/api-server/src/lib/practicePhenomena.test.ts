import {describe,it,expect} from "vitest";
import {validatedPhenomena,validatedFitQuestions} from "./practicePhenomena";
describe("MRB exploratory theories, not diagnoses",()=>{
  it.each(["not JSON",'{"picks":null}','{"picks":{}}','{"picks":[{"id":"unknown"}]}','{"picks":[{"id":"unclear-roles"}]}','{"picks":[{"id":"unclear-roles"},{"id":"unclear-roles"}]}'])("returns no invented/single suggestion: %s",raw=>expect(validatedPhenomena(raw)).toEqual([]));
  it("preserves distinct known IDs and curated labels only",()=>{
    const x=validatedPhenomena(JSON.stringify({picks:[{id:"unclear-roles",why:"Maybe a role was unclear"},{id:"unknown"},{id:"unclear-roles"},{id:"team-conflict",why:"A disagreement may matter"}]}));
    expect(x.map(p=>p.id)).toEqual(["unclear-roles","team-conflict"]);
    expect(x[0].why).toBe("Maybe a role was unclear");
  });
  it("rejects malformed, duplicate or declarative lens questions instead of implying AI success",()=>{
    expect(validatedFitQuestions('{"questions":["Do this.","Why?","Why?"]}')).toEqual([]);
    expect(validatedFitQuestions('{"questions":["Why?"]}')).toEqual([]);
    expect(validatedFitQuestions('{"questions":["What supports it?","What does it miss?","What else might fit?"]}')).toHaveLength(3);
  });
});
