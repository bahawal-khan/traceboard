import { neon, type NeonQueryFunctionInTransaction, type NeonQueryInTransaction } from "@neondatabase/serverless";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@clerk/nextjs/server", () => ({ auth: mockAuth }));

import { GET as listDatasetsRoute, POST as createDatasetRoute } from "@/app/api/dashboard/projects/[id]/datasets/route";
import { GET as listExperimentsRoute } from "@/app/api/dashboard/projects/[id]/experiments/route";
import { POST as setKeyRoute, GET as listKeysRoute } from "@/app/api/dashboard/projects/[id]/provider-keys/route";
import { GET as v1Experiments, POST as v1CreateExperiment } from "@/app/api/v1/eval/experiments/route";
import { drain } from "@/lib/jobs/drain";
import { createHandlers, enqueueSweep } from "@/lib/jobs/handlers";
import { JOB_TYPES } from "@/lib/jobs/queue";
import { decryptProviderKey } from "@/lib/eval/provider-secret";
import { PgEventStore } from "@/lib/events/pg-store";
import type { NormalizedEvent } from "@/lib/ingest/normalize";
import { logger } from "@/lib/logger";
import { createApiKey } from "@/lib/repo/api-keys";
import { ctxFromApiKey, ctxFromSession } from "@/lib/repo/ctx";
import { addFromTraces, addItems, createDataset, deleteDataset, importCsv, listDatasets, listItems } from "@/lib/repo/datasets";
import { ConflictError, LimitReachedError, NotFoundError, UnprocessableError } from "@/lib/repo/errors";
import { addEvaluatorVersion, createEvaluator, listEvaluators } from "@/lib/repo/evaluators";
import { cancelExperiment, createExperiment, deleteExperiment, getExperiment, listExperiments, listOutputs, runExperiment, submitOutputs } from "@/lib/repo/experiments";
import { createPgJobQueue } from "@/lib/repo/job-queue";
import { createOnlineEval, requestSweep } from "@/lib/repo/online-evals";
import { createProject } from "@/lib/repo/projects";
import { listProviderKeys, revokeProviderKey, setProviderKey } from "@/lib/repo/provider-keys";
import { adminSql, jobSql } from "./helpers/job-role";
import { cleanupOwners } from "./helpers/cleanup";

/** Evaluation (P5) against the real database as app_rw / app_job, Clerk mocked. Skipped without DATABASE_URL. */
const url = process.env.DATABASE_URL;
const run = url ? describe : describe.skip;
type T = NeonQueryFunctionInTransaction<false, false>;

run("evaluation core", () => {
  const sql = neon(url!);
  const users: string[] = [];
  const newUser = async () => {
    const u = `test_${randomUUID()}`;
    users.push(u);
    await sql`select claim_user_slot(${u}, 100000)`;
    return u;
  };
  const signIn = (userId: string | null) => mockAuth.mockResolvedValue({ userId });
  const ctxFor = async (u: string) => {
    signIn(u);
    return (await ctxFromSession())!;
  };
  const raw = (owner: string, ids: string[], build: (t: T) => NeonQueryInTransaction[]) =>
    sql.transaction((t) => [t`select set_config('app.owner_id', ${owner}, true), set_config('app.project_ids', ${ids.join(",")}, true)`, ...build(t)]);
  const setup = async () => {
    const owner = await newUser();
    const project = await createProject(await ctxFor(owner), { name: "eval-test" });
    const ctx = await ctxFor(owner);
    const { secret } = await createApiKey(ctx, project.id, { scopes: ["ingest", "eval"] });
    const keyCtx = (await ctxFromApiKey(secret))!;
    return { owner, ctx, project: project.id, keyCtx, secret };
  };
  const ORIGIN = "http://localhost";
  const http = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Request(`${ORIGIN}${path}`, { method, headers: { origin: ORIGIN, ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  const exact = { type: "exact", case_sensitive: true, trim: true };
  const judge = { type: "llm_judge", rubric: "The answer is correct and answers the question.", scale: { type: "binary" }, judge: { provider: "mock", model: "mock-judge" } };
  const drainAll = () =>
    drain({ queue: createPgJobQueue(), handlers: createHandlers(), enqueueSweep, kick: async () => undefined, log: logger, budgetMs: 240_000, parallel: 2 });
  const csvOf = (n: number) => `input,expected,output\n${Array.from({ length: n }, (_, i) => `q${i},a${i},${i % 4 === 0 ? "wrong" : `a${i}`}`).join("\n")}\n`;

  beforeAll(async () => {
    // before any evaluation reads the (per instance cached) price list
    await adminSql()`insert into model_prices (model, provider, input_per_1m, output_per_1m) values ('gpt-test-priced', 'openai', 0.15, 0.6) on conflict (model) do nothing`;
  });
  beforeEach(() => signIn(null));
  afterAll(async () => {
    await cleanupOwners(sql, users);
  });

  describe("isolation", () => {
    it("another user, and another project's API key, get 'not found' for every dataset, evaluator, experiment and key operation", async () => {
      const a = await setup();
      const b = await setup();
      const ds = await createDataset(a.ctx, a.project, { name: "d" });
      await addItems(a.ctx, a.project, ds.id, { items: [{ input: "q", expected: "a" }] });
      const ev = await createEvaluator(a.ctx, a.project, { name: "e", config: exact });
      await importCsv(a.ctx, a.project, ds.id, { csv: csvOf(3) });
      const ex = await createExperiment(a.ctx, a.project, { name: "x", dataset_id: ds.id, evaluator_ids: [ev.id], outputs: "recorded" });
      const nf = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(NotFoundError);
      await nf(listDatasets(b.ctx, a.project));
      await nf(createDataset(b.ctx, a.project, { name: "z" }));
      await nf(deleteDataset(b.ctx, b.project, ds.id)); // another project's dataset in my own project
      await nf(listItems(b.ctx, b.project, ds.id));
      await nf(addItems(b.ctx, b.project, ds.id, { items: [{ input: "x" }] }));
      await nf(createExperiment(b.ctx, b.project, { name: "x", dataset_id: ds.id, evaluator_ids: [ev.id] }));
      await nf(getExperiment(b.ctx, b.project, ex.id));
      await nf(listOutputs(b.ctx, b.project, ex.id));
      await nf(runExperiment(b.ctx, b.project, ex.id));
      await nf(cancelExperiment(b.ctx, b.project, ex.id));
      await nf(deleteExperiment(b.ctx, b.project, ex.id));
      await nf(addEvaluatorVersion(b.ctx, b.project, ev.id, { config: exact }));
      await nf(listEvaluators(b.keyCtx, a.project));
      await nf(getExperiment(b.keyCtx, a.project, ex.id));
      await nf(setProviderKey(b.ctx, a.project, { provider: "openai", api_key: "sk-test-12345678" }));
      await nf(revokeProviderKey(b.ctx, a.project, "openai"));
      await nf(listProviderKeys(b.ctx, a.project));
      expect(await listExperiments(a.ctx, a.project)).toHaveLength(1);
      expect((await getExperiment(a.ctx, a.project, ex.id)).name).toBe("x");
    });

    it("row level security hides another project's evaluation rows even from a raw query with the wrong project list", async () => {
      const a = await setup();
      const b = await setup();
      const ds = await createDataset(a.ctx, a.project, { name: "d" });
      await addItems(a.ctx, a.project, ds.id, { items: [{ input: "q" }] });
      const p = a.project;
      const [, rows] = await raw(b.owner, [b.project], (x) => [
        x`select (select count(*)::int from datasets where project_id = ${p}::uuid) as datasets,
                 (select count(*)::int from dataset_items where project_id = ${p}::uuid) as dataset_items,
                 (select count(*)::int from evaluators where project_id = ${p}::uuid) as evaluators,
                 (select count(*)::int from evaluator_versions where project_id = ${p}::uuid) as evaluator_versions,
                 (select count(*)::int from experiments where project_id = ${p}::uuid) as experiments,
                 (select count(*)::int from experiment_items where project_id = ${p}::uuid) as experiment_items,
                 (select count(*)::int from scores where project_id = ${p}::uuid) as scores,
                 (select count(*)::int from online_evals where project_id = ${p}::uuid) as online_evals,
                 (select count(*)::int from eval_usage_daily where project_id = ${p}::uuid) as eval_usage_daily,
                 (select count(*)::int from provider_keys where project_id = ${p}::uuid) as provider_keys,
                 (select count(*)::int from jobs where project_id = ${p}::uuid) as jobs`,
      ]);
      expect(Object.values(rows[0]).every((n) => n === 0)).toBe(true);
    });

    it("an API key without the eval scope is refused by the v1 routes, and a key's project cannot be chosen by the caller", async () => {
      const a = await setup();
      const ingestOnly = await createApiKey(a.ctx, a.project, { scopes: ["ingest"] });
      const res = await v1Experiments(http("GET", "/api/v1/eval/experiments", undefined, { authorization: `Bearer ${ingestOnly.secret}`, "x-forwarded-for": "10.9.9.1" }));
      expect(res.status).toBe(403);
      const ok = await v1Experiments(http("GET", "/api/v1/eval/experiments", undefined, { authorization: `Bearer ${a.secret}`, "x-forwarded-for": "10.9.9.2" }));
      expect(ok.status).toBe(200);
      const none = await v1Experiments(http("GET", "/api/v1/eval/experiments"));
      expect(none.status).toBe(401);
    });
  });

  describe("provider keys", () => {
    it("are stored encrypted, bound to the project and provider, shown as last four only, replaced and revoked", async () => {
      const a = await setup();
      const key = "sk-live-abcdefghijklmnop1234";
      const meta = await setProviderKey(a.ctx, a.project, { provider: "openai", api_key: key });
      expect(meta.last4).toBe("1234");
      expect(JSON.stringify(await listProviderKeys(a.ctx, a.project))).not.toContain("abcdefgh");
      const [, rows] = await raw(a.owner, [a.project], (t) => [t`select ciphertext, nonce, last4 from provider_keys where project_id = ${a.project}::uuid and revoked_at is null`]);
      expect(rows[0].ciphertext).not.toContain("abcdefgh");
      expect(decryptProviderKey(rows[0].ciphertext, a.project, "openai")).toBe(key);
      expect(() => decryptProviderKey(rows[0].ciphertext, randomUUID(), "openai")).toThrow();
      await setProviderKey(a.ctx, a.project, { provider: "openai", api_key: "sk-live-second-key-9999" });
      expect(await listProviderKeys(a.ctx, a.project)).toMatchObject([{ provider: "openai", last4: "9999" }]);
      const [, all] = await raw(a.owner, [a.project], (t) => [t`select count(*)::int as n, count(*) filter (where revoked_at is null)::int as live from provider_keys where project_id = ${a.project}::uuid`]);
      expect(all[0]).toEqual({ n: 2, live: 1 });
      await revokeProviderKey(a.ctx, a.project, "openai");
      expect(await listProviderKeys(a.ctx, a.project)).toEqual([]);
      await expect(revokeProviderKey(a.ctx, a.project, "openai")).rejects.toBeInstanceOf(NotFoundError);
      const [, audit] = await raw(a.owner, [a.project], (t) => [t`select action, target from audit_log where owner_id = ${a.owner} and action like 'provider_key.%'`]);
      expect(audit.map((r) => r.action).sort()).toEqual(["provider_key.revoke", "provider_key.set", "provider_key.set"]);
      expect(JSON.stringify(audit)).not.toContain("sk-live");
    });

    it("the routes never return the key and refuse an unknown provider or a malformed key", async () => {
      const a = await setup();
      signIn(a.owner);
      const base = `/api/dashboard/projects/${a.project}/provider-keys`;
      const created = await setKeyRoute(http("POST", base, { provider: "anthropic", api_key: "sk-ant-route-secret-7777" }), params(a.project));
      expect(created.status).toBe(201);
      const text = await created.text();
      expect(text).not.toContain("route-secret");
      expect(text).toContain("7777");
      const listed = await (await listKeysRoute(http("GET", base), params(a.project))).text();
      expect(listed).not.toContain("route-secret");
      expect((await setKeyRoute(http("POST", base, { provider: "mock", api_key: "sk-ant-route-secret-7777" }), params(a.project))).status).toBe(422);
      expect((await setKeyRoute(http("POST", base, { provider: "openai", api_key: "has space in it 12345" }), params(a.project))).status).toBe(422);
    });
  });

  describe("datasets, CSV and evaluators", () => {
    it("creates datasets with a name and count limit, imports CSV, caps items, and refuses a malformed file without importing part of it", async () => {
      const a = await setup();
      const ds = await createDataset(a.ctx, a.project, { name: "d" });
      await expect(createDataset(a.ctx, a.project, { name: "d" })).rejects.toBeInstanceOf(ConflictError);
      expect(await importCsv(a.ctx, a.project, ds.id, { csv: csvOf(10) })).toEqual({ added: 10 });
      await expect(importCsv(a.ctx, a.project, ds.id, { csv: "input,expected\nq" })).rejects.toBeInstanceOf(UnprocessableError);
      await expect(importCsv(a.ctx, a.project, ds.id, { csv: "a,b\n1,2" })).rejects.toBeInstanceOf(UnprocessableError);
      const page = await listItems(a.ctx, a.project, ds.id, { limit: 5 });
      expect(page.total).toBe(10);
      expect(page.items).toHaveLength(5);
      expect(page.items[0]!.metadata).toMatchObject({ output: expect.any(String) });
      for (let i = 0; i < 4; i++) await createDataset(a.ctx, a.project, { name: `d${i}` });
      await expect(createDataset(a.ctx, a.project, { name: "one-too-many" })).rejects.toBeInstanceOf(LimitReachedError);
      // from traces: unknown traces have no content: nothing added, all skipped
      expect(await addFromTraces(a.ctx, a.project, ds.id, { trace_ids: ["nope-1", "nope-2"] })).toEqual({ added: 0, skipped: 2 });
      const routeRes = await createDatasetRoute(http("POST", "/x", { name: "" }), params(a.project));
      expect(routeRes.status).toBe(422);
      signIn(a.owner);
      expect((await (await listDatasetsRoute(http("GET", "/x"), params(a.project))).json() as { datasets: unknown[] }).datasets.length).toBe(5);
    });

    it("evaluator versions are immutable and numbered, a version cannot change the kind, names are unique", async () => {
      const a = await setup();
      const e = await createEvaluator(a.ctx, a.project, { name: "judge", config: judge });
      expect(e.version.number).toBe(1);
      await expect(createEvaluator(a.ctx, a.project, { name: "judge", config: exact })).rejects.toBeInstanceOf(ConflictError);
      const v2 = await addEvaluatorVersion(a.ctx, a.project, e.id, { config: { ...judge, rubric: "A stricter rubric for correctness." } });
      expect(v2.number).toBe(2);
      await expect(addEvaluatorVersion(a.ctx, a.project, e.id, { config: exact })).rejects.toBeInstanceOf(UnprocessableError);
      const [list] = [await listEvaluators(a.ctx, a.project)];
      expect(list[0]!.version.number).toBe(2);
      const [, v] = await raw(a.owner, [a.project], (t) => [t`select version, judge_model, prompt_hash from evaluator_versions where evaluator_id = ${e.id}::uuid order by version`]);
      expect(v.map((r) => r.version)).toEqual([1, 2]);
      expect(v[0].prompt_hash).not.toBe(v[1].prompt_hash);
      await expect(raw(a.owner, [a.project], (t) => [t`update evaluator_versions set config = '{}'::jsonb where evaluator_id = ${e.id}::uuid`])).rejects.toThrow();
    });
  });

  describe("experiments", () => {
    it("runs a 1,000-item experiment (code + mock judge) through the queue to completion, inside its budget", async () => {
      const a = await setup();
      const ds = await createDataset(a.ctx, a.project, { name: "big" });
      for (const [from, to] of [[0, 500], [500, 1000]] as const) {
        await addItems(a.ctx, a.project, ds.id, {
          items: Array.from({ length: to - from }, (_, k) => ({ input: `q${from + k}`, expected: `a${from + k}`, metadata: { recorded_output: (from + k) % 4 === 0 ? "wrong" : `a${from + k}` } })),
        });
      }
      const code = await createEvaluator(a.ctx, a.project, { name: "exact", config: exact });
      const j = await createEvaluator(a.ctx, a.project, { name: "judge", config: judge });
      const created = await createExperiment(a.ctx, a.project, { name: "thousand", dataset_id: ds.id, evaluator_ids: [code.id, j.id], outputs: "recorded", budget_usd: 1 });
      expect(created.items).toBe(1000);
      expect(created.estimate.units).toBe(2000);
      expect(created.estimate.costMicro).toBeGreaterThan(0);
      expect(created.estimate.costMicro).toBeLessThanOrEqual(1_000_000);
      const started = await runExperiment(a.ctx, a.project, created.id);
      expect(started.queuedJobs).toBe(40);
      await expect(runExperiment(a.ctx, a.project, created.id)).rejects.toBeInstanceOf(ConflictError);
      const r = await drainAll();
      expect(r.failed).toBe(0);
      const x = await getExperiment(a.ctx, a.project, created.id);
      expect(x.status).toBe("completed");
      expect(x.scoredUnits).toBe(2000);
      expect(x.errorUnits).toBe(0);
      expect(x.spentMicro).toBeGreaterThan(0);
      expect(x.spentMicro).toBeLessThanOrEqual(x.budgetMicro);
      const byName = Object.fromEntries(x.evaluators.map((e) => [e.name, e]));
      expect(byName.exact).toMatchObject({ n: 1000, mean: 0.75, passRate: 0.75, errors: 0 });
      expect(byName.judge!.n).toBe(1000);
      const [, dup] = await raw(a.owner, [a.project], (t) => [t`select count(*)::int as n, count(distinct (target_id, evaluator_version_id, rep))::int as d from scores where experiment_id = ${created.id}::uuid`]);
      expect(dup[0]).toEqual({ n: 2000, d: 2000 });
      const out = await listOutputs(a.ctx, a.project, created.id, { limit: 5 });
      expect(out.total).toBe(1000);
      expect(out.rows[0]!.scores.length).toBe(2);
      await expect(runExperiment(a.ctx, a.project, created.id)).rejects.toBeInstanceOf(ConflictError);
    }, 240_000);

    it("resumes after a crash: a lease that expired is reclaimed and nothing is scored or paid for twice", async () => {
      const a = await setup();
      const ds = await createDataset(a.ctx, a.project, { name: "crash" });
      await importCsv(a.ctx, a.project, ds.id, { csv: csvOf(60) });
      const j = await createEvaluator(a.ctx, a.project, { name: "judge", config: judge });
      const ex = await createExperiment(a.ctx, a.project, { name: "crash", dataset_id: ds.id, evaluator_ids: [j.id], outputs: "recorded", budget_usd: 1 });
      expect((await runExperiment(a.ctx, a.project, ex.id)).queuedJobs).toBe(3);
      // a worker claims a job, scores it, and dies before finishing it
      const queue = createPgJobQueue();
      const [job] = await queue.claim([JOB_TYPES.experimentChunk], 1);
      expect(job).toBeDefined();
      await createHandlers()[JOB_TYPES.experimentChunk]!(job!, Date.now() + 60_000);
      const mid = await getExperiment(a.ctx, a.project, ex.id);
      expect(mid.scoredUnits).toBe(25);
      const spent = mid.spentMicro;
      await adminSql()`update jobs set locked_until = now() - interval '1 second' where id = ${job!.id}::uuid`;
      await drainAll();
      const done = await getExperiment(a.ctx, a.project, ex.id);
      expect(done.status).toBe("completed");
      expect(done.scoredUnits).toBe(60);
      const [, calls] = await raw(a.owner, [a.project], (t) => [t`select count(*)::int as n, sum(cost_micro)::bigint::text as c from scores where experiment_id = ${ex.id}::uuid`]);
      expect(calls[0].n).toBe(60);
      expect(done.spentMicro).toBeGreaterThanOrEqual(Number(calls[0].c) - 1);
      expect(done.spentMicro).toBeLessThanOrEqual(spent + Number(calls[0].c));
    }, 120_000);

    it("stops at its budget with a code, keeps the scores, and re-running continues only the unscored units", async () => {
      const a = await setup();
      const ds = await createDataset(a.ctx, a.project, { name: "budget" });
      await importCsv(a.ctx, a.project, ds.id, { csv: csvOf(100) });
      const j = await createEvaluator(a.ctx, a.project, { name: "judge", config: judge });
      const ex = await createExperiment(a.ctx, a.project, { name: "tiny", dataset_id: ds.id, evaluator_ids: [j.id], outputs: "recorded", budget_usd: 0.0005 });
      expect(ex.warnings).toContain("estimate_exceeds_budget");
      await runExperiment(a.ctx, a.project, ex.id);
      await drainAll();
      const x = await getExperiment(a.ctx, a.project, ex.id);
      expect(x.status).toBe("failed");
      expect(x.error).toBe("budget_exceeded");
      expect(x.spentMicro).toBeLessThanOrEqual(x.budgetMicro);
      expect(x.scoredUnits).toBeGreaterThan(0);
      expect(x.scoredUnits).toBeLessThan(100);
      const kept = x.scoredUnits;
      // raise the budget (owner action through SQL: the product has no edit yet) and resume
      await raw(a.owner, [a.project], (t) => [t`update experiments set budget_micro = 1000000 where id = ${ex.id}::uuid`]);
      const again = await runExperiment(a.ctx, a.project, ex.id);
      expect(again.queuedJobs).toBeGreaterThan(0);
      await drainAll();
      const y = await getExperiment(a.ctx, a.project, ex.id);
      expect(y.status).toBe("completed");
      expect(y.scoredUnits).toBe(100);
      expect(y.scoredUnits - kept).toBeGreaterThan(0);
    }, 120_000);

    it("cancel stops queued work; refuses unpriced judges and missing provider keys; the daily cap is enforced across experiments", async () => {
      const a = await setup();
      const ds = await createDataset(a.ctx, a.project, { name: "c" });
      await importCsv(a.ctx, a.project, ds.id, { csv: csvOf(30) });
      const j = await createEvaluator(a.ctx, a.project, { name: "judge", config: judge });
      const ex = await createExperiment(a.ctx, a.project, { name: "cancel", dataset_id: ds.id, evaluator_ids: [j.id], outputs: "recorded" });
      await runExperiment(a.ctx, a.project, ex.id);
      await cancelExperiment(a.ctx, a.project, ex.id);
      await drainAll();
      const x = await getExperiment(a.ctx, a.project, ex.id);
      expect(x.status).toBe("cancelled");
      expect(x.scoredUnits).toBe(0);
      await expect(cancelExperiment(a.ctx, a.project, ex.id)).rejects.toBeInstanceOf(NotFoundError);
      // an unpriced real model is refused when the experiment is created
      const real = await createEvaluator(a.ctx, a.project, { name: "real", config: { ...judge, judge: { provider: "openai", model: "gpt-unpriced-xyz" } } });
      await expect(createExperiment(a.ctx, a.project, { name: "u", dataset_id: ds.id, evaluator_ids: [real.id], outputs: "recorded" })).rejects.toMatchObject({ code: "judge_unpriced" });
      // a priced real model without a stored key cannot start
      const priced = await createEvaluator(a.ctx, a.project, { name: "priced", config: { ...judge, judge: { provider: "openai", model: "gpt-test-priced" } } });
      const e2 = await createExperiment(a.ctx, a.project, { name: "needs-key", dataset_id: ds.id, evaluator_ids: [priced.id], outputs: "recorded" });
      await expect(runExperiment(a.ctx, a.project, e2.id)).rejects.toMatchObject({ code: "provider_key_missing" });
      // daily cap: pre-fill today's spend, then a run is stopped with daily_cap
      await raw(a.owner, [a.project], (t) => [t`insert into eval_usage_daily (project_id, day, cost_micro) values (${a.project}::uuid, (now() at time zone 'UTC')::date, 4999990) on conflict (project_id, day) do update set cost_micro = 4999990`]);
      const e3 = await createExperiment(a.ctx, a.project, { name: "capped", dataset_id: ds.id, evaluator_ids: [j.id], outputs: "recorded" });
      await runExperiment(a.ctx, a.project, e3.id);
      await drainAll();
      const capped = await getExperiment(a.ctx, a.project, e3.id);
      expect(capped.status).toBe("failed");
      expect(capped.error).toBe("daily_cap");
    }, 120_000);

    it("the CLI path: create over the API key, post outputs once, run, and read results", async () => {
      const a = await setup();
      const ds = await createDataset(a.keyCtx, a.project, { name: "cli" }).catch(() => createDataset(a.ctx, a.project, { name: "cli" }));
      await addItems(a.ctx, a.project, ds.id, { items: [{ input: "2+2", expected: "4" }, { input: "3+3", expected: "6" }] });
      const code = await createEvaluator(a.ctx, a.project, { name: "exact", config: exact });
      const auth = { authorization: `Bearer ${a.secret}`, "x-forwarded-for": "10.9.9.9" };
      const created = await v1CreateExperiment(http("POST", "/api/v1/eval/experiments", { name: "cli", dataset_id: ds.id, evaluator_ids: [code.id] }, auth));
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };
      const listed = await listItems(a.keyCtx, a.project, ds.id);
      const items = { items: ["2+2", "3+3"].map((q) => listed.items.find((i) => JSON.stringify(i.input).includes(q))!) };
      await expect(runExperiment(a.keyCtx, a.project, id)).rejects.toMatchObject({ code: "no_outputs" });
      expect(await submitOutputs(a.keyCtx, a.project, id, { outputs: [{ dataset_item_id: items.items[0]!.id, output: "4", latency_ms: 12 }, { dataset_item_id: items.items[1]!.id, output: "7" }] })).toEqual({ updated: 2 });
      await runExperiment(a.keyCtx, a.project, id);
      await expect(submitOutputs(a.keyCtx, a.project, id, { outputs: [{ dataset_item_id: items.items[0]!.id, output: "x" }] })).rejects.toBeInstanceOf(ConflictError);
      await drainAll();
      const x = await getExperiment(a.keyCtx, a.project, id);
      expect(x.status).toBe("completed");
      expect(x.evaluators[0]).toMatchObject({ n: 2, mean: 0.5 });
      // an output for an item of another dataset/experiment is ignored, never written
      const b = await setup();
      const dsB = await createDataset(b.ctx, b.project, { name: "b" });
      await addItems(b.ctx, b.project, dsB.id, { items: [{ input: "q" }] });
      const foreign = await listItems(b.ctx, b.project, dsB.id);
      const e2 = await createExperiment(a.ctx, a.project, { name: "x2", dataset_id: ds.id, evaluator_ids: [code.id] });
      expect(await submitOutputs(a.keyCtx, a.project, e2.id, { outputs: [{ dataset_item_id: foreign.items[0]!.id, output: "leak" }] })).toEqual({ updated: 0 });
    }, 120_000);
  });

  describe("the job queue", () => {
    it("claim/finish are executable by app_job only; a job is claimed once, retried with a limit, and a late finish cannot revive a reclaimed job", async () => {
      const a = await setup();
      await expect(sql`select * from claim_jobs(ARRAY['eval.chunk'], 1, 60, 5)`).rejects.toThrow(/permission denied/);
      await expect(sql`select jobs_due(ARRAY['eval.chunk'])`).rejects.toThrow(/permission denied/);
      const job = jobSql();
      await raw(a.owner, [a.project], (t) => [t`insert into jobs (project_id, type, payload, dedupe_key) values (${a.project}::uuid, 'eval.chunk', '{"n":1}'::jsonb, 'k1') on conflict do nothing`, t`insert into jobs (project_id, type, payload, dedupe_key) values (${a.project}::uuid, 'eval.chunk', '{"n":2}'::jsonb, 'k1') on conflict do nothing`]);
      const [, n] = await raw(a.owner, [a.project], (t) => [t`select count(*)::int as n from jobs where project_id = ${a.project}::uuid`]);
      expect(n[0].n).toBe(1); // deduplicated
      const q = createPgJobQueue();
      const first = await q.claim(["eval.chunk"], 5);
      const mine = first.find((j) => j.projectId === a.project)!;
      expect(mine.attempts).toBe(1);
      expect((await q.claim(["eval.chunk"], 5)).find((j) => j.id === mine.id)).toBeUndefined(); // leased
      await adminSql()`update jobs set locked_until = now() - interval '1 second' where id = ${mine.id}::uuid`;
      const again = (await q.claim(["eval.chunk"], 5)).find((j) => j.id === mine.id)!;
      expect(again.attempts).toBe(2);
      expect(await q.finish(again, { outcome: "retry", retryInS: 0 })).toBe(true);
      expect(await q.finish(again, { outcome: "done" })).toBe(false); // not running any more
      for (let i = 0; i < 6; i++) {
        const c = (await q.claim(["eval.chunk"], 5)).find((j) => j.id === mine.id);
        if (!c) break;
        await q.finish(c, { outcome: "retry", retryInS: 0 });
      }
      const [, st] = await raw(a.owner, [a.project], (t) => [t`select status, last_error from jobs where id = ${mine.id}::uuid`]);
      expect(st[0].status).toBe("failed");
      void job;
    });
  });

  describe("online evaluation", () => {
    it("sweeps finished traces with a deterministic sample, scores each once, and records no_content for a judge without captured content", async () => {
      const a = await setup();
      const ev = (traceId: string, o: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
        eventId: randomUUID(), traceId, spanId: "s1", parentId: null, threadId: null, kind: "llm", name: "agent", model: "m", provider: "p",
        inputTokens: 1, outputTokens: 1, cachedTokens: null, latencyMs: 250, ttftMs: null, costMicro: 1000, costUsd: "0.001000", status: "ok", error: null,
        promptHash: null, argsHash: null, userIdHash: null, tags: null, content: null, occurredAt: new Date(Date.now() - 10 * 60_000), ...o,
      });
      const old = ["t-old-1", "t-old-2", "t-old-3"];
      await new PgEventStore().persist(a.keyCtx, [...old.map((t) => ev(t)), ev("t-fresh", { occurredAt: new Date() })]);
      const fast = await createEvaluator(a.ctx, a.project, { name: "fast", config: { type: "latency", max_ms: 1000 } });
      const j = await createEvaluator(a.ctx, a.project, { name: "judge", config: judge });
      await createOnlineEval(a.ctx, a.project, { evaluator_id: fast.id, target: "trace", sample_rate: 1 });
      await createOnlineEval(a.ctx, a.project, { evaluator_id: j.id, target: "trace", sample_rate: 1 });
      await requestSweep(a.ctx, a.project);
      await drainAll();
      const [, rows] = await raw(a.owner, [a.project], (t) => [
        t`select s.target_id, e.name as ev, s.value::float8 as value, s.error from scores s join evaluators e on e.id = (select evaluator_id from evaluator_versions where id = s.evaluator_version_id)
           where s.project_id = ${a.project}::uuid and s.target_type = 'trace' order by e.name, s.target_id`,
      ]);
      expect(rows.filter((r) => r.ev === "fast").map((r) => r.target_id)).toEqual(old);
      expect(rows.filter((r) => r.ev === "fast").every((r) => r.value === 1)).toBe(true);
      expect(rows.filter((r) => r.ev === "judge").every((r) => r.value === null && r.error === "no_content")).toBe(true);
      expect(rows.some((r) => r.target_id === "t-fresh")).toBe(false); // not idle for a minute yet
      await requestSweep(a.ctx, a.project);
      await drainAll();
      const [, again] = await raw(a.owner, [a.project], (t) => [t`select count(*)::int as n from scores where project_id = ${a.project}::uuid and target_type = 'trace'`]);
      expect(again[0].n).toBe(6); // nothing is scored twice
    }, 120_000);
  });

  describe("routes", () => {
    it("list endpoints answer for the owner and 404 for others", async () => {
      const a = await setup();
      const b = await setup();
      signIn(a.owner);
      expect((await listExperimentsRoute(http("GET", "/x"), params(a.project))).status).toBe(200);
      signIn(b.owner);
      expect((await listExperimentsRoute(http("GET", "/x"), params(a.project))).status).toBe(404);
      signIn(null);
      expect((await listExperimentsRoute(http("GET", "/x"), params(a.project))).status).toBe(401);
    });
  });
});
