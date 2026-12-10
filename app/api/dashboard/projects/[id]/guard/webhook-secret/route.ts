import { json, sessionRoute } from "@/lib/http/api";
import { rotateWebhookSecret } from "@/lib/repo/guard-settings";

type P = { id: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

/** Replaces the signing secret. The new one is in this answer only. */
export const POST = sessionRoute<P>("guard.rotate_secret", async ({ ctx, params, ip, requestId }) => {
  const { secret } = await rotateWebhookSecret(ctx, params.id, ip);
  return json({ webhook_secret: secret }, 200, requestId);
});
