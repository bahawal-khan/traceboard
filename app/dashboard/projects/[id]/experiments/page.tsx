import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ProjectFrame } from "@/components/dashboard/project-frame";
import { loadProjectNotices } from "@/lib/notices/load-notices";
import { QUOTAS } from "@/lib/quotas";
import { ctxFromSession } from "@/lib/repo/ctx";
import { listDatasets } from "@/lib/repo/datasets";
import { isNotFoundLike } from "@/lib/repo/errors";
import { listEvaluators } from "@/lib/repo/evaluators";
import { listExperiments } from "@/lib/repo/experiments";
import { getProject } from "@/lib/repo/projects";
import { ExperimentsPanel } from "./experiments-panel";

export const metadata: Metadata = { title: "Experiments", robots: { index: false, follow: false } };
// Per-user data: rendered for every request, never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export default async function ProjectExperimentsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await ctxFromSession();
  if (!ctx) redirect("/sign-in");
  let project, experiments, datasets, evaluators, notices;
  try {
    [project, experiments, datasets, evaluators, notices] = await Promise.all([
      getProject(ctx, id),
      listExperiments(ctx, id),
      listDatasets(ctx, id),
      listEvaluators(ctx, id),
      loadProjectNotices(ctx, id),
    ]);
  } catch (e) {
    if (isNotFoundLike(e)) notFound();
    throw e;
  }
  return (
    <ProjectFrame project={project} notices={notices}>
      <h2 className="text-xl font-semibold tracking-tight">Experiments</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Score a dataset with evaluators under a hard budget. Every judge call is reserved against the budget before it is made, so
        an experiment can never spend more than you set (at most ${QUOTAS.experimentBudgetUsdMax} each, ${QUOTAS.dailyEvalSpendUsdPerProject} per day per project).
        To run your own app on the items, use the CLI: <code>llm-monitor eval run</code>.
      </p>
      <ExperimentsPanel
        projectId={project.id}
        experiments={experiments}
        datasets={datasets.map((d) => ({ id: d.id, name: d.name, itemCount: d.itemCount }))}
        evaluators={evaluators.filter((e) => !e.archived).map((e) => ({ id: e.id, name: e.name, kind: e.kind }))}
        maxBudgetUsd={QUOTAS.experimentBudgetUsdMax}
      />
    </ProjectFrame>
  );
}
