/*
 * The web server: the two AI routes with their daily limits, a health check, and, in production, the built site.
 */
import express, { type ErrorRequestHandler } from 'express';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { aiLimits } from './limits';
import type { z } from 'zod';
import { explain, type ExplainCreateFn } from './explain';
import { answerChart, type CreateFn } from './chart';
import { ChartRequestSchema, MESSAGE_MAX } from '../src/shared/spec';
import { ProfileSchema } from '../src/shared/explain';

/** Fakes for the two AI calls, so tests never reach the real (paid) API. */
export interface AppDeps {
  chartCreate?: CreateFn;
  explainCreate?: ExplainCreateFn;
}

/** A plain reason for a request the server can't use. */
function chartRequestReason(error: z.ZodError): string {
  const onMessage = error.issues.find((i) => i.path[0] === 'message');
  if (onMessage?.code === 'too_big') return `Your question is too long. Please keep it under ${MESSAGE_MAX.toLocaleString('en-US')} characters.`;
  if (onMessage) return 'Type a question first.';
  if (error.issues.some((i) => i.path[0] === 'profile')) return 'The summary of your data didn’t come through right. Try loading the file again.';
  return 'Your question didn’t come through right. Try reloading the page and asking again.';
}

export function createApp(deps: AppDeps = {}) {
  const app = express();
  // Behind a host's proxy (Render), the visitor's address comes from X-Forwarded-For; needed for per-visitor limits.
  app.set('trust proxy', 1);
  const limit = aiLimits();
  // A very wide file's summary plus pinned charts and facts stays well under this.
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, claude: Boolean(process.env.ANTHROPIC_API_KEY), model: process.env.CLAUDE_MODEL || 'claude-opus-5-5' });
  });

  app.post('/api/explain', limit, async (req, res) => {
    const parsed = ProfileSchema.safeParse(req.body?.profile);
    if (!parsed.success) {
      res.status(400).json({ ok: false, reason: 'The summary of your data didn’t come through right. Try loading the file again.' });
      return;
    }
    res.json(await explain(parsed.data, deps.explainCreate));
  });

  app.post('/api/ai/chart', limit, async (req, res) => {
    const parsed = ChartRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, reason: chartRequestReason(parsed.error) });
      return;
    }
    res.json(await answerChart(parsed.data, deps.chartCreate));
  });

  // In production the same server also serves the built website (npm run build → dist/), so the whole app
  // is one service at one address. In development Vite serves the website instead.
  const site = resolve('dist');
  if (process.env.NODE_ENV === 'production' && existsSync(site)) {
    app.use(express.static(site, { index: 'index.html', maxAge: '1h' }));
    app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(resolve(site, 'index.html')));
  }

  // Anything that goes wrong still answers in plain words, as JSON the app can show (never an HTML error page).
  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    const type = (err as { type?: string })?.type;
    const reason =
      type === 'entity.too.large'
        ? 'This is too much to send at once. Try unpinning some charts or asking a shorter question.'
        : type === 'entity.parse.failed'
          ? 'The request didn’t come through right. Try reloading the page.'
          : 'Something went wrong on the server. Try again.';
    const status = type === 'entity.too.large' ? 413 : type === 'entity.parse.failed' ? 400 : 500;
    if (status === 500) console.error(err);
    if (res.headersSent) return;
    res.status(status).json({ ok: false, reason });
  };
  app.use(onError);
  return app;
}

// Tests build the app with createApp() and never start the real server (or read the real key).
if (!process.env.VITEST) {
  if (existsSync('.env')) process.loadEnvFile('.env');
  // In development not PORT: dev tools often set PORT for the web app, and the API must not take it.
  // In production the host (Render) gives the port in PORT.
  const port = Number(process.env.API_PORT) || (process.env.NODE_ENV === 'production' ? Number(process.env.PORT) : 0) || 3001;
  createApp().listen(port, () => console.log(`API ready on http://localhost:${port}`));
}
