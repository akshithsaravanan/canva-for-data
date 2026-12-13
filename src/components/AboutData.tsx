/*
 * "What each column means": a dropdown with one plain line for each important column, from the AI explanation
 * (which the server caches, so the same file never costs a second call).
 */
import { useState } from 'react';
import type { ExplainState } from '../App';
import type { CleanSummary } from '../clean/types';

export function AboutData({ state, summary }: { state: ExplainState; summary: CleanSummary }) {
  const [open, setOpen] = useState(false);

  // While the meanings load, the heading sits there closed; it opens once they arrive. No waiting message.
  if (state.status === 'loading') {
    return (
      <section className="about" aria-busy="true">
        <h2 className="rail-heading">
          <button className="dropdown-toggle" aria-expanded={false} disabled>
            <span>What each column means</span>
            <span className="dropdown-chevron" aria-hidden>
              ▸
            </span>
          </button>
        </h2>
      </section>
    );
  }

  if (state.status === 'off') {
    return (
      <section className="about">
        <h2 className="rail-heading">About this data</h2>
        <p className="about-text">
          {columnList(summary)}
        </p>
        <p className="about-off">{state.reason}</p>
      </section>
    );
  }

  const { columns } = state.explanation;
  if (columns.length === 0) return null;
  return (
    <section className="about">
      <h2 className="rail-heading">
        <button className="dropdown-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span>What each column means</span>
          <span className="dropdown-chevron" aria-hidden>
            {open ? '▾' : '▸'}
          </span>
        </button>
      </h2>
      {open && (
        // One short line per column, only the ones that matter (12 at most).
        <dl className="about-columns about-columns-short">
          {columns.slice(0, 12).map((c) => (
            <div key={c.name}>
              <dt>{c.name}</dt>
              <dd>{c.meaning.replace(/\.$/, '')}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

/** "1,904 rows and 693 columns: a, b, c … and 673 more." A wide file lists only its first columns. */
export function columnList(summary: CleanSummary, max = 20): string {
  const { rows, columns } = summary.after;
  const names = summary.columns.map((c) => c.name);
  const shown = names.slice(0, max).join(', ');
  const more = names.length > max ? ` and ${(names.length - max).toLocaleString('en-US')} more` : '';
  const head = `${rows.toLocaleString('en-US')} ${rows === 1 ? 'row' : 'rows'} and ${columns.toLocaleString('en-US')} ${columns === 1 ? 'column' : 'columns'}`;
  return names.length ? `${head}: ${shown}${more}.` : `${head}.`;
}
