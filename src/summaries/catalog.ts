/** Каталог провайдеров и моделей для саммаризатора, настроенных в Pi. */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fetcherConfig } from '../fetchers/config';
import { createLogger } from '../logger';

const logger = createLogger('summary-catalog');

export interface CatalogLevel {
  /** Уровень Pi (off/minimal/low/medium/high/xhigh/max). */
  id: string;
  /** Значение reasoning_effort, которое уходит провайдеру. */
  effort: string;
}

export interface CatalogModel {
  id: string;
  name: string;
  baseUrl: string;
  levels: CatalogLevel[];
}

export interface CatalogProvider {
  id: string;
  name: string;
  models: CatalogModel[];
}

export interface SummaryCatalog {
  providers: CatalogProvider[];
  loadedAt: string;
}

/** Провайдеры Pi с OpenAI-совместимым chat/completions; baseUrl — дефолт Pi,
 *  когда в models.json его нет. Провайдеры вне списка не поддержаны (у них
 *  другой API или мы не знаем адрес). */
const PROVIDERS: Record<string, { name: string; baseUrl: string }> = {
  opencode: { name: 'OpenCode Zen', baseUrl: 'https://opencode.ai/zen/v1' },
  'opencode-go': { name: 'OpenCode Go', baseUrl: 'https://opencode.ai/zen/go/v1' },
  zai: { name: 'Z.AI', baseUrl: 'https://api.z.ai/api/coding/paas/v4' },
  openrouter: { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  deepseek: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com' },
  ollama: { name: 'Ollama (локально)', baseUrl: 'http://localhost:11434/v1' },
};

/** Pi прибивает сессионные заголовки к opencode-провайдерам; без них шлюз
 *  отвечает MissingSessionID. */
const PROVIDER_HEADERS: Record<string, () => Record<string, string>> = {
  opencode: () => ({ 'x-opencode-session': randomUUID() }),
  'opencode-go': () => ({ 'x-opencode-session': randomUUID() }),
};

/** Канонический порядок уровней для фолбэк-списка. */
const LEVEL_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

type ThinkingMap = Record<string, string | null>;

export interface PiModelEntry {
  id?: unknown;
  name?: unknown;
  api?: unknown;
  baseUrl?: unknown;
  reasoning?: unknown;
  thinkingLevelMap?: ThinkingMap;
}

export interface PiProviderEntry {
  api?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  models?: PiModelEntry[];
  modelOverrides?: Record<string, { thinkingLevelMap?: ThinkingMap } | undefined>;
}

export interface PiModelsFile {
  providers?: Record<string, PiProviderEntry>;
}

/** Каталог Pi (models-store.json в явно заданном PI_DIR): актуальные модели
 *  провайдеров с thinkingLevelMap — источник уровней, когда в models.json их нет. */
export type PiStoreFile = Record<string, { models?: PiModelEntry[] } | undefined>;

type PiAuthFile = Record<string, { key?: unknown } | undefined>;

interface PiConfigFiles {
  modelsFile: PiModelsFile | null;
  store: PiStoreFile | null;
  auth: PiAuthFile;
}

/** Pi files are read only from paths explicitly set in env; without PI_DIR
 *  nothing is loaded and no home-directory profile or key is picked up. */
function readPiConfig(): PiConfigFiles {
  const piDir = fetcherConfig.piDir;
  if (!piDir) return { modelsFile: null, store: null, auth: {} };

  const modelsFile = readJson<PiModelsFile>(`${piDir}/models.json`);
  const store = readJson<PiStoreFile>(`${piDir}/models-store.json`);
  const authFile = fetcherConfig.piAuthFile;
  const auth = authFile ? readJson<PiAuthFile>(authFile) ?? {} : {};

  return { modelsFile, store, auth };
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (error) {
    // Missing files are normal (optional Pi caches); only a file that exists
    // but cannot be read/parsed is worth a warning.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn({ err: error, path }, 'cannot read JSON config; ignoring');
    }
    return null;
  }
}

/** Ключ провайдера: env (<PROVIDER>_API_KEY) → auth.json Pi → литеральный apiKey из models.json (ollama). */
function providerApiKey(id: string, auth: PiAuthFile, provider?: PiProviderEntry): string | undefined {
  const fromEnv = process.env[`${id.toUpperCase().replace(/-/g, '_')}_API_KEY`];
  if (fromEnv) return fromEnv;

  const fromAuth = auth[id]?.key;
  if (typeof fromAuth === 'string' && fromAuth.length > 0) return fromAuth;

  const literal = provider?.apiKey;
  if (typeof literal === 'string' && literal.length > 0 && !literal.startsWith('$')) return literal;
  return undefined;
}

function levelsFromMap(map: ThinkingMap | undefined): CatalogLevel[] {
  if (!map) return [];
  return Object.entries(map)
    .filter(([, effort]) => typeof effort === 'string' && effort.length > 0)
    .map(([id, effort]) => ({ id, effort: effort as string }));
}

function toCatalogModel(
  providerId: string,
  provider: PiProviderEntry,
  model: PiModelEntry,
  store: PiStoreFile | null,
): CatalogModel | null {
  if (typeof model.id !== 'string' || model.id.length === 0) return null;
  const api = typeof model.api === 'string' ? model.api : typeof provider.api === 'string' ? provider.api : 'openai-completions';
  if (api !== 'openai-completions') return null;
  const storeModel = store?.[providerId]?.models?.find((entry) => entry.id === model.id);
  const baseUrl =
    typeof model.baseUrl === 'string'
      ? model.baseUrl
      : typeof provider.baseUrl === 'string'
        ? provider.baseUrl
        : typeof storeModel?.baseUrl === 'string'
          ? storeModel.baseUrl
          : PROVIDERS[providerId].baseUrl;
  const map = model.thinkingLevelMap ?? provider.modelOverrides?.[model.id]?.thinkingLevelMap ?? storeModel?.thinkingLevelMap;
  const reasoning = model.reasoning === true || storeModel?.reasoning === true;
  const levels = levelsFromMap(map);
  return {
    id: model.id,
    name: typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id,
    baseUrl,
    // Своей мапы нет: у reasoning-модели берём словарь уровней провайдера
    // (напр. legacy-id вроде opencode-go/deepseek-flash).
    levels: levels.length > 0 || !reasoning ? levels : providerFallbackLevels(store, providerId),
  };
}

/** Объединённый словарь уровней провайдера из каталога Pi — фолбэк для
 *  моделей без собственной мапы. */
function providerFallbackLevels(store: PiStoreFile | null, providerId: string): CatalogLevel[] {
  const pairs = new Map<string, string>();
  for (const model of store?.[providerId]?.models ?? []) {
    for (const [level, effort] of Object.entries(model.thinkingLevelMap ?? {})) {
      if (typeof effort === 'string' && effort.length > 0 && !pairs.has(level)) pairs.set(level, effort);
    }
  }
  return [...pairs.entries()]
    .sort((a, b) => LEVEL_ORDER.indexOf(a[0]) - LEVEL_ORDER.indexOf(b[0]))
    .map(([id, effort]) => ({ id, effort }));
}

/** Чистое ядро: конфиг Pi + каталог Pi + ключи → каталог
 *  (тестируется без ФС). */
export function buildCatalog(
  modelsFile: PiModelsFile | null,
  store: PiStoreFile | null,
  keys: Record<string, string | undefined>,
): SummaryCatalog {
  const providers: CatalogProvider[] = [];
  for (const [id, def] of Object.entries(PROVIDERS)) {
    const provider = modelsFile?.providers?.[id];
    if (!provider) continue;
    if (!keys[id] && id !== 'ollama') continue;
    const models = (provider.models ?? [])
      .map((model) => toCatalogModel(id, provider, model, store))
      .filter((model): model is CatalogModel => model !== null);
    if (models.length > 0) providers.push({ id, name: def.name, models });
  }
  return { providers, loadedAt: new Date().toISOString() };
}

function loadPiCatalog(): { catalog: SummaryCatalog; modelsFile: PiModelsFile | null; auth: PiAuthFile } {
  const { modelsFile, store, auth } = readPiConfig();
  const keys: Record<string, string | undefined> = {};
  for (const id of Object.keys(PROVIDERS)) {
    keys[id] = providerApiKey(id, auth, modelsFile?.providers?.[id]);
  }

  return { catalog: buildCatalog(modelsFile, store, keys), modelsFile, auth };
}

/** Провайдеры и модели, доступные саммаризатору (из явно заданного Pi-каталога). */
export function loadSummaryCatalog(): SummaryCatalog {
  return loadPiCatalog().catalog;
}

export interface CompletionTarget {
  provider: string;
  model: string;
  baseUrl: string;
  /** null — не отправлять reasoning_effort (у модели нет уровней). */
  reasoningEffort: string | null;
  apiKey: string | undefined;
  /** Провайдерские заголовки (opencode-шлюзу нужна сессия). */
  headers: Record<string, string>;
}

/** Настройки → параметры запроса. null, если провайдер/модель недоступны
 *  или выбранный уровень у модели отсутствует. */
export function resolveSummaryTarget(settings: {
  provider: string;
  model: string;
  reasoningLevel: string | null;
}): CompletionTarget | null {
  const { catalog, modelsFile, auth } = loadPiCatalog();
  const provider = catalog.providers.find((entry) => entry.id === settings.provider);
  const model = provider?.models.find((entry) => entry.id === settings.model);
  if (!provider || !model) return null;
  const level = settings.reasoningLevel ? model.levels.find((entry) => entry.id === settings.reasoningLevel) : undefined;
  if (settings.reasoningLevel && !level) return null;

  return {
    provider: provider.id,
    model: model.id,
    baseUrl: model.baseUrl,
    reasoningEffort: level?.effort ?? null,
    apiKey: providerApiKey(provider.id, auth, modelsFile?.providers?.[provider.id]),
    headers: PROVIDER_HEADERS[provider.id]?.() ?? {},
  };
}

/** Дефолтный уровень для модели: xhigh → high → medium → первый. */
export function defaultReasoningLevel(model: CatalogModel | undefined): string | null {
  if (!model || model.levels.length === 0) return null;
  for (const preferred of ['xhigh', 'high', 'medium', 'low', 'max']) {
    if (model.levels.some((level) => level.id === preferred)) return preferred;
  }
  return model.levels[0].id;
}
