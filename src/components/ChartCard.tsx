import { useEffect, useState, type ReactNode } from 'react';
import type { CleanClient } from '../clean/client';
import type { ChartSpec, ExplainLine, PageFilter, QueryResult, ThemeName } from '../shared/spec';
import { ChartView } from '../charts/ChartView';
import { fillSentence, plainSentence } from '../shared/fill';

interface Props {
  client: CleanClient;
  spec: ChartSpec;
  pageFilters: PageFilter[];
  /** Bumped whenever the cleaned data changes, so the chart re-runs. */
  dataVersion: number;
  theme: ThemeName;
  /** Pinned charts: report missing columns instead of quietly changing the chart. */
  strict?: boolean;
  caveat?: string;
  height?: number;
  /** Opens a fix on the Clean page. Left out when that page lists no fixes (data used as is). */
  onOpenFix?: (fixId: string) => void;
  /** Buttons shown in the header (Pin, Remove…). */
  actions?: ReactNode;
  showTitle?: boolean;
  /** A caveat shown under the title, e.g. how team medals are counted. */
  note?: string;
  /** Claude's answer sentence, with {value}-style places for numbers this chart computes. Shown above the card. */
  sentence?: string;
}

/** One chart: re-checked and re-computed from the data every time its inputs change. */
export function ChartCard(props: Props) {
  const { client, spec, pageFilters, dataVersion, theme, strict = false, caveat, height, onOpenFix, actions, showTitle = true, note, sentence } = props;
  const [result, setResult] = useState<QueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const key = JSON.stringify([spec, pageFilters, dataVersion, strict]);
  useEffect(() => {
    let live = true;
    setError(null);
    client
      .query(spec, pageFilters, strict)
      .then((r) => live && setResult(r))
      .catch((e) => {
        if (!live) return;
        setResult(null);
        setError(e instanceof Error ? e.message : 'This chart could not be worked out.');
      });
    return () => {
      live = false;
    };
  }, [key, client]);

  const noteEl = note && (
    <details className="msg-caveat">
      <summary>Keep in mind</summary>
      <p>{note}</p>
    </details>
  );
  const said = sentence && result && !result.missing ? (fillSentence(sentence, result.spec, result.rows) ?? plainSentence(result.spec, result.rows)) : undefined;

  return (
    <>
    {sentence && (
      <>
        <p className="msg-text">{said ?? '…'}</p>
        {noteEl}
      </>
    )}
    <article className="chart-card">
      {(showTitle || actions) && (
        <header className="chart-card-head">
          {showTitle && <h3 className="chart-card-title">{result?.spec.title ?? spec.title}</h3>}
          {actions && <div className="chart-card-actions">{actions}</div>}
        </header>
      )}
      {!sentence && noteEl}
      {error && <p className="chart-card-error">{error}</p>}
      {!error && !result && <div className="chart-card-wait" style={{ height: spec.type === 'kpi' ? 72 : (height ?? 280) }} aria-busy="true" />}
      {result?.missing && (
        <p className="chart-card-error">
          This chart uses {result.missing.join(' and ')}, which {result.missing.length === 1 ? 'is' : 'are'} no longer in the data. Remove it
          and ask again.
        </p>
      )}
      {result && !result.missing && (
        <>
          <ChartView spec={result.spec} rows={result.rows} theme={theme} height={height} />
          <HowBuilt lines={result.lines} caveat={caveat} onOpenFix={onOpenFix} />
        </>
      )}
    </article>
    </>
  );
}

/** The path from the file to the number, built by code from the engine's steps. */
export function HowBuilt({ lines, caveat, onOpenFix }: { lines: ExplainLine[]; caveat?: string; onOpenFix?: (fixId: string) => void }) {
  const [open, setOpen] = useState(false);
  const all: ExplainLine[] = caveat ? [...lines.slice(0, -1), { kind: 'note', text: caveat }, ...lines.slice(-1)] : lines;
  return (
    <div className="howbuilt">
      <button className="howbuilt-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        How this was built <span aria-hidden>{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <>
          <ol className="howbuilt-lines">
            {all.map((l, i) => (
              <li key={i} className={`howbuilt-line is-${l.kind}`}>
                <span className="howbuilt-text">
                  {l.kind === 'assumption' && <span className="howbuilt-badge">Affects the answer</span>}
                  {l.kind === 'ignored' && <span className="howbuilt-badge">Left out</span>}
                  {l.kind === 'note' && <span className="howbuilt-badge">AI note</span>}
                  {l.text}
                  {l.fixId && onOpenFix && (
                    <>
                      {' '}
                      <button className="link" onClick={() => onOpenFix(l.fixId!)}>
                        See it on the Clean page
                      </button>
                    </>
                  )}
                </span>
                {l.rows !== undefined && <span className="howbuilt-rows">{l.rows.toLocaleString('en-US')} rows</span>}
              </li>
            ))}
          </ol>
          <p className="howbuilt-foot">Every number was calculated by DataTrail from your file. The AI only chose the steps.</p>
        </>
      )}
    </div>
  );
}
