import { json, readJson, sessionRoute } from "@/lib/http/api";
import { importCsv } from "@/lib/repo/datasets";

type P = { id: string; datasetId: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const POST = sessionRoute<P>("datasets.import", async ({ request, ctx, params, requestId }) =>
  json(await importCsv(ctx, params.id, params.datasetId, await readJson(request, { maxBytes: 1_100_000 })), 201, requestId),
);
