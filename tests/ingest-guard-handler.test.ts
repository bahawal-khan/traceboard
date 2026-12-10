import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { PersistResult } from "@/lib/events/store";
import { VerdictMemory } from "@/lib/guard/memory";
import { PriceBook } from "@/lib/ingest/cost";
import { createIngestHandler, type IngestDeps } from "@/lib/ingest/handler";
import { UsageGate } from "@/lib/ingest/quota";
import { issueCtx, type ApiKeyCtx } from "@/lib/repo/tenant";

const PID = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-11-20T12:00:00Z");
const ctx = issueCtx<ApiKeyCtx>({ kind: "apiKey", ownerId: null, projectIds: [PID], keyId: "22222222-2222-4222-8222-222222222222", scopes: ["ingest"], readOnly: false });
const ev = (o: Record<string, unknown> = {}) => ({ event_id: randomUUID(), ts: "2026-11-20T11:59:00Z", ...o });
const post = (events: unknown[]) => new Request("http://localhost/api/ingest", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer x" }, body: JSON.stringify({ events }) });
const blockRow = { budgetId: "b1", scope: "project" as const, period: "day" as const, limitUsd: "5", action: "block" as const, periodKey: "2026-11-20", spentMicro: 5_100_000 };
const result = (o: Partial<PersistResult> = {}): PersistResult => ({
  inserted: 1, contentStored: 0, contentDropped: 0, usage: { events: 1, requests: 1, costMicro: 0 }, signals: { lastViewedAt: null, conserve: false, killSwitch: false }, budgets: [], ...o,
});

function build(persist: (rows: readonly unknown[]) => PersistResult, over: Partial<IngestDeps> = {}) {
  const afterWork: Array<() => Promise<void>> = [];
  const deps: IngestDeps = {
    authenticate: vi.fn(async () => ({ ok: true as const, ctx })),
    quota: new UsageGate(async () => null, { eventsPerDay: 1000, requestsPerDay: 100 }, { now: () => NOW }),
    prices: new PriceBook(async () => [], 60_000, () => NOW),
    store: { persist: vi.fn(async (_c: ApiKeyCtx, rows: readonly unknown[]) => persist(rows)) },
    touchKey: vi.fn(async () => true),
    afterResponse: (w) => void afterWork.push(w),
    now: () => NOW,
    random: () => 0,
    ...over,
  };
  return { handler: createIngestHandler(deps), deps, afterWork };
}
const guardOf = async (r: Response) => ((await r.json()) as { guard: Record<string, unknown> }).guard;

describe("ingest: the Guard verdict in the response", () => {
  it("a project budget block answers block with reason, end of the period and ttl", async () => {
    const { handler } = build(() => result({ budgets: [blockRow] }));
    expect(await guardOf(await handler(post([ev()])))).toMatchObject({ status: "block", reason: "budget", until: "2026-11-21T00:00:00.000Z", ttl_s: 60, exceeded: [{ budget_id: "b1" }] });
  });

  it("the kill switch read by the write turns an otherwise ok answer into a block", async () => {
    const { handler } = build(() => result({ signals: { lastViewedAt: null, conserve: false, killSwitch: true } }));
    expect(await guardOf(await handler(post([ev()])))).toMatchObject({ status: "block", reason: "kill_switch", ttl_s: 60 });
  });

  it("a signals object without the field (an older store) means no kill switch", async () => {
    const { handler } = build(() => result({ signals: { lastViewedAt: null, conserve: false } }));
    expect((await guardOf(await handler(post([ev()])))).status).toBe("ok");
  });

  it("a batch that touches no budget cannot lift a budget block the instance has seen (a duplicate-only retry, the SDK's own stop events)", async () => {
    let n = 0;
    const { handler } = build(() => result({ budgets: n++ === 0 ? [blockRow] : [] }), { verdictMemory: new VerdictMemory(() => NOW) });
    expect((await guardOf(await handler(post([ev()])))).status).toBe("block");
    expect(await guardOf(await handler(post([ev()])))).toMatchObject({ status: "block", reason: "budget" });
  });

  it("without the memory dependency the answer is exactly what the write learned", async () => {
    let n = 0;
    const { handler } = build(() => result({ budgets: n++ === 0 ? [blockRow] : [] }));
    await handler(post([ev()]));
    expect((await guardOf(await handler(post([ev()])))).status).toBe("ok");
  });

  it("an empty accepted list (everything rejected) does not touch the store and answers ok", async () => {
    const { handler, deps } = build(() => result());
    const r = await handler(post([ev({ ts: "2020-01-01T00:00:00Z" })]));
    expect(deps.store.persist).not.toHaveBeenCalled();
    expect((await guardOf(r)).status).toBe("ok");
  });
});

describe("ingest: alerts are raised after the response", () => {
  it("budget alerts come from what the write touched, guard.stopped events from the batch; nothing runs before the response", async () => {
    const notify = vi.fn(async () => {});
    const { handler, afterWork } = build(() => result({ budgets: [blockRow] }), { notify });
    const stopEvent = ev({ kind: "custom", name: "guard.stopped", status: "error", trace_id: "trace-9", tags: ["guard", "guard:loop"] });
    await handler(post([ev(), stopEvent]));
    expect(notify).not.toHaveBeenCalled();
    for (const w of afterWork) await w();
    expect(notify).toHaveBeenCalledTimes(1);
    const [calledCtx, drafts] = notify.mock.calls[0] as unknown as [ApiKeyCtx, Array<{ type: string; dedupeKey: string }>];
    expect(calledCtx).toBe(ctx);
    expect(drafts.map((d) => d.dedupeKey).sort()).toEqual(["budget:b1:2026-11-20", "guard:trace-9:loop"]);
  });

  it("no alert, no notify call; a notifier that fails cannot fail the request", async () => {
    const notify = vi.fn(async () => { throw new Error("boom"); });
    const { handler, afterWork } = build(() => result(), { notify });
    expect((await handler(post([ev()]))).status).toBe(202);
    expect(afterWork).toHaveLength(1); // only the key stamp
    const noisy = build(() => result({ budgets: [blockRow] }), { notify });
    expect((await noisy.handler(post([ev()]))).status).toBe(202);
  });

  it("a kill switch alone raises no alert (it is the owner's own action)", async () => {
    const notify = vi.fn(async () => {});
    const { handler, afterWork } = build(() => result({ signals: { lastViewedAt: null, conserve: false, killSwitch: true } }), { notify });
    await handler(post([ev()]));
    for (const w of afterWork) await w();
    expect(notify).not.toHaveBeenCalled();
  });
});
