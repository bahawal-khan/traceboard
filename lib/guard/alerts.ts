import type { NormalizedEvent } from "@/lib/ingest/normalize";
import type { GuardVerdict } from "./verdict";

/**
 * Alerts the ingest path raises (pure: facts in, drafts out). An alert is metadata only: ids, numbers and a reason code from a
 * fixed list. Nothing the client typed (an error text, a tool name, a prompt) is copied into a message or into `data`.
 * `dedupeKey` makes each cause raise ONE alert, however often it is reported (docs: db/migrations/0014).
 */
export type AlertSeverity = "info" | "warning" | "critical";
export type AlertType = "budget_exceeded" | "guard_stop";

export interface AlertDraft {
  type: AlertType;
  severity: AlertSeverity;
  message: string;
  dedupeKey: string;
  data: Record<string, string | number | boolean | null>;
}

/** The reasons a Guard-enabled SDK reports with a `guard.stopped` event (tag `guard:<reason>`). `server` is not alerted: it is the consequence of something already alerted. */
export const GUARD_STOP_REASONS = ["loop", "steps", "depth", "time", "budget", "server"] as const;
export type GuardStopReason = (typeof GUARD_STOP_REASONS)[number];

const REASON_TEXT: Record<GuardStopReason, string> = {
  loop: "the same tool call was repeated too many times",
  steps: "the run reached its step limit",
  depth: "the run nested deeper than its depth limit",
  time: "the run reached its time limit",
  budget: "the run reached its local budget",
  server: "the server blocked the call",
};

/** Name of the event a Guard-enabled SDK sends when it stops a call. */
export const GUARD_STOP_EVENT = "guard.stopped";

const MAX_STOP_ALERTS_PER_BATCH = 5;

export function formatUsdMicro(micro: number): string {
  const usd = micro / 1_000_000;
  return usd >= 0.01 || usd === 0 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`;
}

const shortId = (s: string): string => (s.length > 12 ? s.slice(0, 12) : s);

export function alertsFromVerdict(v: GuardVerdict): AlertDraft[] {
  const out: AlertDraft[] = [];
  for (const e of v.exceeded) {
    const block = e.action === "block";
    const limit = formatUsdMicro(e.limit_micro);
    const spent = formatUsdMicro(e.spent_micro);
    let what: string;
    if (e.scope === "trace") what = `A single run (trace ${shortId(e.period_key)}) reached its ${limit} budget (${spent} spent).`;
    else what = `The ${e.period} budget of ${limit} was reached for ${e.period_key} (${spent} spent).`;
    out.push({
      type: "budget_exceeded",
      severity: block ? "critical" : "warning",
      message: `${what} ${block ? "Guard-enabled SDKs stop new calls." : "Calls are not blocked."}`,
      dedupeKey: `budget:${e.budget_id}:${e.period_key}`,
      data: {
        budget_id: e.budget_id,
        scope: e.scope,
        period: e.period,
        period_key: e.period_key,
        action: e.action,
        limit_micro: e.limit_micro,
        spent_micro: e.spent_micro,
      },
    });
  }
  return out;
}

const isReason = (r: string): r is GuardStopReason => (GUARD_STOP_REASONS as readonly string[]).includes(r);

/** One alert per (trace, reason) for the `guard.stopped` events of a batch. Reasons outside the fixed list, and `server`, are ignored. */
export function alertsFromEvents(events: ReadonlyArray<Pick<NormalizedEvent, "name" | "traceId" | "tags" | "eventId">>): AlertDraft[] {
  const out: AlertDraft[] = [];
  const seen = new Set<string>();
  for (const ev of events) {
    if (ev.name !== GUARD_STOP_EVENT) continue;
    const reason = (ev.tags ?? []).map((t) => (t.startsWith("guard:") ? t.slice(6) : "")).find((r) => r && isReason(r));
    if (!reason || reason === "server" || !isReason(reason)) continue;
    const trace = ev.traceId ?? ev.eventId;
    const key = `guard:${trace}:${reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      type: "guard_stop",
      severity: "warning",
      message: `Guard stopped a run (trace ${shortId(trace)}): ${REASON_TEXT[reason]}.`,
      dedupeKey: key,
      data: { trace_id: ev.traceId, reason },
    });
    if (out.length >= MAX_STOP_ALERTS_PER_BATCH) break;
  }
  return out;
}
