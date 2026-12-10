import { json, sessionRoute } from "@/lib/http/api";
import { deleteBudget } from "@/lib/repo/budgets";

type P = { id: string; budgetId: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const DELETE = sessionRoute<P>("budgets.delete", async ({ ctx, params, ip, requestId }) => {
  await deleteBudget(ctx, params.id, params.budgetId, ip);
  return json({ ok: true }, 200, requestId);
});
