import { json, readJson, sessionRoute } from "@/lib/http/api";
import { createOnlineEval, listOnlineEvals } from "@/lib/repo/online-evals";

type P = { id: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const GET = sessionRoute<P>("online-evals.list", async ({ ctx, params, requestId }) => json({ rules: await listOnlineEvals(ctx, params.id) }, 200, requestId));

export const POST = sessionRoute<P>("online-evals.create", async ({ request, ctx, params, requestId }) =>
  json(await createOnlineEval(ctx, params.id, await readJson(request)), 201, requestId),
);
