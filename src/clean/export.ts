import Papa from 'papaparse';
import { visible, type Work } from './pipeline';
import type { Cell } from './types';

/**
 * Text that a spreadsheet would run as a formula when the file is opened ("=HYPERLINK(…)", "@SUM(…)", "+1+2").
 * A plain signed number such as "-5" or "+3.2", or a lone "-", is left alone: it is a value, not a formula.
 */
const FORMULA_START = /^[=+\-@\t\r]/;
const SIGNED_NUMBER = /^[+-]\d+(\.\d+)?$/;

/** Puts a ' in front of text Excel would run as a formula, so the file shows the text instead (OWASP advice). */
export function safeCell(v: Cell): string | number {
  if (v === null) return '';
  if (typeof v === 'number') return v;
  return v.length > 1 && FORMULA_START.test(v) && !SIGNED_NUMBER.test(v) ? `'${v}` : v;
}

/** The cleaned table as CSV: the columns the user sees, every row, empty cells left empty. */
export function toCsv(w: Work): string {
  const cols = visible(w);
  return Papa.unparse({
    fields: cols.map((c) => String(safeCell(c.name))),
    data: w.rows.map((r) => cols.map((c) => safeCell(r[c.key] ?? null))),
  });
}

/**
 * The file the user downloads. It starts with a byte-order mark so Excel reads it as UTF-8
 * (without it, "é" shows as "Ã©"), and a table with no rows still has its header line.
 */
export function toCsvFile(w: Work): string {
  const csv = toCsv(w);
  return `﻿${csv}${csv && !csv.endsWith('\n') ? '\r\n' : ''}`;
}

/** "athlete_events.csv" → "athlete_events-cleaned.csv". */
export function cleanedName(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '').trim();
  return `${base || 'data'}-cleaned.csv`;
}
