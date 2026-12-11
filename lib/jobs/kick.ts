import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";

/**
 * Self-kick: a drain run that leaves work behind calls the drain route again, signed with JOB_HMAC_SECRET. The signature covers
 * a timestamp, a random nonce and the chain depth, so a captured request cannot be replayed later (60 s window, nonce seen
 * once per instance) and a runaway chain stops at MAX_DEPTH. Without a valid signature the route answers a bare 401.
 */
export const KICK = { windowMs: 60_000, maxDepth: 40 } as const;
export const KICK_HEADERS = { timestamp: "x-traceboard-kick-timestamp", nonce: "x-traceboard-kick-nonce", depth: "x-traceboard-kick-depth", signature: "x-traceboard-kick-signature" } as const;

const mac = (secret: string, ts: string, nonce: string, depth: string) => createHmac("sha256", secret).update(`drain.${ts}.${nonce}.${depth}`).digest("hex");

export function signKick(secret: string, depth: number, now = Date.now(), nonce = randomBytes(12).toString("hex")): Record<string, string> {
  const ts = String(now);
  return {
    [KICK_HEADERS.timestamp]: ts,
    [KICK_HEADERS.nonce]: nonce,
    [KICK_HEADERS.depth]: String(depth),
    [KICK_HEADERS.signature]: `v1=${mac(secret, ts, nonce, String(depth))}`,
  };
}

export class NonceCache {
  private seen = new Map<string, number>();
  constructor(private readonly ttlMs = KICK.windowMs * 2) {}
  /** True the first time a nonce is offered. */
  firstUse(nonce: string, now: number): boolean {
    for (const [k, t] of this.seen) if (now - t > this.ttlMs) this.seen.delete(k);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, now);
    return true;
  }
}

export function verifyKick(headers: Pick<Headers, "get">, secret: string | undefined, nonces: NonceCache, now = Date.now()): { ok: true; depth: number } | { ok: false } {
  if (!secret || secret.length < 32) return { ok: false };
  const ts = headers.get(KICK_HEADERS.timestamp) ?? "";
  const nonce = headers.get(KICK_HEADERS.nonce) ?? "";
  const depth = headers.get(KICK_HEADERS.depth) ?? "";
  const sig = headers.get(KICK_HEADERS.signature) ?? "";
  if (!/^\d{13}$/.test(ts) || !/^[0-9a-f]{24}$/.test(nonce) || !/^\d{1,3}$/.test(depth) || !sig.startsWith("v1=")) return { ok: false };
  if (Math.abs(now - Number(ts)) > KICK.windowMs || Number(depth) > KICK.maxDepth) return { ok: false };
  const a = Buffer.from(sig.slice(3), "hex");
  const b = Buffer.from(mac(secret, ts, nonce, depth), "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false };
  if (!nonces.firstUse(nonce, now)) return { ok: false };
  return { ok: true, depth: Number(depth) };
}

/** Where a kick goes: the deployment's own production host on Vercel, otherwise the host of the current request (local development). */
export function kickOrigin(requestUrl: string, env: Record<string, string | undefined> = process.env): string {
  const host = env.VERCEL_PROJECT_PRODUCTION_URL ?? env.VERCEL_URL;
  return host ? `https://${host}` : new URL(requestUrl).origin;
}

/** Best effort: a failed kick only means the next cron run or the next user action starts the drain. Never throws. */
export async function kickDrain(origin: string, secret: string | undefined, depth: number, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!secret || depth >= KICK.maxDepth) return false;
  try {
    const res = await fetchImpl(`${origin}/api/jobs/drain`, { method: "POST", headers: signKick(secret, depth + 1), redirect: "manual", signal: AbortSignal.timeout(5_000) });
    return res.status < 400;
  } catch {
    return false;
  }
}
