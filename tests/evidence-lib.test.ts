import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as lib from "../scripts/evidence/lib.mjs";

/** P3.12 evidence tooling: the pure helpers, and the guards that keep a live session out of git. */
describe("percentile and summarize", () => {
  it("nearest rank, ignores non-finite values, NaN for nothing", () => {
    const v = [5, 1, 3, 2, 4];
    expect(lib.percentile(v, 0)).toBe(1);
    expect(lib.percentile(v, 50)).toBe(3);
    expect(lib.percentile(v, 95)).toBe(5);
    expect(lib.percentile(v, 100)).toBe(5);
    expect(lib.percentile([1, Number.NaN, Infinity, 2], 50)).toBe(1);
    expect(lib.percentile([], 50)).toBeNaN();
  });
  it("does not reorder or mutate its input", () => {
    const v = [3, 1, 2];
    lib.percentile(v, 50);
    expect(v).toEqual([3, 1, 2]);
  });
  it("20 values: p95 is the 19th, the share under the limit is exact", () => {
    const v = Array.from({ length: 20 }, (_, i) => (i + 1) * 100); // 100..2000
    const s = lib.summarize(v, 1000);
    expect(s).toMatchObject({ n: 20, min: 100, median: 1000, p95: 1900, max: 2000 });
    expect(s.underLimit).toBe(9 / 20); // 100..900 are strictly under 1000
  });
  it("an empty list does not throw", () => {
    const s = lib.summarize([], 3000);
    expect(s.n).toBe(0);
    expect(s.median).toBeNaN();
    expect(s.underLimit).toBeNaN();
  });
});

describe("parseArgs", () => {
  const spec = { project: "uuid", n: "int", "public-only": "flag", name: "string" };
  const ID = "7499d3ac-8750-443b-b671-65ba68e742d7";
  it("reads values and flags", () => {
    expect(lib.parseArgs(["--project", ID.toUpperCase(), "--n", "30", "--public-only"], spec)).toEqual({ project: ID, n: 30, "public-only": true });
  });
  it("rejects what it does not know, bad numbers, bad ids and missing values", () => {
    for (const argv of [["--nope"], ["x"], ["--n", "abc"], ["--n", "-1"], ["--n"], ["--n", "--project"], ["--project", "not-a-uuid"], ["--n", "1234567"]]) {
      expect(() => lib.parseArgs(argv, spec), argv.join(" ")).toThrow(lib.UsageError);
    }
  });
});

describe("baseUrl, isNoise, formatTable", () => {
  it("defaults to localhost:3000, strips trailing slashes and refuses garbage", () => {
    expect(lib.baseUrl({})).toBe("http://localhost:3000");
    expect(lib.baseUrl({ BASE_URL: "https://x.vercel.app//" })).toBe("https://x.vercel.app");
    expect(() => lib.baseUrl({ BASE_URL: "not a url" })).toThrow();
  });
  it("filters Clerk dev-key and extension noise only", () => {
    expect(lib.isNoise("Clerk: Clerk has been loaded with development keys")).toBe(true);
    expect(lib.isNoise("The resource was preloaded using link preload but not used")).toBe(true);
    expect(lib.isNoise("TypeError: x is not a function")).toBe(false);
  });
  it("aligns columns", () => {
    const t = lib.formatTable([{ a: "1", b: "long value" }, { a: "22", b: "x" }], ["a", "b"]).split("\n");
    expect(t).toHaveLength(4);
    expect(new Set(t.map((l) => l.trimEnd().length > 0)).size).toBe(1);
    expect(t[0]!.indexOf("b")).toBe(t[2]!.indexOf("long value"));
  });
});

describe("the evidence tooling can never put a session in git", () => {
  const ignore = readFileSync(".gitignore", "utf8").split(/\r?\n/);
  it(".gitignore covers the saved sign-in and the measurement output", () => {
    expect(ignore).toContain("/.auth/");
    expect(ignore).toContain("/evidence/");
  });
  it("the ignore rules are anchored to the repository root, so scripts/evidence/ itself stays tracked", () => {
    expect(ignore).not.toContain("evidence/");
    expect(ignore).not.toContain(".auth/");
  });
  it("the saved sign-in file is where the helper says and inside .auth/", () => {
    expect(lib.AUTH_FILE.replace(/\\/g, "/")).toMatch(/\/\.auth\/state\.json$/);
    expect(lib.OUT_DIR.replace(/\\/g, "/")).toMatch(/\/evidence$/);
  });
  it("no script prints the API key or reads a .env file", () => {
    for (const f of readdirSync("scripts/evidence").filter((n) => n.endsWith(".mjs"))) {
      const src = readFileSync(`scripts/evidence/${f}`, "utf8");
      expect(src, f).not.toMatch(/console\.(log|error)\([^)]*\bkey\b/);
      expect(src, f).not.toMatch(/readFileSync\([^)]*\.env/);
      expect(src, f).not.toMatch(/process\.env\.(DATABASE_URL|MIGRATION_DATABASE_URL|CLERK_SECRET_KEY|CRON_SECRET)/);
    }
  });
  it("package.json exposes the four commands", () => {
    const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts;
    for (const n of ["auth", "lag", "lcp", "shots"]) expect(scripts[`evidence:${n}`]).toBe(`node scripts/evidence/${{ auth: "auth-save", lag: "live-lag", lcp: "lcp", shots: "shots" }[n]}.mjs`);
  });
  it("Playwright is pinned exactly (no range) and is a devDependency only", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(pkg.devDependencies["@playwright/test"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.dependencies["@playwright/test"]).toBeUndefined();
  });
});

describe("tap targets (P3.12 shots finding)", () => {
  it("no dashboard link drops its minimum height to 0 on wide screens (WCAG 2.5.8: 24 px)", () => {
    const files = ["components/dashboard/project-frame.tsx", "components/dashboard/threads-view.tsx", "components/dashboard/thread-detail-view.tsx"];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toContain("sm:min-h-0");
      expect(src, f).toContain("sm:min-h-6");
    }
  });
});
