import { CsvError, csvToItems } from "@/lib/eval/csv";
import { contentAad, contentCipherFromEnv } from "@/lib/ingest/content";
import { QUOTAS } from "@/lib/quotas";
import { addItemsInput, createDatasetInput, EVAL_LIMITS, fromTracesInput, importCsvInput, uuid } from "@/lib/validation/eval";
import { projectId } from "@/lib/validation/projects";
import { ConflictError, LimitReachedError, NotFoundError, UnprocessableError } from "./errors";
import { eventsWithContent } from "./eval-events";
import { buildOnlineTarget } from "./eval-store";
import { withTenant, type ApiKeyCtx, type SessionCtx } from "./tenant";

export type EvalCtx = SessionCtx | ApiKeyCtx;

export function scope(ctx: EvalCtx, project: string): string {
  const pid = projectId.parse(project);
  if (!ctx.projectIds.includes(pid)) throw new NotFoundError();
  return pid;
}

export interface DatasetMeta {
  id: string;
  name: string;
  description: string;
  itemCount: number;
  createdAt: string;
}

const iso = (v: unknown) => new Date(v as string).toISOString();

export async function listDatasets(ctx: EvalCtx, project: string): Promise<DatasetMeta[]> {
  const pid = scope(ctx, project);
  const [rows] = await withTenant(ctx, (t) => [
    t`select d.id, d.name, d.description, d.created_at, (select count(*)::int from dataset_items i where i.dataset_id = d.id) as n
        from datasets d where d.project_id = ${pid}::uuid order by d.created_at desc, d.id`,
  ]);
  return rows.map((r) => ({ id: String(r.id), name: String(r.name), description: String(r.description), itemCount: Number(r.n), createdAt: iso(r.created_at) }));
}

export async function createDataset(ctx: EvalCtx, project: string, input: unknown): Promise<DatasetMeta> {
  const pid = scope(ctx, project);
  const v = createDatasetInput.parse(input ?? {});
  const [, rows] = await withTenant(ctx, (t) => [
    t`select pg_advisory_xact_lock(hashtextextended(${pid}::text, 11))`,
    t`with n as (select count(*)::int as c, count(*) filter (where name = ${v.name}::text)::int as same from datasets where project_id = ${pid}::uuid),
           ins as (insert into datasets (project_id, name, description)
                   select ${pid}::uuid, ${v.name}::text, ${v.description}::text from n where n.c < ${EVAL_LIMITS.datasetsPerProject}::int and n.same = 0
                   returning id, name, description, created_at)
       select n.c, n.same, ins.id, ins.name, ins.description, ins.created_at from n left join ins on true`,
  ]);
  const r = rows[0];
  if (!r) throw new NotFoundError();
  if (Number(r.same) > 0) throw new ConflictError("name_taken");
  if (r.id == null) throw new LimitReachedError("datasets_per_project");
  return { id: String(r.id), name: String(r.name), description: String(r.description), itemCount: 0, createdAt: iso(r.created_at) };
}

export async function deleteDataset(ctx: EvalCtx, project: string, dataset: string): Promise<void> {
  const pid = scope(ctx, project);
  const id = uuid.parse(dataset);
  const [rows] = await withTenant(ctx, (t) => [t`delete from datasets where id = ${id}::uuid and project_id = ${pid}::uuid returning 1 as ok`]);
  if (rows.length === 0) throw new NotFoundError();
}

export interface DatasetItemRow {
  id: string;
  input: unknown;
  expected: unknown;
  metadata: Record<string, unknown>;
  sourceTraceId: string | null;
}

export async function listItems(ctx: EvalCtx, project: string, dataset: string, page: { limit?: number; offset?: number } = {}): Promise<{ items: DatasetItemRow[]; total: number }> {
  const pid = scope(ctx, project);
  const id = uuid.parse(dataset);
  const limit = Math.min(Math.max(Math.floor(page.limit ?? 50) || 50, 1), 200);
  const offset = Math.min(Math.max(Math.floor(page.offset ?? 0) || 0, 0), QUOTAS.datasetItemsMax);
  const [d, rows, cnt] = await withTenant(ctx, (t) => [
    t`select 1 as ok from datasets where id = ${id}::uuid and project_id = ${pid}::uuid`,
    t`select id, input, expected, metadata, source_trace_id from dataset_items where dataset_id = ${id}::uuid and project_id = ${pid}::uuid order by created_at, id limit ${limit}::int offset ${offset}::int`,
    t`select count(*)::int as n from dataset_items where dataset_id = ${id}::uuid and project_id = ${pid}::uuid`,
  ]);
  if (d.length === 0) throw new NotFoundError();
  return {
    items: rows.map((r) => ({ id: String(r.id), input: r.input, expected: r.expected, metadata: (r.metadata ?? {}) as Record<string, unknown>, sourceTraceId: r.source_trace_id === null ? null : String(r.source_trace_id) })),
    total: Number(cnt[0]?.n ?? 0),
  };
}

interface NewItem {
  input: unknown;
  expected?: unknown;
  metadata?: Record<string, unknown>;
  sourceTraceId?: string;
}

/** Appends items up to QUOTAS.datasetItemsMax in one statement under the project's dataset lock. */
async function insertItems(ctx: EvalCtx, pid: string, dataset: string, items: readonly NewItem[]): Promise<number> {
  const payload = JSON.stringify(items.map((i) => ({ input: i.input, expected: i.expected ?? null, metadata: i.metadata ?? {}, source_trace_id: i.sourceTraceId ?? null })));
  const [, rows] = await withTenant(ctx, (t) => [
    t`select pg_advisory_xact_lock(hashtextextended(${pid}::text, 11))`,
    t`with d as (select id from datasets where id = ${dataset}::uuid and project_id = ${pid}::uuid),
           n as (select count(*)::int as c from dataset_items where dataset_id = ${dataset}::uuid and project_id = ${pid}::uuid),
           ins as (
             insert into dataset_items (dataset_id, project_id, input, expected, metadata, source_trace_id)
             select d.id, ${pid}::uuid, r.input, r.expected, coalesce(r.metadata, '{}'::jsonb), r.source_trace_id
               from d, n, jsonb_to_recordset(${payload}::jsonb) as r(input jsonb, expected jsonb, metadata jsonb, source_trace_id text)
              where n.c + ${items.length}::int <= ${QUOTAS.datasetItemsMax}::int
             returning 1)
       select (select count(*)::int from d) as found, (select count(*)::int from ins) as added`,
  ]);
  const r = rows[0];
  if (!r || Number(r.found) === 0) throw new NotFoundError();
  if (Number(r.added) === 0) throw new LimitReachedError("dataset_items");
  return Number(r.added);
}

export async function addItems(ctx: EvalCtx, project: string, dataset: string, input: unknown): Promise<{ added: number }> {
  const pid = scope(ctx, project);
  const id = uuid.parse(dataset);
  const v = addItemsInput.parse(input ?? {});
  return { added: await insertItems(ctx, pid, id, v.items.map((i) => ({ input: i.input, expected: i.expected, metadata: i.metadata }))) };
}

export async function importCsv(ctx: EvalCtx, project: string, dataset: string, input: unknown): Promise<{ added: number }> {
  const pid = scope(ctx, project);
  const id = uuid.parse(dataset);
  const v = importCsvInput.parse(input ?? {});
  let rows;
  try {
    rows = csvToItems(v.csv);
  } catch (e) {
    if (e instanceof CsvError) throw new UnprocessableError(`csv_${e.code}`);
    throw e;
  }
  return { added: await insertItems(ctx, pid, id, rows.map((r) => ({ input: r.input, expected: r.expected, metadata: r.metadata }))) };
}

/** Largest recorded output kept with an item imported from a trace. */
const RECORDED_OUTPUT_CHARS = 8_000;

/**
 * Makes dataset items from traces whose content was captured (and is still inside the 3-day content retention): the first
 * captured input is the item input, the last captured output is kept as the recorded output. Traces without readable
 * content are skipped and counted; nothing is guessed.
 */
export async function addFromTraces(ctx: EvalCtx, project: string, dataset: string, input: unknown): Promise<{ added: number; skipped: number }> {
  const pid = scope(ctx, project);
  const id = uuid.parse(dataset);
  const v = fromTracesInput.parse(input ?? {});
  const ids = [...new Set(v.trace_ids)];
  const [rows] = await withTenant(ctx, (t) => [eventsWithContent(t, pid, "trace", ids)]);
  const cipher = contentCipherFromEnv();
  const dec = (payload: unknown, eventId: string, field: "input" | "output"): string | undefined => {
    if (typeof payload !== "string" || !cipher) return undefined;
    try {
      return cipher.decrypt(payload, contentAad(pid, eventId, field));
    } catch {
      return undefined;
    }
  };
  const byTrace = new Map<string, Array<Record<string, unknown>>>();
  for (const r of rows) {
    const k = String(r.trace_id ?? "");
    if (!byTrace.has(k)) byTrace.set(k, []);
    byTrace.get(k)!.push(r);
  }
  const items: NewItem[] = [];
  for (const traceId of ids) {
    const evs = byTrace.get(traceId);
    const target = evs ? buildOnlineTarget("trace", evs, dec) : null;
    if (!target?.inputText) continue;
    items.push({ input: target.inputText, metadata: target.outputText ? { recorded_output: target.outputText.slice(0, RECORDED_OUTPUT_CHARS) } : {}, sourceTraceId: traceId });
  }
  if (items.length === 0) {
    await listItems(ctx, project, id, { limit: 1 }); // 404 for an unknown dataset, before reporting "nothing to add"
    return { added: 0, skipped: ids.length };
  }
  const added = await insertItems(ctx, pid, id, items);
  return { added, skipped: ids.length - added };
}
