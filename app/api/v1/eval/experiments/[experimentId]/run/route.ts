import { after } from "next/server";
import { json } from "@/lib/http/api";
import { apiKeyRoute } from "@/lib/http/api-key-route";
import { kickDrain, kickOrigin } from "@/lib/jobs/kick";
import { runExperiment } from "@/lib/repo/experiments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type P = { experimentId: string };

export const POST = apiKeyRoute<P>("v1.experiments.run", "eval", async ({ request, ctx, project, params, requestId }) => {
  const r = await runExperiment(ctx, project, params.experimentId);
  const origin = kickOrigin(request.url);
  after(async () => {
    await kickDrain(origin, process.env.JOB_HMAC_SECRET, 0);
  });
  return json(r, 202, requestId);
});
