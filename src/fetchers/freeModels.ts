/** Фри-модели каталога OpenRouter: постоянные free-варианты, временно
 *  бесплатные промо и «почти бесплатные».
 *
 *  Единицы: каталог OpenRouter отдаёт `pricing.prompt` в USD за ОДИН токен,
 *  а в БД (models.input_cost_per_million) и в этой классификации цена лежит
 *  в USD за 1M токенов — сканер умножает на 1e6. Поэтому порог «почти
 *  бесплатных» ниже задан в USD за 1M; в единицах каталога это 1e-9 USD
 *  за токен. */

/** Постоянно бесплатный вариант модели: суффикс `:free` в id каталога. */
export const FREE_VARIANT_SUFFIX = ':free';

/** «Почти бесплатные»: 0 < цена входа < $0.001 за 1M токенов
 *  (= 1e-9 USD за токен в единицах OpenRouter). */
export const ALMOST_FREE_MAX_INPUT_USD_PER_MILLION = 0.001;

/** `temporary-free` — цена 0 без суффикса `:free` (промо), `free` — постоянный
 *  free-вариант, `almost-free` — платная, но дешевле порога. */
export type FreeModelCategory = 'temporary-free' | 'free' | 'almost-free';

export type FreeModelCandidate = {
  externalId: string;
  /** Цена входа в USD за 1M токенов (models.input_cost_per_million). */
  inputCostPerMillion: number | null;
};

/** Порядок групп в центральной колонке: промо первыми (их и надо ловить),
 *  затем постоянные free-варианты, затем почти бесплатные. */
export const FREE_MODEL_CATEGORY_ORDER: Record<FreeModelCategory, number> = {
  'temporary-free': 0,
  free: 1,
  'almost-free': 2,
};

/** Категория модели или null, если модель к подборке не относится.
 *  Неизвестная и отрицательная цена — не повод угадывать. */
export function classifyFreeModel(model: FreeModelCandidate): FreeModelCategory | null {
  const price = model.inputCostPerMillion;
  if (price === null || !Number.isFinite(price) || price < 0) return null;
  if (price === 0) return model.externalId.endsWith(FREE_VARIANT_SUFFIX) ? 'free' : 'temporary-free';
  if (price < ALMOST_FREE_MAX_INPUT_USD_PER_MILLION) return 'almost-free';
  return null;
}

export type FreeModelSortKey = {
  category: FreeModelCategory;
  createdAtSource: string | null;
  externalId: string;
};

/** Новые по дате создания модели первыми; при равных датах — по id. */
export function compareFreeModels(a: FreeModelSortKey, b: FreeModelSortKey): number {
  const createdA = a.createdAtSource ? Date.parse(a.createdAtSource) : 0;
  const createdB = b.createdAtSource ? Date.parse(b.createdAtSource) : 0;
  if (createdA !== createdB) return createdB - createdA;

  return a.externalId.localeCompare(b.externalId);
}

/** История, которой нет в каталоге: момент подтверждённого перехода
 *  «цена была > 0 → стала 0». Хранится в app_settings (freeModelScanState),
 *  новых колонок в БД не заводим. */
export type FreeModelScanState = {
  /** externalId → ISO момент перехода. */
  freeSince: Record<string, string>;
  /** Подтверждённая поддержка текстового входа для увиденных моделей. */
  textInputs?: Record<string, boolean>;
};

export const EMPTY_FREE_MODEL_SCAN_STATE: FreeModelScanState = { freeSince: {} };

/** Терпимый разбор значения из app_settings: битые записи отбрасываются,
 *  остальное сохраняется. */
export function parseFreeModelScanState(value: unknown): FreeModelScanState {
  const raw = (value as { freeSince?: unknown } | null | undefined)?.freeSince;
  const freeSince: Record<string, string> = {};
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [externalId, at] of Object.entries(raw)) {
      if (externalId.length === 0 || typeof at !== 'string') continue;
      if (Number.isNaN(Date.parse(at))) continue;
      freeSince[externalId] = at;
    }
  }

  const inputs = (value as { textInputs?: unknown } | null | undefined)?.textInputs;
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return { freeSince };
  const textInputs = Object.fromEntries(Object.entries(inputs).filter(([, supported]) => typeof supported === 'boolean'));
  return { freeSince, textInputs };
}

/** Состояние после прохода сканера.
 *
 *  Переход фиксируется только по факту: раньше сохранённая цена была > 0,
 *  а сейчас пришла 0. Модель, впервые увиденная бесплатной, переходом не
 *  считается — иначе каждый новый free-вариант выглядел бы «подешевевшим».
 *  Повторные проходы при цене 0 время не сдвигают (сохранённая цена тоже 0),
 *  а возврат промо после платного периода перезаписывает его новым моментом.
 *  Модели, которых не было в каталоге, состояние не меняют. */
export function applyFreeModelScan(
  state: FreeModelScanState,
  savedPrices: ReadonlyMap<string, number | null>,
  observed: readonly FreeModelCandidate[],
  seenAt: Date,
): FreeModelScanState {
  const freeSince = { ...state.freeSince };
  const stamp = seenAt.toISOString();

  for (const model of observed) {
    if (model.inputCostPerMillion !== 0) continue;
    const saved = savedPrices.get(model.externalId) ?? null;
    if (saved !== null && saved > 0) freeSince[model.externalId] = stamp;
  }

  return { freeSince };
}
