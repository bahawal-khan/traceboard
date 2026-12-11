import { judgeConfig, kindOf, modelFamily, type EvaluatorConfig, type Provider } from "@/lib/eval/config";
import { estimateExperiment, type Estimate } from "@/lib/eval/estimate";
import { RUNNER } from "@/lib/eval/runner";
import { JOB_TYPES } from "@/lib/jobs/queue";
import { QUOTAS } from "@/lib/quotas";
import { createExperimentInput, EVAL_LIMITS, submitOutputsInput, uuid } from "@/lib/validation/eval";
import { ConflictError, LimitReachedError, NotFoundError, UnprocessableError } from "./errors";
import { scope, type EvalCtx } from "./datasets";
import { evalPricer } from "./eval-prices";
import { withTenant } from "./tenant";


export type ExperimentStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface ExperimentSummary {
  id: string;
  name: string;
  status: ExperimentStatus;
  error: string | null;
  datasetId: string;
  datasetName: string;
  budgetMicro: number;
  spentMicro: number;
  unitsTotal: number;
  scoredUnits: number;
  createdAt: string;
}

const iso = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string).toISOString());
const n = (v: unknown) => Number(v ?? 0);

function summary(r: Record<string, unknown>): ExperimentSummary {
  return {
    id: String(r.id),
    name: String(r.name),
    status: r.status as ExperimentStatus,
    error: r.error === null ? null : String(r.error),
    datasetId: String(r.dataset_id),
    datasetName: String(r.dataset_name ?? ""),
    budgetMicro: n(r.budget_micro),
    spentMicro: n(r.spent_micro),
    unitsTotal: n(r.units_total),
    scoredUnits: n(r.scored),
    createdAt: iso(r.created_at)!,
  };
}


export async function listExperiments(ctx: EvalCtx, project: string): Promise<ExperimentSummary[]> {
  const pid = scope(ctx, project);
  const [rows] = await withTenant(ctx, (t) => [
    t`select x.id, x.name, x.status, x.error, x.dataset_id, d.name as dataset_name, x.budget_micro, x.spent_micro, x.units_total, x.created_at,
             (select count(*)::int from scores s where s.experiment_id = x.id) as scored
        from experiments x join datasets d on d.id = x.dataset_id
       where x.project_id = ${pid}::uuid order by x.created_at desc, x.id limit 100`,
  ]);
  return rows.map(summary);
}

export interface CreatedExperiment {
  id: string;
  estimate: { units: number; judgeUnits: number; costMicro: number; budgetMicro: number };
  warnings: string[];
  items: number;
}

/**
 * Freezes an experiment: the dataset's items, the LATEST version of each chosen evaluator, reps and a budget. Refuses an
 * unpriced judge model, too many units, too many experiments. The estimate is returned before anything runs; the budget is what
 * the runner enforces (a call is reserved against it before it is made).
 */
export async function createExperiment(ctx: EvalCtx, project: string, input: unknown): Promise<CreatedExperiment> {
  const pid = scope(ctx, project);
  const v = createExperimentInput.parse(input ?? {});
  const [ds, items, evs] = await withTenant(ctx, (t) => [
    t`select 1 as ok from datasets where id = ${v.dataset_id}::uuid and project_id = ${pid}::uuid`,
    t`select id, input, expected, metadata from dataset_items where dataset_id = ${v.dataset_id}::uuid and project_id = ${pid}::uuid order by created_at, id limit ${QUOTAS.datasetItemsMax}::int`,
    t`select e.id as evaluator_id, e.name, e.archived_at, v.id as vid, v.config
        from evaluators e join lateral (select id, config from evaluator_versions where evaluator_id = e.id order by version desc limit 1) v on true
       where e.project_id = ${pid}::uuid and e.id = any(${v.evaluator_ids}::uuid[])`,
  ]);
  if (ds.length === 0) throw new NotFoundError();
  if (evs.length !== v.evaluator_ids.length) throw new NotFoundError();
  if (evs.some((e) => e.archived_at !== null)) throw new UnprocessableError("evaluator_archived");
  if (items.length === 0) throw new UnprocessableError("empty_dataset");

  const evaluators = v.evaluator_ids.map((id) => {
    const e = evs.find((x) => String(x.evaluator_id) === id)!;
    return { evaluatorId: id, versionId: String(e.vid), name: String(e.name), config: e.config as EvaluatorConfig };
  });
  const units = items.length * evaluators.length * v.reps;
  if (units > EVAL_LIMITS.unitsPerExperiment) throw new LimitReachedError("units_per_experiment");

  const recorded = (m: unknown) => {
    const md = (m ?? {}) as Record<string, unknown>;
    const o = md.recorded_output ?? md.output;
    return typeof o === "string" && o !== "" ? o : undefined;
  };
  if (v.outputs === "recorded" && !items.some((i) => recorded(i.metadata) !== undefined)) throw new UnprocessableError("no_recorded_outputs");

  const price = await evalPricer();
  const est: Estimate = estimateExperiment(
    items.map((i) => ({ input: i.input, expected: i.expected, output: v.outputs === "recorded" ? recorded(i.metadata) : undefined })),
    evaluators,
    v.reps,
    price,
  );
  if (est.costMicro === null) throw new UnprocessableError("judge_unpriced");

  const budgetMicro = Math.round(v.budget_usd * 1_000_000);
  const warnings: string[] = [];
  if (est.costMicro > budgetMicro) warnings.push("estimate_exceeds_budget");
  if (v.app_model) {
    const fam = modelFamily(v.app_model);
    for (const e of evaluators) {
      if (kindOf(e.config) !== "llm_judge") continue;
      const c = judgeConfig.parse(e.config);
      if (fam !== "other" && fam !== "mock" && (modelFamily(c.judge.model) === fam || (c.strong && modelFamily(c.strong.model) === fam))) {
        warnings.push("self_preference");
        break;
      }
    }
  }

  const config = {
    evaluators: evaluators.map((e) => ({ evaluator_version_id: e.versionId, evaluator_id: e.evaluatorId, name: e.name })),
    reps: v.reps,
    outputs: v.outputs,
    ...(v.app_model ? { app_model: v.app_model } : {}),
    estimate_micro: est.costMicro,
  };
  const recordedMode = v.outputs === "recorded";
  const [, rows] = await withTenant(ctx, (t) => [
    t`select pg_advisory_xact_lock(hashtextextended(${pid}::text, 13))`,
    t`with c as (select count(*)::int as c from experiments where project_id = ${pid}::uuid),
           sc as (select count(*)::int as c from scores where project_id = ${pid}::uuid),
           x as (insert into experiments (project_id, dataset_id, name, config, budget_micro, units_total)
                 select ${pid}::uuid, ${v.dataset_id}::uuid, ${v.name}::text, ${JSON.stringify(config)}::jsonb, ${budgetMicro}::bigint, 0
                   from c, sc where c.c < ${EVAL_LIMITS.experimentsPerProject}::int and sc.c + ${units}::int <= ${EVAL_LIMITS.scoresPerProject}::int
                 returning id),
           i as (insert into experiment_items (experiment_id, project_id, dataset_item_id, output)
                 select x.id, ${pid}::uuid, di.id,
                        case when ${recordedMode}::boolean then to_jsonb(coalesce(nullif(di.metadata->>'recorded_output', ''), nullif(di.metadata->>'output', ''))) end
                   from x join dataset_items di on di.dataset_id = ${v.dataset_id}::uuid and di.project_id = ${pid}::uuid
                 returning 1)
       select (select id from x) as id, (select c from c) as experiments, (select c from sc) as scores`,
  ]);
  const r = rows[0];
  if (!r || r.id == null) {
    if (n(r?.experiments) >= EVAL_LIMITS.experimentsPerProject) throw new LimitReachedError("experiments_per_project");
    throw new LimitReachedError("scores_per_project");
  }
  return { id: String(r.id), estimate: { units: est.units, judgeUnits: est.judgeUnits, costMicro: est.costMicro, budgetMicro }, warnings, items: items.length };
}

/** Stores the outputs of the app under test (the CLI/SDK sends them). Only before the first run; a repeated call for the same item overwrites. */
export async function submitOutputs(ctx: EvalCtx, project: string, experiment: string, input: unknown): Promise<{ updated: number }> {
  const pid = scope(ctx, project);
  const id = uuid.parse(experiment);
  const v = submitOutputsInput.parse(input ?? {});
  const payload = JSON.stringify(
    v.outputs.map((o) => ({
      dataset_item_id: o.dataset_item_id,
      output: o.output === undefined ? null : o.output,
      latency_ms: o.latency_ms ?? null,
      cost_micro: o.cost_usd === undefined ? null : Math.round(o.cost_usd * 1_000_000),
      error: o.error ?? null,
    })),
  );
  const [rows] = await withTenant(ctx, (t) => [
    t`with e as (select status from experiments where id = ${id}::uuid and project_id = ${pid}::uuid),
           u as (update experiment_items ei set output = r.output, latency_ms = r.latency_ms, cost_micro = r.cost_micro, error = r.error
                   from jsonb_to_recordset(${payload}::jsonb) as r(dataset_item_id uuid, output jsonb, latency_ms int, cost_micro bigint, error text)
                  where ei.experiment_id = ${id}::uuid and ei.project_id = ${pid}::uuid and ei.dataset_item_id = r.dataset_item_id
                    and (select status from e) = 'queued'
                  returning 1)
       select (select count(*)::int from e) as found, (select status from e) as status, (select count(*)::int from u) as updated`,
  ]);
  const r = rows[0];
  if (!r || n(r.found) === 0) throw new NotFoundError();
  if (r.status !== "queued") throw new ConflictError("not_queued");
  return { updated: n(r.updated) };
}

const chunkSql = (ids: string[]) => {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += RUNNER.unitsPerJob) chunks.push(ids.slice(i, i + RUNNER.unitsPerJob));
  return chunks;
};

/**
 * Starts (or resumes) an experiment: only units without a score are queued, so a re-run after a failure, a cancel or a crash
 * continues where it stopped and never pays twice for a unit. Refuses to start when a judge needs a provider key the project
 * has not stored.
 */
export async function runExperiment(ctx: EvalCtx, project: string, experiment: string): Promise<{ queuedJobs: number; units: number }> {
  const pid = scope(ctx, project);
  const id = uuid.parse(experiment);
  const [exp, vers, keys, outs] = await withTenant(ctx, (t) => [
    t`select status, config from experiments where id = ${id}::uuid and project_id = ${pid}::uuid`,
    t`select v.config from experiments x join lateral jsonb_array_elements(x.config->'evaluators') ev on true
        join evaluator_versions v on v.id = (ev->>'evaluator_version_id')::uuid where x.id = ${id}::uuid and x.project_id = ${pid}::uuid`,
    t`select provider from provider_keys where project_id = ${pid}::uuid and revoked_at is null`,
    t`select count(*)::int as c from experiment_items where experiment_id = ${id}::uuid and project_id = ${pid}::uuid and output is not null and jsonb_typeof(output) <> 'null'`,
  ]);
  const e = exp[0];
  if (!e) throw new NotFoundError();
  if (e.status === "completed") throw new ConflictError("already_completed");
  const have = new Set(keys.map((k) => String(k.provider)));
  for (const row of vers) {
    const cfg = row.config as EvaluatorConfig;
    if (kindOf(cfg) !== "llm_judge") continue;
    const c = judgeConfig.parse(cfg);
    for (const p of [c.judge.provider, c.strong?.provider].filter((x): x is Provider => !!x)) {
      if (p !== "mock" && !have.has(p)) throw new UnprocessableError("provider_key_missing");
    }
  }
  const withOutput = n(outs[0]?.c);
  if (withOutput === 0) throw new UnprocessableError("no_outputs");
  const reps = Math.min(Math.max(n((e.config as { reps?: number }).reps ?? 1), 1), 3);
  const perItem = vers.length * reps;

  const [, started] = await withTenant(ctx, (t) => [
    t`select pg_advisory_xact_lock(hashtextextended(${pid}::text, 14))`,
    t`with x as (select id, status from experiments where id = ${id}::uuid and project_id = ${pid}::uuid),
           live as (select count(*)::int as c from jobs where project_id = ${pid}::uuid and type = ${JOB_TYPES.experimentChunk}::text and status in ('queued','running') and payload->>'experimentId' = ${id}::text),
           ok as (select 1 from x where status in ('queued','failed','cancelled') or (status = 'running' and (select c from live) = 0)),
           upd as (update experiments set status = 'running', error = null, started_at = coalesce(started_at, now()), finished_at = null, units_total = ${withOutput}::int * ${perItem}::int
                    where id = ${id}::uuid and project_id = ${pid}::uuid and exists (select 1 from ok) returning id),
           pend as (select ei.id from experiment_items ei
                     where ei.experiment_id = ${id}::uuid and ei.project_id = ${pid}::uuid and exists (select 1 from upd)
                       and ei.output is not null and jsonb_typeof(ei.output) <> 'null'
                       and (select count(*) from scores s where s.experiment_id = ei.experiment_id and s.target_id = ei.id::text) < ${perItem}::int
                     order by ei.id)
       select (select count(*)::int from upd) as started, (select coalesce(jsonb_agg(id), '[]'::jsonb) from pend) as ids`,
  ]);
  const s = started[0];
  if (!s || n(s.started) === 0) throw new ConflictError("already_running");
  const ids = (s.ids as string[]) ?? [];
  const chunks = chunkSql(ids);
  if (chunks.length === 0) {
    // every unit already has a score: nothing to queue, the experiment is complete
    await withTenant(ctx, (t) => [
      t`update experiments set status = 'completed', finished_at = now() where id = ${id}::uuid and project_id = ${pid}::uuid and status = 'running'`,
    ]);
    return { queuedJobs: 0, units: withOutput * perItem };
  }
  const payload = JSON.stringify(chunks.map((itemIds) => ({ experimentId: id, itemIds })));
  await withTenant(ctx, (t) => [
    t`insert into jobs (project_id, type, payload, dedupe_key)
      select ${pid}::uuid, ${JOB_TYPES.experimentChunk}::text, c.p, 'chunk|' || ${id}::text || '|' || (c.p->'itemIds'->>0)
        from jsonb_array_elements(${payload}::jsonb) as c(p)
      on conflict do nothing`,
  ]);
  return { queuedJobs: chunks.length, units: withOutput * perItem };
}

export async function cancelExperiment(ctx: EvalCtx, project: string, experiment: string): Promise<void> {
  const pid = scope(ctx, project);
  const id = uuid.parse(experiment);
  const [upd] = await withTenant(ctx, (t) => [
    t`update experiments set status = 'cancelled', finished_at = now()
       where id = ${id}::uuid and project_id = ${pid}::uuid and status in ('queued','running') returning 1 as ok`,
    t`update jobs set status = 'failed', last_error = 'cancelled', locked_until = null
       where project_id = ${pid}::uuid and type = ${JOB_TYPES.experimentChunk}::text and status = 'queued' and payload->>'experimentId' = ${id}::text`,
  ]);
  if (upd.length === 0) throw new NotFoundError();
}

export async function deleteExperiment(ctx: EvalCtx, project: string, experiment: string): Promise<void> {
  const pid = scope(ctx, project);
  const id = uuid.parse(experiment);
  const [rows] = await withTenant(ctx, (t) => [t`delete from experiments where id = ${id}::uuid and project_id = ${pid}::uuid returning 1 as ok`]);
  if (rows.length === 0) throw new NotFoundError();
}

export interface EvaluatorResult {
  versionId: string;
  name: string;
  n: number;
  mean: number | null;
  passRate: number | null;
  errors: number;
  costMicro: number;
}

export interface ExperimentDetail extends ExperimentSummary {
  errorUnits: number;
  cascade: { items: number; escalated: number; savedMicro: number };
  warnings: string[];
  startedAt: string | null;
  finishedAt: string | null;
  evaluators: EvaluatorResult[];
}

export async function getExperiment(ctx: EvalCtx, project: string, experiment: string): Promise<ExperimentDetail> {
  const pid = scope(ctx, project);
  const id = uuid.parse(experiment);
  const [exp, agg] = await withTenant(ctx, (t) => [
    t`select x.id, x.name, x.status, x.error, x.dataset_id, d.name as dataset_name, x.budget_micro, x.spent_micro, x.units_total, x.created_at,
             x.cascade_items, x.escalated, x.saved_micro, x.started_at, x.finished_at, x.config,
             (select count(*)::int from scores s where s.experiment_id = x.id) as scored,
             (select count(*)::int from scores s where s.experiment_id = x.id and s.error is not null) as errored
        from experiments x join datasets d on d.id = x.dataset_id where x.id = ${id}::uuid and x.project_id = ${pid}::uuid`,
    t`select s.evaluator_version_id, s.name,
             count(*) filter (where s.value is not null)::int as n,
             avg(s.value)::float8 as mean,
             case when v.config->>'type' = 'llm_judge' and v.config->'scale'->>'type' = 'ordinal' and v.config->'scale'->>'pass_at' is null then null
                  else avg((s.value >= coalesce((v.config->'scale'->>'pass_at')::numeric, 1))::int) filter (where s.value is not null) end::float8 as pass_rate,
             count(*) filter (where s.error is not null)::int as errors,
             coalesce(sum(s.cost_micro), 0)::bigint as cost
        from scores s join evaluator_versions v on v.id = s.evaluator_version_id
       where s.experiment_id = ${id}::uuid and s.project_id = ${pid}::uuid
       group by s.evaluator_version_id, s.name, v.config order by s.name`,
  ]);
  const r = exp[0];
  if (!r) throw new NotFoundError();
  const cfg = r.config as { estimate_micro?: number };
  const warnings: string[] = [];
  if (cfg.estimate_micro !== undefined && cfg.estimate_micro > n(r.budget_micro)) warnings.push("estimate_exceeds_budget");
  return {
    ...summary(r),
    errorUnits: n(r.errored),
    cascade: { items: n(r.cascade_items), escalated: n(r.escalated), savedMicro: n(r.saved_micro) },
    warnings,
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    evaluators: agg.map((a) => ({
      versionId: String(a.evaluator_version_id),
      name: String(a.name),
      n: n(a.n),
      mean: a.mean === null ? null : Number(a.mean),
      passRate: a.pass_rate === null ? null : Number(a.pass_rate),
      errors: n(a.errors),
      costMicro: n(a.cost),
    })),
  };
}

export interface OutputRow {
  id: string;
  datasetItemId: string;
  input: string;
  expected: string | null;
  output: string | null;
  latencyMs: number | null;
  error: string | null;
  scores: Array<{ evaluator: string; rep: number; value: number | null; error: string | null; reason: string | null }>;
}

export async function listOutputs(ctx: EvalCtx, project: string, experiment: string, page: { limit?: number; offset?: number } = {}): Promise<{ rows: OutputRow[]; total: number }> {
  const pid = scope(ctx, project);
  const id = uuid.parse(experiment);
  const limit = Math.min(Math.max(Math.floor(page.limit ?? 25) || 25, 1), 100);
  const offset = Math.min(Math.max(Math.floor(page.offset ?? 0) || 0, 0), EVAL_LIMITS.unitsPerExperiment);
  const [ex, rows, cnt] = await withTenant(ctx, (t) => [
    t`select 1 as ok from experiments where id = ${id}::uuid and project_id = ${pid}::uuid`,
    t`select ei.id, ei.dataset_item_id, left(di.input::text, 2000) as input, left(di.expected::text, 1000) as expected, left(ei.output::text, 2000) as output,
             ei.latency_ms, ei.error,
             (select coalesce(jsonb_agg(jsonb_build_object('evaluator', s.name, 'rep', s.rep, 'value', s.value::float8, 'error', s.error, 'reason', left(s.reason, 300)) order by s.name, s.rep), '[]'::jsonb)
                from scores s where s.experiment_id = ei.experiment_id and s.target_id = ei.id::text) as scores
        from experiment_items ei join dataset_items di on di.id = ei.dataset_item_id
       where ei.experiment_id = ${id}::uuid and ei.project_id = ${pid}::uuid order by ei.id limit ${limit}::int offset ${offset}::int`,
    t`select count(*)::int as c from experiment_items where experiment_id = ${id}::uuid and project_id = ${pid}::uuid`,
  ]);
  if (ex.length === 0) throw new NotFoundError();
  return {
    rows: rows.map((r) => ({
      id: String(r.id),
      datasetItemId: String(r.dataset_item_id),
      input: String(r.input),
      expected: r.expected === null ? null : String(r.expected),
      output: r.output === null ? null : String(r.output),
      latencyMs: r.latency_ms === null ? null : n(r.latency_ms),
      error: r.error === null ? null : String(r.error),
      scores: r.scores as OutputRow["scores"],
    })),
    total: n(cnt[0]?.c),
  };
}
