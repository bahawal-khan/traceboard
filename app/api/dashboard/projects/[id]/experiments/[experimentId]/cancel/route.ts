import { json, sessionRoute } from "@/lib/http/api";
import { cancelExperiment } from "@/lib/repo/experiments";

type P = { id: string; experimentId: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const POST = sessionRoute<P>("experiments.cancel", async ({ ctx, params, requestId }) => {
  await cancelExperiment(ctx, params.id, params.experimentId);
  return json({ ok: true }, 200, requestId);
});
