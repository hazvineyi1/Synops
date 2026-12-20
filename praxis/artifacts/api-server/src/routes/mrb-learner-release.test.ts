import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inArray, sql } from "drizzle-orm";

// Only run against the disposable local database explicitly provisioned by CI.
const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
const isolated = !!url && ["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname === "/praxis_test";
const run = describe.runIf(isolated);
run("MRB learner release: sign-in and learning sets", () => {
  const tag = randomUUID();
  const a = "mrb-set-a-" + tag, b = "mrb-set-b-" + tag;
  const eA = a + "@example.invalid", eB = b + "@example.invalid";
  const own = "qa-own-" + tag, other = "qa-other-" + tag;
  const password = randomUUID();
  let server: Server;
  let base: string, cookieA: string, cookieB: string;
  let dbMod: typeof import("@workspace/db");

  async function signIn(email: string) {
    const result = await fetch(base + "/auth/login", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({email,password}),
    });
    expect(result.status).toBe(200);
    const cookie = result.headers.getSetCookie().find(x => x.startsWith("praxis_session="));
    expect(cookie).toBeDefined();
    await result.text();
    return cookie!.split(";")[0];
  }

  beforeAll(async () => {
    process.env.HUB_MODE = "mrb";
    process.env.SESSION_SECRET ??= "isolated-testing-only-secret-mrb";
    dbMod = await import("@workspace/db");
    const { hashPassword } = await import("../lib/auth");
    const { db, usersTable } = dbMod;
    await db.insert(usersTable).values([
      {id: a, email: eA, role: "learner", status: "active", passwordHash: hashPassword(password)},
      {id: b, email: eB, role: "learner", status: "active", passwordHash: hashPassword(password)},
    ]);
    const {runPracticeDDL} = await import("./practice");
    await runPracticeDDL();
    await db.execute(sql`INSERT INTO learning_sets(id,title) VALUES (${own}, 'Fictional assigned group'), (${other}, 'Fictional other group')`);
    await db.execute(sql`INSERT INTO learning_set_members(set_id,user_id) VALUES (${own}, ${a})`);
    const app = (await import("../app")).default;
    server = await new Promise<Server>((resolve) => {
      const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api";
    cookieA = await signIn(eA);
    cookieB = await signIn(eB);
  }, 20000);

  afterAll(async () => {
    if (server) await new Promise<void>((done) => server.close(() => done()));
    if (!dbMod) return;
    const {db,authSessionsTable,usersTable} = dbMod;
    await db.execute(sql`DELETE FROM learning_set_members WHERE set_id = ${own}`).catch(() => {});
    await db.execute(sql`DELETE FROM learning_sets WHERE id IN (${own},${other})`).catch(() => {});
    await db.delete(authSessionsTable).where(inArray(authSessionsTable.userId,[a,b])).catch(() => {});
    await db.delete(usersTable).where(inArray(usersTable.id,[a,b])).catch(() => {});
  });

  const sets = (cookie?: string) => fetch(base + "/practice/sets/mine", {headers: cookie ? {cookie} : {}});
  it("lists only the learner's assigned group after normal login", async () => {
    const response = await sets(cookieA);
    expect(response.status).toBe(200);
    expect((await response.json()).map((x: {id: string}) => x.id)).toEqual([own]);
  });
  it("shows an empty list, not Unauthorized, to an enrolled user without a group", async () => {
    const response = await sets(cookieB);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });
  it("still directs a signed-out browser to authenticate", async () => {
    const response = await sets();
    expect(response.status).toBe(401);
    await response.text();
  });
});
