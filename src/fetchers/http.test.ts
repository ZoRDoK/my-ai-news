import { describe, it, expect } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { defaultHttpClient, HttpFetchError } from './http';

// The fetch layer is exercised against a real local HTTP server — no mocks.
// These contracts matter in production: fetchers rely on non-2xx throwing
// (rate-limit handling), redirect following (nitter → x.com links) and
// response headers (x-ratelimit-* hints).
async function withServer(handler: http.RequestListener, test: (baseUrl: string) => Promise<void>) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await test(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('fetch layer', () => {
  it('returns the response body for a 200 and sends a user-agent header', async () => {
    await withServer((req, res) => {
      res.setHeader('content-type', 'text/plain');
      res.end(`ua:${req.headers['user-agent'] ?? ''}`);
    }, async (baseUrl) => {
      const body = await defaultHttpClient.fetchText(`${baseUrl}/feed`);
      expect(body).toMatch(/^ua:Mozilla\//);
    });
  });

  it('keeps an explicit caller user-agent instead of rotating one', async () => {
    await withServer((req, res) => {
      res.setHeader('content-type', 'text/plain');
      res.end(`ua:${req.headers['user-agent'] ?? ''}`);
    }, async (baseUrl) => {
      const body = await defaultHttpClient.fetchText(`${baseUrl}/feed`, {
        headers: { 'user-agent': 'custom-ua/1.0' },
      });
      expect(body).toBe('ua:custom-ua/1.0');
    });
  });

  it.each([403, 429])('preserves the exact HTTP error for %i without retrying', async (statusCode) => {
    let requests = 0;
    await withServer((_req, res) => {
      requests += 1;
      res.statusCode = statusCode;
      res.end('slow down');
    }, async (baseUrl) => {
      const url = `${baseUrl}/limited`;
      for (const method of ['fetchText', 'fetchJson', 'fetchTextWithHeaders'] as const) {
        const response = defaultHttpClient[method](url);
        await expect(response).rejects.toBeInstanceOf(HttpFetchError);
        await expect(response).rejects.toMatchObject({
          name: 'HttpFetchError', url, statusCode, message: `GET ${url} failed: ${statusCode}`,
        });
      }
      expect(requests).toBe(3);
    });
  });

  it('follows redirects, including relative locations', async () => {
    await withServer((req, res) => {
      if (req.url === '/start') {
        res.statusCode = 302;
        res.setHeader('location', '/final');
        res.end();
      } else {
        res.end('landed');
      }
    }, async (baseUrl) => {
      await expect(defaultHttpClient.fetchText(`${baseUrl}/start`)).resolves.toBe('landed');
    });
  });

  it.each(['fetchText', 'fetchJson'] as const)('%s stops after 3 redirects and reports the original URL', async (method) => {
    let requests = 0;
    await withServer((_req, res) => {
      requests += 1;
      res.statusCode = 302;
      res.setHeader('location', `/loop/${requests}`);
      res.end();
    }, async (baseUrl) => {
      const url = `${baseUrl}/loop`;
      await expect(defaultHttpClient[method](url)).rejects.toMatchObject({
        name: 'HttpFetchError', url, statusCode: 302, message: `GET ${url} failed: 302`,
      });
      expect(requests).toBe(4);
    });
  });

  it('fetchJson parses a JSON body', async () => {
    await withServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: { children: [{ id: 'abc' }] } }));
    }, async (baseUrl) => {
      await expect(defaultHttpClient.fetchJson<{ data: { children: { id: string }[] } }>(`${baseUrl}/listing.json`))
        .resolves.toEqual({ data: { children: [{ id: 'abc' }] } });
    });
  });

  it('fetchJson forwards caller headers through a relative redirect', async () => {
    const paths: string[] = [];
    await withServer((req, res) => {
      paths.push(req.url ?? '');
      if (req.url === '/start') {
        res.statusCode = 302;
        res.setHeader('location', '/final');
        res.end();
      } else {
        res.end(JSON.stringify({ accept: req.headers.accept, userAgent: req.headers['user-agent'] }));
      }
    }, async (baseUrl) => {
      const options = { headers: { accept: 'application/json', 'user-agent': 'custom-json/1.0' } };
      await expect(defaultHttpClient.fetchJson(`${baseUrl}/start`, options))
        .resolves.toEqual({ accept: 'application/json', userAgent: 'custom-json/1.0' });
      expect(paths).toEqual(['/start', '/final']);
    });
  });

  it.each([
    { statusCode: 200, body: 'not JSON' },
    { statusCode: 204, body: '' },
  ])('fetchJson leaves invalid JSON after $statusCode as SyntaxError', async ({ statusCode, body }) => {
    await withServer((_req, res) => {
      res.statusCode = statusCode;
      res.end(body);
    }, async (baseUrl) => {
      const response = defaultHttpClient.fetchJson(`${baseUrl}/invalid`);
      await expect(response).rejects.toBeInstanceOf(SyntaxError);
      await expect(response).rejects.not.toBeInstanceOf(HttpFetchError);
    });
  });

  it('fetchJson propagates socket errors without converting them to HTTP errors', async () => {
    await withServer((req) => req.socket.destroy(), async (baseUrl) => {
      const response = defaultHttpClient.fetchJson(`${baseUrl}/disconnected`);
      await expect(response).rejects.toMatchObject({ message: 'socket hang up', code: 'ECONNRESET' });
      await expect(response).rejects.not.toBeInstanceOf(HttpFetchError);
    });
  });

  it('fetchTextWithHeaders returns response headers needed for rate limiting', async () => {
    await withServer((_req, res) => {
      res.setHeader('x-ratelimit-remaining', '0.42');
      res.setHeader('x-ratelimit-reset', '58');
      res.end('<rss/>');
    }, async (baseUrl) => {
      const { body, headers } = await defaultHttpClient.fetchTextWithHeaders(`${baseUrl}/feed.rss`);
      expect(body).toBe('<rss/>');
      expect(headers.get('x-ratelimit-remaining')).toBe('0.42');
      expect(headers.get('x-ratelimit-reset')).toBe('58');
    });
  });
});
