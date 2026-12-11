import { json, readJson, sessionRoute } from "@/lib/http/api";
import { listProviderKeys, setProviderKey } from "@/lib/repo/provider-keys";

type P = { id: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const GET = sessionRoute<P>("provider-keys.list", async ({ ctx, params, requestId }) =>
  json({ keys: await listProviderKeys(ctx, params.id) }, 200, requestId),
);

// The key arrives in the body once, is encrypted before it reaches the database, and is never returned or logged.
export const POST = sessionRoute<P>("provider-keys.set", async ({ request, ctx, params, ip, requestId }) =>
  json({ key: await setProviderKey(ctx, params.id, await readJson(request), ip) }, 201, requestId),
);
