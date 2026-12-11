import { json } from "@/lib/http/api";
import { apiKeyRoute } from "@/lib/http/api-key-route";
import { listEvaluators } from "@/lib/repo/evaluators";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = apiKeyRoute("v1.evaluators.list", "eval", async ({ ctx, project, requestId }) => json({ evaluators: await listEvaluators(ctx, project) }, 200, requestId));
