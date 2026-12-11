"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { call, SELECT, TAP, usd } from "../eval-client";

interface Experiment {
  id: string;
  name: string;
  status: string;
  error: string | null;
  datasetName: string;
  budgetMicro: number;
  spentMicro: number;
  unitsTotal: number;
  scoredUnits: number;
  createdAt: string;
}

const WARNINGS: Record<string, string> = {
  estimate_exceeds_budget: "The estimate is above the budget: the run will stop when the budget is reached and keep the scores it has.",
  self_preference: "A judge is from the same model family as the app model. Judges tend to favour their own family; use a different family for the judge when you can.",
};

export function ExperimentsPanel({
  projectId,
  experiments,
  datasets,
  evaluators,
  maxBudgetUsd,
}: {
  projectId: string;
  experiments: Experiment[];
  datasets: Array<{ id: string; name: string; itemCount: number }>;
  evaluators: Array<{ id: string; name: string; kind: string }>;
  maxBudgetUsd: number;
}) {
  const router = useRouter();
  const base = `/api/dashboard/projects/${projectId}/experiments`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [dataset, setDataset] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [reps, setReps] = useState("1");
  const [budget, setBudget] = useState("0.50");
  const [startNow, setStartNow] = useState(true);

  async function create() {
    setBusy(true);
    setError(null);
    setNotice(null);
    const r = await call<{ id: string; estimate: { costMicro: number; units: number }; warnings: string[] }>(base, "POST", {
      name: name.trim(),
      dataset_id: dataset,
      evaluator_ids: picked,
      reps: Number(reps),
      budget_usd: Number(budget),
      outputs: "recorded",
    });
    if (!r.ok) {
      setBusy(false);
      return setError(r.error);
    }
    const warn = r.data.warnings.map((w) => WARNINGS[w] ?? w).join(" ");
    if (startNow) {
      const s = await call(`${base}/${r.data.id}/run`, "POST");
      if (!s.ok) setError(s.error);
    }
    setBusy(false);
    setNotice(`Estimated cost ${usd(r.data.estimate.costMicro)} for ${r.data.estimate.units} units.${warn ? ` ${warn}` : ""}`);
    setName("");
    router.refresh();
  }

  return (
    <div className="mt-6 space-y-6">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {notice && (
        <Alert>
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}
      <section aria-label="New experiment" className="space-y-2 rounded-xl border p-3">
        <p className="text-sm font-medium">New experiment on recorded outputs</p>
        <p className="text-xs text-muted-foreground">Scores the output stored with each dataset item (CSV column `output`, or a trace&apos;s recorded output).</p>
        <Input aria-label="Experiment name" placeholder="Name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} className={TAP} />
        <select aria-label="Dataset" className={SELECT} value={dataset} onChange={(e) => setDataset(e.target.value)}>
          <option value="">Choose a dataset</option>
          {datasets.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name} ({d.itemCount} items)
            </option>
          ))}
        </select>
        <fieldset className="space-y-1">
          <legend className="text-sm">Evaluators</legend>
          {evaluators.length === 0 && <p className="text-xs text-muted-foreground">Create an evaluator first.</p>}
          {evaluators.map((e) => (
            <label key={e.id} className="flex min-h-9 items-center gap-2 text-sm">
              <input type="checkbox" checked={picked.includes(e.id)} onChange={(ev) => setPicked((p) => (ev.target.checked ? [...p, e.id].slice(0, 5) : p.filter((x) => x !== e.id)))} />
              {e.name} <span className="text-xs text-muted-foreground">{e.kind === "llm_judge" ? "judge" : "code"}</span>
            </label>
          ))}
        </fieldset>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-sm">
            Repetitions (1 to 3)
            <Input inputMode="numeric" value={reps} onChange={(e) => setReps(e.target.value)} className={TAP} />
          </label>
          <label className="text-sm">
            Budget in USD (max {maxBudgetUsd})
            <Input inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} className={TAP} />
          </label>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} /> Start right away
        </label>
        <Button disabled={busy || name.trim() === "" || dataset === "" || picked.length === 0 || !(Number(budget) > 0 && Number(budget) <= maxBudgetUsd)} className={TAP} onClick={create}>
          Create experiment
        </Button>
      </section>

      {experiments.length === 0 ? (
        <p className="text-sm text-muted-foreground">No experiments yet.</p>
      ) : (
        <ul className="space-y-2">
          {experiments.map((x) => (
            <li key={x.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3">
              <div>
                <Link className="font-medium underline underline-offset-4" href={`/dashboard/projects/${projectId}/experiments/${x.id}`}>
                  {x.name}
                </Link>
                <p className="text-xs text-muted-foreground">
                  {x.datasetName}: {x.scoredUnits}/{x.unitsTotal} units, {usd(x.spentMicro)} of {usd(x.budgetMicro)}
                </p>
              </div>
              <Badge variant={x.status === "failed" ? "destructive" : "outline"}>{x.status}{x.error ? `: ${x.error}` : ""}</Badge>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
