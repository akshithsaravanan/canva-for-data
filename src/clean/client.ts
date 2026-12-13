import type { CleanSummary, DisplayColumn, DisplayRow, Settings, View } from './types';
import type { Request } from './worker';
import type { ChartSpec, PageFilter, QueryResult } from '../shared/spec';

/** The background worker stopped (most often the browser ran out of memory), and every row it held is gone. */
export class WorkerCrash extends Error {
  constructor() {
    super('The browser ran out of memory while working on this data, so it had to stop. Try again, or use a smaller file or split this one into parts.');
    this.name = 'WorkerCrash';
  }
}

/** The page's handle on the cleaning worker. Every call returns a promise. */
export class CleanClient {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private worker = this.spawn();
  /** Called after the worker died and a fresh, empty one took its place. The page must load the files again. */
  onCrash?: () => void;

  private spawn(): Worker {
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<{ id: number; ok: boolean; data?: unknown; error?: string }>) => {
      // A message from a worker that was already replaced belongs to calls that were already failed.
      if (w !== this.worker) return;
      const p = this.pending.get(e.data.id);
      if (!p) return;
      this.pending.delete(e.data.id);
      if (e.data.ok) p.resolve(e.data.data);
      else p.reject(new Error(e.data.error || 'Something went wrong while working on your data.'));
    };
    // The worker can die without answering, most often when a huge file uses up the browser's memory.
    // Fail every waiting call with a plain message (instead of loading forever) and start a fresh worker.
    // The fresh worker holds no rows, so the page is told and loads the files again.
    const crashed = (e?: Event) => {
      e?.preventDefault?.();
      if (w !== this.worker) return;
      const err = new WorkerCrash();
      const waiting = [...this.pending.values()];
      this.pending.clear();
      w.terminate();
      this.worker = this.spawn();
      for (const p of waiting) p.reject(err);
      this.onCrash?.();
    };
    w.onerror = crashed;
    w.onmessageerror = crashed;
    return w;
  }

  private call<T>(req: Request): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        this.worker.postMessage({ id, req });
      } catch (err) {
        // Something that can't be sent to the worker (should not happen): fail this call only.
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  load(files: File[], settings: Settings) {
    return this.call<CleanSummary>({ type: 'load', files, settings });
  }
  loadUrls(urls: string[], settings: Settings) {
    return this.call<CleanSummary>({ type: 'loadUrls', urls, settings });
  }
  add(files: File[], settings: Settings) {
    return this.call<CleanSummary>({ type: 'add', files, settings });
  }
  run(settings: Settings) {
    return this.call<CleanSummary>({ type: 'run', settings });
  }
  view(view: View) {
    return this.call<{ columns: DisplayColumn[]; total: number }>({ type: 'view', view });
  }
  query(spec: ChartSpec, pageFilters: PageFilter[], strict: boolean) {
    return this.call<QueryResult>({ type: 'query', spec, pageFilters, strict });
  }
  values(column: string) {
    return this.call<{ value: string | number; count: number }[]>({ type: 'values', column });
  }
  facts() {
    return this.call<string[]>({ type: 'facts' });
  }
  exportCsv() {
    return this.call<{ name: string; blob: Blob }>({ type: 'export' });
  }
  rows(start: number, count: number) {
    return this.call<DisplayRow[]>({ type: 'rows', start, count });
  }
}
