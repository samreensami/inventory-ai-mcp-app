import { CSV_COLUMNS, type ImportRow, MAX_CSV_CHARS, MAX_ROWS } from "./message";

// Step 12: reading the CSV that bulk_import_orders receives. Only the shape
// is checked here (size, quotes, header, row count): each row's values are
// checked by the consumer, so one bad row fails alone instead of the whole file.

export type ParsedCsv = { ok: true; rows: ImportRow[] } | { ok: false; error: string };

/**
 * Splits CSV text into records (RFC 4180): commas between fields, double
 * quotes around a field that holds a comma, quote or line break, and "" for
 * a quote inside one. Returns null if a quoted field never ends.
 */
export function splitCsv(text: string): string[][] | null {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === "") {
      quoted = true;
    } else if (ch === ",") {
      record.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (quoted) return null;
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

const isBlank = (record: string[]) => record.every((f) => f.trim() === "");

/** Checks the CSV's size, quotes, header and row count, and numbers its data rows from 1. */
export function parseImportCsv(text: string): ParsedCsv {
  if (text.length > MAX_CSV_CHARS) {
    return { ok: false, error: `The CSV is ${text.length} characters; the limit is ${MAX_CSV_CHARS}. Split it into smaller imports.` };
  }
  const records = splitCsv(text.replace(/^\uFEFF/, ""));
  if (!records) return { ok: false, error: "A quoted field in the CSV never ends. Check for a missing closing double quote." };
  // Blank lines at the end of the file are not rows.
  while (records.length > 0 && isBlank(records.at(-1)!)) records.pop();

  const header = records.shift()?.map((h) => h.trim().toLowerCase());
  if (!header || header.join(",") !== CSV_COLUMNS.join(",")) {
    return {
      ok: false,
      error: `The first line must be the header "${CSV_COLUMNS.join(",")}" (in that order), then one order per line.`,
    };
  }
  if (records.length === 0) return { ok: false, error: "The CSV has a header but no rows to import." };
  if (records.length > MAX_ROWS) {
    return { ok: false, error: `The CSV has ${records.length} rows; one import takes at most ${MAX_ROWS}. Split it into smaller imports.` };
  }
  return { ok: true, rows: records.map((fields, i) => ({ row: i + 1, fields: fields.slice(0, 20).map((f) => f.slice(0, 1000)) })) };
}
