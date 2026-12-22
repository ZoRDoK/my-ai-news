/** Единая «отрендеренная страница» для X-путей ai-news: open → evaluate →
 *  scroll → close. Бэкенд выбирается X_BROWSER: 'agent-browser' (CLI Vercel
 *  Labs + локальный daemon/системный Chrome, дефолт с 2026-10-14) или
 *  'camofox' (127.0.0.1:9377, путь отката). Дисциплина «одна страница за
 *  раз» — общий сериализующий queue ниже — одинакова для обоих бэкендов:
 *  camofox-инстанс общий с другими проектами, а вкладки agent-browser в
 *  одной сессии делят «активную» вкладку. */

import { AGENT_BROWSER_SESSION_PREFIX, AGENT_BROWSER_USER_AGENT, agentBrowserExec } from './agentBrowserClient';
import { fetcherConfig } from './config';
import { CAMOFOX_USER_ID, camofoxRequest } from './camofoxClient';

export interface RenderedPage {
  /** Выполнить JS в контексте активной страницы; результат — JSON-сериализуемое значение. */
  evaluate<T>(expression: string): Promise<T>;
  /** Прокрутить страницу вниз на px пикселей. */
  scrollDown(px: number): Promise<void>;
  /** Закрыть страницу (вкладку/сессию) — обязан выполниться и после ошибок шагов выше. */
  close(): Promise<void>;
}

/** camofox: явный tabId, навигация 30 с — как в исходных xProfile/xReplies. */
const CAMOFOX_NAVIGATE_TIMEOUT_MS = 30_000;
/** agent-browser: open включает холодный запуск daemon/Chrome, остальное — быстрее. */
const AGENT_BROWSER_OPEN_TIMEOUT_MS = 45_000;
const AGENT_BROWSER_OP_TIMEOUT_MS = 20_000;
/** Ретрай open: transient-провалы запуска CLI наблюдались ~2% циклов
 *  (журнал 2026-10-15: 2 из 94 open'ов; каждый раз следующий 5-минутный
 *  цикл восстанавливался сам). Вторая попытка закрывает такой сбой без
 *  потери цикла — фолбэк-цепочка (guest API + RSS-зеркала) слабее рендера. */
const AGENT_BROWSER_OPEN_ATTEMPTS = 2;
const AGENT_BROWSER_OPEN_RETRY_DELAY_MS = 1_500;

class CamofoxRenderedPage implements RenderedPage {
  constructor(private readonly tabId: string) {}

  async evaluate<T>(expression: string): Promise<T> {
    const { result } = await camofoxRequest<{ result?: T }>(`/tabs/${this.tabId}/evaluate`, {
      method: 'POST',
      body: JSON.stringify({ userId: CAMOFOX_USER_ID, expression }),
    });
    return result as T;
  }

  scrollDown(px: number): Promise<void> {
    return this.evaluate(`window.scrollBy(0, ${px})`);
  }

  async close(): Promise<void> {
    await camofoxRequest(`/tabs/${this.tabId}?userId=${CAMOFOX_USER_ID}`, { method: 'DELETE' });
  }
}

class AgentBrowserRenderedPage implements RenderedPage {
  constructor(private readonly session: string) {}

  async evaluate<T>(expression: string): Promise<T> {
    const response = await agentBrowserExec<{ result?: T }>(
      ['--session', this.session, 'eval', expression],
      AGENT_BROWSER_OP_TIMEOUT_MS,
    );
    return response.data?.result as T;
  }

  scrollDown(px: number): Promise<void> {
    return this.evaluate(`window.scrollBy(0, ${px})`);
  }

  async close(): Promise<void> {
    await agentBrowserExec(['--session', this.session, 'close'], AGENT_BROWSER_OP_TIMEOUT_MS);
  }
}

async function openCamofoxPage(url: string, sessionKey: string): Promise<RenderedPage> {
  const tab = await camofoxRequest<{ tabId?: string }>('/tabs', {
    method: 'POST',
    body: JSON.stringify({ userId: CAMOFOX_USER_ID, sessionKey }),
  });
  const tabId = tab.tabId ?? null;
  if (!tabId) throw new Error('camofox returned no tabId');
  try {
    await camofoxRequest(
      `/tabs/${tabId}/navigate`,
      { method: 'POST', body: JSON.stringify({ userId: CAMOFOX_USER_ID, url }) },
      CAMOFOX_NAVIGATE_TIMEOUT_MS,
    );
  } catch (error) {
    // Вкладка уже создана — закрываем и её, а не только страницу в вызывающем finally.
    await camofoxRequest(`/tabs/${tabId}?userId=${CAMOFOX_USER_ID}`, { method: 'DELETE' }).catch(() => {});
    throw error;
  }
  return new CamofoxRenderedPage(tabId);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openAgentBrowserPage(url: string, sessionKey: string): Promise<RenderedPage> {
  const session = `${AGENT_BROWSER_SESSION_PREFIX}-${sessionKey}`;
  let lastError: unknown;
  for (let attempt = 1; attempt <= AGENT_BROWSER_OPEN_ATTEMPTS; attempt += 1) {
    try {
      await agentBrowserExec(
        ['--session', session, '--user-agent', AGENT_BROWSER_USER_AGENT, 'open', url],
        AGENT_BROWSER_OPEN_TIMEOUT_MS,
      );
      return new AgentBrowserRenderedPage(session);
    } catch (error) {
      lastError = error;
      // open мог успеть запустить Chrome до провала навигации — закрываем
      // сессию best-effort, чтобы headless Chrome не висел до idle-timeout.
      await agentBrowserExec(['--session', session, 'close'], AGENT_BROWSER_OP_TIMEOUT_MS).catch(() => {});
      if (attempt < AGENT_BROWSER_OPEN_ATTEMPTS) {
        await sleep(AGENT_BROWSER_OPEN_RETRY_DELAY_MS);
      }
    }
  }
  throw lastError;
}

/** Открыть страницу в выбранном X_BROWSER бэкенде. */
export function openRenderedPage(url: string, sessionKey: string): Promise<RenderedPage> {
  return fetcherConfig.rendererBackend === 'camofox'
    ? openCamofoxPage(url, sessionKey)
    : openAgentBrowserPage(url, sessionKey);
}

/** Одна страница за раз: общий queue для обоих бэкендов и всех вызывающих
 *  потоков процесса (worker/API). */
let queue: Promise<unknown> = Promise.resolve();
export function serializeRendered<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}
