import { decryptWebhookSecret } from "@/lib/guard/secret";
import { deliverWebhook } from "@/lib/guard/webhook";
import { json, sessionRoute } from "@/lib/http/api";
import { TokenBucketLimiter } from "@/lib/ratelimit";
import { NotFoundError } from "@/lib/repo/errors";
import { readWebhookTarget } from "@/lib/repo/guard-settings";

type P = { id: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

/** A few test sends per user, then a pause: the button must not turn this server into a request cannon. */
const limiter = new TokenBucketLimiter({ burst: 3, refillPerSec: 1 / 20 });

/** Sends one signed `webhook.test` event to the configured URL (same policy as real alerts) and reports the result class, never the response. */
export const POST = sessionRoute<P>("guard.test", async ({ ctx, params, requestId }) => {
  const target = await readWebhookTarget(ctx, params.id);
  if (!target) throw new NotFoundError();
  const limit = limiter.check(ctx.ownerId);
  if (!limit.ok) return json({ error: "rate_limited" }, 429, requestId, { "Retry-After": String(Math.ceil(limit.retryAfterMs / 1000)) });
  const secret = decryptWebhookSecret(target.secretEnc, params.id);
  const id = crypto.randomUUID();
  const r = await deliverWebhook(target.url, secret, { id, type: "webhook.test", body: { id, type: "webhook.test", created_at: new Date().toISOString(), project_id: params.id } });
  return json(r.ok ? { ok: true, status: r.status } : { ok: false, reason: r.reason, ...(r.status ? { status: r.status } : {}) }, 200, requestId);
});
