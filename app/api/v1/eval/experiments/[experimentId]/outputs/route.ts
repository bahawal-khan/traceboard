import { json, readJson } from "@/lib/http/api";
import { apiKeyRoute } from "@/lib/http/api-key-route";
import { submitOutputs } from "@/lib/repo/experiments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type P = { experimentId: string };

// The CLI/SDK posts what the app under test produced for each dataset item (at most 200 per call, before the run starts).
export const POST = apiKeyRoute<P>("v1.experiments.outputs", "eval", async ({ request, ctx, project, params, requestId }) =>
  json(await submitOutputs(ctx, project, params.experimentId, await readJson(request, { maxBytes: 1_100_000 })), 200, requestId),
);
