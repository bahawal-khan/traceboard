import { type EvaluatorConfig, type Provider } from "@/lib/eval/config";
import { anthropicClient } from "@/lib/eval/judge/anthropic";
import type { JudgeClient } from "@/lib/eval/judge/client";
import { mockClient } from "@/lib/eval/judge/mock";
import { openAiClient } from "@/lib/eval/judge/openai";
import { decryptProviderKey } from "@/lib/eval/provider-secret";
import type { ClientResolver, EvalStore, OnlineTargetWork, ReserveOutcome, ResolvedEvaluator, RunInfo, ScoreRow, WorkItem } from "@/lib/eval/store";
import type { EvalTarget } from "@/lib/eval/types";
import { contentAad, contentCipherFromEnv, type ContentCipher } from "@/lib/ingest/content";
import { QUOTAS } from "@/lib/quotas";
import { NotFoundError } from "./errors";
import { eventsWithContent } from "./eval-events";
import { withTenant, type JobCtx } from "./tenant";

/**
 * The evaluation runner's database access, for ONE project (the project of the claimed job). Every statement runs through
 * withTenant under row level security; the project id is the context's, never a parameter of a job payload. Money is integer
 * micro-USD. Reservations are made under a per-project advisory lock so concurrent chunks can never overspend a budget or the
 * daily cap together.
 */
const DAILY_CAP_MICRO = QUOTAS.dailyEvalSpendUsdPerProject * 1_000_000;
const LOCK_CLASS = 7;

function projectOf(ctx: JobCtx): string {
  const p = ctx.projectIds[0];
  if (!p || ctx.projectIds.length !== 1) throw new NotFoundError();
  return p;
}

function resolved(r: Record<string, unknown>): ResolvedEvaluator {
  return { evaluatorVersionId: String(r.id), evaluatorId: String(r.evaluator_id), name: String(r.name), config: r.config as EvaluatorConfig };
}

export function createEvalStore(ctx: JobCtx, cipher: ContentCipher | null = contentCipherFromEnv()): EvalStore {
  const pid = projectOf(ctx);
  const num = (v: unknown) => Number(v ?? 0);

  return {
    async getRun(experimentId): Promise<RunInfo | null> {
      const [exp, evs] = await withTenant(ctx, (t) => [
        t`select id, status, budget_micro, spent_micro, config from experiments where id = ${experimentId}::uuid and project_id = ${pid}::uuid`,
        t`select v.id, v.evaluator_id, e.name, v.config
            from experiments x
            join lateral jsonb_array_elements(x.config->'evaluators') ev on true
            join evaluator_versions v on v.id = (ev->>'evaluator_version_id')::uuid and v.project_id = x.project_id
            join evaluators e on e.id = v.evaluator_id
           where x.id = ${experimentId}::uuid and x.project_id = ${pid}::uuid`,
      ]);
      const r = exp[0];
      if (!r) return null;
      const cfg = r.config as { reps?: number };
      return {
        id: String(r.id),
        projectId: pid,
        status: r.status as RunInfo["status"],
        budgetMicro: num(r.budget_micro),
        spentMicro: num(r.spent_micro),
        reps: Math.min(Math.max(Number(cfg.reps ?? 1), 1), 3),
        evaluators: evs.map(resolved),
      };
    },

    async loadWork(experimentId, itemIds): Promise<WorkItem[]> {
      if (itemIds.length === 0) return [];
      const [rows] = await withTenant(ctx, (t) => [
        t`select ei.id, di.input, di.expected, ei.output, ei.latency_ms, ei.cost_micro,
                 (ei.output is not null and jsonb_typeof(ei.output) <> 'null') as has_output
            from experiment_items ei join dataset_items di on di.id = ei.dataset_item_id and di.project_id = ei.project_id
           where ei.experiment_id = ${experimentId}::uuid and ei.project_id = ${pid}::uuid and ei.id = any(${[...itemIds]}::uuid[])
           order by ei.id`,
      ]);
      return rows.map((r) => ({
        experimentItemId: String(r.id),
        input: r.input,
        expected: r.expected,
        output: r.has_output ? r.output : undefined,
        latencyMs: r.latency_ms === null ? null : num(r.latency_ms),
        costMicro: r.cost_micro === null ? null : num(r.cost_micro),
      }));
    },

    async scoredKeys(experimentId, itemIds) {
      if (itemIds.length === 0) return new Set();
      const [rows] = await withTenant(ctx, (t) => [
        t`select target_id, evaluator_version_id, rep from scores
           where project_id = ${pid}::uuid and experiment_id = ${experimentId}::uuid and target_type = 'experiment_item' and target_id = any(${[...itemIds]}::text[])`,
      ]);
      return new Set(rows.map((r) => `${r.target_id}|${r.evaluator_version_id}|${r.rep}`));
    },

    async reserve(experimentId, estMicro): Promise<ReserveOutcome> {
      const est = Math.max(0, Math.ceil(estMicro));
      const [, rows] = await withTenant(ctx, (t) => [
        t`select pg_advisory_xact_lock(hashtextextended(${pid}::text, ${LOCK_CLASS}::int))`,
        t`with e as (select status, budget_micro, spent_micro from experiments where id = ${experimentId}::uuid and project_id = ${pid}::uuid),
               d as (select coalesce((select cost_micro from eval_usage_daily where project_id = ${pid}::uuid and day = (now() at time zone 'UTC')::date), 0) as spent),
               v as (select case
                       when ${experimentId}::uuid is not null and (select status from e) is distinct from 'running' then 'cancelled'
                       when ${experimentId}::uuid is not null and (select spent_micro from e) + ${est}::bigint > (select budget_micro from e) then 'budget'
                       when (select spent from d) + ${est}::bigint > ${DAILY_CAP_MICRO}::bigint then 'daily_cap'
                       else 'ok' end as verdict),
               u1 as (update experiments set spent_micro = spent_micro + ${est}::bigint
                       where id = ${experimentId}::uuid and project_id = ${pid}::uuid and (select verdict from v) = 'ok' returning 1),
               u2 as (insert into eval_usage_daily (project_id, day, cost_micro, judge_calls)
                      select ${pid}::uuid, (now() at time zone 'UTC')::date, ${est}::bigint, 0 where (select verdict from v) = 'ok'
                      on conflict (project_id, day) do update set cost_micro = eval_usage_daily.cost_micro + ${est}::bigint returning 1)
             select verdict from v`,
      ]);
      const v = rows[0]?.verdict;
      return v === "ok" || v === "budget" || v === "daily_cap" ? v : "cancelled";
    },

    async settle(experimentId, estMicro, actualMicro, judgeCalls) {
      const delta = Math.ceil(actualMicro) - Math.ceil(estMicro);
      await withTenant(ctx, (t) => [
        t`select pg_advisory_xact_lock(hashtextextended(${pid}::text, ${LOCK_CLASS}::int))`,
        t`update experiments set spent_micro = greatest(0, spent_micro + ${delta}::bigint)
           where id = ${experimentId}::uuid and project_id = ${pid}::uuid`,
        t`insert into eval_usage_daily (project_id, day, cost_micro, judge_calls)
          values (${pid}::uuid, (now() at time zone 'UTC')::date, greatest(0, ${delta}::bigint), ${judgeCalls}::int)
          on conflict (project_id, day) do update set cost_micro = greatest(0, eval_usage_daily.cost_micro + ${delta}::bigint),
                                                      judge_calls = eval_usage_daily.judge_calls + ${judgeCalls}::int`,
      ]);
    },

    async saveScores(rows: readonly ScoreRow[]) {
      if (rows.length === 0) return;
      const payload = JSON.stringify(
        rows.map((r) => ({
          target_type: r.targetType,
          target_id: r.targetId,
          experiment_id: r.experimentId,
          evaluator_version_id: r.evaluatorVersionId,
          name: r.name,
          rep: r.rep,
          value: r.value,
          label: r.label,
          reason: r.reason,
          confidence: r.confidence,
          cost_micro: Math.ceil(r.costMicro),
          judge_model: r.judgeModel,
          error: r.error,
          data: r.data,
        })),
      );
      await withTenant(ctx, (t) => [
        t`insert into scores (project_id, target_type, target_id, experiment_id, evaluator_version_id, name, rep, value, label, reason, confidence, cost_micro, judge_model, error, data)
          select ${pid}::uuid, r.target_type, r.target_id, r.experiment_id, r.evaluator_version_id, r.name, r.rep, r.value, r.label, r.reason, r.confidence, r.cost_micro, r.judge_model, r.error, r.data
            from jsonb_to_recordset(${payload}::jsonb) as r(target_type text, target_id text, experiment_id uuid, evaluator_version_id uuid, name text, rep int,
                                                            value numeric, label text, reason text, confidence numeric, cost_micro bigint, judge_model text, error text, data jsonb)
           where exists (select 1 from evaluator_versions v where v.id = r.evaluator_version_id and v.project_id = ${pid}::uuid)
          on conflict (project_id, target_type, target_id, evaluator_version_id, rep) do update set
            value = excluded.value, label = excluded.label, reason = excluded.reason, confidence = excluded.confidence, cost_micro = excluded.cost_micro,
            judge_model = excluded.judge_model, error = excluded.error, data = excluded.data, created_at = now()`,
      ]);
    },

    async addCascade(experimentId, s) {
      await withTenant(ctx, (t) => [
        t`update experiments set cascade_items = cascade_items + ${s.items}::int, escalated = escalated + ${s.escalated}::int, saved_micro = saved_micro + ${Math.ceil(s.savedMicro)}::bigint
           where id = ${experimentId}::uuid and project_id = ${pid}::uuid`,
      ]);
    },

    async failExperiment(experimentId, code) {
      await withTenant(ctx, (t) => [
        t`update experiments set status = 'failed', error = ${code.slice(0, 60)}::text, finished_at = now()
           where id = ${experimentId}::uuid and project_id = ${pid}::uuid and status = 'running'`,
      ]);
    },

    async completeIfDone(experimentId) {
      const [rows] = await withTenant(ctx, (t) => [
        t`update experiments x set status = 'completed', finished_at = now()
           where x.id = ${experimentId}::uuid and x.project_id = ${pid}::uuid and x.status = 'running'
             and (select count(*) from scores s where s.experiment_id = x.id and s.project_id = x.project_id) >= x.units_total
           returning 1 as ok`,
      ]);
      return rows.length > 0;
    },

    async loadOnline(evaluatorVersionId, targetType, ids): Promise<OnlineTargetWork> {
      if (ids.length === 0) return { evaluator: null, targets: [] };
      const [ev, rows] = await withTenant(ctx, (t) => [
        t`select v.id, v.evaluator_id, e.name, v.config from evaluator_versions v join evaluators e on e.id = v.evaluator_id
           where v.id = ${evaluatorVersionId}::uuid and v.project_id = ${pid}::uuid`,
        eventsWithContent(t, pid, targetType, ids),
      ]);
      if (!ev[0]) return { evaluator: null, targets: [] };
      const evaluator = resolved(ev[0]);
      const byTarget = new Map<string, Array<Record<string, unknown>>>();
      for (const r of rows) {
        const key = String((targetType === "trace" ? r.trace_id : r.thread_id) ?? "");
        if (!byTarget.has(key)) byTarget.set(key, []);
        byTarget.get(key)!.push(r);
      }
      const dec = (payload: unknown, eventId: string, field: "input" | "output"): string | undefined => {
        if (typeof payload !== "string" || !cipher) return undefined;
        try {
          return cipher.decrypt(payload, contentAad(pid, eventId, field));
        } catch {
          return undefined; // a ciphertext that does not belong here is no content
        }
      };
      const targets = [...byTarget.entries()].map(([id, evs]) => ({ id, target: buildOnlineTarget(targetType, evs, dec) }));
      return { evaluator, targets };
    },

    async onlineScored(evaluatorVersionId, targetType, ids) {
      if (ids.length === 0) return new Set();
      const [rows] = await withTenant(ctx, (t) => [
        t`select target_id from scores where project_id = ${pid}::uuid and target_type = ${targetType}::text and evaluator_version_id = ${evaluatorVersionId}::uuid and rep = 0 and target_id = any(${[...ids]}::text[])`,
      ]);
      return new Set(rows.map((r) => String(r.target_id)));
    },
  };
}

type Dec = (payload: unknown, eventId: string, field: "input" | "output") => string | undefined;

/** A trace is one run (its first input, its last output); a thread is a conversation (one turn per trace). Pure, exported for tests. */
export function buildOnlineTarget(kind: "trace" | "thread", events: ReadonlyArray<Record<string, unknown>>, dec: Dec): EvalTarget {
  const turnOf = (evs: ReadonlyArray<Record<string, unknown>>) => {
    let input: string | undefined;
    let output: string | undefined;
    for (const e of evs) {
      const id = String(e.event_id);
      input ??= dec(e.input_text, id, "input");
      const o = dec(e.output_text, id, "output");
      if (o !== undefined) output = o;
    }
    return { input, output };
  };
  const roots = events.filter((e) => e.parent_id === null || e.parent_id === undefined);
  const latency = roots.length > 0 ? Math.max(...roots.map((e) => Number(e.latency_ms ?? 0))) : Math.max(0, ...events.map((e) => Number(e.latency_ms ?? 0)));
  const cost = events.reduce((s, e) => s + Number(e.cost_micro ?? 0), 0);
  const base: EvalTarget = {
    kind,
    latencyMs: latency,
    costMicro: cost,
    steps: events.length,
    toolCalls: events.filter((e) => e.kind === "tool").map((e) => ({ name: String(e.name ?? "tool") })),
  };
  if (kind === "trace") {
    const { input, output } = turnOf(events);
    if (input !== undefined) base.inputText = input;
    if (output !== undefined) {
      base.outputText = output;
      base.output = output;
    }
    return base;
  }
  const byTrace = new Map<string, Array<Record<string, unknown>>>();
  for (const e of events) {
    const k = String(e.trace_id ?? "");
    if (!byTrace.has(k)) byTrace.set(k, []);
    byTrace.get(k)!.push(e);
  }
  const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
  for (const evs of byTrace.values()) {
    const { input, output } = turnOf(evs);
    if (input) turns.push({ role: "user", text: input });
    if (output) turns.push({ role: "assistant", text: output });
  }
  if (turns.length > 0) {
    base.turns = turns;
    const last = [...turns].reverse().find((x) => x.role === "assistant");
    if (last) {
      base.outputText = last.text;
      base.output = last.text;
    }
  }
  return base;
}

/** Judge clients for a chunk: keys are read and decrypted here, held in memory for the chunk, and never logged. */
export function createClientResolver(ctx: JobCtx): ClientResolver {
  const pid = projectOf(ctx);
  return async (providers) => {
    const out: Partial<Record<Provider, JudgeClient>> = {};
    const real = providers.filter((p) => p !== "mock");
    if (providers.includes("mock")) out.mock = mockClient();
    if (real.length === 0) return out;
    const [rows] = await withTenant(ctx, (t) => [
      t`select provider, ciphertext from provider_keys where project_id = ${pid}::uuid and revoked_at is null and provider = any(${real}::text[])`,
    ]);
    for (const r of rows) {
      const provider = r.provider as Provider;
      try {
        const key = decryptProviderKey(String(r.ciphertext), pid, provider);
        out[provider] = provider === "openai" ? openAiClient(key) : anthropicClient(key);
      } catch {
        // an undecryptable key is treated as missing: the experiment fails with provider_key_missing, no detail
      }
    }
    return out;
  };
}
