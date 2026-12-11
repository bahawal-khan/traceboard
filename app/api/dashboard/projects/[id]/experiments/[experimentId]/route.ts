import { json, sessionRoute } from "@/lib/http/api";
import { deleteExperiment, getExperiment } from "@/lib/repo/experiments";

type P = { id: string; experimentId: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const GET = sessionRoute<P>("experiments.get", async ({ ctx, params, requestId }) =>
  json({ experiment: await getExperiment(ctx, params.id, params.experimentId) }, 200, requestId),
);

export const DELETE = sessionRoute<P>("experiments.delete", async ({ ctx, params, requestId }) => {
  await deleteExperiment(ctx, params.id, params.experimentId);
  return json({ ok: true }, 200, requestId);
});
