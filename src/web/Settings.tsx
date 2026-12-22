import { createMemo, createResource, createSignal, For, Show } from 'solid-js';
import type { JSX } from 'solid-js';
import {
  fetchDisplayLimits,
  isDisplayLimit,
  MAX_DISPLAY_LIMIT,
  MIN_DISPLAY_LIMIT,
  patchDisplayLimits,
} from './display-limits';
import type { OpencodeGoModel, OpencodeGoSectionData } from './opencode-go';
import { REDDIT_MODE_LABELS, REDDIT_MODES, type RedditMode } from './reddit-mode';
import {
  fetchSummarySettings,
  patchSummarySettings,
  pickReasoningLevel,
  readSummarySelection,
  refreshSummaryModels,
  type SummarySettings,
  type SummarySettingsData,
} from './summary-settings';

type SourceRow = {
  sourceKey: string;
  type: string;
  name: string;
  url: string;
  limit: number;
  refreshIntervalMinutes: number;
  refreshIntervalOverridden: boolean;
  defaultRefreshIntervalMinutes: number;
  enabled: boolean;
  process: string;
};

type RateLimitRow = {
  host: string;
  minGapMs: number;
  blockCooldownMs: number;
  blockCooldownMaxMs: number;
  note: string | null;
};

type WorkerInfo = {
  pollIntervalSeconds: number;
  maxConcurrency: number;
  sourceMaxDurationSeconds: number;
  redditTopStaleMinutes: number;
  fetchTimeoutSeconds: number;
  backoffBaseMinutes: number;
  backoffCapMinutes: number;
};

type SourcesInfo = {
  sources: SourceRow[];
  rateLimit: RateLimitRow[];
  worker: WorkerInfo;
};

type SortDir = 'asc' | 'desc';

const SOURCE_TYPES = [
  { type: 'reddit', label: 'Reddit' },
  { type: 'x_rss', label: 'X (Twitter)' },
] as const;
const PROCESS_TYPES = [...SOURCE_TYPES, { type: 'opencode_go', label: 'OpenCode Go' }] as const;

const SOURCE_GROUPS = [true, false].flatMap((enabled) =>
  SOURCE_TYPES.map((group) => ({
    ...group,
    enabled,
    label: enabled ? group.label : `Отключённые · ${group.label}`,
  })),
);

type SortKey = 'name' | 'url' | 'limit';

const SOURCE_COLUMNS = [
  { key: 'name', label: 'Вкл', title: 'Обновлять источник и показывать его в «Новостях». Сортировка по названию.' },
  { key: 'url', label: 'Ссылка и период', title: 'Адрес источника и базовый интервал его опроса воркером.' },
  { key: 'limit', label: 'Позиций', title: 'Сколько элементов фида воркер забирает и хранит за один проход.' },
] as const;

const REDDIT_INTERVALS = [10, 30, 60];
const TWITTER_INTERVALS = [30];

function intervalOptions(row: SourceRow): number[] {
  const presets = row.type === 'reddit' ? REDDIT_INTERVALS : TWITTER_INTERVALS;
  return [...new Set([...presets, row.refreshIntervalMinutes])].sort((a, b) => a - b);
}

const RATE_LIMIT_COLUMNS: { key: keyof RateLimitRow; label: string }[] = [
  { key: 'host', label: 'Хост' },
  { key: 'minGapMs', label: 'Мин. пауза' },
  { key: 'blockCooldownMs', label: 'Кулдаун' },
  { key: 'blockCooldownMaxMs', label: 'Потолок' },
];

const fetchSourcesInfo = async (): Promise<SourcesInfo> => {
  const response = await fetch('/api/sources');
  if (!response.ok) throw new Error(`Sources request failed: ${response.status}`);
  return response.json();
};

const patchSource = async (sourceKey: string, payload: Record<string, unknown>): Promise<void> => {
  const response = await fetch(`/api/sources/${encodeURIComponent(sourceKey)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error ?? `PATCH failed: ${response.status}`);
  }
};

const formatMs = (ms: number) => {
  if (ms < 1000) return `${ms} мс`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds} с`;
  return `${Math.round(seconds / 60)} мин`;
};

const formatInterval = (minutes: number) => {
  if (minutes < 60) return `${minutes} мин`;
  const hours = minutes / 60;
  return Number.isInteger(hours) ? `${hours} ч` : `${hours.toFixed(1)} ч`;
};

/** Clickable th: sorts asc on first click, toggles direction afterwards. */
function SortableHeader(props: { label: string; title?: string; active: boolean; dir: SortDir; onClick: () => void }) {
  return (
    <th class="py-1.5 pr-3 font-medium" title={props.title}>
      <button class="inline-flex items-center gap-1 hover:text-gray-900" onClick={props.onClick}>
        {props.label}
        <span class={`text-[9px] ${props.active ? 'text-gray-900' : 'text-gray-300'}`}>
          {props.active ? (props.dir === 'asc' ? '▲' : '▼') : '▲'}
        </span>
      </button>
    </th>
  );
}

function Card(props: { title: string; children: JSX.Element }) {
  return (
    <section class="rounded border border-gray-100 bg-white p-4">
      <h2 class="mb-3 border-b border-gray-100 pb-2 text-sm font-semibold text-gray-900">{props.title}</h2>
      {props.children}
    </section>
  );
}

/** Выбор модели саммаризатора: провайдер/модель/уровень из конфига Pi.
 *  Изменения сохраняются сразу; «обновить модели» перечитывает конфиг Pi. */
function SummaryModelPanel() {
  const [summary, { mutate, refetch }] = createResource(fetchSummarySettings);
  const data = createMemo<SummarySettingsData | undefined>((previous) => summary.state === 'ready' ? summary() : previous);
  const [saving, setSaving] = createSignal(false);
  const [refreshing, setRefreshing] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const selection = () => {
    const saved = data();
    return saved ? readSummarySelection(saved) : undefined;
  };
  const settings = () => selection()?.settings;
  const providers = () => data()?.providers ?? [];
  const models = () => selection()?.provider?.models ?? [];
  const levels = () => selection()?.model?.levels ?? [];
  const invalid = () => Boolean(selection()?.providerMissing || selection()?.modelMissing || selection()?.levelMissing);
  /** Сохранённый уровень можно снять, если сама модель в конфиге есть. */
  const levelClearable = () => Boolean(selection()?.model) && Boolean(selection()?.levelMissing);
  const busy = () => saving() || refreshing() || summary.state !== 'ready';

  let providerSelect: HTMLSelectElement | undefined;
  let modelSelect: HTMLSelectElement | undefined;
  let levelSelect: HTMLSelectElement | undefined;

  /** После отказа сервера вернуть селекты к сохранённому выбору. */
  const showSaved = () => {
    if (providerSelect) providerSelect.value = settings()?.provider ?? '';
    if (modelSelect) modelSelect.value = settings()?.model ?? '';
    if (levelSelect) levelSelect.value = settings()?.reasoningLevel ?? '';
  };

  const save = async (next: SummarySettings) => {
    setSaving(true);
    setError(null);
    try {
      mutate(await patchSummarySettings(next));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      showSaved();
    } finally {
      setSaving(false);
    }
  };

  const selectProvider = (id: string) => {
    const current = settings();
    const provider = providers().find((entry) => entry.id === id);
    if (!current || !provider) return;
    // Тот же id модели у нового провайдера сохраняем, иначе — первую модель.
    const model = provider.models.find((entry) => entry.id === current.model) ?? provider.models[0];
    if (!model) return;
    void save({ provider: id, model: model.id, reasoningLevel: pickReasoningLevel(current.reasoningLevel, model) });
  };

  const selectModel = (id: string) => {
    const current = settings();
    const model = models().find((entry) => entry.id === id);
    if (current && model) void save({ ...current, model: id, reasoningLevel: pickReasoningLevel(current.reasoningLevel, model) });
  };

  const selectLevel = (level: string) => {
    const current = settings();
    if (current) void save({ ...current, reasoningLevel: level || null });
  };

  const refresh = async () => {
    setRefreshing(true);
    setError(null);
    try {
      mutate(await refreshSummaryModels());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRefreshing(false);
    }
  };

  const selectClass = 'rounded border border-gray-300 bg-white px-1.5 py-0.5 text-xs';

  return (
    <Card title="Резюме постов">
      <Show when={summary.state === 'errored'}>
        <div role="alert" class="text-xs text-red-600">
          Не удалось загрузить настройки резюме.{' '}
          <button type="button" class="underline" onClick={() => void refetch()}>Повторить</button>
        </div>
      </Show>
      <Show when={summary.loading && !data()}>
        <div class="text-xs text-gray-400">загрузка…</div>
      </Show>
      <Show when={data()}>
        <div class="flex flex-wrap items-end gap-3">
          <label class="text-xs text-gray-500">
            <span class="mb-0.5 block">провайдер</span>
            <select
              ref={providerSelect}
              class={selectClass}
              value={settings()?.provider ?? ''}
              disabled={busy()}
              onChange={(event) => selectProvider(event.currentTarget.value)}
            >
              <Show when={selection()?.providerMissing}>
                <option value={settings()?.provider ?? ''} selected>
                  нет в конфиге: {settings()?.provider}
                </option>
              </Show>
              <For each={providers()} fallback={<option value="">—</option>}>
                {(provider) => (
                  <option value={provider.id} selected={provider.id === settings()?.provider}>
                    {provider.name}
                  </option>
                )}
              </For>
            </select>
          </label>
          <label class="text-xs text-gray-500">
            <span class="mb-0.5 block">модель</span>
            <select
              ref={modelSelect}
              class={selectClass}
              value={settings()?.model ?? ''}
              disabled={busy()}
              onChange={(event) => selectModel(event.currentTarget.value)}
            >
              <Show when={selection()?.modelMissing}>
                <option value={settings()?.model ?? ''} selected>
                  нет в конфиге: {settings()?.model}
                </option>
              </Show>
              <For each={models()} fallback={<option value="">—</option>}>
                {(model) => (
                  <option value={model.id} selected={model.id === settings()?.model}>
                    {`${model.name} (${model.id})`}
                  </option>
                )}
              </For>
            </select>
          </label>
          <label class="text-xs text-gray-500">
            <span class="mb-0.5 block">уровень ризонинга</span>
            <select
              ref={levelSelect}
              class={selectClass}
              value={settings()?.reasoningLevel ?? ''}
              disabled={busy() || (levels().length === 0 && !levelClearable())}
              onChange={(event) => selectLevel(event.currentTarget.value)}
            >
              <Show when={!settings()?.reasoningLevel || levelClearable()}>
                <option value="" selected={!settings()?.reasoningLevel}>
                  —
                </option>
              </Show>
              <Show when={selection()?.levelMissing}>
                <option value={settings()?.reasoningLevel ?? ''} selected>
                  нет в конфиге: {settings()?.reasoningLevel}
                </option>
              </Show>
              <For each={levels()}>
                {(level) => (
                  <option value={level.id} selected={level.id === settings()?.reasoningLevel}>
                    {level.id}
                  </option>
                )}
              </For>
            </select>
          </label>
          <button
            class="rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-600 hover:border-gray-500"
            onClick={() => void refresh()}
            disabled={busy()}
          >
            {refreshing() ? 'обновляем…' : 'обновить модели'}
          </button>
        </div>
        <p class="mt-2 text-[11px] text-gray-400">
          Список и ключи — из конфигурации Pi. Изменения сохраняются сразу и применяются к новым резюме.
        </p>
        <Show when={settings()}>
          <p class="mt-1 text-[11px] text-gray-400">
            сохранено: {settings()?.provider}/{settings()?.model}
            {settings()?.reasoningLevel ? ` · уровень ${settings()?.reasoningLevel}` : ''}
          </p>
        </Show>
        <Show when={invalid()}>
          <p class="mt-1 text-xs text-amber-700">
            Сохранённого выбора нет в конфиге Pi: новые резюме не создаются. Выберите модель из списка или нажмите
            «обновить модели».
          </p>
        </Show>
        <Show when={saving()}>
          <p class="mt-1 text-[11px] text-gray-400">сохраняем…</p>
        </Show>
        <Show when={error()}>
          <p class="mt-1 text-xs text-red-600">{error()}</p>
        </Show>
      </Show>
    </Card>
  );
}

/** Лимит показа материалов в списках «Новости»: общий default и
 *  переопределение по источнику (пустое поле — наследует общий). Меняет
 *  только вывод: сбор и хранение («Позиций» в таблице источников) не
 *  трогаются. Сохраняется сразу, целиком (default + все overrides). */
function DisplayLimitsPanel(props: { sources: () => SourceRow[] }) {
  const [limits, { mutate, refetch }] = createResource(fetchDisplayLimits);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const save = async (input: HTMLInputElement, sourceKey?: string) => {
    const current = limits.state === 'ready' ? limits() : undefined;
    if (!current) return;

    const raw = input.value.trim();
    // Пока сервер не подтвердил PATCH, поля показывают сохранённые значения.
    input.value = String(sourceKey === undefined ? current.default : current.overrides[sourceKey] ?? '');
    if (saving()) return;

    const value = Number(raw);
    const clearOverride = sourceKey !== undefined && raw === '';
    if (!clearOverride && !isDisplayLimit(value)) {
      const label = sourceKey === undefined ? 'Общий лимит' : 'Лимит источника';
      setError(`${label}: целое число от ${MIN_DISPLAY_LIMIT} до ${MAX_DISPLAY_LIMIT}`);
      return;
    }

    const next = { ...current, overrides: { ...current.overrides } };
    if (sourceKey === undefined) next.default = value;
    else if (clearOverride) delete next.overrides[sourceKey];
    else next.overrides[sourceKey] = value;

    setSaving(true);
    setError(null);
    try {
      mutate(await patchDisplayLimits(next));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const inputClass = 'w-14 rounded border border-gray-300 bg-white px-1.5 py-0.5 text-xs';

  return (
    <Card title="Сколько материалов показывать">
      <Show
        when={limits.state === 'ready'}
        fallback={
          <Show when={limits.state === 'errored'} fallback={<div class="text-xs text-gray-400">загрузка…</div>}>
            <div role="alert" class="text-xs text-red-600">
              Не удалось загрузить лимиты показа.{' '}
              <button type="button" class="underline" onClick={() => void refetch()}>Повторить</button>
            </div>
          </Show>
        }
      >
        <div class="flex flex-wrap items-end gap-3">
          <label class="text-xs text-gray-500">
            <span class="mb-0.5 block">общий лимит</span>
            <input
              class={inputClass}
              type="number"
              min={MIN_DISPLAY_LIMIT}
              max={MAX_DISPLAY_LIMIT}
              value={limits()?.default}
              disabled={saving()}
              onChange={(event) => void save(event.currentTarget)}
            />
          </label>
          <p class="max-w-lg text-[11px] leading-4 text-gray-400">
            Применяется ко всем спискам в «Новостях». Для Reddit и X можно задать свой лимит; пустое поле наследует общий.
            Настройка влияет только на показ, не на сбор и хранение.
          </p>
        </div>
        <div class="mt-3 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2 lg:grid-cols-3">
          <For each={props.sources()} fallback={<div class="text-xs text-gray-400">нет источников</div>}>
            {(source) => (
              <label class="flex items-center gap-1.5 text-xs text-gray-700" title={source.sourceKey}>
                <span class="w-40 truncate">{source.name}</span>
                <input
                  class={inputClass}
                  type="number"
                  min={MIN_DISPLAY_LIMIT}
                  max={MAX_DISPLAY_LIMIT}
                  placeholder={limits()?.default.toString()}
                  value={limits()?.overrides[source.sourceKey] ?? ''}
                  disabled={saving()}
                  onChange={(event) => void save(event.currentTarget, source.sourceKey)}
                />
                <Show when={limits()?.overrides[source.sourceKey] != null}>
                  <span class="text-[10px] text-gray-400" title="свой лимит; пустое поле вернёт общий">свой</span>
                </Show>
              </label>
            )}
          </For>
        </div>
        <Show when={error()}>
          <p class="mt-1 text-xs text-red-600">{error()}</p>
        </Show>
      </Show>
    </Card>
  );
}

/** Компактные чекбоксы видимости моделей OpenCode Go в сводке новостей.
 *  Оптимистично переключает; пока PATCH в полёте, все чекбоксы выключены,
 *  чтобы запросы не накладывались, а ошибка возвращает серверное значение,
 *  не оставляя залипшую локальную правку. */
function GoModelsPanel(props: {
  section: () => OpencodeGoSectionData | undefined;
  onToggle: (externalId: string, visible: boolean) => Promise<void>;
}) {
  const [overrides, setOverrides] = createSignal<Record<string, boolean>>({});
  const [savingId, setSavingId] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);

  const models = () => props.section()?.items ?? [];
  const isChecked = (model: OpencodeGoModel) => overrides()[model.externalId] ?? model.visible;
  const visibleCount = () => models().filter((model) => isChecked(model)).length;

  const toggle = async (model: OpencodeGoModel, visible: boolean) => {
    if (savingId()) return;

    setOverrides((current) => ({ ...current, [model.externalId]: visible }));
    setSavingId(model.externalId);
    setError(null);

    try {
      await props.onToggle(model.externalId, visible);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      // успех — дашборд уже перечитан с новым значением, ошибка — со старым;
      // в обоих случаях локальная правка больше не нужна и не должна маскировать сервер
      setOverrides((current) => {
        const next = { ...current };
        delete next[model.externalId];
        return next;
      });
      setSavingId(null);
    }
  };

  return (
    <Card title="OpenCode Go — модели в сводке">
      <p class="mb-2 text-[11px] leading-4 text-gray-400">
        Чекбоксы выбирают модели для компактной сводки «OpenCode Go — модели» на вкладке «Новости». Выбор хранится в БД и переживает
        обновления данных и перезапуски. Показано {visibleCount()} из {models().length}.
      </p>
      <div class="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2 lg:grid-cols-3">
        <For each={models()} fallback={<div class="text-xs text-gray-400">нет данных</div>}>
          {(model) => (
            <label class="flex items-center gap-1.5 text-xs text-gray-700" title={model.externalId}>
              <input
                type="checkbox"
                checked={isChecked(model)}
                onChange={(e) => toggle(model, e.currentTarget.checked)}
                disabled={savingId() !== null}
              />
              <span class="truncate">{model.name}</span>
            </label>
          )}
        </For>
      </div>
      <Show when={error()}>
        <p class="mt-1 text-xs text-red-600">{error()}</p>
      </Show>
    </Card>
  );
}

export default function SettingsView(props: {
  goSection: () => OpencodeGoSectionData | undefined;
  onToggleGoModel: (externalId: string, visible: boolean) => Promise<void>;
  redditMode: (sourceKey: string) => RedditMode;
  onRedditModeChange: (sourceKey: string, mode: RedditMode) => void;
}) {
  const [sources, { refetch }] = createResource(fetchSourcesInfo);
  const info = createMemo<SourcesInfo | undefined>((previous) => sources.state === 'ready' ? sources() : previous);

  const [editingKey, setEditingKey] = createSignal<string | null>(null);
  const [draft, setDraft] = createSignal(0);
  const [savingKey, setSavingKey] = createSignal<string | null>(null);
  const [saveError, setSaveError] = createSignal<string | null>(null);

  const startEdit = (row: SourceRow) => {
    setSaveError(null);
    setEditingKey(row.sourceKey);
    setDraft(row.refreshIntervalMinutes);
  };

  const saveEdit = async (row: SourceRow) => {
    const minutes = draft();
    if (savingKey() || minutes === row.refreshIntervalMinutes || !intervalOptions(row).includes(minutes)) return;
    setSavingKey(row.sourceKey);
    setSaveError(null);
    try {
      await patchSource(row.sourceKey, { refreshIntervalMinutes: minutes });
      setEditingKey(null);
      await refetch();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingKey(null);
    }
  };

  /** Чекбокс «обновлять источник»: галочка — воркер качает и дашборд
   *  показывает; снятая — источник выпадает из расписания и из дашборда, а
   *  уже собранные элементы остаются в БД. */
  const toggleEnabled = async (row: SourceRow, enabled: boolean) => {
    setSavingKey(row.sourceKey);
    setSaveError(null);
    try {
      await patchSource(row.sourceKey, { enabled });
      await refetch();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
      // Серверное значение не изменилось — вернуть чекбокс к нему. refetch
      // может вернуть и значение, и промис, поэтому Promise.resolve.
      await Promise.resolve(refetch()).catch(() => undefined);
    } finally {
      setSavingKey(null);
    }
  };

  const resetInterval = async (row: SourceRow) => {
    setSavingKey(row.sourceKey);
    setSaveError(null);
    try {
      await patchSource(row.sourceKey, { refreshIntervalMinutes: null });
      await refetch();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingKey(null);
    }
  };

  const feedSources = createMemo(() => (info()?.sources ?? []).filter(
    (row) => row.type === 'reddit' || row.type === 'x_rss',
  ));
  const [sourceSortKey, setSourceSortKey] = createSignal<SortKey>();
  const [sourceSortDir, setSourceSortDir] = createSignal<SortDir>('asc');
  const sortSourcesBy = (key: SortKey) => {
    if (sourceSortKey() === key) {
      setSourceSortDir(sourceSortDir() === 'asc' ? 'desc' : 'asc');
    } else {
      setSourceSortKey(key);
      setSourceSortDir('asc');
    }
  };

  const sortedSources = createMemo(() => {
    const key = sourceSortKey();
    if (!key) return feedSources();

    const dir = sourceSortDir() === 'asc' ? 1 : -1;
    return [...feedSources()].sort((a, b) => {
      const left = a[key];
      const right = b[key];
      const cmp = typeof left === 'number' && typeof right === 'number'
        ? left - right
        : String(left).localeCompare(String(right), 'ru', { sensitivity: 'base' });
      return cmp * dir;
    });
  });

  // Rate-limit table sorting.
  const [rlSortKey, setRlSortKey] = createSignal<keyof RateLimitRow>('host');
  const [rlSortDir, setRlSortDir] = createSignal<SortDir>('asc');
  const sortRateLimitBy = (key: keyof RateLimitRow) => {
    if (rlSortKey() === key) {
      setRlSortDir(rlSortDir() === 'asc' ? 'desc' : 'asc');
    } else {
      setRlSortKey(key);
      setRlSortDir('asc');
    }
  };

  const sortedRateLimit = () => {
    const rows = [...(info()?.rateLimit ?? [])];
    const key = rlSortKey();
    const dir = rlSortDir() === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      const va = a[key];
      const vb = b[key];
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
      const sa = String(va ?? '');
      const sb = String(vb ?? '');
      return (sa < sb ? -1 : sa > sb ? 1 : 0) * dir;
    });
    return rows;
  };

  return (
    <div class="space-y-5">
      <Show when={sources.loading}>
        <div class="text-sm text-gray-400">загрузка…</div>
      </Show>
      <Show when={sources.state === 'errored'}>
        <div role="alert" class="text-sm text-red-600">
          Не удалось загрузить информацию об источниках.{' '}
          <button type="button" class="underline" onClick={() => void refetch()}>Повторить</button>
        </div>
      </Show>

      <Show when={info()}>
        {(data) => (
          <>
            <Card title="Источники — откуда и как часто обновляем">
              <div class="overflow-x-auto">
                <table class="w-full min-w-[600px] border-collapse text-left text-xs">
                  <thead>
                    <tr class="border-b border-gray-200 text-gray-500">
                      <For each={SOURCE_COLUMNS}>
                        {(col) => (
                          <SortableHeader
                            label={col.label}
                            title={col.title}
                            active={sourceSortKey() === col.key}
                            dir={sourceSortDir()}
                            onClick={() => sortSourcesBy(col.key)}
                          />
                        )}
                      </For>
                      <th class="py-1.5 pr-3 font-medium" title="Какой список открывать в «Новостях» для сабреддита. Не меняет сбор.">
                        Окно Reddit
                      </th>
                    </tr>
                  </thead>
                  <For each={SOURCE_GROUPS}>
                    {(group) => {
                      const rows = () => sortedSources().filter((s) => s.type === group.type && s.enabled === group.enabled);
                      return (
                        <Show when={rows().length}>
                          <tbody aria-label={group.label}>
                            <tr>
                              <th colSpan={4} scope="rowgroup" class="border-t border-gray-200 bg-gray-50 py-1.5 font-semibold">
                                {group.label}
                              </th>
                            </tr>
                            <For each={rows()}>
                              {(s) => (
                                <tr class="border-b border-gray-50 align-top" classList={{ 'opacity-50': !s.enabled }}>
                                  <td class="py-2 pr-3">
                                    <label class="flex items-start gap-2">
                                      <input
                                        class="mt-0.5"
                                        type="checkbox"
                                        checked={s.enabled}
                                        disabled={savingKey() === s.sourceKey}
                                        onChange={(e) => void toggleEnabled(s, e.currentTarget.checked)}
                                      />
                                      <span class="font-medium text-gray-900" title={s.sourceKey}>{s.name}</span>
                                    </label>
                                  </td>
                                  <td class="max-w-[260px] py-2 pr-3">
                                    <a class="break-all text-blue-600 hover:underline" href={s.url} target="_blank" rel="noreferrer">{s.url}</a>
                                    <div class="mt-1 flex flex-wrap items-center gap-1.5 text-gray-600">
                                      <Show when={editingKey() === s.sourceKey} fallback={
                                        <button
                                          class="underline decoration-dotted decoration-gray-300 hover:text-gray-900"
                                          title="Изменить период опроса"
                                          onClick={() => startEdit(s)}
                                        >
                                          {formatInterval(s.refreshIntervalMinutes)}
                                        </button>
                                      }>
                                        <select
                                          class="rounded border border-gray-300 bg-white px-1"
                                          aria-label={`Период опроса ${s.name}`}
                                          ref={(select) => queueMicrotask(() => select.focus())}
                                          disabled={savingKey() === s.sourceKey}
                                          onChange={(e) => setDraft(Number(e.currentTarget.value))}
                                          onKeyDown={(e) => {
                                            if (e.key === 'Escape') setEditingKey(null);
                                          }}
                                        >
                                          <For each={intervalOptions(s)}>
                                            {(minutes) => (
                                              <option value={minutes} selected={minutes === draft()}>{formatInterval(minutes)}</option>
                                            )}
                                          </For>
                                        </select>
                                        <button
                                          class="text-blue-700 hover:underline disabled:opacity-40"
                                          onClick={() => void saveEdit(s)}
                                          disabled={!!savingKey() || draft() === s.refreshIntervalMinutes}
                                        >
                                          Сохранить период
                                        </button>
                                        <button class="hover:underline" onClick={() => setEditingKey(null)}>Отмена</button>
                                      </Show>
                                      <Show when={s.refreshIntervalOverridden && editingKey() !== s.sourceKey}>
                                        <button
                                          class="text-[10px] text-blue-600 hover:underline"
                                          title={`Вернуть период по умолчанию: ${formatInterval(s.defaultRefreshIntervalMinutes)}`}
                                          onClick={() => void resetInterval(s)}
                                          disabled={savingKey() === s.sourceKey}
                                        >
                                          сброс
                                        </button>
                                      </Show>
                                    </div>
                                  </td>
                                  <td class="whitespace-nowrap py-2 pr-3 text-gray-600">{s.limit}</td>
                                  <td class="py-2 pr-3 text-gray-600">
                                    <Show when={s.type === 'reddit'} fallback={<span aria-hidden="true">—</span>}>
                                      <select
                                        class="rounded border border-gray-300 bg-white px-1"
                                        aria-label={`Окно ${s.name}`}
                                        onChange={(e) => {
                                          const mode = REDDIT_MODES.find((value) => value === e.currentTarget.value);
                                          if (mode) props.onRedditModeChange(s.sourceKey, mode);
                                        }}
                                      >
                                        <For each={REDDIT_MODES}>
                                          {(mode) => (
                                            <option value={mode} selected={props.redditMode(s.sourceKey) === mode}>
                                              {REDDIT_MODE_LABELS[mode]}
                                            </option>
                                          )}
                                        </For>
                                      </select>
                                    </Show>
                                  </td>
                                </tr>
                              )}
                            </For>
                          </tbody>
                        </Show>
                      );
                    }}
                  </For>
                </table>
              </div>
              <p class="mt-2 text-[11px] text-gray-500">
                Отключённые источники ниже включённых; их архив не удаляется. Период опроса меняется только после сохранения.
                Окно Reddit задаёт начальный список в «Новостях» в этом браузере и не влияет на опрос.
              </p>
              <Show when={saveError()}>
                <p class="mt-1 text-xs text-red-600">{saveError()}</p>
              </Show>
            </Card>

            <DisplayLimitsPanel sources={feedSources} />

            <GoModelsPanel section={props.goSection} onToggle={props.onToggleGoModel} />

            <SummaryModelPanel />

            <Card title="Как устроено обновление под капотом">
              <div class="space-y-3">
                <For each={PROCESS_TYPES}>
                  {({ type, label }) => (
                    <Show when={data().sources.find((s) => s.type === type && s.enabled)?.process}>
                      {(text) => (
                        <div>
                          <div class="text-xs font-semibold text-gray-900">{label}</div>
                          <p class="mt-1 text-xs leading-5 text-gray-600">{text()}</p>
                        </div>
                      )}
                    </Show>
                  )}
                </For>
              </div>
            </Card>

            <Card title="Rate-limit политики по хостам">
              <div class="overflow-x-auto">
                <table class="w-full min-w-[640px] border-collapse text-left text-xs">
                  <thead>
                    <tr class="border-b border-gray-200 text-gray-500">
                      <For each={RATE_LIMIT_COLUMNS}>
                        {(col) => (
                          <SortableHeader
                            label={col.label}
                            active={rlSortKey() === col.key}
                            dir={rlSortDir()}
                            onClick={() => sortRateLimitBy(col.key)}
                          />
                        )}
                      </For>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={sortedRateLimit()}>
                      {(r) => (
                        <tr class="border-b border-gray-50 align-top last:border-b-0">
                          <td class="break-all py-2 pr-3 text-gray-900">{r.host}</td>
                          <td class="whitespace-nowrap py-2 pr-3 text-gray-600">{formatMs(r.minGapMs)}</td>
                          <td class="whitespace-nowrap py-2 pr-3 text-gray-600">{formatMs(r.blockCooldownMs)}</td>
                          <td class="whitespace-nowrap py-2 pr-3 text-gray-600">{formatMs(r.blockCooldownMaxMs)}</td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
              <ul class="mt-2 space-y-1 text-[11px] leading-4 text-gray-500">
                <li>Бакет — это то, к чему применяется пауза/кулдаун: «весь хост» = один общий бакет на все каналы этого хоста (для rss.xcancel.com — все X-аккаунты вместе).</li>
                <li>Кулдаун включается после сигнала блока (429, 403 или заглушка «not yet whitelisted») и удваивается с каждым повтором до потолка; любой успешный запрос сбрасывает его в ноль.</li>
                <For each={sortedRateLimit().filter((r) => r.note)}>
                  {(r) => (
                    <li>
                      <span class="text-gray-700">{r.host}:</span> {r.note}
                    </li>
                  )}
                </For>
                <li>Сбор OpenRouter, OpenCode Go и GitHub Trending не проходит через этот гейт.</li>
              </ul>
            </Card>

            <Card title="Воркер">
              <dl class="grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-3">
                <div>
                  <dt class="text-gray-500">Опрос расписания</dt>
                  <dd class="text-gray-900">каждые {data().worker.pollIntervalSeconds} с</dd>
                </div>
                <div>
                  <dt class="text-gray-500">Параллельных источников</dt>
                  <dd class="text-gray-900">{data().worker.maxConcurrency}</dd>
                </div>
                <div>
                  <dt class="text-gray-500">Таймаут одного источника</dt>
                  <dd class="text-gray-900">{formatInterval(Math.round(data().worker.sourceMaxDurationSeconds / 60))}</dd>
                </div>
                <div>
                  <dt class="text-gray-500">Свежесть Reddit top-режимов</dt>
                  <dd class="text-gray-900">{formatInterval(data().worker.redditTopStaleMinutes)}</dd>
                </div>
                <div>
                  <dt class="text-gray-500">Таймаут HTTP-запроса</dt>
                  <dd class="text-gray-900">{data().worker.fetchTimeoutSeconds} с</dd>
                </div>
                <div>
                  <dt class="text-gray-500">Backoff при ошибках</dt>
                  <dd class="text-gray-900">{data().worker.backoffBaseMinutes} мин ×2^n, до {formatInterval(data().worker.backoffCapMinutes)}</dd>
                </div>
              </dl>
              <p class="mt-3 text-[11px] leading-4 text-gray-400">
                3 быстрые попытки с ростом паузы (кроме 429/403 — их не ретраим сразу, чтобы не продлевать бан). После — backoff по failureCount.
                Для запросов Reddit и X, которые проходят через общий гейт, действуют паузы и кулдауны из таблицы выше.
              </p>
            </Card>
          </>
        )}
      </Show>
    </div>
  );
}
