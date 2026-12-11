import { describe, expect, it } from "vitest";
import type { BudgetUsageRow } from "@/lib/events/store";
import { VerdictMemory } from "@/lib/guard/memory";
import { budgetVerdict, guardVerdict, periodEndMs, usdTextToMicro } from "@/lib/guard/verdict";

const row = (o: Partial<BudgetUsageRow> = {}): BudgetUsageRow => ({
  budgetId: "b1", scope: "project", period: "day", limitUsd: "5.000000", action: "block", periodKey: "2026-12-10", spentMicro: 5_000_000, ...o,
});

describe("guardVerdict", () => {
  it("keeps budgetVerdict unchanged and adds ttl_s, reason and the end of the period for a project block", () => {
    expect(budgetVerdict([])).toEqual({ status: "ok", exceeded: [] });
    expect(guardVerdict([], { killSwitch: false })).toEqual({ status: "ok", exceeded: [], ttl_s: 60 });
    const v = guardVerdict([row()], { killSwitch: false });
    expect(v).toMatchObject({ status: "block", reason: "budget", until: "2026-12-11T00:00:00.000Z", ttl_s: 60 });
    expect(v.exceeded).toEqual([{ budget_id: "b1", scope: "project", period: "day", period_key: "2026-12-10", action: "block", limit_micro: 5_000_000, spent_micro: 5_000_000 }]);
  });

  it("a month budget ends at the start of the next month (also across a year)", () => {
    expect(guardVerdict([row({ period: "month", periodKey: "2026-12" })], { killSwitch: false }).until).toBe("2027-01-01T00:00:00.000Z");
    expect(guardVerdict([row({ period: "month", periodKey: "2026-02" })], { killSwitch: false }).until).toBe("2026-03-01T00:00:00.000Z");
  });

  it("the latest end wins when several project budgets block; a per-run block has no end time", () => {
    const v = guardVerdict([row(), row({ budgetId: "b2", period: "month", periodKey: "2026-12" })], { killSwitch: false });
    expect(v.until).toBe("2027-01-01T00:00:00.000Z");
    const run = guardVerdict([row({ scope: "trace", period: "run", periodKey: "trace-1" })], { killSwitch: false });
    expect(run).toMatchObject({ status: "block", reason: "budget" });
    expect(run).not.toHaveProperty("until");
  });

  it("an alert-only budget raises the status to alert and blocks nothing", () => {
    const v = guardVerdict([row({ action: "alert" })], { killSwitch: false });
    expect(v.status).toBe("alert");
    expect(v).not.toHaveProperty("reason");
  });

  it("a budget below its limit, and a limit that is not a number, are not exceeded", () => {
    expect(guardVerdict([row({ spentMicro: 4_999_999 })], { killSwitch: false }).status).toBe("ok");
    expect(guardVerdict([row({ limitUsd: "abc" })], { killSwitch: false }).status).toBe("ok");
  });

  it("the kill switch blocks with its own reason, no end time, and wins over everything", () => {
    const v = guardVerdict([row({ action: "alert" })], { killSwitch: true });
    expect(v).toMatchObject({ status: "block", reason: "kill_switch", ttl_s: 60 });
    expect(v).not.toHaveProperty("until");
    expect(guardVerdict([], { killSwitch: true }).status).toBe("block");
  });
});

describe("period helpers", () => {
  it("periodEndMs reads day and month keys only", () => {
    expect(periodEndMs("day", "2026-12-31")).toBe(Date.UTC(2027, 0, 1));
    expect(periodEndMs("month", "2026-12")).toBe(Date.UTC(2027, 0, 1));
    expect(periodEndMs("run", "abc")).toBeNull();
    expect(periodEndMs("day", "2026-12")).toBeNull();
    expect(periodEndMs("month", "x")).toBeNull();
  });
  it("usdTextToMicro", () => {
    expect(usdTextToMicro("5")).toBe(5_000_000);
    expect(usdTextToMicro("0.000001")).toBe(1);
    expect(usdTextToMicro("0")).toBeNull();
    expect(usdTextToMicro("-1")).toBeNull();
    expect(usdTextToMicro("x")).toBeNull();
  });
});

describe("VerdictMemory", () => {
  const block = () => guardVerdict([row()], { killSwitch: false });
  const ok = () => guardVerdict([], { killSwitch: false });

  it("a duplicate-only batch (an ok answer) cannot lift a budget block this instance has seen", () => {
    let t = Date.parse("2026-12-10T10:00:00Z");
    const m = new VerdictMemory(() => t);
    expect(m.merge("p", block()).status).toBe("block");
    expect(m.merge("p", ok())).toMatchObject({ status: "block", reason: "budget" });
    t += 59_000;
    expect(m.merge("p", ok()).status).toBe("block");
    t += 2_000; // 61 s after the last block was seen: forgotten
    expect(m.merge("p", ok()).status).toBe("ok");
  });

  it("is per project", () => {
    const m = new VerdictMemory();
    m.merge("a", block());
    expect(m.merge("b", ok()).status).toBe("ok");
  });

  it("the kill switch is never remembered: lifting it shows on the next response", () => {
    const m = new VerdictMemory();
    expect(m.merge("p", guardVerdict([], { killSwitch: true })).reason).toBe("kill_switch");
    expect(m.merge("p", ok()).status).toBe("ok");
  });

  it("a remembered block whose period ended is dropped, and forget() clears it", () => {
    let t = Date.parse("2026-12-10T23:59:30Z");
    const m = new VerdictMemory(() => t);
    m.merge("p", block()); // until 2026-12-11T00:00:00Z
    t = Date.parse("2026-12-11T00:00:01Z");
    expect(m.merge("p", ok()).status).toBe("ok");
    m.merge("p", block());
    m.forget("p");
    expect(m.merge("p", ok()).status).toBe("ok");
  });

  it("an alert answer is replaced by the remembered block too", () => {
    const m = new VerdictMemory(() => Date.parse("2026-12-10T12:00:00Z")); // fixed clock: the fixture's period ends 2026-12-11
    m.merge("p", block());
    expect(m.merge("p", guardVerdict([row({ budgetId: "b9", action: "alert" })], { killSwitch: false })).status).toBe("block");
  });
});
