import { judgeConfig, kindOf, type EvaluatorConfig } from "./config";
import { estimateUnit, type JudgePricer } from "./judge/run";
import { targetFromItem } from "./runner";

/**
 * The cost estimate shown BEFORE an experiment runs and used as its budget check. It is an upper-ish bound: every judge call
 * is priced at the prompt size of the item, worst case (retry on an invalid answer; the cascade's escalation of every item
 * is NOT assumed, but the strong judge is counted twice per item, as in the per-unit reservation).
 */
export interface EstimateItem {
  input: unknown;
  expected: unknown;
  output?: unknown;
}

export interface Estimate {
  units: number;
  judgeUnits: number;
  /** Micro-USD; null when a judge model has no price. */
  costMicro: number | null;
  unpricedModels: string[];
  warnings: string[];
}

export function estimateExperiment(
  items: readonly EstimateItem[],
  evaluators: ReadonlyArray<{ name: string; config: EvaluatorConfig }>,
  reps: number,
  price: JudgePricer,
): Estimate {
  let total = 0;
  let units = 0;
  let judgeUnits = 0;
  const unpriced = new Set<string>();
  for (const ev of evaluators) {
    const isJudge = kindOf(ev.config) === "llm_judge";
    units += items.length * reps;
    if (!isJudge) continue;
    const cfg = judgeConfig.parse(ev.config);
    for (const it of items) {
      const t = targetFromItem({
        experimentItemId: "",
        input: it.input,
        expected: it.expected,
        // Before the run there is no output: assume one as long as the input (a typical answer is shorter than a prompt).
        output: it.output ?? (typeof it.input === "string" ? it.input : JSON.stringify(it.input)),
        latencyMs: null,
        costMicro: null,
      });
      const e = estimateUnit(cfg, t, price);
      if (e === null) {
        unpriced.add(cfg.judge.model);
        if (cfg.strong) unpriced.add(cfg.strong.model);
        continue;
      }
      total += e * reps;
      judgeUnits += reps;
    }
  }
  return { units, judgeUnits, costMicro: unpriced.size > 0 ? null : total, unpricedModels: [...unpriced], warnings: [] };
}
