import { describe, expect, it } from "vitest";
import { approvedMrbPrivacyNotice, parseMrbPrivacyNotice, mrbConsentExempt } from "./mrbPrivacyNotice";
const raw=JSON.stringify({title:"Synthetic QA notice",updated:"25 December 2026",sections:[{heading:"Test",paragraphs:["This is fictional and for local QA only."]}]});
describe("MRB-only exact-approved privacy notice",()=>{
  it("does not expose a configured but unapproved notice",()=>{
    expect(approvedMrbPrivacyNotice({MRB_PRIVACY_NOTICE_JSON:raw})).toBeNull();
    expect(approvedMrbPrivacyNotice({MRB_PRIVACY_NOTICE_JSON:"invalid",MRB_PRIVACY_NOTICE_APPROVED_SHA256:"invalid"})).toBeNull();
  });
  it("returns the exact approved text and a deterministic content-derived version",()=>{
    const parsed=parseMrbPrivacyNotice(raw)!;
    expect(parsed.version).toMatch(/^mrb-[a-f0-9]{64}$/);
    expect(approvedMrbPrivacyNotice({MRB_PRIVACY_NOTICE_JSON:raw,MRB_PRIVACY_NOTICE_APPROVED_SHA256:parsed.sha256})).toEqual(parsed);
    const changed=raw.replace("local QA only","different test");
    expect(approvedMrbPrivacyNotice({MRB_PRIVACY_NOTICE_JSON:changed,MRB_PRIVACY_NOTICE_APPROVED_SHA256:parsed.sha256})).toBeNull();
    expect(parseMrbPrivacyNotice(changed)!.version).not.toBe(parsed.version);
  });
  it("fails closed on missing fields, non-text content and oversized notice",()=>{
    expect(parseMrbPrivacyNotice(JSON.stringify({title:"wrong",updated:"now",sections:[{heading:"wrong",paragraphs:[123]}]}))).toBeNull();
    expect(parseMrbPrivacyNotice(JSON.stringify({title:"sample",updated:"now",sections:[]}))).toBeNull();
    expect(parseMrbPrivacyNotice("x".repeat(50001))).toBeNull();
  });
  it("allows only exact authentication, policy and subject-rights endpoints before acknowledgement",()=>{
    for(const p of ["/consent/notice","/consent/status","/auth/me","/healthz","/me/data-export"])expect(mrbConsentExempt(p,"GET")).toBe(true);
    expect(mrbConsentExempt("/consent","POST")).toBe(true);
    expect(mrbConsentExempt("/auth/logout","POST")).toBe(true);
    expect(mrbConsentExempt("/mrb-admin/view-as-stop","POST")).toBe(true);
    expect(mrbConsentExempt("/practice/coach","POST")).toBe(false);
    expect(mrbConsentExempt("/practice/me","GET")).toBe(false);
    expect(mrbConsentExempt("/mrb-admin/people","GET")).toBe(false);
    expect(mrbConsentExempt("/auth/impersonate","POST")).toBe(false);
  });
});
