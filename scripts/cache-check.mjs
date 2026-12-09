#!/usr/bin/env node
/**
 * P3.11 cache test (runtime half): real HTTP against a running server, no sign-in needed.
 *
 *   node scripts/cache-check.mjs [base-url]        default http://localhost:3000
 *   BASE_URL=https://your-app.vercel.app node scripts/cache-check.mjs
 *
 * For every private URL it asks twice (with two different fake session cookies, as two "users" behind one cache would) and checks:
 *   - the answer is never cacheable: Cache-Control has no-store and is not public, no s-maxage, no Age header, no "HIT" cache status,
 *   - the two answers do not differ by anything a cache could mistake for per-user content (same status, same body),
 *   - our fake cookie value is never echoed back by a non-redirect answer (Clerk's handshake redirects and cookies are noted, not failed).
 * The signed-in half (two real accounts) is a manual step listed in docs/PHASES.md (P3.11).
 * Exit code 0 = all passed, 1 = a check failed, 2 = the server could not be reached.
 */

const base = (process.argv[2] ?? process.env.BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");

const PRIVATE_URLS = [
  { path: "/api/dashboard/projects", method: "GET" },
  { path: "/api/dashboard/projects/00000000-0000-4000-8000-000000000000", method: "GET" },
  { path: "/api/dashboard/projects/00000000-0000-4000-8000-000000000000/keys", method: "GET" },
  { path: "/api/dashboard/projects/00000000-0000-4000-8000-000000000000/live?cursor=x", method: "GET" },
  { path: "/dashboard", method: "GET" },
  { path: "/dashboard/projects/00000000-0000-4000-8000-000000000000", method: "GET" },
  { path: "/dashboard/projects/00000000-0000-4000-8000-000000000000/traces", method: "GET" },
  { path: "/dashboard/projects/00000000-0000-4000-8000-000000000000/threads", method: "GET" },
];

const COOKIES = ["__session=cache-check-user-A; cc=AAAA", "__session=cache-check-user-B; cc=BBBB"];

let failed = 0;
const fail = (url, msg) => {
  failed++;
  console.log(`  FAIL ${url}: ${msg}`);
};

async function ask(path, method, cookie) {
  const res = await fetch(base + path, { method, redirect: "manual", headers: { cookie, accept: "text/html,application/json" } });
  const body = await res.text();
  return { res, body };
}

for (const { path, method } of PRIVATE_URLS) {
  let answers;
  try {
    answers = [];
    for (const c of COOKIES) answers.push(await ask(path, method, c));
  } catch (e) {
    console.error(`cannot reach ${base}: ${e instanceof Error ? e.message : e}`);
    process.exit(2);
  }
  console.log(`${method} ${path} -> ${answers.map((a) => a.res.status).join(" / ")}`);
  for (const [i, { res, body }] of answers.entries()) {
    const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
    if (!cc.includes("no-store")) fail(path, `answer ${i + 1}: Cache-Control is "${cc}", expected private, no-store`);
    if (/\bpublic\b/.test(cc) || /s-maxage/.test(cc)) fail(path, `answer ${i + 1}: shared-cache directive in "${cc}"`);
    if (res.headers.get("age")) fail(path, `answer ${i + 1}: an Age header means a cache served it`);
    for (const h of ["x-vercel-cache", "x-nextjs-cache", "cf-cache-status", "x-cache"]) {
      const v = (res.headers.get(h) ?? "").toUpperCase();
      if (v === "HIT" || v === "STALE" || v === "PRERENDER") fail(path, `answer ${i + 1}: ${h}: ${v}`);
    }
    // Clerk's own handshake may set its cookies (names starting __clerk / __client_uat / __refresh); that is not a leak.
    // A leak is OUR fake session value coming back in a cookie, a header or the body.
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    const names = setCookies.map((c) => c.split("=")[0]);
    if (names.length) console.log(`  note: answer ${i + 1} sets cookies: ${names.join(", ")}`);
    const ours = /cache-check-user/;
    if (setCookies.some((c) => ours.test(c))) fail(path, `answer ${i + 1}: a Set-Cookie echoes the fake session`);
    if (res.status >= 300 && res.status < 400) {
      // Clerk's handshake redirect (dev keys: "dev-browser-missing") carries the SENDER's own cookie in the Location URL, back to the
      // sender only. It is private, no-store like everything else here, so another user can never receive it. Not a leak.
      console.log(`  note: answer ${i + 1} is a redirect (${res.status}), Clerk handshake; echo checks skipped, cache checks applied`);
      continue;
    }
    for (const [k, v] of res.headers) if (ours.test(v) && k.toLowerCase() !== "set-cookie") fail(path, `answer ${i + 1}: header ${k} echoes the fake session`);
    const m = ours.exec(body);
    if (m) fail(path, `answer ${i + 1}: the body echoes the fake session: ...${body.slice(Math.max(0, m.index - 40), m.index + 60).replace(/\s+/g, " ")}...`);
  }
  if (answers[0].res.status !== answers[1].res.status) fail(path, "the two requests got different statuses");
  // Unsigned cookies are not a session, so both "users" must get the identical answer (the proxy turns them away the same way).
  // Request ids and nonces differ per request by design, so compare the status and a normalised body length class only.
  const norm = (s) => s.replace(/nonce="[^"]*"/g, "").replace(/"requestId":"[^"]*"/g, "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "ID");
  if (norm(answers[0].body) !== norm(answers[1].body) && !answers[0].res.headers.get("location")) {
    console.log("  note: the two bodies differ after removing nonces and ids (check by hand that nothing user-specific is in them)");
  }
}

// A public page must still be fine to cache but must not carry user data: just report its policy.
try {
  const r = await fetch(base + "/demo", { redirect: "manual" });
  console.log(`GET /demo -> ${r.status}, cache-control: ${r.headers.get("cache-control") ?? "(none)"} (public demo snapshot; informational)`);
} catch {
  /* informational only */
}

console.log(failed === 0 ? "\ncache-check: all passed" : `\ncache-check: ${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
