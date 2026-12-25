import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { IsolationReceipt } from './model.ts';

export const nativeBackend = 'rcopy';

// The launcher resolves the active profile once, before any task or seed is created.
export function nativeMode(): boolean {
  const mode = process.env.OMP_CONDUCTOR_MODE;
  if (mode !== 'isolated' && mode !== 'local') throw new Error('隔离模式未初始化，请通过 omp-conductor 启动。');
  return mode === 'isolated';
}

// Beside OMP's owner marker, never inside the working tree or its captured patch.
// OMP recreates this parent for every isolation and removes it on cleanup.
const receiptPath = (cwd: string) => join(dirname(cwd), '.conductor-isolation.json');

export function observeIsolation(cwd: string, member: string, receipt: IsolationReceipt) {
  writeFileSync(receiptPath(cwd), JSON.stringify({ pid: process.pid, member, receipt }), { flag: 'wx', mode: 0o600 });
}

// Called only after the session has attested OMP's live pid, member and directory.
export function takeIsolation(cwd: string, member: string): IsolationReceipt | undefined {
  const path = receiptPath(cwd);
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const record = JSON.parse(raw);
  if (record.pid !== process.pid || record.member !== member) return;
  unlinkSync(path);
  return record.receipt;
}
