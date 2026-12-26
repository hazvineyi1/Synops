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
const route = "/mrb-admin/cohort-start";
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
function call(path: string, role?: string, user = "lead", partner = "mrb", preview = false, body: unknown = {}) {
  return fetch(base + path, { method: "POST", headers: {
    ...(role ? { "X-QA-Role": role } : {}), "X-QA-User": user, "X-QA-Partner": partner,
    ...(preview ? { "X-QA-Preview": "owner" } : {}), "Content-Type": "application/json",
  }, body: JSON.stringify(body) });
}
function transaction(...results: unknown[][]) {
  const execute = vi.fn();
  for (const rows of results) execute.mockResolvedValueOnce({ rows });
  stub.transaction.mockImplementation(fn => fn({ execute }));
  return execute;
}
const startedAt = "2026-12-22T06:00:00.000Z";

it("does not accept unauthenticated, admin-preview, wrong-tenant, or unrelated-role starts", async () => {
  expect((await call(route + "/a")).status).toBe(401);
  expect((await call(route + "/a", "mrb_admin")).status).toBe(403);
  expect((await call(route + "/a", "learner")).status).toBe(403);
  expect((await call(route + "/a", "super_admin")).status).toBe(403);
  expect((await call(route + "/a", "mrb_programme_lead", "lead", "other")).status).toBe(403);
  expect((await call(route + "/a", "mrb_programme_lead", "lead", "mrb", true)).status).toBe(403);
  expect(stub.transaction).not.toHaveBeenCalled();
});
it("does not let a lead prepare a roster or start a cohort assigned to another lead", async () => {
  expect((await call(route, "mrb_programme_lead")).status).toBe(403);
  const execute = transaction([]);
  expect((await call(route + "/b", "mrb_programme_lead", "lead-a")).status).toBe(404);
  const lookup = dialect.sqlToQuery(execute.mock.calls[0][0]);
  expect(lookup.sql).toContain("AND lead_id");
  expect(lookup.params).toEqual(["b", "mrb", "lead-a"]);
  expect(execute).toHaveBeenCalledTimes(1);
});
it("starts one roster and not the catalogue, and a repeat makes no further change", async () => {
  const execute = transaction([{ id: "a", started_at: null }], [{ id: "fake-learner", eligible: true }],
    [{ id: "fake-learner" }], [{ started_at: startedAt }], [{ id: "a", started_at: startedAt }]);
  const first = await call(route + "/a", "mrb_programme_lead");
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ startedAt });
  const update = dialect.sqlToQuery(execute.mock.calls[2][0]);
  expect(update.sql).toContain("AND id IN (SELECT learner_id FROM mrb_launch_members WHERE cohort_id");
  expect(update.params).toEqual(["mrb", "a"]);
  expect(await (await call(route + "/a", "mrb_programme_lead")).json()).toEqual({ startedAt });
  expect(execute).toHaveBeenCalledTimes(5);
  expect(stub.audit).toHaveBeenCalledTimes(1);
});
it("does not start any learner on a stale or empty roster", async () => {
  const execute = transaction([{ id: "a", started_at: null }], [{ id: "fake", eligible: false }]);
  expect((await call(route + "/a", "mrb_programme_lead")).status).toBe(409);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(stub.audit).not.toHaveBeenCalled();
});

it("identifies an ineligible lead email without preparing a roster", async () => {
 const execute=transaction([]);
 const r=await call(route,"super_admin","owner","mrb",false,{label:"Fictional",leadEmail:"wrong@example.test",emails:["learner@example.test"]});
 expect(r.status).toBe(409);expect((await r.json()).error).toContain("wrong@example.test");expect(execute).toHaveBeenCalledTimes(1);
});
it("identifies only the ineligible submitted learner addresses", async () => {
 const execute=transaction([{id:"lead"}],[{id:"eligible",email:"ok@example.test"}]);
 const r=await call(route,"super_admin","owner","mrb",false,{label:"Fictional",leadEmail:"lead@example.test",emails:["ok@example.test","wrong@example.test"]});
 expect(r.status).toBe(409);const error=(await r.json()).error;expect(error).toContain("wrong@example.test");expect(error).not.toContain("ok@example.test");expect(execute).toHaveBeenCalledTimes(2);
});
it("identifies malformed input before querying the database", async () => {
 const r=await call(route,"super_admin","owner","mrb",false,{label:"Fictional",leadEmail:"lead@example.test",emails:["bad"]});
 expect(r.status).toBe(400);expect((await r.json()).error).toContain("bad");expect(stub.transaction).not.toHaveBeenCalled();
});
