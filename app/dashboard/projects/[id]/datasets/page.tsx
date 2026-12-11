import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ProjectFrame } from "@/components/dashboard/project-frame";
import { loadProjectNotices } from "@/lib/notices/load-notices";
import { ctxFromSession } from "@/lib/repo/ctx";
import { listDatasets } from "@/lib/repo/datasets";
import { isNotFoundLike } from "@/lib/repo/errors";
import { getProject } from "@/lib/repo/projects";
import { DatasetsPanel } from "./datasets-panel";

export const metadata: Metadata = { title: "Datasets", robots: { index: false, follow: false } };
// Per-user data: rendered for every request, never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export default async function ProjectDatasetsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await ctxFromSession();
  if (!ctx) redirect("/sign-in");
  let project, datasets, notices;
  try {
    [project, datasets, notices] = await Promise.all([getProject(ctx, id), listDatasets(ctx, id), loadProjectNotices(ctx, id)]);
  } catch (e) {
    if (isNotFoundLike(e)) notFound();
    throw e;
  }
  return (
    <ProjectFrame project={project} notices={notices}>
      <h2 className="text-xl font-semibold tracking-tight">Datasets</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Test cases for experiments: an input, an optional expected answer, and optionally a recorded output to score. Import a CSV
        (columns: input, expected, output) or build a dataset from traces whose content was captured (content is kept 3 days).
      </p>
      <DatasetsPanel projectId={project.id} datasets={datasets} />
    </ProjectFrame>
  );
}
