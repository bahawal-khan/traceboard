/**
 * RFC 4180 CSV reader for dataset import: quoted fields, doubled quotes, CRLF/LF, a header row. Bounded (size and rows), no
 * eval, no dependency. A malformed file is an error, never a silent partial import.
 */
export const CSV_LIMITS = { bytes: 1_000_000, rows: 2_000, columns: 30, cellChars: 8_000 } as const;

export class CsvError extends Error {
  constructor(public readonly code: "too_large" | "too_many_rows" | "too_many_columns" | "cell_too_long" | "unterminated_quote" | "empty" | "bad_header" | "ragged_row") {
    super(code);
    this.name = "CsvError";
  }
}

export function parseCsv(text: string): string[][] {
  if (text.length > CSV_LIMITS.bytes) throw new CsvError("too_large");
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let wasQuoted = false;
  const endCell = () => {
    if (cell.length > CSV_LIMITS.cellChars) throw new CsvError("cell_too_long");
    row.push(cell);
    cell = "";
    wasQuoted = false;
    if (row.length > CSV_LIMITS.columns) throw new CsvError("too_many_columns");
  };
  const endRow = () => {
    endCell();
    if (!(row.length === 1 && row[0] === "" && !wasQuoted)) rows.push(row);
    row = [];
    if (rows.length > CSV_LIMITS.rows + 1) throw new CsvError("too_many_rows");
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === "") {
      quoted = true;
      wasQuoted = true;
    } else if (ch === ",") endCell();
    else if (ch === "\n") endRow();
    else if (ch === "\r") {
      if (src[i + 1] === "\n") i++;
      endRow();
    } else cell += ch;
  }
  if (quoted) throw new CsvError("unterminated_quote");
  if (cell !== "" || row.length > 0) endRow();
  return rows;
}

export interface CsvItem {
  input: string;
  expected: string | null;
  metadata: Record<string, string>;
}

/** Header: `input` (required), `expected` (optional); every other column becomes metadata. */
export function csvToItems(text: string): CsvItem[] {
  const rows = parseCsv(text);
  if (rows.length === 0) throw new CsvError("empty");
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const iIn = header.indexOf("input");
  if (iIn < 0 || new Set(header).size !== header.length) throw new CsvError("bad_header");
  const iExp = header.indexOf("expected");
  const items: CsvItem[] = [];
  for (const r of rows.slice(1)) {
    if (r.length !== header.length) throw new CsvError("ragged_row");
    const input = r[iIn]!;
    if (input.trim() === "") continue;
    const metadata: Record<string, string> = {};
    header.forEach((h, j) => {
      if (j !== iIn && j !== iExp && r[j] !== "" && /^[a-z0-9_ .-]{1,40}$/.test(h)) metadata[h] = r[j]!;
    });
    items.push({ input, expected: iExp >= 0 && r[iExp] !== "" ? r[iExp]! : null, metadata });
  }
  if (items.length === 0) throw new CsvError("empty");
  return items;
}
