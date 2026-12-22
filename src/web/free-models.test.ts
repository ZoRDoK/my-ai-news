import { describe, expect, it } from 'vitest';
import { FREE_MODEL_CATEGORY_ORDER } from '../fetchers/freeModels';
import {
  FREE_MODEL_NEW_WINDOW_MS,
  FREE_MODEL_CATEGORY_LABELS,
  formatFreeModelInputCost,
  isNewFreeModel,
  modelParameters,
} from './free-models';

const NOW = Date.parse('2026-10-29T12:00:00.000Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

describe('isNewFreeModel', () => {
  it('помечает модель, впервые увиденную внутри окна, включая границу', () => {
    expect(isNewFreeModel(iso(0), NOW)).toBe(true);
    expect(isNewFreeModel(iso(60 * 60_000), NOW)).toBe(true);
    expect(isNewFreeModel(iso(FREE_MODEL_NEW_WINDOW_MS), NOW)).toBe(true);
  });

  it('снимает метку сразу после окна', () => {
    expect(isNewFreeModel(iso(FREE_MODEL_NEW_WINDOW_MS + 1), NOW)).toBe(false);
    expect(isNewFreeModel(iso(30 * 24 * 60 * 60_000), NOW)).toBe(false);
  });

  it('не выдаёт метку за отсутствующую или битую дату', () => {
    expect(isNewFreeModel(null, NOW)).toBe(false);
    expect(isNewFreeModel('не дата', NOW)).toBe(false);
  });

  it('окно длиннее периода обновления каталога (6 ч), чтобы новинку заметили', () => {
    expect(FREE_MODEL_NEW_WINDOW_MS).toBe(7 * 24 * 60 * 60_000);
  });
});

describe('FREE_MODEL_CATEGORY_LABELS', () => {
  it('подписи категорий в UI на русском', () => {
    expect(FREE_MODEL_CATEGORY_LABELS).toEqual({
      'temporary-free': 'временно бесплатно',
      free: 'бесплатно',
      'almost-free': 'почти бесплатно',
    });
  });

  it('покрывает ровно те категории, что и серверный домен', () => {
    // Порядок групп живёт на сервере, подписи — в UI: ключи не должны разъехаться.
    expect(Object.keys(FREE_MODEL_CATEGORY_LABELS).sort()).toEqual(Object.keys(FREE_MODEL_CATEGORY_ORDER).sort());
  });
});

describe('modelParameters', () => {
  it('показывает только явно указанные размерности', () => {
    expect(modelParameters('qwen/qwen3-235b-a22b:free')).toEqual({ total: '235B', active: '22B' });
    expect(modelParameters('meta/llama-3.3-70b-instruct')).toEqual({ total: '70B', active: null });
    expect(modelParameters('mistral/mixtral-8x7b')).toBeNull();
    expect(modelParameters('openai/gpt-4o')).toBeNull();
  });
});

describe('formatFreeModelInputCost', () => {
  it('ноль остаётся нулём', () => {
    expect(formatFreeModelInputCost(0)).toBe('$0');
  });

  it('малую ненулевую цену не выдаёт за бесплатную', () => {
    expect(formatFreeModelInputCost(0.0004)).toBe('$0.0004');
    expect(formatFreeModelInputCost(0.00005)).toBe('$0.00005');
    expect(formatFreeModelInputCost(0.000001)).toBe('$0.000001');
    // Общий formatCost округлил бы это до «$0.0000» — здесь видно порядок.
    expect(formatFreeModelInputCost(1e-9)).toBe('$1e-9');
  });

  it('обычные цены печатает компактно, неизвестную — тире', () => {
    expect(formatFreeModelInputCost(0.5)).toBe('$0.5');
    expect(formatFreeModelInputCost(1.25)).toBe('$1.25');
    expect(formatFreeModelInputCost(null)).toBe('—');
    expect(formatFreeModelInputCost(Number.NaN)).toBe('—');
  });
});
