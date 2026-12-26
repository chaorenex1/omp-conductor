// Opt-in: exercises OMP with the operator's configured models.
import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { latestControlGoal, readControlBoard } from '../src/storage/control-db.ts';

const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-live-')));
const launcher = process.env.CONDUCTOR_LAUNCHER ?? resolve(import.meta.dir, '../bin/omp-conductor.mjs');
const token = crypto.randomUUID();
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
git('init', '--template=', '-b', 'copy');
git('config', 'user.name', 'Conductor Live');
git('config', 'user.email', 'live@example.test');
git('config', 'commit.gpgsign', 'false');
writeFileSync(join(cwd, 'input.txt'), token);
git('add', 'input.txt');
git('commit', '-qm', 'Input');
const start = git('rev-parse', 'HEAD');
const goal = `Use one group to copy input.txt byte for byte into result.txt. Scope the production ticket to result.txt only.
Use one criterion named copy, a configured executable check. Require a separate inspect ticket with phase review to run copy on the pinned group candidate after production. Submit the group and finish with a local commit. Do not use Shell or access external services.`;
console.log(`Live omp workspace: ${cwd}`);
const proc = Bun.spawn(['node', launcher, '--no-title', '--no-session', '--no-context-files', '--max-time', '180', '-p', goal], {
  cwd, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
  env: { ...env, OMP_CONDUCTOR_P0_CHECKS: JSON.stringify({ copy: [process.execPath, '-e',
    `if (await Bun.file('result.txt').text() !== ${JSON.stringify(token)}) process.exit(1)`] }) },
});
assert.equal(await proc.exited, 0);
{
  using db = new Database(join(cwd, '.omp', 'conductor', 'state.db'), { readonly: true });
  const board = readControlBoard(latestControlGoal(db).get()!);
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
rmSync(cwd, { recursive: true, force: true });
