import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { AlertDraft } from "./alerts";

/**
 * Outgoing signed webhooks (docs/SECURITY.md: "https only, resolve DNS and block private/link-local ranges, short timeouts, no
 * redirects to private ranges", "outgoing webhooks HMAC-signed with timestamp and replay protection").
 *
 * Signature: HMAC-SHA256 over `<timestamp>.<raw body>` with the project's webhook secret, sent as
 *   X-TraceBoard-Timestamp: <unix seconds>      X-TraceBoard-Signature: v1=<hex>
 * A receiver recomputes it over the raw body and rejects a timestamp more than a few minutes old (replay protection);
 * `verifySignature` below is the reference implementation (also used by the tests).
 */
export const WEBHOOK = {
  timeoutMs: 5_000,
  maxUrlChars: 2_048,
  /** Receivers should reject older timestamps than this. */
  toleranceS: 300,
  userAgent: "TraceBoard-Webhook/1",
  secretPrefix: "whsec_",
} as const;

export function newWebhookSecret(): string {
  return WEBHOOK.secretPrefix + randomBytes(32).toString("base64url");
}

export function sign(secret: string, timestampS: number, body: string): string {
  return "v1=" + createHmac("sha256", secret).update(`${timestampS}.${body}`).digest("hex");
}

/** Reference verifier for receivers: constant-time compare, and the timestamp must be within the tolerance. */
export function verifySignature(secret: string, timestampS: number, body: string, signature: string, nowS: number, toleranceS: number = WEBHOOK.toleranceS): boolean {
  if (!Number.isFinite(timestampS) || Math.abs(nowS - timestampS) > toleranceS) return false;
  const expected = Buffer.from(sign(secret, timestampS, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// ---- address policy ----------------------------------------------------------------------------------------------------

const v4 = (a: string): number[] | null => {
  const p = a.split(".");
  if (p.length !== 4) return null;
  const n = p.map((x) => (/^\d{1,3}$/.test(x) ? Number(x) : NaN));
  return n.every((x) => x >= 0 && x <= 255) ? n : null;
};

/** True when an IPv4 address is NOT a public unicast address (private, loopback, link-local, CGNAT, documentation, multicast, reserved). */
export function isBlockedV4(addr: string): boolean {
  const n = v4(addr);
  if (!n) return true;
  const [a, b, c] = n as [number, number, number, number];
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/** Expands an IPv6 text address into 8 hextets, or null when it is not valid. Handles `::` and an embedded dotted IPv4 tail. */
function hextets(addr: string): number[] | null {
  let s = addr.toLowerCase().split("%")[0]!;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) {
    const q = v4(tail[1]!);
    if (!q) return null;
    s = s.slice(0, -tail[1]!.length) + ((q[0]! << 8) | q[1]!).toString(16) + ":" + ((q[2]! << 8) | q[3]!).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < (halves.length === 2 ? 1 : 0)) return null;
  const parts = [...head, ...Array(Math.max(0, fill)).fill("0"), ...rest];
  if (parts.length !== 8) return null;
  const out = parts.map((p) => (/^[0-9a-f]{1,4}$/.test(p) ? parseInt(p, 16) : NaN));
  return out.every((x) => Number.isInteger(x)) ? out : null;
}

/** True when an IPv6 address is NOT a public unicast address. IPv4-mapped and NAT64 forms are judged by the IPv4 inside. */
export function isBlockedV6(addr: string): boolean {
  const h = hextets(addr);
  if (!h) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
  const embedded = `${h6 >> 8}.${h6 & 255}.${h7 >> 8}.${h7 & 255}`;
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0xffff || h5 === 0)) return h5 === 0 && h6 === 0 && h7 <= 1 ? true : isBlockedV4(embedded); // ::, ::1, ::ffff:a.b.c.d, ::a.b.c.d
  if (h0 === 0x64 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return isBlockedV4(embedded); // 64:ff9b::/96 (NAT64)
  return (
    (h0 & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (h0 & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (h0 & 0xff00) === 0xff00 || // ff00::/8 multicast
    (h0 === 0x2001 && h1 === 0x0db8) || // documentation
    (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) || // 100::/64 discard
    h0 === 0 // the rest of ::/8 (reserved)
  );
}

export function isBlockedAddress(addr: string): boolean {
  const kind = isIP(addr);
  if (kind === 4) return isBlockedV4(addr);
  if (kind === 6) return isBlockedV6(addr);
  return true;
}

export type UrlProblem = "not_a_url" | "not_https" | "credentials" | "port" | "private_address" | "too_long";

/** The syntax and literal-address part of the policy: what can be decided without DNS. Returns the parsed URL or the problem. */
export function parseWebhookUrl(raw: string): { ok: true; url: URL } | { ok: false; problem: UrlProblem } {
  if (raw.length > WEBHOOK.maxUrlChars) return { ok: false, problem: "too_long" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, problem: "not_a_url" };
  }
  if (url.protocol !== "https:") return { ok: false, problem: "not_https" };
  if (url.username || url.password) return { ok: false, problem: "credentials" };
  if (url.port && url.port !== "443") return { ok: false, problem: "port" };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return { ok: false, problem: "private_address" };
  if (isIP(host) !== 0 && isBlockedAddress(host)) return { ok: false, problem: "private_address" };
  return { ok: true, url };
}

// ---- delivery -----------------------------------------------------------------------------------------------------------

export interface Resolved {
  address: string;
  family: 4 | 6;
}

export type Resolver = (host: string) => Promise<Resolved[]>;

export const systemResolver: Resolver = async (host) => {
  const rows = await dnsLookup(host, { all: true });
  return rows.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
};

export type SendOutcome = { ok: true; status: number } | { ok: false; reason: "invalid_url" | "private_address" | "dns" | "timeout" | "network" | "status" | "redirect"; status?: number };

/** POSTs one signed body. The address that passed the policy is the address that is connected to (no second DNS lookup, so no rebinding). Never follows a redirect. */
export interface HttpPoster {
  (url: URL, address: Resolved, headers: Record<string, string>, body: string, timeoutMs: number): Promise<{ status: number }>;
}

export const httpsPoster: HttpPoster = (url, address, headers, body, timeoutMs) =>
  new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: "POST",
        headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) },
        agent: false,
        timeout: timeoutMs,
        // Pin the connection to the validated address; the certificate is still checked against the host name in the URL.
        lookup: (_host, _opts, cb) => cb(null, address.address, address.family),
      },
      (res) => {
        res.resume(); // the response body is never used; drain it so the socket closes
        resolve({ status: res.statusCode ?? 0 });
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    req.end(body);
  });

export interface WebhookDeps {
  resolve?: Resolver;
  post?: HttpPoster;
  nowS?: () => number;
}

export async function deliverWebhook(
  rawUrl: string,
  secret: string,
  event: { id: string; type: string; body: unknown },
  deps: WebhookDeps = {},
): Promise<SendOutcome> {
  const parsed = parseWebhookUrl(rawUrl);
  if (!parsed.ok) return { ok: false, reason: parsed.problem === "private_address" ? "private_address" : "invalid_url" };
  const host = parsed.url.hostname.replace(/^\[|\]$/g, "");
  let addresses: Resolved[];
  if (isIP(host) !== 0) addresses = [{ address: host, family: isIP(host) === 6 ? 6 : 4 }];
  else {
    try {
      addresses = await (deps.resolve ?? systemResolver)(host);
    } catch {
      return { ok: false, reason: "dns" };
    }
  }
  // Every address the name resolves to must be public: one private answer among public ones is refused too.
  if (addresses.length === 0) return { ok: false, reason: "dns" };
  if (addresses.some((a) => isBlockedAddress(a.address))) return { ok: false, reason: "private_address" };
  const body = JSON.stringify(event.body);
  const ts = (deps.nowS ?? (() => Math.floor(Date.now() / 1000)))();
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": WEBHOOK.userAgent,
    "X-TraceBoard-Event": event.type,
    "X-TraceBoard-Delivery": event.id,
    "X-TraceBoard-Timestamp": String(ts),
    "X-TraceBoard-Signature": sign(secret, ts, body),
  };
  try {
    const res = await (deps.post ?? httpsPoster)(parsed.url, addresses[0]!, headers, body, WEBHOOK.timeoutMs);
    if (res.status >= 300 && res.status < 400) return { ok: false, reason: "redirect", status: res.status };
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
    return { ok: false, reason: "status", status: res.status };
  } catch (e) {
    const code = (e as { code?: string }).code;
    return { ok: false, reason: code === "ETIMEDOUT" ? "timeout" : "network" };
  }
}

/** The JSON a receiver gets for a new alert. Metadata only. */
export function alertEventBody(a: { id: string; createdAt: string }, draft: AlertDraft, projectId: string) {
  return {
    id: a.id,
    type: "alert.created",
    created_at: a.createdAt,
    project_id: projectId,
    alert: { type: draft.type, severity: draft.severity, message: draft.message, data: draft.data },
  };
}
