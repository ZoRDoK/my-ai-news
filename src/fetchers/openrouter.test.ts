import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenRouterModelsRefresher } from './openrouter';
import { classifyFreeModel, EMPTY_FREE_MODEL_SCAN_STATE, type FreeModelScanState } from './freeModels';
import type { FreeModelScanStateStorage } from './freeModelScanState';
import type { ModelRow } from './repositories';
import type { SourceConfig } from '../db/schema';

// Пул БД (и требование DATABASE_URL из .env) тесту не нужен: репозиторий и
// хранилище состояния подменены фейками, ни одного запроса тест не делает.
vi.mock('../db/client', () => ({ db: {} }));

type CatalogueModel = { id: string; name?: string; created?: number; prompt?: string };

const catalogue = (...models: CatalogueModel[]) => ({
  data: models.map((model) => ({
    id: model.id,
    name: model.name ?? model.id,
    created: model.created ?? 1_700_000_000,
    architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    pricing: { prompt: model.prompt ?? '0' },
  })),
});

const T0 = new Date('2026-10-29T06:00:00.000Z');
const T1 = new Date('2026-10-29T12:00:00.000Z');
const T2 = new Date('2026-10-29T18:00:00.000Z');

class FakeModelStorage {
  readonly savedPrices = new Map<string, number | null>();
  readonly upserts: ModelRow[][] = [];
  readonly calls: string[] = [];

  inputCosts = async (): Promise<Map<string, number | null>> => {
    this.calls.push('inputCosts');
    return new Map(this.savedPrices);
  };

  upsertMany = async (rows: ModelRow[]): Promise<number> => {
    this.calls.push('upsertMany');
    this.upserts.push(rows);
    for (const row of rows) this.savedPrices.set(row.externalId, row.inputCostPerMillion ?? null);
    return rows.length;
  };
}

class FakeFreeState implements FreeModelScanStateStorage {
  state: FreeModelScanState = EMPTY_FREE_MODEL_SCAN_STATE;
  readonly saves: FreeModelScanState[] = [];

  load = async (): Promise<FreeModelScanState> => this.state;

  save = async (state: FreeModelScanState): Promise<void> => {
    this.state = state;
    this.saves.push(state);
  };
}

const source = { id: 11, sourceKey: 'openrouter-models', type: 'openrouter', url: 'https://openrouter.ai/api/v1/models' } as SourceConfig;

function makeRefresher(payload: unknown, models = new FakeModelStorage(), freeState = new FakeFreeState()) {
  const http = { fetchJson: async <T>() => payload as T };
  return { refresher: new OpenRouterModelsRefresher(http, models, freeState), models, freeState };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('OpenRouterModelsRefresher', () => {
  it('нормализует цену к 1M токенов и пишет каталог', async () => {
    const { refresher, models } = makeRefresher(catalogue(
      { id: 'vendor/model', prompt: '0.000003' },
      { id: 'vendor/ultra-cheap', prompt: '0.0000000005' },
      { id: 'vendor/model:free', prompt: '0' },
    ));

    const result = await refresher.refresh(source);

    expect(result.count).toBe(3);
    const rows = models.upserts[0];
    const prices = new Map(rows.map((row) => [row.externalId, row.inputCostPerMillion]));
    expect(prices.get('vendor/model')).toBe(3);
    // 5e-10 USD/токен = $0.0005 за 1M: это «почти бесплатная» категория.
    expect(prices.get('vendor/ultra-cheap')).toBeCloseTo(0.0005, 12);
    expect(prices.get('vendor/model:free')).toBe(0);

    const categories = new Map(rows.map((row) => [row.externalId, classifyFreeModel({ externalId: row.externalId, inputCostPerMillion: row.inputCostPerMillion ?? null })]));
    expect(categories.get('vendor/model')).toBeNull();
    expect(categories.get('vendor/ultra-cheap')).toBe('almost-free');
    expect(categories.get('vendor/model:free')).toBe('free');
  });

  it('ровно граничная цена из каталога не попадает в «почти бесплатные»', async () => {
    // prompt = 1e-9 USD/токен → ровно $0.001 за 1M: граница не включается
    // (проверяем float-путь, а не только литерал константы).
    const { refresher, models } = makeRefresher(catalogue({ id: 'vendor/edge', prompt: '0.000000001' }));

    await refresher.refresh(source);

    const [row] = models.upserts[0];
    expect(row.inputCostPerMillion).toBe(0.001);
    expect(classifyFreeModel({ externalId: row.externalId, inputCostPerMillion: row.inputCostPerMillion ?? null })).toBeNull();
  });

  it('читает сохранённые цены до upsert — иначе переход не отличить от первого появления', async () => {
    const { refresher, models } = makeRefresher(catalogue({ id: 'vendor/model', prompt: '0' }));

    await refresher.refresh(source);

    expect(models.calls).toEqual(['inputCosts', 'upsertMany']);
  });

  it('первое появление бесплатной модели не считается переходом с платной', async () => {
    const { refresher, freeState } = makeRefresher(catalogue(
      { id: 'vendor/new-free', prompt: '0' },
      { id: 'vendor/paid', prompt: '0.000002' },
    ));

    await refresher.refresh(source);

    expect(freeState.saves).toHaveLength(2);
    expect(freeState.state.freeSince).toEqual({});
  });

  it('ловит переход платной модели в ноль и не сдвигает время повторными проходами', async () => {
    const { refresher, models, freeState } = makeRefresher(catalogue({ id: 'vendor/promo', prompt: '0.000002' }));

    await refresher.refresh(source);
    expect(freeState.state.freeSince).toEqual({});

    // Повторный проход: та же цена, время не пишется.
    vi.setSystemTime(T1);
    await refresher.refresh(source);
    expect(freeState.state.freeSince).toEqual({});

    // Цена пришла нулевой — переход фиксируется моментом прохода.
    vi.setSystemTime(T2);
    const freePayload = catalogue({ id: 'vendor/promo', prompt: '0' });
    const free = makeRefresher(freePayload, models, freeState);
    await free.refresher.refresh(source);
    expect(freeState.state.freeSince).toEqual({ 'vendor/promo': T2.toISOString() });

    // Дальше цена остаётся нулевой: зафиксированное время не переписывается.
    const later = new Date('2026-10-30T00:00:00.000Z');
    vi.setSystemTime(later);
    await free.refresher.refresh(source);
    expect(freeState.state.freeSince).toEqual({ 'vendor/promo': T2.toISOString() });
  });

  it('исчезновение модели состояние не меняет, возврат бесплатной — переход', async () => {
    const storage = new FakeModelStorage();
    const freeState = new FakeFreeState();

    const paid = makeRefresher(catalogue({ id: 'gone/model', prompt: '0.000001' }), storage, freeState);
    await paid.refresher.refresh(source);
    expect(freeState.state.freeSince).toEqual({});

    vi.setSystemTime(T1);
    const absent = makeRefresher(catalogue({ id: 'other/model', prompt: '0.000001' }), storage, freeState);
    await absent.refresher.refresh(source);
    expect(freeState.state.freeSince).toEqual({});

    vi.setSystemTime(T2);
    const returned = makeRefresher(catalogue({ id: 'gone/model', prompt: '0' }), storage, freeState);
    await returned.refresher.refresh(source);
    expect(freeState.state.freeSince).toEqual({ 'gone/model': T2.toISOString() });
  });

  it('первый проход фиксирует текущие модели с текстовым входом и сохраняет будущие исчезновения', async () => {
    const storage = new FakeModelStorage();
    const freeState = new FakeFreeState();
    const first = makeRefresher({ data: [
      { id: 'text/model', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, pricing: { prompt: '0' } },
      { id: 'audio/model', architecture: { input_modalities: ['audio'], output_modalities: ['text'] }, pricing: { prompt: '0' } },
      { id: 'unknown/model', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0' } },
    ] }, storage, freeState);
    await first.refresher.refresh(source);
    expect(freeState.state.textInputs).toEqual({ 'text/model': true, 'audio/model': false, 'unknown/model': false });
    expect(freeState.state.textInputs?.['old/gone']).toBeUndefined();

    const next = makeRefresher(catalogue({ id: 'new/model' }), storage, freeState);
    await next.refresher.refresh(source);
    expect(freeState.state.textInputs?.['text/model']).toBe(true);
    expect(freeState.state.textInputs?.['new/model']).toBe(true);
  });

  it('не обновляет список текстовых моделей при ошибке записи каталога', async () => {
    const storage = new FakeModelStorage();
    storage.upsertMany = async () => { throw new Error('write failed'); };
    const freeState = new FakeFreeState();
    freeState.state = { freeSince: {}, textInputs: { 'old/model': true } };
    const { refresher } = makeRefresher(catalogue({ id: 'new/model' }), storage, freeState);

    await expect(refresher.refresh(source)).rejects.toThrow('write failed');
    expect(freeState.state.textInputs).toEqual({ 'old/model': true });
  });

  it('пустой каталог — ошибка обновления без записи состояния и строк', async () => {
    const { refresher, models, freeState } = makeRefresher({ data: [] });

    await expect(refresher.refresh(source)).rejects.toThrow('OpenRouter returned no text models');

    expect(models.upserts).toHaveLength(0);
    expect(freeState.saves).toHaveLength(0);
  });
});
