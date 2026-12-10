import { TtlCache } from "@/lib/ttl-cache";
import type { Logger } from "@/lib/logger";
import type { ApiKeyCtx } from "@/lib/repo/tenant";
import type { DeliveryOutcome, RaiseResult } from "@/lib/repo/alerts";
import type { AlertDraft } from "./alerts";
import type { EmailOutcome } from "./email";
import type { SendOutcome } from "./webhook";
import { alertEventBody } from "./webhook";

export interface NotifierDeps {
  raise: (ctx: ApiKeyCtx, drafts: readonly AlertDraft[]) => Promise<RaiseResult>;
  record: (ctx: ApiKeyCtx, outcomes: readonly DeliveryOutcome[]) => Promise<void>;
  decryptSecret: (payload: string, projectId: string) => string;
  sendWebhook: (url: string, secret: string, event: { id: string; type: string; body: unknown }) => Promise<SendOutcome>;
  /** null, or an outcome with reason "disabled", when alert emails are not enabled on this deployment. */
  sendEmail: ((to: string, draft: AlertDraft) => Promise<EmailOutcome>) | null;
  log: Logger;
  now?: () => number;
}

/** An alert cause already handled by this instance in the last minutes is not sent to the database again. */
const SEEN_TTL_MS = 5 * 60_000;
const SEEN_MAX = 2_000;

/**
 * Raises alerts and delivers them (webhook, email) for the alerts that were NEW. Never throws and never delays the ingest
 * response (the handler runs it after the response). A failed channel is recorded as 'failed' on the alert and logged without
 * the URL, the secret or any response body; there is no retry queue (the alert stays in the dashboard either way).
 */
export function createAlertNotifier(deps: NotifierDeps) {
  const seen = new TtlCache<true>(SEEN_MAX, SEEN_TTL_MS, deps.now);
  const cacheKey = (pid: string, d: AlertDraft) => `${pid}|${d.dedupeKey}`;

  return async function notify(ctx: ApiKeyCtx, drafts: readonly AlertDraft[]): Promise<void> {
    const projectId = ctx.projectIds[0];
    if (!projectId || drafts.length === 0) return;
    const fresh = drafts.filter((d) => !seen.get(cacheKey(projectId, d)));
    if (fresh.length === 0) return;
    try {
      const { raised, targets } = await deps.raise(ctx, fresh);
      for (const d of fresh) seen.set(cacheKey(projectId, d), true);
      if (raised.length === 0) return;
      const secret = targets.webhookUrl && targets.webhookSecretEnc ? safeDecrypt(deps, targets.webhookSecretEnc, projectId) : null;
      const outcomes: DeliveryOutcome[] = [];
      for (const a of raised) {
        let webhook: DeliveryOutcome["webhook"] = null;
        let email: DeliveryOutcome["email"] = null;
        if (targets.webhookUrl && secret) {
          const r = await deps.sendWebhook(targets.webhookUrl, secret, { id: a.id, type: "alert.created", body: alertEventBody(a, a.draft, projectId) });
          webhook = r.ok ? "sent" : "failed";
          if (!r.ok) deps.log.warn("alert webhook failed", { projectId, reason: r.reason, status: r.status });
        } else if (targets.webhookUrl) {
          webhook = "failed";
        }
        if (targets.alertEmail && deps.sendEmail) {
          const r = await deps.sendEmail(targets.alertEmail, a.draft);
          const off = !r.ok && r.reason === "disabled";
          email = off ? null : r.ok ? "sent" : "failed";
          if (!r.ok && !off) deps.log.warn("alert email failed", { projectId, reason: r.reason, status: r.status });
        }
        if (webhook || email) outcomes.push({ id: a.id, webhook, email });
      }
      if (outcomes.length > 0) await deps.record(ctx, outcomes);
    } catch (err) {
      deps.log.warn("raising alerts failed", { projectId, err });
    }
  };
}

function safeDecrypt(deps: NotifierDeps, enc: string, projectId: string): string | null {
  try {
    return deps.decryptSecret(enc, projectId);
  } catch {
    deps.log.warn("webhook secret could not be decrypted", { projectId });
    return null;
  }
}

export type AlertNotifier = ReturnType<typeof createAlertNotifier>;
