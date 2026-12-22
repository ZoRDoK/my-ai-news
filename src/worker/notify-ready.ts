import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appConfig } from '../config/app';

const execFileAsync = promisify(execFile);

export async function notifyWorkerReady(): Promise<void> {
  if (!appConfig.notifySocket) return;
  await execFileAsync('/usr/bin/systemd-notify', ['--ready', '--status=AI News worker ready'], { timeout: 5_000 });
}
