import { renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { processIdentity } from '../src/storage/process-identity.ts';

const pathKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const { CONDUCTOR_TEAM_DAEMON_DIR: directory, CONDUCTOR_TEAM_DAEMON_OUT: out, CONDUCTOR_TEAM_DAEMON_CLI: cli,
  OMP_DAEMON_DIR: runtime, OMP_DAEMON_TCP: tcp } = process.env;

// Witness the actual detached worker started by OMP, not a parent launch
// request. A worker may lose the daemon lock; this proves a process, not lease ownership.
if (Bun.isMainThread && process.argv[2] === '__omp_worker_daemon' && process.argv[1] && cli && isAbsolute(cli) &&
    pathKey(process.argv[1]) === pathKey(cli) && directory && isAbsolute(directory) && runtime === directory &&
    out && isAbsolute(out) && tcp === undefined) {
  const pid = process.pid;
  let stage = 'capture-process-identity';
  try {
    const identity = processIdentity(pid);
    const witness = join(out, `team-daemon-process-${pid}-${identity}.json`);
    const pending = `${witness}.pending`;
    stage = 'write-process-witness';
    writeFileSync(pending, JSON.stringify({ event: 'daemon-worker-entry', directory, pid, identity,
      monotonicMs: Number(process.hrtime.bigint()) / 1e6 }) + '\n');
    stage = 'publish-process-witness';
    renameSync(pending, witness);
  } catch (error) {
    const thrown = error instanceof Error ? error as NodeJS.ErrnoException : undefined;
    // Do not include exception messages or a raw stack: they can contain
    // commands, installation paths, or values inherited by the worker.
    const location = /(?:team-trace-daemon-preload|process-identity)\.ts:\d+:\d+/.exec(thrown?.stack ?? '')?.[0];
    const name = thrown && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(thrown.name) ? thrown.name : 'Error';
    const code = typeof thrown?.code === 'string' && /^[A-Z][A-Z0-9_]{0,47}$/.test(thrown.code) ? thrown.code : undefined;
    try { writeFileSync(join(out, `team-daemon-observer-error-${pid}.json`), JSON.stringify({ pid, stage, error: name, code, location }) + '\n'); }
    catch { /* Losing the witness must not alter native daemon startup or shutdown. */ }
  }
}
