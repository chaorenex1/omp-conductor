// Opt-in: exercises OMP with the operator's configured models.
import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { executions } from '../src/planning/plan.ts';
import { latestControlGoal, readControlBoard } from '../src/storage/control-db.ts';
import { latestGitReport } from '../src/supervision/reports.ts';

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-live-')));
try {
  const cwd = mkdtempSync(join(scratch, 'project-'));
  const launcher = process.env.CONDUCTOR_LAUNCHER ?? resolve(import.meta.dir, '../bin/omp-conductor.mjs');
  const token = crypto.randomUUID();
  const parallel = process.argv.includes('--parallel');
  const second = parallel ? crypto.randomUUID() : '';
  const database = join(cwd, '.omp', 'conductor', 'state.db');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), GIT_OPTIONAL_LOCKS: '0' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '--template=', '-b', 'copy');
  git('config', 'user.name', 'Conductor Live');
  git('config', 'user.email', 'live@example.test');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(cwd, 'input.txt'), token);
  if (parallel) writeFileSync(join(cwd, 'second.txt'), second);
  const check = join(scratch, 'verify.cjs');
  const checked = join(scratch, 'verified.json');
  if (!parallel) writeFileSync(check, `const fs = require('node:fs');
const input = fs.readFileSync('input.txt', 'utf8');
const output = fs.readFileSync('result.txt', 'utf8');
require('node:assert/strict').equal(input, output);
fs.writeFileSync(${JSON.stringify(checked)}, JSON.stringify({ cwd: fs.realpathSync('.'), input, output }));
`);
  git('add', '--', 'input.txt', ...(parallel ? ['second.txt'] : []));
  git('commit', '-qm', 'Input');
  const start = git('rev-parse', 'HEAD');
  const goal = parallel ? `Run a report-only team trial. Choose distinct names for the coordinator, one logical group, and two experts. Do not create ticket records.
Start both experts in one native task batch, one to read input.txt and the other to read second.txt. Ask each to quote the exact file content in handoff evidence.
Compare their evidence, record goal completion, and report both values. Do not edit files, run shell commands, contact external services, or commit Git. Report not_committed.`
    : `Choose distinct names for the coordinator, one logical group, and two experts. Do not create ticket records. Have the first expert copy input.txt byte for byte into result.txt and hand off that file.
After the file handoff lands, have the second expert independently read input.txt and result.txt and report the exact contents in handoff evidence.
The coordinator must run the copy verifier in the real project using node "${check.replaceAll('\\', '/')}" before final delivery. Do not contact external services. Record goal completion and report the local Git result.`;
  console.log(`Live omp workspace: ${cwd}`);
  const proc = Bun.spawn(['node', launcher, '--no-title', '--no-session', '--no-context-files', '--max-time', '180', '-p', goal], {
    cwd, env, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
  });
  // Observe simultaneous admitted sessions, not just two eventual reports.
  const overlap = new Set<string>();
  const observer = parallel ? setInterval(() => {
    if (!existsSync(database)) return;
    using db = new Database(database, { readonly: true });
    if (!db.query("SELECT 1 FROM sqlite_master WHERE name='goals'").get()) return;
    const row = latestControlGoal(db).get();
    if (!row) return;
    const active = executions(readControlBoard(row)).flatMap(({ active }) =>
      active?.state === 'active' && active.sid ? [active.sid] : []);
    if (new Set(active).size < 2) return;
    for (const sid of active) overlap.add(sid);
    clearInterval(observer);
  }, 250) : undefined;
  const code = await proc.exited.finally(() => clearInterval(observer));
  assert.equal(code, 0);
  using db = new Database(database, { readonly: true });
  const saved = latestControlGoal(db).get();
  assert(saved, 'No team goal was recorded');
  const board = readControlBoard(saved);
  const coordinator = board.workspace?.coordinatorNames?.at(-1);
  assert(coordinator);
  const work = executions(board);
  assert.equal(work.length, 2);
  assert.deepEqual(board.tickets, []);
  const names = [coordinator, ...(board.groups ?? []).map(group => group.name), ...work.map(entry => entry.name)];
  assert.equal(new Set(names.map(name => name.toLowerCase())).size, names.length);
  for (const name of names) assert.match(name, /^[A-Za-z][A-Za-z0-9]{0,31}$/);
  for (const execution of work) assert.equal(execution.history.at(-1)?.member, `${coordinator}.${execution.name}`);
  assert(board.goalCompletions?.some(entry => entry.revision === board.goalPlan?.revision), 'Current goal was not marked complete');
  const gitReport = latestGitReport(board)?.git;
  if (parallel) {
    assert.equal(gitReport?.state, 'not_committed');
    assert.equal(git('rev-parse', 'HEAD'), start);
    assert.equal(git('-c', 'diff.autoRefreshIndex=false', 'diff', '--name-only', 'HEAD'), '');
    const reports = work.map(execution => {
      const entry = execution.history.at(-1);
      assert(entry?.sid && overlap.has(entry.sid), `${execution.id} did not overlap another admitted expert`);
      assert.equal(entry.report?.outcome, 'submit');
      return entry.report.evidence.join('\n');
    });
    assert(reports.some((a, i) => a.includes(token) && reports[1 - i]!.includes(second)), 'Missing independent file evidence');
    console.log(`PASS: ${board.workspace!.mode} parallel experts, two verified reports, unchanged Git.`);
  } else {
    assert(gitReport?.state === 'committed', 'The coordinator did not report a verified commit');
    assert.equal(gitReport.commit, git('rev-parse', 'HEAD'));
    assert.equal(start, git('rev-parse', 'HEAD^'));
    const batch = board.sealedBatches?.find(batch => batch.outcome === 'submit' && batch.paths.includes('result.txt'));
    assert(batch);
    assert(board.publications?.some(published => published.batchId === batch.batchId && published.diskReceipts.length === 1));
    const author = work.find(execution => execution.id === batch.ticketId)?.history.at(-1);
    const comparison = work.filter(execution => execution.id !== batch.ticketId).flatMap(execution => execution.history)
      .find(entry => entry.report?.outcome === 'submit' && entry.report.evidence.join('\n').includes(token));
    assert(author?.report?.outcome === 'submit' && comparison);
    assert.notEqual(author.member, comparison.member);
    assert.deepEqual(JSON.parse(readFileSync(checked, 'utf8')), { cwd: realpathSync.native(cwd), input: token, output: token });
    assert.equal(git('diff', '--name-only', start, 'HEAD'), 'result.txt');
    assert.equal(git('show', 'HEAD:result.txt'), token);
    assert.equal(readFileSync(join(cwd, 'result.txt'), 'utf8'), token);
    console.log(`PASS: ${board.workspace!.mode} verified real worktree handoff, independent comparison and native local Git delivery.`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
