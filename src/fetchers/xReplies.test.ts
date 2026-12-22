import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_BROWSER_USER_AGENT } from './agentBrowserClient';
import { parseLikes, toReplies } from './xReplies';

async function loadFetchXReplies(backend?: 'camofox'): Promise<typeof import('./xReplies').fetchXReplies> {
  vi.stubEnv('X_PROFILE_ENABLED', 'true');
  vi.stubEnv('X_BROWSER', backend);
  vi.resetModules();
  return (await import('./xReplies')).fetchXReplies;
}

const agentBrowserExecMock = vi.fn();
vi.mock('./agentBrowserClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agentBrowserClient')>();
  return { ...actual, agentBrowserExec: vi.fn((...a) => agentBrowserExecMock(...a)) };
});

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function okAgentBrowser<T>(result: T): { success: boolean; data: { result: T } } {
  return { success: true, data: { result } };
}

describe('parseLikes', () => {
  it('parses plain and abbreviated counts', () => {
    expect(parseLikes('47')).toBe(47);
    expect(parseLikes('1.2K')).toBe(1200);
    expect(parseLikes('3.6K')).toBe(3600);
    expect(parseLikes('1M')).toBe(1_000_000);
    expect(parseLikes('')).toBe(0);
    expect(parseLikes(undefined)).toBe(0);
    expect(parseLikes('—')).toBe(0);
  });
});

describe('toReplies', () => {
  const rows = [
    { handle: '@author', link: '/author/status/111', likes: '5', text: 'focal tweet' },
    { handle: '@a', link: '/a/status/222', likes: '15', text: 'first' },
    { handle: '@b', link: '/b/status/333', likes: '1.2K', text: 'second' },
    { handle: '@c', link: '/c/status/444', likes: '', text: '   ' },
  ];

  it('drops the focal tweet and ranks replies by likes', () => {
    expect(toReplies(rows, '111', 10)).toEqual([
      { handle: '@b', text: 'second', likes: 1200 },
      { handle: '@a', text: 'first', likes: 15 },
    ]);
  });

  it('caps the number of replies', () => {
    expect(toReplies(rows, '111', 1)).toHaveLength(1);
  });
});

afterEach(() => {
  agentBrowserExecMock.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('fetchXReplies (agent-browser backend)', () => {

  it('opens the tweet page in an isolated session, evaluates and closes', async () => {
    const calls: string[][] = [];
    agentBrowserExecMock.mockImplementation(async (args: string[]) => {
      calls.push(args);
      if (args.includes('open')) return { success: true, data: {} };
      if (args.includes('eval')) return okAgentBrowser([
        { handle: '@author', link: '/author/status/1', likes: '5', text: 'focal tweet' },
        { handle: '@a', link: '/a/status/2', likes: '15', text: 'first' },
        { handle: '@b', link: '/b/status/3', likes: '1.2K', text: 'second' },
      ]);
      if (args.includes('close')) return { success: true, data: {} };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    const fetchXReplies = await loadFetchXReplies();
    const replies = await fetchXReplies('1', 10);

    expect(replies).toEqual([
      { handle: '@b', text: 'second', likes: 1200 },
      { handle: '@a', text: 'first', likes: 15 },
    ]);
    expect(calls[0]).toEqual(['--session', 'ai-news-x-replies', '--user-agent', AGENT_BROWSER_USER_AGENT, 'open', 'https://x.com/i/status/1']);
    expect(calls.some((args) => args.includes('eval') && args.includes('ai-news-x-replies'))).toBe(true);
    expect(calls.at(-1)).toEqual(['--session', 'ai-news-x-replies', 'close']);
  });

  it('returns an empty list when open fails and still closes the session', async () => {
    const calls: string[][] = [];
    agentBrowserExecMock.mockImplementation(async (args: string[]) => {
      calls.push(args);
      // Реальный клиент бросает исключение на success:false — мок повторяет.
      if (args.includes('open')) throw new Error('agent-browser open failed: Navigation failed: net::ERR_HTTP_RESPONSE_CODE_FAILURE');
      if (args.includes('close')) return { success: true, data: {} };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    const fetchXReplies = await loadFetchXReplies();
    await expect(fetchXReplies('1', 10)).resolves.toEqual([]);
    // Проваленный open мог успеть запустить Chrome — сессия закрывается best-effort.
    expect(calls.at(-1)).toEqual(['--session', 'ai-news-x-replies', 'close']);
  });
});

describe('fetchXReplies (camofox backend)', () => {

  it('creates a tab, extracts replies and always closes the tab', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      calls.push(`${init?.method ?? 'GET'} ${target}`);
      if (target.endsWith('/tabs') && init?.method === 'POST') return json({ tabId: 'tab-1' });
      if (target.includes('/navigate')) return json({ ok: true });
      if (target.includes('/evaluate')) {
        return json({
          ok: true,
          result: [
            { handle: '@author', link: '/author/status/1', likes: '5', text: 'focal tweet' },
            { handle: '@a', link: '/a/status/2', likes: '15', text: 'first' },
            { handle: '@b', link: '/b/status/3', likes: '1.2K', text: 'second' },
          ],
        });
      }
      if (target.includes('/tabs/tab-1') && init?.method === 'DELETE') return json({ ok: true });
      throw new Error(`unexpected call: ${init?.method ?? 'GET'} ${target}`);
    }));

    const fetchXRepliesViaCamofox = await loadFetchXReplies('camofox');
    const replies = await fetchXRepliesViaCamofox('1', 10);

    expect(replies).toEqual([
      { handle: '@b', text: 'second', likes: 1200 },
      { handle: '@a', text: 'first', likes: 15 },
    ]);
    expect(calls[0]).toBe('POST http://127.0.0.1:9377/tabs');
    expect(calls.some((call) => call.includes('POST http://127.0.0.1:9377/tabs/tab-1/navigate'))).toBe(true);
    expect(calls.at(-1)).toBe('DELETE http://127.0.0.1:9377/tabs/tab-1?userId=ai-news');
  });

  it('returns an empty list and still closes the tab when camofox fails', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      calls.push(`${init?.method ?? 'GET'} ${target}`);
      if (target.endsWith('/tabs') && init?.method === 'POST') return json({ tabId: 'tab-2' });
      if (target.includes('/navigate')) throw new Error('camofox down');
      if (target.includes('/tabs/tab-2') && init?.method === 'DELETE') return json({ ok: true });
      throw new Error(`unexpected call: ${init?.method ?? 'GET'} ${target}`);
    }));

    const fetchXRepliesViaCamofox = await loadFetchXReplies('camofox');
    await expect(fetchXRepliesViaCamofox('1', 10)).resolves.toEqual([]);
    expect(calls.at(-1)).toBe('DELETE http://127.0.0.1:9377/tabs/tab-2?userId=ai-news');
  });
});
