/*
 * POST /api/explain: asks the AI for a plain meaning of each column and a few starter questions, from a summary of
 * the data. Saved to disk by a hash of that summary, so loading the same file again costs nothing.
 */
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkExplanation, ExplanationSchema, type Explanation, type Profile } from '../src/shared/explain';
import { errorReason, hasKey, log, logDir, NOT_SET_UP } from './chart';

const SYSTEM = `You help people who are not technical understand a spreadsheet they just uploaded.
You get a summary of the columns (names, a few common values, counts) and a list of the fixes that were made, which may be empty if the data was used as it is. You never see the rows.

Write the way a friendly coworker talks: short sentences, everyday words. Avoid words like dataset, null, NaN, string, field, schema, record, attribute.

- overview: what this data is about and what one row stands for.
- columns: at most 12, the columns that matter most for understanding this data, most important first. Skip columns that explain themselves (like Name). Each meaning is 8 words or fewer, in words a child would understand, like "The country the athlete played for" or "Gold, silver, bronze, or no medal". No numbers.
- fixNotes: leave empty.
- questions: four short questions a non-technical person could ask about this data, answerable by counting, adding up, averaging or comparing groups, using real column names and values.

Use column names and fix ids exactly as given. Don't write any number that isn't already in the summary.`;

/** Bump when SYSTEM or ExplanationSchema changes, so saved explanations are asked for again once. */
const PROMPT_VERSION = 3;

export type ExplainResult = { ok: true; explanation: Explanation; dropped: number } | { ok: false; reason: string };
/** A saved explanation keeps what the AI wrote, so it is checked again with today's rules when it is used. */
type Saved = ExplainResult & { raw?: Explanation };

export type ExplainCall = { parsed_output?: Explanation | null; stop_reason?: string | null };
export type ExplainCreateFn = (args: { system: string; content: string }) => Promise<ExplainCall>;

const realCreate: ExplainCreateFn = ({ system, content }) =>
  new Anthropic().beta.messages.parse({
    model: process.env.CLAUDE_MODEL || 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: betaZodOutputFormat(ExplanationSchema) },
    system,
    messages: [{ role: 'user', content }],
  }) as Promise<ExplainCall>;

/*
 * Explanations are saved to disk by a hash of the summary, so the same file never costs a second call,
 * even after the server restarts. (Delete logs/explain-cache.json to start fresh.)
 */
const cacheFile = () => join(logDir(), 'explain-cache.json');
let cache: Map<string, Saved> | null = null;

async function loadCache(): Promise<Map<string, Saved>> {
  if (cache) return cache;
  try {
    cache = new Map(Object.entries(JSON.parse(await readFile(cacheFile(), 'utf8')) as Record<string, Saved>));
  } catch {
    cache = new Map();
  }
  return cache;
}

async function saveCache(c: Map<string, Saved>) {
  try {
    await mkdir(logDir(), { recursive: true });
    await writeFile(cacheFile(), JSON.stringify(Object.fromEntries(c)));
  } catch {
    // Not saving only means the next load asks again; the user still gets this explanation.
  }
}

/** The cache key: the prompt version and the summary. Changing either asks again. */
export const explainKey = (profile: Profile) => createHash('sha256').update(`${PROMPT_VERSION}\n${JSON.stringify(profile)}`).digest('hex');

export async function explain(profile: Profile, create: ExplainCreateFn = realCreate): Promise<ExplainResult> {
  if (!hasKey()) return { ok: false, reason: NOT_SET_UP };
  // The prompt version is part of the key: changing what we ask for must not return old saved answers.
  const key = explainKey(profile);
  const saved = await loadCache();
  const hit = saved.get(key);
  if (hit) {
    if (!hit.ok || !hit.raw) return strip(hit);
    return { ok: true, ...checkExplanation(hit.raw, profile) };
  }

  const started = Date.now();
  let result: ExplainResult;
  let raw: unknown = null;
  try {
    const response = await create({ system: SYSTEM, content: `Here is the summary:\n${JSON.stringify(profile)}` });
    raw = response.parsed_output;
    if (response.stop_reason === 'refusal' || !response.parsed_output) {
      result = { ok: false, reason: 'We couldn’t get column explanations this time.' };
    } else {
      result = { ok: true, ...checkExplanation(response.parsed_output, profile) };
    }
  } catch (err) {
    result = { ok: false, reason: errorReason(err) };
    raw = err instanceof Error ? err.message : String(err);
  }

  await log({ at: new Date().toISOString(), route: 'explain', ms: Date.now() - started, ok: result.ok, columns: profile.columns.length, raw });
  if (result.ok) {
    saved.set(key, { ...result, raw: raw as Explanation });
    await saveCache(saved);
  }
  return result;
}

function strip(s: Saved): ExplainResult {
  if (!s.ok) return { ok: false, reason: s.reason };
  return { ok: true, explanation: s.explanation, dropped: s.dropped };
}

/** For tests: forget the in-memory copy so the next call reads the cache file again. */
export function resetExplainCache() {
  cache = null;
}
