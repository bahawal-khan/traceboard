import { json, readJson } from "@/lib/http/api";
import { apiKeyRoute } from "@/lib/http/api-key-route";
import { createExperiment, listExperiments } from "@/lib/repo/experiments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = apiKeyRoute("v1.experiments.list", "eval", async ({ ctx, project, requestId }) => json({ experiments: await listExperiments(ctx, project) }, 200, requestId));

export const POST = apiKeyRoute("v1.experiments.create", "eval", async ({ request, ctx, project, requestId }) =>
  json(await createExperiment(ctx, project, await readJson(request)), 201, requestId),
);
