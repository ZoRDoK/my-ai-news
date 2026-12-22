import { beforeEach, describe, expect, it, vi } from 'vitest';
import { freeModelsRoute, parseEnabledPayload } from './freeModels';

/** Каталог и app_settings замоканы: маршрут проверяется целиком (декодирование
 *  id, 200/404/400, запись видимости), но без .env, пула и рабочей БД. */
const dbState = vi.hoisted(() => ({
  /** Строки, которые вернёт проверка «модель есть в каталоге». */
  catalogueRows: [] as { externalId: string }[],
  disabled: new Set<string>(),
}));

vi.mock('../../db/client', () => {
  const tx = {
    insert: () => ({ values: () => ({ onConflictDoNothing: async () => {} }) }),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => dbState.catalogueRows,
          for: async () => [{ value: { disabled: [...dbState.disabled] } }],
        }),
      }),
    }),
    update: () => ({
      set: (row: { value: { disabled: string[] } }) => ({
        where: async () => {
          dbState.disabled = new Set(row.value.disabled);
        },
      }),
    }),
  };

  return {
    db: { ...tx, transaction: async (fn: (handle: typeof tx) => Promise<unknown>) => fn(tx) },
  };
});

const patch = (externalId: string, body: unknown) =>
  freeModelsRoute.request(`/models/${encodeURIComponent(externalId)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  dbState.catalogueRows = [];
  dbState.disabled = new Set();
});

describe('parseEnabledPayload', () => {
  it('принимает только булево enabled', () => {
    expect(parseEnabledPayload({ enabled: false })).toEqual({ ok: true, enabled: false });
    expect(parseEnabledPayload({ enabled: true })).toEqual({ ok: true, enabled: true });
  });

  it('отклоняет мусор и отсутствующее поле', () => {
    expect(parseEnabledPayload(null)).toEqual({ ok: false, error: 'body must be a JSON object' });
    expect(parseEnabledPayload('enabled')).toEqual({ ok: false, error: 'body must be a JSON object' });
    expect(parseEnabledPayload({})).toEqual({ ok: false, error: 'enabled must be a boolean' });
    expect(parseEnabledPayload({ enabled: 'false' })).toEqual({ ok: false, error: 'enabled must be a boolean' });
  });
});

describe('PATCH /models/:externalId', () => {
  it('выключает модель с «/» и «:» в id: 200 и декодированный id в ответе', async () => {
    const externalId = 'google/gemini-3-pro-preview:free';
    dbState.catalogueRows = [{ externalId }];

    const response = await patch(externalId, { enabled: false });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      model: { externalId, enabled: false },
      visibility: { disabled: [externalId] },
    });
  });

  it('включает обратно и сохраняет остальные выключения', async () => {
    const externalId = 'qwen/qwen4-flash';
    dbState.catalogueRows = [{ externalId }];
    dbState.disabled = new Set(['google/gemini-3-pro-preview:free']);

    const response = await patch(externalId, { enabled: false });
    expect(response.status).toBe(200);
    expect([...dbState.disabled].sort()).toEqual(['google/gemini-3-pro-preview:free', externalId]);

    const enabledResponse = await patch(externalId, { enabled: true });
    expect(enabledResponse.status).toBe(200);
    await expect(enabledResponse.json()).resolves.toEqual({
      model: { externalId, enabled: true },
      visibility: { disabled: ['google/gemini-3-pro-preview:free'] },
    });
  });

  it('неизвестный id — 404 без записи настроек', async () => {
    dbState.catalogueRows = [];

    const response = await patch('vendor/unknown:free', { enabled: false });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'unknown model: vendor/unknown:free' });
    expect(dbState.disabled.size).toBe(0);
  });

  it('не-булево в теле — 400 (запись не выполняется)', async () => {
    dbState.catalogueRows = [{ externalId: 'vendor/model' }];

    const response = await patch('vendor/model', { enabled: 'no' });

    expect(response.status).toBe(400);
    expect(dbState.disabled.size).toBe(0);
  });
});
