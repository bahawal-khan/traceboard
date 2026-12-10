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
  const ownJs = [];
  const lcpEls = [];
  let lastScripts = [];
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
      window.__lcpEl = "";
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__lcp = e.startTime;
          const el = e.element;
          window.__lcpEl = el ? `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""} "${(el.textContent || el.getAttribute("alt") || "").trim().replace(/\s+/g, " ").slice(0, 40)}" ${e.size} px2${e.url ? " img" : ""}` : "(removed)";
        }
      }).observe({ type: "largest-contentful-paint", buffered: true });
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 170, downloadThroughput: (9 * 1024 * 1024) / 8, uploadThroughput: (1.5 * 1024 * 1024) / 8 });
    let jsBytes = 0;
    const scripts = [];
    const pending = [];
    page.on("requestfinished", (req) => {
      if (req.resourceType() !== "script") return;
      pending.push(
        req
          .sizes()
          .then((sz) => {
            const bytes = sz.responseBodySize + sz.responseHeadersSize;
            jsBytes += bytes;
            const u = new URL(req.url());
            scripts.push({ host: u.host, path: u.pathname.length > 60 ? u.pathname.slice(0, 57) + "..." : u.pathname, bytes });
          })
          .catch(() => undefined),
      );
    });
    await page.goto(base + p.path, { waitUntil: "load", timeout: 120_000 });
    await sleep(2500); // LCP is final only after the page settles
    await Promise.all(pending);
    const m = await page.evaluate(() => ({
      lcp: window.__lcp,
      lcpEl: window.__lcpEl,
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
    lastScripts = scripts;
    lcpEls.push(m.lcpEl);
    ownJs.push(scripts.filter((x) => x.host === new URL(base).host).reduce((a, x) => a + x.bytes, 0) / 1024);
    process.stdout.write(`\r${p.name}: run ${run}/${RUNS}   `);
  }
  process.stdout.write("\n");
  const topScripts = [...lastScripts].sort((a, b) => b.bytes - a.bytes).slice(0, 6).map((x) => `${(x.bytes / 1024).toFixed(0).padStart(4)} KB  ${x.host}${x.path}`);
  results.push({ page: p.name, lcp: summarize(lcp), ttfb: summarize(ttfb), js: summarize(js), ownJs: summarize(ownJs), lcpRaw: lcp.map(Math.round), ttfbRaw: ttfb.map(Math.round), lcpElement: [...new Set(lcpEls)], topScripts, scriptCount: lastScripts.length });
}
await browser.close();

const rows = results.map((r) => ({
  page: r.page,
  "LCP median": r.lcp.median,
  "LCP p75": Math.round(percentile(r.lcpRaw, 75)),
  "LCP max": r.lcp.max,
  "TTFB med": r.ttfb.median,
  "TTFB p95": r.ttfb.p95,
  "JS KB all": r.js.median,
  "JS KB own": r.ownJs.median,
  verdict: r.lcp.median < BUDGET.lcpMs && r.ttfb.p95 < BUDGET.ttfbMs && r.ownJs.median < BUDGET.jsKb ? "within budget" : "OVER budget",
}));
console.log(`\nTarget: ${base}, project ${args.project}, ${RUNS} cold runs per page, phone emulation (CPU 4x, 9 Mbit/s, 170 ms RTT)\n`);
console.log(formatTable(rows, ["page", "LCP median", "LCP p75", "LCP max", "TTFB med", "TTFB p95", "JS KB all", "JS KB own", "verdict"]));
for (const r of results) {
  console.log(`\n${r.page}: ${r.scriptCount} scripts in the last run; every LCP (ms): ${r.lcpRaw.join(" ")}; every TTFB (ms): ${r.ttfbRaw.join(" ")}`);
  console.log(`  LCP element: ${r.lcpElement.join(" | ")}`);
  console.log(`  biggest scripts (compressed):\n    ${r.topScripts.join("\n    ")}`);
}
console.log(`\nBudgets: LCP < ${BUDGET.lcpMs} ms, TTFB p95 < ${BUDGET.ttfbMs} ms, our own JS (same origin) < ${BUDGET.jsKb} KB compressed; "JS KB all" adds third parties such as Clerk and is informational. Times in ms.`);

mkdirSync(OUT_DIR, { recursive: true });
const file = `${OUT_DIR}/lcp-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
writeFileSync(file, JSON.stringify({ base, project: args.project, runs: RUNS, budget: BUDGET, results }, null, 2));
console.log(`Written: ${file}`);
process.exit(rows.every((r) => r.verdict === "within budget") ? 0 : 1);
