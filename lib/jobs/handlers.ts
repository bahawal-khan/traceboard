import { z } from "zod";
import { runExperimentChunk, runOnlineChunk, type RunnerDeps } from "@/lib/eval/runner";
import { ctxForJob } from "@/lib/repo/ctx";
import { createClientResolver, createEvalStore } from "@/lib/repo/eval-store";
import { evalPricer } from "@/lib/repo/eval-prices";
import { enqueueSweepForJob, sweepProject } from "@/lib/repo/online-evals";
import type { JobHandler } from "./drain";
import { JOB_TYPES } from "./queue";

const chunkPayload = z.object({ experimentId: z.string().uuid(), itemIds: z.array(z.string().uuid()).min(1).max(50) }).strict();
const onlinePayload = z.object({ evaluatorVersionId: z.string().uuid(), targetType: z.enum(["trace", "thread"]), targetIds: z.array(z.string().min(1).max(128)).min(1).max(50) }).strict();

async function depsFor(projectId: string): Promise<RunnerDeps> {
  const ctx = ctxForJob(projectId);
  return { store: createEvalStore(ctx), clients: createClientResolver(ctx), price: await evalPricer() };
}

/**
 * The job handlers. A payload that does not parse fails the job for good (no retry can fix it) with a fixed code. The project
 * of the work is ALWAYS the project of the claimed row (ctxForJob), never a value inside the payload.
 */
export function createHandlers(): Record<string, JobHandler> {
  return {
    [JOB_TYPES.experimentChunk]: async (job, deadline) => {
      const p = chunkPayload.safeParse(job.payload);
      if (!p.success) return { outcome: "failed", error: "bad_payload" };
      const r = await runExperimentChunk(await depsFor(job.projectId), p.data, deadline);
      return r.outcome === "retry" ? { outcome: "retry", retryInS: r.retryInS ?? 30 } : { outcome: "done" };
    },
    [JOB_TYPES.onlineChunk]: async (job, deadline) => {
      const p = onlinePayload.safeParse(job.payload);
      if (!p.success) return { outcome: "failed", error: "bad_payload" };
      const r = await runOnlineChunk(await depsFor(job.projectId), p.data, deadline);
      return r.outcome === "retry" ? { outcome: "retry", retryInS: r.retryInS ?? 30 } : { outcome: "done" };
    },
    [JOB_TYPES.onlineSweep]: async (job) => {
      await sweepProject(ctxForJob(job.projectId));
      return { outcome: "done" };
    },
  };
}

export const enqueueSweep = (projectId: string): Promise<void> => enqueueSweepForJob(ctxForJob(projectId));
