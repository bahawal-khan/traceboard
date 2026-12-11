import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ProjectFrame } from "@/components/dashboard/project-frame";
import { loadProjectNotices } from "@/lib/notices/load-notices";
import { ctxFromSession } from "@/lib/repo/ctx";
import { isNotFoundLike } from "@/lib/repo/errors";
import { listEvaluators } from "@/lib/repo/evaluators";
import { listOnlineEvals } from "@/lib/repo/online-evals";
import { getProject } from "@/lib/repo/projects";
import { listProviderKeys } from "@/lib/repo/provider-keys";
import { EvaluatorsPanel } from "./evaluators-panel";

export const metadata: Metadata = { title: "Evaluators", robots: { index: false, follow: false } };
// Per-user data: rendered for every request, never prerendered or shared (the response is also private, no-store: next.config.ts).
export const dynamic = "force-dynamic";

export default async function ProjectEvaluatorsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await ctxFromSession();
  if (!ctx) redirect("/sign-in");
  let project, evaluators, keys, rules, notices;
  try {
    [project, evaluators, keys, rules, notices] = await Promise.all([
      getProject(ctx, id),
      listEvaluators(ctx, id),
      listProviderKeys(ctx, id),
      listOnlineEvals(ctx, id),
      loadProjectNotices(ctx, id),
    ]);
  } catch (e) {
    if (isNotFoundLike(e)) notFound();
    throw e;
  }
  return (
    <ProjectFrame project={project} notices={notices}>
      <h2 className="text-xl font-semibold tracking-tight">Evaluators</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Code checks and LLM judges. A judge uses your own provider key (stored encrypted, shown only as its last four characters).
        Every change to an evaluator makes a new version, so old scores keep their meaning.
      </p>
      <EvaluatorsPanel projectId={project.id} evaluators={evaluators} keys={keys} rules={rules} />
    </ProjectFrame>
  );
}
