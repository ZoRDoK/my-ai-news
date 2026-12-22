/** Материал для резюме: пост и настоящие комментарии. Reddit использует
 * опциональную авторизованную сессию, затем OAuth/Atom и кэш; «комментарии
 * недоступны» остаётся последним случаем, когда не сработал ни один источник. */

import type { FeedItem } from '../db/schema';
import { redditThreadFetcher } from '../fetchers/reddit-thread';
import { fetchXReplies } from '../fetchers/xReplies';
import { createLogger } from '../logger';

const logger = createLogger('summaries');

/** Comments handed to the model: OAuth scores or the Reddit browser/Atom order. */
const MAX_COMMENTS = 15;

export interface SummaryComment {
  score: number | null;
  body: string;
}

export interface SummaryContent {
  kind: 'reddit' | 'x_rss';
  title: string;
  url: string;
  body: string;
  comments: SummaryComment[];
  /** Тред не загрузился: пост резюмируем, комментарии помечаем как недоступные. */
  commentsUnavailable?: boolean;
}

export async function buildSummaryContent(item: FeedItem): Promise<SummaryContent> {
  return item.sourceType === 'reddit' ? buildRedditContent(item) : buildXContent(item);
}

async function buildRedditContent(item: FeedItem): Promise<SummaryContent> {
  const postId = item.externalId.replace(/^t3_/, '');
  try {
    const thread = await redditThreadFetcher.fetch(postId);
    return {
      kind: 'reddit',
      title: thread.title || item.title,
      url: item.url,
      body: thread.selftext || item.body || '',
      comments: thread.comments.slice(0, MAX_COMMENTS),
    };
  } catch (error) {
    logger.warn(
      { err: error, externalId: item.externalId },
      'Reddit thread unavailable; summarizing the stored post without comments',
    );
    return {
      kind: 'reddit',
      title: item.title,
      url: item.url,
      body: item.body ?? '',
      comments: [],
      commentsUnavailable: true,
    };
  }
}

/** Tweet text from the stored row plus the top replies rendered by the local
 *  browser backend (agent-browser by default; camofox via X_BROWSER) — guest
 *  GraphQL TweetDetail is blocked; the rendered page is not. */
async function buildXContent(item: FeedItem): Promise<SummaryContent> {
  const tweetId = item.url.match(/\/status\/(\d+)/)?.[1] ?? item.externalId;
  const replies = await fetchXReplies(tweetId, MAX_COMMENTS);
  return {
    kind: 'x_rss',
    title: item.title,
    url: item.url,
    body: item.body ?? '',
    comments: replies.map((reply) => ({ score: reply.likes, body: `${reply.handle}: ${reply.text}` })),
  };
}
