"use client";

import { AlertCircle, Bell, Check, Copy, OctagonX, ShieldCheck, TriangleAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatUtc } from "@/lib/format";

interface Budget {
  id: string;
  scope: "project" | "trace";
  period: "day" | "month" | "run";
  limitUsd: string;
  action: "alert" | "block";
  spentMicro: number | null;
}
interface AlertItem {
  id: string;
  type: string;
  severity: "info" | "warning" | "critical";
  message: string;
  webhookStatus: "sent" | "failed" | null;
  emailStatus: "sent" | "failed" | null;
  createdAt: string;
  resolvedAt: string | null;
}
interface Settings {
  killSwitch: boolean;
  killSwitchAt: string | null;
  webhookUrl: string | null;
  hasWebhookSecret: boolean;
  alertEmail: string | null;
}

const MESSAGES: Record<string, string> = {
  limit_reached: "Budget limit reached. Delete a budget to add another.",
  invalid_request: "Check the values: the limit must be between $0.01 and $1,000,000, a webhook must be a public https URL.",
  unauthorized: "Your session expired. Please sign in again.",
  forbidden: "Request blocked. Reload the page and try again.",
  not_found: "That item or project no longer exists.",
  rate_limited: "Too many tests. Wait a moment and try again.",
};

/** 44 px tap targets on small screens, compact from the sm breakpoint up. */
const TAP = "h-11 sm:h-9";
const SELECT =
  "h-11 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 sm:h-9";

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

async function call<T>(url: string, method: string, body?: unknown): Promise<Result<T>> {
  try {
    const res = await fetch(url, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (res.ok) return { ok: true, data };
    return { ok: false, error: MESSAGES[data.error ?? ""] ?? "Something went wrong. Please try again." };
  } catch {
    return { ok: false, error: "Network error. Please try again." };
  }
}

const usd = (micro: number) => `$${(micro / 1_000_000).toFixed(micro >= 10_000 ? 2 : 4)}`;
const limitText = (b: Budget) => `$${Number(b.limitUsd).toLocaleString("en-US", { maximumFractionDigits: 6 })}`;
const budgetLabel = (b: Budget) =>
  b.scope === "trace" ? "Per run (trace)" : b.period === "month" ? "Project, per month (UTC)" : "Project, per day (UTC)";

const TEST_TEXT: Record<string, string> = {
  invalid_url: "The URL is not a valid public https URL.",
  private_address: "The address is private or internal; it was not contacted.",
  dns: "The host name could not be resolved.",
  timeout: "No answer within 5 seconds.",
  network: "Could not connect.",
  status: "The receiver answered with an error status.",
  redirect: "The receiver redirected; redirects are not followed.",
};

export function GuardPanel({
  projectId,
  budgets,
  alerts,
  settings,
  emailAvailable,
  budgetLimit,
}: {
  projectId: string;
  budgets: Budget[];
  alerts: AlertItem[];
  settings: Settings;
  emailAvailable: boolean;
  budgetLimit: number;
}) {
  const router = useRouter();
  const base = `/api/dashboard/projects/${projectId}`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmKill, setConfirmKill] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [scope, setScope] = useState<"project" | "trace">("project");
  const [period, setPeriod] = useState<"day" | "month">("day");
  const [limit, setLimit] = useState("");
  const [action, setAction] = useState<"alert" | "block">("block");
  const [url, setUrl] = useState(settings.webhookUrl ?? "");
  const [email, setEmail] = useState(settings.alertEmail ?? "");
  // The signing secret lives only in this state until dismissed; it is never persisted or put in a URL.
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showResolved, setShowResolved] = useState(false);

  async function run<T>(fn: () => Promise<Result<T>>, then?: (d: T) => void) {
    setBusy(true);
    setError(null);
    setNotice(null);
    const r = await fn();
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    then?.(r.data);
    router.refresh();
  }

  const toggleKill = (on: boolean) =>
    run(() => call(`${base}/guard`, "PATCH", { kill_switch: on }), () => setConfirmKill(false));

  const addBudget = () =>
    run(
      () => call(`${base}/budgets`, "POST", { scope, ...(scope === "project" ? { period } : {}), limit_usd: limit.trim(), action }),
      () => setLimit(""),
    );

  const saveNotifications = () =>
    run(
      () =>
        call<{ webhook_secret?: string }>(`${base}/guard`, "PATCH", {
          webhook_url: url.trim() === "" ? null : url.trim(),
          alert_email: email.trim() === "" ? null : email.trim(),
        }),
      (d) => {
        if (d.webhook_secret) {
          setSecret(d.webhook_secret);
          setCopied(false);
        }
      },
    );

  const sendTest = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const r = await call<{ ok: boolean; reason?: string; status?: number }>(`${base}/guard/test`, "POST");
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setNotice(r.data.ok ? "Test event delivered." : `Test failed: ${TEST_TEXT[r.data.reason ?? ""] ?? "unknown reason"}${r.data.status ? ` (status ${r.data.status})` : ""}`);
  };

  const open = alerts.filter((a) => !a.resolvedAt);
  const shown = showResolved ? alerts : open;

  return (
    <div className="mt-6 space-y-8">
      {error && (
        <Alert variant="destructive">
          <AlertCircle aria-hidden />
          <AlertDescription className="text-destructive">{error}</AlertDescription>
        </Alert>
      )}
      {notice && (
        <Alert role="status">
          <Check aria-hidden />
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}

      <section aria-labelledby="kill-h" className="space-y-3 rounded-xl bg-card p-4 ring-1 ring-foreground/10">
        <h3 id="kill-h" className="flex items-center gap-2 text-base font-medium">
          <OctagonX aria-hidden className="size-4" /> Kill switch
          {settings.killSwitch && <Badge variant="destructive">on</Badge>}
        </h3>
        <p className="text-sm text-muted-foreground">
          {settings.killSwitch
            ? `Guard-enabled SDKs of this project stop every new call${settings.killSwitchAt ? ` (on since ${formatUtc(settings.killSwitchAt)} UTC)` : ""}. The SDK learns it with its next report, within about a minute.`
            : "Stops every new call of the Guard-enabled SDKs of this project, as soon as they next report to TraceBoard (within about a minute). Nothing is deleted."}
        </p>
        {settings.killSwitch ? (
          <Button className={TAP} disabled={busy} onClick={() => toggleKill(false)}>
            <ShieldCheck aria-hidden /> Switch off
          </Button>
        ) : confirmKill ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="destructive" className={TAP} disabled={busy} onClick={() => toggleKill(true)}>
              Confirm: stop all calls
            </Button>
            <Button variant="outline" className={TAP} disabled={busy} onClick={() => setConfirmKill(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button variant="outline" className={TAP} disabled={busy} onClick={() => setConfirmKill(true)}>
            Switch on
          </Button>
        )}
      </section>

      <section aria-labelledby="budgets-h" className="space-y-4">
        <h3 id="budgets-h" className="text-base font-medium">
          Budgets
        </h3>
        <p className="text-sm text-muted-foreground">
          Spend is the cost of ingested calls. A <strong>block</strong> budget makes Guard-enabled SDKs stop new calls (a project
          budget until the day or month ends, a per-run budget for that run only); an <strong>alert</strong> budget only raises an alert.
          Up to {budgetLimit} budgets.
        </p>
        <fieldset className="grid gap-3 rounded-xl bg-card p-4 ring-1 ring-foreground/10 sm:grid-cols-5" disabled={busy || budgets.length >= budgetLimit}>
          <legend className="px-1 text-sm font-medium">New budget</legend>
          <label className="space-y-1.5 text-sm">
            <span>Applies to</span>
            <select className={SELECT} value={scope} onChange={(e) => setScope(e.target.value as "project" | "trace")}>
              <option value="project">Whole project</option>
              <option value="trace">Each run (trace)</option>
            </select>
          </label>
          <label className="space-y-1.5 text-sm">
            <span>Period</span>
            <select className={SELECT} value={scope === "trace" ? "run" : period} disabled={scope === "trace"} onChange={(e) => setPeriod(e.target.value as "day" | "month")}>
              {scope === "trace" ? <option value="run">Per run</option> : null}
              <option value="day">Per day (UTC)</option>
              <option value="month">Per month (UTC)</option>
            </select>
          </label>
          <label className="space-y-1.5 text-sm">
            <span>Limit (USD)</span>
            <Input className={TAP} inputMode="decimal" placeholder="5.00" value={limit} maxLength={14} autoComplete="off" onChange={(e) => setLimit(e.target.value)} />
          </label>
          <label className="space-y-1.5 text-sm">
            <span>When reached</span>
            <select className={SELECT} value={action} onChange={(e) => setAction(e.target.value as "alert" | "block")}>
              <option value="block">Block and alert</option>
              <option value="alert">Alert only</option>
            </select>
          </label>
          <div className="flex items-end">
            <Button className={`${TAP} w-full`} disabled={busy || budgets.length >= budgetLimit || limit.trim() === ""} onClick={addBudget}>
              Add budget
            </Button>
          </div>
        </fieldset>
        {budgets.length === 0 ? (
          <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">No budgets yet.</p>
        ) : (
          <ul className="divide-y overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10">
            {budgets.map((b) => (
              <li key={b.id} className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 text-sm">
                  <p className="font-medium">
                    {limitText(b)} · {budgetLabel(b)} <Badge variant={b.action === "block" ? "destructive" : "secondary"}>{b.action}</Badge>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {b.spentMicro === null ? "Each run is counted on its own." : `Spent this ${b.period === "month" ? "month" : "day"}: ${usd(b.spentMicro)}`}
                  </p>
                </div>
                {confirmDelete === b.id ? (
                  <Button variant="destructive" className={TAP} disabled={busy} onClick={() => run(() => call(`${base}/budgets/${b.id}`, "DELETE"), () => setConfirmDelete(null))}>
                    Confirm delete
                  </Button>
                ) : (
                  <Button variant="outline" className={TAP} disabled={busy} onClick={() => setConfirmDelete(b.id)}>
                    Delete
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="alerts-h" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 id="alerts-h" className="flex items-center gap-2 text-base font-medium">
            <Bell aria-hidden className="size-4" /> Alerts {open.length > 0 && <Badge variant="destructive">{open.length} open</Badge>}
          </h3>
          <Button variant="ghost" className={TAP} onClick={() => setShowResolved((v) => !v)}>
            {showResolved ? "Hide resolved" : "Show resolved"}
          </Button>
        </div>
        {shown.length === 0 ? (
          <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">No alerts.</p>
        ) : (
          <ul className="divide-y overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10">
            {shown.map((a) => (
              <li key={a.id} className="flex flex-col gap-2 p-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 text-sm">
                  <p className="flex flex-wrap items-center gap-2">
                    <Badge variant={a.severity === "critical" ? "destructive" : "secondary"}>{a.severity}</Badge>
                    {a.resolvedAt && <Badge variant="outline">resolved</Badge>}
                    <span className="text-xs text-muted-foreground">{formatUtc(a.createdAt)} UTC</span>
                  </p>
                  <p className="mt-1 break-words">{a.message}</p>
                  {(a.webhookStatus || a.emailStatus) && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {a.webhookStatus && `Webhook ${a.webhookStatus}`}
                      {a.webhookStatus && a.emailStatus && " · "}
                      {a.emailStatus && `Email ${a.emailStatus}`}
                    </p>
                  )}
                </div>
                {!a.resolvedAt && (
                  <Button variant="outline" className={TAP} disabled={busy} onClick={() => run(() => call(`${base}/alerts/${a.id}`, "POST"))}>
                    Resolve
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="notify-h" className="space-y-4">
        <h3 id="notify-h" className="text-base font-medium">
          Notifications
        </h3>
        {secret && (
          <Alert>
            <TriangleAlert className="text-status-warning" aria-hidden />
            <AlertTitle>Copy the signing secret now. You will not be able to see it again.</AlertTitle>
            <AlertDescription className="space-y-3">
              <code className="block break-all rounded-md bg-muted p-3 text-sm text-foreground" data-testid="new-webhook-secret">
                {secret}
              </code>
              <div className="flex flex-wrap gap-2">
                <Button
                  className={TAP}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(secret);
                      setCopied(true);
                    } catch {
                      setError("Could not copy automatically. Select the secret and copy it manually.");
                    }
                  }}
                >
                  {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
                  {copied ? "Copied" : "Copy secret"}
                </Button>
                <Button variant="outline" className={TAP} onClick={() => setSecret(null)}>
                  I have saved it
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}
        <fieldset className="space-y-4 rounded-xl bg-card p-4 ring-1 ring-foreground/10" disabled={busy}>
          <legend className="px-1 text-sm font-medium">Where alerts go</legend>
          <div className="space-y-1.5">
            <label htmlFor="webhook-url" className="text-sm">
              Webhook URL <span className="text-muted-foreground">(https only; leave empty for none)</span>
            </label>
            <Input id="webhook-url" className={TAP} placeholder="https://example.com/traceboard-hook" value={url} maxLength={2048} autoComplete="off" onChange={(e) => setUrl(e.target.value)} />
            <p className="text-xs text-muted-foreground">
              Each alert is POSTed as JSON, signed with HMAC-SHA256 over the timestamp and body (headers X-TraceBoard-Timestamp and
              X-TraceBoard-Signature). Private and internal addresses are refused; redirects are not followed.
            </p>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="alert-email" className="text-sm">
              Email <span className="text-muted-foreground">(optional)</span>
            </label>
            <Input id="alert-email" type="email" className={TAP} placeholder="you@example.com" value={email} maxLength={254} autoComplete="off" onChange={(e) => setEmail(e.target.value)} disabled={!emailAvailable && !settings.alertEmail} />
            {!emailAvailable && <p className="text-xs text-muted-foreground">Email is not enabled on this deployment (RESEND_API_KEY is not set), so nothing is sent by email.</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button className={TAP} onClick={saveNotifications}>
              Save
            </Button>
            {settings.webhookUrl && settings.hasWebhookSecret && (
              <>
                <Button variant="outline" className={TAP} onClick={sendTest}>
                  Send test event
                </Button>
                <Button variant="outline" className={TAP} onClick={() => run(() => call<{ webhook_secret: string }>(`${base}/guard/webhook-secret`, "POST"), (d) => { setSecret(d.webhook_secret); setCopied(false); })}>
                  Rotate secret
                </Button>
              </>
            )}
          </div>
        </fieldset>
      </section>
    </div>
  );
}
