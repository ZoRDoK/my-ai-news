import { githubTrendsRefresher } from './githubTrends';
import { opencodeGoModelsRefresher } from './opencode-go';
import { openRouterModelsRefresher } from './openrouter';
import { redditSourceRefresher } from './reddit';
import { xRssSourceRefresher } from './xRss';
import type { SourceRefresher, SourceType } from './types';

/** The Ollama model catalog source was removed (its X feed stays). The DB
 *  enum keeps the 'ollama' value for the historical, now-disabled config row
 *  and the preserved `models` rows, so the dispatch record still needs an
 *  entry — this guard only fires if someone re-enables that row by hand. */
const removedOllamaCatalogRefresher: SourceRefresher = {
  sourceType: 'ollama',
  refresh() {
    return Promise.reject(new Error('Ollama catalog source removed'));
  },
};

/** Historical R4 rows stay in the database, but their fetcher is retired. */
const removedR4CatalogRefresher: SourceRefresher = {
  sourceType: 'r4',
  refresh() {
    return Promise.reject(new Error('R4 catalog source removed'));
  },
};

/** One refresher per source type; the worker dispatches straight through it. */
export const sourceRefreshers: Readonly<Record<SourceType, SourceRefresher>> = {
  reddit: redditSourceRefresher,
  openrouter: openRouterModelsRefresher,
  ollama: removedOllamaCatalogRefresher,
  x_rss: xRssSourceRefresher,
  github_trends: githubTrendsRefresher,
  opencode_go: opencodeGoModelsRefresher,
  r4: removedR4CatalogRefresher,
};
