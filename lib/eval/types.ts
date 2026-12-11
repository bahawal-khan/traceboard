/** Shared shapes of the evaluation engine (docs/EVAL_ENGINE.md). Pure types: no I/O in this folder except judge/*. */

/** What an evaluator looks at, whether it comes from an experiment item, a trace or a conversation. */
export interface EvalTarget {
  kind: "experiment_item" | "trace" | "thread";
  /** The prompt / task input as text (dataset input, or a captured trace input). */
  inputText?: string;
  /** The produced output as text. Undefined when there is none (an experiment item without output, a trace without captured content). */
  outputText?: string;
  /** The raw output value (parsed JSON or text), for structured checks. */
  output?: unknown;
  expected?: unknown;
  latencyMs?: number | null;
  costMicro?: number | null;
  /** Number of steps (events) of the run. */
  steps?: number;
  toolCalls?: ReadonlyArray<{ name: string; args?: unknown; argsHash?: string | null }>;
  /** Conversation turns, oldest first, for thread targets. */
  turns?: ReadonlyArray<{ role: "user" | "assistant" | "tool"; text: string }>;
}

export type ScoreErrorCode =
  | "no_output"
  | "no_content"
  | "bad_config"
  | "judge_invalid_output"
  | "judge_rejected"
  | "judge_unpriced"
  | "provider_key_missing"
  | "budget"
  | "daily_cap";

/** One evaluation outcome. `value` is null only with an `error`: a failure is never stored as a silent 0. */
export interface ScoreResult {
  value: number | null;
  label?: string;
  reason?: string;
  /** 0..1 */
  confidence?: number;
  costMicro: number;
  judgeModel?: string;
  error?: ScoreErrorCode;
  /** Structured extras (injection flag, cascade record). Metadata only. */
  data?: Record<string, unknown>;
}
