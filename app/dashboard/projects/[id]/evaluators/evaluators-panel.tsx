"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { call, SELECT, TAP, TEXTAREA } from "../eval-client";

interface Evaluator {
  id: string;
  name: string;
  kind: "code" | "llm_judge";
  archived: boolean;
  version: { id: string; number: number; config: Record<string, unknown> };
}
interface Key {
  provider: string;
  last4: string;
  createdAt: string;
}
interface Rule {
  id: string;
  evaluatorId: string;
  evaluatorName: string;
  target: "trace" | "thread";
  filter: { name_contains?: string; errors_only?: boolean };
  sampleRate: number;
  enabled: boolean;
  lastSweptAt: string | null;
}

const TEMPLATES: Record<string, unknown> = {
  "Exact match": { type: "exact" },
  "Contains expected": { type: "contains" },
  Regex: { type: "regex", pattern: "^\\d+$" },
  "Tool call": { type: "tool_call", tool: "search" },
  "Max steps": { type: "step_count", max: 8 },
  "Loop detector": { type: "loop", max_repeats: 3 },
  "Max latency": { type: "latency", max_ms: 5000 },
  "Max cost": { type: "cost", max_usd: 0.05 },
  "No PII in output": { type: "pii" },
  "LLM judge (binary)": { type: "llm_judge", rubric: "The answer is correct and answers the question that was asked.", scale: { type: "binary" }, judge: { provider: "mock", model: "mock-judge" } },
  "LLM judge (1-4, cascade)": {
    type: "llm_judge",
    rubric: "Score how helpful and correct the answer is. 4 = fully correct and helpful, 1 = wrong or unhelpful.",
    scale: { type: "ordinal", min: 1, max: 4, pass_at: 3 },
    judge: { provider: "openai", model: "gpt-4o-mini" },
    strong: { provider: "openai", model: "gpt-4o" },
  },
};

export function EvaluatorsPanel({ projectId, evaluators, keys, rules }: { projectId: string; evaluators: Evaluator[]; keys: Key[]; rules: Rule[] }) {
  const router = useRouter();
  const base = `/api/dashboard/projects/${projectId}`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [provider, setProvider] = useState("openai");
  const [apiKey, setApiKey] = useState("");
  const [name, setName] = useState("");
  const [template, setTemplate] = useState("Exact match");
  const [config, setConfig] = useState(JSON.stringify(TEMPLATES["Exact match"], null, 2));
  const [ruleEval, setRuleEval] = useState("");
  const [target, setTarget] = useState<"trace" | "thread">("trace");
  const [rate, setRate] = useState("0.1");
  const [nameContains, setNameContains] = useState("");
  const [errorsOnly, setErrorsOnly] = useState(false);

  async function run<T>(fn: () => Promise<{ ok: true; data: T } | { ok: false; error: string }>, then?: (d: T) => void) {
    setBusy(true);
    setError(null);
    setNotice(null);
    const r = await fn();
    setBusy(false);
    if (!r.ok) return setError(r.error);
    then?.(r.data);
    router.refresh();
  }

  const createEvaluator = () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(config);
    } catch {
      return setError("The configuration is not valid JSON.");
    }
    return run(() => call(`${base}/evaluators`, "POST", { name: name.trim(), config: parsed }), () => setName(""));
  };

  const active = evaluators.filter((e) => !e.archived);

  return (
    <div className="mt-6 space-y-8">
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

      <section aria-label="Provider keys" className="space-y-3">
        <h3 className="font-medium">Provider keys (bring your own)</h3>
        <p className="text-sm text-muted-foreground">
          Used only to call your judge model. Stored encrypted; the key is never shown again and never written to logs. The `mock`
          judge needs no key (it is a deterministic test judge, not a quality signal).
        </p>
        {keys.length > 0 && (
          <ul className="space-y-1 text-sm">
            {keys.map((k) => (
              <li key={k.provider} className="flex items-center justify-between gap-2 rounded border p-2">
                <span>
                  {k.provider} <span className="font-mono text-xs text-muted-foreground">...{k.last4}</span>
                </span>
                <Button variant="outline" className={TAP} disabled={busy} onClick={() => run(() => call(`${base}/provider-keys/${k.provider}`, "DELETE"))}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-col gap-2 sm:flex-row">
          <select aria-label="Provider" className={`${SELECT} sm:w-40`} value={provider} onChange={(e) => setProvider(e.target.value)}>
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
          </select>
          <Input aria-label="API key" type="password" autoComplete="off" placeholder="API key" value={apiKey} onChange={(e) => setApiKey(e.target.value)} className={TAP} />
          <Button
            disabled={busy || apiKey.length < 8}
            className={TAP}
            onClick={() => run(() => call(`${base}/provider-keys`, "POST", { provider, api_key: apiKey }), () => setApiKey(""))}
          >
            Save key
          </Button>
        </div>
      </section>

      <section aria-label="Evaluators" className="space-y-3">
        <h3 className="font-medium">Evaluators</h3>
        {evaluators.length === 0 ? (
          <p className="text-sm text-muted-foreground">None yet.</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {evaluators.map((e) => (
              <li key={e.id} className="rounded border p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{e.name}</span>
                  <Badge variant="outline">{e.kind === "llm_judge" ? "LLM judge" : "code"}</Badge>
                  <span className="text-xs text-muted-foreground">v{e.version.number}</span>
                  {e.archived && <Badge variant="outline">archived</Badge>}
                </div>
                <pre className="mt-1 max-h-32 overflow-auto rounded bg-muted p-2 text-xs">{JSON.stringify(e.version.config, null, 2)}</pre>
                <div className="mt-2">
                  <Button variant="outline" className={TAP} disabled={busy} onClick={() => run(() => call(`${base}/evaluators/${e.id}`, "PATCH", { archived: !e.archived }))}>
                    {e.archived ? "Restore" : "Archive"}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="space-y-2 rounded-xl border p-3">
          <p className="text-sm font-medium">New evaluator</p>
          <Input aria-label="Evaluator name" placeholder="Name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} className={TAP} />
          <select
            aria-label="Template"
            className={SELECT}
            value={template}
            onChange={(e) => {
              setTemplate(e.target.value);
              setConfig(JSON.stringify(TEMPLATES[e.target.value], null, 2));
            }}
          >
            {Object.keys(TEMPLATES).map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          <textarea aria-label="Configuration (JSON)" className={TEXTAREA} rows={9} value={config} onChange={(e) => setConfig(e.target.value)} />
          <Button disabled={busy || name.trim() === ""} className={TAP} onClick={createEvaluator}>
            Create evaluator
          </Button>
        </div>
      </section>

      <section aria-label="Online evaluation" className="space-y-3">
        <h3 className="font-medium">Online evaluation</h3>
        <p className="text-sm text-muted-foreground">
          Scores a deterministic sample of finished traces or threads (idle for a minute, from the last 6 hours). Needs captured
          content for judges; code checks on latency, cost and steps work without it. Sweeps run when the job runner runs: after
          you press the button, after an experiment starts, and once a day on the free plan.
        </p>
        {rules.length > 0 && (
          <ul className="space-y-1 text-sm">
            {rules.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-2">
                <span>
                  {r.evaluatorName}: {r.target}s, {(r.sampleRate * 100).toFixed(0)}% sample
                  {r.filter.name_contains ? `, name contains "${r.filter.name_contains}"` : ""}
                  {r.filter.errors_only ? ", errors only" : ""}
                  {r.enabled ? "" : " (paused)"}
                </span>
                <span className="flex gap-2">
                  <Button variant="outline" className={TAP} disabled={busy} onClick={() => run(() => call(`${base}/online-evals/${r.id}`, "PATCH", { enabled: !r.enabled }))}>
                    {r.enabled ? "Pause" : "Resume"}
                  </Button>
                  <Button variant="outline" className={TAP} disabled={busy} onClick={() => run(() => call(`${base}/online-evals/${r.id}`, "DELETE"))}>
                    Delete
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
        <div className="grid gap-2 rounded-xl border p-3 sm:grid-cols-2">
          <select aria-label="Evaluator" className={SELECT} value={ruleEval} onChange={(e) => setRuleEval(e.target.value)}>
            <option value="">Choose an evaluator</option>
            {active.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
          <select aria-label="Target" className={SELECT} value={target} onChange={(e) => setTarget(e.target.value as "trace" | "thread")}>
            <option value="trace">Traces</option>
            <option value="thread">Threads (conversations)</option>
          </select>
          <Input aria-label="Sample rate (0 to 1)" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} className={TAP} />
          <Input aria-label="Name contains (optional)" placeholder="Name contains (optional)" value={nameContains} onChange={(e) => setNameContains(e.target.value)} className={TAP} />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={errorsOnly} onChange={(e) => setErrorsOnly(e.target.checked)} /> Errors only
          </label>
          <div className="flex gap-2">
            <Button
              disabled={busy || ruleEval === "" || !(Number(rate) > 0 && Number(rate) <= 1)}
              className={TAP}
              onClick={() =>
                run(() =>
                  call(`${base}/online-evals`, "POST", {
                    evaluator_id: ruleEval,
                    target,
                    sample_rate: Number(rate),
                    filter: { ...(nameContains.trim() ? { name_contains: nameContains.trim() } : {}), ...(errorsOnly ? { errors_only: true } : {}) },
                  }),
                )
              }
            >
              Add rule
            </Button>
            <Button variant="outline" disabled={busy || rules.length === 0} className={TAP} onClick={() => run(() => call(`${base}/online-evals/sweep`, "POST"), () => setNotice("A sweep was queued and the job runner was started."))}>
              Sweep now
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
