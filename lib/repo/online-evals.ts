import { inSample, likeEscape, ONLINE } from "@/lib/eval/online";
import { JOB_TYPES } from "@/lib/jobs/queue";
import { createOnlineEvalInput, EVAL_LIMITS, setEnabledInput, uuid } from "@/lib/validation/eval";
import { scope, type EvalCtx } from "./datasets";
import { LimitReachedError, NotFoundError } from "./errors";
import { withTenant, type JobCtx } from "./tenant";

export interface OnlineRule {
  id: string;
  evaluatorId: string;
  evaluatorName: string;
  target: "trace" | "thread";
  filter: { name_contains?: string; errors_only?: boolean; model?: string };
  sampleRate: number;
  enabled: boolean;
  lastSweptAt: string | null;
}

export async function listOnlineEvals(ctx: EvalCtx, project: string): Promise<OnlineRule[]> {
  const pid = scope(ctx, project);
  const [rows] = await withTenant(ctx, (t) => [
    t`select o.id, o.evaluator_id, e.name, o.target, o.filter, o.sample_rate::float8 as rate, o.enabled, o.last_swept_at
        from online_evals o join evaluators e on e.id = o.evaluator_id where o.project_id = ${pid}::uuid order by o.created_at, o.id`,
  ]);
  return rows.map((r) => ({
    id: String(r.id),
    evaluatorId: String(r.evaluator_id),
    evaluatorName: String(r.name),
    target: r.target as OnlineRule["target"],
    filter: (r.filter ?? {}) as OnlineRule["filter"],
    sampleRate: Number(r.rate),
    enabled: r.enabled === true,
    lastSweptAt: r.last_swept_at === null ? null : new Date(r.last_swept_at as string).toISOString(),
  }));
}

export async function createOnlineEval(ctx: EvalCtx, project: string, input: unknown): Promise<{ id: string }> {
  const pid = scope(ctx, project);
  const v = createOnlineEvalInput.parse(input ?? {});
  const [, rows] = await withTenant(ctx, (t) => [
    t`select pg_advisory_xact_lock(hashtextextended(${pid}::text, 15))`,
    t`with ev as (select id from evaluators where id = ${v.evaluator_id}::uuid and project_id = ${pid}::uuid and archived_at is null),
           c as (select count(*)::int as c from online_evals where project_id = ${pid}::uuid),
           ins as (insert into online_evals (project_id, evaluator_id, target, filter, sample_rate)
                   select ${pid}::uuid, ev.id, ${v.target}::text, ${JSON.stringify(v.filter)}::jsonb, ${v.sample_rate}::numeric from ev, c
                    where c.c < ${EVAL_LIMITS.onlineRulesPerProject}::int returning id)
       select (select count(*)::int from ev) as found, (select id from ins) as id`,
  ]);
  const r = rows[0];
  if (!r || Number(r.found) === 0) throw new NotFoundError();
  if (r.id == null) throw new LimitReachedError("online_rules_per_project");
  return { id: String(r.id) };
}

export async function setOnlineEnabled(ctx: EvalCtx, project: string, rule: string, input: unknown): Promise<void> {
  const pid = scope(ctx, project);
  const id = uuid.parse(rule);
  const v = setEnabledInput.parse(input ?? {});
  const [rows] = await withTenant(ctx, (t) => [t`update online_evals set enabled = ${v.enabled}::boolean where id = ${id}::uuid and project_id = ${pid}::uuid returning 1 as ok`]);
  if (rows.length === 0) throw new NotFoundError();
}

export async function deleteOnlineEval(ctx: EvalCtx, project: string, rule: string): Promise<void> {
  const pid = scope(ctx, project);
  const id = uuid.parse(rule);
  const [rows] = await withTenant(ctx, (t) => [t`delete from online_evals where id = ${id}::uuid and project_id = ${pid}::uuid returning 1 as ok`]);
  if (rows.length === 0) throw new NotFoundError();
}

/** "Sweep now": queues one sweep job (at most one live sweep per project). The next drain run picks it up. */
export async function requestSweep(ctx: EvalCtx, project: string): Promise<void> {
  const pid = scope(ctx, project);
  await withTenant(ctx, (t) => [
    t`insert into jobs (project_id, type, payload, dedupe_key) values (${pid}::uuid, ${JOB_TYPES.onlineSweep}::text, '{}'::jsonb, 'sweep') on conflict do nothing`,
  ]);
}

/** The drain's own sweep enqueue, from the project id of an online_evals_due() row. */
export async function enqueueSweepForJob(ctx: JobCtx): Promise<void> {
  const pid = ctx.projectIds[0]!;
  await withTenant(ctx, (t) => [
    t`insert into jobs (project_id, type, payload, dedupe_key) values (${pid}::uuid, ${JOB_TYPES.onlineSweep}::text, '{}'::jsonb, 'sweep') on conflict do nothing`,
  ]);
}

/**
 * One sweep of a project: for each enabled rule, the finished (idle >= 60 s) traces or threads of the last 6 hours that match
 * the filter, fall in the rule's deterministic sample and have no score from the rule's evaluator yet; at most 50 targets per
 * sweep, queued as small chunk jobs. Returns how many targets were queued.
 */
export async function sweepProject(ctx: JobCtx): Promise<number> {
  const pid = ctx.projectIds[0]!;
  const [rules, cnt] = await withTenant(ctx, (t) => [
    t`select o.id, o.target, o.filter, o.sample_rate::float8 as rate, v.id as vid
        from online_evals o join evaluators e on e.id = o.evaluator_id and e.archived_at is null
        join lateral (select id from evaluator_versions where evaluator_id = e.id order by version desc limit 1) v on true
       where o.project_id = ${pid}::uuid and o.enabled order by o.created_at, o.id`,
    t`select count(*)::int as c from scores where project_id = ${pid}::uuid`,
  ]);
  if (Number(cnt[0]?.c ?? 0) >= EVAL_LIMITS.scoresPerProject) return 0;
  let budget: number = ONLINE.perSweep;
  const chunks: Array<{ evaluatorVersionId: string; targetType: string; targetIds: string[] }> = [];
  const swept: string[] = [];
  for (const rule of rules) {
    swept.push(String(rule.id));
    if (budget <= 0) continue;
    const f = (rule.filter ?? {}) as { name_contains?: string; errors_only?: boolean; model?: string };
    const target = String(rule.target) as "trace" | "thread";
    const nameLike = f.name_contains ? likeEscape(f.name_contains) : null;
    const [cands] = await withTenant(ctx, (t) => [
      t`select (case when ${target}::text = 'trace' then trace_id else thread_id end) as id
          from events
         where project_id = ${pid}::uuid and occurred_at > now() - make_interval(hours => ${ONLINE.lookbackH}::int)
           and (case when ${target}::text = 'trace' then trace_id else thread_id end) is not null
         group by 1
        having max(occurred_at) < now() - make_interval(secs => ${ONLINE.idleS}::int)
           and (${nameLike}::text is null or bool_or(name ilike '%' || ${nameLike}::text || '%' escape '\\'))
           and (not ${f.errors_only === true}::boolean or bool_or(status = 'error'))
           and (${f.model ?? null}::text is null or bool_or(model = ${f.model ?? null}::text))
         order by max(occurred_at) desc
         limit ${ONLINE.candidates}::int`,
    ]);
    const sampled = cands.map((c) => String(c.id)).filter((id) => inSample(String(rule.id), id, Number(rule.rate)));
    if (sampled.length === 0) continue;
    const [done] = await withTenant(ctx, (t) => [
      t`select target_id from scores where project_id = ${pid}::uuid and target_type = ${target}::text and evaluator_version_id = ${String(rule.vid)}::uuid and rep = 0 and target_id = any(${sampled}::text[])`,
    ]);
    const scored = new Set(done.map((d) => String(d.target_id)));
    const todo = sampled.filter((id) => !scored.has(id)).slice(0, budget);
    budget -= todo.length;
    for (let i = 0; i < todo.length; i += ONLINE.perChunk) {
      chunks.push({ evaluatorVersionId: String(rule.vid), targetType: target, targetIds: todo.slice(i, i + ONLINE.perChunk) });
    }
  }
  const payload = JSON.stringify(chunks);
  await withTenant(ctx, (t) => [
    t`insert into jobs (project_id, type, payload, dedupe_key)
      select ${pid}::uuid, ${JOB_TYPES.onlineChunk}::text, c.p, 'online|' || (c.p->>'evaluatorVersionId') || '|' || (c.p->'targetIds'->>0)
        from jsonb_array_elements(${payload}::jsonb) as c(p) on conflict do nothing`,
    t`update online_evals set last_swept_at = now() where project_id = ${pid}::uuid and id = any(${swept}::uuid[])`,
  ]);
  return chunks.reduce((s, c) => s + c.targetIds.length, 0);
}
