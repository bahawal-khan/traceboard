import { json } from "@/lib/http/api";
import { apiKeyRoute } from "@/lib/http/api-key-route";
import { listItems } from "@/lib/repo/datasets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type P = { datasetId: string };

export const GET = apiKeyRoute<P>("v1.datasets.items", "eval", async ({ request, ctx, project, params, requestId }) => {
  const q = new URL(request.url).searchParams;
  return json(await listItems(ctx, project, params.datasetId, { limit: Number(q.get("limit") ?? 200), offset: Number(q.get("offset") ?? 0) }), 200, requestId);
});
