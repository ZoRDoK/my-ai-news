/** Клиент настроек саммаризатора (/api/settings/summary). */

export interface SummaryLevel {
  id: string;
  effort: string;
}

export interface SummaryCatalogModel {
  id: string;
  name: string;
  baseUrl: string;
  levels: SummaryLevel[];
}

export interface SummaryCatalogProvider {
  id: string;
  name: string;
  models: SummaryCatalogModel[];
}

export interface SummarySettings {
  provider: string;
  model: string;
  reasoningLevel: string | null;
}

export interface SummarySettingsData {
  settings: SummarySettings;
  providers: SummaryCatalogProvider[];
  loadedAt: string;
  /** Только у refresh: сохранённый выбор всё ещё есть в каталоге. */
  valid?: boolean;
}

async function request(path: string, init?: RequestInit): Promise<SummarySettingsData> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: unknown } | null;
    const detail = typeof payload?.error === 'string' ? ` — ${payload.error}` : '';
    throw new Error(`настройки саммари: HTTP ${response.status}${detail}`);
  }
  return (await response.json()) as SummarySettingsData;
}

export function fetchSummarySettings(): Promise<SummarySettingsData> {
  return request('/api/settings/summary');
}

export function patchSummarySettings(settings: SummarySettings): Promise<SummarySettingsData> {
  return request('/api/settings/summary', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  });
}

export function refreshSummaryModels(): Promise<SummarySettingsData> {
  return request('/api/settings/summary/refresh', { method: 'POST' });
}

/** Сохранённый выбор, сверенный с каталогом Pi: missing-флаги отличают
 *  «выбрано» от «первый пункт списка». */
export interface SummarySelection {
  settings: SummarySettings;
  provider?: SummaryCatalogProvider;
  model?: SummaryCatalogModel;
  providerMissing: boolean;
  modelMissing: boolean;
  levelMissing: boolean;
}

export function readSummarySelection(data: SummarySettingsData): SummarySelection {
  const settings = data.settings;
  const provider = data.providers.find((entry) => entry.id === settings.provider);
  const model = provider?.models.find((entry) => entry.id === settings.model);
  const levelMissing =
    settings.reasoningLevel !== null && !(model?.levels ?? []).some((level) => level.id === settings.reasoningLevel);

  return { settings, provider, model, providerMissing: !provider, modelMissing: !model, levelMissing };
}

/** Уровень для новой модели: прежний, если она его знает, иначе лучший доступный. */
export function pickReasoningLevel(current: string | null, model: SummaryCatalogModel): string | null {
  if (model.levels.length === 0) return null;
  if (current && model.levels.some((level) => level.id === current)) return current;

  for (const id of ['xhigh', 'high', 'medium', 'low', 'max']) {
    if (model.levels.some((level) => level.id === id)) return id;
  }

  return model.levels[0].id;
}
