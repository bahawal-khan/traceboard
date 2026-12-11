import { json, readJson, sessionRoute } from "@/lib/http/api";
import { addFromTraces } from "@/lib/repo/datasets";

type P = { id: string; datasetId: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const POST = sessionRoute<P>("datasets.from-traces", async ({ request, ctx, params, requestId }) =>
  json(await addFromTraces(ctx, params.id, params.datasetId, await readJson(request)), 201, requestId),
);
