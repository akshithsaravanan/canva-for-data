import type { ChartSpec, Filter, ResultRow } from './spec';
import { formatNumber } from './fill';

/*
 * Charts on screen, written as short text the AI can read: what was measured and the numbers code computed.
 * Only totals, averages and counts per group, never rows. Lets the AI talk about pinned charts and tie
 * several of them into one story, without ever working a number out itself.
 */

const fmt = (n: number) => formatNumber(n);
const MAX_GROUPS = 12;
const MAX_BINS = 30;

/** How strongly two number columns rise or fall together: -1 to 1. */
export function correlation(rows: ResultRow[]): number | null {
  const pts = rows.filter((r) => typeof r.x === 'number' && typeof r.value === 'number') as { x: number; value: number }[];
  if (pts.length < 3) return null;
  const n = pts.length;
  const mx = pts.reduce((t, p) => t + p.x, 0) / n;
  const my = pts.reduce((t, p) => t + p.value, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (const p of pts) {
    sxy += (p.x - mx) * (p.value - my);
    sxx += (p.x - mx) ** 2;
    syy += (p.value - my) ** 2;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}

function strength(r: number): string {
  const a = Math.abs(r);
  const how = a >= 0.7 ? 'strongly' : a >= 0.4 ? 'clearly' : a >= 0.2 ? 'slightly' : 'hardly at all';
  return a < 0.2 ? 'they hardly move together' : `${how} ${r > 0 ? 'rise together' : 'move in opposite directions'}`;
}

const OPS: Record<Filter['op'], string> = {
  eq: 'is',
  neq: 'is not',
  in: 'is one of',
  gt: 'is more than',
  lt: 'is less than',
  between: 'is between',
  contains: 'contains',
  is_blank: 'is empty',
  not_blank: 'is not empty',
};
const describe = (f: Filter) => `${f.field} ${OPS[f.op]}${f.value === undefined ? '' : ` ${Array.isArray(f.value) ? f.value.join(f.op === 'between' ? ' and ' : ', ') : f.value}`}`;

/**
 * `pageFilters`: the page's filter bar, which applies to every chart. Without it the AI would read numbers
 * worked out for 2000–2016 as numbers for all the data.
 */
export function chartDigest(spec: ChartSpec, rows: ResultRow[], measure: string, pageFilters: Filter[] = []): string {
  const all = [...spec.filters, ...pageFilters];
  const filters = all.length ? ` Only rows where ${all.map(describe).join(' and ')}.` : '';
  const head = `"${spec.title}" (${spec.type.replace('_', ' ')}).${filters}`;
  const v = (n: number | null) => (n === null ? 'none' : `${fmt(n)}${spec.percent ? '%' : ''}`);

  if (rows.length === 0) return `${head} Nothing to show for these filters.`;
  if (spec.type === 'kpi') return `${head} ${measure}: ${v(rows[0].value)}.`;
  if (spec.type === 'scatter') {
    const r = correlation(rows);
    return `${head} ${fmt(rows.length)} dots of ${spec.y} against ${spec.x}${r === null ? '.' : `: ${strength(r)} (correlation ${r.toFixed(2)}).`}`;
  }
  if (spec.type === 'histogram') {
    const top = rows.reduce((b, r) => ((r.value ?? 0) > (b.value ?? 0) ? r : b), rows[0]);
    const more = rows.length > MAX_BINS ? ` (and ${rows.length - MAX_BINS} more ranges, holding ${fmt(rows.slice(MAX_BINS).reduce((t, r) => t + (r.value ?? 0), 0))} rows)` : '';
    return `${head} Rows in each range of ${spec.y}: ${rows.slice(0, MAX_BINS).map((r) => `${r.x}: ${fmt(r.value ?? 0)}`).join('; ')}${more}. Most common range: ${top.x}.`;
  }
  // Over time (or any ordered number x): evenly spaced x values, always the first and the last, so the
  // AI sees the whole span. Otherwise the biggest groups, which come first.
  const xs = [...new Set(rows.map((r) => r.x))];
  const ordered = spec.type === 'line' || spec.type === 'area' || (spec.sort?.by !== 'value' && xs.every((x) => typeof x === 'number' || x === '(blank)'));
  const pick = ordered && xs.length > MAX_GROUPS ? new Set(Array.from({ length: MAX_GROUPS }, (_, i) => xs[Math.round((i * (xs.length - 1)) / (MAX_GROUPS - 1))])) : new Set(xs.slice(0, MAX_GROUPS));
  const shown = rows.filter((r) => pick.has(r.x)).slice(0, MAX_GROUPS * (spec.series ? 3 : 1));
  const list = shown.map((r) => `${r.x ?? '(blank)'}${r.series != null ? ` / ${r.series}` : ''}: ${v(r.value)}`).join('; ');
  // Say exactly what was left out, so the AI never reads a partial list as the whole chart.
  const xsLeft = xs.length - new Set(shown.map((r) => r.x)).size;
  const left = rows.length - shown.length;
  const more = left === 0 ? '' : xsLeft > 0 ? ` (and ${fmt(xsLeft)} more ${spec.x} groups not listed)` : ` (and ${fmt(left)} more values not listed)`;
  // A "top 10" chart adds up to the total of those 10, not of everything.
  const cut = spec.type !== 'pie' && spec.type !== 'donut' && spec.limit !== undefined && xs.length >= spec.limit;
  const sum = fmt(rows.reduce((t, r) => t + (r.value ?? 0), 0));
  const total =
    !spec.percent && ['count', 'count_distinct', 'sum'].includes(spec.agg) && !spec.series ? (cut ? ` Total of these ${fmt(xs.length)} groups only (not of all groups): ${sum}.` : ` Total: ${sum}.`) : '';
  return `${head} ${measure} by ${spec.x}${spec.series ? ` and ${spec.series}` : ''}: ${list}${more}.${total}`;
}
