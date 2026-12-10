#!/usr/bin/env node
// P3.12 screenshots and layout checks at 375, 768 and 1280 px, light and dark, for every public and signed-in page.
//
//   npm run evidence:shots -- --project <uuid>        (BASE_URL defaults to http://localhost:3000; --public-only skips sign-in pages)
//
// Writes evidence/screenshots/<page>__<width>__<light|dark>.png and report.json, and CHECKS (it does not judge looks, you do):
//   - horizontal overflow (the page is wider than the viewport), and the widest offending elements,
//   - tap targets under 24x24 CSS px (WCAG 2.2 minimum) among links, buttons and inputs that are visible,
//   - console errors and failed requests (Clerk dev-key and extension noise filtered out),
//   - an HTTP status of 400 or more for the page itself.
// Exit code 1 when any check fails. The detail pages (one trace, one thread) are found by following the first link of the lists.
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { OUT_DIR, UsageError, VIEWPORTS, baseUrl, fail, formatTable, isNoise, launchOptions, parseArgs, requireAuthFile, sleep } from "./lib.mjs";

let args;
try {
  args = parseArgs(process.argv.slice(2), { project: "uuid", "public-only": "flag" });
  if (!args["public-only"] && !args.project) throw new UsageError("--project <uuid> is required (or --public-only)");
} catch (e) {
  if (e instanceof UsageError) fail(`${e.message}\nusage: npm run evidence:shots -- --project <uuid> | --public-only`, 2);
  throw e;
}
const base = baseUrl();
const PUBLIC = [
  { name: "home", path: "/" },
  { name: "demo-overview", path: "/demo" },
  { name: "demo-traces", path: "/demo/traces" },
  { name: "demo-threads", path: "/demo/threads" },
];
let auth = null;
if (!args["public-only"]) {
  try {
    auth = requireAuthFile();
  } catch (e) {
    fail(e.message, 2);
  }
}
const SHOTS_DIR = `${OUT_DIR}/screenshots`;
mkdirSync(SHOTS_DIR, { recursive: true });
const browser = await chromium.launch(launchOptions(true));

/** First link of a list page that points at a detail page (a trace or a thread), or null. */
async function firstDetailPath(listPath, hrefPart) {
  const context = await browser.newContext({ storageState: auth, viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const t0 = Date.now();
  await page.goto(base + listPath, { waitUntil: "load", timeout: 120_000 }); // same patience as the main loop: a slow link to the database must not stop the run
  console.log(`  ${listPath} loaded in ${Date.now() - t0} ms (looking for a detail link)`);
  await sleep(800);
  // The list's own links carry a query (?range=...): keep only the path, and skip the list itself and its pager links.
  const href = await page.evaluate((part) => {
    const paths = [...document.querySelectorAll("a[href]")].map((a) => (a.getAttribute("href") ?? "").split("?")[0]);
    return paths.find((h) => h.includes(part) && !h.endsWith(part.replace(/\/$/, ""))) ?? null;
  }, hrefPart);
  await context.close();
  return href;
}

const pages = [...PUBLIC];
const notes = [];
if (auth) {
  const p = `/dashboard/projects/${args.project}`;
  pages.push({ name: "projects", path: "/dashboard", auth: true }, { name: "overview", path: p, auth: true }, { name: "traces", path: `${p}/traces`, auth: true }, { name: "threads", path: `${p}/threads`, auth: true }, { name: "keys", path: `${p}/keys`, auth: true });
  const trace = await firstDetailPath(`${p}/traces`, "/traces/");
  const thread = await firstDetailPath(`${p}/threads`, "/threads/");
  if (trace) pages.push({ name: "trace-detail", path: trace, auth: true });
  else notes.push("no trace link found on the traces list: the trace detail page was NOT checked (seed or send some events)");
  if (thread) pages.push({ name: "thread-detail", path: thread, auth: true });
  else notes.push("no thread link found on the threads list: the thread detail page was NOT checked");
}

const results = [];
for (const pg of pages) {
  for (const vp of VIEWPORTS) {
    for (const scheme of ["light", "dark"]) {
      const context = await browser.newContext({
        storageState: pg.auth ? auth : undefined,
        viewport: { width: vp.width, height: vp.height },
        isMobile: vp.width < 600,
        hasTouch: vp.width < 600,
        deviceScaleFactor: vp.width < 600 ? 2 : 1,
      });
      await context.addInitScript((t) => {
        try {
          localStorage.setItem("theme", t);
        } catch {
          /* storage blocked: the page then follows the system setting */
        }
      }, scheme);
      const page = await context.newPage();
      const problems = [];
      page.on("console", (m) => {
        if (m.type() === "error" && !isNoise(m.text())) problems.push(`console error: ${m.text().slice(0, 160)}`);
      });
      page.on("pageerror", (e) => problems.push(`page error: ${String(e.message).slice(0, 160)}`));
      page.on("response", (r) => {
        if (r.status() >= 500 && !isNoise(r.url())) problems.push(`HTTP ${r.status()} for ${new URL(r.url()).pathname}`);
      });
      const res = await page.goto(base + pg.path, { waitUntil: "load", timeout: 120_000 });
      await sleep(1200);
      if (res && res.status() >= 400) problems.push(`the page answered ${res.status()}`);
      const m = await page.evaluate((vw) => {
        const de = document.documentElement;
        const overflow = de.scrollWidth - vw;
        const wide = [...document.querySelectorAll("body *")]
          // wider than the viewport, or holding content wider than its own box (an unbroken string, a table)
          .filter((el) => getComputedStyle(el).position !== "fixed" && (el.getBoundingClientRect().right > vw + 1 || el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === "visible" && el.clientWidth > 0))
          .slice(0, 3)
          .map((el) => `${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? "." + el.className.split(/\s+/)[0] : ""}`);
        const small = [...document.querySelectorAll("a[href], button, input, select, textarea, [role=button]")]
          .map((el) => ({ el, r: el.getBoundingClientRect(), cs: getComputedStyle(el) }))
          .filter(({ r, cs }) => r.width > 2 && r.height > 2 && cs.visibility !== "hidden" && cs.display !== "none" && (r.width < 24 || r.height < 24)) // 1x1 = visually hidden control (its label is the target)
          .filter(({ el }) => !(el.tagName === "A" && el.closest("p, li, span, td") && el.textContent.trim().length > 0 && getComputedStyle(el).display === "inline")) // inline text links are exempt (WCAG 2.5.8)
          .slice(0, 5)
          .map(({ el, r }) => `${el.tagName.toLowerCase()} ${Math.round(r.width)}x${Math.round(r.height)} "${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 24)}"`);
        return { overflow, wide, small, theme: de.classList.contains("dark") ? "dark" : "light" };
      }, vp.width);
      if (m.overflow > 1) problems.push(`horizontal overflow ${m.overflow}px (${m.wide.join(", ") || "no single culprit found"})`);
      if (m.small.length) problems.push(`tap targets under 24x24: ${m.small.join("; ")}`);
      if (m.theme !== scheme) problems.push(`asked for ${scheme} but the page is ${m.theme}`);
      await page.screenshot({ path: `${SHOTS_DIR}/${pg.name}__${vp.name}__${scheme}.png`, fullPage: true });
      await context.close();
      results.push({ page: pg.name, width: vp.name, scheme, status: problems.length ? "CHECK" : "ok", problems });
      process.stdout.write(`\r${results.length} views checked   `);
    }
  }
}
process.stdout.write("\n");
await browser.close();

const bad = results.filter((r) => r.problems.length);
console.log(`\n${results.length} views (${pages.length} pages x ${VIEWPORTS.length} widths x 2 themes) against ${base}\n`);
console.log(formatTable(results.map((r) => ({ page: r.page, width: r.width, theme: r.scheme, result: r.status, first: r.problems[0]?.slice(0, 90) ?? "" })), ["page", "width", "theme", "result", "first"]));
for (const n of notes) console.log(`\nNOTE: ${n}`);
if (bad.length) {
  console.log("\nAll problems:");
  for (const r of bad) for (const p of r.problems) console.log(`  ${r.page} ${r.width}px ${r.scheme}: ${p}`);
}
writeFileSync(`${SHOTS_DIR}/report.json`, JSON.stringify({ base, results, notes }, null, 2));
console.log(`\nScreenshots and report.json: ${SHOTS_DIR}`);
process.exit(bad.length ? 1 : 0);
