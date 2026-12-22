/** Настройки: саммаризатор (GET/PATCH + POST /refresh) и лимит показа
 *  материалов в списках дашборда (GET/PATCH /display-limits). */

import { Hono } from 'hono';
import { getFeedDisplayLimits, parseFeedDisplayLimits, saveFeedDisplayLimits } from '../displayLimits';
import { loadSummaryCatalog } from '../../summaries/catalog';
import { getSummarySettings, parseSummarySettingsPayload, saveSummarySettings, validateSummarySettings } from '../../summaries/settings';

export const settingsRoute = new Hono();

settingsRoute.get('/display-limits', async (c) => {
  return c.json({ limits: await getFeedDisplayLimits() });
});

settingsRoute.patch('/display-limits', async (c) => {
  const parsed = parseFeedDisplayLimits(await c.req.json().catch(() => null));
  if (!parsed) {
    return c.json({ error: 'expected { default: 1..50, overrides: { [sourceKey]: 1..50 } }' }, 400);
  }
  await saveFeedDisplayLimits(parsed);
  return c.json({ limits: parsed });
});

settingsRoute.get('/summary', async (c) => {
  const settings = await getSummarySettings();
  const catalog = loadSummaryCatalog();
  return c.json({ settings, providers: catalog.providers, loadedAt: catalog.loadedAt });
});

settingsRoute.patch('/summary', async (c) => {
  const parsed = parseSummarySettingsPayload(await c.req.json().catch(() => null));
  if (!parsed) return c.json({ error: 'expected { provider, model, reasoningLevel }' }, 400);

  const catalog = loadSummaryCatalog();
  if (!validateSummarySettings(parsed, catalog)) {
    return c.json({ error: `target not in the Pi catalog: ${parsed.provider}/${parsed.model}` }, 400);
  }
  await saveSummarySettings(parsed);
  return c.json({ settings: parsed, providers: catalog.providers, loadedAt: catalog.loadedAt });
});

settingsRoute.post('/summary/refresh', async (c) => {
  const catalog = loadSummaryCatalog();
  const settings = await getSummarySettings();
  return c.json({
    settings,
    providers: catalog.providers,
    loadedAt: catalog.loadedAt,
    valid: validateSummarySettings(settings, catalog),
  });
});
