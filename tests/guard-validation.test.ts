import { describe, expect, it } from "vitest";
import { createBudgetInput, updateGuardInput, BUDGET_LIMITS } from "@/lib/validation/guard";

describe("createBudgetInput", () => {
  it("defaults the period by scope and formats the limit with 6 decimals", () => {
    expect(createBudgetInput.parse({ scope: "project", limit_usd: 5, action: "block" })).toEqual({ scope: "project", period: "day", limitUsd: "5.000000", action: "block" });
    expect(createBudgetInput.parse({ scope: "trace", limit_usd: "0.25", action: "alert" })).toEqual({ scope: "trace", period: "run", limitUsd: "0.250000", action: "alert" });
    expect(createBudgetInput.parse({ scope: "project", period: "month", limit_usd: "1234.5", action: "alert" }).limitUsd).toBe("1234.500000");
  });
  it.each([
    [{ scope: "project", period: "run", limit_usd: 1, action: "alert" }],
    [{ scope: "trace", period: "day", limit_usd: 1, action: "alert" }],
    [{ scope: "trace", period: "month", limit_usd: 1, action: "alert" }],
    [{ scope: "project", limit_usd: BUDGET_LIMITS.minUsd / 2, action: "alert" }],
    [{ scope: "project", limit_usd: BUDGET_LIMITS.maxUsd + 1, action: "alert" }],
    [{ scope: "project", limit_usd: -5, action: "alert" }],
    [{ scope: "project", limit_usd: Number.NaN, action: "alert" }],
    [{ scope: "project", limit_usd: "1e3", action: "alert" }],
    [{ scope: "project", limit_usd: "5 dollars", action: "alert" }],
    [{ scope: "project", limit_usd: "", action: "alert" }],
    [{ scope: "project", limit_usd: 1, action: "ban" }],
    [{ scope: "everything", limit_usd: 1, action: "alert" }],
    [{ scope: "project", limit_usd: 1, action: "alert", extra: true }],
    [{ limit_usd: 1, action: "alert" }],
    [null],
    ["5"],
  ])("rejects %j", (bad) => expect(createBudgetInput.safeParse(bad).success).toBe(false));
  it("accepts the bounds", () => {
    expect(createBudgetInput.safeParse({ scope: "project", limit_usd: BUDGET_LIMITS.minUsd, action: "alert" }).success).toBe(true);
    expect(createBudgetInput.safeParse({ scope: "project", limit_usd: BUDGET_LIMITS.maxUsd, action: "alert" }).success).toBe(true);
  });
});

describe("updateGuardInput", () => {
  it("takes any subset and null to clear", () => {
    expect(updateGuardInput.parse({ kill_switch: true })).toEqual({ kill_switch: true });
    expect(updateGuardInput.parse({ webhook_url: " https://example.com/h " })).toEqual({ webhook_url: "https://example.com/h" });
    expect(updateGuardInput.parse({ webhook_url: null, alert_email: null })).toEqual({ webhook_url: null, alert_email: null });
    expect(updateGuardInput.parse({ alert_email: "Me@Example.com" })).toEqual({ alert_email: "Me@Example.com" });
  });
  it.each([
    [{}], [{ kill_switch: "yes" }], [{ webhook_url: "http://example.com" }], [{ webhook_url: "https://169.254.169.254/" }], [{ webhook_url: "" }],
    [{ alert_email: "not-an-email" }], [{ alert_email: "a@b.co, c@d.co" }], [{ alert_email: "x".repeat(250) + "@b.co" }], [{ unknown: 1 }], [{ webhook_secret: "x" }],
  ])("rejects %j", (bad) => expect(updateGuardInput.safeParse(bad).success).toBe(false));
});
