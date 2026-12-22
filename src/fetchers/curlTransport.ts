import { spawn } from 'node:child_process';
import { fetcherConfig } from './config';

/** Runs `curl` and resolves its stdout. Exit 22 (HTTP error) still carries the
 *  body, so the status code is parsed from the -w trailer instead of --fail:
 *  callers need the body for stub-page detection even on non-2xx. */
function runCurl(args: string[]): Promise<{ body: string; statusCode: number; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (exitCode) => {
      const output = Buffer.concat(chunks).toString('utf8');
      // The last line is the %{http_code} trailer appended via -w.
      const trailer = output.lastIndexOf('\n');
      const statusCode = Number(output.slice(trailer + 1).trim());
      const body = output.slice(0, trailer);
      if (!Number.isFinite(statusCode)) {
        reject(new Error(`curl exited ${exitCode} without status trailer: ${stderr.trim().slice(0, 200)}`));
        return;
      }
      resolve({ body, statusCode, exitCode });
    });
  });
}

/** GET via the system curl binary with explicit headers. Needed for hosts
 *  that gate on the TLS client fingerprint (JA3): rss.xcancel.com throttles
 *  Node's TLS stack to ~1 successful response per ~2 minutes (every other
 *  request gets the "RSS reader not yet whitelisted!" stub) while curl's
 *  fingerprint is served unconditionally (verified 2026-08-28/29: 9/9 curl
 *  probes passed with 6s gaps vs 1/3+0/4 for Node http1/http2). */
export async function fetchTextViaCurl(url: string, headers: Record<string, string> = {}): Promise<string> {
  const args = [
    '-sS',
    '--max-time', String(Math.ceil(fetcherConfig.fetchTimeoutMs / 1000)),
    '-w', '\n%{http_code}',
  ];
  for (const [name, value] of Object.entries(headers)) {
    args.push('-H', `${name}: ${value}`);
  }
  args.push(url);

  const { body, statusCode } = await runCurl(args);
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(`GET ${url} failed: ${statusCode}`);
  }
  return body;
}
