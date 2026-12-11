import { runInNewContext } from "node:vm";
import { redactText } from "@/lib/ingest/redact";
import { REGEX_LIMITS, codeConfig, type CodeConfig } from "./config";
import type { EvalTarget, ScoreResult } from "./types";

/**
 * Code evaluators: cheap, deterministic, no network. Convention for every evaluator: value 1 = good / pass, 0 = bad / fail
 * (`efficiency` and `contains` etc. may return anything in 0..1). Cost is always 0.
 */
const NO_COST = { costMicro: 0 } as const;
const fail = (error: NonNullable<ScoreResult["error"]>): ScoreResult => ({ value: null, error, ...NO_COST });
const pass = (ok: boolean, reason: string): ScoreResult => ({ value: ok ? 1 : 0, label: ok ? "pass" : "fail", reason, ...NO_COST });

const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v));

/**
 * A user-written regex can backtrack forever and would block the whole function. It runs in a separate VM context with a
 * hard timeout (the watchdog interrupts the regex engine), on bounded input. Returns null when it timed out.
 */
export function safeRegexTest(pattern: string, flags: string, input: string): boolean | null {
  if (pattern.length > REGEX_LIMITS.patternChars || input.length > REGEX_LIMITS.textChars) return null;
  let re: RegExp;
  try {
    re = new RegExp(pattern, flags);
  } catch {
    return null;
  }
  try {
    return runInNewContext("re.test(s)", { re, s: input }, { timeout: REGEX_LIMITS.timeoutMs }) as boolean;
  } catch {
    return null;
  }
}

type Schema = Record<string, unknown>;

/**
 * Validates a value against a small JSON Schema subset: type, enum, required, properties, additionalProperties:false, items,
 * minimum, maximum, minLength, maxLength, minItems, maxItems. Anything else in the schema is ignored (documented).
 * Returns a short path-like reason for the first violation, or null when valid.
 */
export function validateSchema(value: unknown, schema: Schema, path = "$", depth = 0): string | null {
  if (depth > 16) return `${path}: too deep`;
  const type = schema.type;
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" && Number.isInteger(value) ? "integer" : typeof value;
  if (typeof type === "string") {
    const ok = type === actual || (type === "number" && actual === "integer");
    if (!ok) return `${path}: expected ${type}`;
  } else if (Array.isArray(type)) {
    if (!type.some((t) => t === actual || (t === "number" && actual === "integer"))) return `${path}: wrong type`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) return `${path}: not in enum`;
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${path}: below minimum`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${path}: above maximum`;
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return `${path}: too short`;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return `${path}: too long`;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return `${path}: too few items`;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return `${path}: too many items`;
    const items = schema.items;
    if (items && typeof items === "object" && !Array.isArray(items)) {
      for (let i = 0; i < Math.min(value.length, 1000); i++) {
        const r = validateSchema(value[i], items as Schema, `${path}[${i}]`, depth + 1);
        if (r) return r;
      }
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    if (Array.isArray(schema.required)) {
      for (const k of schema.required) if (typeof k === "string" && !(k in obj)) return `${path}.${k}: required`;
    }
    for (const [k, sub] of Object.entries(props)) {
      if (k in obj && sub && typeof sub === "object") {
        const r = validateSchema(obj[k], sub, `${path}.${k}`, depth + 1);
        if (r) return r;
      }
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(obj)) if (!(k in props)) return `${path}.${k}: not allowed`;
    }
  }
  return null;
}

/** True when every key of `subset` is present in `value` with an equal (deeply, for plain JSON) value. */
export function isSubset(subset: unknown, value: unknown): boolean {
  if (subset !== null && typeof subset === "object" && !Array.isArray(subset)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    return Object.entries(subset as Record<string, unknown>).every(([k, v]) => isSubset(v, (value as Record<string, unknown>)[k]));
  }
  return JSON.stringify(subset) === JSON.stringify(value);
}

/** Longest run of the same (name, args hash) tool call, ignoring calls without a hash. */
function maxRepeat(calls: NonNullable<EvalTarget["toolCalls"]>): number {
  const counts = new Map<string, number>();
  let max = 0;
  for (const c of calls) {
    const key = `${c.name}|${c.argsHash ?? JSON.stringify(c.args ?? null)}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    max = Math.max(max, n);
  }
  return max;
}

const parseJsonOutput = (t: EvalTarget): unknown => {
  if (t.output !== undefined && typeof t.output !== "string") return t.output;
  const s = typeof t.output === "string" ? t.output : t.outputText;
  if (s === undefined) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return Symbol.for("unparsable");
  }
};

export function evaluateCode(config: CodeConfig, target: EvalTarget): ScoreResult {
  const c = codeConfig.parse(config);
  const out = target.outputText ?? (target.output === undefined ? undefined : str(target.output));
  switch (c.type) {
    case "exact": {
      if (out === undefined) return fail("no_output");
      const norm = (s: string) => (c.trim ? s.trim() : s);
      const a = norm(out);
      const b = norm(str(target.expected));
      return pass(c.case_sensitive ? a === b : a.toLowerCase() === b.toLowerCase(), "exact match");
    }
    case "contains": {
      if (out === undefined) return fail("no_output");
      const needle = c.needle ?? str(target.expected);
      if (needle === "") return fail("bad_config");
      const [h, n] = c.case_sensitive ? [out, needle] : [out.toLowerCase(), needle.toLowerCase()];
      return pass(h.includes(n), "contains");
    }
    case "regex": {
      if (out === undefined) return fail("no_output");
      const r = safeRegexTest(c.pattern, c.flags, out);
      return r === null ? fail("bad_config") : pass(r, "regex");
    }
    case "json_schema": {
      const v = parseJsonOutput(target);
      if (v === undefined) return fail("no_output");
      if (typeof v === "symbol") return pass(false, "output is not JSON");
      const reason = validateSchema(v, c.schema);
      return pass(reason === null, reason ?? "valid");
    }
    case "tool_call": {
      const calls = target.toolCalls;
      if (!calls) return fail("no_output");
      const wanted: Array<{ name: string; args?: unknown }> = c.tool
        ? [{ name: c.tool, ...(c.args ? { args: c.args } : {}) }]
        : (((target.expected as { tool_calls?: unknown } | undefined)?.tool_calls as Array<{ name: string; args?: unknown }> | undefined) ?? []);
      if (wanted.length === 0) return fail("bad_config");
      const ok = wanted.every((w) => calls.filter((call) => call.name === w.name && (w.args === undefined || isSubset(w.args, call.args))).length >= c.min_calls);
      return pass(ok, ok ? "expected tool calls found" : "expected tool call missing");
    }
    case "step_count": {
      if (target.steps === undefined) return fail("no_output");
      if (c.mode === "pass") return pass(target.steps <= c.max, `${target.steps} steps, max ${c.max}`);
      const v = target.steps <= c.max ? 1 : c.max / target.steps;
      return { value: Number(v.toFixed(4)), reason: `${target.steps} steps, budget ${c.max}`, ...NO_COST };
    }
    case "loop": {
      if (!target.toolCalls) return fail("no_output");
      const worst = maxRepeat(target.toolCalls);
      return pass(worst <= c.max_repeats, `most repeated tool call: ${worst} times`);
    }
    case "latency": {
      if (target.latencyMs == null) return fail("no_output");
      return pass(target.latencyMs <= c.max_ms, `${target.latencyMs} ms, max ${c.max_ms}`);
    }
    case "cost": {
      if (target.costMicro == null) return fail("no_output");
      return pass(target.costMicro <= Math.round(c.max_usd * 1_000_000), `${target.costMicro} micro-USD, max ${Math.round(c.max_usd * 1_000_000)}`);
    }
    case "pii": {
      if (out === undefined) return fail("no_output");
      const { report } = redactText(out);
      const found = Object.entries(report).filter(([, n]) => n > 0).map(([k]) => k);
      return pass(found.length === 0, found.length === 0 ? "no personal data patterns" : `found: ${found.join(", ")}`);
    }
  }
}
