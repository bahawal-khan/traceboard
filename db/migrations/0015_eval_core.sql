CREATE TABLE "dataset_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dataset_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"input" jsonb NOT NULL,
	"expected" jsonb,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source_trace_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "datasets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "eval_usage_daily" (
	"project_id" uuid NOT NULL,
	"day" date NOT NULL,
	"cost_micro" bigint DEFAULT 0 NOT NULL,
	"judge_calls" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "eval_usage_daily_project_id_day_pk" PRIMARY KEY("project_id","day")
);
--> statement-breakpoint
CREATE TABLE "evaluator_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"evaluator_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"config" jsonb NOT NULL,
	"judge_model" text,
	"prompt_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evaluators" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "evaluators_kind_check" CHECK ("evaluators"."kind" in ('code','llm_judge','human','user_feedback'))
);
--> statement-breakpoint
CREATE TABLE "experiment_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"experiment_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"dataset_item_id" uuid NOT NULL,
	"output" jsonb,
	"latency_ms" integer,
	"cost_micro" bigint,
	"error" text,
	"trace_id" text
);
--> statement-breakpoint
CREATE TABLE "experiments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"dataset_id" uuid NOT NULL,
	"name" text NOT NULL,
	"config" jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"budget_micro" bigint DEFAULT 0 NOT NULL,
	"spent_micro" bigint DEFAULT 0 NOT NULL,
	"units_total" integer DEFAULT 0 NOT NULL,
	"cascade_items" integer DEFAULT 0 NOT NULL,
	"escalated" integer DEFAULT 0 NOT NULL,
	"saved_micro" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "experiments_status_check" CHECK ("experiments"."status" in ('queued','running','completed','failed','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "online_evals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"evaluator_id" uuid NOT NULL,
	"target" text NOT NULL,
	"filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sample_rate" numeric NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_swept_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "online_evals_target_check" CHECK ("online_evals"."target" in ('trace','thread')),
	CONSTRAINT "online_evals_rate_check" CHECK ("online_evals"."sample_rate" > 0 and "online_evals"."sample_rate" <= 1)
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"experiment_id" uuid,
	"evaluator_version_id" uuid NOT NULL,
	"name" text NOT NULL,
	"rep" integer DEFAULT 0 NOT NULL,
	"value" numeric,
	"label" text,
	"reason" text,
	"confidence" numeric,
	"cost_micro" bigint DEFAULT 0 NOT NULL,
	"judge_model" text,
	"error" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scores_target_check" CHECK ("scores"."target_type" in ('trace','span','thread','experiment_item')),
	CONSTRAINT "scores_value_check" CHECK ("scores"."value" is not null or "scores"."error" is not null)
);
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "dedupe_key" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "dataset_items" ADD CONSTRAINT "dataset_items_dataset_id_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataset_items" ADD CONSTRAINT "dataset_items_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "datasets" ADD CONSTRAINT "datasets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_usage_daily" ADD CONSTRAINT "eval_usage_daily_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evaluator_versions" ADD CONSTRAINT "evaluator_versions_evaluator_id_evaluators_id_fk" FOREIGN KEY ("evaluator_id") REFERENCES "public"."evaluators"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evaluator_versions" ADD CONSTRAINT "evaluator_versions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evaluators" ADD CONSTRAINT "evaluators_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "experiment_items" ADD CONSTRAINT "experiment_items_experiment_id_experiments_id_fk" FOREIGN KEY ("experiment_id") REFERENCES "public"."experiments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "experiment_items" ADD CONSTRAINT "experiment_items_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "experiment_items" ADD CONSTRAINT "experiment_items_dataset_item_id_dataset_items_id_fk" FOREIGN KEY ("dataset_item_id") REFERENCES "public"."dataset_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_dataset_id_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "online_evals" ADD CONSTRAINT "online_evals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "online_evals" ADD CONSTRAINT "online_evals_evaluator_id_evaluators_id_fk" FOREIGN KEY ("evaluator_id") REFERENCES "public"."evaluators"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_experiment_id_experiments_id_fk" FOREIGN KEY ("experiment_id") REFERENCES "public"."experiments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_evaluator_version_id_evaluator_versions_id_fk" FOREIGN KEY ("evaluator_version_id") REFERENCES "public"."evaluator_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dataset_items_dataset_idx" ON "dataset_items" USING btree ("dataset_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "datasets_project_name_idx" ON "datasets" USING btree ("project_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "evaluator_versions_unique_idx" ON "evaluator_versions" USING btree ("evaluator_id","version");--> statement-breakpoint
CREATE INDEX "evaluator_versions_project_idx" ON "evaluator_versions" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "evaluators_project_name_idx" ON "evaluators" USING btree ("project_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "experiment_items_unique_idx" ON "experiment_items" USING btree ("experiment_id","dataset_item_id");--> statement-breakpoint
CREATE INDEX "experiments_project_idx" ON "experiments" USING btree ("project_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "experiments_dataset_idx" ON "experiments" USING btree ("dataset_id");--> statement-breakpoint
CREATE INDEX "online_evals_project_idx" ON "online_evals" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "scores_unique_idx" ON "scores" USING btree ("project_id","target_type","target_id","evaluator_version_id","rep");--> statement-breakpoint
CREATE INDEX "scores_experiment_idx" ON "scores" USING btree ("experiment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_dedupe_idx" ON "jobs" USING btree ("project_id","dedupe_key") WHERE "jobs"."dedupe_key" is not null and "jobs"."status" in ('queued','running');--> statement-breakpoint
CREATE INDEX "jobs_finished_idx" ON "jobs" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_keys_active_idx" ON "provider_keys" USING btree ("project_id","provider") WHERE "provider_keys"."revoked_at" is null;

-- ---- P5: row level security and grants -------------------------------------------------------------------------------
-- Every evaluation table is keyed by project_id: one isolation policy, FORCE RLS (fails closed with no project set). Privileges
-- are explicit per table and per column: the runtime role can only change the columns the application really changes.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['datasets','dataset_items','evaluators','evaluator_versions','experiments','experiment_items','scores','online_evals','eval_usage_daily']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (project_id = ANY (app_project_ids())) WITH CHECK (project_id = ANY (app_project_ids()))', t);
  END LOOP;
END
$$;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON datasets TO app_rw;
--> statement-breakpoint
GRANT UPDATE (name, description) ON datasets TO app_rw;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON dataset_items TO app_rw;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON evaluators TO app_rw;
--> statement-breakpoint
GRANT UPDATE (archived_at) ON evaluators TO app_rw;
--> statement-breakpoint
GRANT SELECT, INSERT ON evaluator_versions TO app_rw;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON experiments TO app_rw;
--> statement-breakpoint
GRANT UPDATE (status, error, budget_micro, spent_micro, units_total, cascade_items, escalated, saved_micro, started_at, finished_at) ON experiments TO app_rw;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON experiment_items TO app_rw;
--> statement-breakpoint
GRANT UPDATE (output, latency_ms, cost_micro, error, trace_id) ON experiment_items TO app_rw;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON scores TO app_rw;
--> statement-breakpoint
GRANT UPDATE (value, label, reason, confidence, cost_micro, judge_model, error, data, created_at) ON scores TO app_rw;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON online_evals TO app_rw;
--> statement-breakpoint
GRANT UPDATE (enabled, last_swept_at) ON online_evals TO app_rw;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON eval_usage_daily TO app_rw;
--> statement-breakpoint

-- ---- P5: the job queue, as functions for app_job --------------------------------------------------------------------
-- Claiming work is cross-tenant by nature (a drain run serves every project), so it is done by app_job through the functions
-- below, exactly like the daily job (migration 0011): app_job has no table privilege, app_rw cannot call these, and the
-- functions return only what the drain needs. The jobs table is FORCE RLS, so the migrator ROLE (the definer) gets targeted
-- policies; they are never granted to app_rw or PUBLIC. Tenant work itself (judge calls, score writes) runs afterwards as
-- app_rw with a context scoped to the claimed job's own project.
CREATE POLICY maintenance_select ON jobs FOR SELECT TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY maintenance_update ON jobs FOR UPDATE TO migrator USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY maintenance_delete ON jobs FOR DELETE TO migrator USING (true);
--> statement-breakpoint
CREATE POLICY maintenance_select ON online_evals FOR SELECT TO migrator USING (true);
--> statement-breakpoint

-- Takes up to p_limit due jobs (queued and due, or running with an expired lease = the worker died) and leases them.
-- FOR UPDATE SKIP LOCKED: two drains never take the same job. A job whose lease expired after its last allowed attempt is
-- marked failed instead of being retried forever. Finished jobs older than the retention (30 days) are removed, 200 at a time.
CREATE FUNCTION claim_jobs(p_types text[], p_limit int, p_lease_s int, p_max_attempts int)
  RETURNS TABLE (id uuid, project_id uuid, type text, payload jsonb, attempts int)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
#variable_conflict use_column
BEGIN
  IF p_limit < 1 OR p_limit > 50 THEN RAISE EXCEPTION 'claim_jobs: limit must be 1..50'; END IF;
  IF p_lease_s < 10 OR p_lease_s > 900 THEN RAISE EXCEPTION 'claim_jobs: lease must be 10..900 seconds'; END IF;
  IF p_max_attempts < 1 OR p_max_attempts > 10 THEN RAISE EXCEPTION 'claim_jobs: attempts must be 1..10'; END IF;
  UPDATE jobs SET status = 'failed', last_error = 'lease_expired', locked_until = NULL
   WHERE status = 'running' AND locked_until < now() AND attempts >= p_max_attempts AND type = ANY (p_types);
  DELETE FROM jobs WHERE jobs.id IN (SELECT j.id FROM jobs j WHERE j.status IN ('done', 'failed') AND j.created_at < now() - interval '30 days' LIMIT 200);
  RETURN QUERY
  WITH c AS (
    SELECT j.id FROM jobs j
     WHERE j.type = ANY (p_types)
       AND ((j.status = 'queued' AND j.run_after <= now()) OR (j.status = 'running' AND j.locked_until < now()))
     ORDER BY j.run_after, j.created_at
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE jobs j SET status = 'running', attempts = j.attempts + 1, locked_until = now() + make_interval(secs => p_lease_s)
    FROM c WHERE j.id = c.id
  RETURNING j.id, j.project_id, j.type, j.payload, j.attempts;
END
$fn$;
--> statement-breakpoint

-- Ends a leased job. 'done' closes it; 'retry' queues it again after p_retry_in_s seconds unless its attempts are used up
-- (then it fails); 'failed' ends it. Only a running job changes, so a late finish cannot revive a job that was already reclaimed.
CREATE FUNCTION finish_job(p_id uuid, p_outcome text, p_retry_in_s int, p_max_attempts int, p_error text)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
DECLARE n int;
BEGIN
  IF p_outcome NOT IN ('done', 'retry', 'failed') THEN RAISE EXCEPTION 'finish_job: unknown outcome'; END IF;
  UPDATE jobs SET
    status = CASE WHEN p_outcome = 'done' THEN 'done'
                  WHEN p_outcome = 'retry' AND attempts < p_max_attempts THEN 'queued'
                  ELSE 'failed' END,
    run_after = CASE WHEN p_outcome = 'retry' THEN now() + make_interval(secs => GREATEST(0, LEAST(p_retry_in_s, 3600))) ELSE run_after END,
    locked_until = NULL,
    last_error = CASE WHEN p_outcome = 'done' THEN NULL ELSE left(coalesce(p_error, 'error'), 100) END
  WHERE id = p_id AND status = 'running';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END
$fn$;
--> statement-breakpoint

-- How many jobs are due now (the drain re-kicks itself while this is above zero).
CREATE FUNCTION jobs_due(p_types text[]) RETURNS int
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$ SELECT count(*)::int FROM (
    SELECT 1 FROM jobs j WHERE j.type = ANY (p_types)
       AND ((j.status = 'queued' AND j.run_after <= now()) OR (j.status = 'running' AND j.locked_until < now()))
     LIMIT 1000) x $$;
--> statement-breakpoint

-- Projects that have an enabled online evaluation not swept for p_min_interval_s seconds: the drain sweeps them.
CREATE FUNCTION online_evals_due(p_limit int, p_min_interval_s int) RETURNS TABLE (project_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$ SELECT DISTINCT o.project_id FROM online_evals o
         WHERE o.enabled AND (o.last_swept_at IS NULL OR o.last_swept_at < now() - make_interval(secs => GREATEST(p_min_interval_s, 10)))
         LIMIT GREATEST(1, LEAST(p_limit, 50)) $$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION claim_jobs(text[], int, int, int) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION finish_job(uuid, text, int, int, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION jobs_due(text[]) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION online_evals_due(int, int) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_jobs(text[], int, int, int) FROM app_rw;
--> statement-breakpoint
REVOKE ALL ON FUNCTION finish_job(uuid, text, int, int, text) FROM app_rw;
--> statement-breakpoint
REVOKE ALL ON FUNCTION jobs_due(text[]) FROM app_rw;
--> statement-breakpoint
REVOKE ALL ON FUNCTION online_evals_due(int, int) FROM app_rw;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_jobs(text[], int, int, int) TO app_job;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION finish_job(uuid, text, int, int, text) TO app_job;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION jobs_due(text[]) TO app_job;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION online_evals_due(int, int) TO app_job;
