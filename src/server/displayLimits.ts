/** Лимит вывода материалов в списках дашборда: общий default и
 *  переопределения по sourceKey. Хранится в app_settings строкой
 *  'feedDisplayLimits'. Влияет только на показ (GET /api/dashboard): сбор,
 *  хранение и source_configs.limit не затрагиваются. Отсутствующая строка —
 *  не ошибка: используются дефолты, и ничего не пишется, чтобы пользовательские
 *  значения не перезатирались при запусках. */

import { eq } from 'drizzle-orm';
import { db } from '../db/client';
import { appSettings } from '../db/schema';

export interface FeedDisplayLimits {
  default: number;
  overrides: Record<string, number>;
}

export const FEED_DISPLAY_LIMITS_KEY = 'feedDisplayLimits';

/** Общий лимит показа для всех списков (Reddit, X, GitHub Trending). */
export const DEFAULT_FEED_DISPLAY_LIMIT = 5;

export const MIN_FEED_DISPLAY_LIMIT = 1;
export const MAX_FEED_DISPLAY_LIMIT = 50;

/** Чистый разбор тела PATCH (и значения из БД): default и каждое
 *  переопределение — целое 1..50. Ключи источников не сверяются со списком:
 *  источник может быть переименованием или появиться позже. */
export function parseFeedDisplayLimits(body: unknown): FeedDisplayLimits | null {
  const candidate = body as { default?: unknown; overrides?: unknown } | null;
  if (candidate === null || typeof candidate !== 'object') return null;
  if (!Number.isInteger(candidate.default)) return null;

  const def = candidate.default as number;
  if (def < MIN_FEED_DISPLAY_LIMIT || def > MAX_FEED_DISPLAY_LIMIT) return null;
  if (candidate.overrides === null || typeof candidate.overrides !== 'object' || Array.isArray(candidate.overrides)) {
    return null;
  }

  const overrides: Record<string, number> = {};
  for (const [sourceKey, value] of Object.entries(candidate.overrides)) {
    if (sourceKey.length === 0) return null;
    if (!Number.isInteger(value) || (value as number) < MIN_FEED_DISPLAY_LIMIT || (value as number) > MAX_FEED_DISPLAY_LIMIT) {
      return null;
    }
    overrides[sourceKey] = value as number;
  }
  return { default: def, overrides };
}

/** Лимит источника: переопределение или общий default. */
export function effectiveFeedDisplayLimit(limits: FeedDisplayLimits, sourceKey: string): number {
  return limits.overrides[sourceKey] ?? limits.default;
}

/** Сохранённые лимиты; битая или отсутствующая строка → дефолты (без записи). */
export async function getFeedDisplayLimits(): Promise<FeedDisplayLimits> {
  const [row] = await db
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, FEED_DISPLAY_LIMITS_KEY))
    .limit(1);

  return parseFeedDisplayLimits(row?.value) ?? { default: DEFAULT_FEED_DISPLAY_LIMIT, overrides: {} };
}

export async function saveFeedDisplayLimits(limits: FeedDisplayLimits): Promise<void> {
  const now = new Date();
  const value = limits as unknown as Record<string, unknown>;
  await db
    .insert(appSettings)
    .values({ key: FEED_DISPLAY_LIMITS_KEY, value, updatedAt: now })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: now } });
}
