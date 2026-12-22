import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { appConfig } from '../config/app';
import { createLogger } from '../logger';
import { dashboardRoute } from './routes/dashboard';
import { freeModelsRoute } from './routes/freeModels';
import { opencodeGoRoute } from './routes/opencode-go';
import { sourcesRoute } from './routes/sources';
import { summariesRoute } from './routes/summaries';
import { settingsRoute } from './routes/settings';

const logger = createLogger('api');

export const app = new Hono();

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

/** Same-origin and the Vite dev proxy (browser sees its request as
 *  same-origin) are allowed; a foreign Origin is rejected. Requests without
 *  Origin are local non-browser clients. */
export function isAllowedMutationOrigin(
  origin: string | undefined,
  requestUrl: string,
  fetchSite: string | undefined,
): boolean {
  if (!origin) return true;
  const originUrl = normalizeOrigin(origin);
  if (!originUrl) return false;
  if (fetchSite === 'same-origin') return true;
  return originUrl === normalizeOrigin(requestUrl);
}

app.use('/api/*', async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (
    MUTATION_METHODS.has(method) &&
    !isAllowedMutationOrigin(c.req.header('origin'), c.req.url, c.req.header('sec-fetch-site'))
  ) {
    logger.warn({ method, path: c.req.path }, 'blocked cross-origin mutation');
    return c.json({ error: 'cross-origin mutation blocked' }, 403);
  }
  await next();
});

// Hono's built-in handler logs the raw error without the request that caused
// it; log method/path here so a 500 in the journal says which route failed.
app.onError((err, c) => {
  logger.error({ err, method: c.req.method, path: c.req.path }, 'unhandled request error');
  return c.text('Internal Server Error', 500);
});

app.get('/api/health', (c) => c.json({ ok: true }));
app.route('/api/dashboard', dashboardRoute);
app.route('/api/sources', sourcesRoute);
app.route('/api/opencode-go', opencodeGoRoute);
app.route('/api/openrouter-free', freeModelsRoute);
app.route('/api/summaries', summariesRoute);
app.route('/api/settings', settingsRoute);

app.use('*', serveStatic({ root: './dist' }));
app.get('*', serveStatic({ root: './dist', path: 'index.html' }));

// 3002 matches .env.example, README and the vite dev proxy (vite.config.ts).
// Falling back to 3000 would leave the dev frontend unable to reach the API
// when API_PORT is unset.
const server = serve(
  { fetch: app.fetch, hostname: appConfig.apiHost, port: appConfig.apiPort },
  () => {
    logger.info(`API listening on http://${appConfig.apiHost}:${appConfig.apiPort}`);
  },
);

// EADDRINUSE/EACCES and friends are fatal: log the reason and exit non-zero so
// systemd restarts the unit instead of leaving a half-alive API behind.
server.on('error', (err) => {
  logger.error({ err }, 'API server error; exiting');
  process.exit(1);
});
