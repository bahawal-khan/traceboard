CREATE TABLE "project_guard" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"kill_switch" boolean DEFAULT false NOT NULL,
	"kill_switch_at" timestamp with time zone,
	"webhook_url" text,
	"webhook_secret_enc" text,
	"alert_email" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "dedupe_key" text;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "data" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "webhook_status" text;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "email_status" text;--> statement-breakpoint
ALTER TABLE "project_guard" ADD CONSTRAINT "project_guard_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_dedupe_idx" ON "alerts" USING btree ("project_id","dedupe_key");--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_severity_check" CHECK ("alerts"."severity" in ('info','warning','critical'));--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_webhook_status_check" CHECK ("alerts"."webhook_status" is null or "alerts"."webhook_status" in ('sent','failed'));--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_email_status_check" CHECK ("alerts"."email_status" is null or "alerts"."email_status" in ('sent','failed'));--> statement-breakpoint

-- ---- P4: row level security and grants -------------------------------------------------------------------------------
-- project_guard: every context of the project may READ its row (ingest needs the kill switch and the webhook settings); only the
-- OWNER may write it. `app_owner_id()` is empty in an API-key context, so a leaked ingest key can neither flip the kill switch
-- nor redirect the webhook, whatever the application code does. Forced like every other tenant table.
ALTER TABLE project_guard ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE project_guard FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY guard_select ON project_guard FOR SELECT
  USING (project_id = ANY (app_project_ids()));
--> statement-breakpoint
CREATE POLICY guard_insert ON project_guard FOR INSERT
  WITH CHECK (project_id = ANY (app_project_ids())
              AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_guard.project_id AND p.owner_id = app_owner_id()));
--> statement-breakpoint
CREATE POLICY guard_update ON project_guard FOR UPDATE
  USING (project_id = ANY (app_project_ids())
         AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_guard.project_id AND p.owner_id = app_owner_id()))
  WITH CHECK (project_id = ANY (app_project_ids())
              AND EXISTS (SELECT 1 FROM projects p WHERE p.id = project_guard.project_id AND p.owner_id = app_owner_id()));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON project_guard TO app_rw;
--> statement-breakpoint

-- alerts: the ingest path writes the delivery outcome once, after it tried the channels, and drops alerts older than the
-- retention (30 days) of ITS OWN project (the tenant_isolation policy scopes both). Nothing else on alerts is updatable.
GRANT UPDATE (webhook_status, email_status) ON alerts TO app_rw;
--> statement-breakpoint
GRANT DELETE ON alerts TO app_rw;
