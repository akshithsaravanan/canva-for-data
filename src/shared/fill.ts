import type { ChartSpec, ResultRow } from './spec';

/**
 * Every number a person reads is written by this one function. Two decimals for ordinary numbers; for numbers
 * between -1 and 1 three significant digits instead, so a small average like 0.0012 never shows as "0".
 */
export function formatNumber(n: number, decimals = 2): string {
  if (!Number.isFinite(n)) return '–';
  if (n === 0) return '0'; // also turns -0 into "0"
  if (Math.abs(n) < 1) return n.toLocaleString('en-US', { maximumSignificantDigits: 3 });
  return n.toLocaleString('en-US', { maximumFractionDigits: decimals });
}

const fmt = (n: number) => formatNumber(n);
const pct = (n: number) => `${formatNumber(n, 1)}%`;
const ADDS_UP = ['count', 'count_distinct', 'sum'];

/**
 * The AI writes "{value} athletes won gold"; code fills in the number it computed. Returns null if a
 * placeholder can't be filled from this result, so the caller falls back to a plain sentence instead of
 * showing a wrong one.
 */
export function fillSentence(template: string, spec: ChartSpec, rows: ResultRow[]): string | null {
  const grouped = spec.type !== 'kpi' && spec.type !== 'scatter';
  const show = (n: number) => (spec.percent ? pct(n) : fmt(n));
  // "Other (12 groups)" is a bucket, not a group: it never counts as the top or the lowest.
  const groups = rows.filter((r) => r.value !== null && !String(r.x ?? '').startsWith('Other ('));
  // With a split, rank whole x groups by their totals. That only means something when the parts add up:
  // two averages added together, or two shares of different wholes, are not a value of anything.
  const rankable = !spec.series || (ADDS_UP.includes(spec.agg) && !spec.percent);
  const totals = new Map<string, number>();
  for (const r of groups) totals.set(String(r.x ?? '(blank)'), (totals.get(String(r.x ?? '(blank)')) ?? 0) + (r.value ?? 0));
  const ranked = rankable ? [...totals.entries()].sort((a, b) => b[1] - a[1]) : [];
  const total = rows.reduce((t, r) => t + (r.value ?? 0), 0);
  const [top, second] = ranked;
  const lowest = ranked[ranked.length - 1];
  const isPie = spec.type === 'pie' || spec.type === 'donut';
  // A "top 10" bar chart only adds up the 10 shown: that is not the total, and the top's share of it is not
  // its share of everything. (A pie keeps the rest as "Other", so its slices are the whole.)
  const xCount = new Set(rows.map((r) => r.x)).size;
  const cut = !isPie && spec.limit !== undefined && xCount >= spec.limit;
  const whole = grouped && !spec.percent && !cut && ADDS_UP.includes(spec.agg);
  // A share of a total that has minus values in it can pass 100%, so it isn't given.
  const allPositive = !rows.some((r) => (r.value ?? 0) < 0);

  // The one number of a kpi. (A bar chart that happens to have one bar is still a bar chart: its {value} is unclear.)
  const one = spec.type === 'kpi' && rows[0]?.value != null ? show(rows[0].value) : undefined;
  const values: Record<string, string | undefined> = {
    value: one,
    top: grouped && top ? top[0] : undefined,
    top_value: grouped && top ? show(top[1]) : undefined,
    second: grouped && second ? second[0] : undefined,
    second_value: grouped && second ? show(second[1]) : undefined,
    lowest: grouped && ranked.length > 1 ? lowest[0] : undefined,
    lowest_value: grouped && ranked.length > 1 ? show(lowest[1]) : undefined,
    total: whole ? fmt(total) : undefined,
    top_share: whole && allPositive && top && total > 0 ? pct((top[1] / total) * 100) : undefined,
    groups: grouped ? fmt(new Set(rows.map((r) => r.x)).size) : undefined,
  };
  // On a single number there is only one value to mean: "{top_value}" or "{total}" there is that number.
  if (spec.type === 'kpi') for (const k of ['top_value', 'total']) values[k] ??= one;
  let ok = true;
  const out = template.replace(/\{(\w+)\}/g, (_m, key: string) => {
    const v = values[key];
    if (v === undefined) ok = false;
    return v ?? '';
  });
  return ok ? out : null;
}

/**
 * When the AI's sentence can't be filled in, code writes a plain one from the result, so the number is still
 * said: "Typical athlete age: 24." or "Medals by region: USA has the most, with 5,637."
 */
export function plainSentence(spec: ChartSpec, rows: ResultRow[]): string {
  const title = spec.title.replace(/[.\s]+$/, '');
  const kpi = fillSentence('{value}', spec, rows);
  if (kpi) return `${title}: ${kpi}.`;
  const top = fillSentence('{top} has the most, with {top_value}.', spec, rows);
  if (top && spec.type !== 'scatter' && spec.type !== 'histogram') return `${title}: ${top}`;
  return `${title}.`;
}
