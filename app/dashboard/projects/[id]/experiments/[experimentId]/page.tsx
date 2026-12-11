import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ProjectFrame } from "@/components/dashboard/project-frame";
import { loadProjectNotices } from "@/lib/notices/load-notices";
import { ctxFromSession } from "@/lib/repo/ctx";
import { isNotFoundLike } from "@/lib/repo/errors";
import { getExperiment, listOutputs } from "@/lib/repo/experiments";
import { getProject } from "@/lib/repo/projects";
import { ExperimentView } from "./experiment-view";

export const metadata: Metadata = { title: "Experiment", robots: { index: false, follow: false } };
// Per-user data: rendered for every request, never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export default async function ProjectExperimentPage({ params, searchParams }: { params: Promise<{ id: string; experimentId: string }>; searchParams: Promise<{ page?: string | string[] }> }) {
  const [{ id, experimentId }, query] = await Promise.all([params, searchParams]);
  const raw = Array.isArray(query.page) ? query.page[0] : query.page;
  const page = Math.min(Math.max(Number.parseInt(raw ?? "1", 10) || 1, 1), 400);
  const ctx = await ctxFromSession();
  if (!ctx) redirect("/sign-in");
  let project, experiment, outputs, notices;
  try {
    [project, experiment, outputs, notices] = await Promise.all([
      getProject(ctx, id),
      getExperiment(ctx, id, experimentId),
      listOutputs(ctx, id, experimentId, { limit: 25, offset: (page - 1) * 25 }),
      loadProjectNotices(ctx, id),
    ]);
  } catch (e) {
    if (isNotFoundLike(e)) notFound();
    throw e;
  }
  return (
    <ProjectFrame project={project} notices={notices}>
      <ExperimentView projectId={project.id} experiment={experiment} outputs={outputs.rows} total={outputs.total} page={page} />
    </ProjectFrame>
  );
}
