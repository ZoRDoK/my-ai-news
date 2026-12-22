import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getFreeModelVisibility, isFreeModelEnabled, parseFreeModelVisibility, setFreeModelEnabled } from './freeModelVisibility';

/** Мини-хранилище единственной строки app_settings, которую читает модуль.
 *  `transaction` выполняет колбэк с тем же хранилищем — так проверяется
 *  путь с блокировкой строки (`insert … do nothing` → `select … for update`
 *  → `update`) без БД. */
const dbState = vi.hoisted(() => ({
  stored: undefined as unknown,
  storedKey: null as string | null,
  writes: 0,
}));

vi.mock('../db/client', () => {
  const tx = {
    insert: () => ({
      values: () => ({
        onConflictDoNothing: async () => {},
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (dbState.stored === undefined ? [] : [{ value: dbState.stored }]),
          for: async () => (dbState.stored === undefined ? [] : [{ value: dbState.stored }]),
        }),
      }),
    }),
    update: () => ({
      set: (row: { value: unknown }) => ({
        where: async () => {
          dbState.storedKey = 'freeModelVisibility';
          dbState.stored = row.value;
          dbState.writes += 1;
        },
      }),
    }),
  };

  return {
    db: {
      ...tx,
      transaction: async (fn: (handle: typeof tx) => Promise<unknown>) => fn(tx),
    },
  };
});

beforeEach(() => {
  dbState.stored = undefined;
  dbState.storedKey = null;
  dbState.writes = 0;
});

describe('parseFreeModelVisibility', () => {
  it('отсутствующее или битое значение — пустой список выключенных', () => {
    expect(parseFreeModelVisibility(undefined)).toEqual({ disabled: [] });
    expect(parseFreeModelVisibility(null)).toEqual({ disabled: [] });
    expect(parseFreeModelVisibility({ disabled: 'vendor/model' })).toEqual({ disabled: [] });
    expect(parseFreeModelVisibility({ value: 1 })).toEqual({ disabled: [] });
  });

  it('оставляет только непустые строки, схлопывает дубли и сортирует', () => {
    expect(parseFreeModelVisibility({ disabled: ['b/model', 'a/model', 'b/model', '', 7] }))
      .toEqual({ disabled: ['a/model', 'b/model'] });
  });
});

describe('isFreeModelEnabled', () => {
  it('новая модель по умолчанию включена: отсутствие id в списке = включена', () => {
    const visibility = { disabled: ['vendor/disabled'] };
    expect(isFreeModelEnabled(visibility, 'vendor/brand-new')).toBe(true);
    expect(isFreeModelEnabled(visibility, 'vendor/disabled')).toBe(false);
  });
});

describe('видимость фри-моделей в app_settings', () => {
  it('без сохранённой строки всё включено и ничего не пишется', async () => {
    expect(await getFreeModelVisibility()).toEqual({ disabled: [] });
    expect(dbState.writes).toBe(0);
  });

  it('выключение и включение модели переживают перезапуск (перечитывание из БД)', async () => {
    expect(await setFreeModelEnabled('vendor/promo', false)).toEqual({ disabled: ['vendor/promo'] });

    // «Перезапуск»: состояние читается заново из хранилища, а не из памяти.
    expect(await getFreeModelVisibility()).toEqual({ disabled: ['vendor/promo'] });

    await setFreeModelEnabled('vendor/other', false);
    await setFreeModelEnabled('vendor/promo', true);
    expect(await getFreeModelVisibility()).toEqual({ disabled: ['vendor/other'] });
  });

  it('сливает переключение с уже сохранёнными выключениями (транзакция, а не перезапись)', async () => {
    // Соседняя вкладка уже успела выключить другую модель — второе
    // переключение не должно её потерять.
    dbState.stored = { disabled: ['google/gemini-3-pro-preview'] };

    await setFreeModelEnabled('qwen/qwen4-flash', false);

    expect(await getFreeModelVisibility()).toEqual({
      disabled: ['google/gemini-3-pro-preview', 'qwen/qwen4-flash'],
    });
  });

  it('пишет только свой ключ', async () => {
    await setFreeModelEnabled('vendor/promo', false);
    // Upsert/update адресуется ключом freeModelVisibility: чужие строки
    // app_settings (сводка, лимиты показа, история сканера) не затрагиваются.
    expect(dbState.storedKey).toBe('freeModelVisibility');
    expect(dbState.writes).toBe(1);
  });
});
