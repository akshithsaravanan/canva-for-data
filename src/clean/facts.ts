import type { PipelineResult } from './pipeline';
import { measureLabel, query } from './engine';
import type { ChartSpec } from '../shared/spec';
import { formatNumber } from '../shared/fill';
import { isBlank } from './text';

/*
 * A fact sheet about the whole table, worked out by code, for "what are the key takeaways?". The AI turns
 * these into a story but may only quote numbers that appear here (or on charts on screen); it never sees rows.
 * Generic on purpose: it looks at column types and sizes, never at particular column names.
 */

const fmt = (n: number) => formatNumber(n, 1);
const pct = (n: number, of: number) => (of > 0 ? `${fmt((n / of) * 100)}%` : '0%');
// "Year", "fiscal_year", "Year of birth"; not "years_of_experience", which is an amount.
const YEAR_NAME = /(^|[^a-z])year([^a-z]|$)/i;
const ID_NAME = /(^|[\s_])(id|code|key|number|no)$/i;

const cache = new WeakMap<PipelineResult, string[]>();

export function factSheet(res: PipelineResult): string[] {
  const hit = cache.get(res);
  if (hit) return hit;
  const s = res.summary;
  const rows = s.after.rows;
  const facts: string[] = [];
  const cols = s.columns;
  const yearLike = (c: (typeof cols)[number]) =>
    c.type === 'number' && (YEAR_NAME.test(c.name) || (c.min !== undefined && c.max !== undefined && c.min >= 1800 && c.max <= 2100 && Number.isInteger(c.min) && c.distinct >= 5 && c.distinct <= 300));
  const idLike = (c: (typeof cols)[number]) => ID_NAME.test(c.name) || (c.type === 'text' && c.distinct > rows * 0.9);
  // An ID that repeats names things that appear on many rows (athletes, hospitals). A "code" column with a
  // handful of values is a grouping, and calling it an ID would make every count below wrong.
  const repeatingId = (c: (typeof cols)[number]) => idLike(c) && c.distinct < rows && c.distinct >= Math.max(20, rows * 0.01);

  facts.push(`The table has ${fmt(rows)} rows and ${cols.length} columns.`);
  const id = cols.find(repeatingId);
  if (id) facts.push(`There are ${fmt(id.distinct)} different ${id.name} values across ${fmt(rows)} rows, so one ${id.name} can appear on many rows; counting rows is not counting ${id.name}s.`);

  // Groups: the most common values and their share of all rows.
  const cats = cols.filter((c) => c.type === 'text' && !idLike(c) && c.distinct >= 2 && c.distinct <= 60 && c.top?.length).slice(0, 6);
  for (const c of cats) {
    const top = c.top!.filter((t) => !isBlank(t.value)).slice(0, 5).map((t) => `${t.value} ${fmt(t.count)} (${pct(t.count, rows)})`);
    facts.push(`${c.name} has ${c.distinct} different values. Most common: ${top.join(', ')}.${c.empty ? ` Empty on ${fmt(c.empty)} rows (${pct(c.empty, rows)}).` : ''}`);
  }

  // Numbers: typical value and range.
  const run = (spec: Partial<ChartSpec>) => query(res, { type: 'kpi', title: '', agg: 'count', filters: [], ...spec } as ChartSpec, [], false);
  const nums = cols.filter((c) => c.type === 'number' && !idLike(c) && !yearLike(c)).slice(0, 6);
  for (const c of nums) {
    const avg = run({ agg: 'avg', y: c.name }).rows[0]?.value;
    const mid = run({ agg: 'median', y: c.name }).rows[0]?.value;
    if (avg == null) continue;
    facts.push(`${c.name}: average ${fmt(avg)}, middle value ${fmt(mid ?? avg)}, from ${fmt(c.min ?? 0)} to ${fmt(c.max ?? 0)}.${c.empty ? ` Missing on ${fmt(c.empty)} rows (${pct(c.empty, rows)}).` : ''}`);
  }

  // Change over time.
  const year = cols.find(yearLike);
  if (year) {
    const counted = id ? { agg: 'count_distinct' as const, y: id.name } : { agg: 'count' as const };
    const r = run({ type: 'line', x: year.name, ...counted }).rows.filter((x) => typeof x.x === 'number');
    if (r.length >= 2) {
      const first = r[0];
      const last = r[r.length - 1];
      const peak = r.reduce((b, x) => ((x.value ?? 0) > (b.value ?? 0) ? x : b), r[0]);
      const what = id ? `different ${id.name}s` : 'rows';
      facts.push(`By ${year.name} (${what}): ${first.x} had ${fmt(first.value ?? 0)}, ${last.x} had ${fmt(last.value ?? 0)}; the most was ${peak.x} with ${fmt(peak.value ?? 0)}.`);
    }
    // How the biggest group's share moved over time, for the first small grouping.
    const split = cats.find((c) => c.distinct <= 6);
    if (split) {
      const sh = run({ type: 'line', x: year.name, series: split.name, agg: 'count', percent: true }).rows.filter((x) => typeof x.x === 'number');
      const lead = split.top!.find((t) => !isBlank(t.value))?.value;
      const mine = sh.filter((x) => x.series === lead);
      if (mine.length >= 2) {
        const a = mine[0];
        const b = mine[mine.length - 1];
        facts.push(`Share of rows that are ${split.name} ${lead}: ${fmt(a.value ?? 0)}% in ${a.x}, ${fmt(b.value ?? 0)}% in ${b.x}.`);
      }
    }
  }

  // Differences between groups.
  for (const c of cats.filter((x) => x.distinct <= 8).slice(0, 2)) {
    for (const n of nums.slice(0, 2)) {
      const r = run({ type: 'bar', x: c.name, agg: 'avg', y: n.name }).rows.filter((x) => x.value != null && x.x !== '(blank)');
      if (r.length < 2) continue;
      facts.push(`Average ${n.name} by ${c.name}: ${r.slice(0, 8).map((x) => `${x.x} ${fmt(x.value!)}`).join(', ')}.`);
    }
  }
  // The biggest groups of a larger grouping, by count.
  const big = cols.find((c) => c.type === 'text' && !idLike(c) && c.distinct > 8 && c.distinct <= 500);
  if (big) {
    const counted = id ? { agg: 'count_distinct' as const, y: id.name } : { agg: 'count' as const };
    let r = run({ type: 'bar', x: big.name, ...counted, limit: 5 });
    // A name that belongs to one ID (a hospital name and its ID) has exactly 1 per group: count rows instead.
    if (id && r.rows.every((x) => (x.value ?? 0) <= 1)) r = run({ type: 'bar', x: big.name, agg: 'count', limit: 5 });
    facts.push(`${measureLabel(r.spec)} by ${big.name}, top 5: ${r.rows.map((x) => `${x.x} ${fmt(x.value ?? 0)}`).join(', ')}.`);
  }

  const out = facts.map((f) => f.slice(0, 400)).slice(0, 30);
  cache.set(res, out);
  return out;
}
