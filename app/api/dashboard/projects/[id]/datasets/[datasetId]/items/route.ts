import { json, readJson, sessionRoute } from "@/lib/http/api";
import { addItems, listItems } from "@/lib/repo/datasets";

type P = { id: string; datasetId: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

const BIG = { maxBytes: 1_100_000 };

export const GET = sessionRoute<P>("datasets.items", async ({ request, ctx, params, requestId }) => {
  const q = new URL(request.url).searchParams;
  return json(await listItems(ctx, params.id, params.datasetId, { limit: Number(q.get("limit") ?? 50), offset: Number(q.get("offset") ?? 0) }), 200, requestId);
});

export const POST = sessionRoute<P>("datasets.items.add", async ({ request, ctx, params, requestId }) =>
  json(await addItems(ctx, params.id, params.datasetId, await readJson(request, BIG)), 201, requestId),
);
