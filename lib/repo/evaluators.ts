import { createHash } from "node:crypto";
import { evaluatorConfig, judgeConfig, kindOf, type EvaluatorConfig } from "@/lib/eval/config";
import { createEvaluatorInput, EVAL_LIMITS, newVersionInput, uuid } from "@/lib/validation/eval";
import { ConflictError, LimitReachedError, NotFoundError, UnprocessableError } from "./errors";
import { scope, type EvalCtx } from "./datasets";
import { withTenant } from "./tenant";

export interface EvaluatorMeta {
  id: string;
  name: string;
  kind: "code" | "llm_judge";
  archived: boolean;
  version: { id: string; number: number; config: EvaluatorConfig };
}

/** The canonical text of a config (sorted keys), hashed: the same config always has the same hash. */
export function configHash(c: unknown): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canon(x)])) : v;
  return createHash("sha256").update(JSON.stringify(canon(c))).digest("hex");
}

const judgeModelOf = (c: EvaluatorConfig): string | null => (kindOf(c) === "llm_judge" ? judgeConfig.parse(c).judge.model : null);

export async function listEvaluators(ctx: EvalCtx, project: string): Promise<EvaluatorMeta[]> {
  const pid = scope(ctx, project);
  const [rows] = await withTenant(ctx, (t) => [
    t`select e.id, e.name, e.kind, e.archived_at, v.id as vid, v.version, v.config
        from evaluators e
        join lateral (select id, version, config from evaluator_versions where evaluator_id = e.id order by version desc limit 1) v on true
       where e.project_id = ${pid}::uuid order by e.created_at, e.id`,
  ]);
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    kind: r.kind as EvaluatorMeta["kind"],
    archived: r.archived_at !== null,
    version: { id: String(r.vid), number: Number(r.version), config: r.config as EvaluatorConfig },
  }));
}

export async function createEvaluator(ctx: EvalCtx, project: string, input: unknown): Promise<EvaluatorMeta> {
  const pid = scope(ctx, project);
  const v = createEvaluatorInput.parse(input ?? {});
  const kind = kindOf(v.config);
  const hash = configHash(v.config);
  const model = judgeModelOf(v.config);
  const [, rows] = await withTenant(ctx, (t) => [
    t`select pg_advisory_xact_lock(hashtextextended(${pid}::text, 12))`,
    t`with n as (select count(*)::int as c, count(*) filter (where name = ${v.name}::text)::int as same from evaluators where project_id = ${pid}::uuid),
           e as (insert into evaluators (project_id, name, kind)
                 select ${pid}::uuid, ${v.name}::text, ${kind}::text from n where n.c < ${EVAL_LIMITS.evaluatorsPerProject}::int and n.same = 0 returning id),
           ver as (insert into evaluator_versions (evaluator_id, project_id, version, config, judge_model, prompt_hash)
                   select e.id, ${pid}::uuid, 1, ${JSON.stringify(v.config)}::jsonb, ${model}::text, ${hash}::text from e returning id)
       select n.c, n.same, e.id as eid, ver.id as vid from n left join e on true left join ver on true`,
  ]);
  const r = rows[0];
  if (!r) throw new NotFoundError();
  if (Number(r.same) > 0) throw new ConflictError("name_taken");
  if (r.eid == null) throw new LimitReachedError("evaluators_per_project");
  return { id: String(r.eid), name: v.name, kind, archived: false, version: { id: String(r.vid), number: 1, config: v.config } };
}

/** A new version of an evaluator: versions are immutable, so a changed rubric or threshold never rewrites old scores. */
export async function addEvaluatorVersion(ctx: EvalCtx, project: string, evaluator: string, input: unknown): Promise<EvaluatorMeta["version"]> {
  const pid = scope(ctx, project);
  const id = uuid.parse(evaluator);
  const v = newVersionInput.parse(input ?? {});
  const model = judgeModelOf(v.config);
  const hash = configHash(v.config);
  const [, rows] = await withTenant(ctx, (t) => [
    t`select pg_advisory_xact_lock(hashtextextended(${pid}::text, 12))`,
    t`with e as (select id, kind from evaluators where id = ${id}::uuid and project_id = ${pid}::uuid),
           nx as (select coalesce(max(version), 0) + 1 as n from evaluator_versions where evaluator_id = ${id}::uuid),
           ver as (insert into evaluator_versions (evaluator_id, project_id, version, config, judge_model, prompt_hash)
                   select e.id, ${pid}::uuid, nx.n, ${JSON.stringify(v.config)}::jsonb, ${model}::text, ${hash}::text from e, nx
                    where e.kind = ${kindOf(v.config)}::text returning id, version)
       select (select count(*)::int from e) as found, (select kind from e) as kind, ver.id, ver.version from (select 1) x left join ver on true`,
  ]);
  const r = rows[0];
  if (!r || Number(r.found) === 0) throw new NotFoundError();
  if (r.id == null) throw new UnprocessableError("kind_mismatch");
  return { id: String(r.id), number: Number(r.version), config: v.config };
}

export async function setEvaluatorArchived(ctx: EvalCtx, project: string, evaluator: string, archived: boolean): Promise<void> {
  const pid = scope(ctx, project);
  const id = uuid.parse(evaluator);
  const [rows] = await withTenant(ctx, (t) => [
    t`update evaluators set archived_at = ${archived ? new Date().toISOString() : null}::timestamptz where id = ${id}::uuid and project_id = ${pid}::uuid returning 1 as ok`,
  ]);
  if (rows.length === 0) throw new NotFoundError();
}

export { evaluatorConfig };
