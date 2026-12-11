import { json } from "@/lib/http/api";
import { apiKeyRoute } from "@/lib/http/api-key-route";
import { listDatasets } from "@/lib/repo/datasets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = apiKeyRoute("v1.datasets.list", "eval", async ({ ctx, project, requestId }) => json({ datasets: await listDatasets(ctx, project) }, 200, requestId));
