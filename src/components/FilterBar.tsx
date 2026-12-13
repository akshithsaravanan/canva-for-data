/*
 * The bar above the Analyze board: narrow every chart to some values of one column and a range of years, and pick
 * a colour set. A change applies to every pinned chart at once.
 */
import { useEffect, useRef, useState } from 'react';
import type { CleanClient } from '../clean/client';
import type { CleanSummary } from '../clean/types';
import type { ThemeName } from '../shared/spec';
import { THEME_LABELS } from '../charts/themes';

export interface PageFilterState {
  column?: string;
  values: (string | number)[];
  /** A from/to range on a year-like number column. */
  range?: { column: string; from: number; to: number };
}

interface Props {
  client: CleanClient;
  summary: CleanSummary;
  dataVersion: number;
  state: PageFilterState;
  onChange: (s: PageFilterState) => void;
  theme: ThemeName;
  onTheme: (t: ThemeName) => void;
}

/** Columns worth filtering by: text with a manageable number of different values. */
export function filterColumns(summary: CleanSummary) {
  return summary.columns.filter((c) => c.type === 'text' && c.distinct >= 2 && c.distinct <= 300);
}

/** A whole-number column that looks like years, for the From/To range. One named like a year comes first. */
export function yearColumn(summary: CleanSummary) {
  const fits = summary.columns.filter(
    (c) =>
      c.type === 'number' &&
      c.min !== undefined &&
      c.max !== undefined &&
      Number.isInteger(c.min) &&
      Number.isInteger(c.max) &&
      c.min >= 1000 &&
      c.max <= 2200 &&
      c.distinct >= 2 &&
      c.distinct <= 300 &&
      // Codes and ids can fall between 1000 and 2200 too, but they aren't years.
      !/(^|[^a-z])(id|code|zip|postcode|number|no)$/i.test(c.name),
  );
  return fits.find((c) => /year|yr|season/i.test(c.name)) ?? fits[0];
}

/**
 * Filters that point at a column (or year column) no longer in the data, e.g. after a fix was switched off,
 * would quietly do nothing while the bar still shows them. Returns the state without them, or null if all is well.
 */
export function dropStaleFilters(state: PageFilterState, summary: CleanSummary): PageFilterState | null {
  const columnGone = state.column !== undefined && !filterColumns(summary).some((c) => c.name === state.column);
  const rangeGone = state.range !== undefined && yearColumn(summary)?.name !== state.range.column;
  if (!columnGone && !rangeGone) return null;
  return {
    column: columnGone ? undefined : state.column,
    values: columnGone ? [] : state.values,
    range: rangeGone ? undefined : state.range,
  };
}

/** Picked values that the column no longer has (a fix changed them) match nothing: keep only the ones still there. */
export function keepPresentValues(picked: (string | number)[], present: { value: string | number }[]): (string | number)[] | null {
  const have = new Set(present.map((v) => v.value));
  const kept = picked.filter((v) => have.has(v));
  return kept.length === picked.length ? null : kept;
}

/** The years to offer in From/To: only when every value is a whole number. */
export function yearChoices(values: { value: string | number }[]): number[] {
  const years = values.map((v) => v.value).filter((v): v is number => typeof v === 'number');
  return years.length === values.length && years.every(Number.isInteger) ? years : [];
}

export function FilterBar({ client, summary, dataVersion, state, onChange, theme, onTheme }: Props) {
  const cols = filterColumns(summary);
  const year = yearColumn(summary);
  const [values, setValues] = useState<{ value: string | number; count: number }[]>([]);
  const [years, setYears] = useState<number[]>([]);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const pop = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  // The latest filters, for answers from the worker that arrive after the user changed them.
  const latest = useRef(state);
  latest.current = state;

  // New data (a fix switched, a file added) can take away the column a filter is on.
  useEffect(() => {
    const next = dropStaleFilters(latest.current, summary);
    if (next) onChange(next);
  }, [summary]);

  useEffect(() => {
    setValues([]);
    setSearch('');
    setOpen(false);
    if (!state.column) return;
    let live = true;
    const column = state.column;
    client
      .values(column)
      .then((v) => {
        if (!live) return;
        setValues(v);
        const now = latest.current;
        const kept = now.column === column ? keepPresentValues(now.values, v) : null;
        if (kept) onChange({ ...now, values: kept });
      })
      .catch(() => live && setValues([]));
    return () => {
      live = false;
    };
  }, [client, state.column, dataVersion]);

  useEffect(() => {
    if (!year) return setYears([]);
    let live = true;
    client
      .values(year.name)
      .then((v) => live && setYears(yearChoices(v)))
      .catch(() => live && setYears([]));
    return () => {
      live = false;
    };
  }, [client, year?.name, dataVersion]);

  // Esc, a click outside, or moving the keyboard focus outside closes the value picker.
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      opener.current?.focus();
    };
    const outside = (e: Event) => pop.current && !pop.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener('keydown', key);
    document.addEventListener('mousedown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);

  const toggle = (v: string | number) =>
    onChange({ ...state, values: state.values.includes(v) ? state.values.filter((x) => x !== v) : [...state.values, v] });
  const shown = values.filter((v) => String(v.value).toLowerCase().includes(search.toLowerCase()));
  const active = state.values.length > 0 || state.range;

  return (
    <div className="filterbar" role="group" aria-label="Filters for every chart">
      <label className="filterbar-field">
        <span>Filter by</span>
        <select value={state.column ?? ''} disabled={cols.length === 0} onChange={(e) => onChange({ ...state, column: e.target.value || undefined, values: [] })}>
          <option value="">{cols.length === 0 ? 'No column to filter by' : 'Choose a column'}</option>
          {cols.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        </select>
      </label>

      {state.column && (
        <div className="filterbar-pick" ref={pop}>
          <button ref={opener} className="btn-quiet" aria-expanded={open} aria-haspopup="true" title={state.values.map(String).join(', ') || undefined} onClick={() => setOpen(!open)}>
            {state.values.length === 0
              ? `All ${state.column}`
              : state.values.length <= 2
                ? state.values.join(', ')
                : `${state.values.length} picked`}
          </button>
          {open && (
            <div className="filterbar-pop" role="group" aria-label={`Values of ${state.column}`}>
              {values.length > 8 && (
                <input
                  className="filterbar-search"
                  placeholder={`Find a ${state.column}`}
                  aria-label={`Find a ${state.column}`}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  autoFocus
                />
              )}
              <ul>
                {shown.map((v) => (
                  <li key={String(v.value)}>
                    <label>
                      <input type="checkbox" checked={state.values.includes(v.value)} onChange={() => toggle(v.value)} />
                      <span>{String(v.value)}</span>
                      <span className="filterbar-count">{v.count.toLocaleString('en-US')}</span>
                    </label>
                  </li>
                ))}
                {shown.length === 0 && <li className="filterbar-none">Nothing matches.</li>}
              </ul>
            </div>
          )}
        </div>
      )}

      {year && years.length > 1 && (
        <div className="filterbar-field filterbar-range">
          <span>{year.name} from</span>
          <select
            aria-label={`${year.name} from`}
            value={state.range?.from ?? years[0]}
            onChange={(e) => onChange({ ...state, range: range(year.name, Number(e.target.value), state.range?.to ?? years.at(-1)!, years) })}
          >
            {years.map((y) => (
              <option key={y}>{y}</option>
            ))}
          </select>
          <span>to</span>
          <select
            aria-label={`${year.name} to`}
            value={state.range?.to ?? years.at(-1)}
            onChange={(e) => onChange({ ...state, range: range(year.name, state.range?.from ?? years[0], Number(e.target.value), years) })}
          >
            {years.map((y) => (
              <option key={y}>{y}</option>
            ))}
          </select>
        </div>
      )}

      {active && (
        <button className="link" onClick={() => onChange({ column: state.column, values: [] })}>
          Clear filters
        </button>
      )}

      <div className="segmented filterbar-theme" role="group" aria-label="Chart colors">
        {(Object.keys(THEME_LABELS) as ThemeName[]).map((t) => (
          <button key={t} aria-pressed={theme === t} onClick={() => onTheme(t)}>
            {THEME_LABELS[t]}
          </button>
        ))}
      </div>
    </div>
  );
}

/** A range that covers every year adds no filter. */
function range(column: string, a: number, b: number, years: number[]) {
  const from = Math.min(a, b);
  const to = Math.max(a, b);
  return from === years[0] && to === years.at(-1) ? undefined : { column, from, to };
}
