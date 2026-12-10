import { neon, type NeonQueryFunctionInTransaction, type NeonQueryInTransaction } from "@neondatabase/serverless";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("@clerk/nextjs/server", () => ({ auth: mockAuth }));

import { GET as listAlertsRoute } from "@/app/api/dashboard/projects/[id]/alerts/route";
import { POST as resolveAlertRoute } from "@/app/api/dashboard/projects/[id]/alerts/[alertId]/route";
import { GET as listBudgetsRoute, POST as createBudgetRoute } from "@/app/api/dashboard/projects/[id]/budgets/route";
import { DELETE as deleteBudgetRoute } from "@/app/api/dashboard/projects/[id]/budgets/[budgetId]/route";
import { GET as guardGetRoute, PATCH as guardPatchRoute } from "@/app/api/dashboard/projects/[id]/guard/route";
import { POST as rotateRoute } from "@/app/api/dashboard/projects/[id]/guard/webhook-secret/route";
import { PgEventStore } from "@/lib/events/pg-store";
import type { NormalizedEvent } from "@/lib/ingest/normalize";
import { alertsFromVerdict } from "@/lib/guard/alerts";
import { decryptWebhookSecret } from "@/lib/guard/secret";
import { budgetVerdict, guardVerdict } from "@/lib/guard/verdict";
import { QUOTAS } from "@/lib/quotas";
import { listAlerts, raiseAlerts, recordDelivery, resolveAlert, countOpenAlerts } from "@/lib/repo/alerts";
import { createApiKey } from "@/lib/repo/api-keys";
import { createBudget, deleteBudget, listBudgets } from "@/lib/repo/budgets";
import { ctxFromApiKey, ctxFromSession } from "@/lib/repo/ctx";
import { LimitReachedError, NotFoundError } from "@/lib/repo/errors";
import { getGuardSettings, readWebhookTarget, rotateWebhookSecret, updateGuardSettings } from "@/lib/repo/guard-settings";
import { createProject } from "@/lib/repo/projects";
import { cleanupOwners } from "./helpers/cleanup";

/** Guard (P4) against the real database as app_rw, Clerk mocked: budgets, alerts, guard settings, isolation, the verdict. Skipped without DATABASE_URL. */
const url = process.env.DATABASE_URL;
const run = url ? describe : describe.skip;
type T = NeonQueryFunctionInTransaction<false, false>;

run("guard (budgets, alerts, kill switch)", () => {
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
    sql.transaction((t) => [
      t`select set_config('app.owner_id', ${owner}, true), set_config('app.project_ids', ${ids.join(",")}, true)`,
      ...build(t),
    ]);
  const setup = async () => {
    const owner = await newUser();
    const project = await createProject(await ctxFor(owner), { name: "guard-test" });
    const ctx = await ctxFor(owner);
    const { secret } = await createApiKey(ctx, project.id, { scopes: ["ingest"] });
    const keyCtx = (await ctxFromApiKey(secret))!;
    return { owner, ctx, project: project.id, keyCtx };
  };
  const ORIGIN = "http://localhost";
  const http = (method: string, path: string, body?: unknown) =>
    new Request(`${ORIGIN}${path}`, { method, headers: { origin: ORIGIN, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const params = (id: string, extra: { budgetId?: string; alertId?: string } = {}) => ({ params: Promise.resolve({ id, budgetId: "", alertId: "", ...extra }) });
  const draft = (key: string) => ({ type: "guard_stop" as const, severity: "warning" as const, message: "m", dedupeKey: key, data: {} });
  const ev = (o: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
    eventId: randomUUID(), traceId: "trace-1", spanId: "s1", parentId: null, threadId: null, kind: "llm", name: "llm", model: "m", provider: "p",
    inputTokens: 1, outputTokens: 1, cachedTokens: null, latencyMs: 5, ttftMs: null, costMicro: 20_000, costUsd: "0.020000", status: "ok", error: null,
    promptHash: null, argsHash: null, userIdHash: null, tags: null, content: null, occurredAt: new Date(), ...o,
  });

  beforeEach(() => signIn(null));
  afterAll(async () => {
    await cleanupOwners(sql, users);
  });

  describe("budgets", () => {
    it("creates, lists with spend, deletes, enforces the per-project limit, and writes audit rows", async () => {
      const { owner, ctx, project } = await setup();
      const b = await createBudget(ctx, project, { scope: "project", period: "day", limit_usd: 5, action: "block" });
      expect(b).toMatchObject({ scope: "project", period: "day", limitUsd: "5.000000", action: "block", spentMicro: 0 });
      const t = await createBudget(ctx, project, { scope: "trace", limit_usd: "0.5", action: "alert" });
      expect(t).toMatchObject({ period: "run", spentMicro: null });
      expect(await listBudgets(ctx, project)).toHaveLength(2);
      for (let i = 0; i < QUOTAS.budgetsPerProject - 2; i++) await createBudget(ctx, project, { scope: "project", period: "month", limit_usd: 10 + i, action: "alert" });
      await expect(createBudget(ctx, project, { scope: "project", limit_usd: 99, action: "alert" })).rejects.toBeInstanceOf(LimitReachedError);
      await deleteBudget(ctx, project, b.id);
      await expect(deleteBudget(ctx, project, b.id)).rejects.toBeInstanceOf(NotFoundError);
      const [, audit] = await raw(owner, [project], (x) => [x`select action from audit_log where owner_id = ${owner} and action like 'budget.%'`]);
      expect(audit.filter((r) => r.action === "budget.create")).toHaveLength(QUOTAS.budgetsPerProject);
      expect(audit.filter((r) => r.action === "budget.delete")).toHaveLength(1);
    });

    it("rejects an invalid budget (a per-run project budget, a limit out of range, an unknown key)", async () => {
      const { ctx, project } = await setup();
      for (const bad of [
        { scope: "project", period: "run", limit_usd: 1, action: "alert" },
        { scope: "trace", period: "day", limit_usd: 1, action: "alert" },
        { scope: "project", limit_usd: 0, action: "alert" },
        { scope: "project", limit_usd: 2_000_000, action: "alert" },
        { scope: "project", limit_usd: 1, action: "alert", extra: 1 },
      ]) await expect(createBudget(ctx, project, bad)).rejects.toThrow();
      expect(await listBudgets(ctx, project)).toHaveLength(0);
    });

    it("another user cannot list, create or delete budgets of this project (not found), and a budget id of another project is not found", async () => {
      const a = await setup();
      const b = await setup();
      const mine = await createBudget(a.ctx, a.project, { scope: "project", limit_usd: 1, action: "block" });
      await expect(listBudgets(b.ctx, a.project)).rejects.toBeInstanceOf(NotFoundError);
      await expect(createBudget(b.ctx, a.project, { scope: "project", limit_usd: 1, action: "block" })).rejects.toBeInstanceOf(NotFoundError);
      await expect(deleteBudget(b.ctx, a.project, mine.id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(deleteBudget(b.ctx, b.project, mine.id)).rejects.toBeInstanceOf(NotFoundError);
      expect(await listBudgets(a.ctx, a.project)).toHaveLength(1);
    });

    it("the routes answer 201, 200, 404 and 422", async () => {
      const a = await setup();
      const b = await setup();
      signIn(a.owner);
      const base = `/api/dashboard/projects/${a.project}/budgets`;
      const created = await createBudgetRoute(http("POST", base, { scope: "project", period: "month", limit_usd: "12.5", action: "alert" }), params(a.project));
      expect(created.status).toBe(201);
      const { budget } = (await created.json()) as { budget: { id: string } };
      expect((await createBudgetRoute(http("POST", base, { scope: "project", limit_usd: -1, action: "alert" }), params(a.project))).status).toBe(422);
      const listed = (await (await listBudgetsRoute(http("GET", base), params(a.project))).json()) as { budgets: unknown[] };
      expect(listed.budgets).toHaveLength(1);
      signIn(b.owner);
      expect((await listBudgetsRoute(http("GET", base), params(a.project))).status).toBe(404);
      expect((await deleteBudgetRoute(http("DELETE", `${base}/${budget.id}`), params(a.project, { budgetId: budget.id }))).status).toBe(404);
      signIn(a.owner);
      expect((await deleteBudgetRoute(http("DELETE", `${base}/${budget.id}`), params(a.project, { budgetId: budget.id }))).status).toBe(200);
    });
  });

  describe("guard settings", () => {
    it("kill switch, webhook secret shown once and encrypted at rest, rotate, clear", async () => {
      const { owner, ctx, project } = await setup();
      expect(await getGuardSettings(ctx, project)).toMatchObject({ killSwitch: false, hasWebhookSecret: false });
      const on = await updateGuardSettings(ctx, project, { kill_switch: true });
      expect(on.settings.killSwitch).toBe(true);
      const since = on.settings.killSwitchAt;
      expect(since).not.toBeNull();
      const set = await updateGuardSettings(ctx, project, { webhook_url: "https://example.com/hook", alert_email: "me@example.com" });
      expect(set.newWebhookSecret).toMatch(/^whsec_/);
      expect(set.settings).toMatchObject({ killSwitch: true, killSwitchAt: since, hasWebhookSecret: true });
      expect((await updateGuardSettings(ctx, project, { webhook_url: "https://example.com/other" })).newWebhookSecret).toBeUndefined();
      const [, stored] = await raw(owner, [project], (x) => [x`select webhook_secret_enc from project_guard where project_id = ${project}`]);
      expect(stored[0].webhook_secret_enc).not.toContain(set.newWebhookSecret!);
      const target = (await readWebhookTarget(ctx, project))!;
      expect(decryptWebhookSecret(target.secretEnc, project)).toBe(set.newWebhookSecret);
      expect(() => decryptWebhookSecret(target.secretEnc, randomUUID())).toThrow(); // bound to its project
      const rotated = await rotateWebhookSecret(ctx, project);
      expect(decryptWebhookSecret((await readWebhookTarget(ctx, project))!.secretEnc, project)).toBe(rotated.secret);
      const off = await updateGuardSettings(ctx, project, { kill_switch: false });
      expect(off.settings).toMatchObject({ killSwitch: false, killSwitchAt: null });
      const cleared = await updateGuardSettings(ctx, project, { webhook_url: null });
      expect(cleared.settings).toMatchObject({ webhookUrl: null, hasWebhookSecret: false });
      await expect(rotateWebhookSecret(ctx, project)).rejects.toBeInstanceOf(NotFoundError);
      await expect(updateGuardSettings(ctx, project, { webhook_url: "http://insecure.example.com" })).rejects.toThrow();
      await expect(updateGuardSettings(ctx, project, { webhook_url: "https://127.0.0.1/x" })).rejects.toThrow();
      await expect(updateGuardSettings(ctx, project, {})).rejects.toThrow();
    });

    it("another user cannot read or change them; an API key can read its project's row but never write it", async () => {
      const a = await setup();
      const b = await setup();
      await updateGuardSettings(a.ctx, a.project, { kill_switch: true });
      await expect(getGuardSettings(b.ctx, a.project)).rejects.toBeInstanceOf(NotFoundError);
      await expect(updateGuardSettings(b.ctx, a.project, { kill_switch: false })).rejects.toBeInstanceOf(NotFoundError);
      await expect(rotateWebhookSecret(b.ctx, a.project)).rejects.toBeInstanceOf(NotFoundError);
      const [, seen] = await raw("", [a.project], (x) => [x`select kill_switch from project_guard`]);
      expect(seen.map((r) => r.kill_switch)).toEqual([true]); // the ingest path reads it
      const [, upd] = await raw("", [a.project], (x) => [x`update project_guard set kill_switch = false where project_id = ${a.project} returning 1`]);
      expect(upd).toHaveLength(0);
      await expect(raw("", [a.project], (x) => [x`insert into project_guard (project_id, kill_switch) values (${b.project}, true)`])).rejects.toThrow();
      expect((await getGuardSettings(a.ctx, a.project)).killSwitch).toBe(true);
      const [, foreign] = await raw(b.owner, [b.project], (x) => [x`select 1 from project_guard where project_id = ${a.project}`]);
      expect(foreign).toHaveLength(0);
    });

    it("the routes: PATCH returns the secret once, GET never does, a foreign user gets 404", async () => {
      const a = await setup();
      const b = await setup();
      signIn(a.owner);
      const base = `/api/dashboard/projects/${a.project}/guard`;
      const patched = await guardPatchRoute(http("PATCH", base, { webhook_url: "https://example.com/hook" }), params(a.project));
      const body = (await patched.json()) as { webhook_secret?: string };
      expect(patched.status).toBe(200);
      expect(body.webhook_secret).toMatch(/^whsec_/);
      const got = await guardGetRoute(http("GET", base), params(a.project));
      expect(JSON.stringify(await got.json())).not.toContain("whsec_");
      expect((await guardPatchRoute(http("PATCH", base, { webhook_url: "ftp://x" }), params(a.project))).status).toBe(422);
      const rot = await rotateRoute(http("POST", `${base}/webhook-secret`), params(a.project));
      expect(((await rot.json()) as { webhook_secret: string }).webhook_secret).toMatch(/^whsec_/);
      signIn(b.owner);
      expect((await guardGetRoute(http("GET", base), params(a.project))).status).toBe(404);
      expect((await guardPatchRoute(http("PATCH", base, { kill_switch: true }), params(a.project))).status).toBe(404);
      expect((await rotateRoute(http("POST", `${base}/webhook-secret`), params(a.project))).status).toBe(404);
    });
  });

  describe("alerts", () => {
    it("raises each cause once, hands back the delivery settings, records the outcome, lists and resolves", async () => {
      const a = await setup();
      await updateGuardSettings(a.ctx, a.project, { webhook_url: "https://example.com/hook", alert_email: "me@example.com" });
      const drafts = alertsFromVerdict(
        guardVerdict([{ budgetId: randomUUID(), scope: "project", period: "day", limitUsd: "5", action: "block", periodKey: "2026-12-10", spentMicro: 6_000_000 }], { killSwitch: false }),
      );
      const first = await raiseAlerts(a.keyCtx, drafts);
      expect(first.raised).toHaveLength(1);
      expect(first.targets).toMatchObject({ webhookUrl: "https://example.com/hook", alertEmail: "me@example.com" });
      expect(first.targets.webhookSecretEnc).not.toBeNull();
      expect((await raiseAlerts(a.keyCtx, drafts)).raised).toHaveLength(0); // the same cause again: no new alert
      await recordDelivery(a.keyCtx, [{ id: first.raised[0]!.id, webhook: "sent", email: "failed" }]);
      const list = await listAlerts(a.ctx, a.project);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ severity: "critical", webhookStatus: "sent", emailStatus: "failed", resolvedAt: null });
      expect(await countOpenAlerts(a.ctx, a.project)).toBe(1);
      await resolveAlert(a.ctx, a.project, list[0]!.id);
      await resolveAlert(a.ctx, a.project, list[0]!.id); // idempotent
      expect(await listAlerts(a.ctx, a.project)).toHaveLength(0);
      expect(await listAlerts(a.ctx, a.project, "all")).toHaveLength(1);
    });

    it("caps new alerts per project per day and deletes this project's alerts older than the retention", async () => {
      const a = await setup();
      await raw(a.owner, [a.project], (x) => [x`insert into alerts (project_id, type, severity, message, dedupe_key, created_at) values (${a.project}, 'x', 'info', 'old', 'guard:old:loop', now() - interval '31 days')`]);
      const many = Array.from({ length: QUOTAS.alertsPerProjectPerDay + 10 }, (_, i) => draft(`guard:t${i}:loop`));
      expect((await raiseAlerts(a.keyCtx, many)).raised).toHaveLength(QUOTAS.alertsPerProjectPerDay);
      expect((await raiseAlerts(a.keyCtx, [draft("guard:later:loop")])).raised).toHaveLength(0); // the day's cap is used up
      const other = await setup();
      await raw(other.owner, [other.project], (x) => [x`insert into alerts (project_id, type, severity, message, created_at) values (${other.project}, 'x', 'info', 'old', now() - interval '40 days')`]);
      await raiseAlerts(a.keyCtx, [draft("guard:fresh:time")]);
      const [, gone] = await raw(a.owner, [a.project], (x) => [x`select count(*)::int as n from alerts where dedupe_key = 'guard:old:loop'`]);
      expect(gone[0].n).toBe(0);
      const [, kept] = await raw(other.owner, [other.project], (x) => [x`select count(*)::int as n from alerts`]);
      expect(kept[0].n).toBe(1); // another project's alerts are out of reach of this key
    });

    it("an API key can neither read nor write another project's alerts; another user gets not found; routes agree", async () => {
      const a = await setup();
      const b = await setup();
      await raiseAlerts(a.keyCtx, [draft("guard:x:loop")]);
      await raiseAlerts(b.keyCtx, [draft("guard:y:loop")]);
      const [, mine] = await raw("", [a.project], (x) => [x`select dedupe_key from alerts`]);
      expect(mine.map((r) => r.dedupe_key)).toEqual(["guard:x:loop"]);
      const [, hit] = await raw("", [a.project], (x) => [x`update alerts set resolved_at = now() where project_id = ${b.project} returning 1`]);
      expect(hit).toHaveLength(0);
      const [row] = await listAlerts(a.ctx, a.project);
      await expect(listAlerts(b.ctx, a.project)).rejects.toBeInstanceOf(NotFoundError);
      await expect(resolveAlert(b.ctx, a.project, row!.id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(resolveAlert(b.ctx, b.project, row!.id)).rejects.toBeInstanceOf(NotFoundError);
      signIn(b.owner);
      expect((await listAlertsRoute(http("GET", `/api/dashboard/projects/${a.project}/alerts`), params(a.project))).status).toBe(404);
      signIn(a.owner);
      const res = await resolveAlertRoute(http("POST", `/api/dashboard/projects/${a.project}/alerts/${row!.id}`), params(a.project, { alertId: row!.id }));
      expect(res.status).toBe(200);
    });
  });

  describe("the ingest write and the verdict", () => {
    it("a budget that the write pushes over its limit comes back as a block with an end time; the kill switch is read in the same statement", async () => {
      const a = await setup();
      await createBudget(a.ctx, a.project, { scope: "project", period: "day", limit_usd: 0.01, action: "block" });
      const store = new PgEventStore();
      const r = await store.persist(a.keyCtx, [ev()]);
      expect(r.signals).toMatchObject({ killSwitch: false });
      const v = guardVerdict(r.budgets, { killSwitch: r.signals!.killSwitch === true });
      expect(v).toMatchObject({ status: "block", reason: "budget", ttl_s: 60 });
      expect(Date.parse(v.until!)).toBeGreaterThan(Date.now());
      expect(budgetVerdict(r.budgets).exceeded[0]).toMatchObject({ scope: "project", period: "day", action: "block" });
      await updateGuardSettings(a.ctx, a.project, { kill_switch: true });
      const r2 = await store.persist(a.keyCtx, [ev()]);
      expect(r2.signals!.killSwitch).toBe(true);
      expect(guardVerdict([], { killSwitch: true })).toMatchObject({ status: "block", reason: "kill_switch" });
      await updateGuardSettings(a.ctx, a.project, { kill_switch: false });
      expect((await store.persist(a.keyCtx, [ev()])).signals!.killSwitch).toBe(false); // lifted: the next write sees it
    });

    it("a per-run budget names the trace in its entry, and another project's budget is untouched", async () => {
      const a = await setup();
      const b = await setup();
      await createBudget(a.ctx, a.project, { scope: "trace", limit_usd: 0.01, action: "block" });
      await createBudget(b.ctx, b.project, { scope: "project", limit_usd: 0.01, action: "block" });
      const r = await new PgEventStore().persist(a.keyCtx, [ev({ traceId: "run-42" })]);
      const e = budgetVerdict(r.budgets).exceeded;
      expect(e).toHaveLength(1);
      expect(e[0]).toMatchObject({ scope: "trace", period: "run", period_key: "run-42" });
      const [, bu] = await raw(b.owner, [b.project], (x) => [x`select count(*)::int as n from budget_usage`]);
      expect(bu[0].n).toBe(0);
    });
  });
});
