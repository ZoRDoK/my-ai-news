import { and, asc, desc, eq, getTableColumns, inArray, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { db } from '../../db/client';
import {
  feedItems, itemSummaries, models, opencodeGoModels, sourceConfigs, sourceRefreshState,
  type FeedItem, type ItemSummary, type SourceConfig,
} from '../../db/schema';
import { classifyFreeModel, compareFreeModels, type FreeModelCategory, type FreeModelScanState } from '../../fetchers/freeModels';
import { loadFreeModelScanState } from '../../fetchers/freeModelScanState';
import { effectiveFeedDisplayLimit, getFeedDisplayLimits } from '../displayLimits';
import { getFreeModelVisibility, isFreeModelEnabled, type FreeModelVisibility } from '../freeModelVisibility';

export const dashboardRoute = new Hono();

const REDDIT_MODES = ['new', 'top_day', 'top_week'] as const;
type RedditMode = (typeof REDDIT_MODES)[number];
type DashboardItem = Pick<FeedItem, 'id' | 'externalId' | 'title' | 'body' | 'url' | 'score' | 'commentsCount' | 'viewed'> & {
  publishedAt: string | null;
};
type ItemsByMode = Record<RedditMode, DashboardItem[]>;

export function iso(value: Date | null) {
  return value ? value.toISOString() : null;
}

type RefreshState = Pick<typeof sourceRefreshState.$inferSelect, 'lastSuccessAt' | 'lastError'>;
type DashboardSource = SourceConfig & RefreshState;
const EMPTY_SECTION = { sourceKey: null, lastUpdatedAt: null, lastError: null, items: [] };

function sectionInfo({ sourceKey, lastSuccessAt, lastError }: DashboardSource) {
  return { sourceKey, lastUpdatedAt: iso(lastSuccessAt), lastError, lastSuccessAt };
}

/** Модель «исчезла», если последний успешный рефреш её источника её не
 *  содержал: upsert проставляет lastSeenAt моментом рефреша, поэтому
 *  отставание lastSeenAt от lastSuccessAt больше окна = модели нет на
 *  странице. Окно не даёт зачеркнуть весь каталог, когда источник лежит
 *  в backoff и его lastSuccessAt заморожен. */
const MISSING_SLACK_MS = 30 * 60_000;

function isMissingRow(lastSeenAt: Date, lastSuccessAt: Date | null): boolean {
  if (!lastSuccessAt) return false;
  return lastSuccessAt.getTime() - lastSeenAt.getTime() > MISSING_SLACK_MS;
}

/** У поста своя строка в каждом режиме Reddit, но готовое резюме общее. */
export function effectiveViewed(viewed: boolean, summaryStatus: ItemSummary['status'] | null): boolean {
  return viewed || summaryStatus === 'ready';
}

/** Уникальный ключ резюме не размножает строки ленты. Из архива нужен лишь статус. */
async function readFeed(sourceId: number, limit: number, order: SQL[], mode?: RedditMode): Promise<DashboardItem[]> {
  const rows = await db
    .select({
      id: feedItems.id,
      externalId: feedItems.externalId,
      title: feedItems.title,
      body: feedItems.body,
      url: feedItems.url,
      score: feedItems.score,
      commentsCount: feedItems.commentsCount,
      viewed: feedItems.viewed,
      publishedAt: feedItems.publishedAt,
      summaryStatus: itemSummaries.status,
    })
    .from(feedItems)
    .leftJoin(itemSummaries, and(
      eq(itemSummaries.sourceType, feedItems.sourceType),
      eq(itemSummaries.externalId, feedItems.externalId),
    ))
    .where(and(eq(feedItems.sourceConfigId, sourceId), mode && eq(feedItems.mode, mode)))
    .orderBy(...order)
    .limit(limit);

  return rows.map(({ summaryStatus, ...item }) => ({
    ...item,
    viewed: effectiveViewed(item.viewed, summaryStatus),
    publishedAt: iso(item.publishedAt),
  }));
}

/** Сколько строк одного режима Reddit показывать: лимит вывода из настроек,
 *  а не source.limit (тот управляет сбором и хранением). */
async function feedByModes(sourceId: number, displayLimit: number): Promise<ItemsByMode> {
  const result = {} as ItemsByMode;

  for (const mode of REDDIT_MODES) {
    // Break equal scores by each post's position in the Reddit listing.
    const order = mode === 'new'
      ? [asc(feedItems.sortOrder)]
      : [desc(feedItems.score), asc(feedItems.sortOrder)];
    result[mode] = await readFeed(sourceId, displayLimit, order, mode);
  }

  return result;
}

/** Обе подборки строятся из одного каталога. Лимит относится только к новым моделям. */
async function openrouterSections(source: DashboardSource | undefined) {
  if (!source) return { openrouter: EMPTY_SECTION, openrouterFree: EMPTY_SECTION };

  const [rows, scanState, visibility] = await Promise.all([
    db.select().from(models).where(eq(models.provider, 'openrouter'))
      .orderBy(desc(models.createdAtSource), asc(models.sortOrder)),
    loadFreeModelScanState(),
    getFreeModelVisibility(),
  ]);
  const { lastSuccessAt, ...info } = sectionInfo(source);
  const latest = rows.slice(0, source.limit).map((model) => ({
    id: model.id,
    externalId: model.externalId,
    name: model.name,
    url: model.url,
    description: model.description,
    contextLength: model.contextLength,
    inputCostPerMillion: model.inputCostPerMillion,
    createdAtSource: iso(model.createdAtSource),
  }));
  const free = mapFreeModelRows({ rows, scanState, visibility, lastSuccessAt });

  return {
    openrouter: { ...info, lastSuccessAt, items: latest },
    openrouterFree: { ...info, items: free },
  };
}

export function mapOpencodeGoModel(model: typeof opencodeGoModels.$inferSelect) {
  return {
    id: model.id,
    externalId: model.externalId,
    name: model.name,
    url: model.url,
    monthlyLimitUsd: model.monthlyLimitUsd,
    monthlyLimitOriginalUsd: model.monthlyLimitOriginalUsd,
    monthlyLimitNote: model.monthlyLimitNote,
    outputPrices: model.outputPrices,
    requestsPer5h: model.requestsPer5h,
    requestsPer5hOriginal: model.requestsPer5hOriginal,
    costPerSession: model.costPerSession,
    dataChangedAt: iso(model.dataChangedAt),
    dataChangeNote: model.dataChangeNote,
    lastSeenAt: iso(model.lastSeenAt),
    visible: model.visible,
    sortOrder: model.sortOrder,
  };
}

/** All Go models, hidden ones included: the compact settings panel toggles
 *  visibility against PATCH /api/opencode-go/models/:externalId, so it needs
 *  the full list in the same payload as the summary. */
async function opencodeGoSection(source: DashboardSource | undefined) {
  if (!source) return EMPTY_SECTION;

  const { lastSuccessAt, ...info } = sectionInfo(source);
  const rows = await db.select().from(opencodeGoModels).orderBy(asc(opencodeGoModels.sortOrder));
  return {
    ...info,
    items: rows.map((row) => ({
      ...mapOpencodeGoModel(row),
      missing: isMissingRow(row.lastSeenAt, lastSuccessAt),
    })),
  };
}

export type FreeModelItem = {
  id: number;
  externalId: string;
  name: string;
  url: string;
  category: FreeModelCategory;
  inputCostPerMillion: number | null;
  contextLength: number | null;
  createdAtSource: string | null;
  firstSeenAt: string | null;
  /** Момент подтверждённого перехода «платная → 0»; отдаётся только для
   *  temporary-free, у остальных всегда null. */
  freeSince: string | null;
  enabled: boolean;
  missing: boolean;
};

export type FreeModelRowsInput = {
  rows: (typeof models.$inferSelect)[];
  scanState: FreeModelScanState;
  visibility: FreeModelVisibility;
  lastSuccessAt: Date | null;
};

/** Чистый маппинг каталога в подборку «фри и почти фри»: категория по цене,
 *  freeSince только у временно бесплатных, enabled из настроек, missing по
 *  свежести источника. Фильтрация (выключенные/исчезнувшие) — на клиенте,
 *  чекбоксы настроек видят все строки. */
export function mapFreeModelRows({ rows, scanState, visibility, lastSuccessAt }: FreeModelRowsInput): FreeModelItem[] {
  return rows
    .flatMap((row): FreeModelItem[] => {
      const category = classifyFreeModel(row);
      if (!category || scanState.textInputs?.[row.externalId] !== true) return [];
      return [{
        id: row.id,
        externalId: row.externalId,
        name: row.name,
        url: row.url,
        category,
        inputCostPerMillion: row.inputCostPerMillion,
        contextLength: row.contextLength,
        createdAtSource: iso(row.createdAtSource),
        firstSeenAt: iso(row.firstSeenAt),
        freeSince: category === 'temporary-free' ? scanState.freeSince[row.externalId] ?? null : null,
        enabled: isFreeModelEnabled(visibility, row.externalId),
        missing: isMissingRow(row.lastSeenAt, lastSuccessAt),
      }];
    })
    .sort(compareFreeModels);
}

async function xSection(source: DashboardSource, displayLimit: number) {
  // Сначала берём до 50 кандидатов, затем исключаем ретвиты и ответы.
  const order = [asc(feedItems.sortOrder), desc(feedItems.publishedAt)];
  const candidates = await readFeed(source.id, 50, order);
  const items = candidates
    .filter((item) => !item.title.startsWith('RT ') && !item.title.startsWith('R to '))
    .slice(0, displayLimit);

  return { ...sectionInfo(source), items };
}

async function githubTrendsSection(source: DashboardSource, displayLimit: number) {
  const order = [desc(feedItems.commentsCount), desc(feedItems.score)];
  const items = await readFeed(source.id, displayLimit, order);
  return { ...sectionInfo(source), items };
}

type Alert = {
  sourceKey: string;
  label: string;
  ageMinutes: number | null;
  detail: string;
};

/** Compress a raw worker error into a short human-readable status line. */
function shortError(error: string): string {
  const e = error.toLowerCase();
  if (e.includes('not yet whitelisted') || e.includes('reader ua not whitelisted')) return 'RSS заблокирован';
  if (e.includes('429')) return 'лимит запросов';
  if (e.includes('403')) return 'доступ запрещён';
  if (e.endsWith('failed: 404')) return 'лента не найдена (404)';
  if (e.includes('timed out') || e.includes('timeout')) return 'таймаут';
  return error.length > 80 ? `${error.slice(0, 80)}…` : error;
}

function sourceLabel(source: { name: string; subreddit: string | null }): string {
  return source.subreddit ? `r/${source.subreddit}` : source.name;
}

/** Most-stale first, including feeds repeatedly deferred without an error. */
export function collectAlerts(
  sources: (Pick<SourceConfig, 'sourceKey' | 'name' | 'subreddit' | 'refreshIntervalMinutes' | 'createdAt'> & RefreshState)[],
  now = Date.now(),
): Alert[] {
  const alerts: Alert[] = [];
  for (const source of sources) {
    const { lastSuccessAt, lastError } = source;
    const ageMs = now - (lastSuccessAt ?? source.createdAt).getTime();
    const thresholdMs = Math.max(source.refreshIntervalMinutes * 2, 30) * 60_000;
    if (ageMs < thresholdMs && (lastSuccessAt || !lastError)) continue;
    alerts.push({
      sourceKey: source.sourceKey,
      label: sourceLabel(source),
      ageMinutes: lastSuccessAt ? Math.floor(ageMs / 60_000) : null,
      detail: lastError ? shortError(lastError) : 'нет свежих обновлений',
    });
  }
  alerts.sort((a, b) => (b.ageMinutes ?? Infinity) - (a.ageMinutes ?? Infinity));
  return alerts;
}

dashboardRoute.get('/', async (c) => {
  const displayLimits = await getFeedDisplayLimits();
  const limitFor = (sourceKey: string) => effectiveFeedDisplayLimit(displayLimits, sourceKey);
  const sources = await db
    .select({
      ...getTableColumns(sourceConfigs),
      lastSuccessAt: sourceRefreshState.lastSuccessAt,
      lastError: sourceRefreshState.lastError,
    })
    .from(sourceConfigs)
    .leftJoin(sourceRefreshState, eq(sourceRefreshState.sourceConfigId, sourceConfigs.id))
    .where(eq(sourceConfigs.enabled, true))
    .orderBy(asc(sourceConfigs.id));
  const alerts = collectAlerts(sources);

  // Reddit blocks render in user-controlled order: the ↓ button swaps a
  // source with its neighbour via source_configs.sort_order (default 0 for
  // every synced row, so (sort_order, id) equals the definition order).
  const redditSources = sources
    .filter((s) => s.type === 'reddit')
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
  const reddit = await Promise.all(
    redditSources.map(async (source) => {
      const itemsByMode = await feedByModes(source.id, limitFor(source.sourceKey));
      return {
        ...sectionInfo(source),
        name: source.name,
        subreddit: source.subreddit ?? source.name,
        limit: source.limit,
        itemsByMode,
      };
    }),
  );

  const { openrouter, openrouterFree } = await openrouterSections(sources.find((s) => s.type === 'openrouter'));
  const opencodeGo = await opencodeGoSection(sources.find((s) => s.type === 'opencode_go'));

  const xSources = sources.filter((s) => s.type === 'x_rss');
  const x = await Promise.all(xSources.map((source) => xSection(source, limitFor(source.sourceKey))));

  const githubTrendsSource = sources.find((s) => s.type === 'github_trends');
  const github = githubTrendsSource
    ? await githubTrendsSection(githubTrendsSource, limitFor(githubTrendsSource.sourceKey))
    : EMPTY_SECTION;

  return c.json({
    reddit,
    openrouter,
    openrouterFree,
    opencodeGo,
    x,
    github,
    alerts,
  });
});

/** Отметить конкретные строки просмотренными. Вызывается только фронтендом
 *  при раскрытии превью — «прочитать всё» в UI больше нет. */
dashboardRoute.post('/viewed', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const ids: number[] = Array.isArray(body?.ids)
    ? body.ids.filter((id: unknown): id is number => typeof id === 'number' && Number.isInteger(id))
    : [];
  if (ids.length === 0) return c.json({ ok: false, error: 'ids required' }, 400);

  await db
    .update(feedItems)
    .set({ viewed: true })
    .where(inArray(feedItems.id, ids));
  return c.json({ ok: true });
});
