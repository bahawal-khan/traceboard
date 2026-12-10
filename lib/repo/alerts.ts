import { alertId } from "@/lib/validation/guard";
import { projectId } from "@/lib/validation/projects";
import { NotFoundError } from "./errors";
import { withTenant, type ApiKeyCtx, type SessionCtx } from "./tenant";
import { QUOTAS, RETENTION } from "@/lib/quotas";
import type { AlertDraft } from "@/lib/guard/alerts";

export interface AlertRow {
  id: string;
  type: string;
  severity: "info" | "warning" | "critical";
  message: string;
  data: Record<string, unknown>;
  webhookStatus: "sent" | "failed" | null;
  emailStatus: "sent" | "failed" | null;
  createdAt: string;
  resolvedAt: string | null;
}

const iso = (v: unknown) => (v == null ? null : new Date(v as string | Date).toISOString());

function toRow(r: Record<string, unknown>): AlertRow {
  return {
    id: r.id as string,
    type: r.type as string,
    severity: r.severity as AlertRow["severity"],
    message: r.message as string,
    data: (r.data as Record<string, unknown> | null) ?? {},
    webhookStatus: (r.webhook_status as AlertRow["webhookStatus"]) ?? null,
    emailStatus: (r.email_status as AlertRow["emailStatus"]) ?? null,
    createdAt: iso(r.created_at)!,
    resolvedAt: iso(r.resolved_at),
  };
}

function requireInScope(ctx: SessionCtx, pid: string): void {
  if (!ctx.projectIds.includes(pid)) throw new NotFoundError();
}

export const ALERT_LIST_LIMIT = 50;

/** Newest alerts first. `open` hides resolved ones. */
export async function listAlerts(ctx: SessionCtx, project: string, filter: "open" | "all" = "open"): Promise<AlertRow[]> {
  const pid = projectId.parse(project);
  requireInScope(ctx, pid);
  const onlyOpen = filter === "open";
  const [owned, rows] = await withTenant(ctx, (t) => [
    t`select 1 as ok from projects where id = ${pid}::uuid and owner_id = ${ctx.ownerId}`,
    t`select id, type, severity, message, data, webhook_status, email_status, created_at, resolved_at
        from alerts where project_id = ${pid}::uuid and (${!onlyOpen}::boolean or resolved_at is null)
       order by created_at desc, id limit ${ALERT_LIST_LIMIT}::int`,
  ]);
  if (owned.length === 0) throw new NotFoundError();
  return rows.map(toRow);
}

/** Number of unresolved alerts (for the tab badge and the notice); owner only. */
export async function countOpenAlerts(ctx: SessionCtx, project: string): Promise<number> {
  const pid = projectId.parse(project);
  requireInScope(ctx, pid);
  const [owned, rows] = await withTenant(ctx, (t) => [
    t`select 1 as ok from projects where id = ${pid}::uuid and owner_id = ${ctx.ownerId}`,
    t`select count(*)::int as n from alerts where project_id = ${pid}::uuid and resolved_at is null`,
  ]);
  if (owned.length === 0) throw new NotFoundError();
  return Number(rows[0]?.n ?? 0);
}

/** Marks an alert resolved. Idempotent; an alert of another project is "not found". */
export async function resolveAlert(ctx: SessionCtx, project: string, alert: string, ip: string | null = null): Promise<void> {
  const pid = projectId.parse(project);
  const aid = alertId.parse(alert);
  requireInScope(ctx, pid);
  const owner = ctx.ownerId;
  const [rows] = await withTenant(ctx, (t) => [
    t`with a as (
        select id, resolved_at from alerts
         where id = ${aid}::uuid and project_id = ${pid}::uuid
           and exists (select 1 from projects where id = ${pid}::uuid and owner_id = ${owner}::text)
      ), upd as (
        update alerts set resolved_at = now() where id in (select id from a where resolved_at is null) returning id
      ), aud as (
        insert into audit_log (owner_id, action, target, ip)
        select ${owner}::text, 'alert.resolve', id::text, ${ip}::text from upd
      )
      select (select count(*)::int from a) as found`,
  ]);
  if (!rows[0] || rows[0].found === 0) throw new NotFoundError();
}

// ---- the ingest side (API-key context) ---------------------------------------------------------------------------------

export interface RaisedAlert {
  id: string;
  createdAt: string;
  draft: AlertDraft;
}

export interface DeliveryTargets {
  webhookUrl: string | null;
  /** Encrypted signing secret (lib/guard/secret.ts); null when no webhook is configured. */
  webhookSecretEnc: string | null;
  alertEmail: string | null;
}

export interface RaiseResult {
  raised: RaisedAlert[];
  targets: DeliveryTargets;
}

/**
 * Inserts the alerts that are NEW (the unique (project, dedupe key) index drops the rest), at most
 * QUOTAS.alertsPerProjectPerDay per project per UTC day, and in the same statement deletes this project's alerts older than
 * RETENTION.jobsAndAlertsDays. Returns what was really inserted and the project's delivery settings, so delivery happens only
 * for new alerts. One round trip. The API-key context may only touch its own project (RLS).
 */
export async function raiseAlerts(ctx: ApiKeyCtx, drafts: readonly AlertDraft[]): Promise<RaiseResult> {
  const pid = ctx.projectIds[0];
  if (ctx.projectIds.length !== 1 || !pid) throw new Error("raiseAlerts: an API key context has exactly one project");
  const payload = JSON.stringify(drafts.map((d) => ({ type: d.type, severity: d.severity, message: d.message, dedupe_key: d.dedupeKey, data: d.data })));
  const [rows] = await withTenant(ctx, (t) => [
    t`with d as (
        select * from jsonb_to_recordset(${payload}::jsonb) as r(type text, severity text, message text, dedupe_key text, data jsonb)
      ), purge as (
        delete from alerts where project_id = ${pid}::uuid and created_at < now() - make_interval(days => ${RETENTION.jobsAndAlertsDays}::int)
        returning 1
      ), ins as (
        insert into alerts (project_id, type, severity, message, dedupe_key, data)
        select ${pid}::uuid, d.type, d.severity, d.message, d.dedupe_key, d.data from d
         order by d.dedupe_key
         limit greatest(0, ${QUOTAS.alertsPerProjectPerDay}::int
               - (select count(*) from alerts where project_id = ${pid}::uuid and created_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'))
        on conflict (project_id, dedupe_key) do nothing
        returning id, type, severity, message, dedupe_key, data, created_at
      )
      select coalesce((select jsonb_agg(to_jsonb(ins)) from ins), '[]'::jsonb) as raised,
             (select g.webhook_url from project_guard g where g.project_id = ${pid}::uuid) as webhook_url,
             (select g.webhook_secret_enc from project_guard g where g.project_id = ${pid}::uuid) as webhook_secret_enc,
             (select g.alert_email from project_guard g where g.project_id = ${pid}::uuid) as alert_email`,
  ]);
  const row = rows[0] ?? {};
  const byKey = new Map(drafts.map((d) => [d.dedupeKey, d]));
  const raised: RaisedAlert[] = [];
  for (const r of (row.raised as Array<Record<string, unknown>> | undefined) ?? []) {
    const draft = byKey.get(r.dedupe_key as string);
    if (draft) raised.push({ id: r.id as string, createdAt: new Date(r.created_at as string).toISOString(), draft });
  }
  return {
    raised,
    targets: {
      webhookUrl: (row.webhook_url as string | null) ?? null,
      webhookSecretEnc: (row.webhook_secret_enc as string | null) ?? null,
      alertEmail: (row.alert_email as string | null) ?? null,
    },
  };
}

export interface DeliveryOutcome {
  id: string;
  webhook: "sent" | "failed" | null;
  email: "sent" | "failed" | null;
}

/** Writes the delivery outcome of the alerts raised by this request. Only those two columns are updatable by the API-key context. */
export async function recordDelivery(ctx: ApiKeyCtx, outcomes: readonly DeliveryOutcome[]): Promise<void> {
  const pid = ctx.projectIds[0];
  if (ctx.projectIds.length !== 1 || !pid || outcomes.length === 0) return;
  const payload = JSON.stringify(outcomes.map((o) => ({ id: o.id, w: o.webhook, e: o.email })));
  await withTenant(ctx, (t) => [
    t`update alerts a set webhook_status = o.w, email_status = o.e
        from jsonb_to_recordset(${payload}::jsonb) as o(id uuid, w text, e text)
       where a.id = o.id and a.project_id = ${pid}::uuid`,
  ]);
}
