import { json, sessionRoute } from "@/lib/http/api";
import { listAlerts } from "@/lib/repo/alerts";

type P = { id: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

/** ?filter=all includes resolved alerts; the default is open alerts only. */
export const GET = sessionRoute<P>("alerts.list", async ({ request, ctx, params, requestId }) => {
  const filter = new URL(request.url).searchParams.get("filter") === "all" ? "all" : "open";
  return json({ alerts: await listAlerts(ctx, params.id, filter) }, 200, requestId);
});
