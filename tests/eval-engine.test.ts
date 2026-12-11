import { describe, expect, it } from "vitest";
import { evaluateCode, safeRegexTest, validateSchema } from "@/lib/eval/code";
import { codeConfig, evaluatorConfig, judgeConfig, modelFamily } from "@/lib/eval/config";
import { CsvError, csvToItems, parseCsv } from "@/lib/eval/csv";
import { estimateExperiment } from "@/lib/eval/estimate";
import { inSample, likeEscape } from "@/lib/eval/online";
import { judgePricer, mockCost } from "@/lib/eval/pricing";
import { decryptProviderKey, encryptProviderKey, last4 } from "@/lib/eval/provider-secret";
import { DecryptionError } from "@/lib/crypto";
import { buildOnlineTarget } from "@/lib/repo/eval-store";
import { createExperimentInput, setProviderKeyInput } from "@/lib/validation/eval";

describe("code evaluators", () => {
  it("exact, contains, regex", () => {
    expect(evaluateCode({ type: "exact", case_sensitive: true, trim: true }, { kind: "experiment_item", outputText: " 4 ", expected: "4" }).value).toBe(1);
    expect(evaluateCode({ type: "exact", case_sensitive: true, trim: true }, { kind: "experiment_item", outputText: "5", expected: "4" }).value).toBe(0);
    expect(evaluateCode({ type: "contains", case_sensitive: false }, { kind: "experiment_item", outputText: "The answer is PARIS.", expected: "paris" }).value).toBe(1);
    expect(evaluateCode({ type: "regex", pattern: "^\\d+$", flags: "" }, { kind: "experiment_item", outputText: "123" }).value).toBe(1);
  });
  it("no output is an error, not a zero", () => {
    const r = evaluateCode({ type: "exact", case_sensitive: true, trim: true }, { kind: "experiment_item", expected: "x" });
    expect(r.value).toBeNull();
    expect(r.error).toBe("no_output");
  });
  it("a catastrophic regex is cut off by the timeout instead of hanging", () => {
    const t0 = Date.now();
    const r = safeRegexTest("(a+)+$", "", `${"a".repeat(40)}!`);
    expect(r).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1500);
  });
  it("a regex that cannot compile or is too long is refused", () => {
    expect(safeRegexTest("(", "", "x")).toBeNull();
    expect(safeRegexTest("a".repeat(500), "", "x")).toBeNull();
    expect(codeConfig.safeParse({ type: "regex", pattern: "a".repeat(500) }).success).toBe(false);
  });
  it("step count, latency, cost, loops, tool calls", () => {
    expect(evaluateCode({ type: "step_count", max: 5, mode: "pass" }, { kind: "trace", steps: 4 }).value).toBe(1);
    expect(evaluateCode({ type: "step_count", max: 5, mode: "pass" }, { kind: "trace", steps: 9 }).value).toBe(0);
    expect(evaluateCode({ type: "latency", max_ms: 1000 }, { kind: "trace", latencyMs: 400 }).value).toBe(1);
    expect(evaluateCode({ type: "cost", max_usd: 0.01 }, { kind: "trace", costMicro: 20_000 }).value).toBe(0);
    const calls = Array.from({ length: 4 }, () => ({ name: "search", args: { q: "x" } }));
    expect(evaluateCode({ type: "loop", max_repeats: 3 }, { kind: "trace", toolCalls: calls }).value).toBe(0);
    expect(evaluateCode({ type: "tool_call", tool: "search", min_calls: 1 }, { kind: "trace", toolCalls: calls }).value).toBe(1);
  });
  it("a JSON schema check validates a subset", () => {
    const schema = { type: "object", required: ["a"], properties: { a: { type: "integer", minimum: 1 } }, additionalProperties: false };
    expect(validateSchema({ a: 2 }, schema)).toBeNull();
    expect(validateSchema({ a: 0 }, schema)).toMatch(/minimum/);
    expect(validateSchema({ a: 2, b: 1 }, schema)).toMatch(/not allowed/);
    expect(evaluateCode({ type: "json_schema", schema }, { kind: "experiment_item", outputText: '{"a": 3}' }).value).toBe(1);
    expect(evaluateCode({ type: "json_schema", schema }, { kind: "experiment_item", outputText: "not json" }).value).toBe(0);
  });
  it("a PII check fails when the output holds an email", () => {
    expect(evaluateCode({ type: "pii" }, { kind: "trace", outputText: "mail me at a.b@example.com" }).value).toBe(0);
    expect(evaluateCode({ type: "pii" }, { kind: "trace", outputText: "all good" }).value).toBe(1);
  });
});

describe("config validation", () => {
  it("refuses unknown keys, short rubrics and pass_at beyond the scale", () => {
    expect(evaluatorConfig.safeParse({ type: "exact", extra: 1 }).success).toBe(false);
    expect(judgeConfig.safeParse({ type: "llm_judge", rubric: "short", scale: { type: "binary" }, judge: { provider: "mock", model: "m" } }).success).toBe(false);
    expect(judgeConfig.safeParse({ type: "llm_judge", rubric: "A long enough rubric here.", scale: { type: "ordinal", max: 4, pass_at: 5 }, judge: { provider: "mock", model: "m" } }).success).toBe(false);
    expect(judgeConfig.safeParse({ type: "llm_judge", rubric: "A long enough rubric here.", scale: { type: "ordinal", max: 4, pass_at: 3 }, judge: { provider: "openai", model: "gpt-4o-mini" } }).success).toBe(true);
  });
  it("refuses a model name that is not a plain identifier", () => {
    expect(judgeConfig.safeParse({ type: "llm_judge", rubric: "A long enough rubric here.", scale: { type: "binary" }, judge: { provider: "openai", model: "gpt-4o; rm -rf" } }).success).toBe(false);
  });
  it("knows model families for the self-preference warning", () => {
    expect(modelFamily("gpt-4o-mini")).toBe("openai");
    expect(modelFamily("claude-sonnet-4")).toBe("anthropic");
    expect(modelFamily("gemini-2.0-flash")).toBe("google");
  });
});

describe("request validation", () => {
  it("bounds the budget, the evaluators and the reps of an experiment", () => {
    const ok = { name: "x", dataset_id: "00000000-0000-4000-8000-000000000001", evaluator_ids: ["00000000-0000-4000-8000-000000000002"] };
    expect(createExperimentInput.safeParse(ok).success).toBe(true);
    expect(createExperimentInput.safeParse({ ...ok, budget_usd: 50 }).success).toBe(false);
    expect(createExperimentInput.safeParse({ ...ok, reps: 9 }).success).toBe(false);
    expect(createExperimentInput.safeParse({ ...ok, evaluator_ids: [] }).success).toBe(false);
    expect(createExperimentInput.safeParse({ ...ok, evil: 1 }).success).toBe(false);
  });
  it("only accepts openai/anthropic keys without whitespace", () => {
    expect(setProviderKeyInput.safeParse({ provider: "openai", api_key: "sk-test-123456" }).success).toBe(true);
    expect(setProviderKeyInput.safeParse({ provider: "mock", api_key: "sk-test-123456" }).success).toBe(false);
    expect(setProviderKeyInput.safeParse({ provider: "openai", api_key: "sk test 123456" }).success).toBe(false);
  });
});

describe("csv", () => {
  it("parses quotes, doubled quotes, commas, newlines in cells and CRLF", () => {
    expect(parseCsv('a,b\r\n"x, y","he said ""hi"""\r\n"l1\nl2",z\n')).toEqual([["a", "b"], ["x, y", 'he said "hi"'], ["l1\nl2", "z"]]);
  });
  it("maps input / expected / other columns", () => {
    const items = csvToItems("input,expected,output,topic\nq1,a1,o1,math\nq2,,o2,\n");
    expect(items).toEqual([
      { input: "q1", expected: "a1", metadata: { output: "o1", topic: "math" } },
      { input: "q2", expected: null, metadata: { output: "o2" } },
    ]);
  });
  it("refuses malformed files instead of importing part of them", () => {
    const code = (s: string) => {
      try {
        csvToItems(s);
      } catch (e) {
        return e instanceof CsvError ? e.code : "other";
      }
      return "ok";
    };
    expect(code("a,b\n1,2")).toBe("bad_header");
    expect(code('input\n"unclosed')).toBe("unterminated_quote");
    expect(code("input,expected\nq")).toBe("ragged_row");
    expect(code("")).toBe("empty");
    expect(code(`input\n${"x\n".repeat(2001)}`)).toBe("too_many_rows");
    expect(code(`input\n${"x".repeat(9000)}`)).toBe("cell_too_long");
    expect(code(`input\n${"x".repeat(1_100_000)}`)).toBe("too_large");
  });
});

describe("estimate", () => {
  const price = judgePricer({ cost: () => null });
  const judge = { name: "j", config: judgeConfig.parse({ type: "llm_judge", rubric: "A long enough rubric here.", scale: { type: "binary" }, judge: { provider: "mock", model: "mock-judge" } }) };
  it("is zero for code evaluators and positive for judges, scaled by reps", () => {
    const items = [{ input: "q", expected: "a", output: "a" }];
    const code = estimateExperiment(items, [{ name: "c", config: { type: "exact", case_sensitive: true, trim: true } }], 1, price);
    expect(code.costMicro).toBe(0);
    const one = estimateExperiment(items, [judge], 1, price);
    const three = estimateExperiment(items, [judge], 3, price);
    expect(one.costMicro).toBeGreaterThan(0);
    expect(three.costMicro).toBe(one.costMicro! * 3);
  });
  it("is null when a judge model has no price", () => {
    const real = { name: "j", config: judgeConfig.parse({ type: "llm_judge", rubric: "A long enough rubric here.", scale: { type: "binary" }, judge: { provider: "openai", model: "gpt-nope" } }) };
    const e = estimateExperiment([{ input: "q", expected: null }], [real], 1, price);
    expect(e.costMicro).toBeNull();
    expect(e.unpricedModels).toEqual(["gpt-nope"]);
  });
  it("the mock price is deterministic and has a strong tier", () => {
    expect(mockCost(1000, 100)).toBe(mockCost(1000, 100));
    expect(mockCost(1000, 100, "mock-strong")).toBe(mockCost(1000, 100) * 10);
  });
});

describe("online sampling and targets", () => {
  it("sampling is deterministic, respects the rate roughly, and rate 1 takes everything", () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `trace-${i}`);
    const a = ids.filter((i) => inSample("rule", i, 0.2));
    expect(a).toEqual(ids.filter((i) => inSample("rule", i, 0.2)));
    expect(a.length).toBeGreaterThan(300);
    expect(a.length).toBeLessThan(500);
    expect(ids.every((i) => inSample("rule", i, 1))).toBe(true);
    expect(inSample("rule", "x", 0)).toBe(false);
  });
  it("escapes LIKE wildcards", () => {
    expect(likeEscape("50%_off")).toBe("50\\%\\_off");
  });
  it("builds a trace target from events: first input, last output, tool calls, steps and cost", () => {
    const dec = (p: unknown) => (typeof p === "string" ? p.replace("enc:", "") : undefined);
    const t = buildOnlineTarget(
      "trace",
      [
        { event_id: "1", trace_id: "t", kind: "llm", name: "agent", parent_id: null, latency_ms: 900, cost_micro: "100", input_text: "enc:hello", output_text: null },
        { event_id: "2", trace_id: "t", kind: "tool", name: "search", parent_id: "1", latency_ms: 100, cost_micro: null, input_text: null, output_text: null },
        { event_id: "3", trace_id: "t", kind: "llm", name: "agent", parent_id: "1", latency_ms: 300, cost_micro: "50", input_text: null, output_text: "enc:world" },
      ],
      dec,
    );
    expect(t).toMatchObject({ kind: "trace", inputText: "hello", outputText: "world", steps: 3, latencyMs: 900, costMicro: 150, toolCalls: [{ name: "search" }] });
  });
  it("builds a conversation from threads, one turn per trace; no captured content leaves no text", () => {
    const dec = (p: unknown) => (typeof p === "string" ? p : undefined);
    const t = buildOnlineTarget(
      "thread",
      [
        { event_id: "1", trace_id: "a", kind: "llm", parent_id: null, input_text: "hi", output_text: "hello" },
        { event_id: "2", trace_id: "b", kind: "llm", parent_id: null, input_text: "bye", output_text: "see you" },
      ],
      dec,
    );
    expect(t.turns).toEqual([
      { role: "user", text: "hi" },
      { role: "assistant", text: "hello" },
      { role: "user", text: "bye" },
      { role: "assistant", text: "see you" },
    ]);
    expect(t.outputText).toBe("see you");
    const none = buildOnlineTarget("trace", [{ event_id: "1", trace_id: "a", kind: "llm", parent_id: null, input_text: null, output_text: null }], dec);
    expect(none.outputText).toBeUndefined();
  });
});

describe("provider key encryption", () => {
  const master = Buffer.alloc(32, 7);
  it("round-trips and is bound to project and provider", () => {
    const enc = encryptProviderKey("sk-secret-value-1234", "p1", "openai", master);
    expect(enc).not.toContain("sk-secret");
    expect(decryptProviderKey(enc, "p1", "openai", master)).toBe("sk-secret-value-1234");
    expect(() => decryptProviderKey(enc, "p2", "openai", master)).toThrow(DecryptionError);
    expect(() => decryptProviderKey(enc, "p1", "anthropic", master)).toThrow(DecryptionError);
    expect(last4("sk-secret-value-1234")).toBe("1234");
  });
});
