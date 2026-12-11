import { json, readJson, sessionRoute } from "@/lib/http/api";
import { createExperiment, listExperiments } from "@/lib/repo/experiments";

type P = { id: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const GET = sessionRoute<P>("experiments.list", async ({ ctx, params, requestId }) => json({ experiments: await listExperiments(ctx, params.id) }, 200, requestId));

export const POST = sessionRoute<P>("experiments.create", async ({ request, ctx, params, requestId }) =>
  json(await createExperiment(ctx, params.id, await readJson(request)), 201, requestId),
);
