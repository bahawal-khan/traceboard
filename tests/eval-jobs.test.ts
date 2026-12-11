import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { drain, type DrainDeps } from "@/lib/jobs/drain";
import { createDrainHandlers } from "@/lib/jobs/drain-handler";
import { KICK, kickDrain, kickOrigin, NonceCache, signKick, verifyKick } from "@/lib/jobs/kick";
import { JOB_TYPES, type ClaimedJob, type JobOutcome, type JobQueue } from "@/lib/jobs/queue";
import { logger } from "@/lib/logger";

const SECRET = "s".repeat(40);
const headers = (h: Record<string, string>) => ({ get: (k: string) => h[k.toLowerCase()] ?? null });

describe("self-kick signature", () => {
  it("accepts a fresh signed kick once and refuses its replay", () => {
    const nonces = new NonceCache();
    const h = signKick(SECRET, 3, 1_000_000_000_000, "a".repeat(24));
    expect(verifyKick(headers(h), SECRET, nonces, 1_000_000_000_500)).toEqual({ ok: true, depth: 3 });
    expect(verifyKick(headers(h), SECRET, nonces, 1_000_000_000_600)).toEqual({ ok: false });
  });
  it("refuses a stale or future timestamp, a wrong secret, a tampered depth and a missing header", () => {
    const h = signKick(SECRET, 1, 1_000_000_000_000, "b".repeat(24));
    expect(verifyKick(headers(h), SECRET, new NonceCache(), 1_000_000_000_000 + KICK.windowMs + 1).ok).toBe(false);
    expect(verifyKick(headers(h), SECRET, new NonceCache(), 1_000_000_000_000 - KICK.windowMs - 1).ok).toBe(false);
    expect(verifyKick(headers(h), "t".repeat(40), new NonceCache(), 1_000_000_000_000).ok).toBe(false);
    expect(verifyKick(headers({ ...h, "x-traceboard-kick-depth": "2" }), SECRET, new NonceCache(), 1_000_000_000_000).ok).toBe(false);
    expect(verifyKick(headers({}), SECRET, new NonceCache(), 1_000_000_000_000).ok).toBe(false);
  });
  it("refuses everything when the secret is missing or short, and a chain that is too deep", () => {
    const h = signKick(SECRET, 1, 1_000_000_000_000, "c".repeat(24));
    expect(verifyKick(headers(h), undefined, new NonceCache(), 1_000_000_000_000).ok).toBe(false);
    expect(verifyKick(headers(h), "short", new NonceCache(), 1_000_000_000_000).ok).toBe(false);
    const deep = signKick(SECRET, KICK.maxDepth + 1, 1_000_000_000_000, "d".repeat(24));
    expect(verifyKick(headers(deep), SECRET, new NonceCache(), 1_000_000_000_000).ok).toBe(false);
  });
  it("kickDrain posts a signed request to the drain route, never throws, and stops at the depth limit", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    expect(await kickDrain("https://app.example", SECRET, 0, f)).toBe(true);
    expect(calls[0]!.url).toBe("https://app.example/api/jobs/drain");
    expect(calls[0]!.init.method).toBe("POST");
    expect(await kickDrain("https://app.example", SECRET, KICK.maxDepth, f)).toBe(false);
    expect(await kickDrain("https://app.example", undefined, 0, f)).toBe(false);
    const boom = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await kickDrain("https://app.example", SECRET, 0, boom)).toBe(false);
  });
  it("kicks go to the production host on Vercel and to the request origin otherwise", () => {
    expect(kickOrigin("http://localhost:3000/x", { VERCEL_PROJECT_PRODUCTION_URL: "tb.vercel.app" })).toBe("https://tb.vercel.app");
    expect(kickOrigin("http://localhost:3000/x", {})).toBe("http://localhost:3000");
  });
});

class FakeQueue implements JobQueue {
  jobs: ClaimedJob[];
  finished: Array<{ id: string; outcome: JobOutcome }> = [];
  claims = 0;
  constructor(n: number, private readonly lostLease = false) {
    this.jobs = Array.from({ length: n }, (_, i) => ({ id: `j${i}`, projectId: "p", type: JOB_TYPES.experimentChunk, payload: {}, attempts: 1 }));
  }
  async claim(_t: readonly string[], limit: number) {
    this.claims++;
    return this.jobs.splice(0, limit);
  }
  async finish(job: ClaimedJob, outcome: JobOutcome) {
    this.finished.push({ id: job.id, outcome });
    return !this.lostLease;
  }
  async due() {
    return this.jobs.length;
  }
  async onlineProjects() {
    return ["p"];
  }
}

const base = (q: FakeQueue, handler: DrainDeps["handlers"][string], over: Partial<DrainDeps> = {}): DrainDeps => ({
  queue: q,
  handlers: { [JOB_TYPES.experimentChunk]: handler },
  enqueueSweep: async () => undefined,
  kick: async () => undefined,
  log: logger,
  budgetMs: 60_000,
  ...over,
});

describe("drain", () => {
  it("claims and finishes every job, counting outcomes", async () => {
    const q = new FakeQueue(5);
    let i = 0;
    const r = await drain(base(q, async () => ((i++ % 3 === 0 ? { outcome: "retry", retryInS: 5 } : { outcome: "done" }) as JobOutcome)));
    expect(r).toMatchObject({ claimed: 5, done: 3, retried: 2, failed: 0, more: false });
    expect(q.finished).toHaveLength(5);
  });
  it("a handler that throws is retried, never lost, and its message is not stored", async () => {
    const q = new FakeQueue(1);
    await drain(base(q, async () => {
      throw new Error("secret detail sk-abc");
    }));
    expect(q.finished[0]!.outcome).toEqual({ outcome: "retry", retryInS: 30 });
  });
  it("an unknown job type fails for good", async () => {
    const q = new FakeQueue(1);
    q.jobs[0]!.type = "eval.unknown";
    await drain({ ...base(q, async () => ({ outcome: "done" })), handlers: {} });
    expect(q.finished[0]!.outcome).toEqual({ outcome: "failed", error: "unknown_type" });
  });
  it("a finished job whose lease was lost is not counted", async () => {
    const q = new FakeQueue(2, true);
    const r = await drain(base(q, async () => ({ outcome: "done" })));
    expect(r.done).toBe(0);
  });
  it("stops claiming when the time budget is nearly spent and kicks itself while work is left", async () => {
    const q = new FakeQueue(10);
    let clock = 0;
    let kicked = 0;
    const r = await drain(base(q, async () => ({ outcome: "done" }), { budgetMs: 10_000, parallel: 1, now: () => (clock += 2_000), kick: async () => void kicked++ }));
    expect(r.claimed).toBeLessThan(10);
    expect(r.more).toBe(true);
    expect(kicked).toBe(1);
  });
  it("does not kick when nothing is left", async () => {
    let kicked = 0;
    await drain(base(new FakeQueue(2), async () => ({ outcome: "done" }), { kick: async () => void kicked++ }));
    expect(kicked).toBe(0);
  });
});

describe("drain route handlers", () => {
  const mk = (ran: { n: number }) =>
    createDrainHandlers({
      cronSecret: () => "c".repeat(20),
      hmacSecret: () => SECRET,
      budgetMs: 1000,
      build: () => ({ queue: new FakeQueue(0), handlers: {}, enqueueSweep: async () => undefined }),
      run: async () => {
        ran.n++;
        return { claimed: 0, done: 0, retried: 0, failed: 0, more: false };
      },
    });
  it("GET needs the cron secret; nothing runs without it", async () => {
    const ran = { n: 0 };
    const h = mk(ran);
    expect((await h.GET(new Request("https://x/api/jobs/drain"))).status).toBe(401);
    expect((await h.GET(new Request("https://x/api/jobs/drain", { headers: { authorization: "Bearer wrong" } }))).status).toBe(401);
    expect(ran.n).toBe(0);
    expect((await h.GET(new Request("https://x/api/jobs/drain", { headers: { authorization: `Bearer ${"c".repeat(20)}` } }))).status).toBe(200);
    expect(ran.n).toBe(1);
  });
  it("POST needs a valid, unused signature", async () => {
    const ran = { n: 0 };
    const h = mk(ran);
    expect((await h.POST(new Request("https://x/api/jobs/drain", { method: "POST" }))).status).toBe(401);
    const signed = () => new Request("https://x/api/jobs/drain", { method: "POST", headers: signKick(SECRET, 0) });
    const req = signed();
    expect((await h.POST(req)).status).toBe(200);
    expect(ran.n).toBe(1);
    const replay = new Request("https://x/api/jobs/drain", { method: "POST", headers: Object.fromEntries(req.headers) });
    expect((await h.POST(replay)).status).toBe(401);
    expect(ran.n).toBe(1);
  });
  it("a crash answers a generic 500", async () => {
    const h = createDrainHandlers({
      cronSecret: () => "c".repeat(20),
      hmacSecret: () => SECRET,
      budgetMs: 1000,
      build: () => ({ queue: new FakeQueue(0), handlers: {}, enqueueSweep: async () => undefined }),
      run: async () => {
        throw new Error("postgres://user:pw@host/db");
      },
    });
    const res = await h.GET(new Request("https://x/api/jobs/drain", { headers: { authorization: `Bearer ${"c".repeat(20)}` } }));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("postgres");
  });
});

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(p) ? [p] : [];
  });
}

describe("provider keys and judge text stay out of logs and responses (static)", () => {
  const files = [...walk("lib/eval"), "lib/repo/provider-keys.ts", "lib/repo/eval-store.ts", "lib/jobs/handlers.ts", "lib/jobs/drain.ts", "lib/jobs/queue.ts"];
  it("no log call in the evaluation code mentions a key, a body, a prompt, a reason or a payload", () => {
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/\blog(?:ger)?\.\w+\(([^)]*)\)/g)) {
        expect(m[1], `${f}: ${m[0]}`).not.toMatch(/api_?key|apiKey|secret|ciphertext|body|prompt|reason|payload|output|input|text/i);
      }
    }
  });
  it("provider adapters only talk to their fixed https host, never follow redirects, and put no body in errors", () => {
    const client = readFileSync("lib/eval/judge/client.ts", "utf8");
    expect(client).toMatch(/redirect: "manual"/);
    expect(readFileSync("lib/eval/judge/openai.ts", "utf8")).toContain('"https://api.openai.com/');
    expect(readFileSync("lib/eval/judge/anthropic.ts", "utf8")).toContain('"https://api.anthropic.com/');
    expect(client).not.toMatch(/new JudgeHttpError\([^)]*(text|body|json)/);
  });
  it("no API response type carries a key or a ciphertext", () => {
    const repo = readFileSync("lib/repo/provider-keys.ts", "utf8");
    expect(repo).toMatch(/select provider, last4, created_at from provider_keys/);
    expect(repo).not.toMatch(/select\s+[^`;]*\bciphertext\b\s+from\s/i);
    for (const f of walk("app/api").filter((x) => /provider-keys/.test(x))) expect(readFileSync(f, "utf8"), f).not.toMatch(/ciphertext|decrypt/);
  });
  it("only the job store and the client resolver read ciphertext, and only inside lib/repo", () => {
    const hits = [...walk("lib"), ...walk("app")].filter((f) => /select\s+[^`;]*\bciphertext\b\s+from\s/i.test(readFileSync(f, "utf8")));
    expect(hits.map((f) => f.replaceAll("\\", "/"))).toEqual(["lib/repo/eval-store.ts"]);
  });
});

describe("evaluation routes (static)", () => {
  it("every /api/v1 route is an apiKeyRoute with the eval scope and takes the project from the key", () => {
    const files = walk("app/api/v1").filter((f) => f.endsWith("route.ts"));
    expect(files.length).toBeGreaterThanOrEqual(7);
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/export const (GET|POST|PUT|PATCH|DELETE)\s*=\s*(\w+)/g)) expect(m[2], `${f} ${m[1]}`).toBe("apiKeyRoute");
      expect(src, f).toMatch(/"eval"/);
      expect(src, f).not.toMatch(/params\.(id|project)|ctxFromSession|sessionRoute|@clerk|@\/lib\/db|getSql/);
    }
  });
  it("the key wrapper authenticates before it runs the handler", () => {
    const src = readFileSync("lib/http/api-key-route.ts", "utf8");
    expect(src.indexOf("authenticateApiKeyRequest(")).toBeLessThan(src.indexOf("handler("));
    expect(src).toContain("auth.ctx.projectIds[0]");
  });
  it("experiment, dataset and key routes of the dashboard are session routes only", () => {
    for (const f of walk("app/api/dashboard/projects/[id]").filter((x) => /(datasets|evaluators|experiments|online-evals|provider-keys)/.test(x) && x.endsWith("route.ts"))) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/export const (GET|POST|PUT|PATCH|DELETE)\s*=\s*(\w+)/g)) expect(m[2], `${f} ${m[1]}`).toBe("sessionRoute");
      expect(src, f).not.toMatch(/@\/lib\/db|getSql|withTenant/);
    }
  });
  it("the job context is issued only for the project of a claimed job", () => {
    const users = walk("lib").concat(walk("app")).filter((f) => /ctxForJob\(/.test(readFileSync(f, "utf8")));
    expect(users.map((f) => f.replaceAll("\\", "/")).sort()).toEqual(["lib/jobs/handlers.ts", "lib/repo/ctx.ts"]);
    expect(readFileSync("lib/jobs/handlers.ts", "utf8")).not.toMatch(/ctxForJob\([^)]*payload|ctxForJob\([^)]*\.data/);
  });
});
