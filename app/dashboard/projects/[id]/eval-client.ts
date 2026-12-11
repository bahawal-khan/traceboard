/** Small helpers shared by the Datasets, Evaluators and Experiments panels (client side). */
export type Result<T> = { ok: true; data: T } | { ok: false; error: string };

const MESSAGES: Record<string, string> = {
  limit_reached: "A limit of this project is reached (see Docs: storage caps). Delete something first.",
  invalid_request: "Check the values and try again.",
  unauthorized: "Your session expired. Please sign in again.",
  forbidden: "Request blocked. Reload the page and try again.",
  not_found: "That item no longer exists.",
  conflict: "That name is already taken, or the item is not in a state that allows this.",
  service_unavailable: "The database could not be reached. Try again in a moment.",
};

const CODES: Record<string, string> = {
  provider_key_missing: "Store a key for the judge's provider first (Evaluators tab).",
  judge_unpriced: "That judge model has no price in the price list, so a budget cannot be enforced. Pick a priced model.",
  no_outputs: "No item has an output yet.",
  no_recorded_outputs: "No dataset item has a recorded output. Import a CSV with an `output` column or build the dataset from traces with captured content.",
  empty_dataset: "The dataset has no items.",
  evaluator_archived: "An archived evaluator cannot be used.",
  kind_mismatch: "A new version must keep the evaluator's kind.",
  csv_bad_header: "The CSV needs a header row with an `input` column.",
  csv_too_large: "The CSV is larger than 1 MB.",
  csv_too_many_rows: "The CSV has more than 2,000 rows.",
  csv_ragged_row: "A row has a different number of columns than the header.",
  csv_empty: "The CSV has no usable rows.",
  csv_unterminated_quote: "A quoted cell is never closed.",
  csv_too_many_columns: "The CSV has too many columns.",
  csv_cell_too_long: "A cell is longer than 8,000 characters.",
  not_queued: "Outputs can only be submitted before the first run.",
  already_running: "The experiment is already running.",
  already_completed: "The experiment is complete.",
};

export async function call<T>(url: string, method: string, body?: unknown): Promise<Result<T>> {
  try {
    const res = await fetch(url, { method, headers: body === undefined ? undefined : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
    if (res.ok) return { ok: true, data };
    return { ok: false, error: (data.code && CODES[data.code]) || MESSAGES[data.error ?? ""] || "Something went wrong. Please try again." };
  } catch {
    return { ok: false, error: "Network error. Please try again." };
  }
}

export const usd = (micro: number): string => `$${(micro / 1_000_000).toFixed(micro >= 10_000 ? 2 : 4)}`;
export const pct = (v: number | null): string => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
export const TAP = "h-11 sm:h-9";
export const SELECT =
  "h-11 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 sm:h-9";
export const TEXTAREA =
  "w-full rounded-lg border border-input bg-transparent px-2.5 py-2 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50";
