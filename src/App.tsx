/*
 * The whole app's state: the files, which fixes are on, what the table shows, pinned charts and the chat.
 * Moves between the upload screen, the Clean page and the Analyze page.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { CleanClient, WorkerCrash } from './clean/client';
import { isSupported, SUPPORTED, SUPPORTED_LABEL } from './clean/formats';
import type { CleanSummary, DisplayColumn, GroupSpec, Settings, View } from './clean/types';
import { GroupColumnDialog, GroupedColumns } from './components/GroupColumnDialog';
import { toProfile, type Explanation } from './shared/explain';
import { Upload, type Mode } from './components/Upload';
import { ChangeList } from './components/ChangeList';
import { fixHeading } from './components/fixHeading';
import { needsAttention } from './clean/notes';
import { AboutData } from './components/AboutData';
import { DataTable } from './components/DataTable';
import { ThemeToggle } from './components/ThemeToggle';
import { AnalyzePage, type Pinned } from './components/AnalyzePage';
import type { ChatMessage } from './components/ChatPanel';
import type { PageFilterState } from './components/FilterBar';
import type { ThemeName } from './shared/spec';

type Phase =
  | { kind: 'empty' }
  | { kind: 'loading'; files: string[]; big?: boolean }
  | { kind: 'ready' }
  /** retry: the same files can be read again (the worker crashed, or the sample couldn't be downloaded). */
  | { kind: 'error'; message: string; retry?: boolean };

export type ExplainState =
  | { status: 'loading' }
  | { status: 'ready'; explanation: Explanation }
  | { status: 'off'; reason: string };

export interface TableInfo {
  columns: DisplayColumn[];
  total: number;
  /** Bumped on every change so the table drops rows it has cached. */
  version: number;
}

/** Where the loaded data came from, so it can be read again after the worker crashes. */
interface Source {
  urls: string[];
  files: File[];
}

const SAMPLE = ['/sample/athlete_events.csv', '/sample/noc_regions.csv'];

const startSettings = (mode: Mode): Settings => ({ off: [], on: [], asIs: mode === 'asIs' });

/** Files over this size get a "this can take a minute" line while loading. */
const BIG_FILE = 50 * 1024 * 1024;

const message = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

/** A view of a fix that is no longer in the list goes back to all rows. */
export function keepView(view: View, summary: CleanSummary): View {
  return view.kind === 'fix' && !summary.fixes.some((f) => f.id === view.fixId) ? { kind: 'cleaned' } : view;
}

/** The settings with one fix switched the other way. */
export function toggled(settings: Settings, summary: CleanSummary | null, fixId: string): Settings {
  const wasOn = summary?.fixes.find((f) => f.id === fixId)?.on ?? true;
  const off = settings.off.filter((x) => x !== fixId);
  const on = (settings.on ?? []).filter((x) => x !== fixId);
  return { ...settings, off: wasOn ? [...off, fixId] : off, on: wasOn ? on : [...on, fixId] };
}

export function App() {
  // useState, not useMemo: the worker holds all the rows and must live as long as the page.
  const [client] = useState(() => new CleanClient());
  const [phase, setPhase] = useState<Phase>({ kind: 'empty' });
  const [summary, setSummary] = useState<CleanSummary | null>(null);
  // Notes about data that was left out are shown above the page until dismissed; a new set shows again.
  const attention = summary?.fixes.filter(needsAttention) ?? [];
  const attentionKey = attention.map((f) => f.id).join('|');
  const [dismissedKey, setDismissedKey] = useState('');
  const [settings, setSettings] = useState<Settings>({ off: [] });
  const [view, setViewState] = useState<View>({ kind: 'cleaned' });
  const [table, setTable] = useState<TableInfo | null>(null);
  const [rerunning, setRerunning] = useState(false);
  // The "Group a column" panel: closed (null), new, or changing an existing grouped column.
  const [grouping, setGrouping] = useState<{ editing?: GroupSpec } | null>(null);
  // The data table opens like a dropdown, and shows only the first rowLimit rows.
  const [dataOpen, setDataOpen] = useState(false);
  const [rowLimit, setRowLimit] = useState(100);
  const [downloading, setDownloading] = useState(false);
  const [explain, setExplain] = useState<ExplainState>({ status: 'loading' });
  const [tab, setTab] = useState<'clean' | 'analyze'>('clean');
  // State for the Analyze page lives here so it survives switching tabs.
  const [pinned, setPinned] = useState<Pinned[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatBusy, setChatBusy] = useState(false);
  const [filters, setFilters] = useState<PageFilterState>({ values: [] });
  const [theme, setTheme] = useState<ThemeName>('default');
  const [dataVersion, setDataVersion] = useState(0);
  const [datasetId, setDatasetId] = useState(0);
  // A short message about something that didn't work, shown above the page without leaving it.
  const [notice, setNotice] = useState<string | null>(null);
  const loadId = useRef(0);
  // The dataset answers belong to; -1 after "Start over", so a late chat answer is dropped.
  const liveDataset = useRef(0);
  // The view last asked for, and a counter so only the newest answer from the worker is shown.
  const viewRef = useRef<View>({ kind: 'cleaned' });
  const viewSeq = useRef(0);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const source = useRef<Source>({ urls: [], files: [] });
  const addInput = useRef<HTMLInputElement>(null);

  const showView = useCallback(
    async (v: View) => {
      const seq = ++viewSeq.current;
      viewRef.current = v;
      const info = await client.view(v);
      // A newer view was asked for while this one was on its way; its answer comes next.
      if (seq !== viewSeq.current) return;
      setViewState(v);
      setTable((t) => ({ ...info, version: (t?.version ?? 0) + 1 }));
    },
    [client],
  );

  // For clicks: a view that can't be shown (the worker crashed) is reported, not thrown.
  const showViewSafe = (v: View) => {
    showView(v).catch((err) => {
      if (!(err instanceof WorkerCrash)) setNotice(message(err, 'Those rows could not be shown.'));
    });
  };

  const start = useCallback(
    async (names: string[], load: () => Promise<CleanSummary>, fresh?: Settings, bytes = 0, retry = false) => {
      const id = ++loadId.current;
      // Adding a file to data that is already open: if it fails, the data that was open stays open.
      const keepOnError = !fresh && phaseRef.current.kind === 'ready';
      setNotice(null);
      setPhase({ kind: 'loading', files: names, big: bytes > BIG_FILE });
      if (fresh) {
        // New files: charts and chat about the old ones no longer apply.
        setSettings(fresh);
        settingsRef.current = fresh;
        setPinned([]);
        setMessages([]);
        setChatBusy(false);
        setFilters({ values: [] });
        setDatasetId(id);
        liveDataset.current = id;
        // Data the user says is already clean opens straight on the Analyze page.
        setTab(fresh.asIs ? 'analyze' : 'clean');
      }
      try {
        const s = await load();
        if (id !== loadId.current) return;
        setSummary(s);
        setExplain({ status: 'loading' });
        setDataVersion((v) => v + 1);
        await showView({ kind: 'cleaned' });
        if (id !== loadId.current) return;
        setPhase({ kind: 'ready' });
        void askClaude(s, id);
      } catch (err) {
        if (id !== loadId.current) return;
        if (keepOnError && !(err instanceof WorkerCrash)) {
          // The worker keeps the data it had when a new file can't be read, so the page can go back to it.
          setPhase({ kind: 'ready' });
          setNotice(message(err, 'That file could not be added.'));
          return;
        }
        setPhase({
          kind: 'error',
          message: message(err, 'Something went wrong while reading the file.'),
          retry: retry || err instanceof WorkerCrash,
        });
      }
    },
    [showView],
  );

  // If the worker dies while data is open, every row is gone: say so, and offer to read the files again.
  useEffect(() => {
    client.onCrash = () => {
      if (phaseRef.current.kind !== 'ready') return;
      loadId.current++;
      setRerunning(false);
      setChatBusy(false);
      setPhase({ kind: 'error', message: new WorkerCrash().message, retry: true });
    };
    return () => {
      client.onCrash = undefined;
    };
  }, [client]);

  async function askClaude(s: CleanSummary, id: number) {
    // Developer switch: open the app with ?noai to test without spending any API credits.
    if (import.meta.env.DEV && new URLSearchParams(location.search).has('noai')) {
      setExplain({ status: 'off', reason: 'AI explanations are switched off for testing (?noai in the address).' });
      return;
    }
    try {
      const res = await fetch('/api/explain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: toProfile(s) }),
      });
      const body = await res.json();
      if (id !== loadId.current) return;
      setExplain(body.ok ? { status: 'ready', explanation: body.explanation } : { status: 'off', reason: body.reason });
    } catch {
      if (id === loadId.current) setExplain({ status: 'off', reason: 'The explanation server is not running. Start it with npm run dev.' });
    }
  }

  const unreadable = (files: File[]) =>
    setPhase({ kind: 'error', message: `We can't read ${files.map((f) => f.name).join(', ')}. Try ${SUPPORTED_LABEL}.` });

  const onFiles = (files: File[], mode: Mode) => {
    const readable = files.filter((f) => isSupported(f.name));
    if (readable.length === 0) return unreadable(files);
    const fresh = startSettings(mode);
    const bytes = readable.reduce((sum, f) => sum + f.size, 0);
    source.current = { urls: [], files: readable };
    void start(readable.map((f) => f.name), () => client.load(readable, fresh), fresh, bytes);
  };

  // Add files to what is already loaded, e.g. a list of codes to match after the main file.
  const onAddFiles = (files: File[]) => {
    const readable = files.filter((f) => isSupported(f.name));
    if (readable.length === 0) {
      // Keep the open data; just say the file can't be read.
      setNotice(`We can't read ${files.map((f) => f.name).join(', ')}. Try ${SUPPORTED_LABEL}.`);
      return;
    }
    const names = [...new Set([...(summary?.files.map((f) => f.fileName) ?? []), ...readable.map((f) => f.name)])];
    const before = source.current;
    const added = new Set(readable.map((f) => f.name));
    void start(
      names,
      async () => {
        const s = await client.add(readable, settingsRef.current);
        source.current = { urls: before.urls, files: [...before.files.filter((f) => !added.has(f.name)), ...readable] };
        return s;
      },
      undefined,
      readable.reduce((sum, f) => sum + f.size, 0),
    );
  };

  const onSample = (mode: Mode) => {
    const fresh = startSettings(mode);
    source.current = { urls: SAMPLE, files: [] };
    void start(['athlete_events.csv', 'noc_regions.csv'], () => client.loadUrls(SAMPLE, fresh), fresh, 0, true);
  };

  // Read the same files again with the same settings, e.g. after the browser ran out of memory.
  const retry = () => {
    const { urls, files } = source.current;
    if (urls.length === 0 && files.length === 0) return reset();
    const now = settingsRef.current;
    const names = [...urls.map((u) => decodeURIComponent(u.split('/').pop() ?? u)), ...files.map((f) => f.name)];
    void start(
      names,
      async () => {
        if (urls.length === 0) return client.load(files, now);
        const s = await client.loadUrls(urls, now);
        return files.length ? client.add(files, now) : s;
      },
      undefined,
      files.reduce((sum, f) => sum + f.size, 0),
      true,
    );
  };

  // Clean again with new settings (a fix switched, a grouped column added); on failure the old settings stay.
  const rerun = async (next: Settings, failed: string): Promise<boolean> => {
    const id = loadId.current;
    const before = settingsRef.current;
    setSettings(next);
    settingsRef.current = next;
    setRerunning(true);
    try {
      const s = await client.run(next);
      if (id !== loadId.current) return false;
      setSummary(s);
      setDataVersion((v) => v + 1);
      // Show what the user is looking at now (they may have switched views meanwhile); a fix that went away shows all rows.
      await showView(keepView(viewRef.current, s));
      return true;
    } catch (err) {
      if (id !== loadId.current || err instanceof WorkerCrash) return false;
      // The worker still has the data from before: put the settings back.
      setSettings(before);
      settingsRef.current = before;
      setNotice(message(err, failed));
      return false;
    } finally {
      setRerunning(false);
    }
  };

  const toggle = (fixId: string) => void rerun(toggled(settingsRef.current, summary, fixId), 'That fix could not be switched.');

  // Grouped columns the user made: add or change one (same id replaces it), or remove one.
  const saveGroup = async (spec: GroupSpec) => {
    const now = settingsRef.current.groups ?? [];
    const groups = now.some((g) => g.id === spec.id) ? now.map((g) => (g.id === spec.id ? spec : g)) : [...now, spec];
    if (await rerun({ ...settingsRef.current, groups }, 'That column could not be made.')) {
      setGrouping(null);
      setDataOpen(true);
    }
  };
  const removeGroup = (id: string) =>
    void rerun({ ...settingsRef.current, groups: (settingsRef.current.groups ?? []).filter((g) => g.id !== id) }, 'That column could not be removed.');

  // The cleaned table as a CSV file, built in the worker where all the rows are.
  const download = async () => {
    setDownloading(true);
    try {
      const { name, blob } = await client.exportCsv();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      // Some browsers only download from a link that is on the page.
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      if (!(err instanceof WorkerCrash)) setNotice(message(err, 'The file could not be prepared.'));
    } finally {
      setDownloading(false);
    }
  };

  // Showing a fix's rows opens the data dropdown, so the rows are in view.
  const showFix = (fixId: string) => {
    setDataOpen(true);
    showViewSafe({ kind: 'fix', fixId });
  };

  // On the Clean page the same link turns it off again: a second click goes back to all rows.
  const toggleFixRows = (fixId: string) => {
    const now = viewRef.current;
    if (now.kind === 'fix' && now.fixId === fixId) showViewSafe({ kind: 'cleaned' });
    else showFix(fixId);
  };

  const openFix = (fixId: string) => {
    setTab('clean');
    showFix(fixId);
  };

  const reset = () => {
    loadId.current++;
    liveDataset.current = -1;
    setPhase({ kind: 'empty' });
    setSummary(null);
    setTable(null);
    setRerunning(false);
    setChatBusy(false);
    setNotice(null);
  };

  const cleaning = summary ? anyCleaning(summary) : false;

  return (
    <div className="app">
      <header className="topbar">
        <span className="wordmark">DataTrail</span>
        {phase.kind === 'ready' && (
          <nav className="tabs" aria-label="Pages">
            <button aria-current={tab === 'clean' ? 'page' : undefined} onClick={() => setTab('clean')}>
              {settings.asIs ? 'Data' : 'Clean'}
            </button>
            <button aria-current={tab === 'analyze' ? 'page' : undefined} onClick={() => setTab('analyze')}>
              Analyze with AI
              {pinned.length > 0 && <span className="tabs-count">{pinned.length}</span>}
            </button>
          </nav>
        )}
        {phase.kind === 'ready' && (
          <div className="topbar-actions">
            <button className="btn-quiet" onClick={() => addInput.current?.click()} title="For example, a list of what the codes in your data mean">
              Add another file
            </button>
            <button className="btn-quiet" onClick={reset}>
              Start over with new files
            </button>
            <input
              ref={addInput}
              type="file"
              accept={SUPPORTED.join(',')}
              multiple
              hidden
              onChange={(e) => {
                onAddFiles([...(e.target.files ?? [])]);
                e.target.value = '';
              }}
            />
          </div>
        )}
        <ThemeToggle />
      </header>

      {/* Something in the files was left out (a file that doesn't link, sheets not read, lines skipped): say so. */}
      {phase.kind === 'ready' && attention.length > 0 && attentionKey !== dismissedKey && (
        <div className="notice" role="status">
          <p>{attention.map((f) => f.headline).join(' ')}</p>
          <button className="link" onClick={() => setDismissedKey(attentionKey)}>
            Dismiss
          </button>
        </div>
      )}

      {notice && phase.kind === 'ready' && (
        <div className="notice" role="alert">
          <p>{notice}</p>
          <button className="link" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      )}

      {phase.kind === 'empty' && <Upload onFiles={onFiles} onSample={onSample} />}
      {phase.kind === 'loading' && <Loading asIs={!!settings.asIs} big={!!phase.big} />}
      {phase.kind === 'error' && (
        <div className="state" role="alert">
          <p className="state-title">{phase.message}</p>
          <div className="state-actions">
            {phase.retry && (
              <button className="btn" onClick={retry}>
                Try again
              </button>
            )}
            <button className={phase.retry ? 'btn-quiet' : 'btn'} onClick={reset}>
              Choose a different file
            </button>
          </div>
        </div>
      )}

      {phase.kind === 'ready' && summary && tab === 'analyze' && (
        <AnalyzePage
          client={client}
          summary={summary}
          dataVersion={dataVersion}
          datasetId={datasetId}
          isLive={(id) => liveDataset.current === id}
          busy={chatBusy}
          setBusy={setChatBusy}
          pinned={pinned}
          setPinned={setPinned}
          messages={messages}
          setMessages={setMessages}
          filters={filters}
          setFilters={setFilters}
          theme={theme}
          setTheme={setTheme}
          starterQuestions={explain.status === 'ready' ? (explain.explanation.questions ?? []) : []}
          // With "Clean data: No" the data page lists no fixes, so there is nothing to link to.
          onOpenFix={settings.asIs ? undefined : openFix}
        />
      )}

      {phase.kind === 'ready' && summary && table && tab === 'clean' && (
        <main className="workspace">
          <div className="split">
            <aside className="rail" aria-label="About your data">
              <AboutData state={explain} summary={summary} />
              <GroupedColumns
                summary={summary}
                busy={rerunning}
                onEdit={(id) => {
                  const spec = settingsRef.current.groups?.find((g) => g.id === id);
                  if (spec) setGrouping({ editing: spec });
                }}
                onRemove={removeGroup}
              />
              {/* "Clean data: No" means nothing was changed, so there is nothing to list. */}
              {!settings.asIs && (
                <ChangeList summary={summary} view={view} busy={rerunning} onToggle={toggle} onShow={toggleFixRows} />
              )}
            </aside>
            <section className="sheet" aria-label="Your data">
              <div className="sheet-head">
                <h2 className="sheet-heading">
                  <button className="dropdown-toggle" aria-expanded={dataOpen} onClick={() => setDataOpen(!dataOpen)}>
                    <span>Your data</span>
                    <span className="dropdown-count">
                      {summary.after.rows.toLocaleString('en-US')} {summary.after.rows === 1 ? 'row' : 'rows'}
                    </span>
                    <span className="dropdown-chevron" aria-hidden>
                      {dataOpen ? '▾' : '▸'}
                    </span>
                  </button>
                </h2>
                <button className="btn-quiet" onClick={() => setGrouping({})} disabled={rerunning}>
                  Group a column
                </button>
                {/* Data left as is is the file the user already has, so there is nothing new to download. */}
                {!settings.asIs && (
                  <button className="btn-quiet" onClick={() => void download()} disabled={downloading || rerunning}>
                    {downloading ? 'Preparing…' : cleaning ? 'Download cleaned data' : 'Download data'}
                  </button>
                )}
                <button className="btn btn-analyze" onClick={() => setTab('analyze')}>
                  Analyze data using AI
                </button>
              </div>
              {dataOpen && (
                <>
                  <TableBar
                    asIs={!!settings.asIs}
                    summary={summary}
                    view={view}
                    total={table.total}
                    limit={rowLimit}
                    onLimit={setRowLimit}
                    onView={showViewSafe}
                  />
                  <DataTable client={client} info={{ ...table, total: Math.min(rowLimit, table.total) }} view={view} />
                </>
              )}
            </section>
          </div>
          {grouping && (
            <GroupColumnDialog
              client={client}
              summary={summary}
              editing={grouping.editing}
              busy={rerunning}
              onSave={(spec) => void saveGroup(spec)}
              onClose={() => setGrouping(null)}
            />
          )}
        </main>
      )}
    </div>
  );
}

function Loading({ asIs, big }: { asIs: boolean; big: boolean }) {
  return (
    <div className="state state-loading" role="status">
      <div className="pencil-line" aria-hidden />
      <p className="state-title">{asIs ? 'Opening your data…' : 'Cleaning your data…'}</p>
      {big && <p className="state-sub">This is a big file, so it can take a minute.</p>}
    </div>
  );
}

/** True when at least one fix that changes values or rows is switched on. */
const anyCleaning = (s: CleanSummary) => s.fixes.some((f) => f.on && f.kind !== 'note' && f.kind !== 'flag' && f.kind !== 'join');

const ROW_CHOICES = [100, 500, 1000, 5000];

/** What the user typed as a row count: a whole number of at least 1, or null to keep the old one. */
export function parseRowLimit(draft: string): number | null {
  const text = draft.trim().replace(/[,\s]/g, '');
  if (!/^\+?\d+(\.\d*)?$/.test(text)) return null;
  const n = Math.floor(Number(text));
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/** "Show [100 ▾] rows", with Custom… for any number the user types. */
function RowLimit({ limit, total, onLimit }: { limit: number; total: number; onLimit: (n: number) => void }) {
  const [custom, setCustom] = useState(!ROW_CHOICES.includes(limit));
  const [draft, setDraft] = useState(String(limit));
  const apply = () => {
    const n = parseRowLimit(draft);
    if (n !== null) {
      onLimit(n);
      setDraft(String(n));
    } else setDraft(String(limit));
  };
  return (
    <div className="rowlimit">
      <label htmlFor="rowlimit-select">Show</label>
      <select
        id="rowlimit-select"
        value={custom ? 'custom' : String(limit)}
        onChange={(e) => {
          if (e.target.value === 'custom') {
            setCustom(true);
            setDraft(String(limit));
          } else {
            setCustom(false);
            onLimit(Number(e.target.value));
          }
        }}
      >
        {ROW_CHOICES.map((n) => (
          <option key={n} value={n}>
            {n.toLocaleString('en-US')}
          </option>
        ))}
        <option value="custom">Custom…</option>
      </select>
      {custom && (
        <input
          type="text"
          inputMode="numeric"
          title={`Any whole number. This view has ${total.toLocaleString('en-US')} ${total === 1 ? 'row' : 'rows'}.`}
          aria-label="Number of rows to show"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={apply}
          onKeyDown={(e) => e.key === 'Enter' && apply()}
        />
      )}
      <span>rows</span>
    </div>
  );
}

function TableBar(props: {
  asIs: boolean;
  summary: CleanSummary;
  view: View;
  total: number;
  limit: number;
  onLimit: (n: number) => void;
  onView: (v: View) => void;
}) {
  const { asIs, view, total, summary, limit, onLimit, onView } = props;
  const fix = view.kind === 'fix' ? summary.fixes.find((f) => f.id === view.fixId) : undefined;
  // "100 of 271,116 rows" when only some are shown.
  const n = (limit < total ? `${limit.toLocaleString('en-US')} of ` : '') + total.toLocaleString('en-US') + (total === 1 ? ' row' : ' rows');
  return (
    <div className="tablebar">
      {view.kind === 'fix' ? (
        <p className="tablebar-text">
          {/* Named the same way as in the fix list, so the two read as one thing. */}
          <strong>{fix ? fixHeading(fix) : 'This fix'}</strong>
          {': '}
          {fix?.kind === 'rows'
            ? `${n} ${fix.on ? 'removed' : 'that would be removed'}`
            : fix?.kind === 'flag'
              ? `${n} flagged`
              : fix?.kind === 'join'
                ? `${n}, with the added columns first`
                : fix?.kind === 'columns'
                  ? `${n}, with the hidden column first`
                  : `${n} ${fix && !fix.on ? 'that would be changed' : 'changed'}`}
          {fix && !fix.on && ' (switched off, so nothing was changed)'}
        </p>
      ) : (
        <p className="tablebar-text">
          {view.kind !== 'cleaned' ? `${n} exactly as they came in` : anyCleaning(summary) ? `${n} after cleaning` : n}
        </p>
      )}
      <div className="tablebar-controls">
        <RowLimit limit={limit} total={total} onLimit={onLimit} />
        {view.kind === 'fix' ? (
          <button className="btn-quiet" onClick={() => onView({ kind: 'cleaned' })}>
            Back to all rows
          </button>
        ) : asIs ? null : (
          <div className="segmented" role="group" aria-label="Which version to show">
            <button aria-pressed={view.kind === 'cleaned'} onClick={() => onView({ kind: 'cleaned' })}>
              Cleaned
            </button>
            <button aria-pressed={view.kind === 'original'} onClick={() => onView({ kind: 'original' })}>
              Original
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
