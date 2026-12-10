import { json, sessionRoute } from "@/lib/http/api";
import { resolveAlert } from "@/lib/repo/alerts";

type P = { id: string; alertId: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

/** Marks the alert resolved (idempotent). */
export const POST = sessionRoute<P>("alerts.resolve", async ({ ctx, params, ip, requestId }) => {
  await resolveAlert(ctx, params.id, params.alertId, ip);
  return json({ ok: true }, 200, requestId);
});
