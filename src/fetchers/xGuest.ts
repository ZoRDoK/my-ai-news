// X (Twitter) user timeline via the web client GraphQL API.
//
// Requires an operator-supplied bearer token (X_GUEST_BEARER, read through
// fetcherConfig). Without it the optional guest path is skipped and callers
// fall back to the RSS mirror chain.
//
// Two requests per channel: UserByScreenName (screen name → rest_id, cached)
// and UserTweets (timeline instructions → tweet_results; long tweets live in
// note_tweet, retweets wrap retweeted_status_result).
//
// Query ids / features blobs rotate every few weeks — if this starts failing
// with 403, refresh them from x.com main.js or the library (see the
// x-feed-rss-sources skill).
import https from 'node:https';
import { fetcherConfig } from './config';
import { createLogger } from '../logger';
import { rateLimitGate } from './rateLimit';

const logger = createLogger('x-guest');

export interface GuestTweet {
  id: string;
  text: string;
  url: string;
  publishedAt: Date | null;
  /** Like count already present in the timeline payload; null when the tweet
   *  object carries none. Listing metadata — no per-tweet request. */
  likes: number | null;
}

export type GuestTimelineFetcher = (username: string, limit: number) => Promise<GuestTweet[]>;

type GuestSend = (
  url: string,
  bearer: string,
  timeoutMs?: number,
) => Promise<{ statusCode: number; body: string }>;

const USER_BY_SCREEN_NAME_QUERY_ID = 'AWbeRIdkLtqTRN7yL_H8yw';
const USER_TWEETS_QUERY_ID = 'N2tFDY-MlrLxXJ9F_ZxJGA';

const USER_TWEETS_FEATURES = JSON.stringify({
  rweb_video_screen_enabled: false,
  profile_label_improvements_pcf_label_in_post_enabled: true,
  responsive_web_profile_redirect_enabled: false,
  rweb_tipjar_consumption_enabled: false,
  verified_phone_label_enabled: false,
  creator_subscriptions_tweet_preview_api_enabled: true,
  responsive_web_graphql_timeline_navigation_enabled: true,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  premium_content_api_read_enabled: false,
  communities_web_enable_tweet_community_results_fetch: true,
  c9s_tweet_anatomy_moderator_badge_enabled: true,
  responsive_web_grok_analyze_button_fetch_trends_enabled: false,
  responsive_web_grok_analyze_post_followups_enabled: true,
  responsive_web_jetfuel_frame: true,
  responsive_web_grok_share_attachment_enabled: true,
  responsive_web_grok_annotations_enabled: true,
  articles_preview_enabled: true,
  responsive_web_edit_tweet_api_enabled: true,
  graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
  view_counts_everywhere_api_enabled: true,
  longform_notetweets_consumption_enabled: true,
  responsive_web_twitter_article_tweet_consumption_enabled: true,
  tweet_awards_web_tipping_enabled: false,
  responsive_web_grok_show_grok_translated_post: true,
  responsive_web_grok_analysis_button_from_backend: true,
  post_ctas_fetch_enabled: true,
  freedom_of_speech_not_reach_fetch_enabled: true,
  standardized_nudges_misinfo: true,
  tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
  longform_notetweets_rich_text_read_enabled: true,
  longform_notetweets_inline_media_enabled: true,
  responsive_web_grok_image_annotation_enabled: true,
  responsive_web_grok_imagine_annotation_enabled: true,
  responsive_web_grok_community_note_auto_translation_is_enabled: false,
  responsive_web_enhance_cards_enabled: false,
});

const USER_BY_SCREEN_NAME_FEATURES = JSON.stringify({
  hidden_profile_subscriptions_enabled: true,
  profile_label_improvements_pcf_label_in_post_enabled: true,
  responsive_web_profile_redirect_enabled: false,
  rweb_tipjar_consumption_enabled: false,
  verified_phone_label_enabled: false,
  subscriptions_verification_info_is_identity_verified_enabled: true,
  subscriptions_verification_info_verified_since_enabled: true,
  highlights_tweets_tab_ui_enabled: true,
  responsive_web_twitter_article_notes_tab_enabled: true,
  subscriptions_feature_can_gift_premium: true,
  creator_subscriptions_tweet_preview_api_enabled: true,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  responsive_web_graphql_timeline_navigation_enabled: true,
});

const REQUEST_HEADERS: Record<string, string> = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36',
  accept: '*/*',
  'accept-language': 'en-US,en;q=0.9',
  referer: 'https://x.com/',
};

function httpsGet(url: string, bearer: string, timeoutMs = 20_000): Promise<{ statusCode: number; body: string }> {
  const headers = { ...REQUEST_HEADERS, authorization: `Bearer ${bearer}` };
  return new Promise((resolve, reject) => {
    const req = https.request(new URL(url), { method: 'GET', headers, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body }));
    });
    req.on('timeout', () => req.destroy(new Error(`x.com request timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.end();
  });
}

/** Raw tweet objects extracted from a UserTweets timeline. */
type RawTweet = {
  rest_id?: string;
  legacy?: {
    full_text?: string;
    created_at?: string;
    favorite_count?: number | null;
    in_reply_to_status_id_str?: string | null;
    retweeted_status_result?: unknown;
  };
  note_tweet?: { note_tweet_results?: { result?: { text?: string } } };
};

function extractTweets(timelineJson: unknown): RawTweet[] {
  const instructions =
    (timelineJson as {
      data?: { user?: { result?: { timeline?: { timeline?: { instructions?: unknown[] } } } } };
    })?.data?.user?.result?.timeline?.timeline?.instructions ?? [];

  const tweets: RawTweet[] = [];
  for (const instruction of instructions) {
    const entries = (instruction as { entries?: unknown[] }).entries ?? [];
    for (const entry of entries) {
      const content = (entry as { content?: { itemContent?: { tweet_results?: { result?: unknown } } } }).content;
      const raw = content?.itemContent?.tweet_results?.result as
        | (RawTweet & { __typename?: string; tweet?: RawTweet })
        | undefined;
      if (!raw) continue;
      // Visibility-limited tweets wrap the real payload one level deeper.
      const tweet = raw.__typename === 'TweetWithVisibilityResults' ? raw.tweet : raw;
      if (tweet?.legacy || tweet?.rest_id) tweets.push(tweet);
    }
  }
  return tweets;
}

function toGuestTweet(raw: RawTweet, username: string): GuestTweet | null {
  const id = raw.rest_id;
  if (!id) return null;
  const legacy = raw.legacy ?? {};
  // Long tweets (>280 chars) carry the full text in note_tweet.
  const text = raw.note_tweet?.note_tweet_results?.result?.text ?? legacy.full_text ?? '';
  const publishedAt = legacy.created_at ? new Date(legacy.created_at) : null;
  const likes = typeof legacy.favorite_count === 'number' ? legacy.favorite_count : null;
  return {
    id,
    text,
    url: `https://x.com/${username}/status/${id}`,
    publishedAt: publishedAt && !Number.isNaN(publishedAt.getTime()) ? publishedAt : null,
    likes,
  };
}

/** Read-only X timeline client: public web-client bearer, no accounts. */
export class XGuestTimelineClient {
  /** screen name → user id (stable forever, cached for the process lifetime). */
  private readonly userIds = new Map<string, string>();

  constructor(
    private readonly send: GuestSend = httpsGet,
    private readonly bearer: string | undefined = fetcherConfig.xGuestBearer,
  ) {}

  private async graphql(url: string, bearer: string): Promise<unknown> {
    // Paced through the shared gate: the bearer-only flow is rate-limited
    // per IP and bursts of parallel channel refreshes draw immediate 429s.
    // The non-200 check lives inside the callback so the gate sees the
    // block (429/403 → cooldown) rather than recording a success first.
    const res = await rateLimitGate.schedule(url, async () => {
      const response = await this.send(url, bearer);
      if (response.statusCode !== 200) {
        throw new Error(`x.com graphql failed: HTTP ${response.statusCode}`);
      }
      return response;
    });
    return JSON.parse(res.body);
  }

  private async resolveUserId(username: string, bearer: string): Promise<string> {
    const cached = this.userIds.get(username);
    if (cached) return cached;

    const variables = JSON.stringify({ screen_name: username, withGrokTranslatedBio: true });
    const url =
      `https://api.x.com/graphql/${USER_BY_SCREEN_NAME_QUERY_ID}/UserByScreenName` +
      `?variables=${encodeURIComponent(variables)}&features=${encodeURIComponent(USER_BY_SCREEN_NAME_FEATURES)}` +
      `&fieldToggles=${encodeURIComponent('{"withPayments":false,"withAuxiliaryUserLabels":true}')}`;
    const json = (await this.graphql(url, bearer)) as {
      data?: { user?: { result?: { rest_id?: string } } };
    };
    const userId = json.data?.user?.result?.rest_id;
    if (!userId) throw new Error(`user lookup failed for @${username}`);
    this.userIds.set(username, userId);
    return userId;
  }

  async fetchTweets(username: string, limit: number): Promise<GuestTweet[]> {
    const bearer = this.bearer?.trim();
    if (!bearer) {
      logger.debug('X_GUEST_BEARER is not set; skipping X guest timeline');
      return [];
    }

    const userId = await this.resolveUserId(username, bearer);
    const count = Math.min(Math.max(limit, 1), 50);
    const variables = JSON.stringify({
      userId,
      count,
      includePromotedContent: false,
      withQuickPromoteEligibilityTweetFields: true,
      withVoice: true,
    });
    const url =
      `https://api.x.com/graphql/${USER_TWEETS_QUERY_ID}/UserTweets` +
      `?variables=${encodeURIComponent(variables)}&features=${encodeURIComponent(USER_TWEETS_FEATURES)}` +
      `&fieldToggles=${encodeURIComponent('{"withArticlePlainText":false}')}`;

    const rawTweets = extractTweets(await this.graphql(url, bearer));
    const tweets: GuestTweet[] = [];
    for (const raw of rawTweets) {
      const tweet = toGuestTweet(raw, username);
      if (tweet) tweets.push(tweet);
      if (tweets.length >= count) break;
    }
    return tweets;
  }
}

/** Shared instance: user-id lookups are cached across all X channels. */
const sharedGuestClient = new XGuestTimelineClient();

export const xGuestTimeline: GuestTimelineFetcher = (username, limit) =>
  sharedGuestClient.fetchTweets(username, limit);
