import { describe, expect, it } from 'vitest';
import { sourceDefinitions } from '../config/sources';
import { sourceRefreshers } from './index';

describe('retired R4 catalog', () => {
  it('is not configured as an active source and cannot be refreshed from historical rows', async () => {
    expect(sourceDefinitions.some((source) => source.sourceKey === 'r4-models')).toBe(false);
    await expect(sourceRefreshers.r4.refresh({} as Parameters<typeof sourceRefreshers.r4.refresh>[0]))
      .rejects.toThrow('R4 catalog source removed');
  });
});
