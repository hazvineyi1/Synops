import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendSetPasswordEmail } from "./email";

const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubEnv("RESEND_API_KEY", "synthetic-stub");
  vi.stubEnv("EMAIL_FROM", "MRB QA <no-reply@example.invalid>");
  vi.stubGlobal("fetch", fetchMock.mockResolvedValue(new Response("", { status: 200 })));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("uses MRB invitation identity in subject, HTML, and plain text while preserving expiry and recovery", async () => {
  vi.stubEnv("HUB_MODE", "mrb");
  const result=await sendSetPasswordEmail("synthetic@example.invalid","Fictional","https://example.invalid/reset-password?token=fictional","invite",72);
  expect(result.ok).toBe(true);
  const body=JSON.parse(fetchMock.mock.calls[0][1].body);
  expect(body.subject).toBe("You're invited to the MRB Practice Hub");
  expect(body.html).toContain(body.subject);
  expect(body.text).toContain(body.subject);
  expect(body.text).toContain("72 hours");
  expect(body.text).toContain("Forgot password");
});

it("identifies MRB in reset email without changing other brand subjects", async () => {
  vi.stubEnv("HUB_MODE","mrb");
  await sendSetPasswordEmail("synthetic@example.invalid",null,"https://example.invalid/reset","reset");
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).subject).toBe("Reset your MRB Practice Hub password");
  vi.stubEnv("HUB_MODE","");
  await sendSetPasswordEmail("synthetic@example.invalid",null,"https://example.invalid/reset","invite");
  expect(JSON.parse(fetchMock.mock.calls[1][1].body).subject).toBe("You've been given access to Praxis");
  await sendSetPasswordEmail("synthetic@example.invalid",null,"https://example.invalid/reset","reset");
  expect(JSON.parse(fetchMock.mock.calls[2][1].body).subject).toBe("Reset your Praxis password");
});
