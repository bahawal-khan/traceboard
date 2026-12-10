import { json, readJson, sessionRoute } from "@/lib/http/api";
import { createBudget, listBudgets } from "@/lib/repo/budgets";

type P = { id: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const GET = sessionRoute<P>("budgets.list", async ({ ctx, params, requestId }) =>
  json({ budgets: await listBudgets(ctx, params.id) }, 200, requestId),
);

export const POST = sessionRoute<P>("budgets.create", async ({ request, ctx, params, ip, requestId }) => {
  const body = await readJson(request);
  return json({ budget: await createBudget(ctx, params.id, body, ip) }, 201, requestId);
});
