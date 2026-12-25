import { describe, it, expect, vi, beforeEach } from "vitest";
const fixture = vi.hoisted(() => ({ row:null as null|{role:string,mfaEnabled:boolean,email:string}, mode:"mrb" }));
vi.mock("./hub",()=>({hubMode:()=>fixture.mode}));
vi.mock("./auth",()=>({SESSION_COOKIE:"praxis_session"}));
vi.mock("@workspace/db",()=>({
  usersTable:{id:"user.id",role:"user.role",mfaEnabled:"user.mfa",email:"user.email"},
  authSessionsTable:{userId:"session.user",token:"session.token",revokedAt:"session.revoked",expiresAt:"session.expires"},
  db:{select:()=>({from:()=>({innerJoin:()=>({where:()=>({limit:async()=>fixture.row?[fixture.row]:[]})})})})}
}));
vi.mock("drizzle-orm",()=>({and:vi.fn(),eq:vi.fn(),gt:vi.fn(),isNull:vi.fn()}));
import { hubAdminLockdown } from "./hubLockdown";
describe("MRB HTTP middleware owner enrollment guard",()=>{
  beforeEach(()=>{fixture.mode="mrb";fixture.row={role:"super_admin",mfaEnabled:false,email:"fixture@example.invalid"};});
  async function request(path:string,method="GET",signedIn=true){
    const next=vi.fn(),json=vi.fn(),status=vi.fn().mockReturnValue({json});
    await hubAdminLockdown({path,method,cookies:signedIn?{praxis_session:"fixture"}:{}} as any,{status} as any,next);
    return {next,status,json};
  }
  it("blocks an unenrolled owner's direct cohort preparation request",async()=>{
    const r=await request("/mrb-admin/cohort-start","POST");
    expect(r.status).toHaveBeenCalledWith(403);expect(r.next).not.toHaveBeenCalled();
  });
  it("blocks reading the roster directly before completing MFA",async()=>{
    const r=await request("/mrb-admin/cohort-start");expect(r.status).toHaveBeenCalledWith(403);
  });
  it("allows the exact setup and verification requests, then the enrolled owner",async()=>{
    for(const path of ["/auth/mfa/totp/setup","/auth/mfa/totp/verify"]){
      const r=await request(path,"POST");expect(r.next).toHaveBeenCalledOnce();
    }
    fixture.row!.mfaEnabled=true;
    expect((await request("/mrb-admin/cohort-start","POST")).next).toHaveBeenCalledOnce();
  });
  it("does not interfere with a lead starting their assigned roster",async()=>{
    fixture.row={role:"mrb_programme_lead",mfaEnabled:false,email:"lead@example.invalid"};
    expect((await request("/mrb-admin/cohort-start/abc","POST")).next).toHaveBeenCalledOnce();
    expect((await request("/mrb-admin/cohort-start","POST")).status).toHaveBeenCalledWith(403);
  });
  it("does not alter unauthenticated or other hub routes",async()=>{
    expect((await request("/mrb-admin/cohort-start","GET",false)).next).toHaveBeenCalledOnce();
    fixture.mode="default";
    expect((await request("/mrb-admin/cohort-start","POST")).next).toHaveBeenCalledOnce();
  });
});
