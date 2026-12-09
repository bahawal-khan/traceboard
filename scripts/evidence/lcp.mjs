#!/usr/bin/env node
// P3.12 LCP, TTFB and JavaScript weight of the signed-in pages, on an emulated mid-range phone over 4G.
//
//   npm run build && npm start &               (measure a PRODUCTION build, never `next dev`)
//   npm run evidence:lcp -- --project <uuid> [--runs 7]        BASE_URL defaults to http://localhost:3000
//
// Emulation (set in the browser through the DevTools protocol, so it applies to localhost too): 412x823 phone, device scale 2.625,
// CPU 4x slower, network 9 Mbit/s down, 1.5 Mbit/s up, 170 ms round trip. A cold browser context for every run (nothing cached).
// Budgets (docs/ARCHITECTURE.md): LCP < 2.0 s, server response (TTFB) p95 < 500 ms, JavaScript < 200 KB compressed per route.
// Against localhost the numbers say how heavy the pages are; for the real network run it again with BASE_URL=<the Vercel URL>.
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { OUT_DIR, UsageError, baseUrl, fail, formatTable, launchOptions, parseArgs, percentile, requireAuthFile, sleep, summarize } from "./lib.mjs";

let args;
try {
  args = parseArgs(process.argv.slice(2), { project: "uuid", runs: "int" });
  if (!args.project) throw new UsageError("--project <uuid> is required");
} catch (e) {
  if (e instanceof UsageError) fail(`${e.message}\nusage: npm run evidence:lcp -- --project <uuid> [--runs 7]`, 2);
  throw e;
}
const RUNS = Math.min(args.runs ?? 7, 25);
const base = baseUrl();
let auth;
try {
  auth = requireAuthFile();
} catch (e) {
  fail(e.message, 2);
}
const PAGES = [
  { name: "overview 7d", path: `/dashboard/projects/${args.project}?range=7d` },
  { name: "traces", path: `/dashboard/projects/${args.project}/traces` },
  { name: "threads", path: `/dashboard/projects/${args.project}/threads` },
  { name: "projects list", path: "/dashboard" },
];
const BUDGET = { lcpMs: 2000, ttfbMs: 500, jsKb: 200 };

const browser = await chromium.launch(launchOptions(true));
const results = [];
for (const p of PAGES) {
  const lcp = [];
  const ttfb = [];
  const js = [];
  for (let run = 1; run <= RUNS; run++) {
    const context = await browser.newContext({
      storageState: auth,
      viewport: { width: 412, height: 823 },
      deviceScaleFactor: 2.625,
      isMobile: true,
      hasTouch: true,
      userAgent: "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36",
    });
    await context.addInitScript(() => {
      window.__lcp = 0;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__lcp = e.startTime;
      }).observe({ type: "largest-contentful-paint", buffered: true });
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 170, downloadThroughput: (9 * 1024 * 1024) / 8, uploadThroughput: (1.5 * 1024 * 1024) / 8 });
    let jsBytes = 0;
    const pending = [];
    page.on("requestfinished", (req) => {
      if (req.resourceType() !== "script") return;
      pending.push(req.sizes().then((s) => void (jsBytes += s.responseBodySize + s.responseHeadersSize)).catch(() => undefined));
    });
    await page.goto(base + p.path, { waitUntil: "load", timeout: 120_000 });
    await sleep(2500); // LCP is final only after the page settles
    await Promise.all(pending);
    const m = await page.evaluate(() => ({
      lcp: window.__lcp,
      ttfb: performance.getEntriesByType("navigation")[0]?.responseStart ?? Number.NaN,
      url: location.pathname,
    }));
    await context.close();
    if (!m.url.startsWith("/dashboard")) {
      await browser.close();
      fail(`${p.name}: ended on ${m.url} (not signed in? run npm run evidence:auth again)`);
    }
    lcp.push(m.lcp);
    ttfb.push(m.ttfb);
    js.push(jsBytes / 1024);
    process.stdout.write(`\r${p.name}: run ${run}/${RUNS}   `);
  }
  process.stdout.write("\n");
  results.push({ page: p.name, lcp: summarize(lcp), ttfb: summarize(ttfb), js: summarize(js), lcpRaw: lcp.map(Math.round) });
}
await browser.close();

const rows = results.map((r) => ({
  page: r.page,
  "LCP median": r.lcp.median,
  "LCP p75": Math.round(percentile(r.lcpRaw, 75)),
  "LCP max": r.lcp.max,
  "TTFB p95": r.ttfb.p95,
  "JS KB (median)": r.js.median,
  verdict: r.lcp.median < BUDGET.lcpMs && r.ttfb.p95 < BUDGET.ttfbMs && r.js.median < BUDGET.jsKb ? "within budget" : "OVER budget",
}));
console.log(`\nTarget: ${base}, project ${args.project}, ${RUNS} cold runs per page, phone emulation (CPU 4x, 9 Mbit/s, 170 ms RTT)\n`);
console.log(formatTable(rows, ["page", "LCP median", "LCP p75", "LCP max", "TTFB p95", "JS KB (median)", "verdict"]));
console.log(`\nBudgets: LCP < ${BUDGET.lcpMs} ms, TTFB p95 < ${BUDGET.ttfbMs} ms, JS < ${BUDGET.jsKb} KB compressed. Times in ms.`);

mkdirSync(OUT_DIR, { recursive: true });
const file = `${OUT_DIR}/lcp-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
writeFileSync(file, JSON.stringify({ base, project: args.project, runs: RUNS, budget: BUDGET, results }, null, 2));
console.log(`Written: ${file}`);
process.exit(rows.every((r) => r.verdict === "within budget") ? 0 : 1);
