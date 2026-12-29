// Disposable child/Worker used to pause a real claim at a durable staging boundary.
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { isMainThread, parentPort, threadId, Worker, workerData } from 'node:worker_threads';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';

function waitForFile(path: string) {
  const deadline = performance.now() + 15_000;
  const park = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(path)) {
    if (performance.now() >= deadline) throw new Error(`Missing release at the staged test boundary: ${path}.`);
    Atomics.wait(park, 0, 0, 10);
  }
}

if (!isMainThread) {
  const { root, session } = workerData as { root: string; session: string };
  const store = openWorkspaceStore(root, 'local');
  try {
    const lease = store.claimCoordinator(session);
    store.releaseCoordinator(lease);
    parentPort!.postMessage({ pid: process.pid, threadId, lease });
  } finally { store.close(); }
} else {
  const [, , root, session, gate, retry, boundary] = process.argv;
  if (!root || !session) throw new Error('Pass the disposable project root and session.');
  if (gate) {
    const run = Database.prototype.run;
    let certified = false;
    Database.prototype.run = function <Params extends SQLQueryBindings[]>(this: Database, sql: string, ...bindings: Params[]) {
      const result = run.call(this, sql, ...bindings);
      if (sql.startsWith('UPDATE workspace_input_upgrades SET certification=')) {
        if (this.inTransaction || result.changes !== 1) throw new Error('Expected a durable staging boundary before cutover.');
        if (boundary === 'late') certified = true;
        else {
          // The independent lock controls its own duration; no SQLite busy waits are needed in the retry test.
          if (retry) this.exec('PRAGMA busy_timeout=0');
          console.log('staged');
          waitForFile(gate);
        }
      }
      return result;
    };
    if (boundary === 'late') {
      const transaction = Database.prototype.transaction;
      Database.prototype.transaction = function <A extends unknown[], T>(this: Database, callback: (...args: A) => T) {
        const execute = transaction<A, T>;
        const apply = execute.call(this, callback);
        if (!certified) return apply;
        certified = false;
        // By the time cutover starts, preparation's content hashes have been checked.
        return Object.assign((...args: A) => apply(...args), {
          deferred: apply.deferred,
          exclusive: apply.exclusive,
          immediate(...args: A) {
            console.log('staged');
            waitForFile(gate);
            console.log('acquiring');
            return apply.immediate(...args);
          },
        });
      };
    }
  }
  const store = openWorkspaceStore(root, 'local');
  let open = true;
  try {
    if (retry) {
      let firstError: unknown;
      try { store.claimCoordinator('locked'); }
      catch (error) { firstError = error; }
      if (!(firstError instanceof Error) || !/locked|busy/i.test(firstError.message)) {
        throw new Error(`Expected the independent SQLite lock to reject cutover: ${String(firstError)}`);
      }
      store.close();
      open = false;
      console.log('locked');
      waitForFile(retry);
      const worker = new Worker(new URL(import.meta.url), { workerData: { root, session } });
      const { promise, resolve, reject } = Promise.withResolvers<{ pid: number; threadId: number; lease: unknown }>();
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`Fresh worker exited before returning its claim: ${code}`)));
      const outcome = await promise;
      if (outcome.pid !== process.pid || outcome.threadId === threadId) throw new Error('Retry did not use a fresh isolate in this process.');
      console.log(JSON.stringify(outcome.lease));
    } else {
      const lease = store.claimCoordinator(session);
      store.releaseCoordinator(lease);
      console.log(JSON.stringify(lease));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally { if (open) store.close(); }
}
