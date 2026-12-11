import type { BudgetUsageRow } from "@/lib/events/store";

/**
 * Server-side verdict from the budgets a write touched (docs/ARCHITECTURE.md section 2) plus the project's kill switch.
 * The response of every ingest request carries it; the SDK caches it (lib/guard/memory.ts explains why the server also keeps
 * the last non-ok budget verdict: a batch of pure duplicates touches no budget, so on its own it would read "ok" for a project
 * that is over budget).
 */
export interface GuardVerdict {
  status: "ok" | "alert" | "block";
  exceeded: Array<{
    budget_id: string;
    scope: string;
    period: string;
    period_key: string;
    action: string;
    limit_micro: number;
    spent_micro: number;
  }>;
}

/** What the ingest response says (a superset of GuardVerdict: old SDKs read status and exceeded and ignore the rest). */
export interface GuardResponse extends GuardVerdict {
  /** Only with status "block": "kill_switch" (everything stops) or "budget". */
  reason?: "budget" | "kill_switch";
  /** ISO time a budget block ends (the end of the day or month of the blocking project budget). Absent for the kill switch and for per-run budgets. */
  until?: string;
  /** Seconds the SDK may keep this verdict without hearing from us again. After that its next call passes and the next response decides again. */
  ttl_s: number;
}

export const GUARD = {
  /** Also the SDK's default; the SDK never trusts a larger value than this (a corrupt response must not park an agent for a day). */
  verdictTtlS: 60,
} as const;

/** "5", "0.25", "5.000000" -> integer micro-USD; null when it is not a usable positive number. */
export function usdTextToMicro(text: string): number | null {
  const n = Number(text);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1_000_000) : null;
}

export function budgetVerdict(rows: readonly BudgetUsageRow[]): GuardVerdict {
  const exceeded: GuardVerdict["exceeded"] = [];
  for (const r of rows) {
    const limit = usdTextToMicro(r.limitUsd);
    if (limit === null || r.spentMicro < limit) continue;
    exceeded.push({ budget_id: r.budgetId, scope: r.scope, period: r.period, period_key: r.periodKey, action: r.action, limit_micro: limit, spent_micro: r.spentMicro });
  }
  const status = exceeded.some((e) => e.action === "block") ? "block" : exceeded.length > 0 ? "alert" : "ok";
  return { status, exceeded };
}

/** End (UTC, ms) of the day or month a budget period key names; null for per-run keys (a trace id) and anything unreadable. */
export function periodEndMs(period: string, periodKey: string): number | null {
  if (period === "day") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(periodKey);
    if (!m) return null;
    const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1);
    return Number.isFinite(t) ? t : null;
  }
  if (period === "month") {
    const m = /^(\d{4})-(\d{2})$/.exec(periodKey);
    if (!m) return null;
    const t = Date.UTC(Number(m[1]), Number(m[2]), 1);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/**
 * The verdict the response carries: the budget verdict, plus the kill switch, the reason, how long a budget block lasts and
 * how long the SDK may keep it. The kill switch wins over everything and has no end time (the owner lifts it).
 * Only a PROJECT-scope block stops everything; a per-run (trace-scope) block stops that one trace, which the SDK sees from
 * the `exceeded` entry (its period_key is the trace id).
 */
export function guardVerdict(rows: readonly BudgetUsageRow[], o: { killSwitch: boolean }): GuardResponse {
  const base = budgetVerdict(rows);
  if (o.killSwitch) return { ...base, status: "block", reason: "kill_switch", ttl_s: GUARD.verdictTtlS };
  if (base.status !== "block") return { ...base, ttl_s: GUARD.verdictTtlS };
  let until: number | null = null;
  for (const e of base.exceeded) {
    if (e.action !== "block" || e.scope !== "project") continue;
    const end = periodEndMs(e.period, e.period_key);
    if (end !== null && (until === null || end > until)) until = end;
  }
  return { ...base, reason: "budget", ...(until !== null ? { until: new Date(until).toISOString() } : {}), ttl_s: GUARD.verdictTtlS };
}
