import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { projects } from "./control-plane";

/**
 * Evaluation (docs/DATA_MODEL.md section 4, docs/EVAL_ENGINE.md). Every table carries project_id; RLS (forced) and the grants
 * are in the custom SQL of migration 0015. Money is stored as integer micro-USD (bigint), never as floating point.
 */
const projectId = () =>
  uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" });
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const micro = (name: string) => bigint(name, { mode: "number" }).notNull().default(0);

export const datasets = pgTable(
  "datasets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: projectId(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("datasets_project_name_idx").on(t.projectId, t.name)],
);

export const datasetItems = pgTable(
  "dataset_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    datasetId: uuid("dataset_id")
      .notNull()
      .references(() => datasets.id, { onDelete: "cascade" }),
    projectId: projectId(),
    input: jsonb("input").notNull(),
    expected: jsonb("expected"),
    metadata: jsonb("metadata").notNull().default(sql`'{}'::jsonb`),
    sourceTraceId: text("source_trace_id"),
    createdAt: createdAt(),
  },
  (t) => [index("dataset_items_dataset_idx").on(t.datasetId, t.createdAt, t.id)],
);

export const evaluators = pgTable(
  "evaluators",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: projectId(),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    createdAt: createdAt(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("evaluators_project_name_idx").on(t.projectId, t.name),
    check("evaluators_kind_check", sql`${t.kind} in ('code','llm_judge','human','user_feedback')`),
  ],
);

/** A version is immutable: changing a rubric, model or threshold creates the next version, so old scores keep their meaning. */
export const evaluatorVersions = pgTable(
  "evaluator_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    evaluatorId: uuid("evaluator_id")
      .notNull()
      .references(() => evaluators.id, { onDelete: "cascade" }),
    projectId: projectId(),
    version: integer("version").notNull(),
    config: jsonb("config").notNull(),
    judgeModel: text("judge_model"),
    promptHash: text("prompt_hash"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("evaluator_versions_unique_idx").on(t.evaluatorId, t.version), index("evaluator_versions_project_idx").on(t.projectId)],
);

export const experiments = pgTable(
  "experiments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: projectId(),
    datasetId: uuid("dataset_id")
      .notNull()
      .references(() => datasets.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** { evaluators: [{evaluator_version_id, ...}], reps, cascade?, app_model? }: frozen at creation. */
    config: jsonb("config").notNull(),
    status: text("status").notNull().default("queued"),
    error: text("error"),
    budgetMicro: micro("budget_micro"),
    /** Charged up front (estimate) and corrected to the real cost after each judge call. */
    spentMicro: micro("spent_micro"),
    unitsTotal: integer("units_total").notNull().default(0),
    /** Cascade accounting: items that went through the cascade, how many escalated, and the estimated saving. */
    cascadeItems: integer("cascade_items").notNull().default(0),
    escalated: integer("escalated").notNull().default(0),
    savedMicro: micro("saved_micro"),
    createdAt: createdAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("experiments_project_idx").on(t.projectId, t.createdAt.desc()),
    index("experiments_dataset_idx").on(t.datasetId),
    check("experiments_status_check", sql`${t.status} in ('queued','running','completed','failed','cancelled')`),
  ],
);

export const experimentItems = pgTable(
  "experiment_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    experimentId: uuid("experiment_id")
      .notNull()
      .references(() => experiments.id, { onDelete: "cascade" }),
    projectId: projectId(),
    datasetItemId: uuid("dataset_item_id")
      .notNull()
      .references(() => datasetItems.id, { onDelete: "cascade" }),
    output: jsonb("output"),
    latencyMs: integer("latency_ms"),
    costMicro: bigint("cost_micro", { mode: "number" }),
    error: text("error"),
    traceId: text("trace_id"),
  },
  (t) => [uniqueIndex("experiment_items_unique_idx").on(t.experimentId, t.datasetItemId)],
);

/**
 * One row per (target, evaluator version, rep). The unique key makes every write an idempotent upsert: a job that runs twice
 * leaves one score. `value` is null only when `error` is set (an error is stored as an error, never as a silent 0).
 */
export const scores = pgTable(
  "scores",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: projectId(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    experimentId: uuid("experiment_id").references(() => experiments.id, { onDelete: "cascade" }),
    evaluatorVersionId: uuid("evaluator_version_id")
      .notNull()
      .references(() => evaluatorVersions.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    rep: integer("rep").notNull().default(0),
    value: numeric("value"),
    label: text("label"),
    reason: text("reason"),
    confidence: numeric("confidence"),
    costMicro: bigint("cost_micro", { mode: "number" }).notNull().default(0),
    judgeModel: text("judge_model"),
    error: text("error"),
    /** Structured extras: injection flag, cascade record. Metadata only. */
    data: jsonb("data").notNull().default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("scores_unique_idx").on(t.projectId, t.targetType, t.targetId, t.evaluatorVersionId, t.rep),
    index("scores_experiment_idx").on(t.experimentId),
    check("scores_target_check", sql`${t.targetType} in ('trace','span','thread','experiment_item')`),
    check("scores_value_check", sql`${t.value} is not null or ${t.error} is not null`),
  ],
);

/** Online evaluation: score a deterministic sample of finished traces or threads that match a filter. */
export const onlineEvals = pgTable(
  "online_evals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: projectId(),
    evaluatorId: uuid("evaluator_id")
      .notNull()
      .references(() => evaluators.id, { onDelete: "cascade" }),
    target: text("target").notNull(),
    filter: jsonb("filter").notNull().default(sql`'{}'::jsonb`),
    sampleRate: numeric("sample_rate").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    lastSweptAt: timestamp("last_swept_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("online_evals_project_idx").on(t.projectId),
    check("online_evals_target_check", sql`${t.target} in ('trace','thread')`),
    check("online_evals_rate_check", sql`${t.sampleRate} > 0 and ${t.sampleRate} <= 1`),
  ],
);

/** Judge spend per project per UTC day (QUOTAS.dailyEvalSpendUsdPerProject). Reserved before a call, corrected after it. */
export const evalUsageDaily = pgTable(
  "eval_usage_daily",
  {
    projectId: projectId(),
    day: date("day").notNull(),
    costMicro: micro("cost_micro"),
    judgeCalls: integer("judge_calls").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.day] })],
);
