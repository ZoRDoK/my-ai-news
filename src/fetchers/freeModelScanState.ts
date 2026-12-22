/** Хранилище истории переходов «платная модель стала бесплатной»: app_settings
 *  ключом `freeModelScanState`. Отдельный ключ, поэтому пользовательские
 *  настройки (сводка, лимиты показа, выключенные модели) не перезатираются. */

import { eq } from 'drizzle-orm';
import { db } from '../db/client';
import { appSettings } from '../db/schema';
import { parseFreeModelScanState, type FreeModelScanState } from './freeModels';

export const FREE_MODEL_SCAN_STATE_KEY = 'freeModelScanState';

/** Интерфейс для инъекции в сканер: в тестах не нужна БД. */
export interface FreeModelScanStateStorage {
  load(): Promise<FreeModelScanState>;
  save(state: FreeModelScanState): Promise<void>;
}

/** Сохранённое состояние; отсутствующая или битая строка — пустое (без записи). */
export async function loadFreeModelScanState(): Promise<FreeModelScanState> {
  const [row] = await db
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, FREE_MODEL_SCAN_STATE_KEY))
    .limit(1);

  return parseFreeModelScanState(row?.value);
}

export async function saveFreeModelScanState(state: FreeModelScanState): Promise<void> {
  const now = new Date();
  const value = state as unknown as Record<string, unknown>;
  await db
    .insert(appSettings)
    .values({ key: FREE_MODEL_SCAN_STATE_KEY, value, updatedAt: now })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: now } });
}

export const freeModelScanStateStore: FreeModelScanStateStorage = {
  load: loadFreeModelScanState,
  save: saveFreeModelScanState,
};
