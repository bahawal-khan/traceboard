import { json } from "@/lib/http/api";
import { apiKeyRoute } from "@/lib/http/api-key-route";
import { cancelExperiment } from "@/lib/repo/experiments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type P = { experimentId: string };

export const POST = apiKeyRoute<P>("v1.experiments.cancel", "eval", async ({ ctx, project, params, requestId }) => {
  await cancelExperiment(ctx, project, params.experimentId);
  return json({ ok: true }, 200, requestId);
});
