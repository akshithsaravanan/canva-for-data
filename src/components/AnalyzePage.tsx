/*
 * The Analyze page: the filter bar, the board of pinned charts and findings, and the chat.
 */
import type { CleanClient } from '../clean/client';
import type { CleanSummary } from '../clean/types';
import type { ChartSpec, PageFilter, ThemeName } from '../shared/spec';
import { ChartCard } from './ChartCard';
import { ChatPanel, type ChatMessage } from './ChatPanel';
import { FilterBar, type PageFilterState } from './FilterBar';

/** A pinned chart, or a box of written findings from a "key takeaways" answer. Same id as the chat message it came from. */
export type Pinned = PinnedChart | PinnedFindings;
export interface PinnedChart {
  id: string;
  kind?: 'chart';
  spec: ChartSpec;
  caveat?: string;
}
export interface PinnedFindings {
  id: string;
  kind: 'findings';
  title: string;
  points: string[];
}
const isChart = (p: Pinned): p is PinnedChart => p.kind !== 'findings';

interface Props {
  client: CleanClient;
  summary: CleanSummary;
  dataVersion: number;
  datasetId: number;
  /** False once a different dataset is open (or none), so a late chat answer is dropped. */
  isLive: (datasetId: number) => boolean;
  /** Whether the chat is waiting for an answer; kept here so it survives switching tabs. */
  busy: boolean;
  setBusy: (busy: boolean) => void;
  pinned: Pinned[];
  setPinned: (fn: (p: Pinned[]) => Pinned[]) => void;
  messages: ChatMessage[];
  setMessages: (fn: (m: ChatMessage[]) => ChatMessage[]) => void;
  filters: PageFilterState;
  setFilters: (f: PageFilterState) => void;
  theme: ThemeName;
  setTheme: (t: ThemeName) => void;
  starterQuestions: string[];
  onOpenFix?: (fixId: string) => void;
}

export function toPageFilters(f: PageFilterState): PageFilter[] {
  const out: PageFilter[] = [];
  if (f.column && f.values.length) out.push({ field: f.column, op: 'in', value: f.values, source: 'page' });
  if (f.range) out.push({ field: f.range.column, op: 'between', value: [f.range.from, f.range.to], source: 'page' });
  return out;
}

export function AnalyzePage(p: Props) {
  const pageFilters = toPageFilters(p.filters);
  return (
    <main className="analyze">
      <FilterBar
        client={p.client}
        summary={p.summary}
        dataVersion={p.dataVersion}
        state={p.filters}
        onChange={p.setFilters}
        theme={p.theme}
        onTheme={p.setTheme}
      />
      <div className="analyze-split">
        <section className="board" aria-label="Pinned charts">
          {p.pinned.length === 0 ? (
            <div className="board-empty">
              <p className="state-title">Your pinned charts will show up here.</p>
              <p className="state-sub">Ask a question on the right, then press Pin on any chart you want to keep.</p>
            </div>
          ) : (
            <div className="board-grid">
              {p.pinned.map((pin) => {
                const remove = (
                  <button className="btn-quiet btn-small" onClick={() => p.setPinned((all) => all.filter((x) => x.id !== pin.id))}>
                    Remove
                  </button>
                );
                if (!isChart(pin))
                  return (
                    <div key={pin.id}>
                      <article className="chart-card findings-card">
                        <header className="chart-card-head">
                          <h3 className="chart-card-title">{pin.title}</h3>
                          <div className="chart-card-actions">{remove}</div>
                        </header>
                        <ul className="findings-list">
                          {pin.points.map((pt, i) => (
                            <li key={i}>{pt}</li>
                          ))}
                        </ul>
                      </article>
                    </div>
                  );
                return (
                <div key={pin.id} className={pin.spec.type === 'table' ? 'board-wide' : undefined}>
                  <ChartCard
                    client={p.client}
                    spec={pin.spec}
                    caveat={pin.caveat}
                    pageFilters={pageFilters}
                    dataVersion={p.dataVersion}
                    theme={p.theme}
                    strict
                    onOpenFix={p.onOpenFix}
                    note={pin.caveat}
                    actions={remove}
                  />
                </div>
                );
              })}
            </div>
          )}
        </section>
        <ChatPanel
          client={p.client}
          summary={p.summary}
          messages={p.messages}
          setMessages={p.setMessages}
          starterQuestions={p.starterQuestions}
          pageFilters={pageFilters}
          dataVersion={p.dataVersion}
          datasetId={p.datasetId}
          isLive={p.isLive}
          busy={p.busy}
          setBusy={p.setBusy}
          theme={p.theme}
          pinned={p.pinned.filter(isChart)}
          pinnedIds={new Set(p.pinned.map((x) => x.id))}
          onPin={(m) => p.setPinned((all) => [...all, { id: m.id, spec: m.spec, caveat: m.caveat }])}
          onPinFindings={(f) => p.setPinned((all) => [...all, { kind: 'findings', ...f }])}
          onOpenFix={p.onOpenFix}
        />
      </div>
    </main>
  );
}
