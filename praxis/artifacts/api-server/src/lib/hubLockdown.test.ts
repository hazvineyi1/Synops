import { describe, it, expect } from "vitest";
import { hubAdminMayCall, firstSegment } from "./hubAdminAccess";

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
