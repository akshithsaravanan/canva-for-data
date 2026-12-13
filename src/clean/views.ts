import { KEYSPACE, type PipelineResult } from './pipeline';
import type { Cell, Column, DisplayColumn, DisplayRow, View } from './types';

/**
 * Turns a pipeline result into what the table shows. A view is a list of row
 * "pointers" so the table can ask for any window of rows without copying data.
 */

type Pointer = { from: 'current'; idx: number } | { from: 'removed'; fixId: string; idx: number } | { from: 'raw'; idx: number };

export interface ViewData {
  columns: DisplayColumn[];
  colKeys: number[];
  pointers: Pointer[];
  /** Which fix's edits to mark; undefined means mark every edit. */
  onlyFix?: string;
}

export function buildView(res: PipelineResult, view: View): ViewData {
  const { main, raw } = res;

  if (view.kind === 'original') {
    return {
      columns: raw.columns.map((name) => ({ name, type: 'text' })),
      colKeys: raw.columns.map((_, i) => i),
      pointers: raw.rows.map((_, idx) => ({ from: 'raw', idx })),
    };
  }

  const shown = (c: Column) => !c.hiddenBy;
  const toDisplay = (c: Column, focus = false): DisplayColumn => ({
    name: c.name,
    type: c.type,
    added: Boolean(c.addedBy),
    hiddenReason: c.hiddenBy?.reason,
    focus,
  });

  if (view.kind === 'cleaned') {
    const cols = main.cols.filter(shown);
    return {
      columns: cols.map((c) => toDisplay(c)),
      colKeys: cols.map((c) => c.key),
      pointers: main.rows.map((_, idx) => ({ from: 'current', idx })),
    };
  }

  const fix = res.summary.fixes.find((f) => f.id === view.fixId);
  // A fix that no longer exists (switching another fix off or adding a file can make it go away) changed no rows.
  // Showing every row here would claim they were all changed by it.
  if (!fix) {
    const cols = main.cols.filter(shown);
    return { columns: cols.map((c) => toDisplay(c)), colKeys: cols.map((c) => c.key), pointers: [], onlyFix: view.fixId };
  }
  const focusNames = new Set(fix.columns);
  // In a fix view, also show any column this fix hid, so the user can see what went.
  // The columns this fix is about go first, so they're on screen without scrolling sideways (a wide table
  // would otherwise leave them past the right edge, and the view would look like it shows nothing).
  const about = (c: Column) => focusNames.has(c.name) || c.hiddenBy?.fixId === view.fixId;
  const visible = main.cols.filter((c) => shown(c) || c.hiddenBy?.fixId === view.fixId);
  const cols = [...visible.filter(about), ...visible.filter((c) => !about(c))];
  const base = {
    columns: cols.map((c) => toDisplay(c, focusNames.has(c.name))),
    colKeys: cols.map((c) => c.key),
    onlyFix: view.fixId,
  };

  const removed = main.removed.get(view.fixId);
  if (removed) {
    return { ...base, pointers: removed.map((_, idx) => ({ from: 'removed', fixId: view.fixId, idx })) };
  }

  const touched = main.touched.get(view.fixId);
  if (touched) {
    const where = new Map<number, number>();
    main.ids.forEach((id, idx) => where.set(id, idx));
    const pointers: Pointer[] = [];
    for (const id of touched) {
      const idx = where.get(id);
      if (idx !== undefined) pointers.push({ from: 'current', idx });
    }
    return { ...base, pointers };
  }

  return { ...base, pointers: main.rows.map((_, idx) => ({ from: 'current', idx })) };
}

export function readRows(res: PipelineResult, data: ViewData, start: number, count: number): DisplayRow[] {
  const { main, raw } = res;
  const out: DisplayRow[] = [];
  // A window that starts before the first row, or asks for a negative or fractional count, reads only real rows.
  const from = Math.max(0, Math.floor(Number.isFinite(start) ? start : 0));
  const end = Math.min(data.pointers.length, from + Math.max(0, Math.floor(Number.isFinite(count) ? count : 0)));
  for (let p = from; p < end; p++) {
    const ptr = data.pointers[p];
    if (ptr.from === 'raw') {
      const cells = raw.rows[ptr.idx];
      out.push({ line: ptr.idx + 1, cells: data.colKeys.map((k) => cells[k] ?? null), changes: data.colKeys.map(() => null) });
      continue;
    }
    let id: number;
    let cells: Cell[];
    let removedBy: string | undefined;
    if (ptr.from === 'removed') {
      const r = main.removed.get(ptr.fixId)![ptr.idx];
      id = r.id;
      cells = r.cells;
      removedBy = ptr.fixId;
    } else {
      id = main.ids[ptr.idx];
      cells = main.rows[ptr.idx];
    }
    out.push({
      line: id + 1,
      cells: data.colKeys.map((k) => cells[k] ?? null),
      changes: data.colKeys.map((k) => {
        const ch = main.changes.get(id * KEYSPACE + k);
        if (!ch) return null;
        if (data.onlyFix && ch.fixId !== data.onlyFix) return null;
        return ch;
      }),
      removedBy,
    });
  }
  return out;
}
