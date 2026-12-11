import { encryptProviderKey, last4 } from "@/lib/eval/provider-secret";
import { PROVIDER_KEY_PROVIDERS, setProviderKeyInput } from "@/lib/validation/eval";
import { projectId } from "@/lib/validation/projects";
import { NotFoundError } from "./errors";
import { withTenant, type SessionCtx } from "./tenant";

export interface ProviderKeyMeta {
  provider: (typeof PROVIDER_KEY_PROVIDERS)[number];
  /** The last four characters: enough to recognise the key, never enough to use it. */
  last4: string;
  createdAt: string;
}

function requireInScope(ctx: SessionCtx, pid: string): void {
  if (!ctx.projectIds.includes(pid)) throw new NotFoundError();
}

/** Metadata of the live keys of a project the caller owns. Never the key, never the ciphertext. */
export async function listProviderKeys(ctx: SessionCtx, project: string): Promise<ProviderKeyMeta[]> {
  const pid = projectId.parse(project);
  requireInScope(ctx, pid);
  const [owned, rows] = await withTenant(ctx, (t) => [
    t`select 1 as ok from projects where id = ${pid}::uuid and owner_id = ${ctx.ownerId}`,
    t`select provider, last4, created_at from provider_keys where project_id = ${pid}::uuid and revoked_at is null order by provider`,
  ]);
  if (owned.length === 0) throw new NotFoundError();
  return rows.map((r) => ({ provider: r.provider as ProviderKeyMeta["provider"], last4: String(r.last4), createdAt: new Date(r.created_at as string).toISOString() }));
}

/** Stores (or replaces) the project's key for a provider. Owner only. The previous key is revoked in the same transaction. */
export async function setProviderKey(ctx: SessionCtx, project: string, input: unknown, ip: string | null = null): Promise<ProviderKeyMeta> {
  const pid = projectId.parse(project);
  const v = setProviderKeyInput.parse(input ?? {});
  requireInScope(ctx, pid);
  const owner = ctx.ownerId;
  const enc = encryptProviderKey(v.api_key, pid, v.provider);
  const tail = last4(v.api_key);
  const [, , rows] = await withTenant(ctx, (t) => [
    t`select pg_advisory_xact_lock(hashtextextended(${pid}::text, 5))`,
    t`update provider_keys set revoked_at = now()
       where project_id = ${pid}::uuid and provider = ${v.provider}::text and revoked_at is null
         and exists (select 1 from projects where id = ${pid}::uuid and owner_id = ${owner}::text)`,
    t`with p as (select id from projects where id = ${pid}::uuid and owner_id = ${owner}::text),
        ins as (
          insert into provider_keys (project_id, provider, ciphertext, nonce, key_version, last4)
          select p.id, ${v.provider}::text, ${enc}::text, 'embedded', 1, ${tail}::text from p
          returning provider, last4, created_at
        ), aud as (
          insert into audit_log (owner_id, action, target, ip) select ${owner}::text, 'provider_key.set', ${v.provider}::text, ${ip}::text from ins
        )
        select provider, last4, created_at from ins`,
  ]);
  const r = rows[0];
  if (!r) throw new NotFoundError();
  return { provider: r.provider as ProviderKeyMeta["provider"], last4: String(r.last4), createdAt: new Date(r.created_at as string).toISOString() };
}

export async function revokeProviderKey(ctx: SessionCtx, project: string, provider: string, ip: string | null = null): Promise<void> {
  const pid = projectId.parse(project);
  const p = setProviderKeyInput.shape.provider.parse(provider);
  requireInScope(ctx, pid);
  const owner = ctx.ownerId;
  const [rows] = await withTenant(ctx, (t) => [
    t`with upd as (
        update provider_keys set revoked_at = now()
         where project_id = ${pid}::uuid and provider = ${p}::text and revoked_at is null
           and exists (select 1 from projects where id = ${pid}::uuid and owner_id = ${owner}::text)
        returning 1
      ), aud as (
        insert into audit_log (owner_id, action, target, ip) select ${owner}::text, 'provider_key.revoke', ${p}::text, ${ip}::text from upd
      )
      select count(*)::int as n from upd`,
  ]);
  if (!rows[0] || rows[0].n === 0) throw new NotFoundError();
}
