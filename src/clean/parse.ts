import Papa from 'papaparse';
import * as XLSX from 'xlsx';
import { parquetMetadata, parquetReadObjects, type FileMetaData } from 'hyparquet';
import type { Cell, RawTable } from './types';
import { extension, SUPPORTED_LABEL } from './formats';

/**
 * Reads a dataset file into a table. Values are kept close to how they were
 * written; cleaning decides what they mean.
 */

const NUMBER_LIKE = /^-?\d[\d,]*(\.\d+)?$/;
const fmt = (n: number) => n.toLocaleString('en-US');

/**
 * Column names longer than this are shortened. The summary sent to the AI allows 120 letters per name, and charts
 * find columns by their exact name, so a longer name could never be charted. (The room left over is for " (2)".)
 */
export const MAX_NAME = 110;

const WORKBOOK = ['.xlsx', '.xlsm', '.xlsb', '.xls', '.ods'];
const TEXT = ['.csv', '.tsv', '.txt'];

export async function readFile(fileName: string, data: ArrayBuffer): Promise<RawTable> {
  const ext = extension(fileName);
  if (data.byteLength === 0) throw new Error(`${fileName} is empty.`);
  if (!WORKBOOK.includes(ext) && !TEXT.includes(ext) && !['.json', '.jsonl', '.ndjson', '.parquet', ''].includes(ext)) {
    throw new Error(`${fileName} isn't a file type we can read yet. Try ${SUPPORTED_LABEL}.`);
  }

  // Look at the first bytes: files are often named for one format but saved in another.
  const kind = sniff(data);
  if (kind === 'gzip') throw new Error(`${fileName} is compressed (zipped). Unzip it first, then upload the file inside.`);
  if (kind === 'pdf') throw new Error(`${fileName} is really a PDF, not a table. Save the table as ${SUPPORTED_LABEL} and upload that.`);
  if (kind === 'parquet') return parseParquet(fileName, data);
  if (kind === 'zip' || kind === 'ole') {
    const notes = WORKBOOK.includes(ext) ? [] : [`This file is named "${ext || 'with no ending'}" but is really a spreadsheet workbook, so we read it as one.`];
    return parseWorkbook(fileName, data, notes);
  }
  if (ext === '.parquet') throw new Error(`${fileName} couldn't be read as Parquet. It may be damaged or cut short.`);

  const { text, note } = decodeText(data);
  const notes = note ? [note] : [];
  if (WORKBOOK.includes(ext)) {
    // Old ".xls" exports are often really web pages or plain text. SheetJS reads web pages; text we read ourselves,
    // so values like "00123" stay as written.
    if (/^\s*</.test(text.slice(0, 1000))) return parseWorkbook(fileName, data, notes);
    notes.push(`This file is named "${ext}" but holds plain text, not a workbook, so we read it as text.`);
    return withNotes(parseCsv(fileName, text), notes);
  }
  if (ext === '.json' || ext === '.jsonl' || ext === '.ndjson' || (ext === '' && /^\s*[[{]/.test(text.slice(0, 1000)))) {
    return withNotes(parseJsonText(fileName, text), notes);
  }
  return withNotes(parseCsv(fileName, text, ext === '.tsv' ? '\t' : undefined), notes);
}

function withNotes(t: RawTable, notes: string[]): RawTable {
  t.readNotes.unshift(...notes);
  return t;
}

type Kind = 'zip' | 'ole' | 'parquet' | 'gzip' | 'pdf' | null;

function sniff(data: ArrayBuffer): Kind {
  const b = new Uint8Array(data, 0, Math.min(8, data.byteLength));
  const starts = (...sig: number[]) => sig.every((x, i) => b[i] === x);
  if (starts(0x50, 0x4b, 0x03, 0x04)) return 'zip'; // .xlsx, .ods (and other zipped files)
  if (starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) return 'ole'; // old .xls, or a password-locked .xlsx
  if (starts(0x1f, 0x8b)) return 'gzip';
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return 'pdf';
  if (data.byteLength >= 12 && starts(0x50, 0x41, 0x52, 0x31)) {
    const end = new Uint8Array(data, data.byteLength - 4, 4);
    if (end[0] === 0x50 && end[1] === 0x41 && end[2] === 0x52 && end[3] === 0x31) return 'parquet';
  }
  return null;
}

/* ------------------------------------------------------------- encoding */

/**
 * Most files are UTF-8. Excel's "Unicode Text" is UTF-16, often with no marker at the start. Older Excel and Windows
 * exports are often Windows-1252, where "é" is one byte that UTF-8 can't read. We only switch to Windows-1252 when
 * the file shows no sign of UTF-8 at all, so a UTF-8 file with a few damaged bytes stays UTF-8 (the broken
 * characters are then dealt with by cleaning, in plain view).
 */
export function decodeText(data: ArrayBuffer): { text: string; note?: string } {
  const head = new Uint8Array(data, 0, Math.min(data.byteLength, 4000));
  if (head[0] === 0xff && head[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(data) };
  if (head[0] === 0xfe && head[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(data) };
  if (!(head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf)) {
    const utf16 = utf16Guess(head);
    if (utf16) return { text: new TextDecoder(utf16).decode(data) };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(data) };
  } catch {
    const sample = new Uint8Array(data, 0, Math.min(data.byteLength, 2_000_000));
    let utf8Signs = 0;
    for (let i = 0; i < sample.length - 1; i++) {
      const b = sample[i];
      // A lead byte followed by the right number of continuation bytes is a well-formed UTF-8 character.
      const need = b >= 0xc2 && b <= 0xdf ? 1 : b >= 0xe0 && b <= 0xef ? 2 : b >= 0xf0 && b <= 0xf4 ? 3 : 0;
      if (need === 0) continue;
      let ok = true;
      for (let k = 1; k <= need; k++) if ((sample[i + k] & 0xc0) !== 0x80) ok = false;
      if (ok) {
        utf8Signs++;
        i += need;
      }
    }
    if (utf8Signs > 0) return { text: new TextDecoder('utf-8').decode(data) };
    return {
      text: new TextDecoder('windows-1252').decode(data),
      note: 'This file was saved in an older Windows text format. We read it that way, so letters like "é" come out right.',
    };
  }
}

/** UTF-16 text without a marker: in Western text every other byte is zero. */
function utf16Guess(b: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  const n = b.length & ~1;
  if (n < 4) return null;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < n; i += 2) {
    if (b[i] === 0) even++;
    if (b[i + 1] === 0) odd++;
  }
  const pairs = n / 2;
  if (odd > pairs * 0.3 && even < pairs * 0.05) return 'utf-16le';
  if (even > pairs * 0.3 && odd < pairs * 0.05) return 'utf-16be';
  return null;
}

/* ------------------------------------------------------------------ CSV */

const DELIMITER_NAMES: Record<string, string> = { '\t': 'tabs', ';': 'semicolons', '|': 'bars (|)' };

export function parseCsv(fileName: string, text: string, hint?: string): RawTable {
  const readNotes: string[] = [];
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // Excel writes "sep=;" as the first line to say which separator the file uses.
  let delimiter: string | undefined;
  const sep = /^sep=(.)\r?\n/i.exec(text);
  if (sep) {
    delimiter = sep[1];
    text = text.slice(sep[0].length);
  } else if (hint && text.slice(0, text.search(/\r?\n|$/)).includes(hint)) {
    delimiter = hint;
  }
  if (text.includes('\r') && !text.includes('\n')) {
    readNotes.push(`This file uses an old Mac style of line breaks, which some programs read as one long line. We read it row by row, so nothing is lost.`);
  }
  let parsed = Papa.parse<string[]>(text, { skipEmptyLines: 'greedy', delimiter });

  // A value that starts with a quote mark that never closes makes everything after it one giant value. Read
  // that quote mark as part of the value instead, so the rest of the file stays in its rows.
  const stray: string[] = [];
  for (let tries = 0; tries < 50 && parsed.errors.some((e) => e.code === 'MissingQuotes'); tries++) {
    const d = parsed.meta.delimiter || ',';
    const at = openQuoteAt(text, d);
    if (at < 0) break;
    let end = at + 1;
    while (end < text.length && text[end] !== d && text[end] !== '\n' && text[end] !== '\r') end++;
    const raw = text.slice(at, end);
    stray.push(raw);
    text = `${text.slice(0, at)}"${raw.replace(/"/g, '""')}"${text.slice(end)}`;
    parsed = Papa.parse<string[]>(text, { skipEmptyLines: 'greedy', delimiter: d });
  }
  if (stray.length > 0) {
    const ex = stray[0].length > 40 ? `${stray[0].slice(0, 40)}…` : stray[0];
    readNotes.push(`${stray.length === 1 ? 'A value starts' : `${fmt(stray.length)} values start`} with a quote mark that never closes, like ${ex}. We kept the quote mark as part of the value, so the rows after it are read normally.`);
  }

  let grid: unknown[][] = parsed.data;
  const used = parsed.meta.delimiter;
  if (!delimiter && used && looksLikeOneColumn(grid)) {
    // Commas inside sentences, not a separator: a single column of text.
    const none = ['\u0001', '\u0002', '\u001f', '\u001e'].find((c) => !text.includes(c)) ?? '\u0001';
    grid = Papa.parse<string[]>(text, { skipEmptyLines: 'greedy', delimiter: none }).data;
  } else if (used && used !== ',') {
    const name = DELIMITER_NAMES[used] ?? `"${used}"`;
    readNotes.push(`Values in this file are separated by ${name} instead of commas. We read them correctly.`);
  }
  if (grid.length >= 2 && grid.every((r) => r.length === 1)) {
    const aligned = splitAligned(grid as string[][]);
    if (aligned) {
      grid = aligned;
      readNotes.push('The columns in this file are lined up with spaces. We split them where the spaces are.');
    }
  }
  return fromGrid(fileName, grid, readNotes);
}

/**
 * Where a quoted value opens and never closes, read the way Papa Parse reads: a quote at the start of a value opens
 * it; it closes at a quote followed by the separator, a line break or the end ("" is a quote mark inside it).
 */
function openQuoteAt(text: string, d: string): number {
  let i = 0;
  let fieldStart = true;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (fieldStart && c === '"') {
      const open = i;
      let j = i + 1;
      for (;;) {
        const q = text.indexOf('"', j);
        if (q < 0) return open;
        if (text[q + 1] === '"') {
          j = q + 2;
          continue;
        }
        let k = q + 1;
        while (text[k] === ' ') k++;
        if (k >= n || text.startsWith(d, k) || text[k] === '\n' || text[k] === '\r') {
          i = q + 1;
          break;
        }
        j = q + 1;
      }
      fieldStart = false;
      continue;
    }
    if (text.startsWith(d, i)) {
      fieldStart = true;
      i += d.length;
      continue;
    }
    fieldStart = c === '\n' || c === '\r';
    i++;
  }
  return -1;
}

/** One name on the first line, then rows that split into different numbers of pieces: sentences, not a table. */
function looksLikeOneColumn(grid: unknown[][]): boolean {
  if (grid.length < 3 || grid[0].length !== 1) return false;
  const counts = new Map<number, number>();
  const rest = grid.slice(1, 1001);
  for (const r of rest) counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
  const modal = Math.max(...counts.values());
  return modal / rest.length < 0.6;
}

/** Text whose columns are lined up with runs of spaces, like a printed report. */
function splitAligned(grid: string[][]): string[][] | null {
  const lines = grid.map((r) => String(r[0] ?? '').trim());
  const pieces = (l: string) => l.split(/ {2,}|\t+/);
  const k = pieces(lines[0]).length;
  if (k < 2) return null;
  const sample = lines.slice(0, 200);
  const same = sample.filter((l) => pieces(l).length === k).length;
  if (same / sample.length < 0.9) return null;
  return lines.map(pieces);
}

/* ---------------------------------------------------------------- Excel */

const EXCEL_ERRORS: Record<number, string> = { 0: '#NULL!', 7: '#DIV/0!', 15: '#VALUE!', 23: '#REF!', 29: '#NAME?', 36: '#NUM!', 42: '#N/A', 43: '#GETTING_DATA' };

function parseWorkbook(fileName: string, data: ArrayBuffer, readNotes: string[]): RawTable {
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(data, { type: 'array', dense: true, cellNF: true, cellDates: false });
  } catch (err) {
    const m = err instanceof Error ? err.message : '';
    if (/password|encrypt/i.test(m)) throw new Error(`${fileName} is locked with a password. Open it in Excel, remove the password, save it, and upload it again.`);
    throw new Error(`${fileName} couldn't be opened as a spreadsheet. It may be damaged, or saved in a format we can't read.`);
  }
  const date1904 = !!wb.Workbook?.WBProps?.date1904;
  const sheets = wb.SheetNames.map((name, i) => ({ name, hidden: (wb.Workbook?.Sheets?.[i]?.Hidden ?? 0) !== 0, ...sheetGrid(wb.Sheets[name], date1904) })).filter((s) => s.grid.length > 0);
  if (sheets.length === 0) throw new Error(`${fileName} has no filled-in cells.`);

  // The main table: the first visible sheet that isn't tiny next to the others (a cover page or a few notes).
  const visible = sheets.filter((s) => !s.hidden);
  const pool = visible.length > 0 ? visible : sheets;
  const biggest = Math.max(...pool.map((s) => s.cells));
  const used = pool.find((s) => s.cells >= biggest * 0.2)!;
  const others = sheets.filter((s) => s !== used);
  if (others.length > 0) {
    const list = others.map((s) => `"${s.name}"${s.hidden ? ' (hidden)' : ''}`).join(', ');
    const why = used !== sheets[0] ? ', the one that holds the main table' : '';
    readNotes.push(`This workbook has ${sheets.length} sheets with data. We cleaned "${used.name}"${why}. The others (${list}) were not read.`);
  }
  if (used.merged > 0) readNotes.push('Some cells were merged across several rows or columns in Excel. We copied the value into each of those cells, so every row has it.');
  if (used.uncalculated > 0) {
    readNotes.push(`${fmt(used.uncalculated)} ${used.uncalculated === 1 ? 'cell holds a formula' : 'cells hold formulas'} that were never worked out when the file was saved, so ${used.uncalculated === 1 ? 'it is' : 'they are'} empty here. Open the file in Excel, save it, and upload it again to get those values.`);
  }
  if (used.errors > 0) readNotes.push(`${fmt(used.errors)} ${used.errors === 1 ? 'cell shows' : 'cells show'} an Excel error, like "${used.firstError}". We kept ${used.errors === 1 ? 'it' : 'them'} as written.`);
  if (used.percent > 0) readNotes.push('Some numbers are shown as percents in Excel (like 15%). We kept the number underneath (0.15).');
  return fromGrid(fileName, used.grid, readNotes);
}

/** A sheet as rows of values, in sheet order, with blank rows left out. */
function sheetGrid(ws: XLSX.WorkSheet | undefined, date1904: boolean) {
  const stats = { cells: 0, merged: 0, uncalculated: 0, errors: 0, firstError: '', percent: 0 };
  if (!ws) return { grid: [] as unknown[][], ...stats };
  const data = (ws['!data'] ?? []) as (XLSX.CellObject | undefined)[][];
  const ref = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']) : null;
  const r0 = ref?.s.r ?? 0;
  const c0 = ref?.s.c ?? 0;

  const cellValue = (cell: XLSX.CellObject | undefined): unknown => {
    if (!cell) return null;
    if (cell.f !== undefined && cell.v === undefined) {
      stats.uncalculated++;
      return null;
    }
    if (cell.v === undefined || cell.v === null || cell.t === 'z') return null;
    if (cell.t === 'e') {
      stats.errors++;
      const text = cell.w ?? EXCEL_ERRORS[cell.v as number] ?? '#ERROR';
      stats.firstError ||= text;
      return text;
    }
    if (cell.t === 'n' && typeof cell.v === 'number') {
      if (typeof cell.z === 'string' && XLSX.SSF.is_date(cell.z)) return excelDate(cell.v, date1904);
      if (typeof cell.z === 'string' && cell.z.includes('%')) stats.percent++;
      return cell.v;
    }
    if (cell.t === 'd' && cell.v instanceof Date) return cell.v;
    return cell.v;
  };

  // Every row keeps its place in the sheet until merged cells are filled in.
  const rows: unknown[][] = [];
  let width = 0;
  for (let R = r0; R < data.length; R++) {
    const src = data[R];
    const row: unknown[] = [];
    if (src) for (let C = c0; C < src.length; C++) row.push(cellValue(src[C]));
    while (row.length > 0 && !filledIn(row[row.length - 1])) row.pop();
    if (row.length > width) width = row.length;
    rows.push(row);
  }

  for (const m of ws['!merges'] ?? []) {
    const sr = m.s.r - r0;
    const sc = m.s.c - c0;
    const er = m.e.r - r0;
    const ec = m.e.c - c0;
    const v = rows[sr]?.[sc];
    if (sr < 0 || sc < 0 || !filledIn(v)) continue;
    if (sr === er && ec > sc) {
      // A heading over several columns. (A title across the top of the sheet, alone on its row, is left alone.)
      const row = rows[sr];
      if (row.filter(filledIn).length < 2) continue;
      for (let c = sc + 1; c <= ec; c++) {
        if (filledIn(row[c])) continue;
        while (row.length <= c) row.push(null);
        row[c] = v;
        stats.merged++;
      }
      if (row.length > width) width = row.length;
    } else if (sc === ec && er > sr && typeof v === 'string') {
      // A label over several rows. (Numbers are not copied: a merged total would be counted again for each row.)
      for (let r = sr + 1; r <= er && r < rows.length; r++) {
        const row = rows[r];
        if (filledIn(row[sc])) continue;
        while (row.length <= sc) row.push(null);
        row[sc] = v;
        stats.merged++;
      }
    }
  }

  const grid: unknown[][] = [];
  for (const row of rows) {
    if (!row.some(filledIn)) continue;
    stats.cells += row.filter(filledIn).length;
    while (row.length < width) row.push(null);
    grid.push(row);
  }
  return { grid, ...stats };
}

/** An Excel date number as text, the way it is shown: "2024-01-15", "2024-01-15 13:30:00", or a time "12:00:00". */
function excelDate(v: number, date1904: boolean): string | number {
  const d = XLSX.SSF.parse_date_code(v, { date1904 }) as { y: number; m: number; d: number; H: number; M: number; S: number } | null;
  if (!d) return v;
  const p = (n: number) => String(n).padStart(2, '0');
  const time = `${p(d.H)}:${p(d.M)}:${p(Math.floor(d.S))}`;
  if (v >= 0 && v < 1) return time;
  const date = `${String(d.y).padStart(4, '0')}-${p(d.m)}-${p(d.d)}`;
  return d.H || d.M || d.S ? `${date} ${time}` : date;
}

/* ----------------------------------------------------------------- JSON */

/** Whole numbers too long to hold exactly (IDs like 12345678901234567890) are kept as written, as text. */
const LONG_DIGITS = /\d{16,}/;
function jsonParse(text: string): unknown {
  if (!LONG_DIGITS.test(text)) return JSON.parse(text);
  const keep = (_k: string, v: unknown, ctx?: { source?: string }) =>
    typeof v === 'number' && !Number.isSafeInteger(v) && ctx?.source && /^-?\d+$/.test(ctx.source) ? ctx.source : v;
  return JSON.parse(text, keep as (k: string, v: unknown) => unknown);
}

function parseJsonText(fileName: string, text: string): RawTable {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const readNotes: string[] = [];
  let value: unknown;
  try {
    value = jsonParse(text);
  } catch (err) {
    // Not one JSON value: try one JSON record per line (JSON Lines), skipping lines that can't be read.
    const records: unknown[] = [];
    const bad: number[] = [];
    text.split(/\r?\n/).forEach((line, i) => {
      if (line.trim() === '') return;
      try {
        records.push(jsonParse(line));
      } catch {
        bad.push(i + 1);
      }
    });
    if (records.length > 0 && records.length >= bad.length) {
      if (bad.length > 0) {
        const where = bad.length === 1 ? `line ${bad[0]}` : `${fmt(bad.length)} lines, like line ${bad[0]}`;
        readNotes.push(`Some lines weren't readable records (${where}), so we skipped them.`);
      }
      value = records;
    } else if (!/^\s*[[{]/.test(text.slice(0, 1000))) {
      // Named .json but holds a plain table.
      const t = parseCsv(fileName, text);
      t.readNotes.unshift('This file is named ".json" but holds a plain table, so we read it as one.');
      return t;
    } else {
      const pos = err instanceof Error ? /position (\d+)/.exec(err.message) : null;
      const line = pos ? text.slice(0, Number(pos[1])).split('\n').length : 0;
      throw new Error(`${fileName} couldn't be read as JSON. It may be cut short or damaged${line ? ` near line ${fmt(line)}` : ''}.`);
    }
  }
  const found = findTable(value, readNotes, 0);
  if ('grid' in found) return fromGrid(fileName, found.grid, readNotes);
  if (found.records.length === 0) throw new Error(`${fileName} has no records in it.`);
  return fromRecords(fileName, found.records, readNotes);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !ArrayBuffer.isView(v);
const isScalar = (v: unknown) => v === null || typeof v !== 'object';
const DIGITS = /^\d+$/;

/**
 * A dataset is usually a list of records, sometimes wrapped in an object like {"data": [...]}. Other shapes we
 * line up into rows: a list of lists (the first one holding names), columns stored as lists ({"age": [31, 40]}),
 * pandas' {"columns": [...], "data": [[...]]}, and records filed under a name ({"ana": {...}, "bo": {...}}).
 */
function findTable(value: unknown, notes: string[], depth: number): { records: unknown[] } | { grid: unknown[][] } {
  if (Array.isArray(value)) {
    const lists = value.filter(Array.isArray);
    if (lists.length > 0 && lists.length === value.filter((v) => v !== null).length) return { grid: lists };
    return { records: value };
  }
  if (!isPlainObject(value)) {
    if (value === null || value === undefined) return { records: [] };
    return { records: [value] };
  }
  const entries = Object.entries(value);

  if (Array.isArray(value.columns) && Array.isArray(value.data) && value.data.length > 0 && value.data.every(Array.isArray)) {
    return { grid: [value.columns, ...(value.data as unknown[][])] };
  }

  if (entries.length >= 2) {
    const len = Array.isArray(entries[0][1]) ? entries[0][1].length : -1;
    if (len > 0 && entries.every(([, v]) => Array.isArray(v) && v.length === len && v.every(isScalar))) {
      notes.push('This file stores each column as its own list. We lined them up into rows.');
      return { records: Array.from({ length: len }, (_, i) => Object.fromEntries(entries.map(([k, v]) => [k, (v as unknown[])[i]]))) };
    }
  }

  const lists = entries.filter(([, v]) => Array.isArray(v) && v.length > 0) as [string, unknown[]][];
  if (lists.length > 0) {
    const [key, list] = lists.sort((a, b) => b[1].length - a[1].length)[0];
    notes.push(`The records were inside "${key}" in this file. We read that list.`);
    return findTable(list, [], depth + 1);
  }

  const groups = entries.filter(([, v]) => isPlainObject(v)) as [string, Record<string, unknown>][];
  if (entries.length === 1 && groups.length === 1 && depth < 3) {
    notes.push(`The records were inside "${groups[0][0]}" in this file. We read what was there.`);
    return findTable(groups[0][1], notes, depth + 1);
  }
  if (entries.length >= 2 && groups.length >= entries.length * 0.8) {
    const inner = groups.map(([, v]) => v);
    // pandas' default: {"column": {"0": value, "1": value}}. The inner names are row numbers.
    const rowNumbers = inner.every((o) => Object.keys(o).length > 0 && Object.keys(o).every((k) => DIGITS.test(k)) && Object.values(o).every(isScalar));
    if (rowNumbers && !groups.every(([k]) => DIGITS.test(k))) {
      const ids: string[] = [];
      const seen = new Set<string>();
      for (const o of inner) for (const k of Object.keys(o)) if (!seen.has(k)) seen.add(k), ids.push(k);
      notes.push('This file stores each column as its own group of values. We lined them up into rows.');
      return { records: ids.map((id) => Object.fromEntries(groups.map(([c, o]) => [c, o[id]]))) };
    }
    const taken = new Set(inner.flatMap((o) => Object.keys(o)));
    const keyName = ['id', 'key', 'name', 'Record'].find((n) => !taken.has(n)) ?? 'Record name';
    notes.push(`Each record in this file was filed under a name (like "${groups[0][0]}"). We put those names in a column called "${keyName}".`);
    return { records: groups.map(([k, o]) => ({ [keyName]: k, ...o })) };
  }
  return { records: [value] };
}

/* -------------------------------------------------------------- Parquet */

async function parseParquet(fileName: string, data: ArrayBuffer): Promise<RawTable> {
  let records: Record<string, unknown>[];
  let metadata: FileMetaData;
  try {
    metadata = parquetMetadata(data);
    records = await parquetReadObjects({ file: data, metadata });
  } catch (err) {
    const m = err instanceof Error ? err.message : '';
    const codec = /compression codec:?\s*(\w+)/i.exec(m);
    if (codec) {
      throw new Error(`${fileName} is squeezed with a kind of compression (${codec[1]}) we can't open yet. Save it again with "snappy" compression, or as CSV, and upload it again.`);
    }
    throw new Error(`${fileName} couldn't be read as Parquet. It may be damaged or cut short.`);
  }
  if (records.length === 0) throw new Error(`${fileName} has column names but no rows.`);

  // Times of day come out as a count of milli/micro/nanoseconds since midnight. Show them as times.
  const perSecond: Record<string, number> = { MILLIS: 1e3, MICROS: 1e6, NANOS: 1e9 };
  const times = new Map<string, number>();
  for (const el of metadata.schema) {
    const unit = el.logical_type?.type === 'TIME' ? (el.logical_type as { unit?: string }).unit : el.converted_type === 'TIME_MILLIS' ? 'MILLIS' : el.converted_type === 'TIME_MICROS' ? 'MICROS' : undefined;
    if (unit && perSecond[unit]) times.set(el.name, perSecond[unit]);
  }
  if (times.size > 0) {
    const p = (n: number) => String(n).padStart(2, '0');
    for (const r of records) {
      for (const [name, per] of times) {
        const v = r[name];
        if (typeof v !== 'number' && typeof v !== 'bigint') continue;
        const ms = Math.round((Number(v) / per) * 1000);
        const s = Math.floor(ms / 1000);
        const frac = ms % 1000;
        r[name] = `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}${frac ? `.${String(frac).padStart(3, '0')}` : ''}`;
      }
    }
  }
  return fromRecords(fileName, records, []);
}

/* -------------------------------------------------------------- shared */

/** Turns any value a reader gives us into a cell: text, a number, or empty. */
function toCell(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v === '' ? null : v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : String(v);
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    const iso = v.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ');
  }
  return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? (Number.isSafeInteger(Number(x)) ? Number(x) : String(x)) : x));
}

/** For readers that give rows of values (CSV, Excel): decide if the first row is column names. */
/** Words that name a unit of measure, as found in a units row under the column names. */
const UNIT_WORD =
  /\b(mm|cm|m|km|in|inch(es)?|ft|feet|mi|miles?|mg|g|kg|grams?|kilos?|lbs?|pounds?|oz|tons?|tonnes?|ml|l|litres?|liters?|gal|gallons?|s|sec|secs|seconds?|mins?|minutes?|h|hrs?|hours?|days?|weeks?|months?|years?|yrs?|usd|eur|gbp|inr|dollars?|euros?|rupees?|thousands?|millions?|billions?|percent|pct|degrees?|c|f|kwh|mw|kw|w|bpm|mph|kph|kmh|units?|count|per|ppm|db|hz|ghz|mb|gb|tb)\b/i;

const filledIn = (v: unknown) => v !== null && v !== undefined && String(v).trim() !== '';
const isTextLabel = (v: unknown) => typeof v === 'string' && v.trim() !== '' && !NUMBER_LIKE.test(v.trim());
const isNumberish = (v: unknown) => typeof v === 'number' || (typeof v === 'string' && NUMBER_LIKE.test(v.trim()));
const isYear = (v: unknown) => /^(1[89]|20)\d\d$/.test(String(v ?? '').trim());

/** Most values in this column, below row `from`, are numbers. */
function numericBelow(grid: unknown[][], from: number, col: number): boolean {
  let filled = 0;
  let nums = 0;
  for (let r = from; r < Math.min(grid.length, from + 50); r++) {
    const v = grid[r]?.[col];
    if (!filledIn(v)) continue;
    filled++;
    if (isNumberish(v)) nums++;
  }
  return filled > 0 && nums / filled >= 0.8;
}

/**
 * Years used as column names ("Country, 2019, 2020, 2021", as in World Bank style tables): two or more years
 * in order, over columns of numbers that are not years themselves. Returns the positions of those years.
 */
function yearNames(grid: unknown[][], r: number): Set<number> {
  const row = grid[r];
  const at: number[] = [];
  row.forEach((v, i) => {
    if (filledIn(v) && isYear(v)) at.push(i);
  });
  const hasLabel = row.some(isTextLabel);
  if (at.length < (hasLabel ? 2 : 3)) return new Set();
  const years = at.map((i) => Number(String(row[i]).trim()));
  const up = years.every((y, k) => k === 0 || y > years[k - 1]);
  const down = years.every((y, k) => k === 0 || y < years[k - 1]);
  if (!up && !down) return new Set();
  const below = grid.slice(r + 1, r + 51);
  let filled = 0;
  let yearLike = 0;
  for (const b of below) {
    for (const i of at) {
      if (!filledIn(b[i])) continue;
      filled++;
      if (isYear(b[i])) yearLike++;
    }
  }
  if (filled === 0 || yearLike / filled >= 0.5) return new Set();
  return new Set(at);
}

/**
 * Is row `r` a row of column names? Names are mostly text, and either sit over a column of numbers or
 * rarely show up again as a value in their own column.
 */
function looksLikeHeader(grid: unknown[][], r: number): boolean {
  const row = grid[r];
  const cells = row.map((v, i) => ({ v, i })).filter((c) => filledIn(c.v));
  if (cells.length === 0) return false;
  if (r + 1 >= grid.length) return false;
  const years = yearNames(grid, r);
  const labels = cells.filter((c) => isTextLabel(c.v) || years.has(c.i));
  if (labels.length / cells.length < 0.5) return false;
  // (Repeated names are allowed: they get numbered later. The checks below tell names from data.)
  if (labels.some((c) => numericBelow(grid, r + 1, c.i))) return true;
  // All-text tables: a name like "City" rarely appears as a value under itself. (One of several can: a
  // "Married" column may hold "Married".)
  const body = grid.slice(r + 1, r + 51);
  const repeats = labels.filter((c) => body.some((b) => String(b[c.i] ?? '').trim() === String(c.v).trim())).length;
  return repeats === 0 || repeats * 2 < labels.length;
}

/**
 * Blank names get "Column N"; very long names are shortened; repeated names get a number, so every column can be
 * told apart. `at` is each column's place in the file, for "Column N".
 */
function finishNames(names: string[], at: number[], readNotes: string[]): string[] {
  const used = new Set<string>();
  const columns: string[] = [];
  let shortened = 0;
  let repeated = '';
  names.forEach((raw, k) => {
    let name = raw.replace(/\s+/g, ' ').trim() || `Column ${at[k] + 1}`;
    if (name.length > MAX_NAME) {
      name = `${name.slice(0, MAX_NAME).trimEnd()}…`;
      shortened++;
    }
    if (used.has(name.toLowerCase())) {
      let n = 2;
      while (used.has(`${name} (${n})`.toLowerCase())) n++;
      name = `${name} (${n})`;
      repeated ||= name;
    }
    used.add(name.toLowerCase());
    columns.push(name);
  });
  if (repeated) readNotes.push(`Some column names were used twice, so we numbered the repeats, like "${repeated}".`);
  if (shortened > 0) readNotes.push(`${shortened === 1 ? 'One column name was' : `${fmt(shortened)} column names were`} very long, so we shortened ${shortened === 1 ? 'it' : 'them'} to ${MAX_NAME} letters.`);
  return columns;
}

/**
 * For readers that give rows of values (CSV, Excel). Finds where the table starts (skipping titles and notes
 * typed above it), which row holds the column names, and a units row under them ("km", "years").
 */
function fromGrid(fileName: string, grid: unknown[][], readNotes: string[]): RawTable {
  if (grid.length === 0) throw new Error(`${fileName} is empty.`);
  let width = 0;
  for (const r of grid) if (r.length > width) width = r.length;
  const counts = grid.slice(0, 200).map((r) => r.filter(filledIn).length).sort((a, b) => a - b);
  const typical = counts[Math.floor(counts.length / 2)];

  if (grid.length === 1 && grid[0].filter(filledIn).every(isTextLabel)) {
    const names = grid[0].filter(filledIn).map((v) => String(v).trim());
    throw new Error(`${fileName} only has column names (${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''}), with no rows of data under them.`);
  }

  // The header is the first row, among the first 30, that is about as wide as the table and reads like names.
  let start = -1;
  for (let r = 0; r < Math.min(30, grid.length); r++) {
    const filled = grid[r].filter(filledIn).length;
    if (filled < Math.max(1, Math.min(2, typical), Math.ceil(typical * 0.5))) continue;
    if (looksLikeHeader(grid, r)) {
      start = r;
      break;
    }
    // A full-width row that isn't names means the table starts with data.
    if (filled >= typical) break;
  }

  const hasHeader = start >= 0;
  let names: string[];
  let bodyFrom: number;
  if (hasHeader) {
    const head = grid[start];
    names = Array.from({ length: width }, (_, i) => (filledIn(head[i]) ? String(head[i]).trim() : ''));
    bodyFrom = start + 1;
    if (start > 0) readNotes.push(`The first ${start === 1 ? 'row was a title or note' : `${start} rows were titles or notes`} above the table, so we started reading at the column names.`);
    // A units row: all text, sitting over columns of numbers ("km" under "Distance").
    // (A first data row can't be all text if the table has number columns, so this doesn't eat real rows.)
    const next = grid[bodyFrom];
    if (next && next.some(filledIn) && next.every((v) => !filledIn(v) || isTextLabel(v))) {
      const overNumbers = names.map((_, i) => filledIn(next[i]) && numericBelow(grid, bodyFrom + 1, i));
      const placeholder = /^(n\/?a|null|none|nan|-+|\?)$/i;
      // Every word over a number column must read like a unit ("km", "kg", "%", "millions of years", "(cm)"),
      // so a first data row with a word in a number column ("unknown") is never taken for units.
      const unitLike = (v: unknown) => {
        const t = String(v).trim();
        return t.length <= 30 && (/^[([].*[)\]]$/.test(t) || /[%$€£¥°/]/.test(t) || UNIT_WORD.test(t));
      };
      const unitsOk = names.every((_, i) => !overNumbers[i] || unitLike(next[i]));
      if (unitsOk && overNumbers.some(Boolean) && !next.some((v) => filledIn(v) && placeholder.test(String(v).trim()))) {
        // A blank name next to a name spread over several columns ("Sales" over Q1, Q2, Q3) belongs to that name.
        let group = '';
        names = names.map((n, i) => {
          if (n) group = n;
          if (!filledIn(next[i])) return n;
          const unit = String(next[i]).trim();
          const base = n || group;
          if (!base || base.toLowerCase() === unit.toLowerCase()) return base || unit;
          return overNumbers[i] ? `${base} (${unit})` : `${base} ${unit}`;
        });
        bodyFrom++;
        const example = names.find((_n, i) => filledIn(next[i]) && overNumbers[i]) ?? names[0];
        readNotes.push(`The row under the column names added details to them (like units), so we joined the two rows into one name, like "${example}".`);
      }
    }
  } else {
    names = Array.from({ length: width }, () => '');
    bodyFrom = 0;
    readNotes.push(`The first row looked like data, not column names, so we named the columns Column 1, Column 2 and so on.`);
  }

  // Under a row of names, a column with no name and almost nothing in it is padding or a note typed beside
  // the table, not data. (Without a header, every column is kept.)
  const unnamed = hasHeader ? names.map((n, i) => (n === '' ? i : -1)).filter((i) => i >= 0) : [];
  const filledCount = new Map(unnamed.map((i) => [i, 0]));
  let tableRows = 0;
  for (let r = bodyFrom; r < grid.length; r++) {
    const row = grid[r];
    if (!row.some(filledIn)) continue;
    tableRows++;
    for (const i of unnamed) if (filledIn(row[i])) filledCount.set(i, filledCount.get(i)! + 1);
  }
  const keep = names.map((n, i) => !hasHeader || n !== '' || filledCount.get(i)! / Math.max(1, tableRows) >= 0.2);
  const dropped = keep.filter((k) => !k).length;
  if (dropped > 0) readNotes.push(`${fmt(dropped)} ${dropped === 1 ? 'column' : 'columns'} with no name and almost nothing in ${dropped === 1 ? 'it was' : 'them were'} left out, like padding or notes beside the table.`);

  const index: number[] = [];
  keep.forEach((k, i) => k && index.push(i));
  const columns = finishNames(index.map((i) => names[i]), index, readNotes);

  let ragged = 0;
  const rows: Cell[][] = [];
  for (let r = bodyFrom; r < grid.length; r++) {
    const row = grid[r];
    // Skip rows with nothing in the columns we kept (e.g. a row that only held a side note).
    if (!index.some((i) => filledIn(row[i]))) continue;
    if (row.length !== width) ragged++;
    rows.push(index.map((i) => toCell(row[i])));
  }
  if (ragged > 0) readNotes.push(`${fmt(ragged)} rows had a different number of values than the header. Missing values were left empty.`);
  if (rows.length === 0) throw new Error(`${fileName} has column names but no rows.`);
  return { fileName, columns, rows, readNotes };
}

/** Groups of values inside a record ({"user": {"name": ...}}) become their own columns ("user.name"). */
function flatten(o: Record<string, unknown>, prefix: string, out: Record<string, unknown>, depth: number) {
  for (const [k, v] of Object.entries(o)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (depth < 4 && isPlainObject(v) && Object.keys(v).length > 0) flatten(v, key, out, depth + 1);
    else out[key] = v;
  }
  return out;
}

function keysOf(objects: Record<string, unknown>[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const o of objects) {
    for (const k in o) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }
  return keys;
}

/** For readers that give records with named fields (JSON, Parquet). */
function fromRecords(fileName: string, records: unknown[], readNotes: string[]): RawTable {
  let objects = records.filter(isPlainObject);
  if (objects.length === 0) {
    // A plain list of values: one column.
    return { fileName, columns: ['Value'], rows: records.map((v) => [toCell(v)]), readNotes };
  }
  if (objects.length < records.length) readNotes.push(`${fmt(records.length - objects.length)} entries weren't records with named fields, so we skipped them.`);

  let keys = keysOf(objects);
  const grouped = keys.filter((k) => objects.some((o) => isPlainObject(o[k]) && Object.keys(o[k] as object).length > 0));
  if (grouped.length > 0) {
    const flat = objects.map((o) => flatten(o, '', {}, 0));
    const flatKeys = keysOf(flat);
    if (flatKeys.length <= 1000) {
      objects = flat;
      keys = flatKeys;
      const example = keys.find((k) => k.startsWith(`${grouped[0]}.`));
      readNotes.push(`Some fields held a group of values (like "${grouped[0]}"), so we gave each value its own column, like "${example}".`);
    }
  }
  const nested = keys.filter((c) => objects.some((o) => o[c] !== null && typeof o[c] === 'object' && !(o[c] instanceof Date)));
  if (nested.length > 0) readNotes.push(`${nested.slice(0, 5).join(', ')}${nested.length > 5 ? ` and ${fmt(nested.length - 5)} more` : ''} ${nested.length === 1 ? 'holds' : 'hold'} lists or groups of values. We kept them as text for now.`);
  const columns = finishNames(keys, keys.map((_, i) => i), readNotes);
  const rows = objects.map((o) => keys.map((c) => toCell(o[c])));
  return { fileName, columns, rows, readNotes };
}
