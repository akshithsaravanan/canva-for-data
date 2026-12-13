/*
 * The table on the Clean page. Only the rows and columns on screen are drawn. Rows come from the background
 * worker 200 at a time and are kept until the data changes. Changed cells are marked; removed rows are struck through.
 */
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { TableInfo } from '../App';
import type { CleanClient } from '../clean/client';
import type { Cell, CellChange, DisplayColumn, DisplayRow, View } from '../clean/types';
import { showSpaces } from '../clean/text';

const ROW_H = 34;
const HEAD_H = 44;
const PAGE = 200;
const LINE_W = 72;
const MAX_DRAWN = 160;

type Marks = 'none' | 'quiet' | 'full';

/**
 * A spreadsheet-style table that only draws the rows on screen and asks the
 * worker for them a page at a time, so 270,000 rows scroll smoothly.
 */
export function DataTable({ client, info, view }: { client: CleanClient; info: TableInfo; view: View }) {
  const scroller = useRef<HTMLDivElement>(null);
  const cache = useRef(new Map<number, DisplayRow[]>());
  const asked = useRef(new Set<number>());
  const version = useRef(info.version);
  const [, redraw] = useReducer((x: number) => x + 1, 0);
  const [win, setWin] = useState({ top: 0, height: 600, left: 0, width: 1200 });
  const [failed, setFailed] = useState(false);

  // A different view has different columns: drop the old rows before drawing anything,
  // or old rows would be drawn against the new columns.
  if (version.current !== info.version) {
    version.current = info.version;
    cache.current.clear();
    asked.current.clear();
  }

  const marks: Marks = view.kind === 'original' ? 'none' : view.kind === 'fix' ? 'full' : 'quiet';
  const sample = cache.current.get(0);
  const widths = info.columns.map((c, j) => columnWidth(c, sample, j));
  const template = `${LINE_W}px ${widths.map((w) => `${w}px`).join(' ')}`;
  const totalWidth = LINE_W + widths.reduce((a, b) => a + b, 0);

  // New data: forget cached rows, go back to the top, and bring the focused column into view.
  useLayoutEffect(() => {
    setFailed(false);
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = 0;
    const focus = info.columns.findIndex((c) => c.focus || c.hiddenReason);
    // Scroll sideways only if the column this view is about would be off screen.
    const left = focus > 0 ? widths.slice(0, focus).reduce((a, b) => a + b, 0) : 0;
    const fits = focus < 0 || LINE_W + left + widths[focus] <= el.clientWidth;
    el.scrollLeft = fits ? 0 : left;
    setWin({ top: 0, height: el.clientHeight, left: el.scrollLeft, width: el.clientWidth });
    redraw();
  }, [info.version]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWin((w) => ({ ...w, height: el.clientHeight, width: el.clientWidth })));
    ro.observe(el);
    return () => ro.disconnect();
    // The scroll box isn't drawn while a view has no rows, so watch it again once it appears.
  }, [info.total === 0]);

  const first = Math.max(0, Math.floor((win.top - HEAD_H) / ROW_H) - 10);
  // Never draw more than a screenful or two, even if the box reports a huge height.
  const last = Math.min(info.total, Math.ceil((win.top + win.height) / ROW_H) + 10, first + MAX_DRAWN);

  useEffect(() => {
    const v = info.version;
    for (let p = Math.floor(first / PAGE); p <= Math.floor(Math.max(first, last - 1) / PAGE); p++) {
      if (cache.current.has(p) || asked.current.has(p) || p * PAGE >= info.total) continue;
      asked.current.add(p);
      client
        .rows(p * PAGE, PAGE)
        .then((rows) => {
          if (version.current !== v) return;
          asked.current.delete(p);
          cache.current.set(p, rows);
          setFailed(false);
          redraw();
        })
        .catch(() => {
          // Forget the request, so scrolling asks for these rows again.
          asked.current.delete(p);
          if (version.current === v) setFailed(true);
        });
    }
  }, [first, last, info.version, info.total, client]);

  if (info.total === 0) {
    return (
      <div className="table-empty">
        <p>No rows to show here.</p>
      </div>
    );
  }

  const rows: { i: number; row?: DisplayRow }[] = [];
  for (let i = first; i < last; i++) rows.push({ i, row: cache.current.get(Math.floor(i / PAGE))?.[i % PAGE] });

  // Columns are drawn the same way as rows: only the ones in view (plus a margin), each placed in its own
  // grid track, so a file with hundreds of columns scrolls as smoothly as one with ten.
  const shown: number[] = [];
  let x = LINE_W;
  for (let j = 0; j < widths.length; j++) {
    if (x + widths[j] >= win.left - 400 && x <= win.left + win.width + 400) shown.push(j);
    x += widths[j];
  }
  const cellClass = (j: number) =>
    `${info.columns[j].type === 'number' ? ' is-num' : ''}${info.columns[j].focus ? ' is-focus' : ''}${info.columns[j].hiddenReason ? ' is-hidden' : ''}`;

  return (
    <div
      className="table-scroll"
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        setWin({ top: el.scrollTop, height: el.clientHeight, left: el.scrollLeft, width: el.clientWidth });
      }}
      tabIndex={0}
      aria-label="Data table. Scroll to see more rows."
    >
      <div
        className="table"
        role="table"
        aria-rowcount={info.total + 1}
        aria-colcount={info.columns.length + 1}
        style={{ width: totalWidth, height: HEAD_H + info.total * ROW_H }}
      >
        <div className="trow thead" role="row" style={{ gridTemplateColumns: template, height: HEAD_H }}>
          <div className="th th-line" role="columnheader" style={{ gridColumn: 1 }}>
            Row
          </div>
          {shown.map((j) => {
            const c = info.columns[j];
            return (
              <div
                key={j}
                role="columnheader"
                aria-colindex={j + 2}
                className={`th${cellClass(j)}`}
                style={{ gridColumn: j + 2 }}
                title={c.hiddenReason ? `Hidden: ${c.hiddenReason}` : c.name}
              >
                <span className="th-name">{c.name}</span>
                {c.added && <span className="th-tag">added</span>}
                {c.hiddenReason && <span className="th-tag">hidden</span>}
              </div>
            );
          })}
        </div>
        {rows.map(({ i, row }) => (
          <div
            key={i}
            role="row"
            aria-rowindex={i + 2}
            className={`trow${row?.removedBy ? ' is-removed' : ''}`}
            style={{ gridTemplateColumns: template, transform: `translateY(${HEAD_H + i * ROW_H}px)` }}
          >
            <div className="td td-line" role="cell" style={{ gridColumn: 1 }}>
              {row ? row.line.toLocaleString('en-US') : ''}
            </div>
            {shown.map((j) =>
              row ? (
                <div key={j} role="cell" aria-colindex={j + 2} className={`td${cellClass(j)}`} style={{ gridColumn: j + 2 }}>
                  <CellView value={row.cells[j]} change={row.changes[j]} marks={marks} />
                </div>
              ) : (
                <div key={j} className="td" role="cell" style={{ gridColumn: j + 2 }}>
                  <span className="skeleton" />
                </div>
              ),
            )}
          </div>
        ))}
      </div>
      {failed && <p className="table-error">Some rows couldn’t be loaded. Scroll a little to try again.</p>}
    </div>
  );
}

const text = (v: Cell) => (v === null ? '' : typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 2, useGrouping: false }) : v);

function CellView({ value, change, marks }: { value: Cell; change: CellChange | null; marks: Marks }) {
  if (change && marks === 'full') {
    return (
      <span className="cell-proof">
        <del className="proof-del">{change.before === null ? 'empty' : showSpaces(text(change.before))}</del>
        <ins className="proof-ins">{value === null ? 'empty' : text(value)}</ins>
      </span>
    );
  }
  const shown = value === null ? <span className="cell-empty" aria-label="empty" /> : text(value);
  if (change && marks === 'quiet') {
    return (
      <span className="cell-edited" title={`Was “${change.before === null ? 'empty' : text(change.before)}”`}>
        {shown}
      </span>
    );
  }
  return <>{shown}</>;
}

/** A column's width from its name and first rows; a very long name is cut with "…" (the full name shows on hover). */
export function columnWidth(c: DisplayColumn, sample: DisplayRow[] | undefined, j: number): number {
  const base = c.name.length * 8.5 + 44 + (c.added || c.hiddenReason ? 56 : 0);
  if (c.type === 'number') return Math.round(Math.min(300, Math.max(88, base)));
  let longest = 0;
  if (sample) for (const r of sample.slice(0, 80)) longest = Math.max(longest, text(r.cells[j]).length);
  return Math.round(Math.min(300, Math.max(110, base, longest * 7.6 + 28)));
}
