/** Item summary API: GET returns the cached row, POST (re)starts generation.
 *  The dashboard polls GET while POST's background generation runs. */

import { Hono } from 'hono';
import type { ItemSummary } from '../../db/schema';
import { getItemSummary, isSummarySourceType, requestItemSummary, type SummarySourceType } from '../../summaries/service';

export const summariesRoute = new Hono();

interface SummaryRequest {
  sourceType: SummarySourceType;
  externalId: string;
}

/** Pure body validation, mirroring the other routes' parse helpers. */
export function parseSummaryRequest(body: unknown): SummaryRequest | null {
  const candidate = body as { sourceType?: unknown; externalId?: unknown } | null;
  if (!isSummarySourceType(candidate?.sourceType)) return null;
  if (typeof candidate.externalId !== 'string' || candidate.externalId.length === 0) return null;
  return { sourceType: candidate.sourceType, externalId: candidate.externalId };
}

function shape(row: ItemSummary) {
  return {
    sourceType: row.sourceType,
    externalId: row.externalId,
    status: row.status,
    summary: row.summary,
    error: row.error,
    model: row.model,
    updatedAt: row.updatedAt.toISOString(),
  };
}

summariesRoute.get('/:sourceType/:externalId', async (c) => {
  const { sourceType, externalId } = c.req.param();
  if (!isSummarySourceType(sourceType)) {
    return c.json({ error: `unsupported source type: ${sourceType}` }, 400);
  }
  const row = await getItemSummary(sourceType, externalId);
  if (!row) return c.json({ error: 'no summary yet' }, 404);
  return c.json(shape(row));
});

summariesRoute.post('/', async (c) => {
  const request = parseSummaryRequest(await c.req.json().catch(() => null));
  if (!request) {
    return c.json({ error: 'expected { sourceType: reddit|x_rss, externalId }' }, 400);
  }
  const row = await requestItemSummary(request.sourceType, request.externalId);
  if (!row) return c.json({ error: 'feed item not found' }, 404);
  return c.json(shape(row));
});
