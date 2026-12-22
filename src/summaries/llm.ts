/** OpenAI-совместимый клиент саммари: цель и ключ — из настроек дашборда и
 *  конфига Pi; временные сетевые сбои и пустой ответ повторяются. */

import type { CompletionTarget } from './catalog';
import { createLogger } from '../logger';

const logger = createLogger('summaries');

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

export interface SummaryCompletion {
  text: string;
  /** Запрошенная модель; ответ провайдера её не подменяет. */
  model: string;
  /** payload.model из ответа, если провайдер вернул непустую строку. */
  responseModel: string | null;
}

const REQUEST_TIMEOUT_MS = 60_000;
const RETRY_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 1_500;
/** Запас на reasoning-токены и достаточно места для краткого резюме. */
const MAX_OUTPUT_TOKENS = 8000;

interface ChatCompletionPayload {
  model?: unknown;
  choices?: Array<{ message?: { content?: unknown } }>;
}

/** Сообщение попадает в журнал, БД и API. Провайдер может вернуть в теле ошибки ключ или текст запроса. */
class SummaryHttpError extends Error {
  constructor(readonly status: number) {
    super(`summary model HTTP ${status}`);
  }
}

/** Пустой ответ — тоже временный сбой: на повторе модель размышляет короче. */
function isTransient(error: unknown): boolean {
  if (error instanceof SummaryHttpError) return error.status >= 500 && error.status < 600;
  if (!(error instanceof Error)) return false;
  return /timed out|timeout|returned no text|fetch failed|ECONN|socket hang up|terminated|EAI_AGAIN|ENOTFOUND/i.test(error.message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function completeOnce(
  messages: ChatMessage[],
  target: CompletionTarget,
  fetchImpl: typeof fetch,
): Promise<SummaryCompletion> {
  logger.info(
    {
      provider: target.provider,
      requestedModel: target.model,
      reasoningEffort: target.reasoningEffort,
    },
    'summary request',
  );

  const response = await fetchImpl(`${target.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}),
      ...target.headers,
    },
    body: JSON.stringify({
      model: target.model,
      messages,
      ...(target.reasoningEffort ? { reasoning_effort: target.reasoningEffort } : {}),
      max_tokens: MAX_OUTPUT_TOKENS,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {
      logger.debug({ status: response.status }, 'summary error response cleanup failed');
    });
    throw new SummaryHttpError(response.status);
  }

  const payload = (await response.json().catch(() => null)) as ChatCompletionPayload | null;
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new Error('summary model returned no text');
  }
  return {
    text: content.trim(),
    model: target.model,
    responseModel: typeof payload?.model === 'string' && payload.model.length > 0 ? payload.model : null,
  };
}

export async function completeChat(
  messages: ChatMessage[],
  target: CompletionTarget,
  fetchImpl: typeof fetch = fetch,
): Promise<SummaryCompletion> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const completion = await completeOnce(messages, target, fetchImpl);
      logger.info(
        {
          provider: target.provider,
          requestedModel: completion.model,
          responseModel: completion.responseModel,
        },
        'summary response',
      );
      return completion;
    } catch (error) {
      const status = error instanceof SummaryHttpError ? error.status : undefined;
      if (attempt >= RETRY_ATTEMPTS || !isTransient(error)) {
        logger.error(
          {
            err: error,
            provider: target.provider,
            requestedModel: target.model,
            reasoningEffort: target.reasoningEffort,
            status,
            attempt,
          },
          'summary request failed',
        );
        throw error;
      }
      logger.warn(
        {
          err: error,
          attempt,
          provider: target.provider,
          requestedModel: target.model,
          reasoningEffort: target.reasoningEffort,
          status,
        },
        'summary attempt failed; retrying',
      );
      await sleep(RETRY_BACKOFF_MS * attempt);
    }
  }
}
