import { encryptWebhookSecret } from "@/lib/guard/secret";
import { newWebhookSecret } from "@/lib/guard/webhook";
import { updateGuardInput } from "@/lib/validation/guard";
import { projectId } from "@/lib/validation/projects";
import { NotFoundError } from "./errors";
import { withTenant, type SessionCtx } from "./tenant";

export interface GuardSettings {
  killSwitch: boolean;
  killSwitchAt: string | null;
  webhookUrl: string | null;
  /** True when a signing secret exists. The secret itself is never returned except once, by the call that creates or rotates it. */
  hasWebhookSecret: boolean;
  alertEmail: string | null;
}

const EMPTY: GuardSettings = { killSwitch: false, killSwitchAt: null, webhookUrl: null, hasWebhookSecret: false, alertEmail: null };

const iso = (v: unknown) => (v == null ? null : new Date(v as string | Date).toISOString());

function toSettings(r: Record<string, unknown> | undefined): GuardSettings {
  if (!r || r.project_id == null) return { ...EMPTY };
  return {
    killSwitch: r.kill_switch === true,
    killSwitchAt: iso(r.kill_switch_at),
    webhookUrl: (r.webhook_url as string | null) ?? null,
    hasWebhookSecret: r.webhook_secret_enc != null,
    alertEmail: (r.alert_email as string | null) ?? null,
  };
}

function requireInScope(ctx: SessionCtx, pid: string): void {
  if (!ctx.projectIds.includes(pid)) throw new NotFoundError();
}

export async function getGuardSettings(ctx: SessionCtx, project: string): Promise<GuardSettings> {
  const pid = projectId.parse(project);
  requireInScope(ctx, pid);
  const [owned, rows] = await withTenant(ctx, (t) => [
    t`select 1 as ok from projects where id = ${pid}::uuid and owner_id = ${ctx.ownerId}`,
    t`select project_id, kill_switch, kill_switch_at, webhook_url, webhook_secret_enc, alert_email
        from project_guard where project_id = ${pid}::uuid`,
  ]);
  if (owned.length === 0) throw new NotFoundError();
  return toSettings(rows[0]);
}

export interface UpdatedGuard {
  settings: GuardSettings;
  /** Present only when this call created the signing secret (a webhook URL was set for the first time): shown once. */
  newWebhookSecret?: string;
}

/**
 * Applies only the keys that were sent. Setting a webhook URL creates the signing secret if there is none (returned once);
 * clearing the URL deletes the secret. The kill switch records when it was switched on. Owner only (RLS policy plus the
 * ownership check in the statement). One audit row per call.
 */
export async function updateGuardSettings(ctx: SessionCtx, project: string, input: unknown, ip: string | null = null): Promise<UpdatedGuard> {
  const pid = projectId.parse(project);
  const v = updateGuardInput.parse(input ?? {});
  requireInScope(ctx, pid);
  const owner = ctx.ownerId;
  const ksSet = v.kill_switch !== undefined;
  const urlSet = v.webhook_url !== undefined;
  const emailSet = v.alert_email !== undefined;
  const secret = urlSet && v.webhook_url ? newWebhookSecret() : null;
  const secretEnc = secret ? encryptWebhookSecret(secret, pid) : null;
  const action = ksSet ? (v.kill_switch ? "guard.kill_switch_on" : "guard.kill_switch_off") : "guard.update";
  const [rows] = await withTenant(ctx, (t) => [
    t`with p as (
        select id from projects where id = ${pid}::uuid and owner_id = ${owner}::text
      ), old as (
        select kill_switch, kill_switch_at, webhook_secret_enc from project_guard where project_id = ${pid}::uuid
      ), up as (
        insert into project_guard (project_id, kill_switch, kill_switch_at, webhook_url, webhook_secret_enc, alert_email, updated_at)
        select p.id, coalesce(${v.kill_switch ?? null}::boolean, false),
               case when coalesce(${v.kill_switch ?? null}::boolean, false) then now() end,
               case when ${urlSet}::boolean then ${v.webhook_url ?? null}::text end,
               case when ${urlSet}::boolean then ${secretEnc}::text end,
               case when ${emailSet}::boolean then ${v.alert_email ?? null}::text end, now()
          from p
        on conflict (project_id) do update set
          kill_switch = case when ${ksSet}::boolean then ${v.kill_switch ?? false}::boolean else project_guard.kill_switch end,
          kill_switch_at = case when not ${ksSet}::boolean then project_guard.kill_switch_at
                                when ${v.kill_switch ?? false}::boolean then coalesce(case when project_guard.kill_switch then project_guard.kill_switch_at end, now())
                                else null end,
          webhook_url = case when ${urlSet}::boolean then ${v.webhook_url ?? null}::text else project_guard.webhook_url end,
          webhook_secret_enc = case when not ${urlSet}::boolean then project_guard.webhook_secret_enc
                                    when ${v.webhook_url ?? null}::text is null then null
                                    else coalesce(project_guard.webhook_secret_enc, ${secretEnc}::text) end,
          alert_email = case when ${emailSet}::boolean then ${v.alert_email ?? null}::text else project_guard.alert_email end,
          updated_at = now()
        returning project_id, kill_switch, kill_switch_at, webhook_url, webhook_secret_enc, alert_email
      ), aud as (
        insert into audit_log (owner_id, action, target, ip)
        select ${owner}::text, ${action}::text, project_id::text, ${ip}::text from up
      )
      select up.*, (select count(*)::int from p) as project_found,
             coalesce((select o.webhook_secret_enc is null from old o), true) as had_no_secret
        from (select 1) x left join up on true`,
  ]);
  const row = rows[0];
  if (!row || row.project_found === 0) throw new NotFoundError();
  const settings = toSettings(row);
  const created = secret !== null && row.had_no_secret === true;
  return created ? { settings, newWebhookSecret: secret } : { settings };
}

/** Replaces the signing secret (the old one stops working at once) and returns the new one once. Needs a webhook URL. */
export async function rotateWebhookSecret(ctx: SessionCtx, project: string, ip: string | null = null): Promise<{ secret: string }> {
  const pid = projectId.parse(project);
  requireInScope(ctx, pid);
  const owner = ctx.ownerId;
  const secret = newWebhookSecret();
  const enc = encryptWebhookSecret(secret, pid);
  const [rows] = await withTenant(ctx, (t) => [
    t`with upd as (
        update project_guard set webhook_secret_enc = ${enc}::text, updated_at = now()
         where project_id = ${pid}::uuid and webhook_url is not null
           and exists (select 1 from projects where id = ${pid}::uuid and owner_id = ${owner}::text)
        returning project_id
      ), aud as (
        insert into audit_log (owner_id, action, target, ip)
        select ${owner}::text, 'guard.webhook_secret_rotate', project_id::text, ${ip}::text from upd
      )
      select (select count(*)::int from upd) as updated`,
  ]);
  if (!rows[0] || rows[0].updated === 0) throw new NotFoundError();
  return { secret };
}

/** For the "send test" button: URL and encrypted secret, owner only. */
export async function readWebhookTarget(ctx: SessionCtx, project: string): Promise<{ url: string; secretEnc: string } | null> {
  const pid = projectId.parse(project);
  requireInScope(ctx, pid);
  const [owned, rows] = await withTenant(ctx, (t) => [
    t`select 1 as ok from projects where id = ${pid}::uuid and owner_id = ${ctx.ownerId}`,
    t`select webhook_url, webhook_secret_enc from project_guard where project_id = ${pid}::uuid`,
  ]);
  if (owned.length === 0) throw new NotFoundError();
  const r = rows[0];
  return r?.webhook_url && r.webhook_secret_enc ? { url: r.webhook_url as string, secretEnc: r.webhook_secret_enc as string } : null;
}
