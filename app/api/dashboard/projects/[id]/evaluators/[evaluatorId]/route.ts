import { json, readJson, sessionRoute } from "@/lib/http/api";
import { z } from "zod";
import { addEvaluatorVersion, setEvaluatorArchived } from "@/lib/repo/evaluators";

type P = { id: string; evaluatorId: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

// A new immutable version (a changed rubric, model or threshold).
export const POST = sessionRoute<P>("evaluators.version", async ({ request, ctx, params, requestId }) =>
  json({ version: await addEvaluatorVersion(ctx, params.id, params.evaluatorId, await readJson(request, { maxBytes: 16_000 })) }, 201, requestId),
);

export const PATCH = sessionRoute<P>("evaluators.archive", async ({ request, ctx, params, requestId }) => {
  const body = z.object({ archived: z.boolean() }).strict().parse(await readJson(request));
  await setEvaluatorArchived(ctx, params.id, params.evaluatorId, body.archived);
  return json({ ok: true }, 200, requestId);
});
