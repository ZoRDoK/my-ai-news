/** Centralised environment reads for the fetchers layer.
 *  Style guide: process.env is accessed only here, so every tunable of the
 *  fetching pipeline has one well-known place. */

import os from 'node:os';
import path from 'node:path';
import '../config/env';

export type RendererBackend = 'agent-browser' | 'camofox';

function positiveNumber(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export const isTestEnv = process.env.NODE_ENV === 'test';

export const fetcherConfig = {
  /** Socket-level timeout for outbound fetches. */
  fetchTimeoutMs: positiveNumber('FETCH_TIMEOUT_SECONDS', 20) * 1000,
  /** X_BROWSER выбирает браузер для X, но сам по себе не включает его. */
  rendererBackend: (process.env.X_BROWSER === 'camofox' ? 'camofox' : 'agent-browser') as RendererBackend,
  /** Бинарник agent-browser CLI (по умолчанию — из PATH; для systemd-сервиса
   *  задайте AGENT_BROWSER_BIN). */
  agentBrowserBin: process.env.AGENT_BROWSER_BIN ?? 'agent-browser',
  /** Bearer для X guest timeline; не задан — ветка пропускается. */
  xGuestBearer: process.env.X_GUEST_BEARER?.trim() || undefined,
  /** Профили и ответы X открываем в браузере только по явному запросу. */
  xProfileEnabled: process.env.X_PROFILE_ENABLED === 'true',
  /** Multiplier on rate-limit pacing gaps; 0 in tests so suites stay fast. */
  gapScale: isTestEnv ? 0 : positiveNumber('RL_GAP_SCALE', 1),
  /** Только Reddit: авторизованный headless-профиль, без автоматического логина. */
  redditBrowserEnabled: process.env.REDDIT_BROWSER_ENABLED === 'true',
  redditBrowserProfile: process.env.REDDIT_BROWSER_PROFILE || path.join(os.homedir(), '.local/share/ai-news/reddit-profile'),
  redditBrowserTimeoutMs: positiveNumber('REDDIT_BROWSER_TIMEOUT_MS', 30_000),
  /** Timeout of a single Reddit OAuth request. */
  redditOAuthTimeoutMs: positiveNumber('REDDIT_OAUTH_TIMEOUT_MS', 15_000),
  /** ID собственного установленного приложения Reddit. Без него OAuth отключён. */
  redditGenericClientId: process.env.REDDIT_OAUTH_GENERIC_CLIENT_ID?.trim() || undefined,
  /** Fetch top_day/top_week when their stored data is older than this. */
  redditTopStaleMinutes: positiveNumber('REDDIT_TOP_STALE_MINUTES', 120),
  /** Hosts serving the anonymous Atom thread feed, tried in this order. Probed
   *  2026-10-25: old.reddit.com redirects the thread feed to /login (lor2) and
   *  oauth.reddit.com answers 403 for the whole comments router, so only the
   *  www host serves comments today. A mirror is one env value away. */
  redditThreadHosts: (process.env.REDDIT_THREAD_HOSTS ?? 'www.reddit.com')
    .split(',')
    .map((host) => host.trim())
    .filter((host) => host.length > 0),
  /** Attempts per thread host before the chain moves on. */
  redditThreadAttempts: Math.floor(positiveNumber('REDDIT_THREAD_ATTEMPTS', 3)),
  /** Total time one summary may spend hunting for a thread. */
  redditThreadDeadlineMs: positiveNumber('REDDIT_THREAD_DEADLINE_SECONDS', 240) * 1000,
  /** Cross-process rate-limit state shared by the API and the worker. */
  rateStateDir: process.env.RATE_STATE_DIR ?? path.join(os.tmpdir(), 'ai-news-rate'),
  /** Last real copy of each loaded Reddit thread. */
  redditThreadCacheDir: process.env.REDDIT_THREAD_CACHE_DIR ?? path.join(os.tmpdir(), 'ai-news-thread-cache'),
  redditThreadCacheTtlMs: isTestEnv ? 0 : positiveNumber('REDDIT_THREAD_CACHE_HOURS', 6) * 3_600_000,
  /** Worker poll loop period. */
  workerPollIntervalMs: positiveNumber('WORKER_POLL_INTERVAL_SECONDS', 30) * 1000,
  /** Max parallel source refreshes in the worker. */
  workerMaxConcurrency: Math.floor(positiveNumber('WORKER_MAX_CONCURRENCY', 3)),
  /** Hard per-source refresh deadline. */
  sourceMaxDurationMs: positiveNumber('SOURCE_MAX_DURATION_SECONDS', 900) * 1000,
  /** Docs page of the OpenCode Go plan (link target of the summary rows). */
  opencodeGoDocsUrl: process.env.OPENCODE_GO_URL ?? 'https://opencode.ai/docs/console/go/',
  /** Official model catalog JSON: ids, prices, per-plan monthly usage. */
  opencodeGoModelsUrl: process.env.OPENCODE_GO_MODELS_URL ?? 'https://opencode.ai/inference/go/v1/models',
  /** Console page with the Go/Go Plus allowance table (est. requests per 5 h). */
  opencodeGoConsoleUrl: process.env.OPENCODE_GO_CONSOLE_URL ?? 'https://opencode.ai/console/go',
  /** OpenCode-wide usage averages; source of the optional cost/session. */
  opencodeDataUrl: process.env.OPENCODE_DATA_URL ?? 'https://opencode.ai/data',
  // ---- On-demand Russian summaries (dashboard "резюме" on item expand) ----
  /** Pi agent dir: models.json, auth.json and provider caches live here; the
   *  summary target (provider/model/reasoning) is chosen in the dashboard
   *  settings and stored in app_settings. Both paths are opt-in: unset (or
   *  blank) means no Pi files are read and no default home profile is used. */
  piDir: process.env.PI_DIR?.trim() || undefined,
  piAuthFile: process.env.PI_AUTH_FILE?.trim() || undefined,
  /** Дефолт выбора резюме, пока в app_settings нет сохранённого: провайдер и
   *  модель задаются парой, иначе выбор не задан (фиксированного фолбэка нет).
   *  Пустые значения — не заданы. */
  summaryDefaults: {
    provider: process.env.SUMMARY_PROVIDER?.trim() || undefined,
    model: process.env.SUMMARY_MODEL?.trim() || undefined,
    reasoningLevel: process.env.SUMMARY_REASONING_LEVEL?.trim() || undefined,
  },
} as const;
