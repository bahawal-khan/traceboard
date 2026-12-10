import { describe, expect, it, vi } from "vitest";
import { sendAlertEmail, EMAIL } from "@/lib/guard/email";
import type { AlertDraft } from "@/lib/guard/alerts";
import { createAlertNotifier, type NotifierDeps } from "@/lib/guard/notify";
import { decryptWebhookSecret, encryptWebhookSecret } from "@/lib/guard/secret";
import { createLogger } from "@/lib/logger";
import type { RaiseResult } from "@/lib/repo/alerts";
import { issueCtx, type ApiKeyCtx } from "@/lib/repo/tenant";

const PID = "11111111-1111-4111-8111-111111111111";
const ctx = issueCtx<ApiKeyCtx>({ kind: "apiKey", ownerId: null, projectIds: [PID], keyId: "22222222-2222-4222-8222-222222222222", scopes: ["ingest"], readOnly: false });
const draft = (key = "budget:b1:2026-12-10"): AlertDraft => ({ type: "budget_exceeded", severity: "critical", message: "msg", dedupeKey: key, data: { budget_id: "b1" } });
const targets = (o: Partial<RaiseResult["targets"]> = {}): RaiseResult["targets"] => ({ webhookUrl: null, webhookSecretEnc: null, alertEmail: null, ...o });

function setup(over: Partial<NotifierDeps> = {}, raised: RaiseResult | ((d: readonly AlertDraft[]) => RaiseResult) = (d) => ({ raised: d.map((x, i) => ({ id: `a${i}`, createdAt: "2026-12-10T10:00:00.000Z", draft: x })), targets: targets() })) {
  const logs: string[] = [];
  const deps = {
    raise: vi.fn(async (_c: ApiKeyCtx, d: readonly AlertDraft[]) => (typeof raised === "function" ? raised(d) : raised)),
    record: vi.fn(async () => {}),
    decryptSecret: vi.fn((enc: string) => `secret-of-${enc}`),
    sendWebhook: vi.fn(async () => ({ ok: true as const, status: 200 })),
    sendEmail: vi.fn(async () => ({ ok: true as const })),
    log: createLogger({}, { minLevel: "debug", sink: (l) => void logs.push(l) }),
    ...over,
  } satisfies NotifierDeps;
  return { deps, notify: createAlertNotifier(deps), logs };
}

describe("alert notifier", () => {
  it("raises, delivers to the webhook and email, and records both outcomes", async () => {
    const { deps, notify } = setup({}, (d) => ({ raised: [{ id: "a1", createdAt: "2026-12-10T10:00:00.000Z", draft: d[0]! }], targets: targets({ webhookUrl: "https://example.com/h", webhookSecretEnc: "enc", alertEmail: "me@example.com" }) }));
    await notify(ctx, [draft()]);
    expect(deps.sendWebhook).toHaveBeenCalledWith("https://example.com/h", "secret-of-enc", expect.objectContaining({ id: "a1", type: "alert.created", body: expect.objectContaining({ project_id: PID, type: "alert.created" }) }));
    expect(deps.sendEmail).toHaveBeenCalledWith("me@example.com", expect.objectContaining({ dedupeKey: "budget:b1:2026-12-10" }));
    expect(deps.record).toHaveBeenCalledWith(ctx, [{ id: "a1", webhook: "sent", email: "sent" }]);
  });

  it("delivers nothing and records nothing when no channel is configured", async () => {
    const { deps, notify } = setup();
    await notify(ctx, [draft()]);
    expect(deps.sendWebhook).not.toHaveBeenCalled();
    expect(deps.sendEmail).not.toHaveBeenCalled();
    expect(deps.record).not.toHaveBeenCalled();
  });

  it("only alerts that were really inserted are delivered (an alert that already existed is not sent again)", async () => {
    const { deps, notify } = setup({}, { raised: [], targets: targets({ webhookUrl: "https://example.com/h", webhookSecretEnc: "enc" }) });
    await notify(ctx, [draft()]);
    expect(deps.sendWebhook).not.toHaveBeenCalled();
  });

  it("a failed channel is recorded as failed and logged without the URL, the secret or the response", async () => {
    const { deps, notify, logs } = setup(
      { sendWebhook: vi.fn(async () => ({ ok: false as const, reason: "status" as const, status: 500 })), sendEmail: vi.fn(async () => ({ ok: false as const, reason: "timeout" as const })) },
      (d) => ({ raised: [{ id: "a1", createdAt: "2026-12-10T10:00:00.000Z", draft: d[0]! }], targets: targets({ webhookUrl: "https://example.com/private-path?token=abc", webhookSecretEnc: "enc", alertEmail: "me@example.com" }) }),
    );
    await notify(ctx, [draft()]);
    expect(deps.record).toHaveBeenCalledWith(ctx, [{ id: "a1", webhook: "failed", email: "failed" }]);
    const text = logs.join("\n");
    expect(text).toContain("alert webhook failed");
    for (const leak of ["private-path", "token=abc", "secret-of-enc", "me@example.com"]) expect(text).not.toContain(leak);
  });

  it("a secret that cannot be decrypted marks the webhook failed instead of sending unsigned", async () => {
    const { deps, notify } = setup(
      { decryptSecret: vi.fn(() => { throw new Error("bad"); }) },
      (d) => ({ raised: [{ id: "a1", createdAt: "2026-12-10T10:00:00.000Z", draft: d[0]! }], targets: targets({ webhookUrl: "https://example.com/h", webhookSecretEnc: "enc" }) }),
    );
    await notify(ctx, [draft()]);
    expect(deps.sendWebhook).not.toHaveBeenCalled();
    expect(deps.record).toHaveBeenCalledWith(ctx, [{ id: "a1", webhook: "failed", email: null }]);
  });

  it("email is skipped when the deployment has no email (sendEmail null) and the address stays untouched", async () => {
    const { deps, notify } = setup({ sendEmail: null }, (d) => ({ raised: [{ id: "a1", createdAt: "x", draft: d[0]! }], targets: targets({ alertEmail: "me@example.com" }) }));
    await notify(ctx, [draft()]);
    expect(deps.record).not.toHaveBeenCalled();
  });

  it("an email that reports itself disabled records nothing and is not logged as a failure", async () => {
    const { deps, notify, logs } = setup({ sendEmail: vi.fn(async () => ({ ok: false as const, reason: "disabled" as const })) }, (d) => ({ raised: [{ id: "a1", createdAt: "x", draft: d[0]! }], targets: targets({ alertEmail: "me@example.com" }) }));
    await notify(ctx, [draft()]);
    expect(deps.record).not.toHaveBeenCalled();
    expect(logs.join("\n")).not.toContain("alert email failed");
  });

  it("never throws: a failing database is logged and swallowed", async () => {
    const { notify, logs } = setup({ raise: vi.fn(async () => { throw new Error("db down postgres://secret@host/db"); }) });
    await expect(notify(ctx, [draft()])).resolves.toBeUndefined();
    expect(logs.join("\n")).toContain("raising alerts failed");
    expect(logs.join("\n")).not.toContain("secret@host");
  });

  it("an alert cause that this instance already handled is not sent to the database again (per-instance throttle)", async () => {
    const { deps, notify } = setup();
    await notify(ctx, [draft()]);
    await notify(ctx, [draft()]);
    await notify(ctx, [draft(), draft("budget:b2:2026-12-10")]);
    expect(deps.raise).toHaveBeenCalledTimes(2);
    expect((deps.raise as ReturnType<typeof vi.fn>).mock.calls[1]![1]).toHaveLength(1);
  });

  it("does nothing for an empty list", async () => {
    const { deps, notify } = setup();
    await notify(ctx, []);
    expect(deps.raise).not.toHaveBeenCalled();
  });
});

describe("alert email (Resend)", () => {
  const ok = () => vi.fn(async () => new Response("{}", { status: 200 }));
  it("posts plain text to Resend with the key as a bearer token and never follows a redirect", async () => {
    const f = ok();
    expect(await sendAlertEmail("me@example.com", "My project", draft(), { apiKey: "re_test", from: "TraceBoard <a@b.co>", fetch: f as never })).toEqual({ ok: true });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(EMAIL.endpoint);
    expect(init.redirect).toBe("manual");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer re_test");
    const sent = JSON.parse(init.body as string);
    expect(sent).toMatchObject({ from: "TraceBoard <a@b.co>", to: ["me@example.com"] });
    expect(sent.subject).toBe("[TraceBoard] Budget blocked: My project");
    expect(sent.text).toContain("msg");
    expect(sent).not.toHaveProperty("html");
  });
  it("is disabled without a key, and classifies failures without throwing", async () => {
    expect(await sendAlertEmail("a@b.co", null, draft(), { apiKey: "", from: "x" })).toEqual({ ok: false, reason: "disabled" });
    expect(await sendAlertEmail("a@b.co", null, draft(), { apiKey: "k", from: "x", fetch: vi.fn(async () => new Response("no", { status: 422 })) as never })).toEqual({ ok: false, reason: "status", status: 422 });
    expect(await sendAlertEmail("a@b.co", null, draft(), { apiKey: "k", from: "x", fetch: vi.fn(async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); }) as never })).toEqual({ ok: false, reason: "timeout" });
    expect(await sendAlertEmail("a@b.co", null, draft(), { apiKey: "k", from: "x", fetch: vi.fn(async () => { throw new Error("down"); }) as never })).toEqual({ ok: false, reason: "network" });
  });
});

describe("webhook secret at rest", () => {
  const key = Buffer.alloc(32, 5);
  it("round-trips, is not the plaintext, and is bound to its project", () => {
    const enc = encryptWebhookSecret("whsec_abc", PID, key);
    expect(enc).not.toContain("whsec_abc");
    expect(decryptWebhookSecret(enc, PID, key)).toBe("whsec_abc");
    expect(() => decryptWebhookSecret(enc, "22222222-2222-4222-8222-222222222222", key)).toThrow();
    expect(() => decryptWebhookSecret(enc, PID, Buffer.alloc(32, 6))).toThrow();
  });
});
