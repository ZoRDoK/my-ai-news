import { defaultHttpClient, HttpClient } from './http';
import { feedItemRepository, FeedItemRow } from './repositories';
import { stripHtml } from './text';
import type { RefreshResult, SourceRefresher } from './types';
import type { SourceConfig } from '../db/schema';

const TRENDING_URL = 'https://github.com/trending';

export interface TrendingRepo {
  fullName: string;
  url: string;
  description: string | null;
  stars: number;
  starsToday: number;
}

/** Parses github.com/trending HTML into repo entries (pure, no network). */
export class GithubTrendingParser {
  parse(html: string): TrendingRepo[] {
    const repoRegex = /<article[^>]*class="[^"]*Box-row[^"]*"[^>]*>([\s\S]*?)<\/article>/g;
    const results: TrendingRepo[] = [];
    let match: RegExpExecArray | null;

    while ((match = repoRegex.exec(html)) !== null) {
      const repo = this.parseRepoBlock(match[1]);
      if (repo) results.push(repo);
    }

    return results;
  }

  private parseRepoBlock(block: string): TrendingRepo | null {
    const href = block.match(/<h2[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>/)?.[1];
    if (!href || !/^\/[^/]+\/[^/]+$/.test(href)) return null;
    const fullName = href.replace(/^\//, '');

    // Total stars are occasionally absent; today's count is a sane fallback.
    const starsToday = this.matchStarsToday(block) ?? 0;
    const stars = this.matchTotalStars(block) ?? starsToday;

    return {
      fullName,
      url: `https://github.com/${fullName}`,
      description: this.matchDescription(block),
      stars,
      starsToday,
    };
  }

  private matchDescription(block: string): string | null {
    const raw = block.match(/<p[^>]*class="[^"]*col-9[^"]*"[^>]*>([\s\S]*?)<\/p>/)?.[1];
    return raw ? stripHtml(raw) || null : null;
  }

  private matchStarsToday(block: string): number | null {
    const raw = block.match(/([\d,]+)\s+stars?\s+today/)?.[1];
    return raw ? parseInt(raw.replace(/,/g, ''), 10) : null;
  }

  private matchTotalStars(block: string): number | null {
    const raw = block.match(/stargazers[\s\S]*?<\/svg>\s*([\d,]+)\s*<\/a>/)?.[1];
    if (!raw) return null;
    const parsed = parseInt(raw.replace(/,/g, ''), 10);
    return Number.isNaN(parsed) ? null : parsed;
  }
}

/** Fetches github.com/trending and stores the top repositories as feed items. */
export class GithubTrendsRefresher implements SourceRefresher {
  readonly sourceType = 'github_trends' as const;

  constructor(
    private readonly http: Pick<HttpClient, 'fetchText'> = defaultHttpClient,
    private readonly parser: GithubTrendingParser = new GithubTrendingParser(),
    private readonly feedItems: typeof feedItemRepository = feedItemRepository,
  ) {}

  async refresh(source: SourceConfig): Promise<RefreshResult> {
    const html = await this.http.fetchText(TRENDING_URL, { headers: { accept: 'text/html' } });

    const repos = this.parser.parse(html);
    const now = new Date();
    const limit = Math.max(1, Math.min(source.limit, 25));

    const rows: FeedItemRow[] = repos.slice(0, limit).map((repo, index) => ({
      sourceConfigId: source.id,
      externalId: repo.fullName,
      sourceType: 'github_trends',
      mode: '',
      title: repo.fullName,
      body: repo.description,
      url: repo.url,
      score: repo.stars,
      commentsCount: repo.starsToday,
      sortOrder: index,
      publishedAt: null,
    }));

    if (rows.length === 0) {
      throw new Error('GitHub trending page returned no repos');
    }

    await this.feedItems.replaceForSource(rows, now);
    return { count: rows.length };
  }
}

export const githubTrendsRefresher = new GithubTrendsRefresher();
