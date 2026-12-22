import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { createLogger } from '../logger';
import { agentBrowserExec } from './agentBrowserClient';
import type { AgentBrowserResponse } from './agentBrowserClient';
import { fetcherConfig } from './config';
import { HttpFetchError } from './http';
import { RateLimitedError } from './rateLimit';
import type { RedditThreadComment, RedditThreadContent } from './redditOauth';

const logger = createLogger('reddit-browser');
const SESSION = 'ai-news-reddit-thread';
const PROFILE_LOCK_ID = 43; // shared by API and worker; the worker itself uses 42
const REDDIT_ORIGIN = 'https://www.reddit.com';
const PROJECT_DIR = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';
const READ_PAGE = `(() => {
  let payload = null;
  try { payload = JSON.parse(document.body.innerText); } catch {}
  return { status: performance.getEntriesByType('navigation')[0]?.responseStatus, path: location.pathname, payload };
})()`;

function readListing(limit: number) {
  const posts = [...document.querySelectorAll('shreddit-post')].slice(0, limit * 2).map((element) => ({
    id: element.getAttribute('id'),
    subreddit: element.getAttribute('subreddit-name'),
    permalink: element.getAttribute('permalink'),
    title: element.getAttribute('post-title'),
    body: element.querySelector('[slot="text-body"]')?.textContent?.trim() ?? '',
    published: element.getAttribute('created-timestamp'),
    score: element.getAttribute('score'),
    comments: element.getAttribute('comment-count'),
  }));
  return {
    status: (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.responseStatus,
    href: location.href,
    challenge: /prove your humanity/i.test(document.title),
    posts,
  };
}

type BrowserListing = ReturnType<typeof readListing>;
type BrowserExec = (args: string[], timeoutMs: number) => Promise<AgentBrowserResponse>;

export interface RedditBrowserPost {
  externalId: string;
  title: string;
  body: string;
  url: string;
  publishedAt: Date;
  score: number | null;
  commentsCount: number | null;
}

function parseCount(value: string | null): number | null {
  const number = Number(value);
  return value !== null && value.trim() !== '' && Number.isSafeInteger(number) ? number : null;
}

function parseListing(page: BrowserListing | undefined, url: URL, subreddit: string, limit: number): RedditBrowserPost[] {
  if (page?.status && page.status !== 200) throw new HttpFetchError(url.href, page.status);
  if (page?.challenge) throw new HttpFetchError(url.href, 403);
  if (page?.status !== 200 || !page.href || !Array.isArray(page.posts)) {
    throw new Error('Reddit browser returned no listing page');
  }

  const final = new URL(page.href);
  if (final.pathname.toLowerCase() === '/login/' && final.origin === REDDIT_ORIGIN) {
    throw new HttpFetchError(url.href, 403);
  }
  if (final.origin !== url.origin || final.pathname.toLowerCase() !== url.pathname.toLowerCase()
    || final.searchParams.get('t') !== url.searchParams.get('t')) {
    throw new Error('Reddit browser returned the wrong listing page');
  }

  const posts = new Map<string, RedditBrowserPost>();
  for (const row of page.posts) {
    const id = row.id?.match(/^t3_([a-z0-9]+)$/)?.[1];
    const title = row.title?.trim();
    const publishedAt = new Date(row.published ?? '');
    if (!id || !title || row.subreddit?.toLowerCase() !== subreddit.toLowerCase() || !Number.isFinite(publishedAt.getTime())) continue;
    if (!row.permalink || posts.has(id)) continue;
    const permalink = row.permalink.match(/^\/r\/([a-z0-9_]+)\/comments\/([a-z0-9]+)(?:\/|$)/i);
    if (permalink?.[1].toLowerCase() !== subreddit.toLowerCase() || permalink[2] !== id) continue;

    const comments = parseCount(row.comments);
    posts.set(id, {
      externalId: `t3_${id}`,
      title,
      body: row.body,
      url: new URL(row.permalink, REDDIT_ORIGIN).href,
      publishedAt,
      score: parseCount(row.score),
      commentsCount: comments !== null && comments >= 0 ? comments : null,
    });
    if (posts.size === limit) break;
  }

  return [...posts.values()];
}

interface Listing {
  data?: { children?: Array<{ kind?: string; data?: Record<string, unknown> }> };
}

/** Keeps Reddit's top-sort traversal, rather than globally sorting replies by score. */
export function parseBrowserThread(payload: unknown, postId: string): RedditThreadContent {
  const listings = Array.isArray(payload) ? (payload as Listing[]) : [];
  const post = listings[0]?.data?.children?.[0]?.data;
  const children = listings[1]?.data?.children;
  if (post?.name !== `t3_${postId}` || typeof post.title !== 'string' || !post.title.trim() || !Array.isArray(children)) {
    throw new Error('Reddit browser returned no matching thread');
  }

  const comments: RedditThreadComment[] = [];
  const walk = (nodes: NonNullable<Listing['data']>['children'], depth: number): void => {
    for (const node of nodes ?? []) {
      if (node.kind !== 't1' || !node.data) continue;
      const data = node.data;
      if (typeof data.name !== 'string' || typeof data.parent_id !== 'string' || typeof data.body !== 'string') {
        throw new Error('Reddit browser returned an invalid comment');
      }
      const body = data.body.trim();
      const author = typeof data.author === 'string' ? data.author : '';
      if (body && !/^\[(deleted|removed)\]$/i.test(body)) {
        if (!author) throw new Error('Reddit browser returned a comment without author');
        comments.push({
          id: data.name,
          parentId: data.parent_id,
          author,
          depth,
          order: comments.length,
          score: typeof data.score === 'number' && Number.isFinite(data.score) ? data.score : null,
          body: `u/${author}: ${body}`,
        });
      }
      const replies = data.replies as Listing | undefined;
      if (replies?.data) walk(replies.data.children, depth + 1);
    }
  };
  walk(children, 0);
  if (Number(post.num_comments) > 0 && comments.length === 0) {
    throw new Error('Reddit browser returned no readable comments');
  }

  return {
    title: post.title,
    selftext: typeof post.selftext === 'string' ? post.selftext : '',
    url: `https://www.reddit.com/comments/${postId}/`,
    comments,
  };
}

/** Opt-in authenticated Reddit reads. No login automation and no password/cookie output. */
export class RedditBrowserProvider {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly exec: BrowserExec = agentBrowserExec,
    private readonly profile: string = fetcherConfig.redditBrowserProfile,
    private readonly timeoutMs: number = fetcherConfig.redditBrowserTimeoutMs,
  ) {}

  threadContent(postId: string): Promise<RedditThreadContent> {
    if (!/^[a-z0-9]{3,20}$/.test(postId)) return Promise.reject(new Error('Invalid Reddit post ID'));

    const url = `${REDDIT_ORIGIN}/comments/${postId}.json?raw_json=1&sort=top&limit=25`;
    return this.read(url, READ_PAGE, (result) => {
      const page = result as { status?: number; path?: string; payload?: unknown } | undefined;
      if (page?.status !== 200 || page.path !== `/comments/${postId}.json`) {
        throw new Error(`Reddit browser response ${typeof page?.status === 'number' ? page.status : 'invalid'}`);
      }
      const thread = parseBrowserThread(page.payload, postId);
      logger.info({ postId, commentsCount: thread.comments.length }, 'Reddit thread loaded via the authenticated browser');
      return thread;
    });
  }

  async listing(address: string, limit: number): Promise<RedditBrowserPost[]> {
    const url = new URL(address);
    const subreddit = url.pathname.match(/^\/r\/([a-z0-9_]+)\/(new|top)\/$/i)?.[1];
    if (url.origin !== REDDIT_ORIGIN || !subreddit || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('Invalid Reddit listing request');
    }
    return this.read(url.href, `(${readListing.toString()})(${limit})`, (result) => {
      const page = result as BrowserListing | undefined;
      const posts = parseListing(page, url, subreddit, limit);
      if (posts.length < limit) {
        logger.info({ subreddit, period: url.searchParams.get('t'), limit, sampledCards: page?.posts.length, count: posts.length },
          'Reddit browser listing shorter than requested');
      }
      return posts;
    });
  }

  private read<T>(url: string, expression: string, parse: (value: unknown) => T): Promise<T> {
    const pending = this.queue.then(() => db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${PROFILE_LOCK_ID}) AS locked`);
      if (!rows[0]?.locked) throw new RateLimitedError(url, 5000);
      return this.load(url, expression, parse);
    }));
    this.queue = pending.catch(() => undefined);

    return pending;
  }

  private async load<T>(url: string, expression: string, parse: (value: unknown) => T): Promise<T> {
    const profile = path.resolve(this.profile);
    if (profile === PROJECT_DIR || profile.startsWith(`${PROJECT_DIR}${path.sep}`)) {
      throw new Error('Reddit profile must be outside the repository');
    }
    const info = await stat(profile);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) {
      throw new Error('Reddit profile must be a private directory (0700)');
    }

    const deadline = Date.now() + this.timeoutMs;
    // Keep launch options identical for open/eval, including keychain and UA.
    const args = [
      '--session', SESSION, '--headed', 'false', '--profile', profile,
      '--user-agent', USER_AGENT, '--pin-tab', '--idle-timeout', '60s',
    ];

    try {
      try {
        await this.call([...args, 'open', url], deadline);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'Reddit browser startup EOF') throw error;
        // A just-closed daemon can acknowledge a command and exit before replying.
        await this.close();
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await this.call([...args, 'open', url], deadline);
      }
      const response = await this.call([...args, 'eval', expression], deadline);
      return parse(response.data?.result);
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private async call(args: string[], deadline: number): Promise<AgentBrowserResponse> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Reddit browser timeout');

    try {
      return await this.exec(args, remaining);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      // Never forward raw CLI output into the fallback's journal entry.
      if (/EOF|outcome_unknown/.test(message)) throw new Error('Reddit browser startup EOF');
      if (/timed out|timeout/i.test(message)) throw new Error('Reddit browser timeout');
      throw new Error('Reddit browser command failed');
    }
  }

  private async close(): Promise<void> {
    try {
      await this.exec(['--session', SESSION, 'close'], 5000);
    } catch {
      logger.warn('Reddit browser cleanup failed; idle timeout remains enabled');
    }
  }
}

export const redditBrowserProvider = new RedditBrowserProvider();
