import { afterEach, describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({
  select: vi.fn(),
  sendEmail: vi.fn(async () => ({})),
  emailEnabled: vi.fn(() => true),
}));
vi.mock("@workspace/db", () => ({
  db: {select:f.select}, usersTable: {email:"email",role:"role"}, authSessionsTable:{}, auditEventsTable:{}
}));
vi.mock("drizzle-orm", () => ({eq:vi.fn(), and:vi.fn(), gte:vi.fn(), desc:vi.fn()}));
vi.mock("./email", () => ({sendEmail:f.sendEmail,emailEnabled:f.emailEnabled}));
vi.mock("./logger", () => ({logger:{error:vi.fn()}}));
import { notifyLogin, notifyLogout } from "./securityAlerts";
const fake = {id:"fictional",email:"fake@example.invalid",role:"learner",partnerId:"fictional-partner"};
describe("MRB data-minimised routine session notifications", () => {
  afterEach(() => { vi.unstubAllEnvs();vi.unstubAllGlobals();vi.clearAllMocks(); });
  it("does not retrieve recipients, geolocate an IP or send email on MRB login/logout", async () => {
    vi.stubEnv("HUB_MODE","mrb");
    const fetchMock=vi.fn();vi.stubGlobal("fetch",fetchMock);
    await notifyLogin(fake,"192.0.2.9","Fictional user agent");
    await notifyLogout(fake,"fictional-session-token");
    expect(f.select).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(f.emailEnabled).not.toHaveBeenCalled();
    expect(f.sendEmail).not.toHaveBeenCalled();
  });
  it("does not change the non-MRB configured security notification path", async () => {
    vi.stubEnv("HUB_MODE","");
    const fetchMock=vi.fn(async () => ({ok:true,json:async()=>({status:"success",city:"Fictional place"})}));
    vi.stubGlobal("fetch",fetchMock);
    f.select.mockReturnValue({from:()=>({where:async()=>[{email:"fake-admin@example.invalid"}]})});
    await notifyLogin(fake,"192.0.2.9","Fictional user agent");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(f.sendEmail).toHaveBeenCalledOnce();
  });
});
