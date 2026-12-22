import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('Pi catalog default isolation', () => {
  it('ignores a synthetic home Pi profile and reads only explicit paths', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ai-news-pi-isolation-'));
    try {
      const home = path.join(root, 'home');
      const piDir = path.join(home, '.pi', 'agent');
      const authFile = path.join(piDir, 'auth.json');
      mkdirSync(piDir, { recursive: true });
      writeFileSync(
        path.join(piDir, 'models.json'),
        JSON.stringify({
          providers: {
            opencode: {
              api: 'openai-completions',
              models: [
                {
                  id: 'synthetic-model',
                  name: 'Synthetic Model',
                  reasoning: true,
                  thinkingLevelMap: { high: 'high' },
                },
              ],
            },
          },
        }),
      );
      writeFileSync(path.join(piDir, 'models-store.json'), '{}');
      writeFileSync(authFile, JSON.stringify({ opencode: { key: 'synthetic-auth-key' } }));

      vi.stubEnv('HOME', home);
      vi.stubEnv('PI_DIR', '');
      vi.stubEnv('PI_AUTH_FILE', '');
      vi.stubEnv('OPENCODE_API_KEY', 'synthetic-env-key');
      vi.resetModules();
      const disabled = await import('./catalog');

      expect(disabled.loadSummaryCatalog().providers).toEqual([]);
      expect(
        disabled.resolveSummaryTarget({ provider: 'opencode', model: 'synthetic-model', reasoningLevel: 'high' }),
      ).toBeNull();

      vi.stubEnv('OPENCODE_API_KEY', '');
      vi.stubEnv('PI_DIR', piDir);
      vi.stubEnv('PI_AUTH_FILE', '');
      vi.resetModules();
      const dirOnly = await import('./catalog');

      expect(dirOnly.loadSummaryCatalog().providers).toEqual([]);

      vi.stubEnv('PI_AUTH_FILE', authFile);
      vi.resetModules();
      const enabled = await import('./catalog');
      const catalog = enabled.loadSummaryCatalog();

      expect(catalog.providers.map((provider) => provider.id)).toEqual(['opencode']);
      const target = enabled.resolveSummaryTarget({
        provider: 'opencode',
        model: 'synthetic-model',
        reasoningLevel: 'high',
      });
      expect(target).toMatchObject({
        provider: 'opencode',
        model: 'synthetic-model',
        baseUrl: 'https://opencode.ai/zen/v1',
        reasoningEffort: 'high',
        apiKey: 'synthetic-auth-key',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
