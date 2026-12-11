/** The job queue seam (docs/EVAL_ENGINE.md). The Postgres implementation is lib/repo/job-queue.ts; a Vercel Queues one could replace it. */
export const JOB_TYPES = {
  experimentChunk: "eval.chunk",
  onlineSweep: "eval.online.sweep",
  onlineChunk: "eval.online.chunk",
} as const;
export const ALL_JOB_TYPES: readonly string[] = Object.values(JOB_TYPES);

export const QUEUE = { leaseS: 120, maxAttempts: 5 } as const;

export interface ClaimedJob {
  id: string;
  projectId: string;
  type: string;
  payload: unknown;
  attempts: number;
}

export type JobOutcome = { outcome: "done" } | { outcome: "retry"; retryInS: number } | { outcome: "failed"; error: string };

export interface JobQueue {
  claim(types: readonly string[], limit: number): Promise<ClaimedJob[]>;
  finish(job: ClaimedJob, result: JobOutcome): Promise<boolean>;
  /** Jobs due right now (queued, or running with an expired lease). */
  due(types: readonly string[]): Promise<number>;
  /** Projects with an enabled online evaluation that is due for a sweep. */
  onlineProjects(limit: number): Promise<string[]>;
}
