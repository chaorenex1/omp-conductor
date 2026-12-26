// Opt-in: exercises OMP with the operator's configured models.
import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { latestControlGoal, readControlBoard } from '../src/storage/control-db.ts';

const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-live-')));
const launcher = process.env.CONDUCTOR_LAUNCHER ?? resolve(import.meta.dir, '../bin/omp-conductor.mjs');
const token = crypto.randomUUID();
const parallel = process.argv.includes('--parallel');
const second = parallel ? crypto.randomUUID() : '';
const database = join(cwd, '.omp', 'conductor', 'state.db');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
git('init', '--template=', '-b', 'copy');
git('config', 'user.name', 'Conductor Live');
git('config', 'user.email', 'live@example.test');
git('config', 'commit.gpgsign', 'false');
writeFileSync(join(cwd, 'input.txt'), token);
if (parallel) writeFileSync(join(cwd, 'second.txt'), second);
git('add', '--', 'input.txt', ...(parallel ? ['second.txt'] : []));
git('commit', '-qm', 'Input');
const start = git('rev-parse', 'HEAD');
const goal = parallel ? `Run a read-only team trial. Choose a name for the coordinator, one investigation branch, and two independent inspect experts.
Dispatch both together: one reads input.txt, the other reads second.txt. Each expert must include the exact file content in handoff evidence.
Compare their evidence, submit the group, finish the unchanged project and report both values. No edits, Shell, external services or new commits.`
  : `Choose names for the coordinator, a logical branch, and two experts. Copy input.txt byte for byte into result.txt. Scope the production ticket to result.txt only.
Use one criterion named copy, a configured executable check. Require a separate inspect ticket with awaitSnapshot:true to run copy on the pinned group candidate after production. Submit the group and finish with a local commit. Do not use Shell or access external services.`;
console.log(`Live omp workspace: ${cwd}`);
const proc = Bun.spawn(['node', launcher, '--no-title', '--no-session', '--no-context-files', '--max-time', '180', '-p', goal], {
  cwd, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
  env: { ...env, OMP_CONDUCTOR_P0_CHECKS: parallel ? '{}' : JSON.stringify({ copy: [process.execPath, '-e',
    `if (await Bun.file('result.txt').text() !== ${JSON.stringify(token)}) process.exit(1)`] }) },
});
// Observe simultaneous admitted sessions, not just two reservations or two eventual reports.
const overlap = new Set<string>();
const observer = parallel ? setInterval(() => {
  if (!existsSync(database)) return;
  using db = new Database(database, { readonly: true });
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='goals'").get()) return;
  const row = latestControlGoal(db).get();
  if (!row) return;
  const active = readControlBoard(row).tickets.flatMap(({ active }) =>
    active?.state === 'active' && active.sid ? [active.sid] : []);
  if (new Set(active).size < 2) return;
  for (const sid of active) overlap.add(sid);
  clearInterval(observer);
}, 250) : undefined;
const code = await proc.exited;
clearInterval(observer);
assert.equal(code, 0);
{
  using db = new Database(database, { readonly: true });
  const board = readControlBoard(latestControlGoal(db).get()!);
  const coordinator = board.workspace?.coordinatorNames?.at(-1);
  assert(coordinator);
  const names = [coordinator, ...(board.groups ?? []).map(group => group.name), ...board.tickets.map(ticket => ticket.name)];
  assert.equal(new Set(names.map(name => name.toLowerCase())).size, names.length);
  for (const name of names) assert.match(name, /^[A-Za-z][A-Za-z0-9]{0,31}$/);
  for (const ticket of board.tickets) assert.equal(ticket.history.at(-1)?.member, `${coordinator}.${ticket.name}`);
  if (parallel) {
    assert(board.closed && board.delivery?.state === 'no_change', 'Team did not verify and close the unchanged goal');
    assert.equal(git('rev-parse', 'HEAD'), start);
    assert.equal(git('diff', '--name-only', 'HEAD'), '');
    assert.equal(board.tickets.length, 2);
    const reports = board.tickets.map(ticket => {
      assert.equal(ticket.access, 'inspect');
      const entry = ticket.history.at(-1);
      assert(entry?.sid && overlap.has(entry.sid), `${ticket.id} did not overlap another admitted expert`);
      assert.equal(entry.report?.outcome, 'submit');
      return entry.report.evidence.join('\n');
    });
    assert(reports.some((a, i) => a.includes(token) && reports[1 - i]!.includes(second)), 'Missing independent file evidence');
    console.log(`PASS: ${board.workspace!.mode} parallel inspectors, two verified reports, unchanged delivery.`);
  } else {
    assert(board.closed && board.delivery?.state === 'committed');
    assert.equal(board.delivery.commit, git('rev-parse', 'HEAD'));
    assert.equal(start, git('rev-parse', 'HEAD^'));
    const work = board.tickets.find(ticket => ticket.access === 'produce')?.history.at(-1);
    const review = board.tickets.find(ticket => ticket.phase === 'review')?.history.at(-1);
    assert(work?.report?.outcome === 'submit' && review?.report?.outcome === 'pass');
    assert.notEqual(work.member, review.member);
    assert.equal(git('diff', '--name-only', start, 'HEAD'), 'result.txt');
    assert.equal(git('show', 'HEAD:result.txt'), token);
    assert.equal(readFileSync(join(cwd, 'result.txt'), 'utf8'), token);
    console.log(`PASS: ${board.workspace!.mode} production, independent review and local Git delivery.`);
  }
}
rmSync(cwd, { recursive: true, force: true });
