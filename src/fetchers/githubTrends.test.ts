import { describe, it, expect } from 'vitest';
import { GithubTrendingParser } from './githubTrends';

const parseTrendingHtml = (html: string) => new GithubTrendingParser().parse(html);

const repoBlock = (fullName: string, description: string, starsTotal: number, starsToday: number) => `
<article class="Box-row">
  <h2 class="h3 lh-condensed">
    <a href="/${fullName}">${fullName.split('/')[1]}</a>
  </h2>
  <p class="col-9 color-fg-muted my-1 pr-4">${description}</p>
  <div class="f6 color-fg-muted mt-2">
    <span itemprop="programmingLanguage">TypeScript</span>
    <a class="Link--muted" href="/${fullName}/stargazers">
      <svg></svg> ${starsTotal.toLocaleString()}
    </a>
    <span class="d-inline-block float-sm-right">${starsToday.toLocaleString()} star${starsToday === 1 ? '' : 's'} today</span>
  </div>
</article>`;

describe('parseTrendingHtml', () => {
  it('parses a single repo', () => {
    const html = repoBlock('owner/repo', 'A great tool', 5000, 150);
    const repos = parseTrendingHtml(html);
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({
      fullName: 'owner/repo',
      url: 'https://github.com/owner/repo',
      description: 'A great tool',
      stars: 5000,
      starsToday: 150,
    });
  });

  it('parses multiple repos, including a singular "1 star today"', () => {
    const html = [
      repoBlock('a/b', 'desc 1', 100, 10),
      repoBlock('c/d', 'desc 2', 200, 1),
    ].join('\n');
    const repos = parseTrendingHtml(html);
    expect(repos).toHaveLength(2);
    expect(repos[0]).toMatchObject({ fullName: 'a/b', stars: 100, starsToday: 10 });
    expect(repos[1]).toMatchObject({ fullName: 'c/d', stars: 200, starsToday: 1 });
  });

  it('defaults stars to starsToday when total stars not found', () => {
    const html = `<article class="Box-row">
      <h2><a href="/owner/repo">repo</a></h2>
      <p class="col-9">desc</p>
      <span>50 stars today</span>
    </article>`;
    const repos = parseTrendingHtml(html);
    expect(repos[0].stars).toBe(50);
  });

  it('strips HTML from description', () => {
    const html = repoBlock('x/y', 'A <b>bold</b> tool &amp; library', 100, 5);
    const repos = parseTrendingHtml(html);
    expect(repos[0].description).toBe('A bold tool & library');
  });

  it('skips non-repo links (login, sponsors)', () => {
    const html = `<article class="Box-row"><h2><a href="/login">Login</a></h2></article>`;
    const repos = parseTrendingHtml(html);
    expect(repos).toHaveLength(0);
  });

  it('ignores empty article blocks', () => {
    const html = repoBlock('valid/repo', 'works', 100, 5) + '<article class="Box-row">\n\n</article>';
    const repos = parseTrendingHtml(html);
    expect(repos).toHaveLength(1);
    expect(repos[0].fullName).toBe('valid/repo');
  });

  it('handles repos with description in many paragraphs', () => {
    const html = repoBlock('multi/line', 'Line 1<br>Line 2<br>Line 3', 50, 10);
    const repos = parseTrendingHtml(html);
    expect(repos[0].description).toBe('Line 1Line 2Line 3');
  });
});
