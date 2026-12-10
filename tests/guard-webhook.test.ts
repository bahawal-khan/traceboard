import { describe, expect, it, vi } from "vitest";
import { alertEventBody, deliverWebhook, type Resolved, isBlockedAddress, isBlockedV4, isBlockedV6, newWebhookSecret, parseWebhookUrl, sign, verifySignature, WEBHOOK, type HttpPoster, type Resolver } from "@/lib/guard/webhook";

const PUBLIC = [{ address: "93.184.216.34", family: 4 as const }];
const event = { id: "evt-1", type: "alert.created", body: { hello: "world" } };

describe("address policy", () => {
  it.each([
    "0.0.0.0", "10.0.0.1", "10.255.255.255", "127.0.0.1", "127.1.2.3", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "100.64.0.1", "100.127.255.255", "192.0.0.1", "192.0.2.5", "198.18.0.1", "198.51.100.9", "203.0.113.7", "224.0.0.1", "255.255.255.255",
  ])("blocks the IPv4 address %s", (a) => expect(isBlockedV4(a)).toBe(true));

  it.each(["8.8.8.8", "93.184.216.34", "172.15.0.1", "172.32.0.1", "100.63.0.1", "100.128.0.1", "1.1.1.1"])("allows the public IPv4 address %s", (a) => expect(isBlockedV4(a)).toBe(false));

  it.each([
    "::", "::1", "::ffff:127.0.0.1", "::ffff:10.1.2.3", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1",
    "2001:db8::1", "64:ff9b::7f00:1", "64:ff9b::a00:1", "::127.0.0.1", "0:0:0:0:0:0:0:1",
  ])("blocks the IPv6 address %s", (a) => expect(isBlockedV6(a)).toBe(true));

  it.each(["2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::808:808"])("allows the public IPv6 address %s", (a) => expect(isBlockedV6(a)).toBe(false));

  it("anything that is not an IP literal is blocked when asked as an address", () => {
    expect(isBlockedAddress("example.com")).toBe(true);
    expect(isBlockedAddress("999.1.1.1")).toBe(true);
    expect(isBlockedAddress("1.2.3")).toBe(true);
  });
});

describe("parseWebhookUrl", () => {
  it("accepts a public https URL (also with a path, a query and the default port)", () => {
    expect(parseWebhookUrl("https://example.com/hook?x=1").ok).toBe(true);
    expect(parseWebhookUrl("https://example.com:443/hook").ok).toBe(true);
    expect(parseWebhookUrl("https://8.8.8.8/hook").ok).toBe(true);
    expect(parseWebhookUrl("https://[2606:4700:4700::1111]/hook").ok).toBe(true);
  });

  it.each([
    ["http://example.com/x", "not_https"],
    ["ftp://example.com", "not_https"],
    ["javascript:alert(1)", "not_https"],
    ["not a url", "not_a_url"],
    ["", "not_a_url"],
    ["https://user:pw@example.com/", "credentials"],
    ["https://user@example.com/", "credentials"],
    ["https://example.com:8443/x", "port"],
    ["https://localhost/x", "private_address"],
    ["https://app.localhost/x", "private_address"],
    ["https://printer.local/x", "private_address"],
    ["https://db.internal/x", "private_address"],
    ["https://127.0.0.1/x", "private_address"],
    ["https://169.254.169.254/latest/meta-data", "private_address"],
    ["https://10.0.0.5/x", "private_address"],
    ["https://[::1]/x", "private_address"],
    ["https://[::ffff:127.0.0.1]/x", "private_address"],
    ["https://[fe80::1]/x", "private_address"],
    ["https://2130706433/x", "private_address"], // 127.0.0.1 as a decimal number: the URL parser turns it into the dotted form
    ["https://0x7f.0.0.1/x", "private_address"],
    [`https://example.com/${"a".repeat(WEBHOOK.maxUrlChars)}`, "too_long"],
  ])("refuses %s", (u, problem) => {
    const r = parseWebhookUrl(u);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toBe(problem);
  });
});

describe("signature", () => {
  it("is HMAC-SHA256 over timestamp.body, verifiable by a receiver, and rejects tampering and replay", () => {
    const secret = newWebhookSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const body = JSON.stringify({ a: 1 });
    const sig = sign(secret, 1_800_000_000, body);
    expect(sig).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(verifySignature(secret, 1_800_000_000, body, sig, 1_800_000_010)).toBe(true);
    expect(verifySignature(secret, 1_800_000_000, body + " ", sig, 1_800_000_010)).toBe(false); // body changed
    expect(verifySignature(secret, 1_800_000_001, body, sig, 1_800_000_010)).toBe(false); // timestamp changed
    expect(verifySignature("whsec_other", 1_800_000_000, body, sig, 1_800_000_010)).toBe(false); // wrong secret
    expect(verifySignature(secret, 1_800_000_000, body, sig, 1_800_000_000 + WEBHOOK.toleranceS + 1)).toBe(false); // replay: too old
    expect(verifySignature(secret, 1_800_000_000, body, sig, 1_800_000_000 - WEBHOOK.toleranceS - 1)).toBe(false); // from the future
    expect(verifySignature(secret, 1_800_000_000, body, "v1=short", 1_800_000_010)).toBe(false);
    expect(verifySignature(secret, Number.NaN, body, sig, 1_800_000_010)).toBe(false);
  });

  it("secrets are random", () => expect(newWebhookSecret()).not.toBe(newWebhookSecret()));
});

describe("deliverWebhook", () => {
  const resolve = (rows: Resolved[] = PUBLIC): Resolver => vi.fn(async () => rows);
  const poster = (status = 200): HttpPoster & ReturnType<typeof vi.fn> => vi.fn(async () => ({ status })) as never;

  it("posts the signed JSON to the address that passed the policy, with the documented headers", async () => {
    const post = poster();
    const r = await deliverWebhook("https://example.com/hook", "whsec_s", event, { resolve: resolve(), post, nowS: () => 1_800_000_000 });
    expect(r).toEqual({ ok: true, status: 200 });
    const [url, address, headers, body, timeout] = post.mock.calls[0]!;
    expect(String(url)).toBe("https://example.com/hook");
    expect(address).toEqual(PUBLIC[0]);
    expect(body).toBe('{"hello":"world"}');
    expect(timeout).toBe(WEBHOOK.timeoutMs);
    expect(headers).toMatchObject({ "Content-Type": "application/json", "X-TraceBoard-Event": "alert.created", "X-TraceBoard-Delivery": "evt-1", "X-TraceBoard-Timestamp": "1800000000" });
    expect(verifySignature("whsec_s", 1_800_000_000, body, headers["X-TraceBoard-Signature"]!, 1_800_000_001)).toBe(true);
  });

  it("refuses without resolving or connecting when the URL itself is not allowed", async () => {
    const res = resolve();
    const post = poster();
    for (const u of ["http://example.com", "https://127.0.0.1/x", "https://localhost/x", "nonsense"]) {
      const r = await deliverWebhook(u, "s", event, { resolve: res, post });
      expect(r.ok).toBe(false);
    }
    expect(res).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("refuses a name that resolves to a private address, also when only ONE of several answers is private (DNS rebinding trick)", async () => {
    const post = poster();
    for (const rows of [[{ address: "10.0.0.1", family: 4 as const }], [{ address: "127.0.0.1", family: 4 as const }], [{ address: "::1", family: 6 as const }],
      [...PUBLIC, { address: "169.254.169.254", family: 4 as const }], [{ address: "::ffff:10.0.0.1", family: 6 as const }]]) {
      expect(await deliverWebhook("https://evil.example/x", "s", event, { resolve: resolve(rows), post })).toEqual({ ok: false, reason: "private_address" });
    }
    expect(post).not.toHaveBeenCalled();
  });

  it("DNS failures and empty answers are reported, not thrown", async () => {
    const post = poster();
    expect(await deliverWebhook("https://nx.example/x", "s", event, { resolve: vi.fn(async () => { throw new Error("ENOTFOUND"); }), post })).toEqual({ ok: false, reason: "dns" });
    expect(await deliverWebhook("https://nx.example/x", "s", event, { resolve: resolve([]), post })).toEqual({ ok: false, reason: "dns" });
    expect(post).not.toHaveBeenCalled();
  });

  it("never follows a redirect and classifies the answer", async () => {
    expect(await deliverWebhook("https://example.com/x", "s", event, { resolve: resolve(), post: poster(302) })).toEqual({ ok: false, reason: "redirect", status: 302 });
    expect(await deliverWebhook("https://example.com/x", "s", event, { resolve: resolve(), post: poster(500) })).toEqual({ ok: false, reason: "status", status: 500 });
    expect(await deliverWebhook("https://example.com/x", "s", event, { resolve: resolve(), post: poster(204) })).toEqual({ ok: true, status: 204 });
  });

  it("network errors and timeouts do not throw and carry no error text", async () => {
    const timeout = vi.fn(async () => { throw Object.assign(new Error("secret host details"), { code: "ETIMEDOUT" }); });
    const down = vi.fn(async () => { throw new Error("ECONNREFUSED 10.1.1.1"); });
    expect(await deliverWebhook("https://example.com/x", "s", event, { resolve: resolve(), post: timeout as never })).toEqual({ ok: false, reason: "timeout" });
    expect(await deliverWebhook("https://example.com/x", "s", event, { resolve: resolve(), post: down as never })).toEqual({ ok: false, reason: "network" });
  });

  it("an IP literal host is checked directly (no DNS) and a public one is used as is", async () => {
    const res = resolve();
    const post = poster();
    expect(await deliverWebhook("https://8.8.8.8/x", "s", event, { resolve: res, post })).toEqual({ ok: true, status: 200 });
    expect(res).not.toHaveBeenCalled();
    expect(post.mock.calls[0]![1]).toEqual({ address: "8.8.8.8", family: 4 });
  });

  it("the alert body carries metadata only", () => {
    const body = alertEventBody({ id: "a1", createdAt: "2026-12-10T10:00:00.000Z" }, { type: "budget_exceeded", severity: "critical", message: "m", dedupeKey: "k", data: { budget_id: "b" } }, "p1");
    expect(body).toEqual({ id: "a1", type: "alert.created", created_at: "2026-12-10T10:00:00.000Z", project_id: "p1", alert: { type: "budget_exceeded", severity: "critical", message: "m", data: { budget_id: "b" } } });
  });
});
