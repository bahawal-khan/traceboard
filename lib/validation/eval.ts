import { z } from "zod";
import { QUOTAS } from "@/lib/quotas";
import { evaluatorConfig } from "@/lib/eval/config";

export const uuid = z.string().uuid();

/** Largest JSON value (as text) accepted for one dataset input / expected / output. */
export const EVAL_LIMITS = {
  jsonChars: 16_000,
  itemsPerCall: 500,
  datasetsPerProject: 5,
  evaluatorsPerProject: 20,
  experimentsPerProject: 20,
  onlineRulesPerProject: 5,
  unitsPerExperiment: 10_000,
  scoresPerProject: 60_000,
  outputsPerCall: 200,
  nameChars: 80,
  maxReps: 3,
  maxEvaluatorsPerExperiment: 5,
} as const;

const name = z.string().trim().min(1).max(EVAL_LIMITS.nameChars).regex(/^[^\u0000-\u001f\u007f]*$/);
const jsonValue = z.unknown().refine((v) => {
  try {
    const s = JSON.stringify(v);
    return s !== undefined && s.length <= EVAL_LIMITS.jsonChars;
  } catch {
    return false;
  }
}, "too large");

export const createDatasetInput = z.object({ name, description: z.string().trim().max(300).optional().default("") }).strict();

export const datasetItemInput = z
  .object({
    input: jsonValue.refine((v) => v !== undefined && v !== null, "required"),
    expected: jsonValue.optional(),
    metadata: z.record(z.string().max(40), z.union([z.string().max(500), z.number(), z.boolean()])).optional(),
  })
  .strict();
export const addItemsInput = z.object({ items: z.array(datasetItemInput).min(1).max(EVAL_LIMITS.itemsPerCall) }).strict();
export const importCsvInput = z.object({ csv: z.string().min(1).max(1_000_000) }).strict();
export const fromTracesInput = z.object({ trace_ids: z.array(z.string().min(1).max(128)).min(1).max(100) }).strict();

export const createEvaluatorInput = z.object({ name, config: evaluatorConfig }).strict();
export const newVersionInput = z.object({ config: evaluatorConfig }).strict();

export const PROVIDER_KEY_PROVIDERS = ["openai", "anthropic"] as const;
export const setProviderKeyInput = z
  .object({
    provider: z.enum(PROVIDER_KEY_PROVIDERS),
    api_key: z.string().min(8).max(300).regex(/^[\x21-\x7e]+$/, "no whitespace"),
  })
  .strict();

export const createExperimentInput = z
  .object({
    name,
    dataset_id: uuid,
    evaluator_ids: z.array(uuid).min(1).max(EVAL_LIMITS.maxEvaluatorsPerExperiment),
    reps: z.number().int().min(1).max(EVAL_LIMITS.maxReps).optional().default(1),
    budget_usd: z.number().positive().max(QUOTAS.experimentBudgetUsdMax).optional().default(QUOTAS.experimentBudgetUsdMax),
    /** recorded: outputs come from the dataset (a "recorded_output" captured from traces, or an `output` CSV column); submitted: the CLI/SDK posts them. */
    outputs: z.enum(["recorded", "submitted"]).optional().default("submitted"),
    app_model: z.string().trim().max(100).optional(),
  })
  .strict()
  .refine((v) => new Set(v.evaluator_ids).size === v.evaluator_ids.length, "duplicate evaluator");

export const submitOutputsInput = z
  .object({
    outputs: z
      .array(
        z
          .object({
            dataset_item_id: uuid,
            output: jsonValue.optional(),
            latency_ms: z.number().int().min(0).max(3_600_000).optional(),
            cost_usd: z.number().min(0).max(1_000).optional(),
            error: z.string().max(200).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(EVAL_LIMITS.outputsPerCall),
  })
  .strict();

export const onlineFilter = z
  .object({
    name_contains: z.string().trim().min(1).max(60).optional(),
    errors_only: z.boolean().optional(),
    model: z.string().trim().min(1).max(100).optional(),
  })
  .strict();
export const createOnlineEvalInput = z
  .object({
    evaluator_id: uuid,
    target: z.enum(["trace", "thread"]),
    sample_rate: z.number().gt(0).max(1),
    filter: onlineFilter.optional().default({}),
  })
  .strict();
export const setEnabledInput = z.object({ enabled: z.boolean() }).strict();
