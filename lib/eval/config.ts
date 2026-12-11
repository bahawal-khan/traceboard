import { z } from "zod";

/**
 * Evaluator configuration (the `config` of an evaluator version). Strict: unknown keys are refused, every string is bounded.
 * A version is immutable; changing anything creates the next version (lib/repo/evaluators.ts).
 */
const text = (max: number) => z.string().max(max).refine((s) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s), "invalid characters");

export const REGEX_LIMITS = { patternChars: 200, textChars: 20_000, timeoutMs: 250 } as const;
/** Flags that cannot change what is matched in a harmful way; no `g`/`y` (stateful). */
const regexFlags = z.string().regex(/^[imsu]{0,4}$/);


export const codeConfig = z.discriminatedUnion("type", [
  z.object({ type: z.literal("exact"), case_sensitive: z.boolean().default(true), trim: z.boolean().default(true) }).strict(),
  /** `needle` omitted: the item's expected value is searched for. */
  z.object({ type: z.literal("contains"), needle: text(500).optional(), case_sensitive: z.boolean().default(false) }).strict(),
  z.object({ type: z.literal("regex"), pattern: text(REGEX_LIMITS.patternChars).min(1), flags: regexFlags.default("") }).strict(),
  z.object({ type: z.literal("json_schema"), schema: z.record(z.string(), z.unknown()) }).strict(),
  /** The expected tool (and a subset of its arguments) must appear in the run's tool calls. Without `tool`, the item's expected.tool_calls is used. */
  z.object({ type: z.literal("tool_call"), tool: text(200).optional(), args: z.record(z.string(), z.unknown()).optional(), min_calls: z.number().int().min(1).max(100).default(1) }).strict(),
  /** `pass`: 1 when steps <= max. `efficiency`: min(1, max / steps). */
  z.object({ type: z.literal("step_count"), max: z.number().int().min(1).max(10_000), mode: z.enum(["pass", "efficiency"]).default("pass") }).strict(),
  z.object({ type: z.literal("loop"), max_repeats: z.number().int().min(1).max(100).default(3) }).strict(),
  z.object({ type: z.literal("latency"), max_ms: z.number().int().min(1).max(86_400_000) }).strict(),
  z.object({ type: z.literal("cost"), max_usd: z.number().min(0).max(1_000) }).strict(),
  z.object({ type: z.literal("pii") }).strict(),
]);
export type CodeConfig = z.infer<typeof codeConfig>;

export const PROVIDERS = ["openai", "anthropic", "mock"] as const;
export type Provider = (typeof PROVIDERS)[number];
const model = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._:/-]+$/);
const modelRef = z.object({ provider: z.enum(PROVIDERS), model }).strict();
export type ModelRef = z.infer<typeof modelRef>;

export const JUDGE_LIMITS = { rubricChars: 2_000, fewShot: 5, fewShotChars: 500, maxOutputTokens: 300 } as const;

export const judgeConfig = z
  .object({
    type: z.literal("llm_judge"),
    rubric: text(JUDGE_LIMITS.rubricChars).refine((s) => s.trim().length >= 10, "rubric is too short"),
    scale: z.discriminatedUnion("type", [
      z.object({ type: z.literal("binary") }).strict(),
      z.object({ type: z.literal("ordinal"), min: z.literal(1).default(1), max: z.number().int().min(3).max(10).default(4), pass_at: z.number().int().min(2).max(10).optional() }).strict(),
    ]),
    judge: modelRef,
    /** When set, the cheap `judge` runs twice and the strong judge decides disagreements and borderline scores (cascade). */
    strong: modelRef.optional(),
    few_shot: z
      .array(z.object({ input: text(JUDGE_LIMITS.fewShotChars), output: text(JUDGE_LIMITS.fewShotChars), score: z.number().int().min(0).max(10), reason: text(200) }).strict())
      .max(JUDGE_LIMITS.fewShot)
      .default([]),
    /** What the judge sees: the run's output (default) or a whole conversation (thread targets). */
    subject: z.enum(["output", "conversation"]).default("output"),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.scale.type === "ordinal" && c.scale.pass_at !== undefined && c.scale.pass_at > c.scale.max) {
      ctx.addIssue({ code: "custom", path: ["scale", "pass_at"], message: "pass_at must not exceed max" });
    }
  });
export type JudgeConfig = z.infer<typeof judgeConfig>;

export const evaluatorConfig = z.union([codeConfig, judgeConfig]);
export type EvaluatorConfig = z.infer<typeof evaluatorConfig>;

export const kindOf = (c: EvaluatorConfig): "code" | "llm_judge" => (c.type === "llm_judge" ? "llm_judge" : "code");

/** Model families, for the self-preference warning (judge and app model from the same family). */
export function modelFamily(modelId: string): string {
  const m = modelId.toLowerCase();
  if (/(^|[/:-])(gpt|o\d|chatgpt|davinci|text-)/.test(m)) return "openai";
  if (m.includes("claude")) return "anthropic";
  if (m.includes("gemini") || m.includes("gemma")) return "google";
  if (m.includes("llama")) return "meta";
  if (m.includes("mistral") || m.includes("mixtral")) return "mistral";
  if (m.includes("mock")) return "mock";
  return "other";
}
