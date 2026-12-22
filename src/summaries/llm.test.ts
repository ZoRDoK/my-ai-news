import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CompletionTarget } from './catalog';
import { completeChat } from './llm';

const target: CompletionTarget = {
  provider: 'opencode',
  model: 'deepseek-v4.1-flash',
  baseUrl: 'https://opencode.ai/zen/v1',
  reasoningEffort: 'high',
  apiKey: 'test-key',
  headers: {},
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

afterEach(() => vi.useRealTimers());

describe('completeChat', () => {
  it('posts the configured model and reasoning effort and returns trimmed text', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse({ choices: [{ message: { content: '  Резюме  ' } }] }));

    const result = await completeChat([{ role: 'user', content: 'привет' }], target, fetchImpl as unknown as typeof fetch);

    expect(result.text).toBe('Резюме');
    expect(result.model).toBe('deepseek-v4.1-flash');
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://opencode.ai/zen/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer test-key');
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'deepseek-v4.1-flash', reasoning_effort: 'high' });
  });

  it('omits reasoning_effort without levels and the auth header without a key', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse({ choices: [{ message: { content: 'ок' } }] }));

    await completeChat(
      [{ role: 'user', content: 'x' }],
      { ...target, reasoningEffort: null, apiKey: undefined },
      fetchImpl as unknown as typeof fetch,
    );

    const body = JSON.parse(String(fetchImpl.mock.calls[0][1].body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('reasoning_effort');
    expect((fetchImpl.mock.calls[0][1].headers as Record<string, string>).authorization).toBeUndefined();
  });

  it('sends provider headers, e.g. the opencode session id', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse({ choices: [{ message: { content: 'ок' } }] }));

    await completeChat(
      [{ role: 'user', content: 'x' }],
      { ...target, headers: { 'x-opencode-session': 'sid-1' } },
      fetchImpl as unknown as typeof fetch,
    );

    expect((fetchImpl.mock.calls[0][1].headers as Record<string, string>)['x-opencode-session']).toBe('sid-1');
  });

  it('retries a transient 502 and succeeds', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'bad gateway' } }, 502))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'готово' } }] }));

    const promise = completeChat([{ role: 'user', content: 'x' }], target, fetchImpl as unknown as typeof fetch);
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(promise).resolves.toMatchObject({ text: 'готово' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('gives up after three transient failures', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => jsonResponse({ error: { message: 'bad gateway' } }, 502));

    const guarded = completeChat([{ role: 'user', content: 'x' }], target, fetchImpl as unknown as typeof fetch)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);

    const error = await guarded;
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ status: 502, message: 'summary model HTTP 502' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('uses the HTTP status, not a reflected key or retry hints from the error body', async () => {
    const response = jsonResponse({ error: { message: `timeout HTTP 503: ${target.apiKey}` } }, 400);
    const parse = vi.spyOn(response, 'json');
    const fetchImpl = vi.fn(async () => response);

    await expect(completeChat([{ role: 'user', content: 'x' }], target, fetchImpl))
      .rejects.toMatchObject({ status: 400, message: 'summary model HTTP 400' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(parse).not.toHaveBeenCalled();
  });

  it('retries an empty completion body and succeeds on the next attempt', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '   ' } }] }))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'готово' } }] }));

    const promise = completeChat([{ role: 'user', content: 'x' }], target, fetchImpl as unknown as typeof fetch);
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(promise).resolves.toMatchObject({ text: 'готово' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
