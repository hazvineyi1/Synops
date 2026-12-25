import {describe,it,expect} from "vitest";
import {invitationDisposition,MRB_INVITE_TTL_MS} from "./mrbInvitation";
describe("MRB invitation reissue policy",()=>{
  it("invitation validity is 72 hours",()=>expect(MRB_INVITE_TTL_MS).toBe(259200000));
  it.each(["learner","coach"])("MRB admin may reinvite an invited %s",role=>expect(invitationDisposition("mrb_admin",{role,status:"invited"})).toBe(200));
  it.each(["mrb_admin","mrb_programme_lead"])("MRB admin cannot reinvite %s",role=>expect(invitationDisposition("mrb_admin",{role,status:"invited"})).toBe(403));
  it.each(["mrb_admin","mrb_programme_lead"])("owner may reinvite %s",role=>expect(invitationDisposition("super_admin",{role,status:"invited"})).toBe(200));
  it.each(["active","suspended","pending"])("neither administrator can reset a %s account through reinvite",status=>{
    for(const actor of ["super_admin","mrb_admin"])expect(invitationDisposition(actor,{role:"learner",status})).toBe(409);
  });
  it("blocks removed records, owner targets and unauthorised actors",()=>{
    expect(invitationDisposition("super_admin",{role:"learner",status:"invited",deletedAt:new Date()})).toBe(409);
    expect(invitationDisposition("super_admin",{role:"learner",status:"invited",archivedAt:new Date()})).toBe(409);
    expect(invitationDisposition("mrb_admin",{role:"super_admin",status:"invited"})).toBe(404);
    expect(invitationDisposition("learner",{role:"learner",status:"invited"})).toBe(403);
    expect(invitationDisposition(undefined,null)).toBe(404);
  });
});
