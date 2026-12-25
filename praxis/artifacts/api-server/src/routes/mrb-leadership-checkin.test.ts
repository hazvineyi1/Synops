import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PgDialect } from "drizzle-orm/pg-core";

const stub = vi.hoisted(() => ({ execute: vi.fn(), transaction: vi.fn(), audit: vi.fn() }));
vi.mock("@workspace/db", () => ({
  db: { execute: stub.execute, transaction: stub.transaction,
    select: () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: "mrb" }]) }) }) }) },
  usersTable: {}, partnersTable: { slug: "slug" }, organisationsTable: { partnerId: "partner", name: "name" },
  notificationsTable: {}, passwordResetsTable: {}, authSessionsTable: {}, loginEventsTable: {},
}));
vi.mock("../lib/auth", () => ({ hashPassword: vi.fn(), newSessionToken: vi.fn(), cookieOptions: vi.fn(),
  sessionExpiry: vi.fn(), clientIp: vi.fn(), SESSION_COOKIE: "test", sha256: vi.fn() }));
vi.mock("../lib/email", () => ({ emailEnabled: () => false, sendSetPasswordEmail: vi.fn(), sendEmail: vi.fn() }));
vi.mock("../lib/audit", () => ({ logAudit: stub.audit }));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    const role = req.header("X-QA-Role");
    if (!role) return res.sendStatus(401);
    req.userId = req.header("X-QA-User") || "lead";
    req.dbUser = { role, partnerId: req.header("X-QA-Partner") || "mrb", status: "active" };
    req.impersonatorId = req.header("X-QA-Preview");
    next();
  },
  requireSuperAdmin: (req: any, res: any, next: any) => req.dbUser.role === "super_admin" ? next() : res.sendStatus(403),
}));
import router from "./mrbAdmin";

let server: Server;
let base: string;
const route = "/mrb-admin/checkin";
const originalMode = process.env.HUB_MODE;
const dialect = new PgDialect();
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(router);
  await new Promise<void>(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});
beforeEach(() => { process.env.HUB_MODE = "mrb"; vi.resetAllMocks(); stub.execute.mockResolvedValue({ rows: [] }); });
afterAll(async () => {
  if (originalMode === undefined) delete process.env.HUB_MODE; else process.env.HUB_MODE = originalMode;
  await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
});
function call(path: string, role?: string, user = "lead", partner = "mrb", preview = false, method="GET", body?:unknown) {
  return fetch(base + path, { method, headers: {
    ...(role ? { "X-QA-Role": role } : {}), "X-QA-User": user, "X-QA-Partner": partner,
    ...(preview ? { "X-QA-Preview": "owner" } : {}), "Content-Type": "application/json",
  }, ...(body===undefined?{}:{body:JSON.stringify(body)}) });
}
function transaction(...results: unknown[][]) {
  const execute = vi.fn();
  for (const rows of results) execute.mockResolvedValueOnce({ rows });
  stub.transaction.mockImplementation(fn => fn({ execute }));
  return execute;
}
const state = { id:"cohort-A",started:true,configured:true,ended:false,hasPractice:false,beforeSaved:false,afterSaved:false };
it("rejects unauthenticated, wrong tenant, impersonated and non-learner personal evaluation access", async () => {
  for(const role of ["coach","mrb_admin","super_admin"]) {
    expect((await call(route+"/me",role)).status).toBe(403);
    expect((await call(route+"/me/before",role,"actor","mrb",false,"POST",{answers:[0,1,2,3]})).status).toBe(403);
  }
  expect((await call(route+"/me")).status).toBe(401);
  expect((await call(route+"/me","learner","a","other")).status).toBe(403);
  expect((await call(route+"/me","learner","a","mrb",true)).status).toBe(403);
});
it("derives evaluation from authenticated membership, no raw user or cohort identifiers returned", async () => {
  // DDL first use then the state query, using a resolver keyed to contents, not counts.
  stub.execute.mockImplementation(async q=>({rows:dialect.sqlToQuery(q).sql.includes("FROM mrb_launch_members m JOIN mrb_launch_cohorts c ON c.id=m.cohort_id")?[state]:[]}));
  const response=await call(route+"/me","learner","synthetic-A");
  expect(response.status).toBe(200);
  const body=await response.json();
  expect(body).toMatchObject({phase:"before",beforeSaved:false,afterSaved:false});
  expect(JSON.stringify(body)).not.toContain("cohort-A");
  expect(body.questions).toHaveLength(4);
  const lookup=dialect.sqlToQuery(stub.execute.mock.calls.at(-1)[0]);
  expect(lookup.sql).toContain("WHERE m.learner_id=");
  expect(lookup.params).toContain("synthetic-A");
});
it("rejects spoofed input and a baseline after starting real practice",async()=>{
  const body = {answers:[0,1,2,3]};
  expect((await call(route+"/me/before","learner","a","mrb",false,"POST",{...body,cohortId:"B"})).status).toBe(400);
  const execute=transaction([{...state,hasPractice:true}]);
  expect((await call(route+"/me/before","learner","a","mrb",false,"POST",body)).status).toBe(409);
  expect(execute).toHaveBeenCalledTimes(1);
});
it("stores one check-in keyed to membership and returns success without another insert on retry",async()=>{
  const body = {answers:[0,1,2,3]};
  const exec=transaction([state],[{open:true}],[],[{...state,beforeSaved:true}]);
  expect(await (await call(route+"/me/before","learner","a","mrb",false,"POST",body)).json()).toEqual({saved:true});
  const insert=dialect.sqlToQuery(exec.mock.calls[2][0]);
  expect(insert.sql).toContain("ON CONFLICT (cohort_id,learner_id,phase,version) DO NOTHING");
  expect(insert.params).toContain("cohort-A");
  expect(insert.params).toContain("a");
  expect(await (await call(route+"/me/before","learner","a","mrb",false,"POST",body)).json()).toEqual({saved:true});
  expect(exec).toHaveBeenCalledTimes(4);
});
it("does not accept premature end check-in; accepts it after owner date",async()=>{
  const body = {answers:[0,1,2,3],reflection:"I sought feedback."};
  let exec=transaction([state]);
  expect((await call(route+"/me/after","learner","a","mrb",false,"POST",body)).status).toBe(409);
  expect(exec).toHaveBeenCalledTimes(1);
  exec=transaction([{...state,ended:true}],[{open:true}],[]);
  expect((await call(route+"/me/after","learner","a","mrb",false,"POST",body)).status).toBe(200);
  expect(exec).toHaveBeenCalledTimes(3);
});
it("rejects responses after the deadline even if the initial phase was valid",async()=>{
  const exec=transaction([{...state,ended:true}],[{open:false}]);
  expect((await call(route+"/me/after","learner","a","mrb",false,"POST",{answers:[0,1,2,3]})).status).toBe(409);
  expect(exec).toHaveBeenCalledTimes(2);
});
it("reports assigned cohort aggregates only, rejects other lead and admin",async()=>{
  expect((await call(route+"/cohorts/B","mrb_admin")).status).toBe(403);
  expect((await call(route+"/cohorts/B","mrb_programme_lead","lead-A","other")).status).toBe(403);
  let exec=transaction([]);
  expect((await call(route+"/cohorts/B","mrb_programme_lead","lead-A")).status).toBe(404);
  const lookup=dialect.sqlToQuery(exec.mock.calls[0][0]);
  expect(lookup.sql).toContain("c.lead_id=");
  expect(lookup.params).toContain("lead-A");
  const past={id:"A",startedAt:"2025-01-01",endOpensAt:"2025-02-01",reportAt:"2025-02-15"};
  const future={...past,endOpensAt:"2099-01-01",reportAt:"2099-01-15"};
  exec=transaction([future]);
  expect((await (await call(route+"/cohorts/A","mrb_programme_lead","lead-A")).json()).summary).toBeNull();
  expect(exec).toHaveBeenCalledTimes(1); // No live count or answers are even queried.
  exec=transaction([past],[],Array(10).fill({before:[0,1,2,3],after:[3,3,3,4],reflection:"PRIVATE"}),[]);
  const body=await (await call(route+"/cohorts/A","mrb_programme_lead","lead-A")).json();
  expect(body.summary.questions[0]).toMatchObject({matched:10,beforeOften:0,afterOften:100});
  expect(JSON.stringify(body)).not.toContain("PRIVATE");
  const sql=dialect.sqlToQuery(exec.mock.calls[2][0]);
  expect(sql.sql).not.toContain("reflection");
  expect(sql.params).toContain("A");
  expect(dialect.sqlToQuery(exec.mock.calls[3][0]).sql).toContain("INSERT INTO mrb_checkin_reports");
  exec=transaction([past],[{summary:body.summary}]);
  expect((await (await call(route+"/cohorts/A","mrb_programme_lead","lead-A")).json()).summary).toEqual(body.summary);
  expect(exec).toHaveBeenCalledTimes(2); // Repeated views never recompute from changing data.

});
it("only owner sets end dates; cannot configure started cohorts",async()=>{
  const body={endDate:"2099-01-01"};
  expect((await call(route+"/cohorts/A","mrb_programme_lead","lead-A","mrb",false,"PUT",body)).status).toBe(403);
  expect((await call(route+"/cohorts/A","super_admin","owner","mrb",true,"PUT",body)).status).toBe(403);
  expect((await call(route+"/cohorts/A","super_admin","owner","mrb",false,"PUT",{endDate:"2026-02-30"})).status).toBe(400);
  let exec=transaction([]);
  expect((await call(route+"/cohorts/A","super_admin","owner","mrb",false,"PUT",body)).status).toBe(409);
  expect(exec).toHaveBeenCalledTimes(1);
  exec=transaction([{id:"A"}],[]);
  expect((await call(route+"/cohorts/A","super_admin","owner","mrb",false,"PUT",body)).status).toBe(200);
  const lookup=dialect.sqlToQuery(exec.mock.calls[0][0]);
  expect(lookup.sql).toContain("started_at IS NULL");
});

it("returns the requested UTC programme day even when PostgreSQL sends a previous-day offset", async () => {
  const exec=transaction([{id:"A",startedAt:null,endOpensAt:"2099-06-29T17:00:00-07:00",reportAt:"2099-07-13T17:00:00-07:00"}]);
  const response=await call(route+"/cohorts/A","super_admin","owner");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    owner:true,endOpensAt:"2099-06-30T00:00:00.000Z",
    reportAt:"2099-07-14T00:00:00.000Z",summary:null
  });
  expect(dialect.sqlToQuery(exec.mock.calls[0][0]).sql).toContain("interval '24 hours'");
});
