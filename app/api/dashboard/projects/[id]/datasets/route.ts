import { json, readJson, sessionRoute } from "@/lib/http/api";
import { createDataset, listDatasets } from "@/lib/repo/datasets";

type P = { id: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const GET = sessionRoute<P>("datasets.list", async ({ ctx, params, requestId }) => json({ datasets: await listDatasets(ctx, params.id) }, 200, requestId));

export const POST = sessionRoute<P>("datasets.create", async ({ request, ctx, params, requestId }) =>
  json({ dataset: await createDataset(ctx, params.id, await readJson(request)) }, 201, requestId),
);
