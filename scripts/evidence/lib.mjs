// Shared helpers of the P3.12 evidence scripts (auth-save, live-lag, lcp, shots). Pure functions are unit-tested in
// tests/evidence-lib.test.ts; nothing here reads the environment except baseUrl().
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export const AUTH_FILE = resolve(".auth/state.json"); // session cookies of the signed-in browser: gitignored, delete when done
export const OUT_DIR = resolve("evidence"); // measurement output: gitignored

/** The three layouts of the exit criteria. */
export const VIEWPORTS = [
  { name: "375", width: 375, height: 812 },
  { name: "768", width: 768, height: 1024 },
  { name: "1280", width: 1280, height: 800 },
];

export class UsageError extends Error {}

/** `--name value` and `--flag`; everything else is a usage error. `spec` lists the allowed names with a type. */
export function parseArgs(argv, spec) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new UsageError(`unexpected argument: ${a}`);
    const name = a.slice(2);
    const kind = spec[name];
    if (!kind) throw new UsageError(`unknown option: ${a}`);
    if (kind === "flag") {
      out[name] = true;
      continue;
    }
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`${a} needs a value`);
    if (kind === "int") {
      if (!/^\d{1,6}$/.test(v)) throw new UsageError(`${a} needs a whole number, got: ${v}`);
      out[name] = Number(v);
    } else if (kind === "uuid") {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) throw new UsageError(`${a} needs a project UUID, got: ${v}`);
      out[name] = v.toLowerCase();
    } else {
      out[name] = v;
    }
  }
  return out;
}

/** Nearest-rank percentile of a list of numbers (p in 0..100). NaN for an empty list. */
export function percentile(values, p) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return Number.NaN;
  const rank = Math.max(1, Math.ceil((p / 100) * v.length));
  return v[Math.min(rank, v.length) - 1];
}

/** n, min, median, p95, max, and the share of values strictly under `limit` (when given). Values in the same unit as the input. */
export function summarize(values, limit) {
  const v = values.filter((x) => Number.isFinite(x));
  const r = (x) => (Number.isFinite(x) ? Math.round(x) : x);
  return {
    n: v.length,
    min: r(percentile(v, 0)),
    median: r(percentile(v, 50)),
    p95: r(percentile(v, 95)),
    max: r(percentile(v, 100)),
    ...(limit === undefined ? {} : { underLimit: v.length === 0 ? Number.NaN : v.filter((x) => x < limit).length / v.length }),
  };
}

/** @param {Record<string, string | undefined>} [env] */
export const baseUrl = (env = process.env) => {
  const raw = (env.BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  new URL(raw); // throws on garbage
  return raw;
};

export function requireAuthFile() {
  if (!existsSync(AUTH_FILE)) {
    throw new UsageError("No saved sign-in. Run: npm run evidence:auth   (it opens a browser once; sign in there)");
  }
  return AUTH_FILE;
}

/** Console messages that are Clerk dev-key or browser-extension noise, not application errors (see docs/PHASES.md P1.2 notes). */
export function isNoise(text) {
  return /clerk|development keys|preloaded using link preload|chrome-extension|favicon/i.test(text);
}

/** Options for chromium.launch(). CHROME_PATH (optional) points at an installed Chrome or Chromium instead of Playwright's own download. */
export function launchOptions(headless, env = process.env) {
  return { headless, ...(env.CHROME_PATH ? { executablePath: env.CHROME_PATH } : {}) };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

export function formatTable(rows, columns) {
  const cell = (r, c) => String(r[c] ?? "");
  const width = columns.map((c) => Math.max(c.length, ...rows.map((r) => cell(r, c).length)));
  const line = (vals) => vals.map((v, i) => v.padEnd(width[i])).join("  ");
  return [line(columns), line(width.map((w) => "-".repeat(w))), ...rows.map((r) => line(columns.map((c) => cell(r, c))))].join("\n");
}
