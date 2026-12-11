import { evaluateCode } from "./code";
import { type JudgeConfig, type Provider, judgeConfig, kindOf, type CodeConfig } from "./config";
import { JudgeHttpError, type JudgeClient } from "./judge/client";
import { estimateUnit, judgeEvaluate, MissingKeyError, type JudgeDeps, type JudgePricer } from "./judge/run";
import type { ClientResolver, EvalStore, ResolvedEvaluator, ScoreRow, WorkItem } from "./store";
import type { EvalTarget, ScoreResult } from "./types";

export const RUNNER = { concurrency: 4, retryDelayS: 30, unitsPerJob: 25 } as const;

export interface RunnerDeps {
  store: EvalStore;
  clients: ClientResolver;
  price: JudgePricer;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface ChunkOutcome {
  /** done: nothing left for this job. retry: run it again later (transient provider failure or the time budget ran out). */
  outcome: "done" | "retry";
  retryInS?: number;
  scored: number;
}

const text = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : typeof v === "string" ? v : JSON.stringify(v));

/**
 * What an experiment item looks like to an evaluator. The produced output can be a string, or an object with `output` / `text`
 * (the answer), `tool_calls` [{name, args}] and `steps` (how many steps the run took).
 */
export function targetFromItem(w: WorkItem): EvalTarget {
  const out = w.output;
  const obj = out !== null && typeof out === "object" && !Array.isArray(out) ? (out as Record<string, unknown>) : null;
  const answer = obj ? (obj.output ?? obj.text ?? (("tool_calls" in obj || "steps" in obj) ? undefined : out)) : out;
  const calls = obj && Array.isArray(obj.tool_calls) ? (obj.tool_calls as Array<{ name?: unknown; args?: unknown }>).filter((c) => typeof c?.name === "string").map((c) => ({ name: String(c.name), args: c.args })) : undefined;
  const t: EvalTarget = { kind: "experiment_item", expected: w.expected ?? undefined, latencyMs: w.latencyMs, costMicro: w.costMicro };
  const input = text(w.input);
  if (input !== undefined) t.inputText = input;
  const outputText = text(answer);
  if (outputText !== undefined) t.outputText = outputText;
  if (out !== undefined) t.output = answer ?? out;
  if (calls) t.toolCalls = calls;
  if (obj && typeof obj.steps === "number") t.steps = obj.steps;
  else if (calls) t.steps = calls.length;
  return t;
}

function toRow(base: Pick<ScoreRow, "targetType" | "targetId" | "experimentId" | "rep">, ev: ResolvedEvaluator, r: ScoreResult): ScoreRow {
  return {
    ...base,
    evaluatorVersionId: ev.evaluatorVersionId,
    name: ev.name,
    value: r.value,
    label: r.label ?? null,
    reason: r.reason?.slice(0, 500) ?? null,
    confidence: r.confidence ?? null,
    costMicro: r.costMicro,
    judgeModel: r.judgeModel ?? null,
    error: r.error ?? null,
    data: r.data ?? {},
  };
}

async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

interface JudgeUnit {
  base: Pick<ScoreRow, "targetType" | "targetId" | "experimentId" | "rep">;
  ev: ResolvedEvaluator;
  cfg: JudgeConfig;
  target: EvalTarget;
  est: number;
}

/**
 * Scores a list of (target x evaluator) units. Code evaluators run inline; judge units are reserved against the experiment
 * budget (when `experimentId` is set) and the project's daily cap BEFORE any call is made: first the whole batch with one
 * statement, and when that does not fit, unit by unit, so the budget is spent down to the last unit that fits and never past it.
 */
async function scoreUnits(
  deps: RunnerDeps,
  experimentId: string | null,
  units: Array<{ base: JudgeUnit["base"]; ev: ResolvedEvaluator; target: EvalTarget }>,
  deadline: number,
): Promise<{ rows: ScoreRow[]; abort: string | null; transient: boolean }> {
  const now = deps.now ?? Date.now;
  const rows: ScoreRow[] = [];
  const judge: JudgeUnit[] = [];
  for (const u of units) {
    if (kindOf(u.ev.config) === "code") {
      rows.push(toRow(u.base, u.ev, evaluateCode(u.ev.config as CodeConfig, u.target)));
      continue;
    }
    const cfg = judgeConfig.parse(u.ev.config);
    const text = cfg.subject === "conversation" ? u.target.turns?.length : u.target.outputText;
    if (!text) {
      rows.push(toRow(u.base, u.ev, { value: null, error: u.target.kind === "experiment_item" ? "no_output" : "no_content", costMicro: 0 }));
      continue;
    }
    const est = estimateUnit(cfg, u.target, deps.price);
    if (est === null) {
      rows.push(toRow(u.base, u.ev, { value: null, error: "judge_unpriced", costMicro: 0, judgeModel: cfg.judge.model }));
      continue;
    }
    judge.push({ base: u.base, ev: u.ev, cfg, target: u.target, est });
  }
  if (judge.length === 0) return { rows, abort: null, transient: false };

  const providers = [...new Set(judge.flatMap((j) => [j.cfg.judge.provider, j.cfg.strong?.provider].filter((p): p is Provider => !!p)))];
  const clients = await deps.clients(providers);
  const judgeDeps: JudgeDeps = {
    client: (p) => (clients[p] as JudgeClient | undefined) ?? null,
    price: deps.price,
    deadline,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.random ? { random: deps.random } : {}),
  };

  let abort: string | null = null;
  let transient = false;
  const setAbort = (a: string) => {
    abort ??= a;
  };

  const run = async (u: JudgeUnit): Promise<{ cost: number } | null> => {
    try {
      const r = await judgeEvaluate(judgeDeps, u.cfg, u.target);
      rows.push(toRow(u.base, u.ev, r));
      return { cost: r.costMicro };
    } catch (e) {
      if (e instanceof MissingKeyError) setAbort("provider_key_missing");
      else if (e instanceof JudgeHttpError && e.kind === "auth") setAbort("provider_key_rejected");
      else if (e instanceof JudgeHttpError) transient = true;
      else throw e;
      return null;
    }
  };

  const total = judge.reduce((s, j) => s + j.est, 0);
  const whole = await deps.store.reserve(experimentId, total);
  if (whole === "cancelled") return { rows, abort: "cancelled", transient };
  if (whole === "ok") {
    let actual = 0;
    let calls = 0;
    await mapLimit(judge, 4, async (u) => {
      if (abort || now() > deadline) return;
      const r = await run(u);
      if (r) {
        actual += r.cost;
        calls += 1;
      }
    });
    // Units that did not run (failure, deadline) give their reservation back.
    await deps.store.settle(experimentId, total, actual, calls);
    return { rows, abort, transient: transient || (!abort && rows.length < units.length) };
  }

  // The batch does not fit: reserve one unit at a time, in order, until one does not.
  for (const u of judge) {
    if (abort || now() > deadline) break;
    const got = await deps.store.reserve(experimentId, u.est);
    if (got !== "ok") {
      setAbort(got === "cancelled" ? "cancelled" : got === "daily_cap" ? "daily_cap" : "budget_exceeded");
      break;
    }
    const r = await run(u);
    await deps.store.settle(experimentId, u.est, r?.cost ?? 0, r ? 1 : 0);
  }
  return { rows, abort, transient: transient || (!abort && rows.length < units.length) };
}

function cascadeStats(rows: readonly ScoreRow[]): { items: number; escalated: number; savedMicro: number } {
  let items = 0;
  let escalated = 0;
  let saved = 0;
  for (const r of rows) {
    const c = r.data.cascade as { escalated?: boolean; saved_micro?: number } | undefined;
    if (!c) continue;
    items += 1;
    if (c.escalated) escalated += 1;
    else saved += Math.max(0, Number(c.saved_micro) || 0);
  }
  return { items, escalated, savedMicro: saved };
}

/** One `eval.chunk` job: score some items of an experiment. Idempotent: a unit that already has a score is skipped, so a job that runs twice leaves one score per unit. */
export async function runExperimentChunk(deps: RunnerDeps, payload: { experimentId: string; itemIds: string[] }, deadline: number): Promise<ChunkOutcome> {
  const run = await deps.store.getRun(payload.experimentId);
  if (!run || run.status !== "running") return { outcome: "done", scored: 0 };
  const [work, scored] = await Promise.all([deps.store.loadWork(payload.experimentId, payload.itemIds), deps.store.scoredKeys(payload.experimentId, payload.itemIds)]);

  const units: Array<{ base: JudgeUnit["base"]; ev: ResolvedEvaluator; target: EvalTarget }> = [];
  for (const w of work) {
    if (w.output === undefined || w.output === null) continue; // nothing was produced: nothing to evaluate
    const target = targetFromItem(w);
    for (const ev of run.evaluators) {
      for (let rep = 0; rep < run.reps; rep++) {
        if (scored.has(`${w.experimentItemId}|${ev.evaluatorVersionId}|${rep}`)) continue;
        units.push({ base: { targetType: "experiment_item", targetId: w.experimentItemId, experimentId: run.id, rep }, ev, target });
      }
    }
  }

  const { rows, abort, transient } = await scoreUnits(deps, run.id, units, deadline);
  if (rows.length > 0) {
    await deps.store.saveScores(rows);
    const c = cascadeStats(rows);
    if (c.items > 0) await deps.store.addCascade(run.id, c);
  }
  if (abort && abort !== "cancelled") {
    await deps.store.failExperiment(run.id, abort);
    return { outcome: "done", scored: rows.length };
  }
  if (abort === "cancelled") return { outcome: "done", scored: rows.length };
  if (transient) return { outcome: "retry", retryInS: RUNNER.retryDelayS, scored: rows.length };
  await deps.store.completeIfDone(run.id);
  return { outcome: "done", scored: rows.length };
}

/** One `eval.online.chunk` job: score finished traces or threads with an online evaluator. Only the daily cap applies (no experiment budget). */
export async function runOnlineChunk(
  deps: RunnerDeps,
  payload: { evaluatorVersionId: string; targetType: "trace" | "thread"; targetIds: string[] },
  deadline: number,
): Promise<ChunkOutcome> {
  const [work, already] = await Promise.all([
    deps.store.loadOnline(payload.evaluatorVersionId, payload.targetType, payload.targetIds),
    deps.store.onlineScored(payload.evaluatorVersionId, payload.targetType, payload.targetIds),
  ]);
  if (!work.evaluator) return { outcome: "done", scored: 0 };
  const ev = work.evaluator;
  const units = work.targets
    .filter((t) => !already.has(t.id))
    .map((t) => ({ base: { targetType: payload.targetType, targetId: t.id, experimentId: null, rep: 0 }, ev, target: t.target }));
  const { rows, abort, transient } = await scoreUnits(deps, null, units, deadline);
  if (rows.length > 0) await deps.store.saveScores(rows);
  if (abort) return { outcome: "done", scored: rows.length }; // key problems / daily cap: the next sweep tries again (the sweep only picks unscored targets)
  if (transient) return { outcome: "retry", retryInS: RUNNER.retryDelayS, scored: rows.length };
  return { outcome: "done", scored: rows.length };
}
