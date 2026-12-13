/*
 * The chat on the Analyze page. A question goes to the server with a summary of the data (never the rows) and the
 * numbers behind the charts on screen. The AI answers with chart descriptions; code checks each one against the
 * data and computes every number before anything is drawn.
 */
import { useEffect, useRef, useState } from 'react';
import type { CleanClient } from '../clean/client';
import type { CleanSummary } from '../clean/types';
import { MESSAGE_MAX, type ChartReply, type ChartSpec, type PageFilter, type ThemeName, type Turn } from '../shared/spec';
import { toProfile } from '../shared/explain';
import { joinTyped, useSpeech } from '../voice/useSpeech';
import { ChartCard } from './ChartCard';
import { filterColumns } from './FilterBar';
import { fillSentence, plainSentence } from '../shared/fill';
import { chartDigest } from '../shared/digest';
import { measureLabel } from '../clean/engine';

export type ChatMessage =
  | { id: string; role: 'user'; text: string }
  | {
      id: string;
      role: 'assistant';
      kind: 'chart';
      spec: ChartSpec;
      /** Claude's sentence, with {value}-style places for computed numbers. */
      summary: string;
      /** The sentence with numbers filled in when it was asked; sent back as chat history. */
      filled: string;
      caveat?: string;
      warnings: string[];
    }
  | { id: string; role: 'assistant'; kind: 'answer'; text: string; suggestions: string[] }
  | { id: string; role: 'assistant'; kind: 'story'; headline?: string; points: StoryPoint[] }
  | { id: string; role: 'assistant'; kind: 'clarify'; question: string; options: string[] }
  | { id: string; role: 'assistant'; kind: 'cannot'; message: string; suggestions: string[] }
  | { id: string; role: 'assistant'; kind: 'error'; text: string; retry: string };

/** One takeaway in a story: a sentence, and usually a chart that shows it (pinnable on its own). */
export interface StoryPoint {
  id: string;
  text: string;
  spec?: ChartSpec;
  warnings: string[];
}

/** Questions that ask for conclusions get the fact sheet, so the answer can quote real numbers. */
const WANTS_STORY =
  /takeaway|insight|story|summar|key (point|finding|fact)|stand(s)? out|overview|highlight|interesting|finding|conclu|what does (this|the) data|tell me about (this|the) data|what (did|do) (my|the|these) charts/i;

interface Props {
  client: CleanClient;
  summary: CleanSummary;
  messages: ChatMessage[];
  setMessages: (fn: (m: ChatMessage[]) => ChatMessage[]) => void;
  starterQuestions: string[];
  pageFilters: PageFilter[];
  dataVersion: number;
  /** Changes when a different set of files is loaded; answers for old files are dropped. */
  datasetId: number;
  /** False once a different dataset is open (or none): the page may have unmounted this panel since asking. */
  isLive: (datasetId: number) => boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  theme: ThemeName;
  /** Pinned charts: their numbers are sent along, so the AI can talk about them. */
  pinned: { id: string; spec: ChartSpec }[];
  pinnedIds: Set<string>;
  onPin: (chart: { id: string; spec: ChartSpec; caveat?: string }) => void;
  /** Pins a story's takeaways as one box of bullet points. */
  onPinFindings: (findings: { id: string; title: string; points: string[] }) => void;
  onOpenFix?: (fixId: string) => void;
}

const uid = () => Math.random().toString(36).slice(2, 10);

export function ChatPanel(p: Props) {
  const [draft, setDraft] = useState('');
  const { busy, setBusy } = p;
  const [hint, setHint] = useState('Ask a question about your data');
  const box = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const typedBeforeVoice = useRef('');

  const speech = useSpeech((final, interim) => setDraft(joinTyped(typedBeforeVoice.current, `${final} ${interim}`.trim())));

  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight, behavior: 'smooth' });
  }, [p.messages.length, busy]);

  const fill = (text: string) => {
    setDraft(text);
    box.current?.focus();
  };

  async function send(text = draft) {
    const message = text.trim();
    if (!message || busy) return;
    speech.stop();
    const asked = p.datasetId;
    // Asked for after "Start over" or a new file: this answer would be about data that is no longer open.
    const stale = () => !p.isLive(asked);
    setDraft('');
    setHint('Ask a question about your data');
    p.setMessages((m) => [...m, { id: uid(), role: 'user', text: message }]);
    setBusy(true);
    let reached = false;
    try {
      // What's on screen, as numbers code computed: every pinned chart plus the latest chart in the chat.
      const latest = [...p.messages].reverse().find((m) => m.role === 'assistant' && m.kind === 'chart') as Extract<ChatMessage, { kind: 'chart' }> | undefined;
      const onScreen = [...p.pinned, ...(latest && !p.pinnedIds.has(latest.id) ? [latest] : [])].slice(0, 10);
      // A chart that can't be worked out any more (say a fix removed its column) is left out, not fatal.
      const charts = (
        await Promise.all(
          onScreen.map(async (c) => {
            try {
              const r = await p.client.query(c.spec, p.pageFilters, false);
              if (r.missing) return '';
              return `${p.pinnedIds.has(c.id) ? 'Pinned: ' : 'Latest in chat: '}${chartDigest(r.spec, r.rows, measureLabel(r.spec))}`.slice(0, 2000);
            } catch {
              return '';
            }
          }),
        )
      ).filter(Boolean);
      const facts = WANTS_STORY.test(message) ? await p.client.facts() : undefined;
      const res = await fetch('/api/ai/chart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          profile: toProfile(p.summary),
          cleaningNotes: cleaningNotes(p.summary),
          history: history(p.messages),
          charts,
          ...(facts ? { facts } : {}),
        }),
      });
      reached = true;
      const reply = (await res.json()) as ChartReply;
      if (stale()) return;
      if (!reply.ok) {
        p.setMessages((m) => [...m, { id: uid(), role: 'assistant', kind: 'error', text: reply.reason, retry: message }]);
        return;
      }
      const a = reply.answer;
      if (a.kind === 'chart' && a.spec) {
        // Check the description against the real data before showing it.
        const checked = await p.client.query(a.spec, p.pageFilters, false);
        if (stale()) return;
        // If checking had to change what is counted, Claude's sentence no longer matches: describe what was computed instead.
        // (Filling in the column for "count different" keeps the meaning, so the sentence still fits.)
        const filledInId = a.spec.agg === 'count_distinct' && !a.spec.y;
        // Scatter and spread charts have no measure of their own (the engine sets it), so only the chart kind matters.
        const noMeasure = (checked.spec.type === 'scatter' || checked.spec.type === 'histogram') && checked.spec.type === a.spec.type;
        const sameMeasure = noMeasure || (checked.spec.agg === a.spec.agg && (checked.spec.y === a.spec.y || filledInId));
        const summary = sameMeasure && a.summary ? a.summary : `${checked.spec.title}.`;
        const filled = fillSentence(summary, checked.spec, checked.rows) ?? plainSentence(checked.spec, checked.rows);
        p.setMessages((m) => [...m, { id: uid(), role: 'assistant', kind: 'chart', spec: checked.spec, summary, filled, caveat: a.caveat, warnings: checked.warnings }]);
      } else if (a.kind === 'story' && a.points?.length) {
        // Each takeaway's chart is checked and computed like any other; its sentence's placeholders are filled from it.
        const points: StoryPoint[] = await Promise.all(
          a.points.map(async (pt) => {
            if (!pt.spec) return { id: uid(), text: pt.text, warnings: [] };
            const checked = await p.client.query(pt.spec, p.pageFilters, false);
            const filled = /\{\w+\}/.test(pt.text) ? (fillSentence(pt.text, checked.spec, checked.rows) ?? plainSentence(checked.spec, checked.rows)) : pt.text;
            return { id: uid(), text: filled, spec: checked.spec, warnings: checked.warnings };
          }),
        );
        if (stale()) return;
        p.setMessages((m) => [...m, { id: uid(), role: 'assistant', kind: 'story', headline: a.headline, points }]);
      } else if (a.kind === 'answer') {
        p.setMessages((m) => [...m, { id: uid(), role: 'assistant', kind: 'answer', text: a.text ?? '', suggestions: a.suggestions ?? [] }]);
      } else if (a.kind === 'clarify') {
        p.setMessages((m) => [...m, { id: uid(), role: 'assistant', kind: 'clarify', question: a.question ?? 'Can you say a bit more?', options: a.options ?? [] }]);
      } else {
        p.setMessages((m) => [
          ...m,
          { id: uid(), role: 'assistant', kind: 'cannot', message: a.message ?? 'This data can’t answer that.', suggestions: a.suggestions ?? [] },
        ]);
      }
    } catch {
      if (!stale())
        p.setMessages((m) => [
          ...m,
          {
            id: uid(),
            role: 'assistant',
            kind: 'error',
            // Say which side failed: no answer at all, or an answer that couldn't be used.
            text: reached ? 'The server had a problem answering. Please try again.' : 'Couldn’t reach the server. Check your connection, then try again.',
            retry: message,
          },
        ]);
    } finally {
      if (!stale()) setBusy(false);
    }
  }

  const starters = p.starterQuestions.length ? p.starterQuestions : fallbackQuestions(p.summary);

  return (
    <section className="chat" aria-label="Ask about your data">
      <div className="chat-list" ref={list}>
        {p.messages.length === 0 && (
          <div className="chat-empty">
            <h2 className="rail-heading">Ask about your data</h2>
            <p className="about-text">Ask anything about the data or ask AI for help.</p>
            <ul className="chips" aria-label="Example questions">
              {starters.map((q) => (
                <li key={q}>
                  <button className="chip" onClick={() => fill(q)}>
                    {q}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {p.messages.map((m) =>
          m.role === 'user' ? (
            <p key={m.id} className="msg msg-user">
              {m.text}
            </p>
          ) : (
            <div key={m.id} className="msg msg-ai">
              {m.kind === 'chart' && (
                <>
                  {m.warnings.length > 0 && (
                    <ul className="msg-warnings">
                      {m.warnings.map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                  )}
                  <ChartCard
                    client={p.client}
                    spec={m.spec}
                    pageFilters={p.pageFilters}
                    dataVersion={p.dataVersion}
                    theme={p.theme}
                    caveat={m.caveat}
                    note={m.caveat}
                    sentence={m.summary}
                    height={220}
                    onOpenFix={p.onOpenFix}
                    actions={
                      <>
                        <button className={p.pinnedIds.has(m.id) ? 'btn-quiet' : 'btn'} disabled={p.pinnedIds.has(m.id)} onClick={() => p.onPin(m)}>
                          {p.pinnedIds.has(m.id) ? 'Pinned ✓' : 'Pin'}
                        </button>
                        <button
                          className="btn-quiet"
                          onClick={() => {
                            setHint('Say what to change, e.g. “by month”, “only the top 5”, “as a table”');
                            box.current?.focus();
                          }}
                        >
                          Refine
                        </button>
                      </>
                    }
                  />
                </>
              )}
              {m.kind === 'story' && (
                <div className="story">
                  <div className="story-head">
                    {m.headline && <p className="story-headline">{m.headline}</p>}
                    <button
                      className={p.pinnedIds.has(m.id) ? 'btn-quiet btn-small' : 'btn btn-small'}
                      disabled={p.pinnedIds.has(m.id)}
                      onClick={() => p.onPinFindings({ id: m.id, title: m.headline ?? 'Key findings', points: m.points.map((pt) => pt.text) })}
                    >
                      {p.pinnedIds.has(m.id) ? 'Pinned ✓' : 'Pin findings'}
                    </button>
                  </div>
                  <ol className="story-points">
                    {m.points.map((pt) => (
                      <li key={pt.id}>
                        <p className="story-text">{pt.text}</p>
                        {pt.spec && (
                          <ChartCard
                            client={p.client}
                            spec={pt.spec}
                            pageFilters={p.pageFilters}
                            dataVersion={p.dataVersion}
                            theme={p.theme}
                            height={200}
                            onOpenFix={p.onOpenFix}
                            actions={
                              <button
                                className={p.pinnedIds.has(pt.id) ? 'btn-quiet' : 'btn'}
                                disabled={p.pinnedIds.has(pt.id)}
                                onClick={() => p.onPin({ id: pt.id, spec: pt.spec! })}
                              >
                                {p.pinnedIds.has(pt.id) ? 'Pinned ✓' : 'Pin'}
                              </button>
                            }
                          />
                        )}
                      </li>
                    ))}
                  </ol>
                </div>
              )}
              {m.kind === 'answer' && (
                <>
                  <p className="msg-text">{m.text}</p>
                  <Chips items={m.suggestions} onPick={fill} />
                </>
              )}
              {m.kind === 'clarify' && (
                <>
                  <p className="msg-text">{m.question}</p>
                  <Chips items={m.options} onPick={fill} />
                </>
              )}
              {m.kind === 'cannot' && (
                <>
                  <p className="msg-text">{m.message}</p>
                  {m.suggestions.length > 0 && <p className="msg-sub">You could ask:</p>}
                  <Chips items={m.suggestions} onPick={fill} />
                </>
              )}
              {m.kind === 'error' && (
                <>
                  <p className="msg-text">{m.text}</p>
                  <button className="btn-quiet" onClick={() => void send(m.retry)} disabled={busy}>
                    Retry
                  </button>
                </>
              )}
            </div>
          ),
        )}
        {busy && (
          <p className="msg msg-ai msg-wait" role="status">
            Thinking…
          </p>
        )}
      </div>

      <form
        className="chat-input"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          ref={box}
          rows={2}
          maxLength={MESSAGE_MAX}
          value={draft}
          placeholder={hint}
          aria-label="Your question"
          onChange={(e) => {
            if (speech.listening) speech.stop();
            setDraft(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {draft.length > MESSAGE_MAX - 100 && (
          <p className="chat-note" aria-live="polite">
            {MESSAGE_MAX - draft.length} characters left
          </p>
        )}
        <div className="chat-input-row">
          {speech.supported ? (
            <button
              type="button"
              className={`mic${speech.listening ? ' is-listening' : ''}`}
              aria-pressed={speech.listening}
              aria-label={speech.listening ? 'Stop listening' : 'Speak your question'}
              title={
                speech.listening
                  ? 'Listening… click to stop'
                  : 'Speak your question. Chrome sends your voice to Google to turn it into text. Nothing is sent until you press Send.'
              }
              onClick={() => {
                if (speech.listening) speech.stop();
                else {
                  typedBeforeVoice.current = draft;
                  speech.start();
                }
              }}
            >
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="9" y="3" width="6" height="11" rx="3" />
                <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
              </svg>
            </button>
          ) : (
            <span className="chat-note">Voice works in Chrome and Edge.</span>
          )}
          <button type="submit" className="btn" disabled={!draft.trim() || busy}>
            Send
          </button>
        </div>
        {speech.error && <p className="chat-note">{speech.error}</p>}
      </form>
    </section>
  );
}

function Chips({ items, onPick }: { items: string[]; onPick: (s: string) => void }) {
  if (items.length === 0) return null;
  return (
    <ul className="chips">
      {items.map((s) => (
        <li key={s}>
          <button className="chip" onClick={() => onPick(s)}>
            {s}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Plain sentences about the cleaning, so Claude knows about hidden columns and added ones. */
function cleaningNotes(s: CleanSummary): string[] {
  const notes = s.fixes.filter((f) => f.on && f.kind !== 'note').map((f) => [f.headline, f.detail].filter(Boolean).join(' '));
  // Say plainly when nothing was cleaned, so the AI never describes the data as cleaned.
  if (!s.fixes.some((f) => f.on && f.kind !== 'note' && f.kind !== 'join' && f.kind !== 'flag')) {
    notes.unshift('No cleaning was done: every value is exactly as it was in the uploaded file. Never say the data was cleaned or fixed.');
  }
  for (const h of s.hiddenColumns) notes.push(`${h.name} is hidden: ${h.reason} Never use it.`);
  // The user's own grouped columns go first, so they always fit: questions about "my groups" use them.
  for (const g of s.groupColumns ?? []) {
    if (g.missing) continue;
    const groups = g.groups.filter((x) => x.label.trim()).map((x) => `${x.label.trim()} (${x.values.slice(0, 20).join(', ')})`);
    notes.unshift(`${g.name} is a column the user made by grouping ${g.source}: ${groups.join('; ')}; every other value is "${g.other}".`);
  }
  return notes.slice(0, 40).map((n) => n.slice(0, 600));
}

/** The last 6 turns; only the latest chart keeps its description, so follow-ups can change it. */
function history(messages: ChatMessage[]): Turn[] {
  const recent = messages.slice(-6);
  const lastChart = [...recent].reverse().find((m) => m.role === 'assistant' && m.kind === 'chart');
  return recent.map((m): Turn => {
    if (m.role === 'user') return { role: 'user', text: m.text };
    switch (m.kind) {
      case 'chart':
        return { role: 'assistant', text: m.filled, ...(m === lastChart ? { spec: m.spec } : {}) };
      case 'answer':
        return { role: 'assistant', text: m.text };
      case 'story':
        return { role: 'assistant', text: [m.headline, ...m.points.map((pt) => pt.text)].filter(Boolean).join(' ').slice(0, 2000) };
      case 'clarify':
        return { role: 'assistant', text: m.question };
      case 'cannot':
        return { role: 'assistant', text: m.message };
      case 'error':
        return { role: 'assistant', text: m.text };
    }
  });
}

/** Example questions built from the columns, for when Claude hasn't suggested any. Works for any mix of columns. */
export function fallbackQuestions(s: CleanSummary): string[] {
  // Names, emails, phone numbers and IDs label one person or thing each; grouping by them answers nothing.
  const PERSONAL = /name|e-?mail|phone|^id$|_id$|\bid\b|address/i;
  const groupable = filterColumns(s).filter((c) => !PERSONAL.test(c.name));
  // Fewest different values first, so the pie question gets a column a pie can show.
  const cats = groupable.filter((c) => c.distinct >= 2 && c.distinct <= 30).sort((a, b) => a.distinct - b.distinct);
  const big = groupable.find((c) => c.distinct > 10);
  const nums = s.columns.filter((c) => c.type === 'number' && !PERSONAL.test(c.name) && !/(^|[^a-z])id$/i.test(c.name) && (c.max ?? 0) - (c.min ?? 0) > 0);
  const num = nums[0];
  const out: string[] = [];
  if (cats[0]) out.push(`How many rows for each ${cats[0].name}?`);
  if (num && cats[0]) out.push(`Average ${num.name} by ${cats[0].name}`);
  if (big) out.push(`Top 10 ${big.name} by number of rows`);
  if (cats[1]) out.push(`Show ${cats[1].name} as a pie chart`);
  // Only numbers (or no column with a few repeated labels): ask about the numbers themselves.
  if (!cats[0] && num) out.push(`How is ${num.name} spread out?`, `What is the average ${num.name}?`);
  if (!cats[0] && nums[1]) out.push(`Show ${nums[1].name} against ${num.name}`);
  if (out.length === 0) out.push('What does this data show?', 'How many rows are there?');
  return out.slice(0, 4);
}
