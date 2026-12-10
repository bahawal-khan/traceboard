import { z } from "zod";
import { parseWebhookUrl } from "@/lib/guard/webhook";

export const budgetId = z.string().uuid();
export const alertId = z.string().uuid();

/** Largest and smallest budget the dashboard accepts, in USD. */
export const BUDGET_LIMITS = { minUsd: 0.01, maxUsd: 1_000_000 } as const;

/**
 * A budget. A per-trace budget is a per-run budget (period "run"); a project budget runs per UTC day or month.
 * `limit_usd` may be a number or a decimal string; it is stored as numeric text with 6 decimals.
 */
export const createBudgetInput = z
  .object({
    scope: z.enum(["project", "trace"]),
    period: z.enum(["day", "month", "run"]).optional(),
    limit_usd: z.union([z.number(), z.string().trim().regex(/^\d{1,7}(\.\d{1,6})?$/, "not a number")]).transform((v) => Number(v)),
    action: z.enum(["alert", "block"]),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!Number.isFinite(v.limit_usd) || v.limit_usd < BUDGET_LIMITS.minUsd || v.limit_usd > BUDGET_LIMITS.maxUsd) {
      ctx.addIssue({ code: "custom", path: ["limit_usd"], message: `between ${BUDGET_LIMITS.minUsd} and ${BUDGET_LIMITS.maxUsd}` });
    }
    const period = v.period ?? (v.scope === "trace" ? "run" : "day");
    if (v.scope === "trace" && period !== "run") ctx.addIssue({ code: "custom", path: ["period"], message: "a per-trace budget is per run" });
    if (v.scope === "project" && period === "run") ctx.addIssue({ code: "custom", path: ["period"], message: "a project budget is per day or month" });
  })
  .transform((v) => ({
    scope: v.scope,
    period: v.period ?? (v.scope === "trace" ? ("run" as const) : ("day" as const)),
    limitUsd: v.limit_usd.toFixed(6),
    action: v.action,
  }));

export type CreateBudgetInput = z.infer<typeof createBudgetInput>;

const webhookUrl = z
  .string()
  .trim()
  .refine((s) => parseWebhookUrl(s).ok, "must be a public https URL");

const alertEmail = z
  .string()
  .trim()
  .max(254)
  .email()
  .refine((s) => !/[\u0000-\u001f\u007f<>,;]/.test(s), "invalid characters");

/** Owner settings of the Guard tab. Every key is optional (only what is sent changes); null clears the webhook or the email. */
export const updateGuardInput = z
  .object({
    kill_switch: z.boolean().optional(),
    webhook_url: z.union([webhookUrl, z.null()]).optional(),
    alert_email: z.union([alertEmail, z.null()]).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "nothing to change");

export type UpdateGuardInput = z.infer<typeof updateGuardInput>;
