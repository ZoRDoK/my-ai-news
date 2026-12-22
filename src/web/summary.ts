/** Client for the on-demand item summaries (`/api/summaries`). */

export type SummaryStatus = 'pending' | 'ready' | 'error';

export interface ItemSummary {
  sourceType: string;
  externalId: string;
  status: SummaryStatus;
  summary: string | null;
  error: string | null;
  model: string | null;
  updatedAt: string;
}

/** Cached row or null when nothing was generated yet (404). */
export async function fetchItemSummary(sourceType: string, externalId: string): Promise<ItemSummary | null> {
  const response = await fetch(
    `/api/summaries/${encodeURIComponent(sourceType)}/${encodeURIComponent(externalId)}`,
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`summary GET HTTP ${response.status}`);
  return (await response.json()) as ItemSummary;
}

/** Starts generation (or returns the cached/ready row). */
export async function requestItemSummary(sourceType: string, externalId: string): Promise<ItemSummary> {
  const response = await fetch('/api/summaries', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceType, externalId }),
  });
  if (!response.ok) throw new Error(`summary POST HTTP ${response.status}`);
  return (await response.json()) as ItemSummary;
}
