import type { PipelineResult } from './pipeline';
import { isBlank, MISSING } from './text';
import type { Cell, Column } from './types';
import type { ChartSpec, ExplainLine, Filter, PageFilter, QueryResult, ResultRow, TraceStep } from '../shared/spec';
import { formatNumber } from '../shared/fill';

/**
 * The only code that computes numbers the user sees.
 * checkSpec repairs or drops anything in a chart description that doesn't fit
 * the real data; runSpec computes it and records each step; explain turns the
 * steps into plain sentences.
 */

const fmt = (n: number) => formatNumber(n);
const BLANK = '(blank)';
const MAX_PIE = 6;
const MAX_VALUES = 20000;

type AnyFilter = Filter | PageFilter;

interface Lookup {
  byName: Map<string, Column>;
  hidden: Map<string, { name: string; reason: string }>;
  values: (c: Column) => Map<string, Cell>;
  /** The cell in column c written like `v` (any capitals and spacing), or undefined if there is none. */
  find: (c: Column, v: unknown) => Cell | undefined;
}

const valueCache = new WeakMap<PipelineResult, Map<number, Map<string, Cell>>>();

function lookup(res: PipelineResult): Lookup {
  const byName = new Map<string, Column>();
  const hidden = new Map<string, { name: string; reason: string }>();
  for (const c of res.main.cols) {
    if (c.hiddenBy) hidden.set(norm(c.name), { name: c.name, reason: c.hiddenBy.reason });
    else byName.set(norm(c.name), c);
  }
  let cache = valueCache.get(res);
  if (!cache) valueCache.set(res, (cache = new Map()));
  const values = (c: Column) => {
    let m = cache!.get(c.key);
    if (!m) {
      m = new Map();
      for (const r of res.main.rows) {
        const v = r[c.key];
        if (v !== null && m.size < MAX_VALUES) m.set(norm(String(v)), v);
      }
      cache!.set(c.key, m);
    }
    return m;
  };
  const find = (c: Column, v: unknown) => {
    const key = norm(String(v));
    const m = values(c);
    const hit = m.get(key);
    if (hit !== undefined || m.size < MAX_VALUES) return hit;
    // A column with more different values than the list keeps (names, addresses): look through every row.
    for (const r of res.main.rows) {
      const cell = r[c.key];
      if (cell !== null && norm(String(cell)) === key) return cell;
    }
    return undefined;
  };
  return { byName, hidden, values, find };
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const listCols = (cols: string[]) => (cols.length <= 1 ? (cols[0] ?? 'columns') : `${cols.slice(0, -1).join(', ')} and ${cols[cols.length - 1]}`);

/* --------------------------------------------------------------- checking */

export interface Checked {
  spec: ChartSpec;
  warnings: string[];
  missing?: string[];
}

/**
 * Repairs small slips (capital letters, a total of a text column) and drops
 * what can't work, saying so in plain words. With `strict`, a column that no
 * longer exists is reported as missing instead of being dropped — used for
 * pinned charts, which should never silently turn into a different chart.
 */
export function checkSpec(res: PipelineResult, input: ChartSpec, strict = false): Checked {
  const L = lookup(res);
  const warnings: string[] = [];
  const missing: string[] = [];
  const spec: ChartSpec = { ...input, filters: [...(input.filters ?? [])] };
  // Set when a grouping, split or filter the AI asked for had to be left out: its title then describes a
  // different chart ("Gold medals by country" when the gold filter is gone), so it is rewritten.
  let dropped = false;

  const resolve = (name: string | undefined, role: string): Column | undefined => {
    if (!name) return undefined;
    const c = L.byName.get(norm(name));
    if (c) return c;
    if (role !== 'value') dropped = true;
    const h = L.hidden.get(norm(name));
    if (h) warnings.push(`Ignored the column ${h.name}, because ${lower(h.reason)}`);
    else if (strict) missing.push(name);
    else warnings.push(`There's no column called "${name}" in your data, so the ${role} was left out.`);
    return undefined;
  };

  const x = resolve(spec.x, 'grouping');
  const series = resolve(spec.series, 'split');
  const y = resolve(spec.y, 'value');
  spec.x = x?.name;
  spec.series = series?.name;
  spec.y = y?.name;

  const filters: Filter[] = [];
  for (const f of spec.filters) {
    const c = resolve(f.field, 'filter');
    if (!c) continue;
    const fixed = checkFilter(L, c, f, warnings);
    if (fixed) filters.push(fixed);
    else dropped = true;
  }
  spec.filters = filters;
  if (strict && missing.length) return { spec, warnings, missing: [...new Set(missing)] };

  // Two shapes that don't group at all: a spread of one number, and two numbers against each other.
  if (spec.type === 'histogram') {
    const num = y?.type === 'number' ? y : x?.type === 'number' ? x : undefined;
    if (!num) {
      warnings.push('A spread chart needs a column of numbers, so this is shown as bars instead.');
      spec.type = 'bar';
    } else {
      if (spec.series) {
        warnings.push('A spread chart shows one column at a time, so the split was left out.');
        dropped = true;
      }
      const auto = `How ${num.name} is spread out`;
      return { spec: { ...spec, x: undefined, series: undefined, y: num.name, agg: 'count', percent: undefined, sort: undefined, limit: undefined, title: dropped ? auto : spec.title?.trim() || auto }, warnings };
    }
  }
  if (spec.type === 'scatter') {
    if (x?.type === 'number' && y?.type === 'number' && x !== y) {
      const auto = `${y.name} against ${x.name}`;
      const series = spec.series === x.name || spec.series === y.name ? undefined : spec.series;
      return { spec: { ...spec, series, agg: 'count', percent: undefined, sort: undefined, limit: undefined, title: dropped ? auto : spec.title?.trim() || auto }, warnings };
    }
    warnings.push('A scatter chart needs two different number columns, so this is shown as bars instead.');
    spec.type = 'bar';
  }

  // What is measured.
  if (spec.agg === 'count') spec.y = undefined;
  else if (spec.agg === 'count_distinct') {
    if (!y) {
      // "How many different…" without saying what: count the column that identifies each thing.
      const id = identifierColumn(res);
      if (id) {
        spec.y = id.name;
        warnings.push(`Counted each different ${id.name} once, so people or things on several rows are counted one time.`);
      } else {
        spec.agg = 'count';
        warnings.push('There was nothing to count different values of, so this counts rows instead.');
      }
    }
  } else if (!y || y.type !== 'number') {
    if (y) warnings.push(`${y.name} isn't a column of numbers, so this counts rows instead.`);
    spec.agg = 'count';
    spec.y = undefined;
  }

  // Shape.
  if (spec.series && !spec.x) {
    spec.x = spec.series;
    spec.series = undefined;
  }
  if (spec.series === spec.x) spec.series = undefined;
  if (spec.type === 'kpi' && spec.x) spec.type = 'bar';
  if (spec.type !== 'kpi' && !spec.x) spec.type = 'kpi';
  const parts = ['count', 'count_distinct', 'sum'].includes(spec.agg);
  if (spec.type === 'pie' || spec.type === 'donut') {
    if (spec.series) {
      spec.series = undefined;
      dropped = true;
      warnings.push('A pie can only show one grouping, so the split was left out.');
    }
    if (!parts) {
      spec.type = 'bar';
      warnings.push('A pie shows parts of a whole, and averages or highest/lowest values don’t add up to a whole, so this is shown as bars.');
    }
  }
  if ((spec.type === 'stacked_bar' || spec.type === 'heatmap') && !spec.series) {
    spec.type = 'bar';
    warnings.push('Stacked bars and grids need a second grouping, so this is shown as plain bars.');
  }
  if (spec.type === 'stacked_bar' && !parts) {
    spec.type = 'bar';
    warnings.push('Stacked bars add up their parts, and averages don’t add up, so the groups are shown side by side.');
  }
  if (spec.percent && !parts) {
    spec.percent = undefined;
    warnings.push('Percentages only make sense for counts and totals, so the actual values are shown.');
  }
  if (spec.type === 'kpi') spec.percent = undefined;
  if (!spec.x) {
    spec.sort = undefined;
    spec.limit = undefined;
  }
  if (spec.limit !== undefined) {
    const n = Math.round(spec.limit);
    spec.limit = Number.isFinite(n) && n >= 1 ? n : undefined;
  }
  // "Show only": a pie's slices must add up to the whole, and a single number has nothing to hide.
  if (spec.show && (!spec.show.length || !spec.x || (!spec.series && (spec.type === 'pie' || spec.type === 'donut')))) spec.show = undefined;
  // A title must name what was actually computed. If checking had to change the measure (an average of a
  // column that isn't numbers became a count), the requested title ("Average height…") would be a lie.
  // (Spelling repairs, and filling in the column for "how many different", don't change the meaning.)
  const yWas = input.agg === 'count' ? undefined : input.y?.trim().toLowerCase();
  const yNow = spec.agg === 'count' ? undefined : spec.y?.toLowerCase();
  const measureChanged =
    spec.agg !== input.agg || (yWas !== yNow && !(input.agg === 'count_distinct' && !input.y)) || Boolean(input.percent) !== Boolean(spec.percent);
  if (!spec.title?.trim() || measureChanged || dropped) spec.title = describe(spec);
  return { spec, warnings };
}

/** The column that names each person or thing: an ID column if there is one, else a name column. */
function identifierColumn(res: PipelineResult): Column | undefined {
  const cols = res.main.cols.filter((c) => !c.hiddenBy);
  return cols.find((c) => /(^|[\s_])id$/i.test(c.name)) ?? cols.find((c) => /name/i.test(c.name) && c.type === 'text');
}

function lower(s: string) {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

function checkFilter(L: Lookup, c: Column, f: Filter, warnings: string[]): Filter | null {
  const out: Filter = { field: c.name, op: f.op, value: f.value };
  const asNumber = (v: unknown) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string') return null;
    // "2,016" and " 30 " are numbers too.
    const s = /^\s*-?\d{1,3}(,\d{3})+(\.\d+)?\s*$/.test(v) ? v.replace(/,/g, '') : v;
    return s.trim() !== '' && Number.isFinite(Number(s)) ? Number(s) : null;
  };
  const known = (v: unknown): Cell | undefined => {
    if (v === null || v === undefined) return undefined;
    if (c.type === 'number') return asNumber(v) ?? undefined;
    return L.find(c, v);
  };
  const drop = (why: string) => {
    warnings.push(why);
    return null;
  };

  // "is NA" / "is not NA" mean empty / not empty, whether or not cleaning turned "NA" into an empty cell.
  if ((f.op === 'eq' || f.op === 'neq') && typeof f.value === 'string' && MISSING.test(f.value)) {
    return { field: c.name, op: f.op === 'eq' ? 'is_blank' : 'not_blank' };
  }

  switch (f.op) {
    case 'is_blank':
    case 'not_blank':
      out.value = undefined;
      return out;
    case 'eq':
    case 'neq': {
      const v = known(f.value);
      if (v === undefined) return drop(`No ${c.name} is "${f.value}" in your data, so that filter was left out.`);
      out.value = v as string | number;
      return out;
    }
    case 'in': {
      const list = Array.isArray(f.value) ? f.value : [f.value];
      const ok = list.map(known).filter((v): v is string | number => v !== undefined && v !== null);
      const bad = list.filter((v) => known(v) === undefined);
      if (bad.length) warnings.push(`${bad.map((b) => `"${b}"`).join(', ')} ${bad.length === 1 ? "isn't" : "aren't"} in ${c.name}, so ${bad.length === 1 ? 'it was' : 'they were'} left out of the filter.`);
      if (ok.length === 0) return null;
      out.value = ok;
      return out;
    }
    case 'gt':
    case 'lt': {
      const n = asNumber(f.value);
      if (c.type !== 'number' || n === null) return drop(`"more than" and "less than" only work on number columns, so the filter on ${c.name} was left out.`);
      out.value = n;
      return out;
    }
    case 'between': {
      const pair = Array.isArray(f.value) ? f.value.map(asNumber) : [];
      if (c.type !== 'number' || pair.length !== 2 || pair.some((n) => n === null)) return drop(`The range filter on ${c.name} didn't make sense, so it was left out.`);
      out.value = (pair as number[]).sort((a, b) => a - b);
      return out;
    }
    case 'contains':
      if (typeof f.value !== 'string' || !f.value.trim()) return drop(`The "contains" filter on ${c.name} had nothing to look for, so it was left out.`);
      return out;
  }
}

/* -------------------------------------------------------------- computing */

const AGG_WORDS: Record<ChartSpec['agg'], string> = {
  count: 'Number of rows',
  count_distinct: 'Number of different',
  sum: 'Total of',
  avg: 'Average of',
  median: 'Middle value of',
  min: 'Lowest',
  max: 'Highest',
};

export function measureLabel(spec: ChartSpec): string {
  if (spec.type === 'histogram') return `Number of rows by ${spec.y}`;
  if (spec.type === 'scatter') return `${spec.y} against ${spec.x}`;
  const base = spec.agg === 'count' ? AGG_WORDS.count : `${AGG_WORDS[spec.agg]} ${spec.y}`;
  return spec.percent ? `Share of ${base.charAt(0).toLowerCase()}${base.slice(1)} (%)` : base;
}

function describe(spec: ChartSpec): string {
  return spec.x ? `${measureLabel(spec)} by ${spec.x}${spec.series ? ` and ${spec.series}` : ''}` : measureLabel(spec);
}

export function describeFilter(f: AnyFilter): string {
  const v = Array.isArray(f.value) ? f.value : [f.value];
  const page = 'source' in f && f.source === 'page' ? ' (page filter)' : '';
  const words: Record<Filter['op'], string> = {
    eq: `is ${v[0]}`,
    neq: `is not ${v[0]}`,
    in: v.length === 1 ? `is ${v[0]}` : `is one of ${v.join(', ')}`,
    gt: `is more than ${v[0]}`,
    lt: `is less than ${v[0]}`,
    between: `is between ${v[0]} and ${v[1]}`,
    contains: `contains "${v[0]}"`,
    is_blank: 'is empty',
    not_blank: 'is not empty',
  };
  return `${f.field} ${words[f.op]}${page}`;
}

/**
 * The test one filter makes on a cell. In a text column "is" ignores capitals and extra spaces, and a
 * number written as text ("2016") matches a number cell (2016), so the filter keeps every row the user means.
 */
function filterTest(c: Column, f: Filter): (v: Cell) => boolean {
  if (c.type === 'text' && (f.op === 'eq' || f.op === 'neq' || f.op === 'in')) {
    const wanted = new Set((Array.isArray(f.value) ? f.value : [f.value]).map((v) => norm(String(v))));
    const seen = new Map<Cell, boolean>();
    const hit = (v: Cell) => {
      if (v === null) return false;
      let h = seen.get(v);
      if (h === undefined) seen.set(v, (h = wanted.has(norm(String(v)))));
      return h;
    };
    return f.op === 'neq' ? (v) => !hit(v) : hit;
  }
  return (v) => matches(v, f);
}

function matches(v: Cell, f: Filter): boolean {
  const val = f.value;
  switch (f.op) {
    case 'eq':
      return v === val;
    case 'neq':
      return v !== val;
    case 'in':
      return (val as (string | number)[]).includes(v as string | number);
    case 'gt':
      return typeof v === 'number' && v > (val as number);
    case 'lt':
      return typeof v === 'number' && v < (val as number);
    case 'between': {
      const [a, b] = val as number[];
      return typeof v === 'number' && v >= a && v <= b;
    }
    case 'contains':
      return v !== null && String(v).toLowerCase().includes(String(val).toLowerCase());
    case 'is_blank':
      return isBlank(v);
    case 'not_blank':
      return !isBlank(v);
  }
}

interface Acc {
  rows: number;
  sum: number;
  n: number;
  min: number;
  max: number;
  distinct?: Set<Cell>;
  all?: number[];
}

function middle(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** A round step (1, 2 or 5 times a power of ten) that splits the range into about `target` bins. */
function niceStep(range: number, target: number): number {
  const raw = range / target;
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}

/** Plain number for a label: no thousands comma under 10,000 (so years read "2004"), and a real minus sign. */
function short(n: number, decimals = 2): string {
  const s = (n === 0 ? 0 : n).toLocaleString('en-US', { maximumFractionDigits: decimals, useGrouping: Math.abs(n) >= 10_000 });
  return s.replace(/^-/, '−');
}

/** How many decimals a round step needs: 0.05 → 2, 0.5 → 1, 5 → 0. */
const decimalsOf = (step: number) => Math.max(0, -Math.floor(Math.log10(step) + 1e-9));

/** How one number column is spread out: rows counted in equal, round-numbered ranges. */
function histogram(rows: Cell[][], yc: Column, trace: TraceStep[]): { rows: ResultRow[]; trace: TraceStep[] } {
  const values: number[] = [];
  for (const r of rows) if (typeof r[yc.key] === 'number' && Number.isFinite(r[yc.key])) values.push(r[yc.key] as number);
  if (values.length === 0) {
    trace.push({ step: 'chart', label: `There were no numbers in ${yc.name} to spread out`, rows: 0 });
    return { rows: [], trace };
  }
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const skippedNote = values.length < rows.length ? ` (${(rows.length - values.length).toLocaleString('en-US')} cells with no number skipped)` : '';
  if (lo === hi) {
    // Every value is the same: one bar, named by that value, not a made-up range around it.
    const out = [{ x: short(lo, 6), value: values.length }];
    trace.push({ step: 'group', label: `Every one of the ${values.length.toLocaleString('en-US')} values of ${yc.name} is ${short(lo, 6)}`, rows: 1 });
    trace.push({ step: 'aggregate', label: `Counted the rows${skippedNote}`, rows: 1 });
    trace.push({ step: 'chart', label: 'Drew the chart', rows: 1 });
    return { rows: out, trace };
  }
  const whole = values.every(Number.isInteger);
  // A short run of whole numbers (like 1–5 stars, or ages 18–40): one bar per value. Otherwise ~20 round ranges.
  const step = whole && hi - lo <= 40 ? 1 : Math.max(whole ? 1 : 0, niceStep(hi - lo, 20));
  const dec = decimalsOf(step);
  // Rounded to the step's decimals so 0.1 + 0.2 never shows as 0.30000000000000004, and a small nudge so a value
  // sitting exactly on an edge (0.3 with steps of 0.1) goes in the range that starts there, as its label says.
  const round = (n: number) => Number(n.toFixed(dec));
  const bin = (v: number) => Math.floor((v - start) / step + 1e-9);
  const start = round(Math.floor(lo / step + 1e-9) * step);
  const last = bin(hi);
  const counts = new Map<number, number>();
  for (const v of values) {
    const b = Math.min(bin(v), last);
    counts.set(b, (counts.get(b) ?? 0) + 1);
  }
  const out: ResultRow[] = [];
  for (let b = 0; b <= last; b++) {
    const from = round(start + b * step);
    const label = step === 1 && whole ? short(from, 0) : `${short(from, dec)}–${short(round(from + step), dec)}`;
    out.push({ x: label, value: counts.get(b) ?? 0 });
  }
  trace.push({ step: 'group', label: `Put the ${values.length.toLocaleString('en-US')} values of ${yc.name} into ${out.length} equal ranges`, rows: out.length });
  trace.push({ step: 'aggregate', label: `Counted the rows in each range${skippedNote}`, rows: out.length });
  trace.push({ step: 'chart', label: 'Drew the chart', rows: out.length });
  return { rows: out, trace };
}

const MAX_POINTS = 3000;
const MAX_DOT_GROUPS = 3;

/** One dot per row for two number columns; a big file is thinned evenly so the chart stays readable. */
function scatter(rows: Cell[][], xc: Column, yc: Column, sc: Column | undefined, trace: TraceStep[]): { rows: ResultRow[]; trace: TraceStep[] } {
  const both = rows.filter((r) => typeof r[xc.key] === 'number' && typeof r[yc.key] === 'number');
  // "NA" and empty colour the same "(blank)" group, as in every other chart.
  const groupOf = (r: Cell[]) => (isBlank(r[sc!.key]) ? BLANK : String(r[sc!.key]));
  // Colouring by a column: the 3 biggest groups keep their colour, the rest are "Other".
  let keepGroups: Set<string> | undefined;
  if (sc) {
    const sizes = new Map<string, number>();
    for (const r of both) {
      const s = groupOf(r);
      sizes.set(s, (sizes.get(s) ?? 0) + 1);
    }
    keepGroups = new Set([...sizes.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_DOT_GROUPS).map(([k]) => k));
  }
  const stride = Math.max(1, Math.ceil(both.length / MAX_POINTS));
  const out: ResultRow[] = [];
  for (let i = 0; i < both.length; i += stride) {
    const r = both[i];
    const s = sc ? groupOf(r) : undefined;
    out.push({ x: r[xc.key] as number, value: r[yc.key] as number, ...(sc ? { series: keepGroups!.has(s!) ? s! : 'Other' } : {}) });
  }
  trace.push({ step: 'filter', label: `Kept the ${both.length.toLocaleString('en-US')} rows that have both ${xc.name} and ${yc.name}`, rows: both.length });
  if (stride > 1) trace.push({ step: 'limit', label: `Drew every ${stride === 2 ? 'second' : `${stride}th`} row, ${out.length.toLocaleString('en-US')} dots, so the chart stays readable`, rows: out.length });
  trace.push({ step: 'chart', label: 'Drew the chart', rows: out.length });
  return { rows: out, trace };
}

/* ------------------------------------------------------------- ordering x */

const MONTH = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?:uary|ruary|ch|il|e|y|ust|t|tember|ember|ober)?\.?(?:,?\s+(\d{4}))?$/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY = /^(mon(day)?|tue(s(day)?)?|wed(nesday)?|thu(rs(day)?)?|fri(day)?|sat(urday)?|sun(day)?)\.?$/i;
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const ISO = /^\d{4}-\d{1,2}(-\d{1,2})?([ T].*)?$/;
const SLASH = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/;
const QUARTER = /^(?:q([1-4])[\s-]*(\d{4})|(\d{4})[\s-]*q([1-4]))$/i;
const PLAIN_NUMBER = /^\s*-?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?\s*$/;
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export type XKind = 'number' | 'date' | 'month' | 'weekday' | 'quarter' | 'text';

/**
 * Puts x values in their natural order: numbers by size (also when written as text), dates by time (also
 * "4/2/2021"), months January to December, weekdays Monday to Sunday, "Q1 2021" by quarter, and other text
 * like "Item 2" before "Item 10". Blanks are left to the caller.
 */
export function xOrder(values: (string | number)[]): { kind: XKind; compare: (a: string | number, b: string | number) => number } {
  const texts = values.map((v) => String(v).trim());
  const every = (re: RegExp) => texts.length > 0 && texts.every((t) => re.test(t));
  const byKey = (kind: XKind, key: (t: string) => number | string) => {
    const keys = new Map<string, number | string>(texts.map((t) => [t, key(t)]));
    return {
      kind,
      compare: (a: string | number, b: string | number) => {
        const ka = keys.get(String(a).trim()) ?? String(a);
        const kb = keys.get(String(b).trim()) ?? String(b);
        if (typeof ka === 'number' && typeof kb === 'number') return ka - kb || collator.compare(String(a), String(b));
        return collator.compare(String(ka), String(kb));
      },
    };
  };
  if (values.every((v) => typeof v === 'number') || every(PLAIN_NUMBER)) return byKey('number', (t) => Number(t.replace(/,/g, '')));
  if (every(ISO)) {
    // Zero-pad so "2021-4-2" sorts with "2021-04-10".
    return byKey('date', (t) => t.replace(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/, (_m, y, m, d) => `${y}-${m.padStart(2, '0')}${d ? `-${d.padStart(2, '0')}` : ''}`));
  }
  if (every(SLASH)) {
    const parts = texts.map((t) => SLASH.exec(t)!);
    const dayFirst = parts.some((p) => +p[1] > 12) && !parts.some((p) => +p[2] > 12);
    return byKey('date', (t) => {
      const p = SLASH.exec(t)!;
      const y = p[3].length === 2 ? (+p[3] < 50 ? 2000 : 1900) + +p[3] : +p[3];
      const [m, d] = dayFirst ? [+p[2], +p[1]] : [+p[1], +p[2]];
      return y * 10_000 + m * 100 + d;
    });
  }
  if (every(MONTH)) {
    return byKey('month', (t) => {
      const p = MONTH.exec(t)!;
      return (p[2] ? +p[2] : 0) * 100 + MONTHS.indexOf(p[1].toLowerCase());
    });
  }
  if (every(DAY)) return byKey('weekday', (t) => DAYS.indexOf(t.slice(0, 3).toLowerCase()));
  if (every(QUARTER)) {
    return byKey('quarter', (t) => {
      const p = QUARTER.exec(t)!;
      return p[1] ? +p[2] * 10 + +p[1] : +p[3] * 10 + +p[4];
    });
  }
  return { kind: 'text', compare: (a, b) => collator.compare(String(a), String(b)) };
}

/* ------------------------------------------------------------ grouping */

const newAcc = (): Acc => ({ rows: 0, sum: 0, n: 0, min: Infinity, max: -Infinity });

function mergeAcc(into: Acc, a: Acc) {
  into.rows += a.rows;
  into.sum += a.sum;
  into.n += a.n;
  into.min = Math.min(into.min, a.min);
  into.max = Math.max(into.max, a.max);
  if (a.distinct) for (const v of a.distinct) (into.distinct ??= new Set()).add(v);
  if (a.all) (into.all ??= []).push(...a.all);
}

const ADDS_UP: ChartSpec['agg'][] = ['count', 'count_distinct', 'sum'];

export function runSpec(res: PipelineResult, spec: ChartSpec, pageFilters: PageFilter[] = []): { rows: ResultRow[]; trace: TraceStep[] } {
  const { main, summary } = res;
  const col = (name?: string) => (name ? main.cols.find((c) => c.name === name && !c.hiddenBy) : undefined);
  const trace: TraceStep[] = [];
  const files = summary.files.map((f) => f.fileName);
  trace.push({ step: 'source', label: `Took ${files.length > 1 ? 'your files' : 'your file'} ${files.join(' and ')}`, rows: summary.before.rows });
  // Only fixes that change values or rows count as cleaning. Matching a lookup file combines files, and a
  // flag only points at rows, so data used "as is" honestly says nothing was changed.
  const cleaning = summary.fixes.filter((f) => f.on && f.kind !== 'note' && f.kind !== 'join' && f.kind !== 'flag').length;
  const joins = summary.fixes.filter((f) => f.on && f.kind === 'join');
  trace.push({
    step: 'clean',
    label: cleaning > 0 ? `Cleaned it (${cleaning} ${cleaning === 1 ? 'fix' : 'fixes'} switched on)` : 'Used your data as it is, with nothing changed',
    rows: main.rows.length,
  });
  for (const j of joins) trace.push({ step: 'group', label: `${j.title}, which added ${listCols(j.columns.slice(1))}`, rows: main.rows.length });

  let kept = main.rows;
  for (const f of [...spec.filters, ...pageFilters]) {
    const c = col(f.field);
    if (!c) continue;
    const test = filterTest(c, f);
    kept = kept.filter((r) => test(r[c.key]));
    trace.push({ step: 'filter', label: `Kept rows where ${describeFilter(f)}`, rows: kept.length });
  }

  const xc = col(spec.x);
  const sc = col(spec.series);
  const yc = col(spec.y);

  if (spec.type === 'histogram' && yc) return histogram(kept, yc, trace);
  if (spec.type === 'scatter' && xc && yc) return scatter(kept, xc, yc, sc, trace);

  // One accumulator per (x, split) pair, and with a split one per x as well: an x group is ranked by its own
  // value (the average of all its rows), not by adding up the averages of its parts.
  const groups = new Map<string, { xid: string; x?: Cell; s?: Cell; acc: Acc }>();
  const byX = new Map<string, Acc>();
  const everyone = spec.agg === 'count_distinct' ? new Set<Cell>() : undefined;
  let skipped = 0;
  const add = (a: Acc, v: Cell) => {
    a.rows++;
    if (!yc) return;
    if (spec.agg === 'count_distinct') {
      if (!isBlank(v)) (a.distinct ??= new Set()).add(v);
    } else if (typeof v === 'number') {
      a.sum += v;
      a.n++;
      if (v < a.min) a.min = v;
      if (v > a.max) a.max = v;
      if (spec.agg === 'median') (a.all ??= []).push(v);
    }
  };
  for (const r of kept) {
    // Empty and "NA" cells fall into one "(blank)" group, not two.
    const xv = xc ? (isBlank(r[xc.key]) ? null : r[xc.key]) : undefined;
    const sv = sc ? (isBlank(r[sc.key]) ? null : r[sc.key]) : undefined;
    const xid = xv === null || xv === undefined ? '\u0000' : String(xv);
    const id = sc ? `${xid}\u0001${sv === null ? '\u0000' : String(sv)}` : xid;
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { xid, x: xv, s: sv, acc: newAcc() }));
    const v = yc ? r[yc.key] : null;
    add(g.acc, v);
    if (sc) {
      let a = byX.get(xid);
      if (!a) byX.set(xid, (a = newAcc()));
      add(a, v);
    }
    if (yc) {
      if (spec.agg === 'count_distinct') {
        if (!isBlank(v)) everyone!.add(v);
      } else if (typeof v !== 'number') skipped++;
    }
  }
  if (!sc) for (const g of groups.values()) byX.set(g.xid, g.acc);
  if (xc) trace.push({ step: 'group', label: `Grouped by ${xc.name}${sc ? ` and split by ${sc.name}` : ''}`, rows: groups.size });

  const value = (a: Acc): number | null => {
    switch (spec.agg) {
      case 'count':
        return a.rows;
      case 'count_distinct':
        return a.distinct?.size ?? 0;
      case 'sum':
        return a.n ? a.sum : null;
      case 'avg':
        return a.n ? a.sum / a.n : null;
      case 'median':
        return middle(a.all ?? []);
      case 'min':
        return a.n ? a.min : null;
      case 'max':
        return a.n ? a.max : null;
    }
  };
  const aggWords: Record<ChartSpec['agg'], string> = {
    count: 'Counted the rows',
    count_distinct: `Counted the different values of ${spec.y}`,
    sum: `Added up ${spec.y}`,
    avg: `Worked out the average of ${spec.y}`,
    median: `Found the middle value of ${spec.y} (half are above it, half below)`,
    min: `Found the lowest ${spec.y}`,
    max: `Found the highest ${spec.y}`,
  };
  trace.push({
    step: 'aggregate',
    label: `${aggWords[spec.agg]}${skipped ? ` (${fmt(skipped)} cells with no number skipped)` : ''}`,
    rows: Math.max(groups.size, 1),
  });

  // A group of "NA" cells is the same as a group of empty ones, so charts agree whether or not "NA" was cleaned.
  const show = (v: Cell | undefined): string | number => (isBlank(v) ? BLANK : (v as string | number));
  let items = [...groups.values()].map((g) => ({
    xid: g.xid,
    row: { ...(xc ? { x: show(g.x) } : {}), ...(sc ? { series: String(show(g.s)) } : {}), value: value(g.acc) } as ResultRow,
  }));

  if (!xc) {
    const rows = items.map((i) => i.row);
    trace.push({ step: 'chart', label: 'The answer', rows: 1 });
    return { rows: rows.length ? rows : [{ value: spec.agg === 'count' || spec.agg === 'count_distinct' ? 0 : null }], trace };
  }

  // Shares: each group as a percent of all groups (with a split, of its own x group). Worked out before
  // any "top N" cut, so a share is always of the real whole.
  if (spec.percent) {
    const whole = new Map<string, number>();
    const keyOf = (i: (typeof items)[number]) => (sc ? i.xid : '');
    for (const i of items) whole.set(keyOf(i), (whole.get(keyOf(i)) ?? 0) + (i.row.value ?? 0));
    items = items.map((i) => {
      const t = whole.get(keyOf(i)) ?? 0;
      return { ...i, row: { ...i.row, value: t > 0 && i.row.value !== null ? (i.row.value / t) * 100 : null } };
    });
    trace.push({ step: 'aggregate', label: sc ? `Turned each into a percent of its ${xc.name} group` : 'Turned each into a percent of the total', rows: items.length });
  }

  // Counting different people per group: one person can be in two groups, so parts can add up to more than the whole.
  if (everyone && !sc && (spec.type === 'pie' || spec.type === 'donut' || spec.percent)) {
    const added = items.reduce((t, i) => t + (i.row.value ?? 0), 0);
    if (!spec.percent && added > everyone.size) {
      trace.push({ step: 'aggregate', label: `Some ${spec.y} values are in more than one ${xc.name} group, so the slices add up to ${fmt(added)}, more than the ${fmt(everyone.size)} different ${spec.y} in total`, rows: items.length });
    }
  }

  // Order the x groups.
  const xShown = new Map<string, string | number>();
  for (const i of items) if (!xShown.has(i.xid)) xShown.set(i.xid, i.row.x as string | number);
  const xids = [...xShown.keys()];
  const order = xOrder(xids.filter((id) => id !== '\u0000').map((id) => xShown.get(id)!));
  const isPie = spec.type === 'pie' || spec.type === 'donut';
  const overTime = spec.type === 'line' || spec.type === 'area';
  const ordered = xc.type === 'number' || (order.kind !== 'text' && order.kind !== 'number') || (overTime && order.kind === 'number');
  const sort = spec.sort ?? (isPie ? { by: 'value' as const, dir: 'desc' as const } : ordered || overTime ? { by: 'x' as const, dir: 'asc' as const } : { by: 'value' as const, dir: 'desc' as const });
  const byXOrder = (a: string, b: string, dir: 'asc' | 'desc') => {
    if (a === '\u0000') return 1; // "(blank)" always last
    if (b === '\u0000') return -1;
    const d = order.compare(xShown.get(a)!, xShown.get(b)!);
    return dir === 'asc' ? d : -d;
  };
  const rank = new Map(xids.map((id) => [id, value(byX.get(id)!)]));
  const sorted = [...xids].sort((a, b) => {
    if (sort.by === 'x') return byXOrder(a, b, sort.dir);
    const va = rank.get(a);
    const vb = rank.get(b);
    // Groups with no value (an average of nothing) go last either way; ties keep x order.
    if (va == null || vb == null) return va == null && vb == null ? byXOrder(a, b, 'asc') : va == null ? 1 : -1;
    return (sort.dir === 'asc' ? va - vb : vb - va) || byXOrder(a, b, 'asc');
  });
  trace.push({ step: 'sort', label: sort.by === 'x' ? `Put them in order of ${xc.name}${sort.dir === 'desc' ? ', last first' : ''}` : `Put the ${sort.dir === 'desc' ? 'largest' : 'smallest'} first`, rows: sorted.length });

  let keepXs = sorted;
  if (spec.limit && spec.limit < sorted.length && !isPie) {
    keepXs = sorted.slice(0, spec.limit);
    const which = sort.by === 'value' ? (sort.dir === 'desc' ? `top ${spec.limit}` : `bottom ${spec.limit}`) : `first ${spec.limit} in this order`;
    trace.push({ step: 'limit', label: `Kept the ${which}, of ${fmt(sorted.length)} ${xc.name} groups`, rows: keepXs.length });
  }
  // A line runs left to right in time, whatever decided which points are on it.
  if (overTime && !(sort.by === 'x' && sort.dir === 'asc')) {
    keepXs = [...keepXs].sort((a, b) => byXOrder(a, b, 'asc'));
    trace.push({ step: 'sort', label: `Drew them in order of ${xc.name}`, rows: keepXs.length });
  }
  const pos = new Map(keepXs.map((x, i) => [x, i]));
  items = items.filter((i) => pos.has(i.xid)).sort((a, b) => pos.get(a.xid)! - pos.get(b.xid)!);

  // On a line split by a column, a year with no rows for one group is a real zero for counts and totals,
  // not a gap to draw across.
  if (overTime && sc && ADDS_UP.includes(spec.agg)) {
    const seriesNames = [...new Set(items.map((i) => i.row.series!))];
    const have = new Set(items.map((i) => `${i.xid}\u0001${i.row.series}`));
    const filled: typeof items = [];
    let zeros = 0;
    for (const xid of keepXs) {
      filled.push(...items.filter((i) => i.xid === xid));
      for (const s of seriesNames) {
        if (have.has(`${xid}\u0001${s}`)) continue;
        filled.push({ xid, row: { x: xShown.get(xid), series: s, value: 0 } });
        zeros++;
      }
    }
    if (zeros) {
      items = filled;
      trace.push({ step: 'aggregate', label: `Showed ${fmt(zeros)} ${zeros === 1 ? 'point' : 'points'} with no rows as 0`, rows: items.length });
    }
  }

  // "Show only these": everything above (shares, totals, zeros) used every group; now hide the rest.
  if (spec.show?.length) {
    const want = new Set(spec.show.map((v) => String(v).trim().toLowerCase()));
    const label = (i: (typeof items)[number]) => String((sc ? i.row.series : i.row.x) ?? '').trim().toLowerCase();
    const kept = items.filter((i) => want.has(label(i)));
    const what = sc ? sc.name : xc.name;
    if (kept.length) {
      const names = [...new Set(kept.map((i) => String(sc ? i.row.series : i.row.x)))];
      items = kept;
      trace.push({ step: 'aggregate', label: `Showed only ${what} ${names.join(', ')}${spec.percent ? '; the percents still count everyone' : ''}`, rows: items.length });
    } else {
      trace.push({ step: 'aggregate', label: `None of ${spec.show.join(', ')} are in ${what}, so every ${what} is shown`, rows: items.length });
    }
  }

  let rows = items.map((i) => i.row);
  if (isPie) {
    const cap = Math.min(spec.limit ?? MAX_PIE, MAX_PIE);
    // One leftover group is shown as itself: "Other (1 group)" would hide its name for nothing.
    if (items.length > cap + 1) {
      const rest = items.slice(cap);
      let otherValue: number;
      if (spec.percent) otherValue = rest.reduce((t, i) => t + (i.row.value ?? 0), 0);
      else {
        // Worked out from the rows themselves, so "different athletes" in Other counts each athlete once.
        const merged = newAcc();
        for (const i of rest) mergeAcc(merged, byX.get(i.xid)!);
        otherValue = value(merged) ?? 0;
      }
      rows = [...rows.slice(0, cap), { x: `Other (${rest.length} ${xc.name} groups)`, value: otherValue }];
      trace.push({ step: 'limit', label: `Put the other ${rest.length} groups together as "Other"${spec.agg === 'count_distinct' && !spec.percent ? '' : ', so the slices add up to the whole'}`, rows: rows.length });
    }
  }
  trace.push({ step: 'chart', label: 'Drew the chart', rows: keepXs.length });
  return { rows, trace };
}

/* ------------------------------------------------------------- explaining */

export function explain(res: PipelineResult, spec: ChartSpec, trace: TraceStep[], rows: ResultRow[], warnings: string[]): ExplainLine[] {
  const lines: ExplainLine[] = [];
  const used = new Set([spec.x, spec.series, spec.y, ...spec.filters.map((f) => f.field)].filter(Boolean) as string[]);
  const [source, cleaned, ...steps] = trace;
  lines.push({ kind: 'source', text: source.label, rows: source.rows });
  lines.push({ kind: 'step', text: cleaned.label, rows: cleaned.rows });

  for (const w of warnings) if (w.startsWith('Ignored')) lines.push({ kind: 'ignored', text: w });

  // Cleaning that changes this particular answer.
  for (const f of res.summary.fixes) {
    if (!f.on || f.fileName !== res.main.fileName && f.kind !== 'join') continue;
    const touches = f.columns.filter((c) => used.has(c));
    if (f.kind === 'rows') {
      lines.push({ kind: 'assumption', text: `${f.count.toLocaleString('en-US')} copied rows were removed before counting.`, fixId: f.id });
    } else if (touches.length > 0 && f.kind !== 'join') {
      lines.push({ kind: 'assumption', text: `${f.title} changed ${touches.join(' and ')}.`, fixId: f.id });
    } else if (f.kind === 'join' && touches.some((c) => c !== f.columns[0])) {
      lines.push({ kind: 'assumption', text: `${touches.filter((c) => c !== f.columns[0]).join(' and ')} came from matching your other file.${f.detail ? ` ${f.detail}` : ''}`, fixId: f.id });
    }
  }
  // A column the user grouped themselves: say how it was made, so a chart by it can be read correctly.
  for (const g of res.summary.groupColumns ?? []) {
    if (g.missing || !used.has(g.name)) continue;
    const named = g.groups.filter((x) => x.label.trim() && x.values.length);
    const parts = named.map((x) => `${x.label.trim()} = ${x.values.slice(0, 6).join(', ')}${x.values.length > 6 ? ` and ${x.values.length - 6} more` : ''}`);
    lines.push({
      kind: 'assumption',
      text: `${g.name} is your own grouping of ${g.source}: ${parts.join('; ') || 'no groups yet'}; everything else is "${g.other}".`,
    });
  }
  for (const name of [spec.x, spec.series]) {
    if (!name) continue;
    const c = res.summary.columns.find((s) => s.name === name);
    if (c && c.empty > 0)
      lines.push({ kind: 'assumption', text: `Rows with no ${name} are shown as "${BLANK}" (${c.empty.toLocaleString('en-US')} such rows in the whole file).` });
  }

  // Row counts only make sense for filters; grouping steps count groups, not rows.
  for (const s of steps) if (s.step !== 'chart') lines.push({ kind: 'step', text: s.label, rows: s.step === 'filter' ? s.rows : undefined });

  const n = rows.length;
  const groups = new Set(rows.map((r) => r.x)).size;
  const NAMES: Record<ChartSpec['type'], string> = {
    kpi: 'single number',
    bar: 'bar chart',
    stacked_bar: 'stacked bar chart',
    line: 'line chart',
    area: 'area chart',
    pie: 'pie',
    donut: 'donut',
    scatter: 'scatter chart',
    histogram: 'spread chart',
    heatmap: 'grid',
    table: 'table',
  };
  const result =
    spec.type === 'kpi'
      ? `The answer: ${rows[0]?.value === null || rows[0]?.value === undefined ? 'no value' : fmt(rows[0].value)}`
      : spec.type === 'table'
        ? `Listed ${fmt(groups)} ${spec.x} groups in a table${spec.series ? `, split by ${spec.series}` : ''}`
        : spec.type === 'scatter'
          ? `Drew ${fmt(n)} dots, one per row`
          : spec.type === 'histogram'
            ? `Drew a spread chart of ${spec.y} in ${n} ranges`
            : `Drew ${/^[aeiou]/.test(NAMES[spec.type]) ? 'an' : 'a'} ${NAMES[spec.type]} of ${fmt(groups)} ${spec.x} groups`;
  lines.push({ kind: 'result', text: result });
  return lines;
}

/* ----------------------------------------------------------------- query */

export function query(res: PipelineResult, input: ChartSpec, pageFilters: PageFilter[], strict: boolean): QueryResult {
  const checked = checkSpec(res, input, strict);
  if (checked.missing) return { spec: checked.spec, warnings: checked.warnings, rows: [], trace: [], lines: [], missing: checked.missing };
  const L = lookup(res);
  const pf: PageFilter[] = [];
  for (const f of pageFilters) {
    const c = L.byName.get(norm(f.field));
    if (!c) continue;
    const ok = checkFilter(L, c, f, []);
    if (ok) pf.push({ ...ok, source: 'page' });
  }
  const { rows, trace } = runSpec(res, checked.spec, pf);
  return { spec: checked.spec, warnings: checked.warnings, rows, trace, lines: explain(res, checked.spec, trace, rows, checked.warnings) };
}
