/*
 * Draws a chart whose numbers code has already computed: bars, lines, areas, pies, scatter, spread charts,
 * grids, single numbers and tables, all with the same thin marks, light grid and hover tooltips.
 */
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { ChartSpec, ResultRow, ThemeName } from '../shared/spec';
import { measureLabel } from '../clean/engine';
import { THEMES } from './themes';
import './charts.css';

/*
 * Chart look, following the dataviz and dashboard-design guidance:
 * - Colour by job: one hue for a single series, the theme's fixed order for series, one hue light→dark for a grid.
 * - Thin marks: bars at most 24px with a 4px rounded end; 2px lines; area washes at 10%; dots r=4 with a 2px
 *   ring in the background colour; touching fills separated by a 2px background-coloured gap, never a border.
 * - Quiet axes: hairline solid gridlines, round ticks (in full under 10,000, compact above).
 * - A legend only when there are two or more series; values live in the tooltip and table, not on every mark.
 * - Pies are drawn when asked for, capped at 6 slices plus "Other" by the engine.
 */

const MAX_SERIES = 8;
const BAR = 24;
const TICK = { fill: 'var(--ink-soft)', fontSize: 12 };
const OTHER = 'var(--ink-faint)';
const full = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

const xLabel = (x: ResultRow['x']): string => (x == null || x === '' ? '(blank)' : String(x));
const cut = (s: string, n = 22): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function valueLabel(spec: ChartSpec): string {
  return measureLabel(spec);
}

interface Pivot {
  data: Record<string, string | number | null>[];
  keys: string[];
  trimmed: boolean;
}

/** One object per x (row order kept), one key per series; keeps the 8 largest series. */
function pivot(rows: ResultRow[], hasSeries: boolean): Pivot {
  if (!hasSeries) {
    return { data: rows.map((r) => ({ x: xLabel(r.x), value: r.value })), keys: ['value'], trimmed: false };
  }
  const totals = new Map<string, number>();
  for (const r of rows) {
    const s = xLabel(r.series);
    totals.set(s, (totals.get(s) ?? 0) + (r.value ?? 0));
  }
  const all = [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const keys = all.slice(0, MAX_SERIES);
  const keep = new Set(keys);
  const byX = new Map<string, Record<string, string | number | null>>();
  for (const r of rows) {
    const s = xLabel(r.series);
    if (!keep.has(s)) continue;
    const x = xLabel(r.x);
    let o = byX.get(x);
    if (!o) {
      o = { x };
      byX.set(x, o);
    }
    o[s] = r.value;
  }
  return { data: [...byX.values()], keys, trimmed: all.length > MAX_SERIES };
}

interface TipItem {
  name?: string | number;
  value?: number | string | null;
  color?: string;
  payload?: { fill?: string; x?: number | string; value?: number; series?: string };
}
interface TipProps {
  active?: boolean;
  payload?: TipItem[];
  label?: string | number;
}

/** Dark tooltip: the exact value large, what it is in a muted line under it. */
function makeTip(unit: string, format: (n: number) => string) {
  return function Tip({ active, payload, label }: TipProps) {
    if (!active || !payload || payload.length === 0) return null;
    const title = label ?? (payload.length === 1 ? payload[0].name : undefined);
    return (
      <div className="chart-tooltip">
        {title !== undefined && <div className="chart-tooltip-title">{String(title)}</div>}
        {payload.map((p, i) => {
          const name = p.name === 'value' || p.name === title ? unit : String(p.name ?? '');
          return (
            <div className="chart-tooltip-row" key={i}>
              <span className="chart-swatch" style={{ background: p.color ?? p.payload?.fill }} />
              <span className="chart-tooltip-value">{typeof p.value === 'number' ? format(p.value) : '–'}</span>
              <span className="chart-tooltip-label">{name}</span>
            </div>
          );
        })}
      </div>
    );
  };
}

function Wrap({ children, note }: { children: ReactNode; note?: string }) {
  return (
    <div className="chart-wrap">
      {note && <p className="chart-note">{note}</p>}
      {children}
    </div>
  );
}

export function ChartView({
  spec,
  rows,
  theme,
  height = 280,
}: {
  spec: ChartSpec;
  rows: ResultRow[];
  theme: ThemeName;
  height?: number;
}) {
  const colors = THEMES[theme];
  const hasSeries = rows.some((r) => r.series != null) && !!spec.series;
  const pv = useMemo(() => pivot(rows, hasSeries), [rows, hasSeries]);
  const unit = valueLabel(spec);
  const pctSuffix = spec.percent ? '%' : '';
  const format = (n: number) => `${full.format(n)}${pctSuffix}`;
  const maxValue = rows.reduce((m, r) => Math.max(m, Math.abs(r.value ?? 0)), 0);
  // Axis ticks in full under 10,000, compact above (one style per axis).
  const tickFormat = (n: number) => `${maxValue >= 10_000 ? compact.format(n) : full.format(n)}${pctSuffix}`;

  if (rows.length === 0) return <p className="chart-empty">Nothing to show for these filters.</p>;

  if (spec.type === 'kpi') {
    return (
      // A single number only needs room for itself, not a chart-sized box.
      <div className="chart-wrap chart-kpi">
        <div className="chart-kpi-number">{rows[0]?.value == null ? '–' : format(rows[0].value)}</div>
        <div className="chart-kpi-label">{unit}</div>
      </div>
    );
  }

  if (spec.type === 'table') {
    return (
      <div className="chart-wrap chart-table-scroll">
        <table className="chart-table">
          <thead>
            <tr>
              <th>{spec.x ?? 'Group'}</th>
              {hasSeries && <th>{spec.series}</th>}
              <th className="chart-num">{unit}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td>{xLabel(r.x)}</td>
                {hasSeries && <td>{xLabel(r.series)}</td>}
                <td className="chart-num">{r.value == null ? '' : format(r.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (spec.type === 'heatmap') return <Heatmap spec={spec} rows={rows} hue={colors[0]} format={format} unit={unit} />;

  const Tip = makeTip(unit, format);
  const tooltip = <Tooltip cursor={{ fill: 'var(--rule-soft)', opacity: 0.5 }} content={(p) => <Tip {...(p as unknown as TipProps)} />} />;
  const seriesNote = pv.trimmed ? `Showing the ${MAX_SERIES} largest groups of ${spec.series}.` : undefined;
  const legend = pv.keys.length >= 2 && hasSeries ? <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12, color: 'var(--ink-soft)' }} /> : null;
  const grid = <CartesianGrid stroke="var(--rule-soft)" strokeDasharray="0" vertical={false} />;
  const axisProps = { tick: TICK, stroke: 'var(--rule)', tickLine: false } as const;
  const colorOf = (i: number, key: string) => (key === 'Other' ? OTHER : colors[i % colors.length]);

  /* ---------- part of a whole ---------- */
  const isPie = spec.type === 'pie' || spec.type === 'donut';
  const hasNegativePie = isPie && rows.some((r) => (r.value ?? 0) < 0);
  if (isPie && !hasNegativePie) {
    const total = rows.reduce((a, r) => a + (r.value ?? 0), 0);
    const data = rows.map((r) => ({ name: xLabel(r.x), value: r.value ?? 0 }));
    return (
      <Wrap>
        <ResponsiveContainer width="100%" height={height}>
          <PieChart margin={{ top: 16, right: 16, bottom: 8, left: 16 }}>
            <Pie
              data={data}
              dataKey="value"
              nameKey="name"
              outerRadius="70%"
              innerRadius={spec.type === 'donut' ? '48%' : 0}
              stroke="var(--sheet)"
              strokeWidth={2}
              isAnimationActive={false}
              // Share labels in text colour, never the slice colour; slices under 5% are left to the tooltip.
              label={(p: { value?: number; x?: number; y?: number; textAnchor?: string }) => {
                const share = total > 0 ? ((p.value ?? 0) / total) * 100 : 0;
                if (share < 5) return null;
                return (
                  <text x={p.x} y={p.y} textAnchor={p.textAnchor as 'start' | 'middle' | 'end'} dominantBaseline="central" fill="var(--ink-soft)" fontSize={12}>
                    {`${Math.round(share)}%`}
                  </text>
                );
              }}
              labelLine={false}
            >
              {data.map((d, i) => (
                <Cell key={i} fill={d.name.startsWith('Other (') ? OTHER : colors[i % colors.length]} />
              ))}
            </Pie>
            {tooltip}
            <Legend iconType="circle" iconSize={8} formatter={(v) => cut(String(v))} wrapperStyle={{ fontSize: 12, color: 'var(--ink-soft)' }} />
          </PieChart>
        </ResponsiveContainer>
      </Wrap>
    );
  }

  /* ---------- two numbers against each other ---------- */
  if (spec.type === 'scatter') {
    const groups = new Map<string, { x: number; value: number }[]>();
    for (const r of rows) {
      const g = r.series ?? 'value';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push({ x: r.x as number, value: r.value as number });
    }
    const names = [...groups.keys()].sort((a, b) => (a === 'Other' ? 1 : b === 'Other' ? -1 : 0));
    const many = rows.length > 800;
    return (
      <Wrap>
        <ResponsiveContainer width="100%" height={height}>
          <ScatterChart margin={{ top: 8, right: 16, bottom: 18, left: 0 }}>
            <CartesianGrid stroke="var(--rule-soft)" strokeDasharray="0" />
            <XAxis type="number" dataKey="x" name={spec.x} {...axisProps} tickFormatter={(n) => full.format(n)} domain={['auto', 'auto']} label={{ value: spec.x, position: 'insideBottom', offset: -10, fill: 'var(--ink-soft)', fontSize: 12 }} />
            <YAxis type="number" dataKey="value" name={spec.y} {...axisProps} tickFormatter={(n) => full.format(n)} domain={['auto', 'auto']} />
            <Tooltip
              cursor={{ stroke: 'var(--rule)' }}
              content={({ active, payload }) => {
                const p = (payload as unknown as TipItem[] | undefined)?.[0]?.payload;
                if (!active || !p) return null;
                return (
                  <div className="chart-tooltip">
                    <div className="chart-tooltip-row">
                      <span className="chart-tooltip-value">{full.format(Number(p.value))}</span>
                      <span className="chart-tooltip-label">{spec.y}</span>
                    </div>
                    <div className="chart-tooltip-row">
                      <span className="chart-tooltip-value">{full.format(Number(p.x))}</span>
                      <span className="chart-tooltip-label">{spec.x}</span>
                    </div>
                  </div>
                );
              }}
            />
            {names.length >= 2 && <Legend iconType="circle" iconSize={8} verticalAlign="top" wrapperStyle={{ fontSize: 12, color: 'var(--ink-soft)' }} />}
            {names.map((g, i) => (
              <Scatter
                key={g}
                name={g === 'value' ? spec.y : g}
                data={groups.get(g)}
                fill={colorOf(i, g)}
                fillOpacity={many ? 0.55 : 0.85}
                stroke="var(--sheet)"
                strokeWidth={many ? 0 : 2}
                shape="circle"
                isAnimationActive={false}
              />
            ))}
          </ScatterChart>
        </ResponsiveContainer>
      </Wrap>
    );
  }

  const note = hasNegativePie ? 'Some totals are below zero, so this is shown as bars.' : seriesNote;

  /* ---------- change over an ordered x ---------- */
  if (spec.type === 'line' || spec.type === 'area') {
    const dots = pv.data.length <= 30;
    const dot = dots ? { r: 4, strokeWidth: 2, stroke: 'var(--sheet)' } : false;
    if (spec.type === 'area' && pv.keys.length === 1) {
      return (
        <Wrap note={note}>
          <ResponsiveContainer width="100%" height={height}>
            <AreaChart data={pv.data} margin={{ top: 8, right: 16, bottom: 4, left: 0 }}>
              {grid}
              <XAxis dataKey="x" {...axisProps} tickFormatter={(v) => cut(String(v))} minTickGap={24} />
              <YAxis {...axisProps} tickCount={5} tickFormatter={tickFormat} />
              {tooltip}
              <Area dataKey="value" name="value" type="linear" stroke={colors[0]} strokeWidth={2} fill={colors[0]} fillOpacity={0.1} dot={dot} isAnimationActive={false} />
            </AreaChart>
          </ResponsiveContainer>
        </Wrap>
      );
    }
    return (
      <Wrap note={note}>
        <ResponsiveContainer width="100%" height={height}>
          <LineChart data={pv.data} margin={{ top: 8, right: 16, bottom: 4, left: 0 }}>
            {grid}
            <XAxis dataKey="x" {...axisProps} tickFormatter={(v) => cut(String(v))} minTickGap={24} />
            <YAxis {...axisProps} tickCount={5} tickFormatter={tickFormat} />
            {tooltip}
            {legend}
            {pv.keys.map((k, i) => (
              <Line
                key={k}
                dataKey={k}
                name={k}
                type="linear"
                stroke={colorOf(i, k)}
                strokeWidth={2}
                dot={dots ? { ...(dot as object), fill: colorOf(i, k) } : false}
                connectNulls
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </Wrap>
    );
  }

  /* ---------- how one number is spread out ---------- */
  if (spec.type === 'histogram') {
    return (
      <Wrap note={note}>
        <ResponsiveContainer width="100%" height={height}>
          <BarChart data={pv.data} margin={{ top: 8, right: 16, bottom: 4, left: 0 }} barCategoryGap={2}>
            {grid}
            <XAxis dataKey="x" {...axisProps} minTickGap={16} tickFormatter={(v) => String(v).split('–')[0]} />
            <YAxis {...axisProps} tickCount={5} tickFormatter={tickFormat} allowDecimals={false} />
            {tooltip}
            <Bar dataKey="value" name="value" fill={colors[0]} radius={[4, 4, 0, 0]} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </Wrap>
    );
  }

  /* ---------- compare groups: bars (side by side or stacked) ---------- */
  const stacked = spec.type === 'stacked_bar' && pv.keys.length > 1;
  const maxLen = pv.data.reduce((m, d) => Math.max(m, String(d.x).length), 0);
  // Every bar must keep its name. Upright bars in a narrow card only have room for short names side by side,
  // so anything wider is drawn sideways, where each name gets its own line.
  const allLen = pv.data.reduce((t, d) => t + Math.min(String(d.x).length, 18), 0);
  const horizontal = pv.data.length > 6 || maxLen > 12 || allLen > 28;
  const end = horizontal ? ([0, 4, 4, 0] as [number, number, number, number]) : ([4, 4, 0, 0] as [number, number, number, number]);
  const bars = pv.keys.map((k, i) => (
    <Bar
      key={k}
      dataKey={k}
      name={k}
      fill={colorOf(i, k)}
      maxBarSize={stacked ? BAR + 8 : BAR}
      // Stacked parts are split by a 2px background gap; only the top part gets the rounded end.
      radius={stacked ? (i === pv.keys.length - 1 ? end : 0) : end}
      stroke={stacked ? 'var(--sheet)' : undefined}
      strokeWidth={stacked ? 2 : 0}
      stackId={stacked ? 'stack' : undefined}
      isAnimationActive={false}
    />
  ));
  // Stacked shares fill exactly 100%: an axis running on to 120% would leave an empty strip after every bar.
  const whole: [number, number | 'auto'] = stacked && spec.percent ? [0, 100] : [0, 'auto'];
  // Taller when there are many horizontal bars, so labels don't collide.
  const h = horizontal ? Math.max(height, Math.min(pv.data.length * (hasSeries && !stacked ? 30 : 26) + 40, 640)) : height;
  return (
    <Wrap note={note}>
      <ResponsiveContainer width="100%" height={h}>
        {horizontal ? (
          <BarChart data={pv.data} layout="vertical" margin={{ top: 8, right: 16, bottom: 4, left: 0 }} barGap={2}>
            <CartesianGrid stroke="var(--rule-soft)" strokeDasharray="0" horizontal={false} />
            <XAxis type="number" {...axisProps} tickCount={5} tickFormatter={tickFormat} domain={whole} allowDataOverflow={whole[1] === 100} />
            <YAxis type="category" dataKey="x" {...axisProps} width={140} interval={0} tickFormatter={(v) => cut(String(v))} />
            {tooltip}
            {legend}
            {bars}
          </BarChart>
        ) : (
          <BarChart data={pv.data} margin={{ top: 8, right: 16, bottom: 4, left: 0 }} barGap={2}>
            {grid}
            <XAxis dataKey="x" {...axisProps} interval={0} tickFormatter={(v) => cut(String(v))} />
            <YAxis {...axisProps} tickCount={5} tickFormatter={tickFormat} domain={whole} allowDataOverflow={whole[1] === 100} />
            {tooltip}
            {legend}
            {bars}
          </BarChart>
        )}
      </ResponsiveContainer>
    </Wrap>
  );
}

/* ---------- a grid of two groupings, coloured by the value ---------- */

const MAX_GRID_ROWS = 15;
const MAX_GRID_COLS = 12;

function Heatmap({ spec, rows, hue, format, unit }: { spec: ChartSpec; rows: ResultRow[]; hue: string; format: (n: number) => string; unit: string }) {
  const xs: string[] = [];
  const colTotals = new Map<string, number>();
  const cells = new Map<string, number | null>();
  for (const r of rows) {
    const x = xLabel(r.x);
    const s = xLabel(r.series);
    if (!xs.includes(x)) xs.push(x);
    colTotals.set(s, (colTotals.get(s) ?? 0) + (r.value ?? 0));
    cells.set(`${x}\u0001${s}`, r.value);
  }
  const rowsShown = xs.slice(0, MAX_GRID_ROWS);
  const cols = [...colTotals.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_GRID_COLS).map(([k]) => k);
  const values = rowsShown.flatMap((x) => cols.map((s) => cells.get(`${x}\u0001${s}`))).filter((v): v is number => typeof v === 'number');
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  // One hue, light to dark: 8% for the smallest value up to 90% for the largest.
  const share = (v: number) => (hi === lo ? 60 : 8 + ((v - lo) / (hi - lo)) * 82);
  const showNumbers = rowsShown.length * cols.length <= 60;
  const trimmed = xs.length > MAX_GRID_ROWS || colTotals.size > MAX_GRID_COLS;

  return (
    <div className="chart-wrap">
      {trimmed && (
        <p className="chart-note">
          Showing the {Math.min(xs.length, MAX_GRID_ROWS)} biggest {spec.x} and {Math.min(colTotals.size, MAX_GRID_COLS)} biggest {spec.series} groups.
        </p>
      )}
      <div className="heatmap-scroll">
        <table className="heatmap" aria-label={`${unit} by ${spec.x} and ${spec.series}`}>
          <thead>
            <tr>
              <th />
              {cols.map((s) => (
                <th key={s} scope="col" title={s}>
                  {cut(s, 12)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rowsShown.map((x) => (
              <tr key={x}>
                <th scope="row" title={x}>
                  {cut(x, 18)}
                </th>
                {cols.map((s) => {
                  const v = cells.get(`${x}\u0001${s}`);
                  const p = typeof v === 'number' ? share(v) : 0;
                  return (
                    <td
                      key={s}
                      title={`${x} · ${s}: ${typeof v === 'number' ? format(v) : 'none'}`}
                      style={{
                        background: typeof v === 'number' ? `color-mix(in srgb, ${hue} ${p}%, var(--sheet))` : 'transparent',
                        color: p > 55 ? '#fff' : 'var(--ink)',
                      }}
                      className={typeof v === 'number' ? '' : 'is-empty'}
                    >
                      {showNumbers && typeof v === 'number' ? compact.format(v) : ''}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="heatmap-legend" aria-hidden>
        <span>Lower</span>
        <span className="heatmap-ramp" style={{ background: `linear-gradient(to right, color-mix(in srgb, ${hue} 8%, var(--sheet)), ${hue})` }} />
        <span>Higher</span>
      </div>
    </div>
  );
}
