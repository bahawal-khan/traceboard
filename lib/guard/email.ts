import { getEnv } from "@/lib/env";
import type { AlertDraft } from "./alerts";

/**
 * Optional alert email through Resend (plain `fetch`, no dependency). Off unless RESEND_API_KEY is set. The text carries the
 * alert message (built by us from numbers and a reason code, see lib/guard/alerts.ts) and a pointer to the dashboard; nothing the
 * SDK client typed.
 */
export const EMAIL = { timeoutMs: 5_000, endpoint: "https://api.resend.com/emails", defaultFrom: "TraceBoard <onboarding@resend.dev>" } as const;

export type EmailOutcome = { ok: true } | { ok: false; reason: "disabled" | "status" | "timeout" | "network"; status?: number };

export interface EmailDeps {
  apiKey?: string | undefined;
  from?: string | undefined;
  fetch?: typeof fetch;
}

export const emailEnabled = (): boolean => Boolean(getEnv().RESEND_API_KEY);

export async function sendAlertEmail(to: string, projectName: string | null, draft: AlertDraft, deps: EmailDeps = {}): Promise<EmailOutcome> {
  const env = deps.apiKey === undefined && deps.from === undefined ? getEnv() : null;
  const apiKey = deps.apiKey ?? env?.RESEND_API_KEY;
  if (!apiKey) return { ok: false, reason: "disabled" };
  const from = deps.from ?? env?.ALERT_EMAIL_FROM ?? EMAIL.defaultFrom;
  const subject = `[TraceBoard] ${draft.severity === "critical" ? "Budget blocked" : "Alert"}${projectName ? `: ${projectName}` : ""}`;
  const text = `${draft.message}\n\nOpen the Guard tab of your project in TraceBoard to see and resolve it.`;
  try {
    const res = await (deps.fetch ?? fetch)(EMAIL.endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject, text }),
      redirect: "manual",
      signal: AbortSignal.timeout(EMAIL.timeoutMs),
    });
    return res.status >= 200 && res.status < 300 ? { ok: true } : { ok: false, reason: "status", status: res.status };
  } catch (e) {
    return { ok: false, reason: (e as { name?: string }).name === "TimeoutError" ? "timeout" : "network" };
  }
}
