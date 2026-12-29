import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, parse, relative } from 'node:path';
import { currentGoalFormat } from '../src/storage/control-db.ts';
import type { InstalledFixture } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { call, json, original, read, write, x, type Driver } from './p0-driver.ts';
import { assertFiles, finished, native, object, project, run, scripted, string, wait } from './p1-live-driver.ts';
import type { InstalledPackage } from './team-acceptance-install.ts';
import type { LegacyFormat } from './team-acceptance-plan.ts';
import { cwd, nativeTasks, reportHandoff, teamBoards } from './team-installed-scenario.ts';

const leader = 'LegacyReview', oldExpert = 'LegacyWriter', observer = 'RecoveredReader';
const content = 'request=legacy-original\nresponse=old\n';
const goal = 'P0-fixture-command: Preserve the existing files and Git identity while upgrading the stored team.';

export async function legacyWorkspace(f: InstalledFixture, format: LegacyFormat, previous: InstalledPackage) {
  const e = f.evidence;
  // Legacy isolation values are fixture inputs, not execution modes of the candidate.
  const oldMode = format % 2 ? 'local' : 'isolated';
  const profile = join(f.profile, 'config.yml');
  const candidateConfig = readFileSync(profile, 'utf8');
  const config = json(candidateConfig);
  writeFileSync(profile, JSON.stringify({ ...config, task: { ...object(config.task), isolation: { enabled: oldMode === 'isolated', apply: false } } }));
  const before = f.gitState('before old package writes files');
  f.launcherOverride = previous.launcher;
  let d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { context: goal, tasks: [{ name: leader, agent: 'task', task: 'Preserve the historical request original.',
        solutionSpace: 'Use the workspace; do not change Git.' }] }, 'start-old-coordinator'));
      await finished(d, 'Coordinator');
      yield* native(wait('join-old-coordinator'));
    },
    async *Coordinator() {
      yield* run(project('create', { text: goal, source: 'startup' }));
      yield* run(call('group', { action: 'create', name: 'PriorWork', memberNames: [oldExpert] }, 'old-planning-group'));
      yield* native(nativeTasks([[oldExpert, 'Write the historical request original. Do not commit.']], 'start-old-expert'));
      await finished(d, oldExpert);
      yield* native(wait('join-old-expert'));
    },
    async *LegacyWriter() {
      assert((yield* native(read(x))).includes(original.trimEnd()), 'The legacy expert did not read the initial request');
      yield* native(write(x, content));
      // Historical packages take the original pre-kind form and publish immediately.
      const receipt = yield* run(call('handoff', { outcome: 'submit', paths: [x], summary: 'Historical original request bytes.',
        evidence: ['Read the initial request and wrote the preserved replacement.'], opKey: 'prior-original' }, 'prior-original'));
      assert.equal(receipt.state, 'succeeded');
      assert.equal(receipt.disposition, 'published');
      assert.deepEqual(receipt.paths, [x]);
    },
  });
  try {
    await liveRpc(f, e, goal, { deadline: 45_000 });
    if (d.failure) throw d.failure;
  } finally {
    d.stop();
    f.launcherOverride = undefined;
    writeFileSync(profile, candidateConfig);
  }
  const [historical, ...more] = teamBoards(f);
  assert(historical && !more.length);
  assert.equal(historical.format, format);
  const originalWorkspace = object(historical.workspace);
  assert.equal(originalWorkspace.mode, oldMode);
  const goalId = string(originalWorkspace.goalId);
  assertFiles(f, 'old package published its actual file', f.cwd, { [x]: content, 'user.txt': 'user-unstaged\n', 'untracked.txt': 'user-untracked\n' });
  const untouched = f.gitState('old package did not change Git');
  for (const field of ['head', 'index', 'indexBytes', 'staged', 'refs'] as const) assert.deepEqual(untouched[field], before[field]);
  const mounted: string[] = [];
  d = scripted(f, {
    async *Main() {
      const result = yield* run(call('board', {}, 'list-old-team'));
      assert.deepEqual((result.teams as { teamId: string }[]).map(t => t.teamId), [goalId]);
      yield* native(nativeTasks([[leader, 'Recover the workspace of this named historical coordinator.']], 'reopen-old-workspace'));
      await finished(d, leader);
      yield* native(wait('join-recovered-coordinator'));
    },
    async *LegacyReview() {
      const path = yield* cwd(f, 'recovered-mainline-cwd');
      mounted.push(path);
      assert.notEqual(relative(f.cwd, path), '');
      if (process.platform === 'win32') assert.equal(parse(path).root.toLowerCase(), parse(f.cwd).root.toLowerCase());
      const ws = object(teamBoards(f)[0]?.workspace);
      assert.equal(ws.goalId, goalId);
      assert(Number(ws.runEpoch) > Number(originalWorkspace.runEpoch));
      assertFiles(f, 'recovered mainline still sees prior original', path, { [x]: content, 'user.txt': 'user-unstaged\n' });
      yield* native(nativeTasks([[observer, 'Read the recovered original bytes from the mounted fork.']], 'new-fork-of-legacy-mainline'));
      await finished(d, observer);
      yield* native(wait('join-recovered-expert'));
    },
    async *RecoveredReader() {
      const path = yield* cwd(f, 'recovered-branch-cwd');
      mounted.push(path);
      assert.notEqual(relative(mounted[0]!, path), '');
      assertFiles(f, 'recovered child sees prior original', path, { [x]: content });
      const receipt = yield* run(reportHandoff('legacy-evidence', 'Verified exact prior original in the restored checkout.'));
      assert.equal(receipt.disposition, 'report');
    },
  });
  try {
    await liveRpc(f, e, 'P0-fixture-command: Reopen LegacyReview by its original name only.', { deadline: 60_000 });
    if (d.failure) throw d.failure;
    assert(d.completed.has(observer));
  } finally { d.stop(); }
  const boards = teamBoards(f);
  assert.equal(boards.length, 1, 'Recovery created a second workspace');
  assert.equal(boards[0]?.format, currentGoalFormat);
  const recovered = object(boards[0]?.workspace);
  assert.equal(recovered.goalId, goalId);
  assert.equal(recovered.teamName, leader);
  assert.equal(recovered.baselineId, originalWorkspace.baselineId);
  assert.equal(recovered.coordinator, undefined);
  assert.equal(recovered.provider, undefined);
  assert.equal(f.git('worktree', 'list', '--porcelain').split(/\r?\n/).filter(line => line.startsWith('worktree ')).length, 1);
  for (const path of mounted) assert.equal(existsSync(path), false);
  assert.deepEqual(f.gitState('recovery changed neither Git nor real files'), untouched);
  e.note('legacy-directory-recovery', { format, oldMode, goalId, previous: previous.pkgEvidence, recoveredFormat: boards[0]?.format });
}
