import { getJobSql } from "@/lib/db/job-client";
import { QUEUE, type ClaimedJob, type JobOutcome, type JobQueue } from "@/lib/jobs/queue";

/**
 * The Postgres job queue for the drain (lib/jobs/drain.ts): the SECURITY DEFINER functions of migration 0015, called as
 * `app_job`. Claiming is cross-tenant by nature (one drain serves every project); the work a job does afterwards is NOT: the
 * handler gets a context for the ONE project of the claimed row (ctxForJob) and every query runs under row level security.
 * Enqueueing happens in the tenant transactions that create the work (lib/repo/experiments.ts, eval-online.ts).
 */
export function createPgJobQueue(): JobQueue {
  const sql = getJobSql;
  return {
    async claim(types, limit): Promise<ClaimedJob[]> {
      const rows = await sql()`select id, project_id, type, payload, attempts from claim_jobs(${[...types]}::text[], ${limit}::int, ${QUEUE.leaseS}::int, ${QUEUE.maxAttempts}::int)`;
      return rows.map((r) => ({ id: String(r.id), projectId: String(r.project_id), type: String(r.type), payload: r.payload, attempts: Number(r.attempts) }));
    },
    async finish(job, result: JobOutcome) {
      const outcome = result.outcome;
      const retryIn = result.outcome === "retry" ? result.retryInS : 0;
      const error = result.outcome === "failed" ? result.error : result.outcome === "retry" ? "retry" : null;
      const [r] = await sql()`select finish_job(${job.id}::uuid, ${outcome}::text, ${retryIn}::int, ${QUEUE.maxAttempts}::int, ${error}::text) as ok`;
      return r?.ok === true;
    },
    async due(types) {
      const [r] = await sql()`select jobs_due(${[...types]}::text[]) as n`;
      return Number(r?.n ?? 0);
    },
    async onlineProjects(limit) {
      const rows = await sql()`select project_id from online_evals_due(${limit}::int, 300::int)`;
      return rows.map((r) => String(r.project_id));
    },
  };
}
