#!/usr/bin/env node
// P3.12 live-lag measurement: how long from "an event is sent" until the Overview's live banner shows it.
//
//   export LLM_MONITOR_API_KEY=lm_...      # a key of THE SAME project (never paste it anywhere)
//   npm run evidence:lag -- --project <uuid> [--n 30]            BASE_URL defaults to http://localhost:3000
//
// Uses a throwaway PROJECT: it sends N small real events (name "lag-probe-i"), so they appear in that project and count against its
// daily quota (1,900). Needs the sign-in saved by `npm run evidence:auth`.
// What is measured, per event: t0 = just before the POST to /api/ingest, seen = the moment the banner text changes in the page
// (a MutationObserver inside the page, so the browser's own scheduling is not in the number). lag = seen - t0, so it INCLUDES the
// ingest round trip. The gap between events is random (1.7 to 4.3 s) so the poll phase is sampled evenly; a mouse move before each
// event keeps the poller from its idle stop.
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { chromium } from "@playwright/test";
import { OUT_DIR, UsageError, baseUrl, fail, formatTable, launchOptions, parseArgs, requireAuthFile, sleep, summarize } from "./lib.mjs";

let args;
try {
  args = parseArgs(process.argv.slice(2), { project: "uuid", n: "int" });
  if (!args.project) throw new UsageError("--project <uuid> is required");
} catch (e) {
  if (e instanceof UsageError) fail(`${e.message}\nusage: LLM_MONITOR_API_KEY=lm_... npm run evidence:lag -- --project <uuid> [--n 30]`, 2);
  throw e;
}
const N = Math.min(args.n ?? 30, 100);
const key = process.env.LLM_MONITOR_API_KEY;
if (!key || !/^lm_[A-Za-z0-9_-]{20,}$/.test(key)) fail("Set LLM_MONITOR_API_KEY to an API key of that project (export it in the shell; do not paste it into chat).", 2);
const base = baseUrl();
let auth;
try {
  auth = requireAuthFile();
} catch (e) {
  fail(e.message, 2);
}

const browser = await chromium.launch(launchOptions(true));
const context = await browser.newContext({ storageState: auth, viewport: { width: 1280, height: 800 } });
const page = await context.newPage();

const firstLive = page.waitForResponse((r) => /\/api\/dashboard\/projects\/[^/]+\/live/.test(r.url()) && r.status() === 200, { timeout: 60_000 });
await page.goto(`${base}/dashboard/projects/${args.project}`, { waitUntil: "load" });
try {
  await firstLive;
} catch {
  await browser.close();
  fail("The live poller never made its first request. Is the project id right, and is the saved sign-in still valid (npm run evidence:auth)?");
}
await sleep(2500); // let the baseline settle past the server's 1 s settle lag
const bannerExists = await page.evaluate(() => document.querySelector("[data-live-banner]") !== null);
if (!bannerExists) {
  await browser.close();
  fail("No [data-live-banner] element on the page: this page does not mount the live updates.");
}

const lags = [];
const posts = [];
const misses = [];
for (let i = 1; i <= N; i++) {
  await sleep(1700 + Math.random() * 2600);
  await page.mouse.move(100 + (i % 7) * 20, 200 + (i % 5) * 20); // an interaction: the poller must not reach its idle stop
  await page.evaluate(() => {
    const el = document.querySelector("[data-live-banner]");
    const prev = el.textContent;
    window.__lagSeen = new Promise((resolve) => {
      const mo = new MutationObserver(() => {
        if (el.textContent !== prev) {
          mo.disconnect();
          resolve(performance.timeOrigin + performance.now());
        }
      });
      mo.observe(el, { childList: true, subtree: true, characterData: true });
    });
  });
  const t0 = Date.now();
  let status = 0;
  try {
    const res = await fetch(`${base}/api/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ events: [{ event_id: randomUUID(), ts: new Date().toISOString(), name: `lag-probe-${i}`, kind: "llm", model: "lag-probe", status: "ok" }] }),
    });
    status = res.status;
    await res.arrayBuffer();
  } catch {
    status = 0;
  }
  const t1 = Date.now();
  if (status !== 202) {
    misses.push(`event ${i}: ingest answered ${status}`);
    continue;
  }
  const seen = await page.evaluate(() => Promise.race([window.__lagSeen, new Promise((r) => setTimeout(() => r(null), 20_000))]));
  if (seen === null) {
    misses.push(`event ${i}: the banner did not change within 20 s`);
    continue;
  }
  lags.push(seen - t0);
  posts.push(t1 - t0);
  process.stdout.write(`\r${lags.length}/${N} measured`);
}
process.stdout.write("\n");
await browser.close();

const LIMIT = 3000;
const lag = summarize(lags, LIMIT);
const post = summarize(posts);
const rows = [
  { what: "event sent -> banner changed (ms)", n: lag.n, min: lag.min, median: lag.median, p95: lag.p95, max: lag.max },
  { what: "ingest round trip alone (ms)", n: post.n, min: post.min, median: post.median, p95: post.p95, max: post.max },
];
console.log(`\nTarget: base ${base}, project ${args.project}\n`);
console.log(formatTable(rows, ["what", "n", "min", "median", "p95", "max"]));
console.log(`\nunder 3000 ms: ${(lag.underLimit * 100).toFixed(0)} % of ${lag.n} events (exit criterion: p95 < 3000 ms)`);
if (misses.length) console.log(`\nNot measured:\n  ${misses.join("\n  ")}`);

mkdirSync(OUT_DIR, { recursive: true });
const file = `${OUT_DIR}/live-lag-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
writeFileSync(file, JSON.stringify({ base, project: args.project, n: N, lagMs: lags.map(Math.round), ingestMs: posts.map(Math.round), summary: { lag, post }, misses }, null, 2));
console.log(`\nWritten: ${file}`);
process.exit(lags.length >= Math.ceil(N * 0.8) && lag.p95 < LIMIT ? 0 : 1);
