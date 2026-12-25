import { describe, expect, it } from "vitest";
import { parseCheckin, checkinPhase, summariseCheckins, type Answer } from "./mrbLeadershipCheckin";
const phase = {started:true,configured:true,ended:false,hasPractice:false,beforeSaved:false,afterSaved:false};
const answers=(n: Answer): Answer[] => [n,n,n,n];
describe("MRB leadership practice evaluation", () => {
  it("shows baseline only before first practice and only when cohort configured and started", () => {
    expect(checkinPhase(phase)).toBe("before");
    for (const change of [{started:false},{configured:false},{hasPractice:true},{beforeSaved:true}])
      expect(checkinPhase({...phase,...change})).toBeNull();
  });
  it("offers end check-in even without baseline, but not after saving", () => {
    expect(checkinPhase({...phase,ended:true,hasPractice:true})).toBe("after");
    expect(checkinPhase({...phase,ended:true,afterSaved:true})).toBeNull();
  });
  it("does not offer either check-in after the end window closes", () => {
    expect(checkinPhase({...phase,ended:true,closed:true})).toBeNull();
  });
  it("validates exactly four choices including no opportunity, permits private end note only", () => {
    expect(parseCheckin({answers:[0,1,4,5]}, "before")).toEqual({answers:[0,1,4,5],reflection:null});
    expect(parseCheckin({answers:[0,1,4,5],reflection:"  I asked more questions. "}, "after")?.reflection).toBe("I asked more questions.");
    for (const invalid of [null,{}, {answers:[1,2,3]}, {answers:[0,0,0,6]}, {answers:[1,2,3,"4"]}, {answers:[1,2,3,4],learnerId:"other"}, {answers:[1,2,3,4],reflection:"x".repeat(501)}])
      expect(parseCheckin(invalid,"after")).toBeNull();
    expect(parseCheckin({answers:[1,2,3,4],reflection:"bad phase"}, "before")).toBeNull();
  });
  it("suppresses tiny cohorts and excludes incomplete pairs before calculating", () => {
    expect(summariseCheckins(Array(4).fill({before:answers(0),after:answers(4)}))).toEqual({suppressed:true,questions:[]});
    const result=summariseCheckins([...Array(10).fill({before:answers(1),after:answers(4)}),{before:null,after:answers(0)}]);
    expect(result).toMatchObject({suppressed:false,questions:expect.any(Array)});
    expect(result.questions[0]).toMatchObject({matched:10,beforeOften:0,afterOften:100});
  });
  it("suppresses a question when no opportunity leaves fewer than ten valid matched pairs", () => {
    const result=summariseCheckins([...Array(9).fill({before:answers(1),after:answers(4)}),{before:answers(5),after:answers(4)}]);
    expect(result.questions.every(q=>q.suppressed)).toBe(true);
  });
  it("suppresses an eligible roster when fewer than ten actual pairs exist", () => {
    expect(summariseCheckins([...Array(9).fill({before:answers(1),after:answers(4)}),...Array(10).fill({before:answers(0),after:null})])).toEqual({suppressed:true,questions:[]});
  });
  it("never returns identifiers or free text", () => {
    const result=summariseCheckins(Array(10).fill({learner_id:"PRIVATE",reflection:"PRIVATE",before:answers(0),after:answers(3)}));
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });
});
