// Opt-in: exercises the installed omp and configured models, not a simulated provider.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { strict as assert } from 'node:assert';
import { openStore } from '../src/store.ts';

const cwd = mkdtempSync(join(tmpdir(), 'conductor-live-'));
const launcher = process.env.CONDUCTOR_LAUNCHER ?? resolve(import.meta.dir, '../bin/omp-conductor.mjs');
const token = crypto.randomUUID();
writeFileSync(join(cwd, 'input.txt'), token + '\n');
const goal = '只开一张 produce 工单，role 用 task，reviewer 用 reviewer。让执行者读取 input.txt，原样复制为 result.txt，只占用 result.txt，并验证内容一致。交件后派另一名独立复验人读取两份文件对比，验收通过就 finish。成员必须调用 handoff。只操作这两份文件，不访问外部服务，不调用 shell。不再做其他事项。';
console.log(`Live omp workspace: ${cwd}`);
const proc = Bun.spawn(['node', launcher, '--no-layerfs', '--no-title', '--no-session', '--no-context-files', '--max-time', '180', '-p', goal], {
  cwd, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
});
const code = await proc.exited;
const db = openStore(cwd);
const state = db.view();
db.close();
console.log(JSON.stringify(state, null, 2));
assert.equal(code, 0);
assert.equal(state.closed, true);
assert.equal(state.tickets.length, 1);
const [ticket] = state.tickets;
assert.equal(ticket.status, 'done');
const work = ticket.history.find(h => h.report?.outcome === 'submit');
const review = ticket.history.find(h => h.report?.outcome === 'pass');
assert(work?.report?.evidence.length && review?.report?.evidence.length);
assert.notEqual(work.member, review.member);
assert.equal(state.coordinator?.state, 'stopped');
assert(work.member.startsWith(`${state.coordinator!.member}.`));
assert(review.member.startsWith(`${state.coordinator!.member}.`));
for (const member of [state.coordinator!.member, work.member, review.member]) {
  const plan = state.todos?.find(p => p.member === member);
  assert(plan?.list.some(phase => phase.items.some(item => item.status === 'completed')));
}
assert.equal(work.version, review.version);
for (const file of ['input.txt', 'result.txt']) assert.equal(readFileSync(join(cwd, file), 'utf8'), token + '\n');
// Bun 1.4's rm ignores maxRetries for a Windows cwd held by an exiting helper.
for (let attempt = 0; ; attempt++) {
  try {
    await rm(cwd, { recursive: true });
    break;
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EBUSY' || attempt === 5) throw error;
    await Bun.sleep(150 * 2 ** attempt);
  }
}
console.log('PASS: native production, independent review, delivery and database reopen.');
