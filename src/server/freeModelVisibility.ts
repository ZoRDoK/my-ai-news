/** Видимость фри-моделей OpenRouter в центральной колонке: app_settings
 *  ключом `freeModelVisibility` хранится список ВЫКЛЮЧЕННЫХ externalId.
 *
 *  Хранится именно «выключенные»: новая фри-модель приходит на экран сама,
 *  без заглядывания в настройки (оператор её замечает и при желании гасит).
 *  Отдельный ключ не затирает остальные настройки (сводка, лимиты показа,
 *  история переходов сканера). */

import { eq } from 'drizzle-orm';
import { db } from '../db/client';
import { appSettings } from '../db/schema';

export const FREE_MODEL_VISIBILITY_KEY = 'freeModelVisibility';

export interface FreeModelVisibility {
  disabled: string[];
}

/** Терпимый разбор значения из app_settings (или тела PATCH): мусор
 *  отбрасывается, дубли схлопываются. */
export function parseFreeModelVisibility(value: unknown): FreeModelVisibility {
  const raw = (value as { disabled?: unknown } | null | undefined)?.disabled;
  if (!Array.isArray(raw)) return { disabled: [] };

  const disabled = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.length > 0) disabled.add(entry);
  }
  return { disabled: [...disabled].sort() };
}

/** Отсутствие id в списке — «включена»: так новые модели видны по умолчанию. */
export function isFreeModelEnabled(visibility: FreeModelVisibility, externalId: string): boolean {
  return !visibility.disabled.includes(externalId);
}

export async function getFreeModelVisibility(): Promise<FreeModelVisibility> {
  const [row] = await db
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, FREE_MODEL_VISIBILITY_KEY))
    .limit(1);

  return parseFreeModelVisibility(row?.value);
}

/** Включить/выключить одну модель.
 *
 *  Одна транзакция с блокировкой строки (`for update`): два PATCH из разных
 *  вкладок/устройств сливаются, а не затирают друг друга. Строка создаётся
 *  ДО блокировки — два параллельных INSERT иначе разошлись бы; чужие строки
 *  app_settings не читаются и не пишутся. */
export async function setFreeModelEnabled(externalId: string, enabled: boolean): Promise<FreeModelVisibility> {
  const now = new Date();
  return db.transaction(async (tx) => {
    await tx
      .insert(appSettings)
      .values({
        key: FREE_MODEL_VISIBILITY_KEY,
        value: { disabled: [] } as unknown as Record<string, unknown>,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: appSettings.key });

    const [row] = await tx
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, FREE_MODEL_VISIBILITY_KEY))
      .for('update');

    const disabled = new Set(parseFreeModelVisibility(row?.value).disabled);
    if (enabled) disabled.delete(externalId);
    else disabled.add(externalId);

    const next: FreeModelVisibility = { disabled: [...disabled].sort() };
    await tx
      .update(appSettings)
      .set({ value: next as unknown as Record<string, unknown>, updatedAt: now })
      .where(eq(appSettings.key, FREE_MODEL_VISIBILITY_KEY));

    return next;
  });
}
