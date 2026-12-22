import { inspect } from 'node:util';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const previousPiEnv = vi.hoisted(() => {
  const previous = { piDir: process.env.PI_DIR, piAuthFile: process.env.PI_AUTH_FILE };
  process.env.PI_DIR = '/synthetic/pi';
  process.env.PI_AUTH_FILE = '/synthetic/auth.json';
  return previous;
});

const dbState = vi.hoisted(() => ({
  row: null as { value: unknown } | null,
}));

const logs = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../logger', () => ({ createLogger: () => logs }));

vi.mock('../db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (dbState.row ? [dbState.row] : []),
        }),
      }),
    }),
  },
}));

vi.mock('node:fs', () => ({
  readFileSync: vi.fn((path: string) => {
    if (path.endsWith('/models.json')) {
      return JSON.stringify({
        providers: {
          zai: {
            api: 'openai-completions',
            baseUrl: 'https://api.z.ai/api/coding/paas/v4',
            models: [
              {
                id: 'glm-5.3',
                name: 'GLM-5.3',
                reasoning: true,
                thinkingLevelMap: { max: 'max' },
              },
            ],
          },
        },
      });
    }
    if (path.endsWith('/auth.json')) return '{}';
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
}));

import { completeChat } from './llm';
import { resolveConfiguredSummaryTarget } from './settings';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  dbState.row = null;
  vi.clearAllMocks();
  vi.stubEnv('ZAI_API_KEY', 'zai-test-key');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

afterAll(() => {
  if (previousPiEnv.piDir === undefined) delete process.env.PI_DIR;
  else process.env.PI_DIR = previousPiEnv.piDir;
  if (previousPiEnv.piAuthFile === undefined) delete process.env.PI_AUTH_FILE;
  else process.env.PI_AUTH_FILE = previousPiEnv.piAuthFile;
});

describe('summary target integration', () => {
  it('sends a saved non-default provider/model/effort to fetch', async () => {
    dbState.row = { value: { provider: 'zai', model: 'glm-5.3', reasoningLevel: 'max' } };
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse({ model: 'zai/glm-5.3-2026-10-01', choices: [{ message: { content: '  Резюме  ' } }] }),
    );

    const target = await resolveConfiguredSummaryTarget();
    const result = await completeChat([{ role: 'user', content: 'привет' }], target, fetchImpl as unknown as typeof fetch);

    expect(target).toMatchObject({
      provider: 'zai',
      model: 'glm-5.3',
      baseUrl: 'https://api.z.ai/api/coding/paas/v4',
      reasoningEffort: 'max',
      apiKey: 'zai-test-key',
    });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.z.ai/api/coding/paas/v4/chat/completions');
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: 'glm-5.3',
      reasoning_effort: 'max',
    });

    expect(result).toEqual({
      text: 'Резюме',
      model: 'glm-5.3',
      responseModel: 'zai/glm-5.3-2026-10-01',
    });
    expect(logs.info).toHaveBeenNthCalledWith(
      1,
      { provider: 'zai', requestedModel: 'glm-5.3', reasoningEffort: 'max' },
      'summary request',
    );
    expect(logs.info).toHaveBeenNthCalledWith(
      2,
      { provider: 'zai', requestedModel: 'glm-5.3', responseModel: 'zai/glm-5.3-2026-10-01' },
      'summary response',
    );
  });

  it.each([[410, 1], [502, 3]])('logs HTTP %i without the provider message on any attempt', async (status, attempts) => {
    vi.useFakeTimers();
    dbState.row = { value: { provider: 'zai', model: 'glm-5.3', reasoningLevel: 'max' } };
    const target = await resolveConfiguredSummaryTarget();
    const message = `private-test-detail: ${target.apiKey}`;
    const fetchImpl = vi.fn(async () => jsonResponse({ error: { message } }, status));

    const failure = expect(completeChat([{ role: 'user', content: 'x' }], target, fetchImpl))
      .rejects.toMatchObject({ status, message: `summary model HTTP ${status}` });
    await vi.advanceTimersByTimeAsync(10_000);
    await failure;

    expect(fetchImpl).toHaveBeenCalledTimes(attempts);
    expect(logs.info).toHaveBeenCalledTimes(attempts);
    expect(logs.warn).toHaveBeenCalledTimes(attempts - 1);
    expect(logs.error).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'zai',
        requestedModel: 'glm-5.3',
        reasoningEffort: 'max',
        status,
        attempt: attempts,
      }),
      'summary request failed',
    );
    const output = inspect([logs.info.mock.calls, logs.warn.mock.calls, logs.error.mock.calls], { depth: null });
    expect(output).not.toContain('private-test-detail');
    expect(output).not.toContain('zai-test-key');
  });
});
