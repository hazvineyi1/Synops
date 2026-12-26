import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const stub = vi.hoisted(() => ({ execute: vi.fn(), upload: vi.fn(), transaction: vi.fn() }));
vi.mock("@workspace/db", () => ({ db: { execute: stub.execute, transaction: stub.transaction } }));
vi.mock("@workspace/integrations-anthropic-ai", () => ({ anthropic: {} }));
vi.mock("../lib/audit", () => ({ logAudit: vi.fn() }));
vi.mock("../lib/supabaseStorage", () => ({
  storageEnabled: () => true, uploadObject: stub.upload,
}));
vi.mock("../middlewares/requireAuth", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    const account = req.header("X-Fixture-Role");
    if (!account) return res.sendStatus(401);
    req.userId = account;
    req.dbUser = {partnerId:"mrb-fixture",role:"learner"};
    next();
  },
  requireSuperAdmin: (_req: unknown, res: any) => res.sendStatus(403),
}));
import practice from "./practice";

let server: Server;
let base: string;
const originalMode = process.env.HUB_MODE;
const collection = "/practice/me/credentials/fixture/evidence";
const download = "/practice/evidence/fictional-old-file/download";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(practice);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});
beforeEach(() => { process.env.HUB_MODE = "mrb"; vi.resetAllMocks(); });
afterAll(async () => {
  if (originalMode === undefined) delete process.env.HUB_MODE;
  else process.env.HUB_MODE = originalMode;
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
});

function call(path: string, role?: string, method = "GET", payload?: unknown) {
  return fetch(base + path, { method,
    headers: { ...(role ? { "X-Fixture-Role": role } : {}), ...(payload ? { "Content-Type": "application/json" } : {}) },
    body: payload ? JSON.stringify(payload) : undefined,
  });
}

describe("MRB reflection save retries", () => {
  const path = "/practice/me/credentials/fixture/reflections";
  const id = "7df5a98e-d395-4b99-ae2a-d325fc727425";
  const draft = { requestId: id, stage: "action", content: "Fictional retry check" };
  it("returns the original entry after a repeated request", async () => {
    const candidate = { rows: [{ id: "fixture" }] };
    const stored = { id, content: draft.content };
    stub.execute.mockResolvedValueOnce(candidate).mockResolvedValueOnce({ rows: [stored] })
      .mockResolvedValueOnce(candidate).mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [stored] });
    const initial = await call(path, "learner", "POST", draft);
    const retry = await call(path, "learner", "POST", draft);
    expect(initial.status).toBe(201);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(await initial.json());
  });
  it("rejects a conflicting retry without returning another entry", async () => {
    stub.execute.mockResolvedValueOnce({ rows: [{ id: "fixture" }] })
      .mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    const retry = await call(path, "learner", "POST", draft);
    expect(retry.status).toBe(409);
    expect(await retry.json()).not.toHaveProperty("id");
  });
});

describe("MRB expectation and outcome save", () => {
  const path = "/practice/me/credentials/fixture/reflections/expectation-outcome";
  const pair = { expectation: "Fictional expectation", outcome: "Fictional outcome",
    expectationId: "7df5a98e-d395-4b99-ae2a-d325fc727425", outcomeId: "20c1c50f-87af-414c-b97f-422b3b26ad2b" };
  const own = { rows: [{ id: "fixture" }] };
  const empty = { rows: [] };
  const transaction = (execute: ReturnType<typeof vi.fn>) => stub.transaction.mockImplementation((run) => run({ execute }));

  it("returns success when the exact queued pair is retried after a committed save", async () => {
    const execute = vi.fn().mockResolvedValueOnce(own).mockResolvedValueOnce(empty).mockResolvedValueOnce(own)
      .mockResolvedValueOnce(empty).mockResolvedValueOnce(own)
      .mockResolvedValueOnce(own).mockResolvedValueOnce(empty).mockResolvedValueOnce(own)
      .mockResolvedValueOnce(empty).mockResolvedValueOnce(own);
    transaction(execute);
    expect((await call(path, "learner", "POST", pair)).status).toBe(200);
    expect((await call(path, "learner", "POST", pair)).status).toBe(200);
    expect(stub.transaction).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(10);
  });

  it("rejects the entire transaction when writing the outcome is interrupted", async () => {
    const execute = vi.fn().mockResolvedValueOnce(own).mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(own).mockRejectedValueOnce(new Error("fixture interruption"));
    transaction(execute);
    expect((await call(path, "learner", "POST", pair)).status).toBe(503);
    const failed = stub.transaction.mock.results[0]?.value;
    await expect(failed).rejects.toThrow("fixture interruption");
    expect(stub.execute).not.toHaveBeenCalled();
  });
});

describe("MRB evidence stays in the official portal", () => {
  it.each(["learner", "another-learner", "tutor", "admin"])("declines the obsolete Hub download for %s before loading data", async (role) => {
    expect((await call(download, role)).status).toBe(410);
    expect(stub.execute).not.toHaveBeenCalled();
  });
  it("keeps authentication on the retired route", async () => {
    expect((await call(download)).status).toBe(401);
  });
  it("declines both evidence writers without touching any storage", async () => {
    expect((await call(collection, "learner", "POST", { kind: "link", url: "https://example.invalid" })).status).toBe(410);
    expect((await call(collection + "/upload", "learner", "POST", { filename: "fictional.txt", dataBase64: "ZmljdGlvbmFs" })).status).toBe(410);
    expect(stub.upload).not.toHaveBeenCalled();
    expect(stub.execute).not.toHaveBeenCalled();
  });
  it("returns no old evidence or URLs to the fixture owner", async () => {
    stub.execute.mockResolvedValueOnce({ rows: [{ id: "fixture" }] });
    const r = await call(collection, "learner");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(await r.json()).toEqual([]);
    expect(stub.execute).toHaveBeenCalledTimes(1);
  });
  it("does not allow an unrelated learner to list the portfolio", async () => {
    stub.execute.mockResolvedValueOnce({ rows: [] });
    expect((await call(collection, "another-learner")).status).toBe(404);
  });
  it("disables portfolio review and pre-screen before fetching evidence", async () => {
    expect((await call("/practice/portfolio/fixture", "admin")).status).toBe(410);
    expect((await call("/practice/portfolio/fixture/prescreen", "admin", "POST")).status).toBe(410);
    expect(stub.execute).not.toHaveBeenCalled();
  });
  it("keeps standard Praxis evidence listing available", async () => {
    delete process.env.HUB_MODE;
    stub.execute.mockResolvedValueOnce({ rows: [{ id: "fixture" }] })
      .mockResolvedValueOnce({ rows: [{ id: "standard-text-evidence", kind: "text" }] });
    expect(await (await call(collection, "learner")).json()).toEqual([{ id: "standard-text-evidence", kind: "text" }]);
  });
});


describe("MRB witness evidence stays in the official portal", () => {
  it.each(["GET", "POST"])("rejects legacy public witness %s without loading data", async (method) => {
    const r = await call("/practice/attest/fixture-old-token", undefined, method);
    expect(r.status).toBe(410);
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(stub.execute).not.toHaveBeenCalled();
  });
  it.each(["GET", "POST"])("blocks MRB witness %s before loading any candidate data", async (method) => {
    expect((await call("/practice/me/credentials/fixture/attestations", "learner", method)).status).toBe(410);
    expect(stub.execute).not.toHaveBeenCalled();
  });
  it("does not expose or delete old witness data through the retired direct link", async () => {
    expect((await call("/practice/me/attestations/fixture", "learner", "DELETE")).status).toBe(410);
    expect(stub.execute).not.toHaveBeenCalled();
  });
  it("preserves ordinary Praxis witness-link functionality", async () => {
    delete process.env.HUB_MODE;
    stub.execute.mockResolvedValueOnce({rows:[{status:"pending",prompt:"Fictional test"}]});
    const r=await call("/practice/attest/fixture-public-token");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({status:"pending",prompt:"Fictional test"});
  });
});

describe("MRB portfolio theory choices are self-only",()=>{
 const path="/practice/me/credentials/fixture/portfolio-theories";
 it("requires authentication and denies a foreign credential before reading its selections",async()=>{
  expect((await call(path)).status).toBe(401);
  stub.execute.mockResolvedValueOnce({rows:[]});
  expect((await call(path,"foreign")).status).toBe(404);
  expect(stub.execute).toHaveBeenCalledTimes(1);
 });
 it("returns own saved choices, uncached",async()=>{
  const selection={content:"Phenomenon: fictional\nLens chosen: test",created_at:"2026-12-26"};
  stub.execute.mockResolvedValueOnce({rows:[{id:"fixture"}]}).mockResolvedValueOnce({rows:[selection]});
  const response=await call(path,"learner");expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");expect(await response.json()).toEqual([selection]);
 });
});
