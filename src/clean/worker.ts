/// <reference lib="webworker" />
import { readFile } from './parse';
import { runPipeline, type PipelineResult } from './pipeline';
import type { RawTable, Settings, View } from './types';
import { buildView, readRows, type ViewData } from './views';
import { query } from './engine';
import { cleanedName, toCsvFile } from './export';
import { factSheet } from './facts';
import type { ChartSpec, PageFilter } from '../shared/spec';

/**
 * Runs in a background thread. Holds every row, so the page only ever
 * receives the summary and the rows currently on screen.
 */

export type Request =
  | { type: 'load'; files: File[]; settings: Settings }
  | { type: 'loadUrls'; urls: string[]; settings: Settings }
  | { type: 'add'; files: File[]; settings: Settings }
  | { type: 'run'; settings: Settings }
  | { type: 'view'; view: View }
  | { type: 'rows'; start: number; count: number }
  | { type: 'query'; spec: ChartSpec; pageFilters: PageFilter[]; strict: boolean }
  | { type: 'values'; column: string }
  | { type: 'export' }
  | { type: 'facts' };

let raws: RawTable[] = [];
let result: PipelineResult | null = null;
let current: ViewData | null = null;
let currentView: View = { kind: 'cleaned' };

/**
 * Cleans `tables` and, only if that works, makes them the loaded data. A file that can't be read or cleaned
 * leaves what was loaded before untouched, so the page can keep showing it.
 */
function clean(settings: Settings, tables = raws, view: View = currentView) {
  const next = runPipeline(tables, settings);
  const nextView = buildView(next, view);
  raws = tables;
  result = next;
  currentView = view;
  current = nextView;
  return next.summary;
}

const CLEANED: View = { kind: 'cleaned' };

export async function handle(req: Request): Promise<unknown> {
  switch (req.type) {
    case 'load': {
      const tables = await Promise.all(req.files.map(async (f) => readFile(f.name, await f.arrayBuffer())));
      return clean(req.settings, tables, CLEANED);
    }
    case 'loadUrls': {
      const tables = await Promise.all(
        req.urls.map(async (u) => {
          const res = await fetch(u);
          if (!res.ok) throw new Error(`Couldn't download ${u}.`);
          return readFile(decodeURIComponent(u.split('/').pop()!), await res.arrayBuffer());
        }),
      );
      return clean(req.settings, tables, CLEANED);
    }
    case 'add': {
      // Keep what is loaded, add the new files (a file with the same name replaces the old one).
      const added = await Promise.all(req.files.map(async (f) => readFile(f.name, await f.arrayBuffer())));
      const names = new Set(added.map((t) => t.fileName));
      return clean(req.settings, [...raws.filter((t) => !names.has(t.fileName)), ...added], CLEANED);
    }
    case 'run':
      if (!result) throw new Error('No file loaded.');
      return clean(req.settings);
    case 'view': {
      if (!result) throw new Error('No file loaded.');
      currentView = req.view;
      current = buildView(result, req.view);
      return { columns: current.columns, total: current.pointers.length };
    }
    case 'rows':
      if (!result || !current) throw new Error('No file loaded.');
      return readRows(result, current, req.start, req.count);
    case 'query':
      if (!result) throw new Error('No file loaded.');
      return query(result, req.spec, req.pageFilters, req.strict);
    case 'facts':
      if (!result) throw new Error('No file loaded.');
      return factSheet(result);
    case 'export': {
      // Built here, where the rows are, and handed back as a file the page can save.
      if (!result) throw new Error('No file loaded.');
      return { name: cleanedName(result.raw.fileName), blob: new Blob([toCsvFile(result.main)], { type: 'text/csv;charset=utf-8' }) };
    }
    case 'values': {
      // Every value in a column with how often it appears, for the filter bar.
      if (!result) throw new Error('No file loaded.');
      const c = result.main.cols.find((x) => x.name === req.column && !x.hiddenBy);
      if (!c) return [];
      const counts = new Map<string | number, number>();
      for (const r of result.main.rows) {
        const v = r[c.key];
        if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1);
      }
      const list = [...counts.entries()].map(([value, count]) => ({ value, count }));
      list.sort((a, b) => (c.type === 'number' ? (a.value as number) - (b.value as number) : b.count - a.count));
      return list.slice(0, 1000);
    }
  }
}

/** Forgets everything loaded. Only tests use it, to start each case from an empty worker. */
export function resetWorker() {
  raws = [];
  result = null;
  current = null;
  currentView = CLEANED;
}

// Only inside a real worker: tests import this file to call handle() directly.
if (typeof self !== 'undefined' && typeof (self as { postMessage?: unknown }).postMessage === 'function' && typeof window === 'undefined') {
  self.onmessage = async (e: MessageEvent<{ id: number; req: Request }>) => {
    const { id, req } = e.data;
    try {
      const data = await handle(req);
      self.postMessage({ id, ok: true, data });
    } catch (err) {
      self.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}
