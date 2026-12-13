/*
 * POST /api/ai/chart: turns one chat question into one answer (a chart, a story, a plain reply, a question back, or
 * "this data can't answer that"). The answer is checked against the data summary, and any sentence quoting a number
 * that isn't in what the AI was given is dropped.
 */
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { diskCache, hashOf } from './cache';
import { columnNamer, numbersIn, numbersInValue } from '../src/shared/explain';
import { AiAnswerSchema, type AiAnswer, type ChartReply, type ChartRequest, type ChartSpec } from '../src/shared/spec';

const SYSTEM = `You are the assistant inside a data app for people who are not technical. You help them understand and explore one table of data.
You get a summary of the columns (names, common values, counts), notes about what cleaning did, the chat so far, and a new message. You never see the rows, and code computes every number.

Pick one kind of reply:
- chart: anything that needs numbers worked out from the rows: how many, totals, averages, the middle value, highest or lowest, top or bottom N, comparisons between groups, shares and percentages, change over time, how a number is spread out, how two numbers relate. Describe the chart in spec; code computes it. When the question names no chart, pick the best one; when it names one ("as a pie", "a scatter"), use it.
- answer: anything you can answer from the summary, the cleaning notes or the chat so far: what a column means, what a fix did, why a number looks the way it does, how to read a chart, what to ask next. Also "how could I visualize this?" or "what charts can I make?": say in 2-4 short sentences which charts suit this data and why, and put 3-4 ready-to-click requests in suggestions, each naming a chart and real columns (for example "Show how Age is spread out as a histogram").
- story: "key takeaways", "insights", "what stands out", "summarize", "tell me the story", "what did my charts show", or anything asking you to draw conclusions. headline: one sentence with the big picture. points: 3 to 5 takeaways, most important first, ordered like a story (the big picture, the biggest differences, change over time, then a surprise or a caution). Each point is one plain sentence with a concrete number quoted from the Facts or the Charts on screen, plus a spec for a chart that shows it (reuse a chart on screen when it already shows the point). In a point's sentence you may also use the placeholders below; they are filled from that point's own chart. Quote numbers exactly as written there; don't round them.
- clarify: only when the request is too vague to act on ("make it good"). Ask one question with up to 4 options.
- cannot: it needs causes, opinions, forecasts, or columns that don't exist. Say why in one sentence and give 2-3 requests the data can answer.

Choosing a chart:
- kpi: one number. bar: compare groups (largest first; more than 6 groups or long names are drawn sideways). stacked_bar: groups made of parts (series required). line: change over Year or another ordered column; area: the same for one series. pie or donut: share of a whole, at most 6 slices, only counts, count_distinct or sums. scatter: two number columns against each other (x and y both number columns; series to colour). histogram: how one number column is spread out (put it in y). heatmap: two groupings at once, like Sport by Year (x and series). table: a list.
- "What percent", "what share", "proportion": set percent true on a grouped chart (with series, each x group adds up to 100%).
- "Only the women's line", "remove the men", "hide M": keep the same chart and set show to the values to draw, e.g. show ["F"]. Code still counts every group first, so shares stay correct. Never use a filter for this when percent is on: a filter would make the one group left 100%.
- "Typical" or "middle" values: median. "Most / least": sort by value and limit. "Bottom N": sort value asc with limit.
- Number ranges ("taller than 180", "between 1990 and 2000"): filters with gt, lt or between.

What you can see:
- The column summary and cleaning notes, never the rows.
- "Charts on screen": every pinned chart and the latest chart in the chat, with the numbers code computed for them. Questions about "my charts", "the pie", "the stacked bar" are about these; answer from their numbers. Don't say you can't see them.
- Sometimes "Facts": numbers about the whole table, computed by code, for takeaways and stories.

Rules:
- Use only the column names and values listed (including otherColumns), spelled exactly. Never use a hidden column (the cleaning notes name them).
- Counting people or things ("how many athletes", "how many customers") is not counting rows when one person can appear on many rows. Use agg "count_distinct" and always set y to the column that identifies them (an ID column if there is one, otherwise a name column). count_distinct without y is not allowed.
- Follow-ups ("now by sport", "as a pie", "only gold medals", "out of these…") start from the spec in the latest assistant turn and keep its filters unless the user changes them. Adding a group to a kpi makes it a bar.
- The summary answers the question in one or two plain sentences using the placeholders, e.g. "Men make up {top_share} of the athletes in Gymnastics: {top_value} of {total}." or "{top} has the most, with {top_value}, followed by {second} with {second_value}." Use {groups} only as a count of groups ("across {groups} sports"). Match the placeholder to the chart: a kpi has only {value} ("The typical age is {value}."); {top}, {top_value}, {second}, {lowest}, {total} and {top_share} need a chart with groups. The same goes for each story point's sentence and its own chart. Don't mention a top N, a limit or a number of slices; the chart shows that.
- If a known trap in this data applies, put one plain sentence in caveat.

Never write a number you worked out yourself; numbers already in the summary, the chat or the question are fine. Write short, everyday sentences, never technical words.`;

export type ParsedCall = { parsed_output?: AiAnswer | null; stop_reason?: string | null };
export type CreateFn = (args: { system: string; content: string }) => Promise<ParsedCall>;

const realCreate: CreateFn = ({ system, content }) => {
  const client = new Anthropic();
  return client.beta.messages.parse({
    model: process.env.CLAUDE_MODEL || 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: betaZodOutputFormat(AiAnswerSchema) },
    system,
    messages: [{ role: 'user', content }],
  }) as Promise<ParsedCall>;
};

const GIVE_UP = 'We couldn’t work out an answer for that. Try asking another way.';
// Visitors to the hosted demo can't add a key, so they're told how to try the AI; developers are told what to add.
export const NOT_SET_UP =
  process.env.NODE_ENV === 'production'
    ? 'AI features are off in this demo. Run DataTrail locally with your own API key to try them.'
    : 'The AI helper is not set up yet. Add ANTHROPIC_API_KEY to the .env file and restart.';
export const hasKey = () => Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);

/** Bump when AiAnswerSchema or the checks change in a way that should ask saved questions again. (SYSTEM is in the key already.) */
const ANSWER_VERSION = 1;

/*
 * Saved answers. The AI words its reply, and sometimes picks its chart, a little differently each time it is
 * asked. Saving the reply means the same question, about the same data, with the same chat and charts on screen,
 * always gets the same answer, and costs nothing the second time.
 */
const savedAnswers = diskCache<ChartReply>('chart-cache.json', () => logDir());

/** Two ways of typing the same question ("Top 10 regions?" and "top 10 regions") are one question. */
export const sameQuestion = (m: string) => m.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[?.!\s]+$/, '');

export const answerKey = (req: ChartRequest) =>
  hashOf(ANSWER_VERSION, SYSTEM, sameQuestion(req.message), req.profile, req.cleaningNotes, req.history, req.charts ?? [], req.facts ?? []);

export async function answerChart(
  req: ChartRequest,
  create: CreateFn = realCreate,
  // Only real calls are saved: test fakes answer differently on purpose.
  saved: Pick<typeof savedAnswers, 'get' | 'set'> | null = create === realCreate ? savedAnswers : null,
): Promise<ChartReply> {
  if (!hasKey()) return { ok: false, reason: NOT_SET_UP };
  const key = saved ? answerKey(req) : '';
  const hit = saved && (await saved.get(key));
  if (hit) return hit;
  const reply = await askAi(req, create);
  // Only good answers are kept; a failure is tried again next time.
  if (saved && reply.ok) await saved.set(key, reply);
  return reply;
}

async function askAi(req: ChartRequest, create: CreateFn): Promise<ChartReply> {
  const base = buildContent(req);
  let content = base;
  let lastReason = GIVE_UP;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = Date.now();
    let raw: unknown = null;
    let answer: AiAnswer | null = null;
    let problem: string | null = null;
    let refused = false;
    let hopeless = false;
    try {
      const response = await create({ system: SYSTEM, content });
      raw = response.parsed_output ?? null;
      if (response.stop_reason === 'refusal') refused = true;
      else if (response.parsed_output) {
        const checked = checkAnswer(response.parsed_output, req);
        if ('answer' in checked) answer = checked.answer;
        else problem = checked.problem;
      } else problem = 'the reply was empty or cut off';
    } catch (err) {
      lastReason = errorReason(err);
      raw = err instanceof Error ? err.message : String(err);
      // The API client already retries what can recover (network, busy, server errors); a bad key, a bad
      // request or a limit won't change a second later, and asking again would only cost money.
      hopeless = err instanceof Anthropic.APIError;
    }
    await log({ at: new Date().toISOString(), route: 'chart', attempt, ms: Date.now() - started, ok: Boolean(answer), raw, ...(answer ? {} : { problem }) });
    if (answer) return { ok: true, answer };
    if (refused) return { ok: false, reason: GIVE_UP };
    if (hopeless) break;
    // Say what was wrong, so the second try can actually fix it.
    content = problem ? `${base}\n\nYour last reply could not be used, because ${problem}. Reply again and fix that.` : base;
  }
  return { ok: false, reason: lastReason };
}

export function errorReason(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return 'The API key in .env was not accepted.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'The API key in .env is not allowed to do this.';
  if (err instanceof Anthropic.RateLimitError) return 'The AI helper is busy right now. Try again in a minute.';
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach the AI helper. Check the internet connection and try again.';
  if (err instanceof Anthropic.APIError) return `The AI helper returned an error (${err.status ?? 'network'}).`;
  return 'Could not reach the AI helper.';
}

function buildContent(req: ChartRequest): string {
  const history = req.history
    .map((t) => `${t.role}: ${t.text}${t.spec ? `\n  spec: ${JSON.stringify(t.spec)}` : ''}`)
    .join('\n');
  return [
    `Summary of the data:\n${JSON.stringify(req.profile)}`,
    `Cleaning notes:\n${req.cleaningNotes.join('\n') || '(none)'}`,
    `Charts on screen (pinned, and the latest one in the chat), with numbers computed by code:\n${req.charts?.length ? req.charts.map((c) => `- ${c}`).join('\n') : '(none)'}`,
    ...(req.facts?.length ? [`Facts about the whole table, computed by code:\n${req.facts.map((f) => `- ${f}`).join('\n')}`] : []),
    `Chat so far:\n${history || '(none)'}`,
    `New message:\n${req.message}`,
  ].join('\n\n');
}

type Namer = (name: string) => string | undefined;

/** Spells column names exactly as in the data, or names the column that doesn't exist. */
function repairSpec(input: ChartSpec, nameOf: Namer): { spec: ChartSpec } | { missing: string } {
  const spec: ChartSpec = { ...input, filters: [] };
  for (const k of ['x', 'series', 'y'] as const) {
    const v = input[k];
    if (v === undefined) continue;
    if (!v.trim()) {
      delete spec[k]; // "" means "none", not a column
      continue;
    }
    const f = nameOf(v);
    if (!f) {
      // Counting rows uses no column, so a stray y there changes nothing (scatter and spread charts do use it).
      if (k === 'y' && input.agg === 'count' && input.type !== 'scatter' && input.type !== 'histogram') {
        delete spec.y;
        continue;
      }
      return { missing: v };
    }
    spec[k] = f;
  }
  for (const f of input.filters ?? []) {
    const name = nameOf(f.field);
    if (!name) return { missing: f.field };
    spec.filters.push({ ...f, field: name });
  }
  return { spec };
}

const PLACEHOLDER = /\{\w+\}/;
const sentencesOf = (t: string) => t.split(/(?<=[.!?])\s+/).filter((s) => s.trim());
const cleanList = (items: string[] | undefined) => [...new Set((items ?? []).map((s) => s.trim()).filter(Boolean))].slice(0, 4);

/**
 * Numbers a sentence states as facts. Left out: placeholders (code fills those), ranks like "2nd", how many are
 * shown ("top 10"), and "100%" (a whole). These are not results anyone could have made up.
 */
function claims(t: string): string[] {
  return numbersIn(
    t
      .replace(/\{\w+\}/g, ' ')
      .replace(/\b(?:[1-9]|10)(?:st|nd|rd|th)\b/gi, ' ')
      .replace(/\b(top|bottom|first|last)\s+\d{1,3}\b/gi, '$1')
      .replace(/\b100\s?%/g, ' '),
  );
}

/** Returns a checked (and repaired) answer, or what was wrong with it. */
export function checkAnswer(a: AiAnswer, req: ChartRequest): { answer: AiAnswer } | { problem: string } {
  // Numbers the AI may repeat: ones the user typed, ones earlier in the chat, ones in the summary and the cleaning
  // notes, and ones code computed for the charts on screen and the fact sheet. Anything else was made up.
  const allowed = new Set([
    ...numbersIn(req.message),
    ...numbersInValue(req.history),
    ...numbersInValue(req.profile),
    ...numbersInValue(req.cleaningNotes),
    ...numbersInValue(req.charts ?? []),
    ...numbersInValue(req.facts ?? []),
  ]);
  // Naming a year inside the span a year column covers ("since 2000") is not a computed number.
  const years = req.profile.columns.filter(
    (c) =>
      c.type === 'number' &&
      c.min !== undefined &&
      c.max !== undefined &&
      Number.isInteger(c.min) &&
      Number.isInteger(c.max) &&
      c.min >= 1000 &&
      c.max <= 2200 &&
      (/year|season|date|period|\byr\b/i.test(c.name) || c.distinct <= 300),
  );
  const inYears = (n: string) => /^\d{4}$/.test(n) && years.some((c) => Number(n) >= c.min! && Number(n) <= c.max!);
  const unknown = (t: string, extra?: Set<string>) => claims(t).filter((n) => !allowed.has(n) && !inYears(n) && !extra?.has(n));
  const honest = (t: string, extra?: Set<string>) => unknown(t, extra).length === 0;
  const madeUp = (found: string[]) => {
    const ns = [...new Set(found)].slice(0, 5);
    const one = ns.length === 1;
    return `it stated ${one ? 'a number' : 'numbers'} (${ns.join(', ')}) that ${one ? 'is' : 'are'} not in the summary, the chat, the charts on screen or the facts; use a placeholder or leave the number out`;
  };
  const nameOf = columnNamer([...req.profile.columns.map((c) => c.name), ...(req.profile.otherColumns ?? [])]);
  const noColumn = (name: string) => `it used a column that is not in the data: "${name}". Use only the listed column names, spelled exactly`;

  if (a.kind === 'answer') {
    const text = a.text?.trim();
    if (!text) return { problem: 'the answer text was empty' };
    // Plain answers are shown as written: no placeholders get filled, so a sentence with one can't be shown either.
    const sentences = sentencesOf(text);
    const bad = (s: string) => !honest(s) || PLACEHOLDER.test(s);
    // A made-up number in a side remark costs that sentence, not a second (paid) try; the first sentence carries
    // the answer, so if that one is wrong the whole answer is asked for again.
    if (bad(sentences[0])) return { problem: PLACEHOLDER.test(sentences[0]) ? 'a plain answer used a {placeholder}, which only works in a chart summary' : madeUp(unknown(sentences[0])) };
    const kept = sentences.filter((s) => !bad(s)).join(' ');
    return { answer: { kind: 'answer', text: kept, suggestions: cleanList(a.suggestions) } };
  }
  if (a.kind === 'story') {
    // Each takeaway must be honest; a chart that names a missing column is dropped, the sentence kept (unless the
    // sentence has placeholders, which only that chart could fill).
    const rejected: string[] = [];
    const points = (a.points ?? []).flatMap((pt) => {
      const text = pt.text?.trim();
      if (!text) return [];
      const repaired = pt.spec ? repairSpec(pt.spec, nameOf) : null;
      const spec = repaired && 'spec' in repaired ? repaired.spec : undefined;
      const own = new Set(pt.spec ? numbersInValue(pt.spec) : []);
      const wrong = unknown(text, own);
      if (wrong.length) {
        rejected.push(...wrong);
        return [];
      }
      if (PLACEHOLDER.test(text) && !spec) return [];
      return [{ text, ...(spec ? { spec } : {}) }];
    });
    if (points.length < 2) return { problem: rejected.length ? `fewer than two takeaways were usable: ${madeUp(rejected)}` : 'fewer than two takeaways were usable' };
    const h = a.headline?.trim();
    const headline = h && honest(h) && !PLACEHOLDER.test(h) ? h : undefined;
    return { answer: { kind: 'story', ...(headline ? { headline } : {}), points: points.slice(0, 5) } };
  }
  if (a.kind === 'clarify') {
    const options = cleanList(a.options);
    const question = a.question?.trim();
    if (!question && options.length === 0) return { problem: 'the clarifying question was empty' };
    return { answer: { kind: 'clarify', question: question || 'Can you say a bit more?', options } };
  }
  if (a.kind === 'cannot') {
    // Asking again would most likely get the same "can't" back, so an empty or made-up reason gets a plain one.
    const m = a.message?.trim();
    const message = m && honest(m) && !PLACEHOLDER.test(m) ? m : 'This data can’t answer that.';
    return { answer: { kind: 'cannot', message, suggestions: cleanList(a.suggestions) } };
  }
  if (!a.spec) return { problem: 'a chart reply came without a chart spec' };

  const repaired = repairSpec(a.spec, nameOf);
  if ('missing' in repaired) return { problem: noColumn(repaired.missing) };
  const spec = repaired.spec;

  const own = new Set(numbersInValue(spec));
  const s = a.summary?.trim();
  const summary = s && honest(s, own) ? s : describe(spec);
  const c = a.caveat?.trim();
  // The caveat is shown as written, so it can't hold placeholders.
  const caveat = c && honest(c, own) && !PLACEHOLDER.test(c) ? c : undefined;
  return { answer: { kind: 'chart', spec, summary, ...(caveat ? { caveat } : {}) } };
}

function describe(s: ChartSpec): string {
  if (s.type === 'scatter') return `A scatter chart of ${s.y} against ${s.x}${s.series ? `, coloured by ${s.series}` : ''}.`;
  if (s.type === 'histogram') return `A chart of how ${s.y} is spread out.`;
  const measure = {
    count: 'number of rows',
    count_distinct: `number of different ${s.y ?? s.x ?? 'values'}`,
    sum: `total ${s.y ?? 'value'}`,
    avg: `average ${s.y ?? 'value'}`,
    median: `middle value of ${s.y ?? 'value'}`,
    min: `lowest ${s.y ?? 'value'}`,
    max: `highest ${s.y ?? 'value'}`,
  }[s.agg];
  const kind = { kpi: 'single number', table: 'table', stacked_bar: 'stacked bar chart', heatmap: 'grid', pie: 'pie chart', donut: 'donut chart' }[s.type as string] ?? `${s.type} chart`;
  const article = /^[aeiou]/.test(kind) ? 'An' : 'A';
  return `${article} ${kind} of ${s.percent ? 'the share of the ' : ''}${measure}${s.x ? ` by ${s.x}` : ''}${s.series ? `, split by ${s.series}` : ''}.`;
}

/** Where call logs (and saved explanations) go. Tests point this at a temporary folder. */
export const logDir = () => process.env.AI_LOG_DIR || 'logs';

/** A log that can't be written (full disk, read-only folder) must never cost the user their answer. */
export async function log(entry: object) {
  try {
    await mkdir(logDir(), { recursive: true });
    await appendFile(join(logDir(), 'ai_calls.jsonl'), JSON.stringify(entry) + '\n');
  } catch {
    // ignore
  }
}
