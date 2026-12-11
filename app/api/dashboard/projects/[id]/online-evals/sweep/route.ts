import { after } from "next/server";
import { json, sessionRoute } from "@/lib/http/api";
import { kickDrain, kickOrigin } from "@/lib/jobs/kick";
import { requestSweep } from "@/lib/repo/online-evals";

type P = { id: string };

export const dynamic = "force-dynamic";

// "Sweep now": queues a sweep and starts a drain run right after the response.
export const POST = sessionRoute<P>("online-evals.sweep", async ({ request, ctx, params, requestId }) => {
  await requestSweep(ctx, params.id);
  const origin = kickOrigin(request.url);
  after(async () => {
    await kickDrain(origin, process.env.JOB_HMAC_SECRET, 0);
  });
  return json({ ok: true }, 202, requestId);
});
