// Loaded only by the disposable format-5 installed-entry crash test.
import { strict as assert } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';

const root = process.env.OMP_CONDUCTOR_ROOT;
const marker = process.env.CONDUCTOR_ACCEPTANCE_GIT_FAULT_MARKER;
const message = process.env.CONDUCTOR_ACCEPTANCE_GIT_FAULT_MESSAGE;
assert(root && marker && message);
const database = resolve(join(root, '.omp', 'conductor', 'state.db'));
writeFileSync(`${marker}.loaded`, JSON.stringify({ pid: process.pid, root }) + '\n');

// Observe the installed store's real transactions regardless of how its extension is loaded.
// Exit before committing the final receipt; the verified Git journal was committed earlier.
const transaction = Database.prototype.transaction;
Database.prototype.transaction = function <A extends unknown[], T>(this: Database, callback: (...args: A) => T) {
  const run = transaction<A, T>;
  if (resolve(this.filename) !== database) return run.call(this, callback);
  const db = this;
  return run.call(db, function (this: unknown, ...args: A) {
    const result = callback.apply(this, args);
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='goals'").get()) return result;
    const row = db.query<{ format: number; snapshot: string }, []>('SELECT format,snapshot FROM goals ORDER BY id DESC LIMIT 1').get();
    if (row?.format !== 5) return result;
    const { board } = JSON.parse(row.snapshot) as { board: { closed: boolean; delivery?: {
      key: string; state: string; commit: string; input?: { message?: string };
    } } };
    const delivery = board.delivery;
    if (board.closed && delivery?.state === 'committed' && delivery.input?.message === message) {
      assert(db.inTransaction);
      assert.match(delivery.commit, /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
      writeFileSync(marker, JSON.stringify({ pid: process.pid, boundary: 'verified-git-before-final-receipt',
        format: row.format, key: delivery.key, commit: delivery.commit }) + '\n');
      process.exit(87);
    }
    return result;
  });
};
