// Only preloaded by the installed publication crash scenario, never by the product or default profile.
import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import type { PublicationPlan } from '../src/publication/publication-state.ts';

const root = process.env.OMP_CONDUCTOR_ROOT;
const expectedPath = process.env.CONDUCTOR_ACCEPTANCE_FAULT_FILE;
const marker = process.env.CONDUCTOR_ACCEPTANCE_FAULT_MARKER;
assert(root && expectedPath && marker);
const fixturePath = 'src/x.txt';
assert.equal(resolve(expectedPath), resolve(root, fixturePath));
const expectedBytes = 'request=login-corrected\nresponse=old\n';
const updatePlan = 'UPDATE workspace_publication_plans SET payload=? WHERE goal_id=? AND batch_id=?';
writeFileSync(`${marker}.loaded`, JSON.stringify({ pid: process.pid, root, expectedPath }) + '\n');

// The trusted extension's loader may bypass source-level plugins. Intercept its actual
// SQLite call, forwarding every query other than the fixture's first physical witness.
const run = Database.prototype.run;
Database.prototype.run = function <Params extends SQLQueryBindings[]>(this: Database, sql: string, ...bindings: Params[]) {
  const values = bindings[0];
  if (sql === updatePlan && values && typeof values[0] === 'string') {
    const plan = JSON.parse(values[0]) as PublicationPlan;
    if (plan.kind === 'handoff' && plan.inFlight === 0 && !plan.receipts.length && plan.recovery?.witness?.path === fixturePath) {
      assert(this.inTransaction);
      assert.equal(readFileSync(expectedPath, 'utf8'), expectedBytes);
      writeFileSync(marker, JSON.stringify({ pid: process.pid, batchId: plan.id, attemptId: plan.intent.attemptId,
        boundary: 'physical-write-before-witness', inFlight: plan.inFlight, receipts: plan.receipts.length, realBytes: expectedBytes }) + '\n');
      process.exit(86);
    }
  }
  return run.call(this, sql, ...bindings);
};
