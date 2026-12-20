import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const stub = vi.hoisted(() => ({ execute: vi.fn(), upload: vi.fn() }));
vi.mock("@workspace/db", () => ({ db: { execute: stub.execute } }));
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
