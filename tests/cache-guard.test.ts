import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import nextConfig from "@/next.config";
import { API_CACHE_HEADER } from "@/lib/security/csp";

/**
 * P3.11 cache test (static half). The rule: a response that holds one user's data is never shared between users.
 * Three layers hold that, and each is checked here so none can be removed quietly:
 *   1. every page and route under app/dashboard and app/api opts out of prerendering (force-dynamic),
 *   2. next.config.ts sends `private, no-store` for /dashboard/* and /api/*,
 *   3. no server code opts INTO a shared cache (unstable_cache, "use cache", revalidate, fetch next/force-cache options).
 * The runtime half (real HTTP against a running server) is scripts/cache-check.mjs.
 */

const ROOT = process.cwd();

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}
const rel = (p: string) => relative(ROOT, p).split(sep).join("/");
const read = (p: string) => readFileSync(p, "utf8");

const isEntry = (f: string) => /\/(page\.tsx|route\.ts)$/.test(f);
const PRIVATE_ENTRIES = [...walk(join(ROOT, "app/dashboard")), ...walk(join(ROOT, "app/api"))].map(rel).filter(isEntry).sort();

describe("cache guard (P3.11)", () => {
  it("finds the private pages and routes it is meant to guard", () => {
    // If the app is reorganised and this finds nothing, the checks below would pass for the wrong reason.
    expect(PRIVATE_ENTRIES.length).toBeGreaterThanOrEqual(14);
    expect(PRIVATE_ENTRIES).toContain("app/dashboard/page.tsx");
    expect(PRIVATE_ENTRIES).toContain("app/api/ingest/route.ts");
    expect(PRIVATE_ENTRIES).toContain("app/api/dashboard/projects/[id]/live/route.ts");
  });

  it("every page and route under /dashboard and /api is force-dynamic", () => {
    const missing = PRIVATE_ENTRIES.filter((f) => !/^export const dynamic = "force-dynamic";$/m.test(read(join(ROOT, f))));
    expect(missing, `not force-dynamic: ${missing.join(", ")}`).toEqual([]);
  });

  it("no private entry opts into static generation or time-based caching", () => {
    for (const f of PRIVATE_ENTRIES) {
      const src = read(join(ROOT, f));
      expect(src, f).not.toMatch(/export const (revalidate|fetchCache)\b/);
      expect(src, f).not.toMatch(/generateStaticParams/);
      expect(src, f).not.toMatch(/dynamic\s*=\s*["'](auto|force-static|error)["']/);
    }
  });

  it("next.config sends private, no-store for /dashboard/* and /api/*", async () => {
    const rules = await nextConfig("phase-development-server").headers!();
    for (const source of ["/api/:path*", "/dashboard/:path*"]) {
      const rule = rules.find((r) => r.source === source);
      expect(rule, source).toBeDefined();
      expect(rule!.headers, source).toEqual([API_CACHE_HEADER]);
    }
    expect(API_CACHE_HEADER).toEqual({ key: "Cache-Control", value: "private, no-store" });
  });

  it("no rule makes anything cacheable by a shared cache", async () => {
    const rules = await nextConfig("phase-development-server").headers!();
    for (const r of rules) {
      for (const h of r.headers) {
        if (h.key.toLowerCase() === "cache-control") expect(h.value, r.source).toMatch(/no-store/);
      }
    }
  });

  it("no server code opts into a shared cache", () => {
    const SOURCE_DIRS = ["app", "lib", "components"].map((d) => join(ROOT, d));
    const files = [...SOURCE_DIRS.flatMap((d) => walk(d)), join(ROOT, "proxy.ts"), join(ROOT, "next.config.ts")]
      .map(rel)
      .filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f));
    const FORBIDDEN: Array<[string, RegExp]> = [
      ["unstable_cache", /\bunstable_cache\b/],
      ['"use cache" directive', /["']use cache(: \w+)?["']/],
      ["cacheLife / cacheTag", /\b(cacheLife|cacheTag)\b/],
      ["cacheComponents", /\bcacheComponents\b/],
      ["fetch next.revalidate", /next:\s*\{[^}]*revalidate/],
      ["fetch force-cache", /cache:\s*["']force-cache["']/],
      ["s-maxage", /s-maxage/],
      ["public cache-control", /Cache-Control["']?\s*[:,]\s*["'][^"']*\bpublic\b/i],
    ];
    const hits: string[] = [];
    for (const f of files) {
      const src = read(join(ROOT, f));
      for (const [label, re] of FORBIDDEN) if (re.test(src)) hits.push(`${f}: ${label}`);
    }
    expect(hits).toEqual([]);
  });

  it("the public demo pages are static on purpose and import no per-user code", () => {
    const demo = walk(join(ROOT, "app/demo")).map(rel).filter(isEntry);
    expect(demo.length).toBeGreaterThanOrEqual(5);
    for (const f of demo) {
      const src = read(join(ROOT, f));
      expect(src, f).not.toMatch(/ctxFromSession|@\/lib\/repo\/|@clerk\//);
    }
  });
});
