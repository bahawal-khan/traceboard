import { json, readJson, sessionRoute } from "@/lib/http/api";
import { deleteOnlineEval, setOnlineEnabled } from "@/lib/repo/online-evals";

type P = { id: string; ruleId: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const PATCH = sessionRoute<P>("online-evals.enable", async ({ request, ctx, params, requestId }) => {
  await setOnlineEnabled(ctx, params.id, params.ruleId, await readJson(request));
  return json({ ok: true }, 200, requestId);
});

export const DELETE = sessionRoute<P>("online-evals.delete", async ({ ctx, params, requestId }) => {
  await deleteOnlineEval(ctx, params.id, params.ruleId);
  return json({ ok: true }, 200, requestId);
});
