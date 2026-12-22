import { describe, expect, it, vi } from 'vitest';

// execFile мокается целиком (в callback-стиле, как ждёт promisify):
// agentBrowserExec не должен никуда ходить.
const execFileMock = vi.fn();
vi.mock('node:child_process', () => ({ execFile: (...args: unknown[]) => execFileMock(...args) }));
vi.mock('./config', () => ({ fetcherConfig: { agentBrowserBin: 'agent-browser' } }));

import { agentBrowserExec } from './agentBrowserClient';

type ExecCallback = (error: Error | null, result?: { stdout: string }) => void;

/** Успешный вызов: cb(null, {stdout}). */
function execResolves(stdout: string): void {
  execFileMock.mockImplementationOnce((_cmd: unknown, _args: unknown, _opts: unknown, cb: ExecCallback) => {
    cb(null, { stdout });
  });
}

/** Ненулевой exit: cb(Error с stdout/stderr/signal/killed/code) — как
 *  это делает реальный execFile. */
function execRejects(fields: Record<string, unknown>): void {
  execFileMock.mockImplementationOnce((_cmd: unknown, _args: unknown, _opts: unknown, cb: ExecCallback) => {
    const error = new Error('Command failed: agent-browser') as Error & Record<string, unknown>;
    Object.assign(error, fields);
    cb(error);
  });
}

describe('agentBrowserExec', () => {
  it('returns the parsed JSON response on success', async () => {
    execResolves('{"success":true,"data":{"result":42},"error":null}');

    await expect(agentBrowserExec<number>(['--session', 's', 'eval', '1+1'])).resolves.toEqual({
      success: true,
      data: { result: 42 },
      error: null,
    });
    expect(execFileMock).toHaveBeenCalledWith(
      'agent-browser',
      ['--session', 's', 'eval', '1+1', '--json'],
      expect.objectContaining({ timeout: 20_000 }),
      expect.any(Function),
    );
  });

  it('surfaces the CLI JSON error from stdout on non-zero exit (was masked as «process error»)', async () => {
    execRejects({
      code: 1,
      stdout: '{"success":false,"data":null,"error":"Operation timed out. The page may still be loading."}',
      stderr: '',
    });

    await expect(agentBrowserExec(['--session', 's', 'open', 'https://x.com/opencode'])).rejects.toThrow(
      'agent-browser --session failed: Operation timed out. The page may still be loading.',
    );
  });

  it('reports our exec timeout when the process was killed by it', async () => {
    execRejects({ killed: true, signal: 'SIGTERM', stdout: '', stderr: '' });

    await expect(agentBrowserExec(['--session', 's', 'open', 'https://x.com/opencode'], 45_000)).rejects.toThrow(
      'agent-browser --session failed: timed out after 45000 ms',
    );
  });

  it('reports the signal when the process was killed externally', async () => {
    execRejects({ signal: 'SIGKILL', stdout: '', stderr: '' });

    await expect(agentBrowserExec(['--session', 's', 'eval', '1'])).rejects.toThrow(
      'agent-browser --session failed: killed by SIGKILL',
    );
  });

  it('falls back to stderr, then to the exit code', async () => {
    execRejects({ code: 3, stdout: 'not json', stderr: 'chrome not found\n' });
    await expect(agentBrowserExec(['close'])).rejects.toThrow('agent-browser close failed: chrome not found');

    execRejects({ code: 3, stdout: '', stderr: '' });
    await expect(agentBrowserExec(['close'])).rejects.toThrow('agent-browser close failed: exit 3');

    execRejects({ stdout: '', stderr: '' });
    await expect(agentBrowserExec(['close'])).rejects.toThrow('agent-browser close failed: process error');
  });

  it('rejects non-JSON stdout with a dedicated message', async () => {
    execResolves('plain text');

    await expect(agentBrowserExec(['--session', 's', 'close'])).rejects.toThrow(
      'agent-browser --session: non-JSON output',
    );
  });

  it('rejects success:false responses with the CLI error text', async () => {
    execResolves('{"success":false,"data":null,"error":"daemon connection refused"}');

    await expect(agentBrowserExec(['--session', 's', 'close'])).rejects.toThrow(
      'agent-browser --session failed: daemon connection refused',
    );
  });
});
