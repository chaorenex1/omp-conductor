import { strict as assert } from 'node:assert';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const observerChange = { path: 'src/y.txt', before: 'other\n', after: 'drift\n' } as const;

// Called only for the installed provider child already intercepted by the native fixture.
export function observeDiscoveryPipe(child: ChildProcess, { root, arm, trace }: { root: string; arm: string; trace: string }) {
  const { stdin, pid } = child;
  assert(stdin && pid, 'The real discovery child did not expose its control pipe');
  const record = (event: string, instance: string, data = {}) => appendFileSync(trace,
    JSON.stringify({ event, instance, pid, hostPid: process.pid, monotonic: performance.now(), ...data }) + '\n');
  const write = stdin.write;
  stdin.write = new Proxy(write, { apply(send, stream, args) {
    const line: unknown = args[0];
    if (typeof line === 'string' && line.startsWith('OMP-DISCOVERY\t1\t')) {
      stdin.write = write;
      const [, , rawInstance, rawRoot] = line.split('\t');
      assert(rawInstance && rawRoot, 'Missing identity in the actual native discovery request');
      const instance = Buffer.from(rawInstance, 'hex').toString('utf8');
      const worktree = realpathSync.native(Buffer.from(rawRoot, 'hex').toString('utf8'));
      if (worktree === root) {
        let interrupted = false;
        record('observer-request', instance);
        const watch = setInterval(() => {
          if (!existsSync(arm) || readFileSync(arm, 'utf8') !== instance) return;
          assert(stdin.writable && !stdin.writableEnded && child.exitCode === null && child.signalCode === null,
            'The armed discovery instance no longer owns an open pipe');
          unlinkSync(arm);
          clearInterval(watch);
          interrupted = true;
          record('observer-pipe-end', instance);
          stdin.end();
        }, 10);
        watch.unref();
        child.once('close', (code, signal) => {
          clearInterval(watch);
          record('observer-child-closed', instance, { code, signal, interrupted });
          if (!interrupted) return;
          // The real child and its output have stopped. Write synchronously before a replacement can spawn in this host.
          const path = join(root, observerChange.path);
          const before = statSync(path);
          assert.equal(readFileSync(path, 'utf8'), observerChange.before);
          writeFileSync(path, observerChange.after);
          utimesSync(path, before.atime, before.mtime);
          const after = statSync(path);
          assert.equal(after.size, before.size);
          record('observer-offline-edit', instance, { ...observerChange, size: after.size, beforeMtimeMs: before.mtimeMs, afterMtimeMs: after.mtimeMs });
        });
      }
    }
    return Reflect.apply(send, stream, args);
  } });
}
