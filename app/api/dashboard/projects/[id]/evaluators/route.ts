import { json, readJson, sessionRoute } from "@/lib/http/api";
import { createEvaluator, listEvaluators } from "@/lib/repo/evaluators";

type P = { id: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const GET = sessionRoute<P>("evaluators.list", async ({ ctx, params, requestId }) => json({ evaluators: await listEvaluators(ctx, params.id) }, 200, requestId));

export const POST = sessionRoute<P>("evaluators.create", async ({ request, ctx, params, requestId }) =>
  json({ evaluator: await createEvaluator(ctx, params.id, await readJson(request, { maxBytes: 16_000 })) }, 201, requestId),
);
