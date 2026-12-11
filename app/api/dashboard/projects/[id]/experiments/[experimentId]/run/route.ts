import { after } from "next/server";
import { json, sessionRoute } from "@/lib/http/api";
import { kickDrain, kickOrigin } from "@/lib/jobs/kick";
import { runExperiment } from "@/lib/repo/experiments";

type P = { id: string; experimentId: string };

export const dynamic = "force-dynamic";

// Queues the unscored units and starts a drain run right after the response (the daily cron is the fallback).
export const POST = sessionRoute<P>("experiments.run", async ({ request, ctx, params, requestId }) => {
  const r = await runExperiment(ctx, params.id, params.experimentId);
  const origin = kickOrigin(request.url);
  after(async () => {
    await kickDrain(origin, process.env.JOB_HMAC_SECRET, 0);
  });
  return json(r, 202, requestId);
});
