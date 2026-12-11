import { createHandlers, enqueueSweep } from "@/lib/jobs/handlers";
import { createDrainHandlers } from "@/lib/jobs/drain-handler";
import { createPgJobQueue } from "@/lib/repo/job-queue";

// Node runtime (crypto, the database driver). Authenticated by CRON_SECRET (GET) or an HMAC self-kick (POST), never by a session.
export const runtime = "nodejs";
// Hobby maximum is 300 s; the drain stops claiming new jobs at about 50 s so a chunk in flight always finishes, and kicks itself again.
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const handlers = createDrainHandlers({
  cronSecret: () => process.env.CRON_SECRET,
  hmacSecret: () => process.env.JOB_HMAC_SECRET,
  budgetMs: 52_000,
  build: () => ({ queue: createPgJobQueue(), handlers: createHandlers(), enqueueSweep, parallel: 2 }),
});

export const GET = handlers.GET;
export const POST = handlers.POST;
