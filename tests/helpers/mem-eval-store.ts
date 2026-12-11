import type { EvaluatorConfig } from "@/lib/eval/config";
import type { EvalStore, OnlineTargetWork, ReserveOutcome, ResolvedEvaluator, RunInfo, ScoreRow, WorkItem } from "@/lib/eval/store";

/** An in-memory EvalStore with the same reservation rules as lib/repo/eval-store.ts (budget, daily cap, cancel). For unit tests of the runner. */
export class MemStore implements EvalStore {
  status: RunInfo["status"] = "running";
  spent = 0;
  daily = 0;
  dailyCap = Number.POSITIVE_INFINITY;
  judgeCalls = 0;
  error: string | null = null;
  scores = new Map<string, ScoreRow>();
  cascade = { items: 0, escalated: 0, savedMicro: 0 };
  /** Set to make saveScores throw once after `n` successful saves (a crash between judging and saving). */
  crashAfterSaves: number | null = null;
  saves = 0;
  unitsTotal = 0;
  work: WorkItem[];
  online: OnlineTargetWork = { evaluator: null, targets: [] };

  constructor(
    public evaluators: ResolvedEvaluator[],
    items: number | WorkItem[],
    public budgetMicro: number,
    public reps = 1,
  ) {
    this.work = typeof items === "number" ? Array.from({ length: items }, (_, i) => ({ experimentItemId: `item-${String(i).padStart(5, "0")}`, input: `question ${i}`, expected: `answer ${i}`, output: `answer ${i}`, latencyMs: 100, costMicro: 10 })) : items;
    this.unitsTotal = this.work.filter((w) => w.output !== undefined).length * evaluators.length * reps;
  }

  get itemIds(): string[] {
    return this.work.map((w) => w.experimentItemId);
  }

  async getRun(): Promise<RunInfo | null> {
    return { id: "exp", projectId: "p", status: this.status, budgetMicro: this.budgetMicro, spentMicro: this.spent, reps: this.reps, evaluators: this.evaluators };
  }
  async loadWork(_e: string, ids: readonly string[]) {
    return this.work.filter((w) => ids.includes(w.experimentItemId));
  }
  async scoredKeys() {
    return new Set([...this.scores.values()].map((s) => `${s.targetId}|${s.evaluatorVersionId}|${s.rep}`));
  }
  async reserve(experimentId: string | null, est: number): Promise<ReserveOutcome> {
    if (experimentId !== null && this.status !== "running") return "cancelled";
    if (experimentId !== null && this.spent + est > this.budgetMicro) return "budget";
    if (this.daily + est > this.dailyCap) return "daily_cap";
    if (experimentId !== null) this.spent += est;
    this.daily += est;
    return "ok";
  }
  async settle(experimentId: string | null, est: number, actual: number, calls: number) {
    if (experimentId !== null) this.spent = Math.max(0, this.spent + actual - est);
    this.daily = Math.max(0, this.daily + actual - est);
    this.judgeCalls += calls;
  }
  async saveScores(rows: readonly ScoreRow[]) {
    if (this.crashAfterSaves !== null && this.saves >= this.crashAfterSaves) {
      this.crashAfterSaves = null;
      throw new Error("crash");
    }
    this.saves++;
    for (const r of rows) this.scores.set(`${r.targetType}|${r.targetId}|${r.evaluatorVersionId}|${r.rep}`, r);
  }
  async addCascade(_e: string, s: { items: number; escalated: number; savedMicro: number }) {
    this.cascade.items += s.items;
    this.cascade.escalated += s.escalated;
    this.cascade.savedMicro += s.savedMicro;
  }
  async failExperiment(_e: string, code: string) {
    if (this.status === "running") {
      this.status = "failed";
      this.error = code;
    }
  }
  async completeIfDone() {
    if (this.status === "running" && this.scores.size >= this.unitsTotal) {
      this.status = "completed";
      return true;
    }
    return false;
  }
  async loadOnline() {
    return this.online;
  }
  async onlineScored(_v: string, _t: "trace" | "thread", ids: readonly string[]) {
    return new Set([...this.scores.values()].filter((s) => ids.includes(s.targetId)).map((s) => s.targetId));
  }
}

export const codeEv = (id: string, config: EvaluatorConfig): ResolvedEvaluator => ({ evaluatorVersionId: id, evaluatorId: `e-${id}`, name: `ev-${id}`, config });
