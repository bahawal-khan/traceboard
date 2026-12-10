import { QUOTAS } from "@/lib/quotas";
import { budgetId, createBudgetInput } from "@/lib/validation/guard";
import { projectId } from "@/lib/validation/projects";
import { LimitReachedError, NotFoundError } from "./errors";
import { withTenant, type SessionCtx } from "./tenant";

export interface BudgetMeta {
  id: string;
  scope: "project" | "trace";
  period: "day" | "month" | "run";
  /** The limit in USD as a decimal string, e.g. "5.000000". */
  limitUsd: string;
  action: "alert" | "block";
  /** Spend so far in the CURRENT day or month (UTC), micro-USD; null for per-run budgets (each run has its own). */
  spentMicro: number | null;
}

function requireInScope(ctx: SessionCtx, pid: string): void {
  if (!ctx.projectIds.includes(pid)) throw new NotFoundError();
}

function toMeta(r: Record<string, unknown>): BudgetMeta {
  return {
    id: r.id as string,
    scope: r.scope as BudgetMeta["scope"],
    period: r.period as BudgetMeta["period"],
    limitUsd: String(r.limit_usd),
    action: r.action as BudgetMeta["action"],
    spentMicro: r.spent_micro == null ? null : Number(r.spent_micro),
  };
}

export async function listBudgets(ctx: SessionCtx, project: string): Promise<BudgetMeta[]> {
  const pid = projectId.parse(project);
  requireInScope(ctx, pid);
  const [owned, rows] = await withTenant(ctx, (t) => [
    t`select 1 as ok from projects where id = ${pid}::uuid and owner_id = ${ctx.ownerId}`,
    t`select b.id, b.scope, b.period, b.limit_usd::text as limit_usd, b.action,
             case when b.scope = 'trace' then null else coalesce((
               select u.spent_micro from budget_usage u
                where u.budget_id = b.id and u.project_id = b.project_id
                  and u.period_key = case b.period when 'day' then to_char(now() at time zone 'UTC', 'YYYY-MM-DD')
                                                   when 'month' then to_char(now() at time zone 'UTC', 'YYYY-MM') end), 0) end as spent_micro
        from budgets b where b.project_id = ${pid}::uuid order by b.scope, b.period, b.limit_usd, b.id`,
  ]);
  if (owned.length === 0) throw new NotFoundError();
  return rows.map(toMeta);
}

/** Creates a budget for a project the caller owns, up to QUOTAS.budgetsPerProject (advisory lock serialises concurrent creates). */
export async function createBudget(ctx: SessionCtx, project: string, input: unknown, ip: string | null = null): Promise<BudgetMeta> {
  const pid = projectId.parse(project);
  const v = createBudgetInput.parse(input ?? {});
  requireInScope(ctx, pid);
  const owner = ctx.ownerId;
  const [, rows] = await withTenant(ctx, (t) => [
    t`select pg_advisory_xact_lock(hashtextextended(${pid}::text, 3))`,
    t`with p as (
        select id from projects where id = ${pid}::uuid and owner_id = ${owner}::text
      ), ins as (
        insert into budgets (project_id, scope, period, limit_usd, action)
        select p.id, ${v.scope}::text, ${v.period}::text, ${v.limitUsd}::numeric, ${v.action}::text
          from p
         where (select count(*) from budgets where project_id = p.id) < ${QUOTAS.budgetsPerProject}::int
        returning id, scope, period, limit_usd::text as limit_usd, action
      ), aud as (
        insert into audit_log (owner_id, action, target, ip)
        select ${owner}::text, 'budget.create', id::text, ${ip}::text from ins
      )
      select (select count(*)::int from p) as project_found, ins.id, ins.scope, ins.period, ins.limit_usd, ins.action
        from (select 1) x left join ins on true`,
  ]);
  const row = rows[0];
  if (!row || row.project_found === 0) throw new NotFoundError();
  if (row.id == null) throw new LimitReachedError("budgets_per_project");
  return toMeta({ ...row, spent_micro: v.scope === "trace" ? null : 0 });
}

/** Deletes a budget (and its usage rows, by the foreign key). A budget of another project is "not found". */
export async function deleteBudget(ctx: SessionCtx, project: string, budget: string, ip: string | null = null): Promise<void> {
  const pid = projectId.parse(project);
  const bid = budgetId.parse(budget);
  requireInScope(ctx, pid);
  const owner = ctx.ownerId;
  const [rows] = await withTenant(ctx, (t) => [
    t`with del as (
        delete from budgets b
         where b.id = ${bid}::uuid and b.project_id = ${pid}::uuid
           and exists (select 1 from projects where id = ${pid}::uuid and owner_id = ${owner}::text)
        returning b.id
      ), aud as (
        insert into audit_log (owner_id, action, target, ip)
        select ${owner}::text, 'budget.delete', id::text, ${ip}::text from del
      )
      select (select count(*)::int from del) as deleted`,
  ]);
  if (!rows[0] || rows[0].deleted === 0) throw new NotFoundError();
}
