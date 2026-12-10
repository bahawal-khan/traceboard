import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ProjectFrame } from "@/components/dashboard/project-frame";
import { emailEnabled } from "@/lib/guard/email";
import { loadProjectNotices } from "@/lib/notices/load-notices";
import { QUOTAS } from "@/lib/quotas";
import { listAlerts } from "@/lib/repo/alerts";
import { listBudgets } from "@/lib/repo/budgets";
import { ctxFromSession } from "@/lib/repo/ctx";
import { isNotFoundLike } from "@/lib/repo/errors";
import { getGuardSettings } from "@/lib/repo/guard-settings";
import { getProject } from "@/lib/repo/projects";
import { GuardPanel } from "./guard-panel";

export const metadata: Metadata = { title: "Guard", robots: { index: false, follow: false } };
// Per-user data: rendered for every request, never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export default async function ProjectGuardPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await ctxFromSession();
  if (!ctx) redirect("/sign-in");
  let project, budgets, alerts, settings, notices;
  try {
    [project, budgets, alerts, settings, notices] = await Promise.all([
      getProject(ctx, id),
      listBudgets(ctx, id),
      listAlerts(ctx, id, "all"),
      getGuardSettings(ctx, id),
      loadProjectNotices(ctx, id),
    ]);
  } catch (e) {
    if (isNotFoundLike(e)) notFound();
    throw e;
  }

  return (
    <ProjectFrame project={project} notices={notices}>
      <h2 className="text-xl font-semibold tracking-tight">Guard</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Budgets, alerts and a kill switch. Guard-enabled SDKs stop the calls a block applies to; every other client only sees the
        alerts. If TraceBoard cannot be reached the SDK keeps working (it fails open).
      </p>
      <GuardPanel
        projectId={project.id}
        budgets={budgets}
        alerts={alerts}
        settings={settings}
        emailAvailable={emailEnabled()}
        budgetLimit={QUOTAS.budgetsPerProject}
      />
    </ProjectFrame>
  );
}
