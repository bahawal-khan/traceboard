#!/usr/bin/env node
// Saves ONE signed-in browser state for the other evidence scripts.
//
//   npm run evidence:auth                      (BASE_URL defaults to http://localhost:3000; the server must be running)
//
// Opens a visible Chromium on /sign-in. Sign in yourself (the script never sees or types a password). When you land on /dashboard
// the cookies are written to .auth/state.json (mode 600, gitignored). Delete that file when you are done: it IS your session.
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { chromium } from "@playwright/test";
import { AUTH_FILE, baseUrl, fail, launchOptions } from "./lib.mjs";

const base = baseUrl();
mkdirSync(dirname(AUTH_FILE), { recursive: true });
let browser;
try {
  browser = await chromium.launch(launchOptions(false));
} catch (e) {
  fail(`Cannot open a visible browser: ${String(e?.message ?? e).split("\n")[0]}\nIn WSL this needs WSLg (Windows 11) or an X server. See docs/PHASES.md P3.12 for the alternative.`, 2);
}
const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
const page = await context.newPage();
await page.goto(`${base}/sign-in`);
console.log("Sign in in the browser window. Waiting up to 10 minutes for /dashboard ...");
try {
  await page.waitForURL(/\/dashboard/, { timeout: 10 * 60_000 });
} catch {
  await browser.close();
  fail("Timed out waiting for the dashboard.", 1);
}
await page.waitForLoadState("load");
await context.storageState({ path: AUTH_FILE });
chmodSync(AUTH_FILE, 0o600);
await browser.close();
console.log(`Saved ${AUTH_FILE}\nThis file is a live session. It is gitignored; delete it when the measurements are done.`);
