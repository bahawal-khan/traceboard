import { json } from "@/lib/http/api";
import { apiKeyRoute } from "@/lib/http/api-key-route";
import { getExperiment } from "@/lib/repo/experiments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type P = { experimentId: string };

export const GET = apiKeyRoute<P>("v1.experiments.get", "eval", async ({ ctx, project, params, requestId }) =>
  json({ experiment: await getExperiment(ctx, project, params.experimentId) }, 200, requestId),
);
