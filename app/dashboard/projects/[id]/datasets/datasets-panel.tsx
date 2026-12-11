"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { call, TAP, TEXTAREA } from "../eval-client";

interface Dataset {
  id: string;
  name: string;
  description: string;
  itemCount: number;
  createdAt: string;
}
interface Item {
  id: string;
  input: unknown;
  expected: unknown;
}

const short = (v: unknown): string => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 140 ? `${s.slice(0, 140)}...` : s;
};

export function DatasetsPanel({ projectId, datasets }: { projectId: string; datasets: Dataset[] }) {
  const router = useRouter();
  const base = `/api/dashboard/projects/${projectId}/datasets`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [items, setItems] = useState<Item[] | null>(null);
  const [csv, setCsv] = useState("");
  const [traces, setTraces] = useState("");
  const [confirm, setConfirm] = useState<string | null>(null);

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

  async function show(id: string) {
    if (open === id) return setOpen(null);
    setOpen(id);
    setItems(null);
    const r = await call<{ items: Item[] }>(`${base}/${id}/items?limit=20`, "GET");
    if (r.ok) setItems(r.data.items);
    else setError(r.error);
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
      <section aria-label="New dataset" className="flex flex-col gap-2 sm:flex-row">
        <Input aria-label="Dataset name" placeholder="Dataset name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} className={TAP} />
        <Button disabled={busy || name.trim() === ""} className={TAP} onClick={() => run(() => call(base, "POST", { name: name.trim() }), () => setName(""))}>
          Create dataset
        </Button>
      </section>

      {datasets.length === 0 ? (
        <p className="text-sm text-muted-foreground">No datasets yet. Create one, then import a CSV or add traces.</p>
      ) : (
        <ul className="space-y-3">
          {datasets.map((d) => (
            <li key={d.id} className="rounded-xl border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-medium">{d.name}</p>
                  <p className="text-xs text-muted-foreground">{d.itemCount} items</p>
                </div>
                <div className="flex gap-2">
                  <Button variant="outline" className={TAP} onClick={() => show(d.id)}>
                    {open === d.id ? "Hide" : "Open"}
                  </Button>
                  {confirm === d.id ? (
                    <Button variant="destructive" disabled={busy} className={TAP} onClick={() => run(() => call(`${base}/${d.id}`, "DELETE"), () => setConfirm(null))}>
                      Confirm delete
                    </Button>
                  ) : (
                    <Button variant="outline" className={TAP} onClick={() => setConfirm(d.id)}>
                      Delete
                    </Button>
                  )}
                </div>
              </div>
              {open === d.id && (
                <div className="mt-3 space-y-4">
                  {items === null ? (
                    <p className="text-sm text-muted-foreground">Loading...</p>
                  ) : items.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No items yet.</p>
                  ) : (
                    <ul className="space-y-1 text-sm">
                      {items.map((i) => (
                        <li key={i.id} className="rounded border p-2">
                          <span className="font-mono text-xs">{short(i.input)}</span>
                          {i.expected !== null && i.expected !== undefined && <span className="block text-xs text-muted-foreground">expected: {short(i.expected)}</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="space-y-2">
                    <label className="text-sm font-medium" htmlFor={`csv-${d.id}`}>
                      Import CSV (header: input, expected, output; up to 2,000 rows, 1 MB)
                    </label>
                    <textarea id={`csv-${d.id}`} className={TEXTAREA} rows={5} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder={"input,expected,output\nWhat is 2+2?,4,4"} />
                    <Button
                      disabled={busy || csv.trim() === ""}
                      className={TAP}
                      onClick={() => run(() => call<{ added: number }>(`${base}/${d.id}/import`, "POST", { csv }), (r) => { setCsv(""); setNotice(`${r.added} items added.`); setOpen(null); })}
                    >
                      Import
                    </Button>
                  </div>
                  <div className="space-y-2">
                    <label className="text-sm font-medium" htmlFor={`tr-${d.id}`}>
                      Add from traces (trace ids, one per line; needs captured content, kept 3 days)
                    </label>
                    <textarea id={`tr-${d.id}`} className={TEXTAREA} rows={3} value={traces} onChange={(e) => setTraces(e.target.value)} />
                    <Button
                      disabled={busy || traces.trim() === ""}
                      className={TAP}
                      onClick={() =>
                        run(
                          () => call<{ added: number; skipped: number }>(`${base}/${d.id}/from-traces`, "POST", { trace_ids: traces.split(/\s+/).filter(Boolean).slice(0, 100) }),
                          (r) => { setTraces(""); setNotice(`${r.added} items added, ${r.skipped} traces skipped (no captured content).`); setOpen(null); },
                        )
                      }
                    >
                      Add traces
                    </Button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
