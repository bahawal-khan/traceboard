import { json, sessionRoute } from "@/lib/http/api";
import { listOutputs } from "@/lib/repo/experiments";

type P = { id: string; experimentId: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const GET = sessionRoute<P>("experiments.outputs", async ({ request, ctx, params, requestId }) => {
  const q = new URL(request.url).searchParams;
  return json(await listOutputs(ctx, params.id, params.experimentId, { limit: Number(q.get("limit") ?? 25), offset: Number(q.get("offset") ?? 0) }), 200, requestId);
});
