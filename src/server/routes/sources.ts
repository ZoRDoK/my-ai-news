import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { db } from '../../db/client';
import { sourceConfigs, sourceRefreshState } from '../../db/schema';
import { HOST_RULES } from '../../fetchers/rateLimit';
import { fetcherConfig } from '../../fetchers/config';
import { sourceDefinitions } from '../../config/sources';
import { iso } from './dashboard';

export const sourcesRoute = new Hono();

/** Read-mode documentation of how each source type is refreshed under the
 *  hood. Kept next to the data it describes so the settings page stays in
 *  sync with the pipeline by construction. */
const PROCESS_BY_TYPE: Record<string, string> = {
  reddit:
    '«Новые» — через Arctic Shift каждый цикл. Топ за сутки и за неделю — со страниц Reddit через авторизованный браузер, ' +
    'если сохранённая выдача режима старше REDDIT_TOP_STALE_MINUTES (по умолчанию 120 мин). ' +
    'Все запросы к www.reddit.com сериализованы одним окном (65 c между запросами), 429/403 не ретраятся сразу — уходят в backoff, чтобы не усугублять бан.',
  openrouter:
    'GET https://openrouter.ai/api/v1/models (JSON, без ключа). Фильтруются только текстовые модели, сортировка по дате создания (новые сверху), ' +
    'цена нормализуется к «за 1M input-токенов». Таблица models апсертится по (provider, externalId). ' +
    'Отдельно ведётся подборка «фри и почти фри»: постоянные free-варианты (:free), модели с нулевой ценой без суффикса (временное промо) ' +
    'и вход дешевле $0.001 за 1M токенов. Переход «цена была > 0 → стала 0» каталог не отдаёт, поэтому сканер сравнивает цену до upsert ' +
    'и пишет момент перехода в app_settings (freeModelScanState); модель, впервые увиденная бесплатной, переходом не считается. ' +
    'Видимость каждой модели в подборке хранится в app_settings (freeModelVisibility) и не перезатирается обновлениями.',
  opencode_go:
    'Публичный каталог https://opencode.ai/inference/go/v1/models отдаёт список моделей, цены output и месячные лимиты базового плана Go. Ключ не нужен. ' +
    'Из https://opencode.ai/console/go берутся оценка запросов за 5 часов и пометка Unlimited, только если месячные лимиты совпадают. ' +
    'Из https://opencode.ai/data берётся средняя стоимость сессии, если она опубликована. Данные объединяются по ID модели. ' +
    'При ошибке загрузки или разбора сохраняются прежние данные. Новые модели и изменения подсвечиваются. Исчезнувшие остаются в архиве, а сохранённая видимость моделей не сбрасывается.',
  x_rss:
    'Сначала читается отрендеренный профиль X, если этот путь включён. Если он не даёт свежих постов, проверяется гостевой таймлайн GraphQL (UserByScreenName → UserTweets; длинные посты из note_tweet). ' +
    'Если и гостевой таймлайн пуст, недоступен или старее сохранённых данных — RSS-фолбэк: ' +
    'настроенный URL → shitter.thepixora.com → nitter.jaydenha.uk (сначала /user/rss, затем /search/rss того же хоста: у отдельных аккаунтов per-user кэш отдаёт пустой 200) → старые rss.xcancel.com/search/rss, rss.xcancel.com/<user>/rss и nitter.vern.cc. ' +
    'XCancel приостановлен (451), у vern истёк сертификат, kareem отдаёт 502 с 30.09.2026; они оставлены в конце на случай восстановления. ' +
    'У каждого хоста свой кулдаун. При открытом breaker проверяется та же цепочка по одному запросу; устаревшие ленты не затирают свежие данные.',
  github_trends:
    'Скрейп github.com/trending (cheerio): репозиторий, описание, звёзды/форки «сегодня». score = звёзды, commentsCount = форки. Порядок — как на странице.',
};

/** Allowed refresh-interval range a user may set from the UI: 5 minutes …
 *  one week. Anything outside is a client mistake, not a tuning request. */
export const INTERVAL_MIN_MINUTES = 5;
export const INTERVAL_MAX_MINUTES = 10_080;

export type SourcePatch =
  | { ok: true; enabled?: boolean; refreshIntervalMinutes?: number | null }
  | { ok: false; error: string };

/** Parses and validates a PATCH body. Both fields are optional, at least one
 *  is required:
 *  - `enabled: boolean` — источник обновляется и показывается (true) либо
 *    остаётся архивом в БД без обновления и без показа (false);
 *  - `refreshIntervalMinutes: number | null` — период обновления; null
 *    означает сброс к дефолту из конфигурации. */
export function parseSourcePatchPayload(body: unknown): SourcePatch {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const { enabled, refreshIntervalMinutes } = body as Record<string, unknown>;
  const patch: { enabled?: boolean; refreshIntervalMinutes?: number | null } = {};

  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' };
    patch.enabled = enabled;
  }

  if (refreshIntervalMinutes !== undefined) {
    if (refreshIntervalMinutes === null) {
      patch.refreshIntervalMinutes = null;
    } else if (typeof refreshIntervalMinutes !== 'number' || !Number.isInteger(refreshIntervalMinutes)) {
      return { ok: false, error: 'refreshIntervalMinutes must be an integer number of minutes or null' };
    } else if (refreshIntervalMinutes < INTERVAL_MIN_MINUTES || refreshIntervalMinutes > INTERVAL_MAX_MINUTES) {
      return { ok: false, error: `refreshIntervalMinutes must be between ${INTERVAL_MIN_MINUTES} and ${INTERVAL_MAX_MINUTES}` };
    } else {
      patch.refreshIntervalMinutes = refreshIntervalMinutes;
    }
  }

  if (patch.enabled === undefined && patch.refreshIntervalMinutes === undefined) {
    return { ok: false, error: 'nothing to update: pass enabled and/or refreshIntervalMinutes' };
  }
  return { ok: true, ...patch };
}

const DEFAULT_INTERVALS = new Map(sourceDefinitions.map((s) => [s.sourceKey, s.refreshIntervalMinutes]));

sourcesRoute.get('/', async (c) => {
  const rows = await db
    .select({
      sourceKey: sourceConfigs.sourceKey,
      type: sourceConfigs.type,
      name: sourceConfigs.name,
      url: sourceConfigs.url,
      subreddit: sourceConfigs.subreddit,
      limit: sourceConfigs.limit,
      refreshIntervalMinutes: sourceConfigs.refreshIntervalMinutes,
      refreshIntervalOverridden: sourceConfigs.refreshIntervalOverridden,
      enabled: sourceConfigs.enabled,
      nextRunAt: sourceConfigs.nextRunAt,
      lastAttemptAt: sourceRefreshState.lastAttemptAt,
      lastSuccessAt: sourceRefreshState.lastSuccessAt,
      lastError: sourceRefreshState.lastError,
      lastDurationMs: sourceRefreshState.lastDurationMs,
      failureCount: sourceRefreshState.failureCount,
    })
    .from(sourceConfigs)
    .leftJoin(sourceRefreshState, eq(sourceRefreshState.sourceConfigId, sourceConfigs.id))
    .where(inArray(sourceConfigs.sourceKey, sourceDefinitions.map((source) => source.sourceKey)))
    .orderBy(asc(sourceConfigs.id));

  return c.json({
    sources: rows.map((row) => ({
      ...row,
      defaultRefreshIntervalMinutes: DEFAULT_INTERVALS.get(row.sourceKey) ?? row.refreshIntervalMinutes,
      nextRunAt: iso(row.nextRunAt),
      lastAttemptAt: iso(row.lastAttemptAt),
      lastSuccessAt: iso(row.lastSuccessAt),
      process: PROCESS_BY_TYPE[row.type] ?? '',
    })),
    rateLimit: Object.entries(HOST_RULES).map(([host, rule]) => ({
      host,
      minGapMs: rule.minGapMs,
      blockCooldownMs: rule.blockCooldownMs,
      blockCooldownMaxMs: rule.blockCooldownMaxMs,
      note: rule.note ?? null,
    })),
    worker: {
      pollIntervalSeconds: fetcherConfig.workerPollIntervalMs / 1000,
      maxConcurrency: fetcherConfig.workerMaxConcurrency,
      sourceMaxDurationSeconds: fetcherConfig.sourceMaxDurationMs / 1000,
      redditTopStaleMinutes: fetcherConfig.redditTopStaleMinutes,
      fetchTimeoutSeconds: Math.round(fetcherConfig.fetchTimeoutMs / 1000),
      backoffBaseMinutes: 5,
      backoffCapMinutes: 480,
    },
  });
});

sourcesRoute.patch('/:sourceKey', async (c) => {
  const sourceKey = c.req.param('sourceKey');
  const definition = DEFAULT_INTERVALS.get(sourceKey);
  if (definition === undefined) {
    return c.json({ error: `unknown source: ${sourceKey}` }, 404);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid JSON body' }, 400);
  }

  const parsed = parseSourcePatchPayload(body);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  const now = new Date();
  const updates: {
    updatedAt: Date;
    enabled?: boolean;
    nextRunAt?: Date | null;
    refreshIntervalMinutes?: number;
    refreshIntervalOverridden?: boolean;
  } = { updatedAt: now };

  // null resets to the definition default; otherwise use the given minutes.
  if (parsed.refreshIntervalMinutes !== undefined) {
    const minutes = parsed.refreshIntervalMinutes ?? definition;
    updates.refreshIntervalMinutes = minutes;
    updates.refreshIntervalOverridden = parsed.refreshIntervalMinutes !== null;
    updates.nextRunAt = new Date(now.getTime() + minutes * 60_000);
  }

  if (parsed.enabled !== undefined) {
    updates.enabled = parsed.enabled;
    // Включённый источник становится должным сразу (старый backoff после
    // простоя не должен задерживать первый проход); выключенный — не в
    // расписании, но накопленные элементы остаются в БД как архив.
    updates.nextRunAt = parsed.enabled ? now : null;
  }

  const [updated] = await db
    .update(sourceConfigs)
    .set(updates)
    .where(eq(sourceConfigs.sourceKey, sourceKey))
    .returning({
      sourceKey: sourceConfigs.sourceKey,
      refreshIntervalMinutes: sourceConfigs.refreshIntervalMinutes,
      refreshIntervalOverridden: sourceConfigs.refreshIntervalOverridden,
      enabled: sourceConfigs.enabled,
      nextRunAt: sourceConfigs.nextRunAt,
    });

  if (!updated) return c.json({ error: `source not found in db: ${sourceKey}` }, 404);

  return c.json({ source: { ...updated, nextRunAt: iso(updated.nextRunAt) } });
});

/** POST /api/sources/:sourceKey/move-down|move-up — меняет источник
 *  местами с соседним в его типе (кнопки ↓/↑ у Reddit-источника). Меняем
 *  позиции в списке, а не значения sort_order: у новых строк они все нулевые. */
async function moveSource(c: Context, sourceKey: string, direction: 'down' | 'up') {
  const [target] = await db
    .select({ id: sourceConfigs.id, type: sourceConfigs.type })
    .from(sourceConfigs)
    .where(eq(sourceConfigs.sourceKey, sourceKey));
  if (!target) return c.json({ error: `unknown source: ${sourceKey}` }, 404);

  const peers = await db
    .select({ id: sourceConfigs.id })
    .from(sourceConfigs)
    .where(and(eq(sourceConfigs.type, target.type), eq(sourceConfigs.enabled, true)))
    .orderBy(asc(sourceConfigs.sortOrder), asc(sourceConfigs.id));

  const ids = peers.map((peer) => peer.id);
  const index = ids.indexOf(target.id);
  if (index === -1) return c.json({ error: `source is disabled: ${sourceKey}` }, 404);

  const next = index + (direction === 'down' ? 1 : -1);
  if (next < 0 || next >= ids.length) return c.json({ ok: true, moved: false });
  [ids[index], ids[next]] = [ids[next], ids[index]];

  // PostgreSQL нумерует элементы массива с 1, а sort_order начинается с 0.
  const positions = sql`unnest(${sql.param(ids)}::integer[]) with ordinality as peer(id, position)`;
  await db.update(sourceConfigs)
    .set({ sortOrder: sql`peer.position - 1`, updatedAt: new Date() })
    .from(positions)
    .where(eq(sourceConfigs.id, sql`peer.id`));

  return c.json({ ok: true, moved: true });
}

sourcesRoute.post('/:sourceKey/move-down', (c) => moveSource(c, c.req.param('sourceKey'), 'down'));
sourcesRoute.post('/:sourceKey/move-up', (c) => moveSource(c, c.req.param('sourceKey'), 'up'));
