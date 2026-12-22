import { beforeEach, describe, expect, it, vi } from 'vitest';
import { effectiveFeedDisplayLimit, getFeedDisplayLimits, parseFeedDisplayLimits } from './displayLimits';

const dbState = vi.hoisted(() => ({
  rows: [] as { value: unknown }[],
  insert: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
}));

vi.mock('../db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => dbState.rows }),
      }),
    }),
    insert: dbState.insert,
    update: dbState.update,
    delete: dbState.delete,
  },
}));

beforeEach(() => {
  dbState.rows = [];
  vi.clearAllMocks();
});

describe('parseFeedDisplayLimits', () => {
  it('accepts a default with and without overrides', () => {
    expect(parseFeedDisplayLimits({ default: 5, overrides: {} })).toEqual({ default: 5, overrides: {} });
    expect(parseFeedDisplayLimits({ default: 5, overrides: { 'x-demo-one': 10 } }))
      .toEqual({ default: 5, overrides: { 'x-demo-one': 10 } });
  });

  it('rejects malformed or out-of-range values', () => {
    expect(parseFeedDisplayLimits(null)).toBeNull();
    expect(parseFeedDisplayLimits({ overrides: {} })).toBeNull();
    expect(parseFeedDisplayLimits({ default: 0, overrides: {} })).toBeNull();
    expect(parseFeedDisplayLimits({ default: 51, overrides: {} })).toBeNull();
    expect(parseFeedDisplayLimits({ default: 5.5, overrides: {} })).toBeNull();
    expect(parseFeedDisplayLimits({ default: 5, overrides: { 'x-demo-two': 0 } })).toBeNull();
    expect(parseFeedDisplayLimits({ default: 5, overrides: { 'x-demo-two': '7' } })).toBeNull();
    expect(parseFeedDisplayLimits({ default: 5, overrides: [] })).toBeNull();
  });
});

describe('getFeedDisplayLimits', () => {
  it.each([
    { name: 'missing row', rows: [], expected: { default: 5, overrides: {} } },
    { name: 'null value', rows: [{ value: null }], expected: { default: 5, overrides: {} } },
    { name: 'invalid limits', rows: [{ value: { default: 0, overrides: {} } }], expected: { default: 5, overrides: {} } },
    {
      name: 'saved limits',
      rows: [{ value: { default: 12, overrides: { 'x-demo-one': 7 } } }],
      expected: { default: 12, overrides: { 'x-demo-one': 7 } },
    },
  ])('reads $name without writing settings or source data', async ({ rows, expected }) => {
    dbState.rows = rows;

    await expect(getFeedDisplayLimits()).resolves.toEqual(expected);
    expect(dbState.insert).not.toHaveBeenCalled();
    expect(dbState.update).not.toHaveBeenCalled();
    expect(dbState.delete).not.toHaveBeenCalled();
  });
});

describe('effectiveFeedDisplayLimit', () => {
  const limits = { default: 5, overrides: { 'x-demo-one': 10 } };

  it('uses the override when set and the default otherwise', () => {
    expect(effectiveFeedDisplayLimit(limits, 'x-demo-one')).toBe(10);
    expect(effectiveFeedDisplayLimit(limits, 'x-demo-two')).toBe(5);
    expect(effectiveFeedDisplayLimit(limits, 'reddit-demo')).toBe(5);
  });
});
