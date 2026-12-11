import { json, sessionRoute } from "@/lib/http/api";
import { revokeProviderKey } from "@/lib/repo/provider-keys";

type P = { id: string; provider: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const DELETE = sessionRoute<P>("provider-keys.revoke", async ({ ctx, params, ip, requestId }) => {
  await revokeProviderKey(ctx, params.id, params.provider, ip);
  return json({ ok: true }, 200, requestId);
});
