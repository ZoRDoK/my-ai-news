/** Контракт UI-части OpenCode Go: секция /api/dashboard → opencodeGo
 *  и переключатель видимости модели в сводке. */

export type OpencodeGoOutputPrice = {
  /** Подпись варианта цены: «Off-Peak», «≤ 200K tokens» или null. */
  label: string | null;
  /** Текущая цена $/1M выходных токенов. */
  value: number | null;
  /** Зачёркнутое значение до промо (null, когда промо нет). */
  original: number | null;
  note: string | null;
};

export type OpencodeGoModel = {
  id: number;
  externalId: string;
  name: string;
  url: string;
  monthlyLimitUsd: number | null;
  monthlyLimitOriginalUsd: number | null;
  monthlyLimitNote: string | null;
  outputPrices: OpencodeGoOutputPrice[];
  requestsPer5h: number | null;
  requestsPer5hOriginal: number | null;
  costPerSession: number | null;
  dataChangedAt: string | null;
  /** Что именно изменилось («поле: старое → новое») в момент dataChangedAt. */
  dataChangeNote: string | null;
  /** Последний успешный рефреш, который содержал модель. */
  lastSeenAt: string | null;
  /** Модели не было в последнем успешном рефреше источника. */
  missing: boolean;
  visible: boolean;
  sortOrder: number;
};

export type OpencodeGoSectionData = {
  sourceKey: string | null;
  lastUpdatedAt: string | null;
  lastError: string | null;
  items: OpencodeGoModel[];
};

/** Переключает видимость модели в сводке; выбор живёт в БД и переживает
 *  обновления данных и перезапуски. */
export async function patchGoModelVisibility(externalId: string, visible: boolean): Promise<void> {
  const response = await fetch(`/api/opencode-go/models/${encodeURIComponent(externalId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ visible }),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error ?? `PATCH failed: ${response.status}`);
  }
}
