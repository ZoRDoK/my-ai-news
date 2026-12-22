/** Выбранная модель саммаризатора: провайдер/модель/уровень Pi. Хранится в
 *  app_settings строкой 'summary'. */

import { eq } from 'drizzle-orm';
import { db } from '../db/client';
import { appSettings } from '../db/schema';
import { fetcherConfig } from '../fetchers/config';
import { resolveSummaryTarget, type SummaryCatalog } from './catalog';
export interface SummarySettings {
  provider: string;
  model: string;
  /** Уровень Pi; null — не отправлять reasoning_effort. */
  reasoningLevel: string | null;
}

export const SETTINGS_KEY = 'summary';

/** Нет выбора по умолчанию: без явных env или сохранённых настроек резюме
 *  недоступны (пустая пара не совпадёт ни с одной моделью каталога). */
const UNSET_SUMMARY_SETTINGS: SummarySettings = {
  provider: '',
  model: '',
  reasoningLevel: null,
};

/** Дефолт пустых настроек: env (SUMMARY_PROVIDER/SUMMARY_MODEL/
 *  SUMMARY_REASONING_LEVEL), иначе пустой выбор. Провайдер и модель
 *  работают парой: половина пары игнорируется. */
export function defaultSummarySettings(
  env: Partial<SummarySettings> = fetcherConfig.summaryDefaults,
): SummarySettings {
  if (!env.provider || !env.model) return { ...UNSET_SUMMARY_SETTINGS };
  return {
    provider: env.provider,
    model: env.model,
    reasoningLevel: env.reasoningLevel || null,
  };
}

export async function getSummarySettings(): Promise<SummarySettings> {
  const defaults = defaultSummarySettings();
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, SETTINGS_KEY)).limit(1);
  if (!row) return defaults;

  const value = (row.value ?? {}) as Partial<SummarySettings>;
  if (value.provider === 'r4') {
    await saveSummarySettings(defaults);
    return defaults;
  }

  return {
    provider: typeof value.provider === 'string' && value.provider.length > 0 ? value.provider : defaults.provider,
    model: typeof value.model === 'string' && value.model.length > 0 ? value.model : defaults.model,
    reasoningLevel: typeof value.reasoningLevel === 'string' && value.reasoningLevel.length > 0 ? value.reasoningLevel : null,
  };
}

/** Валидирует выбор по каталогу Pi (без обращения к диску). */
export function validateSummarySettings(settings: SummarySettings, catalog: SummaryCatalog): boolean {
  const provider = catalog.providers.find((entry) => entry.id === settings.provider);
  const model = provider?.models.find((entry) => entry.id === settings.model);
  if (!provider || !model) return false;
  if (settings.reasoningLevel && !model.levels.some((level) => level.id === settings.reasoningLevel)) return false;
  return true;
}

/** Чистый разбор тела PATCH (валидация против каталога — отдельно). */
export function parseSummarySettingsPayload(body: unknown): SummarySettings | null {
  const candidate = body as { provider?: unknown; model?: unknown; reasoningLevel?: unknown } | null;
  if (typeof candidate?.provider !== 'string' || candidate.provider.length === 0) return null;
  if (typeof candidate.model !== 'string' || candidate.model.length === 0) return null;
  const level = candidate.reasoningLevel;
  if (level !== null && level !== undefined && typeof level !== 'string') return null;
  return {
    provider: candidate.provider,
    model: candidate.model,
    reasoningLevel: typeof level === 'string' && level.length > 0 ? level : null,
  };
}

export async function saveSummarySettings(settings: SummarySettings): Promise<void> {
  const now = new Date();
  const value = settings as unknown as Record<string, unknown>;
  await db
    .insert(appSettings)
    .values({ key: SETTINGS_KEY, value, updatedAt: now })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: now } });
}

/** Настройки → цель запроса; кидает с понятной ошибкой, если выбор устарел. */
export async function resolveConfiguredSummaryTarget() {
  const settings = await getSummarySettings();
  const target = resolveSummaryTarget(settings);
  if (!target) {
    throw new Error(`summary target unavailable: ${settings.provider}/${settings.model}`);
  }
  return target;
}
