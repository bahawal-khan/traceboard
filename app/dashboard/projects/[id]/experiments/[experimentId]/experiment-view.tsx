"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { call, pct, TAP, usd } from "../../eval-client";

interface Detail {
  id: string;
  name: string;
  status: string;
  error: string | null;
  datasetName: string;
  budgetMicro: number;
  spentMicro: number;
  unitsTotal: number;
  scoredUnits: number;
  errorUnits: number;
  warnings: string[];
  cascade: { items: number; escalated: number; savedMicro: number };
  evaluators: Array<{ versionId: string; name: string; n: number; mean: number | null; passRate: number | null; errors: number; costMicro: number }>;
}
interface Row {
  id: string;
  input: string;
  expected: string | null;
  output: string | null;
  error: string | null;
  scores: Array<{ evaluator: string; rep: number; value: number | null; error: string | null; reason: string | null }>;
}

const ERRORS: Record<string, string> = {
  budget_exceeded: "The budget was reached. The scores so far are kept; raise the budget in a new run or re-run to continue.",
  daily_cap: "The project's daily judge spend cap was reached. Re-run tomorrow to continue where it stopped.",
  provider_key_rejected: "The provider rejected the API key. Store a valid key and re-run; finished units are not paid for again.",
  provider_key_missing: "The judge's provider has no stored key.",
};

export function ExperimentView({ projectId, experiment: x, outputs, total, page }: { projectId: string; experiment: Detail; outputs: Row[]; total: number; page: number }) {
  const router = useRouter();
  const base = `/api/dashboard/projects/${projectId}/experiments/${x.id}`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = x.status === "running" || x.status === "queued";

  // While it runs, refresh the numbers every 5 seconds.
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => router.refresh(), 5000);
    return () => clearInterval(t);
  }, [live, router]);

  async function act(path: string, method = "POST") {
    setBusy(true);
    setError(null);
    const r = await call(`${base}${path}`, method);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    router.refresh();
  }

  const pages = Math.max(1, Math.ceil(total / 25));
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <Link href={`/dashboard/projects/${projectId}/experiments`} className="text-sm text-muted-foreground underline underline-offset-4">
            All experiments
          </Link>
          <h2 className="text-xl font-semibold tracking-tight">{x.name}</h2>
          <p className="text-sm text-muted-foreground">
            {x.datasetName}: {x.scoredUnits}/{x.unitsTotal} units scored, {usd(x.spentMicro)} of {usd(x.budgetMicro)} budget
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={x.status === "failed" ? "destructive" : "outline"}>{x.status}</Badge>
          {(x.status === "failed" || x.status === "cancelled" || x.status === "queued") && (
            <Button className={TAP} disabled={busy} onClick={() => act("/run")}>
              {x.status === "queued" ? "Run" : "Resume"}
            </Button>
          )}
          {live && (
            <Button variant="outline" className={TAP} disabled={busy} onClick={() => act("/cancel")}>
              Cancel
            </Button>
          )}
        </div>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {x.error && (
        <Alert variant="destructive">
          <AlertDescription>{ERRORS[x.error] ?? "The run stopped."}</AlertDescription>
        </Alert>
      )}
      {x.warnings.includes("estimate_exceeds_budget") && (
        <Alert>
          <AlertDescription>The estimate was above the budget, so this run may stop early.</AlertDescription>
        </Alert>
      )}
      {x.errorUnits > 0 && (
        <Alert>
          <AlertDescription>{x.errorUnits} units have an error instead of a score (no output or no captured content, an invalid judge answer, or a refusal). They are not counted in the means.</AlertDescription>
        </Alert>
      )}

      <section aria-label="Results" className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-xs text-muted-foreground">
              <th className="py-1 pr-3">Evaluator</th>
              <th className="pr-3">Scored</th>
              <th className="pr-3">Mean</th>
              <th className="pr-3">Pass rate</th>
              <th className="pr-3">Errors</th>
              <th>Judge cost</th>
            </tr>
          </thead>
          <tbody>
            {x.evaluators.map((e) => (
              <tr key={e.versionId} className="border-b">
                <td className="py-1 pr-3 font-medium">{e.name}</td>
                <td className="pr-3">{e.n}</td>
                <td className="pr-3">{e.mean === null ? "n/a" : e.mean.toFixed(3)}</td>
                <td className="pr-3">{pct(e.passRate)}</td>
                <td className="pr-3">{e.errors}</td>
                <td>{usd(e.costMicro)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 text-xs text-muted-foreground">
          Means and pass rates are descriptive. Confidence intervals and a significance verdict against a baseline come with the statistics step.
        </p>
        {x.cascade.items > 0 && (
          <p className="mt-1 text-xs text-muted-foreground">
            Cascade: {x.cascade.items} items judged by the cheap model, {x.cascade.escalated} escalated to the strong model; estimated saving {usd(x.cascade.savedMicro)}.
          </p>
        )}
      </section>

      <section aria-label="Items" className="space-y-2">
        <h3 className="font-medium">Items</h3>
        {outputs.map((r) => (
          <div key={r.id} className="rounded-xl border p-2 text-sm">
            <p className="font-mono text-xs">in: {r.input}</p>
            {r.expected && <p className="font-mono text-xs text-muted-foreground">expected: {r.expected}</p>}
            <p className="font-mono text-xs">out: {r.output ?? "(none)"}</p>
            <ul className="mt-1 flex flex-wrap gap-2 text-xs">
              {r.scores.map((s, i) => (
                <li key={i} className="rounded bg-muted px-1.5 py-0.5" title={s.reason ?? undefined}>
                  {s.evaluator}: {s.value === null ? (s.error ?? "error") : s.value}
                </li>
              ))}
            </ul>
          </div>
        ))}
        {pages > 1 && (
          <div className="flex items-center gap-3 text-sm">
            {page > 1 && <Link href={`?page=${page - 1}`}>Previous</Link>}
            <span>
              Page {page} of {pages}
            </span>
            {page < pages && <Link href={`?page=${page + 1}`}>Next</Link>}
          </div>
        )}
      </section>
    </div>
  );
}
