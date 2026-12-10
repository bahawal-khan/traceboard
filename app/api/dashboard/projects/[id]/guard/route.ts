import { json, readJson, sessionRoute } from "@/lib/http/api";
import { emailEnabled } from "@/lib/guard/email";
import { getGuardSettings, updateGuardSettings } from "@/lib/repo/guard-settings";

type P = { id: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const GET = sessionRoute<P>("guard.get", async ({ ctx, params, requestId }) =>
  json({ guard: await getGuardSettings(ctx, params.id), emailAvailable: emailEnabled() }, 200, requestId),
);

/** Only the keys sent change. `webhook_secret` is in the answer once, when a webhook URL is set for the first time. */
export const PATCH = sessionRoute<P>("guard.update", async ({ request, ctx, params, ip, requestId }) => {
  const body = await readJson(request);
  const r = await updateGuardSettings(ctx, params.id, body, ip);
  return json({ guard: r.settings, ...(r.newWebhookSecret ? { webhook_secret: r.newWebhookSecret } : {}) }, 200, requestId);
});
