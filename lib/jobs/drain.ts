import type { Logger } from "@/lib/logger";
import { ALL_JOB_TYPES, type ClaimedJob, type JobOutcome, type JobQueue } from "./queue";

export type JobHandler = (job: ClaimedJob, deadline: number) => Promise<JobOutcome>;

export interface DrainDeps {
  queue: JobQueue;
  handlers: Readonly<Record<string, JobHandler>>;
  /** Queues a sweep job for a project with a due online evaluation. */
  enqueueSweep: (projectId: string) => Promise<void>;
  /** Called when work is left over; best effort (lib/jobs/kick.ts). */
  kick: () => Promise<void>;
  log: Logger;
  /** Wall-clock budget of this run in ms (the route's maxDuration minus a safety margin). */
  budgetMs: number;
  /** Jobs run at the same time. */
  parallel?: number;
  now?: () => number;
}

export interface DrainResult {
  claimed: number;
  done: number;
  retried: number;
  failed: number;
  more: boolean;
}

/**
 * Claims due jobs (FOR UPDATE SKIP LOCKED inside claim_jobs, so two drains never share a job), runs them with bounded
 * concurrency until the time budget is nearly spent, ends each one (done / retry with backoff / failed), then, if work is
 * still due, kicks itself. A job whose worker died is reclaimed once its lease expires. Handlers are idempotent.
 */
export async function drain(deps: DrainDeps): Promise<DrainResult> {
  const now = deps.now ?? Date.now;
  const start = now();
  const deadline = start + deps.budgetMs;
  const parallel = deps.parallel ?? 2;
  const result: DrainResult = { claimed: 0, done: 0, retried: 0, failed: 0, more: false };

  try {
    for (const project of await deps.queue.onlineProjects(10)) {
      await deps.enqueueSweep(project).catch((err) => deps.log.warn("enqueue sweep failed", { err }));
    }
  } catch (err) {
    deps.log.warn("online sweep lookup failed", { err });
  }

  while (now() < deadline - 3_000) {
    const jobs = await deps.queue.claim(ALL_JOB_TYPES, parallel);
    if (jobs.length === 0) break;
    result.claimed += jobs.length;
    await Promise.all(
      jobs.map(async (job) => {
        let outcome: JobOutcome;
        try {
          const handler = deps.handlers[job.type];
          outcome = handler ? await handler(job, deadline) : { outcome: "failed", error: "unknown_type" };
        } catch (err) {
          // The message is not kept (it could contain anything); the log has the details without payloads.
          deps.log.error("job handler failed", { jobId: job.id, type: job.type, err });
          outcome = { outcome: "retry", retryInS: 30 };
        }
        const finished = await deps.queue.finish(job, outcome).catch((err) => {
          deps.log.error("finishing a job failed", { jobId: job.id, err });
          return false;
        });
        if (!finished) return; // the lease was lost: another drain owns it now
        if (outcome.outcome === "done") result.done++;
        else if (outcome.outcome === "retry") result.retried++;
        else result.failed++;
      }),
    );
  }

  result.more = (await deps.queue.due(ALL_JOB_TYPES).catch(() => 0)) > 0;
  if (result.more) await deps.kick().catch(() => undefined);
  deps.log.info("drain finished", { ...result, ms: now() - start });
  return result;
}
