import { describe, it, expect } from "vitest";
import { hubAdminMayCall, firstSegment, mrbOwnerMfaMayCall } from "./hubAdminAccess";

// The MRB hub must show the platform owner and the MRB admin the hub only. This is the allow-list
// the server enforces; learners and tutors are never restricted by it.
describe("hubAdminMayCall", () => {
  it("lets both admin roles use the hub tools", () => {
    for (const role of ["super_admin", "mrb_admin"]) {
      expect(hubAdminMayCall(role, "/mrb-admin/people")).toBe(true);
      expect(hubAdminMayCall(role, "/practice/tutoring")).toBe(true);
      expect(hubAdminMayCall(role, "/auth/me")).toBe(true);
    }
  });
  it("allows only the exact GET self-download for MRB administrators and owners", () => {
    for (const role of ["super_admin", "mrb_admin"]) {
      expect(hubAdminMayCall(role, "/me/data-export", "GET")).toBe(true);
      expect(hubAdminMayCall(role, "/me/data-export/other", "GET")).toBe(false);
      expect(hubAdminMayCall(role, "/me/data-export", "POST")).toBe(false);
      expect(hubAdminMayCall(role, "/me/deletion-request", "POST")).toBe(false);
      expect(hubAdminMayCall(role, "/admin/deletion-requests", "GET")).toBe(false);
      expect(mrbOwnerMfaMayCall({role, mfaEnabled:false}, "/me/data-export", "GET")).toBe(false);
      expect(mrbOwnerMfaMayCall({role, mfaEnabled:true}, "/me/data-export", "GET")).toBe(true);
    }
  });
  it("blocks both admin roles from the platform and other apps", () => {
    for (const role of ["super_admin", "mrb_admin"]) {
      for (const path of ["/platform/seed-mrb-hub", "/partners", "/organisations/x/members", "/courses", "/admin/partners", "/users", "/funder/summary", "/classes/x/join-link", "/enrol/abc"]) {
        expect(hubAdminMayCall(role, path)).toBe(false);
      }
    }
  });
  it("does not restrict learners, tutors or anyone else", () => {
    for (const role of ["learner", "coach", "org_admin", "partner_admin"]) {
      expect(hubAdminMayCall(role, "/platform/x")).toBe(true);
    }
  });
  it("is not fooled by case or extra slashes", () => {
    expect(firstSegment("//Platform/x")).toBe("platform");
    expect(hubAdminMayCall("mrb_admin", "//PLATFORM/x")).toBe(false);
  });
});

describe("restricted programme lead", () => {
  const role = "mrb_programme_lead";
  it.each([["GET","/auth/me"],["POST","/auth/logout"],["GET","/consent/status"],["POST","/consent"],["GET","/mrb-admin/cohort-start"],["POST","/mrb-admin/cohort-start/abc-123"],["GET","/mrb-admin/checkin/cohorts/abc-123"]])("allows only own session and assignment: %s %s",(method,path)=>{
    expect(hubAdminMayCall(role,path,method)).toBe(true);
  });
  it.each([["GET","/mrb-admin/people"],["POST","/mrb-admin/people"],["PATCH","/mrb-admin/people/other"],["POST","/mrb-admin/cohort-start"],["DELETE","/mrb-admin/cohort-start/a"],["PUT","/mrb-admin/checkin/cohorts/a"],["GET","/mrb-admin/checkin/me"],["POST","/mrb-admin/checkin/me/before"],["GET","/practice/framework"],["POST","/practice/credentials"],["GET","/practice/sets/mine"],["POST","/auth/demo-login"],["PUT","/brand/theme"],["GET","/users"],["GET","/platform"],["GET","/mrb-admin/checkin/cohorts/a/extra"]])("denies unneeded or elevated access: %s %s",(method,path)=>{
    expect(hubAdminMayCall(role,path,method)).toBe(false);
  });
});

describe("MRB owner MFA enrollment API gate", () => {
  const owner = {role:"super_admin",mfaEnabled:false,email:"fictional@example.invalid"};
  it.each([["GET","/auth/me"],["GET","/auth/mfa/factors"],["POST","/auth/mfa/totp/setup"],["POST","/auth/mfa/totp/verify"],["POST","/auth/mfa/passkey/register/options"],["POST","/auth/mfa/passkey/register/verify"],["POST","/auth/logout"],["POST","/consent"],["GET","/brand/theme"]])("allows owner enrollment/session operation %s %s",(method,path)=>expect(mrbOwnerMfaMayCall(owner,path,method)).toBe(true));
  it.each([["GET","/mrb-admin/people"],["POST","/mrb-admin/cohort-start"],["DELETE","/mrb-admin/cohort-start/a"],["PUT","/mrb-admin/checkin/cohorts/a"],["GET","/mrb-admin/cohort-start"],["POST","/practice/sets"],["PUT","/mrb-admin/settings"],["POST","/auth/demo-login"],["POST","/auth/impersonate"],["PUT","/brand/theme"],["GET","/auth/mfa/totp/setup"]])("denies privileged owner action before enrollment %s %s",(method,path)=>expect(mrbOwnerMfaMayCall(owner,path,method)).toBe(false));
  it("does not change an enrolled owner's permissions or programme lead role",()=>{
    expect(mrbOwnerMfaMayCall({...owner,mfaEnabled:true},"/mrb-admin/cohort-start","POST")).toBe(true);
    expect(mrbOwnerMfaMayCall({role:"mrb_programme_lead",mfaEnabled:false},"/mrb-admin/cohort-start/a","POST")).toBe(true);
    expect(mrbOwnerMfaMayCall({role:"learner",mfaEnabled:false},"/practice/me","GET")).toBe(true);
    expect(mrbOwnerMfaMayCall({role:"mrb_admin",mfaEnabled:false},"/mrb-admin/people","GET")).toBe(false);
    expect(mrbOwnerMfaMayCall({role:"mrb_admin",mfaEnabled:true},"/mrb-admin/people","GET")).toBe(true);
  });
});
