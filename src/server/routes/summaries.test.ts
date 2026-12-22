import { describe, expect, it } from 'vitest';
import { parseSummaryRequest } from './summaries';

describe('parseSummaryRequest', () => {
  it('accepts reddit and x_rss with a non-empty external id', () => {
    expect(parseSummaryRequest({ sourceType: 'reddit', externalId: 't3_abc' }))
      .toEqual({ sourceType: 'reddit', externalId: 't3_abc' });
    expect(parseSummaryRequest({ sourceType: 'x_rss', externalId: '2105' }))
      .toEqual({ sourceType: 'x_rss', externalId: '2105' });
  });

  it('rejects unsupported source types and malformed bodies', () => {
    expect(parseSummaryRequest({ sourceType: 'openrouter', externalId: 'x' })).toBeNull();
    expect(parseSummaryRequest({ sourceType: 'reddit', externalId: '' })).toBeNull();
    expect(parseSummaryRequest({ sourceType: 'reddit', externalId: 42 })).toBeNull();
    expect(parseSummaryRequest({ sourceType: 'reddit' })).toBeNull();
    expect(parseSummaryRequest(null)).toBeNull();
    expect(parseSummaryRequest('reddit')).toBeNull();
  });
});
