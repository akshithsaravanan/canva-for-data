import { z } from 'zod';
import type { CleanSummary } from '../clean/types';

/** Longest column name sent. Survey exports use whole questions as names, so this is generous. */
export const NAME_MAX = 300;
/** Wide files: at most this many characters of extra column names, which keeps each AI call small. */
const OTHER_NAMES_BUDGET = 60_000;

/** Cuts text to n characters without splitting an emoji (or any two-part character) in half. */
export function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  const out = s.slice(0, n);
  const last = out.charCodeAt(out.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? out.slice(0, -1) : out;
}

/*
 * The server trims over-long text and lists instead of turning the whole request away: one long column name or
 * one long chat turn must never stop every later question from working. Sizes stay bounded either way.
 */
const text = (n: number) => z.string().transform((s) => clip(s, n));
const first = <T extends z.ZodType>(item: T, n: number) => z.array(item).transform((a) => a.slice(0, n));
/** NaN and Infinity turn into null in JSON; treat that as "not known" instead of a broken request. */
const finite = z
  .number()
  .nullish()
  .transform((v) => (v === null || v === undefined || !Number.isFinite(v) ? undefined : v));

/**
 * What the browser sends to the AI: a short summary of the columns and of the
 * fixes. Never the rows themselves.
 */
export const ProfileSchema = z.object({
  files: first(text(300), 10),
  rows: z.number(),
  columns: first(
    z.object({
      name: text(NAME_MAX),
      type: z.enum(['number', 'text']),
      empty: z.number(),
      distinct: z.number(),
      examples: first(text(80), 30),
      min: finite.optional(),
      max: finite.optional(),
    }),
    200,
  ),
  /** Wide files: the names of the columns beyond the detailed ones, so questions about them still work. */
  otherColumns: first(text(NAME_MAX), 5000).optional(),
  fixes: first(z.object({ id: text(600), what: text(600) }), 40),
});
export type Profile = z.infer<typeof ProfileSchema>;

/** What Claude writes back. Every sentence is checked before it is shown. */
export const ExplanationSchema = z.object({
  overview: z.string().describe('Two or three short sentences: what this data is about, and what one row stands for.'),
  columns: z
    .array(
      z.object({
        name: z.string().describe('Exact column name from the summary.'),
        meaning: z.string().describe('What this column is, in 8 words or fewer, in words a child would understand. No full stop needed.'),
        empty: z.string().optional().describe('Leave out.'),
      }),
    )
    .max(12)
    .describe('At most 12: the most important columns for understanding this data, most important first. Skip ones that explain themselves.'),
  fixNotes: z
    .array(
      z.object({
        id: z.string().describe('Exact fix id from the summary.'),
        note: z.string().describe('One sentence of context about this fix for this particular data.'),
      }),
    )
    .describe('Only add a note when you know something useful about why this happened in this data.'),
  questions: z
    .array(z.string())
    .describe(
      'Four short questions a non-technical person could ask about this data that can be answered by counting, adding up, averaging or comparing groups. Use real column names and values.',
    ),
});
export type Explanation = z.infer<typeof ExplanationSchema>;

/** Columns described in full. Past this, only names are sent, which keeps each AI call small. */
export const DETAILED_COLUMNS = 120;

const isFiniteNumber = (n: number | undefined): n is number => typeof n === 'number' && Number.isFinite(n);

export function toProfile(s: CleanSummary): Profile {
  const detailed = s.columns.slice(0, DETAILED_COLUMNS);
  // A fixed budget of examples shared by all columns: 30 each for a normal file, a few each for a wide one.
  const perColumn = Math.max(3, Math.min(30, Math.floor(600 / Math.max(1, detailed.length))));
  const length = perColumn >= 10 ? 80 : 40;
  // Extra names up to a character budget (and the 5000 the server takes), so a very wide file stays sendable.
  const rest: string[] = [];
  let used = 0;
  for (const c of s.columns.slice(DETAILED_COLUMNS)) {
    const name = clip(c.name, NAME_MAX);
    if (rest.length >= 5000 || used + name.length > OTHER_NAMES_BUDGET) break;
    rest.push(name);
    used += name.length;
  }
  return {
    files: s.files.map((f) => clip(f.fileName, 300)).slice(0, 10),
    rows: s.after.rows,
    columns: detailed.map((c) => ({
      name: clip(c.name, NAME_MAX),
      type: c.type,
      empty: c.empty,
      distinct: c.distinct,
      examples: (c.top ?? []).slice(0, perColumn).map((t) => clip(String(t.value), length)),
      // NaN or Infinity (possible in Parquet files) can't be sent as JSON numbers.
      ...(isFiniteNumber(c.min) ? { min: c.min } : {}),
      ...(isFiniteNumber(c.max) ? { max: c.max } : {}),
    })),
    ...(rest.length > 0 ? { otherColumns: rest } : {}),
    // Only what actually happened: fixes that are switched on, and reading notes. A fix that was found but is
    // off (all of them with "Clean data: No") changed nothing, so the AI must not hear about it as done.
    fixes: s.fixes
      .filter((f) => f.on)
      .slice(0, 40)
      .map((f) => ({ id: clip(f.id, 600), what: clip([f.headline, f.detail].filter(Boolean).join(' '), 600) })),
  };
}

/*
 * Numbers a sentence states, written one way so "1,234", "1234" and "1234.0" match, and "72.4%" matches 72.4.
 * Thousands commas join digits ("1,234"); a comma in a list ("1990,2000") does not. Signs are ignored.
 */
const NUMBER = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+/g;
const canon = (raw: string) => {
  const plain = raw.replace(/,/g, '');
  const n = Number(plain);
  return Number.isFinite(n) ? String(n) : plain;
};

/** Numbers in a sentence that are not in the profile were made up. Drop that sentence. */
export function numbersIn(text: string): string[] {
  return (text.match(NUMBER) ?? []).map(canon);
}

/** Every number in a value: numbers as they are, and the numbers written inside its text. */
export function numbersInValue(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'number') {
    if (Number.isFinite(v)) out.push(String(Math.abs(v)));
  } else if (typeof v === 'string') out.push(...numbersIn(v));
  else if (Array.isArray(v)) for (const x of v) numbersInValue(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) numbersInValue(x, out);
  return out;
}

/** Spelled the way the chart engine compares names: case, outer spaces and runs of spaces or line breaks don't matter. */
export const normName = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
/** Looser still, for slips like "total_sales" for "Total Sales" or a missing bracket. */
const looseName = (s: string) =>
  normName(s.normalize('NFKC'))
    .replace(/[_-]+/g, ' ')
    .replace(/[^\p{L}\p{N} ]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Finds the exact spelling of a column name: exact, then ignoring case and spacing, then ignoring punctuation (only when that is unambiguous). */
export function columnNamer(names: string[]): (name: string) => string | undefined {
  const exact = new Set(names);
  const byNorm = new Map<string, string>();
  const byLoose = new Map<string, string | null>();
  for (const n of names) {
    if (!byNorm.has(normName(n))) byNorm.set(normName(n), n);
    const l = looseName(n);
    if (l) byLoose.set(l, byLoose.has(l) && byLoose.get(l) !== n ? null : n);
  }
  return (name) => {
    if (exact.has(name)) return name;
    const n = byNorm.get(normName(name));
    if (n) return n;
    const l = looseName(name);
    return (l && byLoose.get(l)) || undefined;
  };
}

export function checkExplanation(e: Explanation, p: Profile): { explanation: Explanation; dropped: number } {
  const known = new Set(numbersInValue(p));
  const honest = (t: string) => numbersIn(t).every((n) => known.has(n));
  // A meaning is shown next to the column's real name, so a slip in case or spacing is repaired, not dropped.
  const nameOf = columnNamer([...p.columns.map((c) => c.name), ...(p.otherColumns ?? [])]);
  const ids = new Set(p.fixes.map((f) => f.id));
  const seen = new Set<string>();
  let dropped = 0;
  const keep = <T,>(ok: boolean, v: T): T[] => (ok ? [v] : (dropped++, []));

  const columns = e.columns.flatMap((c) => {
    const name = nameOf(c.name);
    const meaning = (c.meaning ?? '').trim();
    const ok = name !== undefined && !seen.has(name) && meaning !== '' && honest(meaning) && (!c.empty || honest(c.empty));
    if (ok) seen.add(name);
    return keep(ok, { ...c, name: name ?? c.name, meaning });
  });
  const fixNotes = e.fixNotes.flatMap((f) => keep(ids.has(f.id) && honest(f.note), f));
  const overview = honest(e.overview) ? e.overview.trim() : '';
  if (!overview) dropped++;
  const questions = e.questions.map((q) => q.trim()).filter(Boolean).slice(0, 4);
  return { explanation: { overview, columns, fixNotes, questions }, dropped };
}
