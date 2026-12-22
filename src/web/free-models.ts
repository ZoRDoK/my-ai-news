/** Контракт UI-части фри-моделей OpenRouter: секция /api/dashboard →
 *  openrouterFree и переключатель включения в центральной колонке.
 *
 *  Категории и порог берутся из серверного домена (`src/fetchers/freeModels.ts`
 *  — чистый модуль без Node-зависимостей), чтобы подписи и фильтр не разъехались. */

import type { FreeModelCategory } from '../fetchers/freeModels';
export type { FreeModelCategory };

export const FREE_MODEL_CATEGORY_LABELS: Record<FreeModelCategory, string> = {
  'temporary-free': 'временно бесплатно',
  free: 'бесплатно',
  'almost-free': 'почти бесплатно',
};

export type FreeModelItem = {
  id: number;
  externalId: string;
  name: string;
  url: string;
  category: FreeModelCategory;
  /** Цена входа в USD за 1M токенов. */
  inputCostPerMillion: number | null;
  contextLength: number | null;
  createdAtSource: string | null;
  /** Первый успешный рефреш, в котором сканер увидел модель. */
  firstSeenAt: string | null;
  /** Подтверждённый переход «платная → 0» (есть только у временно бесплатных). */
  freeSince: string | null;
  enabled: boolean;
  missing: boolean;
};

export type FreeModelsSectionData = {
  sourceKey: string | null;
  lastUpdatedAt: string | null;
  lastError: string | null;
  items: FreeModelItem[];
};

/** «Новая» — модель, впервые увиденная сканером в этом окне. Каталог
 *  обновляется раз в 6 часов, неделя даёт запас, чтобы новинку заметили, и
 *  бейдж не висит вечно. */
export const FREE_MODEL_NEW_WINDOW_MS = 7 * 24 * 60 * 60_000;

export function isNewFreeModel(firstSeenAt: string | null, now: number = Date.now()): boolean {
  if (!firstSeenAt) return false;
  const seen = Date.parse(firstSeenAt);
  if (Number.isNaN(seen)) return false;
  return now - seen <= FREE_MODEL_NEW_WINDOW_MS;
}

/** Размерность из явного обозначения в id, например 235b-a22b. */
export function modelParameters(externalId: string): { total: string; active: string | null } | null {
  const match = externalId.match(/(?:^|[-_ /])(\d+(?:\.\d+)?)b(?:[-_ ]a(\d+(?:\.\d+)?)b)?(?=$|[-_ :/])/i);
  if (!match) return null;
  return { total: `${match[1]}B`, active: match[2] ? `${match[2]}B` : null };
}

/** Цена входа в карточке: ноль остаётся нулём, а очень малая ненулевая цена
 *  не должна выглядеть бесплатной (общий `formatCost` округлил бы её до
 *  `$0.0000`). Поэтому для 0 < цена < $0.01 держим три значащие цифры. */
export function formatFreeModelInputCost(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (value === 0) return '$0';
  if (value >= 0.01) return `$${Number(value.toFixed(3)).toString()}`;
  return `$${Number(value.toPrecision(3)).toString()}`;
}
