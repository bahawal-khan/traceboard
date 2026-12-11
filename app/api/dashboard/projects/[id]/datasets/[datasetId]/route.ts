import { json, sessionRoute } from "@/lib/http/api";
import { deleteDataset } from "@/lib/repo/datasets";

type P = { id: string; datasetId: string };

// Per-user answers: never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export const DELETE = sessionRoute<P>("datasets.delete", async ({ ctx, params, requestId }) => {
  await deleteDataset(ctx, params.id, params.datasetId);
  return json({ ok: true }, 200, requestId);
});
