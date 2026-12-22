/** Prompt for the on-demand Russian item summary. Pure so the exact text the
 *  model sees is unit-testable. */

import { readFileSync } from 'node:fs';
import type { SummaryContent } from './content';

export interface SummaryPrompt {
  system: string;
  user: string;
}

const SYSTEM = [
  'Ты — редактор русскоязычного дайджеста об AI и разработке.',
  'По посту и комментариям сделай краткое резюме на русском языке.',
  'Пиши сжато и по делу, без воды, без обращений к читателю, без markdown-заголовков.',
  'Формат ответа: 1–3 предложения о сути поста, затем до 4 пунктов, начинающихся с «- », — главные мнения, факты и споры из комментариев.',
  'Если комментариев нет или они не по теме, ограничься сутью поста.',
  'Не выдумывай того, чего нет в материале, и не пересказывай его дословно.',
].join(' ');

const REDDIT_AUTHORS = readFileSync(new URL('./prompts/reddit-authors.txt', import.meta.url), 'utf8').trim();

const BODY_CHARS = 4000;
const COMMENT_CHARS = 700;

function truncate(text: string, max: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length <= max ? compact : `${compact.slice(0, max)}…`;
}

function commentsIntro({ kind, comments, commentsUnavailable }: SummaryContent): string | null {
  if (kind !== 'reddit') return comments.length > 0 ? 'Ответы (топ по лайкам):' : null;

  if (comments.length === 0) {
    // Если тред не загрузился, нельзя утверждать, что комментариев нет.
    return commentsUnavailable
      ? 'Комментарии сейчас недоступны; не утверждай, что их нет.'
      : 'Комментарии отсутствуют.';
  }

  return comments.some((comment) => comment.score === null)
    ? 'Комментарии (в порядке Reddit):'
    : 'Комментарии (топ по голосам):';
}

export function buildSummaryPrompt(content: SummaryContent): SummaryPrompt {
  const lines: string[] = [
    content.kind === 'reddit' ? 'Материал: пост Reddit.' : 'Материал: твит.',
    `Заголовок: ${content.title}`,
    `Ссылка: ${content.url}`,
  ];

  if (content.body.trim()) lines.push(`Текст: ${truncate(content.body, BODY_CHARS)}`);

  const intro = commentsIntro(content);
  if (intro) lines.push(intro);
  for (const comment of content.comments) {
    const score = comment.score === null ? '' : `[${comment.score}] `;
    lines.push(`${score}${truncate(comment.body, COMMENT_CHARS)}`);
  }

  const hasRedditAuthors = content.kind === 'reddit' && content.comments.some((comment) => /^u\/[^:]+:/.test(comment.body));

  return { system: hasRedditAuthors ? `${SYSTEM} ${REDDIT_AUTHORS}` : SYSTEM, user: lines.join('\n') };
}
