import type { EvaluatorConfig, Provider } from "./config";
import type { EvalTarget } from "./types";

/**
 * The runner's view of the database, one tenant-scoped instance per claimed job (lib/repo/eval-runner.ts). It is a seam so the
 * engine can be tested with an in-memory store and the real one with Postgres.
 */
export interface ResolvedEvaluator {
  evaluatorVersionId: string;
  evaluatorId: string;
  name: string;
  config: EvaluatorConfig;
}

export type ExperimentStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface RunInfo {
  id: string;
  projectId: string;
  status: ExperimentStatus;
  budgetMicro: number;
  spentMicro: number;
  reps: number;
  evaluators: ResolvedEvaluator[];
}

export interface WorkItem {
  experimentItemId: string;
  input: unknown;
  expected: unknown;
  /** undefined when the run produced no output (nothing to evaluate). */
  output: unknown;
  latencyMs: number | null;
  costMicro: number | null;
}

export type ReserveOutcome = "ok" | "budget" | "daily_cap" | "cancelled";

export interface ScoreRow {
  targetType: "experiment_item" | "trace" | "thread";
  targetId: string;
  experimentId: string | null;
  evaluatorVersionId: string;
  name: string;
  rep: number;
  value: number | null;
  label: string | null;
  reason: string | null;
  confidence: number | null;
  costMicro: number;
  judgeModel: string | null;
  error: string | null;
  data: Record<string, unknown>;
}

export interface OnlineTargetWork {
  evaluator: ResolvedEvaluator | null;
  targets: Array<{ id: string; target: EvalTarget }>;
}

export interface EvalStore {
  getRun(experimentId: string): Promise<RunInfo | null>;
  loadWork(experimentId: string, itemIds: readonly string[]): Promise<WorkItem[]>;
  /** Keys `${experimentItemId}|${evaluatorVersionId}|${rep}` that already have a score. */
  scoredKeys(experimentId: string, itemIds: readonly string[]): Promise<Set<string>>;
  /** Charges `estMicro` to the experiment (when given) and to today's judge spend; refuses when either cap would be exceeded. */
  reserve(experimentId: string | null, estMicro: number): Promise<ReserveOutcome>;
  /** Replaces a reservation by the real cost. */
  settle(experimentId: string | null, estMicro: number, actualMicro: number, judgeCalls: number): Promise<void>;
  saveScores(rows: readonly ScoreRow[]): Promise<void>;
  addCascade(experimentId: string, stats: { items: number; escalated: number; savedMicro: number }): Promise<void>;
  /** Ends a running experiment as failed with a short code (budget_exceeded, daily_cap, provider_key_rejected, ...). Scores are kept. */
  failExperiment(experimentId: string, code: string): Promise<void>;
  /** Completes the experiment when every unit has a score. Returns true when it did. */
  completeIfDone(experimentId: string): Promise<boolean>;
  /** Online evaluation: the evaluator version and the targets (with their captured text when available) to score. */
  loadOnline(evaluatorVersionId: string, targetType: "trace" | "thread", ids: readonly string[]): Promise<OnlineTargetWork>;
  /** Which of these targets already have a score from this evaluator version (rep 0). */
  onlineScored(evaluatorVersionId: string, targetType: "trace" | "thread", ids: readonly string[]): Promise<Set<string>>;
}

/** Decrypted provider keys are fetched per chunk, held only in memory for its duration, and never logged. */
export type ClientResolver = (providers: readonly Provider[]) => Promise<Partial<Record<Provider, import("./judge/client").JudgeClient>>>;
