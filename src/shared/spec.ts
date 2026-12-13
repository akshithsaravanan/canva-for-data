import { z } from 'zod';
import { clip, ProfileSchema } from './explain';

/**
 * The contract between the AI, the query engine and the charts.
 * Claude writes a ChartSpec; code checks it and computes every number.
 */

export const FilterSchema = z.object({
  field: z.string().describe('Exact column name.'),
  op: z.enum(['eq', 'neq', 'in', 'gt', 'lt', 'between', 'contains', 'is_blank', 'not_blank']),
  value: z
    .union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))])
    .optional()
    .describe('One value for eq/neq/gt/lt/contains, a list for in, [low, high] for between, nothing for is_blank/not_blank.'),
});
export type Filter = z.infer<typeof FilterSchema>;
/** A filter from the page's filter bar, added to every chart. */
export type PageFilter = Filter & { source: 'page' };

export const CHART_TYPES = ['kpi', 'bar', 'stacked_bar', 'line', 'area', 'pie', 'donut', 'scatter', 'histogram', 'heatmap', 'table'] as const;

export const ChartSpecSchema = z.object({
  type: z
    .enum(CHART_TYPES)
    .describe(
      [
        'kpi = one big number (no x).',
        'bar = compare groups of x (add series for side-by-side bars).',
        'stacked_bar = groups of x split by series, stacked (series required).',
        'line = change over an ordered x like Year; area = the same, filled, for one series.',
        'pie / donut = share of a whole, 6 slices at most (count, count_distinct or sum).',
        'scatter = how two number columns relate: x and y are both number columns, one dot per row; series colours the dots.',
        'histogram = how one number column is spread out: put it in y; no x.',
        'heatmap = a grid of x by series, coloured by the value (both required).',
        'table = a list.',
      ].join(' '),
    ),
  title: z.string().describe('Short plain title.'),
  x: z.string().optional().describe('Group by this column (scatter: the number column across the bottom).'),
  series: z.string().optional().describe('Optional second grouping (split by).'),
  y: z.string().optional().describe('Number column to add up/average (histogram: the column to spread out; scatter: the number column up the side). Leave out when counting rows.'),
  agg: z.enum(['count', 'count_distinct', 'sum', 'avg', 'median', 'min', 'max']),
  percent: z.boolean().optional().describe('Show each group as a percentage of the total (with series: of its x group). Only with count, count_distinct or sum.'),
  filters: z.array(FilterSchema),
  sort: z.object({ by: z.enum(['x', 'value']), dir: z.enum(['asc', 'desc']) }).optional(),
  limit: z.number().optional().describe('Keep only the top N groups (with sort dir asc: the bottom N).'),
  show: z
    .array(z.union([z.string(), z.number()]))
    .optional()
    .describe(
      'Draw only these values of series (or of x when there is no series). Unlike a filter, everything is still counted first, so percents stay of the real whole. Use it for "only the women\'s line", "hide the men".',
    ),
});
export type ChartSpec = z.infer<typeof ChartSpecSchema>;

/** What Claude returns for one chat message. Exactly one kind. */
export const AiAnswerSchema = z.object({
  kind: z
    .enum(['chart', 'answer', 'story', 'clarify', 'cannot'])
    .describe(
      'chart = needs numbers worked out from the rows; answer = a plain reply that needs no new numbers; story = key takeaways told as a short story, each with a chart.',
    ),
  headline: z.string().optional().describe('kind=story only: one sentence, the big picture.'),
  points: z
    .array(
      z.object({
        text: z.string().describe('One plain sentence. Quote numbers only from Facts or Charts on screen.'),
        spec: ChartSpecSchema.optional().describe('A chart that shows this point.'),
      }),
    )
    .max(5)
    .optional()
    .describe('kind=story only: 3 to 5 takeaways, most important first.'),
  spec: ChartSpecSchema.optional().describe('kind=chart only.'),
  summary: z
    .string()
    .optional()
    .describe(
      'kind=chart only: one or two plain sentences that answer the question. Never type a number you worked out; write a placeholder and the app fills it in: {value} the single number (kpi); {top} and {top_value} the largest group and its value; {second} and {second_value} the runner-up; {lowest} and {lowest_value} the smallest group; {total} all groups added up; {top_share} the largest group as a percent of the total; {groups} how many groups are shown.',
    ),
  caveat: z
    .string()
    .optional()
    .describe('kind=chart only, optional: one sentence about an assumption in this data that changes how to read the answer.'),
  text: z.string().optional().describe('kind=answer only: a plain, friendly reply in 1 to 4 short sentences.'),
  question: z.string().optional().describe('kind=clarify only: one question back to the user.'),
  options: z.array(z.string()).max(4).optional().describe('kind=clarify only: up to 4 short answers the user can pick.'),
  message: z.string().optional().describe('kind=cannot only: one sentence saying why this data cannot answer it.'),
  suggestions: z
    .array(z.string())
    .max(4)
    .optional()
    .describe('kind=cannot or answer: 2-4 short requests this data can answer, written as the user would type them, to keep going.'),
});
export type AiAnswer = z.infer<typeof AiAnswerSchema>;

/*
 * Context the browser sends along (chat turns, notes, charts, facts) is trimmed to size rather than refused:
 * one long pasted message or long answer must not break every later question in the chat.
 */
const text = (n: number) => z.string().transform((s) => clip(s, n));

export const TurnSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: text(2000),
  /** Only on the latest assistant chart turn, so follow-ups ("now by team") can edit it. A malformed one is left out. */
  spec: ChartSpecSchema.optional().catch(undefined),
});
export type Turn = z.infer<typeof TurnSchema>;

/** The longest question the server takes. Longer ones get a plain reason back. */
export const MESSAGE_MAX = 4000;

/** POST /api/ai/chart */
export const ChartRequestSchema = z.object({
  message: z.string().trim().min(1).max(MESSAGE_MAX),
  profile: ProfileSchema,
  /** Plain sentences about what cleaning did (hidden columns, joins, emptied placeholders). */
  cleaningNotes: z.array(text(600)).transform((a) => a.slice(0, 40)),
  /** The latest turns are the ones that matter. */
  history: z.array(TurnSchema).transform((a) => a.slice(-6)),
  /** Pinned charts and the latest chat chart, with the numbers code computed for them. */
  charts: z
    .array(text(2000))
    .transform((a) => a.slice(0, 12))
    .optional(),
  /** A fact sheet about the whole table, worked out by code; sent for takeaway and story questions. */
  facts: z
    .array(text(400))
    .transform((a) => a.slice(0, 30))
    .optional(),
});
export type ChartRequest = z.infer<typeof ChartRequestSchema>;
export type ChartReply = { ok: true; answer: AiAnswer } | { ok: false; reason: string };

/* ---------- what the engine returns (computed in the browser worker) ---------- */

export interface ResultRow {
  x?: string | number | null;
  series?: string | null;
  value: number | null;
}

export interface TraceStep {
  step: 'source' | 'clean' | 'filter' | 'group' | 'aggregate' | 'sort' | 'limit' | 'chart';
  label: string;
  rows: number;
}

export interface ExplainLine {
  kind: 'source' | 'step' | 'assumption' | 'ignored' | 'result' | 'note';
  text: string;
  rows?: number;
  /** A cleaning fix this line depends on; the UI links to it on the Clean page. */
  fixId?: string;
}

export interface QueryResult {
  /** The spec after checking and repair. */
  spec: ChartSpec;
  /** Plain sentences about anything repaired or dropped. */
  warnings: string[];
  rows: ResultRow[];
  trace: TraceStep[];
  lines: ExplainLine[];
  /** Columns the chart needs that are no longer in the data. When set, rows is empty. */
  missing?: string[];
}

export type ThemeName = 'default' | 'warm' | 'cool';
