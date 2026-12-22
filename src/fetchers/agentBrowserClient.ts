/** Тонкий клиент локального agent-browser CLI (Vercel Labs,
 *  https://github.com/vercel-labs/agent-browser): постоянный фоновый daemon
 *  плюс headless-системный Chrome. Каждая операция — быстрый вызов CLI
 *  (~80 мс на разогретом daemon'е), ответ парсится из JSON. Бинарник ищется
 *  в PATH или задаётся через AGENT_BROWSER_BIN. */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fetcherConfig } from './config';

const execFileAsync = promisify(execFile);

/** Префикс сессий ai-news в общем daemon'е: у каждого X-потока (x-profile,
 *  x-replies) своя изолированная сессия — свой браузер, чтобы CLI-операции
 *  двух потоков не дрались за одну «активную» вкладку. */
export const AGENT_BROWSER_SESSION_PREFIX = 'ai-news';

/** x.com отдаёт HTTP 403 на headless-подпись в User-Agent («HeadlessChrome»);
 *  с обычным десктопным UA страница рендерится гостю без логина (проверено
 *  2026-10-14). UA передаётся при каждом open — переживает relaunch. */
export const AGENT_BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.8010.47 Safari/537.36';

/** Форма JSON-ответа CLI (--json); результат eval лежит в data.result. */
export interface AgentBrowserResponse<T = unknown> {
  success: boolean;
  data?: { result?: T } & Record<string, unknown>;
  error?: string | null;
}

/** Вытащить текст ошибки из stdout CLI: при ненулевом exit CLI печатает
 *  JSON-ошибку именно в stdout, а не в stderr. Без этого журнальная запись
 *  о сбое вырождается в ничего не говорящее «process error» (журнал
 *  2026-10-15: реальные причины двух сбоев были недиагностируемы). */
function stdoutErrorDetail(stdout: unknown): string | null {
  if (typeof stdout !== 'string' || stdout.length === 0) return null;
  try {
    const parsed = JSON.parse(stdout) as AgentBrowserResponse;
    if (parsed.success === false && typeof parsed.error === 'string' && parsed.error.length > 0) {
      return parsed.error;
    }
  } catch {
    // Не JSON (например, частичный вывод при kill процесса) — деталь ниже
    // берётся из сигнала/stderr/кода выхода.
  }
  return null;
}

/** Один вызов CLI: agent-browser <args...> --json. Ненулевой exit или
 *  success:false → исключение с текстом ошибки; вызывающие пути ai-news
 *  относятся к этому как к best-effort и уходят в fallback. Порядок
 *  источников детали: JSON-ошибка из stdout → наш таймаут → сигнал →
 *  stderr → код выхода. */
export async function agentBrowserExec<T = unknown>(
  args: string[],
  timeoutMs = 20_000,
): Promise<AgentBrowserResponse<T>> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(fetcherConfig.agentBrowserBin, [...args, '--json'], {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    }));
  } catch (error) {
    const err = error as {
      stdout?: unknown;
      stderr?: unknown;
      signal?: string;
      killed?: boolean;
      code?: unknown;
    };
    const detail =
      stdoutErrorDetail(err.stdout) ??
      (err.killed ? `timed out after ${timeoutMs} ms` : null) ??
      (err.signal ? `killed by ${err.signal}` : null) ??
      String(err.stderr ?? '').trim();
    const fallback = typeof err.code === 'number' ? `exit ${err.code}` : 'process error';
    throw new Error(`agent-browser ${args[0] ?? ''} failed: ${detail || fallback}`);
  }
  let parsed: AgentBrowserResponse<T>;
  try {
    parsed = JSON.parse(stdout) as AgentBrowserResponse<T>;
  } catch {
    throw new Error(`agent-browser ${args[0] ?? ''}: non-JSON output`);
  }
  if (!parsed.success) {
    throw new Error(`agent-browser ${args[0] ?? ''} failed: ${parsed.error ?? 'unknown error'}`);
  }
  return parsed;
}
