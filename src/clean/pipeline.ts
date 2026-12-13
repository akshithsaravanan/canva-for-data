/*
 * The cleaning pipeline. Runs each cleaning rule over the parsed files, records every change so any fix can be
 * switched off again, matches lookup files to the main file, and builds the summary the page shows.
 */
import { applyGroups } from './groups';
import { MISSING, showSpaces } from './text';
import {
  brokenCharacters,
  codesAsNumbers,
  datesAsText,
  joinedColumns,
  numbersWithSymbols,
  numbersWithUnits,
  readCodesAsText,
  repeatedIds,
  yesNo,
} from './more-rules';
import type {
  Cell,
  CellChange,
  CleanSummary,
  Column,
  ColumnSummary,
  Example,
  FixKind,
  FixReport,
  RawTable,
  Settings,
} from './types';

/**
 * The cleaning pipeline. It always starts again from the raw tables, so turning
 * a fix off is just running the pipeline without it — the files are never edited.
 *
 * Every check is generic: it looks for patterns in values, never for a column by name.
 */

export const fmt = (n: number) => n.toLocaleString('en-US');
// Change keys are row * KEYSPACE + column key, so a column key must stay below it. 2^20 columns leaves room for
// billions of rows below 2^53. (It was 1024: a file of 1,100 columns mixed up changes between rows.)
const KEYSPACE = 2 ** 20;
// A plain number: "1234", "1,234.5", "-0.5", ".5", or "1.5e-05" (scientific, as programs export small numbers).
const NUMERIC = /^-?((\d{1,3}(,\d{3})+|\d+)(\.\d+)?|\.\d+)([eE][-+]?\d+)?$/;
// Codes that only look like numbers: a leading zero ("02134", "007") or too many digits to keep exactly.
const LEADING_ZERO = /^-?0\d+$/;
const TOO_LONG = /^-?\d{16,}$/;
const NUMBERED = /^(.*\S)-(\d{1,2})$/;
export const MAX_EXAMPLES = 4;

export interface Work {
  fileName: string;
  cols: Column[];
  rows: Cell[][];
  /** Original 0-based row index of each current row. */
  ids: number[];
  changes: Map<number, CellChange>;
  /** Original row ids each cell-level fix touched. */
  touched: Map<string, number[]>;
  removed: Map<string, { id: number; cells: Cell[] }[]>;
  reports: FixReport[];
}

export interface PipelineResult {
  main: Work;
  raw: RawTable;
  summary: CleanSummary;
}

export type FixOutput = Omit<FixReport, 'id' | 'fileName' | 'on' | 'canTurnOff' | 'kind'>;

export interface FixDef {
  id: string;
  kind: FixKind;
  run(w: Work, apply: boolean): FixOutput | null;
}

/* ------------------------------------------------------------------ helpers */

function startWork(raw: RawTable): Work {
  return {
    fileName: raw.fileName,
    cols: raw.columns.map((name, key) => ({ key, name, type: 'text' })),
    rows: raw.rows.map((r) => r.slice()),
    ids: raw.rows.map((_, i) => i),
    changes: new Map(),
    touched: new Map(),
    removed: new Map(),
    reports: [],
  };
}

export const visible = (w: Work) => w.cols.filter((c) => !c.hiddenBy);

export function record(w: Work, rowIdx: number, colKey: number, after: Cell, fixId: string) {
  const id = w.ids[rowIdx];
  const k = id * KEYSPACE + colKey;
  const prev = w.changes.get(k);
  w.changes.set(k, { before: prev ? prev.before : w.rows[rowIdx][colKey], fixId });
  w.rows[rowIdx][colKey] = after;
}

export function markTouched(w: Work, fixId: string, ids: Set<number>) {
  w.touched.set(fixId, [...ids].sort((a, b) => a - b));
}

const show = (v: Cell) => (v === null ? '(empty)' : String(v));

export function listWords(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** A text column with few enough different values to be a category, not free text. */
export function isCategory(w: Work, col: Column): boolean {
  if (col.type !== 'text') return false;
  const seen = new Set<Cell>();
  const limit = Math.max(200, w.rows.length * 0.05);
  for (const r of w.rows) {
    const v = r[col.key];
    if (v !== null) seen.add(v);
    if (seen.size > limit) return false;
  }
  return seen.size > 1;
}

/** How many times each text value appears in a column. */
export function textCounts(w: Work, col: Column): Map<string, number> {
  const counts = new Map<string, number>();
  for (const r of w.rows) {
    const v = r[col.key];
    if (typeof v === 'string') counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return counts;
}

/** A fix the user switched runs or doesn't; otherwise "as is" starts everything but matching and flags off. */
export function isOn(settings: Settings, def: Pick<FixDef, 'id' | 'kind'>): boolean {
  if (settings.off.includes(def.id)) return false;
  if (settings.on?.includes(def.id)) return true;
  return !settings.asIs || def.kind === 'join' || def.kind === 'flag';
}

function runFix(w: Work, def: FixDef, settings: Settings, canTurnOff = true) {
  const on = isOn(settings, def);
  const out = def.run(w, on);
  if (!out || out.count === 0) return;
  w.reports.push({ ...out, id: def.id, fileName: w.fileName, kind: def.kind, on, canTurnOff });
}

/* --------------------------------------------------------------------- fixes */

const missingWords = (file: string): FixDef => ({
  id: `${file}:missing-words`,
  kind: 'cells',
  run(w, apply) {
    const perCol = new Map<string, number>();
    const words = new Map<string, number>();
    const ids = new Set<number>();
    let n = 0;
    const vis = visible(w);
    for (let i = 0; i < w.rows.length; i++) {
      const row = w.rows[i];
      for (const c of vis) {
        const v = row[c.key];
        if (typeof v !== 'string' || !MISSING.test(v)) continue;
        n++;
        perCol.set(c.name, (perCol.get(c.name) ?? 0) + 1);
        words.set(v.trim(), (words.get(v.trim()) ?? 0) + 1);
        ids.add(w.ids[i]);
        if (apply) record(w, i, c.key, null, this.id);
      }
    }
    if (n === 0) return null;
    markTouched(w, this.id, ids);
    const topWords = [...words.entries()].sort((a, b) => b[1] - a[1]).map(([word]) => `"${word}"`);
    const cols = [...perCol.entries()].sort((a, b) => b[1] - a[1]);
    return {
      title: 'Placeholder words emptied',
      headline:
        topWords.length === 1
          ? `${fmt(n)} cells said ${topWords[0]} instead of being left empty. We emptied them, so ${topWords[0]} isn't read as a real answer.`
          : `${fmt(n)} cells said things like ${listWords(topWords.slice(0, 3))} instead of being left empty. We emptied them, so they aren't read as real answers.`,
      why: `Words like ${topWords[0]} stop a column of numbers from adding up, and they show up as a fake group in charts.`,
      detail: `Found in ${listWords(cols.map(([name, count]) => `${name} (${fmt(count)})`))}.`,
      count: n,
      columns: cols.map(([name]) => name),
      examples: cols.slice(0, MAX_EXAMPLES).map(([name]) => ({ column: name, before: topWords[0].slice(1, -1), after: '(empty)' })),
    };
  },
});

const extraSpaces = (file: string): FixDef => ({
  id: `${file}:extra-spaces`,
  kind: 'cells',
  run(w, apply) {
    const ids = new Set<number>();
    const examples: Example[] = [];
    const cols = new Set<string>();
    let n = 0;
    const vis = visible(w);
    for (let i = 0; i < w.rows.length; i++) {
      for (const c of vis) {
        const v = w.rows[i][c.key];
        if (typeof v !== 'string') continue;
        // Only runs of spaces and tabs: line breaks inside a long answer (a review's paragraphs) are kept.
        const tidy = v.trim().replace(/[ \t ]{2,}/g, ' ');
        if (tidy === v) continue;
        n++;
        ids.add(w.ids[i]);
        cols.add(c.name);
        if (examples.length < MAX_EXAMPLES) examples.push({ column: c.name, before: v, after: tidy });
        if (apply) record(w, i, c.key, tidy === '' ? null : tidy, this.id);
      }
    }
    if (n === 0) return null;
    markTouched(w, this.id, ids);
    return {
      title: 'Extra spaces removed',
      headline: `${fmt(n)} values had extra spaces in them, like "${showSpaces(examples[0].before)}" (␣ is a space). We took the extra spaces out.`,
      why: 'Spaces you can’t see make the same name look like two different names.',
      count: n,
      columns: [...cols],
      examples,
    };
  },
});

/** Decides which columns are numbers. Not a fix the user sees — it changes no value's meaning. */
function detectTypes(w: Work) {
  for (const c of w.cols) {
    if (c.hiddenBy || c.type === 'number') continue;
    let filled = 0;
    let numeric = 0;
    let codes = 0;
    let leadingZero = 0;
    for (const r of w.rows) {
      const v = r[c.key];
      // A placeholder like "NA" means "no value": it doesn't stop a column of heights being read as numbers.
      // (The cell itself is left as written; sums and averages just skip it. Cleaning, when on, empties it.)
      if (v === null || (typeof v === 'string' && MISSING.test(v))) continue;
      filled++;
      if (typeof v === 'number') {
        numeric++;
        continue;
      }
      const s = v.trim();
      // Too many digits to keep exactly as a number (an account or card number): reading it would change it.
      if (TOO_LONG.test(s)) codes++;
      else if (NUMERIC.test(s)) {
        numeric++;
        if (LEADING_ZERO.test(s)) leadingZero++;
      }
      // A value mixing letters and digits ("H1047R", "B12") is a real code, not a stray word like "N/A".
      else if (/\d/.test(s) && /[A-Za-z]/.test(s)) codes++;
    }
    // Zip codes and product codes like "02134" or "007": reading them as numbers would drop the zeros.
    if (leadingZero > 0 && leadingZero >= numeric * 0.01) continue;
    // Mostly numbers, and the rest are throwaway words: a number column. If the rest are codes, the column
    // is a list of codes that is often "0", so it stays text and no code gets emptied.
    if (filled > 0 && numeric / filled >= 0.95 && codes === 0) {
      c.type = 'number';
      for (const r of w.rows) {
        const v = r[c.key];
        if (typeof v === 'string' && NUMERIC.test(v.trim())) r[c.key] = Number(v.trim().replace(/,/g, ''));
      }
    }
  }
}

const wordsInNumbers = (file: string): FixDef => ({
  id: `${file}:words-in-numbers`,
  kind: 'cells',
  run(w, apply) {
    const ids = new Set<number>();
    const examples: Example[] = [];
    const cols = new Set<string>();
    let n = 0;
    for (const c of visible(w)) {
      if (c.type !== 'number') continue;
      for (let i = 0; i < w.rows.length; i++) {
        const v = w.rows[i][c.key];
        // Placeholders like "NA" belong to the "replaced with empty" fix; switching that off must keep them.
        if (typeof v !== 'string' || MISSING.test(v)) continue;
        n++;
        ids.add(w.ids[i]);
        cols.add(c.name);
        if (examples.length < MAX_EXAMPLES) examples.push({ column: c.name, before: v, after: '(empty)' });
        if (apply) record(w, i, c.key, null, this.id);
      }
    }
    if (n === 0) return null;
    markTouched(w, this.id, ids);
    return {
      title: 'Text in number columns emptied',
      headline: `${fmt(n)} cells in ${listWords([...cols])} had text where a number should be, like "${examples[0].before}". We emptied them.`,
      why: 'One stray word can stop a whole column from adding up.',
      count: n,
      columns: [...cols],
      examples,
    };
  },
});

const sameWordDifferentCase = (file: string): FixDef => ({
  id: `${file}:spelling`,
  kind: 'cells',
  run(w, apply) {
    const ids = new Set<number>();
    const examples: Example[] = [];
    const cols = new Set<string>();
    let n = 0;
    for (const c of visible(w)) {
      if (!isCategory(w, c)) continue;
      // Count each different value once, then group the different values (fast on a million rows).
      const counts = new Map<string, Map<string, number>>();
      for (const [v, count] of textCounts(w, c)) {
        const k = v.trim().toLowerCase().replace(/\s+/g, ' ');
        const g = counts.get(k) ?? new Map<string, number>();
        g.set(v, count);
        counts.set(k, g);
      }
      const canonical = new Map<string, string>();
      for (const g of counts.values()) {
        if (g.size < 2) continue;
        const best = [...g.entries()].sort((a, b) => b[1] - a[1])[0][0];
        for (const v of g.keys()) if (v !== best) canonical.set(v, best);
      }
      if (canonical.size === 0) continue;
      for (let i = 0; i < w.rows.length; i++) {
        const v = w.rows[i][c.key];
        const to = typeof v === 'string' ? canonical.get(v) : undefined;
        if (to === undefined) continue;
        n++;
        ids.add(w.ids[i]);
        cols.add(c.name);
        if (examples.length < MAX_EXAMPLES && !examples.some((e) => e.before === v)) examples.push({ column: c.name, before: String(v), after: to });
        if (apply) record(w, i, c.key, to, this.id);
      }
    }
    if (n === 0) return null;
    markTouched(w, this.id, ids);
    return {
      title: 'Same word, different capitals',
      headline: `${fmt(n)} values were the same word written with different capitals, like "${examples[0].before}" and "${examples[0].after}". We used the most common way of writing it.`,
      why: 'Otherwise one group gets split into two smaller ones.',
      count: n,
      columns: [...cols],
      examples,
    };
  },
});

const numberedNames = (file: string): FixDef => ({
  id: `${file}:numbered-names`,
  kind: 'cells',
  run(w, apply) {
    const ids = new Set<number>();
    const examples: Example[] = [];
    const cols = new Set<string>();
    let n = 0;
    for (const c of visible(w)) {
      if (!isCategory(w, c)) continue;
      const values = textCounts(w, c);
      const base = new Map<string, string>();
      let matched = 0;
      let counter = 0;
      for (const [v, count] of values) {
        const m = NUMBERED.exec(v);
        if (!m || !values.has(m[1])) continue;
        base.set(v, m[1]);
        matched += count;
        if (+m[2] >= 1 && +m[2] <= 3) counter += count;
      }
      // Copies numbered like a counter ("Japan-1", "Japan-2") are the same name. A number that is part of the
      // name ("Windows-10", "Covid-19", "F-16") isn't a counter, so a column of those is left alone.
      if (base.size === 0 || counter < matched * 0.5) continue;
      for (let i = 0; i < w.rows.length; i++) {
        const v = w.rows[i][c.key];
        if (typeof v !== 'string') continue;
        const to = base.get(v);
        if (to === undefined) continue;
        n++;
        ids.add(w.ids[i]);
        cols.add(c.name);
        if (examples.length < MAX_EXAMPLES && !examples.some((e) => e.before === v)) examples.push({ column: c.name, before: v, after: to });
        if (apply) record(w, i, c.key, to, this.id);
      }
    }
    if (n === 0) return null;
    markTouched(w, this.id, ids);
    const ex = examples[0];
    return {
      title: 'Numbers taken off names',
      headline: `${fmt(n)} names in ${listWords([...cols])} had a number added to the end, like "${ex.before}". We took the number off so they count together with "${ex.after}".`,
      why: 'Otherwise one name is split into several, and each piece looks smaller than the whole.',
      detail: 'We only did this when the name without the number also appears in the file.',
      count: n,
      columns: [...cols],
      examples,
    };
  },
});

const repeatedColumn = (file: string): FixDef => ({
  id: `${file}:repeated-column`,
  kind: 'columns',
  run(w, apply) {
    const vis = visible(w);
    const sample = Math.min(500, w.rows.length);
    const found: { col: Column; a: Column; b: Column }[] = [];
    if (w.rows.length === 0) return null;
    const first = w.rows[0];
    for (const c of vis) {
      if (c.type !== 'text') continue;
      const v0 = first[c.key];
      if (typeof v0 !== 'string') continue;
      // The first row narrows the pairs to try, so a file with 700 columns doesn't try 700 × 700 pairs.
      const as = vis.filter((a) => a !== c && v0.startsWith(`${first[a.key]} `));
      search: for (const a of as) {
        const rest = v0.slice(`${first[a.key]} `.length);
        for (const b of vis) {
          if (a === c || b === c || a === b || `${first[b.key]}` !== rest) continue;
          let ok = true;
          for (let i = 0; i < sample && ok; i++) {
            const r = w.rows[i];
            if (r[c.key] !== `${r[a.key]} ${r[b.key]}`) ok = false;
          }
          if (!ok) continue;
          let match = 0;
          for (const r of w.rows) if (r[c.key] === `${r[a.key]} ${r[b.key]}`) match++;
          if (match / w.rows.length >= 0.99) {
            found.push({ col: c, a, b });
            break search;
          }
        }
      }
    }
    if (found.length === 0) return null;
    const f = found[0];
    const reason = `It only repeats ${f.a.name} and ${f.b.name} put together.`;
    if (apply) for (const { col } of found) col.hiddenBy = { fixId: this.id, reason };
    return {
      title: 'Repeated column hidden',
      headline: `The ${f.col.name} column only repeats ${f.a.name} and ${f.b.name} put together, like "${w.rows[0][f.col.key]}". We hid it because it adds nothing new.`,
      why: `You still have the same information in ${f.a.name} and ${f.b.name}.`,
      count: found.length,
      columns: found.map((x) => x.col.name),
      examples: [{ column: f.col.name, before: String(w.rows[0][f.col.key]), after: `${f.a.name}: ${w.rows[0][f.a.key]}, ${f.b.name}: ${w.rows[0][f.b.key]}` }],
    };
  },
});

const exactCopies = (file: string, raw: RawTable): FixDef => ({
  id: `${file}:exact-copies`,
  kind: 'rows',
  run(w, apply) {
    const keyCols = visible(w);
    // With only a few short columns (a survey's answers, a list of sales by size and colour), two rows can be
    // the same and both be real. Copies are only removed when the columns together could tell rows apart.
    if (!canTellRowsApart(w, keyCols)) return null;
    const seen = new Set<string>();
    const dupIdx: number[] = [];
    for (let i = 0; i < w.rows.length; i++) {
      const r = w.rows[i];
      const k = keyCols.map((c) => r[c.key]).join('\u0001');
      if (seen.has(k)) dupIdx.push(i);
      else seen.add(k);
    }
    if (dupIdx.length === 0) return null;
    const removed = dupIdx.map((i) => ({ id: w.ids[i], cells: w.rows[i] }));
    w.removed.set(this.id, removed);
    const detail = whereMostAre(w, keyCols, dupIdx, raw.rows.length);
    if (apply) {
      const drop = new Set(dupIdx);
      w.rows = w.rows.filter((_, i) => !drop.has(i));
      w.ids = w.ids.filter((_, i) => !drop.has(i));
    }
    return {
      title: 'Copies removed',
      headline: `${fmt(dupIdx.length)} rows were exact copies of another row. We kept the first one and removed the copies.`,
      why: 'Copies make counts and totals look bigger than they really are.',
      detail,
      count: dupIdx.length,
      columns: [],
      examples: [],
    };
  },
});

/**
 * Does some column hold detail that differs from row to row (a name, an ID, a time, an exact amount)? Then two
 * rows the same in every column are copies. If every column is a short list of choices, they are expected.
 */
function canTellRowsApart(w: Work, cols: Column[]): boolean {
  const enough = Math.max(2, Math.ceil(w.rows.length * 0.2));
  for (const c of cols) {
    const seen = new Set<Cell>();
    for (const r of w.rows) {
      seen.add(r[c.key]);
      if (seen.size >= enough) return true;
    }
  }
  return false;
}

/** If most removed rows share one value that is rare overall, say so. */
function whereMostAre(w: Work, cols: Column[], idx: number[], total: number): string | undefined {
  let best: { col: string; value: string; count: number; lift: number } | undefined;
  for (const c of cols) {
    if (c.type !== 'text' || !isCategory(w, c)) continue;
    const inRemoved = new Map<string, number>();
    for (const i of idx) {
      const v = w.rows[i][c.key];
      if (v !== null) inRemoved.set(String(v), (inRemoved.get(String(v)) ?? 0) + 1);
    }
    const top = [...inRemoved.entries()].sort((a, b) => b[1] - a[1])[0];
    if (!top) continue;
    const shareRemoved = top[1] / idx.length;
    let overall = 0;
    for (const r of w.rows) if (r[c.key] === top[0]) overall++;
    const shareAll = overall / total;
    const lift = shareRemoved - shareAll;
    if (shareRemoved >= 0.6 && shareAll <= 0.3 && (!best || lift > best.lift)) best = { col: c.name, value: top[0], count: top[1], lift };
  }
  return best ? `Most of them (${fmt(best.count)} of ${fmt(idx.length)}) have ${best.col} "${best.value}".` : undefined;
}

/* ---------------------------------------------------------------- lookups */

function titleCase(s: string) {
  return s.replace(/[_-]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

const joinLookup = (main: Work, lookup: Work): FixDef => ({
  id: `join:${lookup.fileName}`,
  kind: 'join',
  run(w, apply) {
    // Key in the lookup: a column whose values are all different. Values are matched as written, so an ID read
    // as text in one file (every value different there) still matches the same ID read as a number in the other.
    let best: { mainCol: Column; keyCol: Column; coverage: number } | undefined;
    const distinctIn = new Map<Column, Set<string>>();
    const distinctOf = (col: Column) => {
      let set = distinctIn.get(col);
      if (!set) {
        set = new Set<string>();
        for (const r of main.rows) if (r[col.key] !== null) set.add(String(r[col.key]));
        distinctIn.set(col, set);
      }
      return set;
    };
    for (const keyCol of visible(lookup)) {
      const keys = new Set<string>();
      let unique = true;
      for (const r of lookup.rows) {
        const v = r[keyCol.key];
        if (v === null || keys.has(String(v))) {
          unique = false;
          break;
        }
        keys.add(String(v));
      }
      if (!unique || keys.size < 5) continue;
      // Plain counters (1, 2, 3 …) match any column of small numbers, like ratings or years, by chance.
      // So a key of numbers only counts when most of those numbers are used in the main file too.
      const numberKeys = [...keys].every((k) => /^-?\d+(\.\d+)?$/.test(k));
      for (const mainCol of visible(main)) {
        const distinct = distinctOf(mainCol);
        if (distinct.size < 2) continue;
        let hit = 0;
        for (const v of distinct) if (keys.has(v)) hit++;
        const coverage = hit / distinct.size;
        if (coverage < 0.8 || hit < 2) continue;
        if (numberKeys && hit / keys.size < 0.5) continue;
        if (!best || coverage > best.coverage) best = { mainCol, keyCol, coverage };
      }
    }
    if (!best) return null;
    const { mainCol, keyCol } = best;

    const byText = new Map<string, Cell[]>();
    for (const r of lookup.rows) byText.set(String(r[keyCol.key]), r);
    const index = { get: (v: Cell) => (v === null ? undefined : byText.get(String(v))) };
    const extra = visible(lookup).filter((c) => c !== keyCol);
    const taken = new Set(w.cols.map((c) => c.name.toLowerCase()));
    const names = extra.map((c) => {
      let name = titleCase(c.name);
      if (taken.has(name.toLowerCase())) name = `${name} (from ${lookup.fileName})`;
      taken.add(name.toLowerCase());
      return name;
    });

    const unmatched = new Map<string, number>();
    const blankFor = new Map<string, number>();
    for (const r of w.rows) {
      const k = r[mainCol.key];
      if (k === null) continue;
      const hit = index.get(k);
      if (!hit) unmatched.set(String(k), (unmatched.get(String(k)) ?? 0) + 1);
      else if (extra.length > 0 && hit[extra[0].key] === null) blankFor.set(String(k), (blankFor.get(String(k)) ?? 0) + 1);
    }

    if (apply) {
      let nextKey = Math.max(...w.cols.map((c) => c.key)) + 1;
      extra.forEach((c, j) => {
        const key = nextKey++;
        w.cols.push({ key, name: names[j], type: c.type, addedBy: this.id });
        for (const r of w.rows) {
          const hit = index.get(r[mainCol.key]);
          r[key] = hit ? hit[c.key] : null;
        }
      });
    }

    const sample = w.rows.find((r) => {
      const hit = index.get(r[mainCol.key]);
      return hit && extra.length > 0 && hit[extra[0].key] !== null;
    });
    const sampleHit = sample ? index.get(sample[mainCol.key]) : undefined;
    const notes: string[] = [];
    if (unmatched.size > 0) {
      const rows = [...unmatched.values()].reduce((a, b) => a + b, 0);
      notes.push(`${listWords([...unmatched.keys()].slice(0, 5).map((k) => `"${k}"`))} ${unmatched.size === 1 ? 'is' : 'are'} not in ${lookup.fileName}, so ${fmt(rows)} rows have no ${names[0]}.`);
    }
    if (blankFor.size > 0) {
      const rows = [...blankFor.values()].reduce((a, b) => a + b, 0);
      notes.push(`${lookup.fileName} has no ${names[0]} for ${listWords([...blankFor.keys()].slice(0, 5).map((k) => `"${k}"`))}, so ${fmt(rows)} more rows have it empty.`);
    }
    return {
      title: `Matched with ${lookup.fileName}`,
      headline: `Your other file, ${lookup.fileName}, explains the codes in ${mainCol.name}. We used it to add ${listWords(names)} to every row.`,
      why: sample && sampleHit ? `Now you see "${sampleHit[extra[0].key]}" next to the code "${sample[mainCol.key]}".` : 'Now each code comes with its meaning.',
      detail: notes.length ? notes.join(' ') : undefined,
      count: extra.length,
      columns: [mainCol.name, ...names],
      examples: sample && sampleHit ? [{ column: names[0], before: String(sample[mainCol.key]), after: String(sampleHit[extra[0].key]) }] : [],
    };
  },
});

/* ------------------------------------------------------------------ pipeline */

function cleanValues(w: Work, settings: Settings) {
  runFix(w, brokenCharacters(w.fileName), settings);
  runFix(w, missingWords(w.fileName), settings);
  runFix(w, extraSpaces(w.fileName), settings);
  runFix(w, numbersWithSymbols(w.fileName), settings);
  runFix(w, numbersWithUnits(w.fileName), settings);
  detectTypes(w);
  runFix(w, wordsInNumbers(w.fileName), settings);
  const codes = codesAsNumbers(w.fileName);
  runFix(w, codes, settings);
  // Left as is, IDs are still read as labels, so the two choices never disagree on what can be averaged.
  // (If the user switches this fix off on the Clean page, that choice wins: the column is read as numbers.)
  if (settings.asIs && !isOn(settings, codes)) readCodesAsText(w);
  runFix(w, datesAsText(w.fileName), settings);
  runFix(w, yesNo(w.fileName), settings);
  runFix(w, sameWordDifferentCase(w.fileName), settings);
}

function readNotes(raw: RawTable): FixReport[] {
  return raw.readNotes.map((text, i) => ({
    id: `${raw.fileName}:note-${i}`,
    fileName: raw.fileName,
    kind: 'note',
    title: 'Good to know',
    headline: text,
    why: '',
    count: 1,
    columns: [],
    examples: [],
    on: true,
    canTurnOff: false,
  }));
}

export function runPipeline(tables: RawTable[], settings: Settings): PipelineResult {
  if (tables.length === 0) throw new Error('No files to clean.');
  const sorted = [...tables].sort((a, b) => b.rows.length - a.rows.length);
  const raw = sorted[0];
  const lookups = sorted.slice(1);

  const main = startWork(raw);
  const notes = sorted.flatMap(readNotes);
  cleanValues(main, settings);
  runFix(main, numberedNames(main.fileName), settings);

  const lookupWorks: Work[] = [];
  for (const t of lookups) {
    const lw = startWork(t);
    cleanValues(lw, settings);
    lookupWorks.push(lw);
    const before = main.reports.length;
    runFix(main, joinLookup(main, lw), settings);
    if (main.reports.length === before) {
      notes.push({
        id: `${t.fileName}:no-link`,
        fileName: t.fileName,
        kind: 'note',
        title: 'Not linked',
        headline: `We couldn't find a column that links ${t.fileName} to ${raw.fileName}, so we left it out.`,
        why: '',
        count: 1,
        columns: [],
        examples: [],
        on: true,
        canTurnOff: false,
      });
    }
  }

  runFix(main, joinedColumns(main.fileName), settings);
  runFix(main, repeatedColumn(main.fileName), settings);
  runFix(main, exactCopies(main.fileName, raw), settings);
  runFix(main, repeatedIds(main.fileName), settings, false);

  // The user's own grouped columns come last, made from the cleaned values.
  const groupColumns = applyGroups(main, settings.groups);

  const fixes = [...main.reports, ...lookupWorks.flatMap((l) => l.reports), ...notes];
  const vis = visible(main);
  const summary: CleanSummary = {
    files: [
      { fileName: raw.fileName, role: 'main', rows: raw.rows.length, columns: raw.columns.length },
      ...lookups.map((t) => ({ fileName: t.fileName, role: 'lookup' as const, rows: t.rows.length, columns: t.columns.length })),
    ],
    before: { rows: raw.rows.length, columns: raw.columns.length },
    after: { rows: main.rows.length, columns: vis.length },
    columns: vis.map((c) => summarize(main, c)),
    hiddenColumns: main.cols.filter((c) => c.hiddenBy).map((c) => ({ name: c.name, reason: c.hiddenBy!.reason })),
    fixes,
    ...(groupColumns.length ? { groupColumns } : {}),
  };
  return { main, raw, summary };
}

function summarize(w: Work, c: Column): ColumnSummary {
  let empty = 0;
  const counts = new Map<Cell, number>();
  let min = Infinity;
  let max = -Infinity;
  for (const r of w.rows) {
    const v = r[c.key];
    if (v === null) {
      empty++;
      continue;
    }
    counts.set(v, (counts.get(v) ?? 0) + 1);
    if (typeof v === 'number') {
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  const out: ColumnSummary = { name: c.name, type: c.type, empty, distinct: counts.size, addedBy: c.addedBy };
  if (c.type === 'number' && min <= max) {
    out.min = min;
    out.max = max;
  } else {
    out.top = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 30)
      .map(([value, count]) => ({ value: String(value), count }));
  }
  return out;
}

export { KEYSPACE, show };
