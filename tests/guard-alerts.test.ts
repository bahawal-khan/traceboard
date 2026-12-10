import { describe, expect, it } from "vitest";
import { alertsFromEvents, alertsFromVerdict, formatUsdMicro, GUARD_STOP_EVENT } from "@/lib/guard/alerts";
import { budgetVerdict } from "@/lib/guard/verdict";

const exceeded = (o: Record<string, unknown> = {}) => ({ budget_id: "b1", scope: "project", period: "day", period_key: "2026-12-10", action: "block", limit_micro: 5_000_000, spent_micro: 5_100_000, ...o });

describe("alertsFromVerdict", () => {
  it("one alert per exceeded budget and period, critical for block and warning for alert, with a stable dedupe key", () => {
    const [a] = alertsFromVerdict({ status: "block", exceeded: [exceeded()] });
    expect(a).toMatchObject({ type: "budget_exceeded", severity: "critical", dedupeKey: "budget:b1:2026-12-10" });
    expect(a!.message).toBe("The day budget of $5.00 was reached for 2026-12-10 ($5.10 spent). Guard-enabled SDKs stop new calls.");
    expect(a!.data).toMatchObject({ budget_id: "b1", scope: "project", limit_micro: 5_000_000, spent_micro: 5_100_000 });
    const [w] = alertsFromVerdict({ status: "alert", exceeded: [exceeded({ action: "alert" })] });
    expect(w).toMatchObject({ severity: "warning" });
    expect(w!.message).toContain("Calls are not blocked.");
  });

  it("a new period is a new alert; a per-run budget names the (shortened) trace", () => {
    const [d1] = alertsFromVerdict({ status: "block", exceeded: [exceeded()] });
    const [d2] = alertsFromVerdict({ status: "block", exceeded: [exceeded({ period_key: "2026-12-11" })] });
    expect(d1!.dedupeKey).not.toBe(d2!.dedupeKey);
    const [r] = alertsFromVerdict({ status: "block", exceeded: [exceeded({ scope: "trace", period: "run", period_key: "abcdef0123456789abcdef" })] });
    expect(r!.message).toContain("trace abcdef012345)");
    expect(r!.message).not.toContain("abcdef0123456789");
  });

  it("nothing exceeded, nothing raised; formatting of small amounts", () => {
    expect(alertsFromVerdict(budgetVerdict([]))).toEqual([]);
    expect(formatUsdMicro(1_234_567)).toBe("$1.23");
    expect(formatUsdMicro(2_500)).toBe("$0.0025");
    expect(formatUsdMicro(0)).toBe("$0.00");
  });
});

describe("alertsFromEvents", () => {
  const ev = (o: Record<string, unknown> = {}) => ({ eventId: "e1", name: GUARD_STOP_EVENT, traceId: "trace-1", tags: ["guard", "guard:loop"], ...o }) as never;

  it("raises one guard_stop alert per (trace, reason) from the SDK's guard.stopped events", () => {
    const out = alertsFromEvents([ev(), ev({ eventId: "e2" }), ev({ eventId: "e3", tags: ["guard", "guard:steps"] }), ev({ eventId: "e4", traceId: "trace-2" })]);
    expect(out.map((a) => a.dedupeKey)).toEqual(["guard:trace-1:loop", "guard:trace-1:steps", "guard:trace-2:loop"]);
    expect(out[0]).toMatchObject({ type: "guard_stop", severity: "warning", data: { trace_id: "trace-1", reason: "loop" } });
    expect(out[0]!.message).toBe("Guard stopped a run (trace trace-1): the same tool call was repeated too many times.");
  });

  it("ignores other events, the server reason (already alerted), unknown reasons and missing tags; client text never reaches the message", () => {
    expect(alertsFromEvents([ev({ name: "something" }), ev({ tags: ["guard", "guard:server"] }), ev({ tags: ["guard:<script>"] }), ev({ tags: null }), ev({ tags: ["guard"] })])).toEqual([]);
    const [a] = alertsFromEvents([ev({ traceId: "t".repeat(40), tags: ["guard:time", "my secret"] })]);
    expect(a!.message).not.toContain("secret");
    expect(a!.message).toContain("trace tttttttttttt)");
  });

  it("an event without a trace id falls back to its event id; at most 5 alerts per batch", () => {
    expect(alertsFromEvents([ev({ traceId: null, eventId: "evt-9" })])[0]!.dedupeKey).toBe("guard:evt-9:loop");
    const many = Array.from({ length: 20 }, (_, i) => ev({ eventId: `e${i}`, traceId: `t${i}` }));
    expect(alertsFromEvents(many)).toHaveLength(5);
  });
});
