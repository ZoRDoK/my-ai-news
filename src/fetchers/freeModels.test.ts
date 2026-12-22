import { describe, expect, it } from 'vitest';
import {
  ALMOST_FREE_MAX_INPUT_USD_PER_MILLION,
  applyFreeModelScan,
  classifyFreeModel,
  compareFreeModels,
  EMPTY_FREE_MODEL_SCAN_STATE,
  FREE_VARIANT_SUFFIX,
  parseFreeModelScanState,
  type FreeModelCandidate,
} from './freeModels';

const model = (externalId: string, inputCostPerMillion: number | null): FreeModelCandidate => ({
  externalId,
  inputCostPerMillion,
});

const scan = (
  state: Parameters<typeof applyFreeModelScan>[0],
  savedPrices: [string, number | null][],
  observed: FreeModelCandidate[],
  seenAt: string,
) => applyFreeModelScan(state, new Map(savedPrices), observed, new Date(seenAt));

describe('classifyFreeModel', () => {
  it('splits zero-price variants by the :free suffix', () => {
    expect(classifyFreeModel(model('deepseek/deepseek-r1:free', 0))).toBe('free');
    expect(FREE_VARIANT_SUFFIX).toBe(':free');
    // Нулевая цена без суффикса — промо, а не постоянная бесплатность.
    expect(classifyFreeModel(model('google/gemini-3-pro-preview', 0))).toBe('temporary-free');
  });

  it('treats only positive prices below the threshold as almost free', () => {
    expect(classifyFreeModel(model('cheap/micro', 0.0004))).toBe('almost-free');
    expect(classifyFreeModel(model('cheap/edge-below', ALMOST_FREE_MAX_INPUT_USD_PER_MILLION * 0.999))).toBe('almost-free');
    // Граница не включается: «меньше $0.001 за 1M», а не «не больше».
    expect(classifyFreeModel(model('cheap/edge', ALMOST_FREE_MAX_INPUT_USD_PER_MILLION))).toBeNull();
    expect(classifyFreeModel(model('cheap/above', 0.0011))).toBeNull();
    expect(classifyFreeModel(model('regular/model', 3))).toBeNull();
  });

  it('не угадывает категорию по неизвестной или отрицательной цене', () => {
    expect(classifyFreeModel(model('unknown/price', null))).toBeNull();
    expect(classifyFreeModel(model('broken/price', Number.NaN))).toBeNull();
    expect(classifyFreeModel(model('negative/price', -1))).toBeNull();
  });

  it('порог задан в USD за 1M токенов — в единицах каталога это 1e-9 за токен', () => {
    expect(ALMOST_FREE_MAX_INPUT_USD_PER_MILLION).toBe(0.001);
    expect(ALMOST_FREE_MAX_INPUT_USD_PER_MILLION / 1_000_000).toBeCloseTo(1e-9, 15);
  });
});

describe('compareFreeModels', () => {
  const entry = (externalId: string, category: 'temporary-free' | 'free' | 'almost-free', createdAtSource: string | null) => ({
    externalId,
    category,
    createdAtSource,
  });

  it('сортирует все категории по дате создания, новые первыми', () => {
    const sorted = [
      entry('almost/old', 'almost-free', '2026-01-01T00:00:00.000Z'),
      entry('free/new', 'free', '2026-05-01T00:00:00.000Z'),
      entry('promo/old', 'temporary-free', '2026-02-01T00:00:00.000Z'),
      entry('promo/new', 'temporary-free', '2026-03-01T00:00:00.000Z'),
    ].sort(compareFreeModels);

    expect(sorted.map((row) => row.externalId)).toEqual([
      'free/new',
      'promo/new',
      'promo/old',
      'almost/old',
    ]);
  });

  it('модели без даты создания не переставляются между проходами', () => {
    const sorted = [
      entry('b/model', 'free', null),
      entry('a/model', 'free', null),
    ].sort(compareFreeModels);

    expect(sorted.map((row) => row.externalId)).toEqual(['a/model', 'b/model']);
  });
});

describe('parseFreeModelScanState', () => {
  it('возвращает пустое состояние для мусора и отсутствующей строки', () => {
    expect(parseFreeModelScanState(undefined)).toEqual(EMPTY_FREE_MODEL_SCAN_STATE);
    expect(parseFreeModelScanState(null)).toEqual(EMPTY_FREE_MODEL_SCAN_STATE);
    expect(parseFreeModelScanState({ freeSince: [] })).toEqual(EMPTY_FREE_MODEL_SCAN_STATE);
    expect(parseFreeModelScanState({ freeSince: { 'x/y': 'не дата', '': '2026-10-01T00:00:00.000Z', 'a/b': 5 } }))
      .toEqual(EMPTY_FREE_MODEL_SCAN_STATE);
  });

  it('сохраняет валидные отметки времени', () => {
    const at = '2026-10-29T10:00:00.000Z';
    expect(parseFreeModelScanState({ freeSince: { 'x/y': at } })).toEqual({ freeSince: { 'x/y': at } });
  });
});

describe('applyFreeModelScan', () => {
  it('первое появление бесплатной модели переходом не считает', () => {
    // Модели ещё нет в сохранённых ценах: увидеть ноль впервые ≠ подешеветь.
    const next = scan(EMPTY_FREE_MODEL_SCAN_STATE, [], [model('brand/new:free', 0)], '2026-10-29T10:00:00.000Z');
    expect(next).toEqual({ freeSince: {} });
  });

  it('фиксирует переход платной модели в ноль и не сдвигает его повторными сканами', () => {
    const first = scan(EMPTY_FREE_MODEL_SCAN_STATE, [['google/gemini-3-pro', 1.25]], [model('google/gemini-3-pro', 0)], '2026-10-29T10:00:00.000Z');
    expect(first).toEqual({ freeSince: { 'google/gemini-3-pro': '2026-10-29T10:00:00.000Z' } });

    // Следующий проход: в БД уже лежит 0, время не переписывается.
    const second = scan(first, [['google/gemini-3-pro', 0]], [model('google/gemini-3-pro', 0)], '2026-10-29T16:00:00.000Z');
    expect(second).toEqual(first);
  });

  it('перезаписывает время, если промо вернулось после платного периода', () => {
    const promoStarted = { freeSince: { 'vendor/model': '2026-10-01T00:00:00.000Z' } };
    const next = scan(promoStarted, [['vendor/model', 2]], [model('vendor/model', 0)], '2026-10-29T10:00:00.000Z');
    expect(next.freeSince['vendor/model']).toBe('2026-10-29T10:00:00.000Z');
  });

  it('не трогает состояние, если модель исчезла из каталога, и ловит переход при возврате', () => {
    const paid = scan(EMPTY_FREE_MODEL_SCAN_STATE, [], [model('gone/model', 2)], '2026-10-01T00:00:00.000Z');
    expect(paid).toEqual({ freeSince: {} });

    // Модели нет в ответе каталога: сохранённая цена остаётся платной.
    const absent = scan(paid, [['gone/model', 2]], [], '2026-10-02T00:00:00.000Z');
    expect(absent).toEqual({ freeSince: {} });

    // Вернулась уже бесплатной — переход фиксируется моментом возврата.
    const returned = scan(absent, [['gone/model', 2]], [model('gone/model', 0)], '2026-10-03T00:00:00.000Z');
    expect(returned.freeSince['gone/model']).toBe('2026-10-03T00:00:00.000Z');
  });

  it('не считает переходом модель без сохранённой цены (неизвестно, была ли платной)', () => {
    const next = scan(EMPTY_FREE_MODEL_SCAN_STATE, [['unknown/price', null]], [model('unknown/price', 0)], '2026-10-29T10:00:00.000Z');
    expect(next).toEqual({ freeSince: {} });
  });

  it('не перезаписывает историю при обычном платном скане', () => {
    const state = { freeSince: { 'vendor/other': '2026-10-01T00:00:00.000Z' } };
    const next = scan(state, [['vendor/model', 3]], [model('vendor/model', 1.5)], '2026-10-29T10:00:00.000Z');
    expect(next).toEqual(state);
  });
});
