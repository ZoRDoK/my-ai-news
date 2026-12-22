import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { opencodeGoModels } from '../db/schema';
import { OpencodeGoModelRepository, opencodeGoChangeNote, type OpencodeGoModelRow } from './repositories';

type Insert = typeof opencodeGoModels.$inferInsert;
type Select = typeof opencodeGoModels.$inferSelect;
type Update = { dataChangedAt: SQL; dataChangeNote: SQL; visible?: boolean };

const writes = vi.hoisted(() => ({ existing: [] as Select[], inserts: [] as Insert[], updates: [] as Update[] }));
vi.mock('../db/client', () => ({
  db: {
    transaction: async (run: (tx: unknown) => Promise<void>) => run({
      select: () => ({
        from: () => ({
          where: async () => writes.existing,
        }),
      }),
      insert: () => ({
        values: (row: Insert) => ({
          onConflictDoUpdate: async ({ set }: { set: Update }) => {
            writes.inserts.push(row);
            writes.updates.push(set);
          },
        }),
      }),
    }),
  },
}));

const model: OpencodeGoModelRow = {
  sourceConfigId: null,
  externalId: 'test-model',
  name: 'Test',
  url: 'https://opencode.ai/docs/go/',
  monthlyLimitUsd: 15,
  monthlyLimitOriginalUsd: null,
  monthlyLimitNote: null,
  outputPrices: [{ label: null, value: 0.5, original: null, note: null }],
  requestsPer5h: 1000,
  requestsPer5hOriginal: null,
  costPerSession: null,
  visible: true,
  sortOrder: 0,
};

/** Full DB row with bookkeeping fields the repository reads for the diff. */
const existingRow = (overrides: Partial<Select> = {}): Select => ({
  id: 1,
  sourceConfigId: null,
  externalId: model.externalId,
  name: model.name,
  url: model.url,
  monthlyLimitUsd: model.monthlyLimitUsd,
  monthlyLimitOriginalUsd: model.monthlyLimitOriginalUsd,
  monthlyLimitNote: model.monthlyLimitNote,
  outputPrices: model.outputPrices,
  requestsPer5h: model.requestsPer5h,
  requestsPer5hOriginal: model.requestsPer5hOriginal,
  costPerSession: null,
  dataChangedAt: new Date('2026-09-19T00:00:00Z'),
  dataChangeNote: 'предыдущее изменение',
  lastSeenAt: new Date('2026-09-19T00:00:00Z'),
  firstSeenAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-19T00:00:00Z'),
  visible: true,
  sortOrder: 0,
  ...overrides,
});

beforeEach(() => {
  writes.existing = [];
  writes.inserts.length = 0;
  writes.updates.length = 0;
});

describe('OpenCode Go change timestamp', () => {
  it('timestamps newly discovered models with the observation time', async () => {
    const seenAt = new Date('2026-09-20T12:00:00Z');
    expect(await new OpencodeGoModelRepository().upsertMany([model], seenAt)).toBe(1);
    expect(writes.inserts[0]).toMatchObject({ dataChangedAt: seenAt, lastSeenAt: seenAt });
    expect(writes.updates[0]).not.toHaveProperty('visible');
  });

  it('compares all displayed fields atomically and NULL-safely, excluding bookkeeping', async () => {
    await new OpencodeGoModelRepository().upsertMany([model], new Date());
    const { sql } = new PgDialect().sqlToQuery(writes.updates[0].dataChangedAt);
    expect(sql).toContain('is distinct from row(');
    expect(sql).toContain('then excluded.data_changed_at else "opencode_go_models"."data_changed_at" end');
    for (const field of [
      'name', 'url', 'monthly_limit_usd', 'monthly_limit_original_usd', 'monthly_limit_note',
      'output_prices', 'requests_per_5h', 'requests_per_5h_original',
    ]) {
      expect(sql).toContain(`"opencode_go_models"."${field}"`);
      expect(sql).toContain(`excluded.${field}`);
    }
    for (const field of ['cost_per_session', 'visible', 'sort_order', 'source_config_id', 'last_seen_at', 'updated_at']) {
      expect(sql).not.toContain(field);
    }
  });

  it('updates the note under the same row() condition as the timestamp', async () => {
    await new OpencodeGoModelRepository().upsertMany([model], new Date());
    const dialect = new PgDialect();
    const timestamp = dialect.sqlToQuery(writes.updates[0].dataChangedAt);
    const note = dialect.sqlToQuery(writes.updates[0].dataChangeNote);

    expect(note.sql.split(' then ')[0]).toBe(timestamp.sql.split(' then ')[0]);
    expect(note.params).toEqual(timestamp.params);
    expect(note.sql).toContain('is distinct from row(');
    expect(note.sql).toContain('then excluded.data_change_note else "opencode_go_models"."data_change_note" end');
  });
});

describe('opencodeGoChangeNote', () => {
  it('marks rows unseen before as new models', () => {
    expect(opencodeGoChangeNote(undefined, model)).toBe('новая модель');
  });

  it('returns null when the displayed data did not change', () => {
    expect(opencodeGoChangeNote(existingRow(), model)).toBeNull();
  });

  it('documents each changed field as «label: old → new»', () => {
    const note = opencodeGoChangeNote(
      existingRow({ monthlyLimitUsd: 20, requestsPer5h: 500 }),
      { ...model, monthlyLimitUsd: 15, requestsPer5h: 1000 },
    );
    expect(note).toBe('лимит $/мес: $20 → $15; запросов/5ч: 500 → 1000');
  });

  it('formats changed output-price variants with their labels', () => {
    const note = opencodeGoChangeNote(
      existingRow({ outputPrices: [{ label: 'Off-Peak', value: 1.2, original: null, note: null }] }),
      { ...model, outputPrices: [{ label: 'Off-Peak', value: 0.9, original: null, note: null }] },
    );
    expect(note).toBe('выход $/1M: Off-Peak $1.2 → Off-Peak $0.9');
  });

  it('ignores costPerSession drift by design (live /data metric)', () => {
    const note = opencodeGoChangeNote(existingRow({ costPerSession: 0.42 }), model);
    expect(note).toBeNull();
  });

  it('writes the new-model note into the insert and the diff into the update path', async () => {
    writes.existing = [existingRow({ monthlyLimitUsd: 20 })];
    await new OpencodeGoModelRepository().upsertMany([model], new Date());
    expect(writes.inserts[0]).toMatchObject({ dataChangeNote: 'лимит $/мес: $20 → $15' });
  });
});
