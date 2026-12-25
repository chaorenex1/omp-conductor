// Opt-in: exercises the installed omp and configured models, not a simulated provider.
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { strict as assert } from 'node:assert';
import { openStore } from '../src/store.ts';
import { exportNative } from '../src/native-git.ts';

const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-live-')));
const launcher = process.env.CONDUCTOR_LAUNCHER ?? resolve(import.meta.dir, '../bin/omp-conductor.mjs');
const token = crypto.randomUUID();
writeFileSync(join(cwd, 'input.txt'), token + '\n');
const goal = '只开一张 produce 工单，role 用 task，reviewer 用 reviewer。让执行者读取 input.txt，原样复制为 result.txt，只占用 result.txt，并验证内容一致。交件后派另一名独立复验人读取两份文件对比。原生隔离模式只建一组 copy，除冻结审阅外还要派发集成验证。本地模式只做工单复验。验收通过就 finish。成员必须调用 handoff。只操作这两份文件，不访问外部服务，不调用 shell。不再做其他事项。';
console.log(`Live omp workspace: ${cwd}`);
const proc = Bun.spawn(['node', launcher, '--no-title', '--no-session', '--no-context-files', '--max-time', '180', '-p', goal], {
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
const planners = state.native ? [work.member, review.member] : [state.coordinator!.member, work.member, review.member];
for (const member of planners) {
  const plan = state.todos?.find(p => p.member === member);
  assert(plan?.list.some(phase => phase.items.some(item => item.status === 'completed')));
}
assert.equal(work.version, review.version);
let output = cwd;
if (state.native) {
  assert(state.native.published);
  assert(ticket.history.some(h => h.phase === 'verify' && h.report?.outcome === 'pass'));
  assert(!existsSync(join(cwd, 'result.txt')));
  output = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-delivery-')));
  await exportNative(state.native, output);
}
for (const file of ['input.txt', 'result.txt']) assert.equal(readFileSync(join(output, file), 'utf8'), token + '\n');
if (state.native) {
  await rm(output, { recursive: true });
  const control = join(homedir(), '.omp', 'conductor');
  const folder = join(control, 'native', state.native.project);
  assert.equal(readFileSync(join(folder, 'source'), 'utf8'), cwd);
  await rm(folder, { recursive: true });
  const key = createHash('sha256').update(cwd).digest('hex');
  for (const name of ['cleanup', 'seeds']) await rm(join(control, name, key), { recursive: true, force: true });
}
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
console.log(`PASS: ${state.native ? 'isolated' : 'local'} production, independent review, delivery and database reopen.`);
