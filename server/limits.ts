import type { RequestHandler } from 'express';

/*
 * Keeps a public link from spending the owner's API credits without end: a cap on AI requests per day for
 * everyone together, and a smaller one per visitor. Counts reset at midnight (server time) and when the
 * server restarts. Set AI_DAILY_LIMIT / AI_PER_VISITOR_LIMIT to change them; 0 turns a limit off.
 */

const num = (v: string | undefined, fallback: number) => (v !== undefined && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : fallback);

export function aiLimits(env = process.env, now: () => Date = () => new Date()): RequestHandler {
  const daily = num(env.AI_DAILY_LIMIT, 300);
  const perVisitor = num(env.AI_PER_VISITOR_LIMIT, 40);
  let day = '';
  let total = 0;
  const byVisitor = new Map<string, number>();

  return (req, res, next) => {
    const today = now().toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      total = 0;
      byVisitor.clear();
    }
    const who = req.ip ?? 'unknown';
    const mine = byVisitor.get(who) ?? 0;
    if (daily > 0 && total >= daily) {
      res.status(429).json({ ok: false, reason: 'The AI helper has reached its limit for today. Please try again tomorrow.' });
      return;
    }
    if (perVisitor > 0 && mine >= perVisitor) {
      res.status(429).json({ ok: false, reason: 'You’ve reached today’s limit of AI questions. Please try again tomorrow.' });
      return;
    }
    total++;
    byVisitor.set(who, mine + 1);
    next();
  };
}
