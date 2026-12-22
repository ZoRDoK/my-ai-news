import http from 'node:http';
import https from 'node:https';
import { fetcherConfig } from './config';

/** Rotating pool of realistic desktop browser user agents. */
const DESKTOP_USER_AGENTS: readonly string[] = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36 Edg/137.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.7; rv:136.0) Gecko/20100101 Firefox/136.0',
  'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 OPR/122.0.0.0',
];

function randomUserAgent(): string {
  return DESKTOP_USER_AGENTS[Math.floor(Math.random() * DESKTOP_USER_AGENTS.length)];
}

/** Non-2xx HTTP response. The message keeps the legacy
 *  "GET <url> failed: <status>" format because the rate-limit gate and the
 *  worker classify blocks (429/403) by message text. Headers are kept for the
 *  gate: a 429's x-ratelimit-reset says how long the window really is. */
export class HttpFetchError extends Error {
  constructor(
    public readonly url: string,
    public readonly statusCode: number,
    public readonly headers?: Headers,
  ) {
    super(`GET ${url} failed: ${statusCode}`);
    this.name = 'HttpFetchError';
  }
}

interface RawResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export interface RequestOptions {
  headers?: HeadersInit;
}

const MAX_REDIRECTS = 3;

/** HTTP GET client over node:http/https: socket-level timeouts that actually
 *  work (unlike undici's), bounded redirect following, and automatic
 *  user-agent rotation unless the caller supplies an explicit one. */
export class HttpClient {
  private readonly timeoutMs = fetcherConfig.fetchTimeoutMs;

  async fetchText(url: string, options: RequestOptions = {}): Promise<string> {
    const { statusCode, headers, body } = await this.request(url, options);
    this.assertSuccess(url, statusCode, toHeaders(headers));
    return body;
  }

  /** Body plus response headers — needed to honour rate-limit hints. */
  async fetchTextWithHeaders(url: string, options: RequestOptions = {}): Promise<{ body: string; headers: Headers }> {
    const { statusCode, headers, body } = await this.request(url, options);
    const responseHeaders = toHeaders(headers);
    this.assertSuccess(url, statusCode, responseHeaders);
    return { body, headers: responseHeaders };
  }

  async fetchJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
    const body = await this.fetchText(url, options);

    return JSON.parse(body) as T;
  }

  private async request(url: string, options: RequestOptions, redirectsLeft = MAX_REDIRECTS): Promise<RawResponse> {
    const parsedUrl = new URL(url);
    const transport = parsedUrl.protocol === 'http:' ? http : https;
    const requestHeaders = this.resolveHeaders(options.headers);

    return new Promise<RawResponse>((resolve, reject) => {
      const request = transport.request(
        parsedUrl,
        { method: 'GET', timeout: this.timeoutMs, headers: requestHeaders },
        (response) => {
          const statusCode = response.statusCode ?? 0;
          const location = response.headers.location;

          if (statusCode >= 300 && statusCode < 400 && location && redirectsLeft > 0) {
            response.resume();
            const target = new URL(location, url).toString();
            this.request(target, options, redirectsLeft - 1).then(resolve, reject);
            return;
          }

          collectBody(response).then(
            (body) => resolve({ statusCode, headers: lowercaseHeaders(response.headers), body }),
            reject,
          );
        },
      );

      request.on('timeout', () => {
        request.destroy(new Error(`GET ${url} timed out after ${this.timeoutMs}ms`));
      });
      request.on('error', reject);
      request.end();
    });
  }

  /** Caller-supplied user-agent wins; otherwise rotate a realistic desktop UA. */
  private resolveHeaders(initHeaders?: HeadersInit): Record<string, string> {
    if (!initHeaders) return { 'user-agent': randomUserAgent() };

    const supplied = new Headers(initHeaders);
    const userAgent = supplied.get('user-agent') ?? randomUserAgent();

    const merged: Record<string, string> = {};
    supplied.forEach((value, key) => {
      merged[key] = value;
    });
    merged['user-agent'] = userAgent;
    return merged;
  }

  private assertSuccess(url: string, statusCode: number, headers: Headers): void {
    if (statusCode < 200 || statusCode >= 300) throw new HttpFetchError(url, statusCode, headers);
  }
}

function toHeaders(raw: Record<string, string>): Headers {
  return new Headers(Object.entries(raw));
}

function collectBody(response: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    response.setEncoding('utf8');
    let body = '';
    response.on('data', (chunk: string) => {
      body += chunk;
    });
    response.on('end', () => resolve(body));
    response.on('error', reject);
  });
}

function lowercaseHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined) headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return headers;
}

// ---- Shared production instance ----

export const defaultHttpClient = new HttpClient();
