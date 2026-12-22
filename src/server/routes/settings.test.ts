import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SummaryCatalog } from '../../summaries/catalog';
import type { SummarySettings } from '../../summaries/settings';
import { settingsRoute } from './settings';

const calls = vi.hoisted(() => ({
  loadCatalog: vi.fn(),
  getSettings: vi.fn(),
  validateSettings: vi.fn(),
  saveSettings: vi.fn(),
}));

vi.mock('../../summaries/catalog', () => ({
  loadSummaryCatalog: calls.loadCatalog,
}));

vi.mock('../../summaries/settings', () => ({
  getSummarySettings: calls.getSettings,
  validateSummarySettings: calls.validateSettings,
  saveSummarySettings: calls.saveSettings,
  parseSummarySettingsPayload: vi.fn(),
}));

vi.mock('../displayLimits', () => ({
  getFeedDisplayLimits: vi.fn(),
  parseFeedDisplayLimits: vi.fn(),
  saveFeedDisplayLimits: vi.fn(),
}));

const settings: SummarySettings = { provider: 'opencode', model: 'test-model', reasoningLevel: 'high' };
const catalog: SummaryCatalog = {
  loadedAt: '2026-10-22T00:00:00.000Z',
  providers: [{
    id: 'opencode',
    name: 'OpenCode Zen',
    models: [{ id: 'test-model', name: 'Test', baseUrl: 'https://example.invalid', levels: [{ id: 'high', effort: 'high' }] }],
  }],
};

const app = new Hono();
app.route('/settings', settingsRoute);
const onError = vi.fn();
app.onError((error, c) => {
  onError(error);
  return c.text('Internal Server Error', 500);
});

beforeEach(() => {
  vi.resetAllMocks();
  calls.loadCatalog.mockReturnValue(catalog);
  calls.getSettings.mockResolvedValue(settings);
  calls.validateSettings.mockReturnValue(true);
});

describe('summary settings catalog', () => {
  it('loads the catalog once for GET and preserves the response fields', async () => {
    const response = await app.request('/settings/summary');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ settings, providers: catalog.providers, loadedAt: catalog.loadedAt });
    expect(calls.loadCatalog).toHaveBeenCalledTimes(1);
    expect(calls.getSettings).toHaveBeenCalledTimes(1);
    expect(calls.saveSettings).not.toHaveBeenCalled();
  });

  it.each([true, false])('refreshes once and returns valid=%s without saving settings', async (valid) => {
    calls.validateSettings.mockReturnValue(valid);

    const response = await app.request('/settings/summary/refresh', { method: 'POST' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ settings, providers: catalog.providers, loadedAt: catalog.loadedAt, valid });
    expect(calls.loadCatalog).toHaveBeenCalledTimes(1);
    expect(calls.getSettings).toHaveBeenCalledTimes(1);
    expect(calls.validateSettings).toHaveBeenCalledExactlyOnceWith(settings, catalog);
    expect(calls.saveSettings).not.toHaveBeenCalled();
  });

  it('returns an error instead of a catalog when loading fails', async () => {
    const error = new Error('catalog unavailable');
    calls.loadCatalog.mockImplementation(() => { throw error; });

    const response = await app.request('/settings/summary/refresh', { method: 'POST' });

    expect(response.status).toBe(500);
    expect(await response.text()).toBe('Internal Server Error');
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(calls.loadCatalog).toHaveBeenCalledTimes(1);
    expect(calls.getSettings).not.toHaveBeenCalled();
    expect(calls.validateSettings).not.toHaveBeenCalled();
    expect(calls.saveSettings).not.toHaveBeenCalled();
  });

  it('returns an error instead of valid settings when the settings read fails', async () => {
    const error = new Error('settings unavailable');
    calls.getSettings.mockRejectedValue(error);

    const response = await app.request('/settings/summary/refresh', { method: 'POST' });

    expect(response.status).toBe(500);
    expect(await response.text()).toBe('Internal Server Error');
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(calls.loadCatalog).toHaveBeenCalledTimes(1);
    expect(calls.getSettings).toHaveBeenCalledTimes(1);
    expect(calls.validateSettings).not.toHaveBeenCalled();
    expect(calls.saveSettings).not.toHaveBeenCalled();
  });
});
