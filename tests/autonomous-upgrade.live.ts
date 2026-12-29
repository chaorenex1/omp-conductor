import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { identity, stat } from '../src/baseline/baseline-git.ts';
import type { Board } from '../src/planning/model.ts';
import { readContent } from '../src/storage/content-objects.ts';
import { currentGoalFormat } from '../src/storage/control-db.ts';
import type * as InstalledHistory from '../src/storage/input-history.ts';
import type * as InstalledVersions from '../src/storage/version-store.ts';
import { comparableVersionTree, formatTenGraphRows, loadFormatTen } from './input-upgrade-fixture.ts';
import { savedGoal, type InstalledFixture, type LiveEvidence } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { actorInput, expertRow, fixturePrompt, initializeGoal, inspectNative, lead, makeGroup, nativeBatch, nativeDenial, report,
  sharedContext } from './autonomous-team-scripted.ts';
import { call, edit, json, original as originalSource, rpc, shell, x, y, type Driver, type Json } from './p0-driver.ts';
import { arrived, assertFiles, board, finished, handoff, marked, native, object, project, rows, run, scripted, snapshot, string, wait } from './p1-live-driver.ts';
import { waitForNativeExit } from './supervision.live.ts';

const baselineGoal = 'Investigate the login request and preserve private competing implementations.';
const prohibition = 'Do not create a Git commit.';
const left = 'request=legacy-left\nresponse=old\n';
const right = 'request=legacy-right\nresponse=old\n';
const expectOriginal = { [x]: originalSource };
const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

export type PriorInstallation = { launcher: string; evidence: Json };

export async function formatFiveUpgrade(f: InstalledFixture, e: LiveEvidence, old: PriorInstallation, forbid: boolean) {
  const goalText = `${baselineGoal}${forbid ? ` ${prohibition}` : ''}`;
  const oldInput = fixturePrompt(goalText);
  const before = f.gitState('before-old-package-start');
  const phases: Json[] = [];
  const record = (label: string, fields: Json) => {
    const row = { label, ...fields };
    phases.push(row);
    e.note('upgrade-observation', row);
    writeFileSync(join(e.dir, 'upgrade.json'), JSON.stringify({ scenario: 'T-A94', mode: e.mode, old: old.evidence,
      current: { launcher: e.launcher }, phases }, null, 2) + '\n');
  };
  const database = join(f.cwd, '.omp', 'conductor', 'state.db');
  const inspect = (label: string, format: number) => {
    using db = new Database(database, { readonly: true, strict: true });
    const current = savedGoal(db, format);
    const ws = object(current.board.workspace);
    record(label, { id: current.id, format, goal: current.board.goal, goalPlan: current.board.goalPlan, goalId: ws.goalId,
      runEpoch: ws.runEpoch, baselineId: ws.baselineId, snapshotSha256: digest(current.snapshot), tickets: current.board.tickets,
      executions: current.board.executions, coordinatorClaimed: !!ws.coordinator, providerPresent: !!ws.provider });
    return current;
  };

  const held = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<number>();
  const check = 'legacyAcceptanceBytes';
  const draftGroupIds = ['PriorLeft', 'PriorRight'];
  if (forbid) f.checks = { [check]: [f.node, '-e', 'process.exitCode = 0'] };
  const oldRun: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { name: 'PriorCoordinator', goal: goalText }, 'format-five-lead'));
      await finished(oldRun, 'Coordinator');
      const terminal = yield* native(wait('format-five-main-wait'));
      assert.match(terminal, /<task-result id="PriorCoordinator" agent="task" status="completed"/);
    },
    async *Coordinator() {
      // This is the only producer which drives retired tools, and only on the supplied format-5 package.
      yield* run(project('prepare', {}, 'format-five-prepare'));
      yield* run(project('revise', { revision: 0, goal: { text: goalText, conditions: [], ...(forbid && { constraints: [prohibition] }) } }, 'format-five-goal'));
      if (forbid) {
        const bound = yield* run(project('requireCheck', { name: check, scope: 'development' }, 'format-five-bound-check'));
        assert.equal(bound.state, 'accepted');
        string(object(bound.requiredCheck).definitionDigest);
      }
      const ids: unknown[] = [];
      for (const [i, name] of ['LegacyLeft', 'LegacyRight'].entries()) {
        const groupId = draftGroupIds[i]!;
        yield* run(call('group', { action: 'create', name: groupId }, `format-five-${groupId}`));
        const ticket = yield* run(call('ticket', { action: 'create', spec: { name, groupId, title: name,
          brief: `P0Actor_${name}: Write a competing private request value.`, access: 'produce', resources: [x, 'src/parallel.tmp'],
          criteria: ['Keep this work private until the user resolves the actual bytes.'] } }, `old-ticket-${name}`));
        ids.push(ticket.id);
      }
      yield* run(project('alternatives', { id: 'LegacyArbitration', groups: draftGroupIds,
        criteria: ['Preserve both independently authored request versions until the choice is settled.'] }, 'unresolved-legacy-arbitration'));
      yield* native(call('task', { ids }, 'old-ids-dispatch'));
      await arrived(oldRun, 'old-left-private');
      await arrived(oldRun, 'old-right-private');
      await writing.promise;
      yield* snapshot(f, project('status', {}, 'both-old-drafts-active'));
      await held.promise;
      await finished(oldRun, 'LegacyLeft');
      await finished(oldRun, 'LegacyRight');
      // A native wait can deliver one expert while the other is still tearing down.
      const unsettled = new Set(['LegacyLeft', 'LegacyRight']);
      for (let n = 0; unsettled.size && n < 4; n++) {
        const terminal = yield* native(wait(`old-native-experts-stop-${n}`));
        for (const name of unsettled) {
          if (terminal.includes(`<task-result id="PriorCoordinator.${name}" agent="task" status="completed"`)) unsettled.delete(name);
        }
      }
      assert.deepEqual([...unsettled], [], 'Both legacy native expert jobs must retire before the coordinator leaves');
    },
    async *LegacyLeft() {
      yield* inspectNative(x, 'old-left-observes-input', originalSource);
      yield* native(marked(edit(x, 'request=old', 'request=legacy-left'), 'old-left-private'));
      yield* inspectNative(x, 'old-left-observes-private-edit-before-writer', left);
      yield* native(marked(shell(`node probe.cjs hold ${new URL('/hold', oldRun.server.url)} LegacyLeft &`), 'old-mounted-background-writer'));
      await held.promise;
      const output = yield* native(wait('old-background-writer-drains'));
      assert.match(output, /^\s*exit 0\s*$/m);
      const location = output.match(/^P0_ROOT (\{[^\r\n]+\})/m)?.[1];
      const writer = json(string(location));
      assert.equal(writer.pid, await writing.promise, 'Native wait did not observe the held legacy writer');
      assertFiles(f, 'old-writer-retired-and-left-draft-preserved', string(writer.cwd), { [x]: left, 'src/parallel.tmp': null });
      record('old-background-writer-observed-stopped', { pid: writer.pid });
      yield* run(handoff('old-left-blocked-preserving-draft', 'blocked'));
    },
    async *LegacyRight() {
      yield* inspectNative(x, 'old-right-observes-input', originalSource);
      yield* native(marked(edit(x, 'request=old', 'request=legacy-right'), 'old-right-private'));
      await held.promise;
      yield* run(handoff('old-right-blocked-preserving-draft', 'blocked'));
    },
  });
  oldRun.hold = async pid => {
    writing.resolve(pid);
    await held.promise;
    return new Response(null, { status: 200 });
  };
  f.launcherOverride = old.launcher;
  const priorRun = rpc(oldRun, oldInput);
  // The legacy launcher remains live while the current installed launcher tries to claim the same goal.
  void priorRun.catch(error => oldRun.fail(error));
  try {
    await arrived(oldRun, 'both-old-drafts-active');
    const active = inspect('old-format-active-drafts', 5);
    const views = rows(active.board.groups).filter(g => draftGroupIds.includes(String(g.groupId)));
    assert.equal(views.length, 2);
    assertFiles(f, 'old-left-private-root', string(object(views.find(g => g.groupId === 'PriorLeft')?.view).cwd),
      { [x]: left, 'src/parallel.tmp': 'LegacyLeft\n' });
    record('old-background-writer-observed-live', { pid: await writing.promise });
    assertFiles(f, 'old-right-private-root', string(object(views.find(g => g.groupId === 'PriorRight')?.view).cwd), { [x]: right });
    assertFiles(f, 'old-real-worktree-before-migration', f.cwd, expectOriginal);
    f.launcherOverride = undefined;
    const contender = scripted(f, {
      async *Main() {
        const attempt = yield lead('attempt-takeover-of-live-format-five', 'LockedCoordinator');
        yield* nativeDenial(attempt.text, /active|live|owner|reconcile|still running|currently/i, 'legacy-live-owner-denial');
      },
    });
    try { await rpc(contender, fixturePrompt('Observe that a live previous version cannot be replaced.')); }
    finally { contender.stop(); }
    assert(!contender.entered.has('Coordinator'));
    assert.equal(inspect('active-upgrade-refused', 5).id, active.id);
  } finally {
    held.resolve();
    try { await priorRun; } finally { oldRun.stop(); f.launcherOverride = undefined; }
  }

  f.checks = undefined;
  const exited = inspect('after-format-five-launcher-exit', 5);
  const previous = object(exited.board.workspace);
  assert(rows(exited.board.tickets).every(ticket => !ticket.active), 'Legacy expert attempt remained active after exit');
  let stored = exited;
  if (previous.coordinator || previous.provider) {
    // WinFsp can keep the legacy lease registered even after its native jobs finish.
    // Only the original package may decide that its old owner and provider are stopped.
    const recovered = Promise.withResolvers<void>();
    const recovery: Driver = scripted(f, {
      async *Main() {
        await recovered.promise;
        yield* snapshot(f, board('old-board-after-legacy-reconcile'));
      },
    });
    f.launcherOverride = old.launcher;
    try {
      await liveRpc(f, e, fixturePrompt('Observe the stopped legacy workspace after reconciliation.'), { deadline: 45_000,
        onStart(_steer, command) {
          void command('/reconcile').then(recovered.resolve, error => { recovered.reject(error); recovery.fail(error); });
        },
      });
      if (recovery.failure) throw recovery.failure;
      stored = inspect('after-original-package-reconcile', 5);
      assert.equal(stored.id, exited.id, 'Legacy reconciliation replaced the goal');
      assert.equal(object(stored.board.workspace).goalId, previous.goalId);
    } finally {
      f.launcherOverride = undefined;
      recovery.stop();
    }
  }
  const workspace = object(stored.board.workspace);
  assert.equal(workspace.coordinator, undefined, 'The original package did not release legacy workspace ownership');
  assert.equal(workspace.provider, undefined, 'The original package did not release the legacy provider');
  assert(rows(stored.board.tickets).every(ticket => !ticket.active), 'Legacy expert attempt remained active after exit');
  record('legacy-owner-released-before-migration', { id: stored.id, goalId: workspace.goalId, runEpoch: workspace.runEpoch });
  assert(rows(object(stored.board.control).alternatives).some(row => row.id === 'LegacyArbitration' && !row.choice));
  const readOnly = scripted(f, {
    async *Main() {
      const startup = yield* snapshot(f, board('current-read-only-before-claim'));
      assert.equal(startup.state, 'main_unbound');
      assert.equal(startup.runEpoch, workspace.runEpoch);
      assert.equal(startup.goal, undefined);
    },
  });
  try { await rpc(readOnly, fixturePrompt('Read the board without taking coordination ownership.')); }
  finally { readOnly.stop(); }
  assert.equal(inspect('read-only-start-preserves-legacy-bytes', 5).snapshot, stored.snapshot);
  assert.deepEqual(f.gitState('before-format-five-upgrade'), before);

  // Force the actual installed migration transaction to abort during its final format write.
  // The trigger is fixture-local; the production launcher has no migration-mode switch.
  {
    using db = new Database(database, { strict: true });
    db.exec(`CREATE TRIGGER acceptance_abort_format_upgrade BEFORE UPDATE OF format ON goals
      WHEN OLD.format=5 AND NEW.format=6 BEGIN SELECT RAISE(ABORT, 'acceptance-migration-interrupted'); END;`);
  }
  const interrupted = scripted(f, {
    async *Main() {
      const started = yield lead('claim-interrupted-format-five-to-six');
      yield* nativeDenial(started.text, /acceptance-migration-interrupted/, 'native-transaction-abort');
    },
  });
  try {
    await rpc(interrupted, fixturePrompt('Confirm that an interrupted transaction did not change the stored format.'));
    assert.equal(inspect('after-interrupted-format-write', 5).snapshot, stored.snapshot);
    using db = new Database(database, { readonly: true, strict: true });
    assert.equal(db.query("SELECT name FROM sqlite_schema WHERE name='workspace_legacy_cutover'").get(), null,
      'Partial format-6 schema became visible before COMMIT');
    assert.deepEqual(f.gitState('migration-abort-did-not-alter-git'), before);
  } finally {
    interrupted.stop();
    using db = new Database(database, { strict: true });
    db.exec('DROP TRIGGER acceptance_abort_format_upgrade;');
  }

  const upgraded: Driver = scripted(f, {
    async *Main() { yield* native(lead('claim-stopped-format-five')); await finished(upgraded, 'Coordinator'); yield* native(wait('wait-for-upgrade')); },
    async *Coordinator() {
      const current = yield* snapshot(f, project('view', {}, 'current-migrated-goal'));
      const plan = object(current.goalPlan);
      assert.equal(plan.text, goalText);
      assert.equal((plan.constraints as string[] | undefined)?.includes(prohibition) ?? false, forbid,
        'Old implicit no-commit behavior must not become an explicit prohibition');
      const baseline = yield* snapshot(f, project('baseline', {}, 'retained-startup-baseline'));
      assert.equal(baseline.head, before.head);
      const state = yield* snapshot(f, board('migrated-records-before-new-work'));
      assert.equal(rows(state.tickets).length, 2);
      assert(rows(state.executions).every(item => !item.active));
      assert.equal(upgraded.entered.size, 2, 'Migration automatically started expert work');
    },
  }, turn => actorInput(f, turn));
  try { await rpc(upgraded, fixturePrompt('Open the stopped legacy goal and observe the migration without starting any expert.')); }
  finally { upgraded.stop(); }
  const migrated = inspect('stopped-format-six', 6);
  assert.equal(migrated.id, stored.id);
  assert.equal(object(migrated.board.workspace).baselineId, object(stored.board.workspace).baselineId);
  assert.deepEqual(object(migrated.board.control).alternatives, [], 'An old business decision still blocks the migrated goal');
  if (forbid) assert.deepEqual(migrated.board.requiredChecks, stored.board.requiredChecks);
  using db = new Database(database, { readonly: true, strict: true });
  const archive = db.query<{ snapshot: string }, [number]>('SELECT snapshot FROM workspace_legacy_cutover WHERE goal_row_id=?').get(stored.id);
  assert.equal(archive?.snapshot, stored.snapshot, 'The original format-5 data was not preserved independently');
  assert.deepEqual(f.gitState('migration-did-not-change-index-or-refs'), before);
  assertFiles(f, 'migration-did-not-publish-old-drafts', f.cwd, expectOriginal);

  const verifyDrafts: Driver = scripted(f, {
    async *Main() { yield* native(lead('reopen-format-six')); await finished(verifyDrafts, 'Coordinator'); yield* native(wait('wait-format-six-reopen')); },
    async *Coordinator() {
      const info = yield* snapshot(f, board('format-six-groups'));
      for (const [i, name] of ['InspectLeft', 'InspectRight'].entries()) {
        const group = object(rows(info.groups).find(g => g.groupId === draftGroupIds[i]));
        yield* run(call('group', { action: 'revise', groupId: group.groupId, planRev: group.planRev, memberNames: [name] }, `assign-${name}`));
      }
      yield* native(nativeBatch('inspect-restored-legacy-drafts', [['InspectLeft', 'Read the retained left draft.'], ['InspectRight', 'Read the retained right draft.']]));
      await arrived(verifyDrafts, 'observe-left-restored');
      await arrived(verifyDrafts, 'observe-right-restored');
      const current = yield* snapshot(f, board('format-six-restored-draft-roots'));
      assertFiles(f, 'left-draft-still-private-after-migration', string(expertRow(current, 'InspectLeft').cwd), { [x]: left });
      assertFiles(f, 'right-draft-still-private-after-migration', string(expertRow(current, 'InspectRight').cwd), { [x]: right });
      if (forbid) {
        yield* run(makeGroup('CurrentCheckView', ['CheckAuthor']));
        yield* native(nativeBatch('test-migrated-required-check', [['CheckAuthor', 'Prepare a disjoint file and try the historical required check.']]));
        await arrived(verifyDrafts, 'blocked-by-missing-migrated-check');
        assertFiles(f, 'required-check-blocks-physical-write', f.cwd, { [x]: originalSource, [y]: 'other\n' });
        await finished(verifyDrafts, 'CheckAuthor');
      }
    },
    async *InspectLeft() { yield* inspectNative(x, 'observe-left-restored', left); await arrived(verifyDrafts, 'format-six-restored-draft-roots'); },
    async *InspectRight() { yield* inspectNative(x, 'observe-right-restored', right); await arrived(verifyDrafts, 'format-six-restored-draft-roots'); },
    async *CheckAuthor() {
      yield* inspectNative(y, 'check-author-observes-disjoint-input', 'other');
      yield* native(marked(edit(y, 'other', 'blocked-by-missing-check'), 'disjoint-private-checked-file'));
      const result = yield handoff('blocked-by-missing-migrated-check', 'submit', { paths: [y] });
      assert.match(result.text, /CHECK_FAILED|unavailable|registered|definition/i);
      assert(result.error || json(result.text).state === 'aborted');
      yield* run(handoff('missing-historical-check-report', 'blocked'));
    },
  }, turn => actorInput(f, turn));
  try { await rpc(verifyDrafts, fixturePrompt('Inspect the private drafts without adopting their write authority.')); }
  finally { verifyDrafts.stop(); }

  f.launcherOverride = old.launcher;
  const refused = Bun.spawn([...f.args(), '--print', oldInput], { cwd: f.cwd, env: f.env, stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => refused.kill(), 15_000);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([refused.exited, new Response(refused.stdout).text(), new Response(refused.stderr).text()]);
    record('old-package-refuses-future-format', { exitCode, stdout, stderr });
    assert.notEqual(exitCode, 0);
    assert.match(`${stdout}\n${stderr}`, /format|protocol|格式|协议/i);
  } finally {
    clearTimeout(timeout);
    if (refused.exitCode === null) refused.kill();
    f.launcherOverride = undefined;
  }
  assert.equal(inspect('after-refused-downgrade', 6).id, stored.id);
  assert.deepEqual(f.gitState('upgrade-did-not-commit'), before);
}

type StoredGoal = { id: number; format: number; snapshot: string; board: Json };
type ObserveUpgrade = (label: string, format: number) => StoredGoal;
type RecordUpgrade = (label: string, fields: Json) => void;

function upgradeTrace(f: InstalledFixture, scenario: string, packages: Record<string, PriorInstallation>) {
  const e = f.evidence;
  const phases: Json[] = [];
  const database = join(f.cwd, '.omp', 'conductor', 'state.db');
  const record: RecordUpgrade = (label, fields) => {
    const row = { label, ...fields };
    phases.push(row);
    e.note('upgrade-observation', row);
    writeFileSync(join(e.dir, 'upgrade.json'), JSON.stringify(e.cleanValue({
      scenario, mode: e.mode, current: e.launcher, packages, phases,
    }), null, 2) + '\n');
  };
  const observe: ObserveUpgrade = (label, format) => {
    using db = new Database(database, { readonly: true, strict: true });
    const stored = savedGoal(db, format);
    const { snapshot, board: state } = stored;
    const ws = object(state.workspace);
    record(label, { format, id: stored.id, goal: state.goal, goalPlan: state.goalPlan, goalId: ws.goalId,
      runEpoch: ws.runEpoch, baselineId: ws.baselineId, snapshotSha256: digest(snapshot), tickets: state.tickets,
      executions: state.executions, supervision: state.supervision, coordinatorClaimed: !!ws.coordinator, providerPresent: !!ws.provider });
    return stored;
  };
  return { database, record, observe };
}

async function reconcileOriginal(f: InstalledFixture, old: PriorInstallation, format: number, observe: ObserveUpgrade) {
  const before = observe('before-old-owner-check', format);
  const ws = object(before.board.workspace);
  if (!ws.coordinator && !ws.provider && !ws.recovery) return before;
  const done = Promise.withResolvers<void>();
  const recovery = scripted(f, {
    async *Main() {
      await done.promise;
      yield* snapshot(f, board(`original-format-${format}-after-reconcile`));
    },
  });
  f.launcherOverride = old.launcher;
  try {
    await liveRpc(f, f.evidence, fixturePrompt('Read the stopped workspace after its original recovery.'), { deadline: 45_000,
      onStart(_steer, command) {
        void command('/reconcile').then(done.resolve, error => { done.reject(error); recovery.fail(error); });
      },
    });
    if (recovery.failure) throw recovery.failure;
    const after = observe('original-lease-reconciled-with-original-package', format);
    const stopped = object(after.board.workspace);
    assert.equal(after.id, before.id);
    assert.equal(stopped.goalId, ws.goalId);
    assert(!stopped.coordinator && !stopped.provider && !stopped.recovery, 'Original package still has a registered writer');
    return after;
  } finally {
    f.launcherOverride = undefined;
    recovery.stop();
  }
}

async function refuseOldReader(f: InstalledFixture, old: PriorInstallation, record: RecordUpgrade, format = currentGoalFormat) {
  f.launcherOverride = old.launcher;
  const process = Bun.spawn([...f.args(), '--print', fixturePrompt('Try to read a future goal format.')],
    { cwd: f.cwd, env: f.env, stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => process.kill(), 15_000);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      process.exited, new Response(process.stdout).text(), new Response(process.stderr).text(),
    ]);
    record('old-reader-refused-future-format', { exitCode, stdout, stderr });
    assert.notEqual(exitCode, 0);
    assert.match(`${stdout}\n${stderr}`, new RegExp(`(?:format|protocol|格式|协议).*${format}`, 'i'));
  } finally {
    clearTimeout(timer);
    if (process.exitCode === null) process.kill();
    f.launcherOverride = undefined;
  }
}

async function refuseClaim(f: InstalledFixture, message: RegExp, label: string) {
  const denied = scripted(f, {
    async *Main() {
      const start = yield lead(`${label}-native-claim`, 'Replacement');
      yield* nativeDenial(start.text, message, label);
    },
  });
  try { await rpc(denied, fixturePrompt('Observe that the previous workspace cannot be claimed yet.')); }
  finally { denied.stop(); }
  assert(!denied.entered.has('Coordinator'), 'A denied upgrade entered the replacement coordinator');
}

export async function formatSixUpgrade(f: InstalledFixture, e: LiveEvidence, old: PriorInstallation) {
  assert.equal(f.evidence, e);
  const { record, observe, database } = upgradeTrace(f, 'T-A41: active writer and transaction rollback only', { formatSix: old });
  record('not-executed', { observation: 'Deliver a native callback from the retired epoch after migration.' });
  const goal = 'Keep this private draft and the original Git report during the format upgrade. Do not commit.';
  const initial = f.gitState('before-format-six-fixture');
  const input = fixturePrompt(goal);
  const held = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<number>();
  const oldRun: Driver = scripted(f, {
    async *Main() {
      yield* native(lead('old-six-coordinator'));
      await finished(oldRun, 'Coordinator');
      yield* waitForNativeExit('ConductorFixture', 'old-six-coordinator-stopped');
    },
    async *Coordinator() {
      const priorGoal = yield* snapshot(f, project('view', {}, 'six-original-user-text'));
      assert.equal(priorGoal.original, input);
      yield* run(project('create', { source: 'startup', text: string(priorGoal.original), constraints: [prohibition] }, 'six-goal-create'));
      yield* run(report('not_committed'));
      yield* run(makeGroup('PreviousDrafts', ['PreviousWriter']));
      yield* native(call('task', { context: sharedContext, tasks: [
        { name: 'PreviousWriter', task: 'P0Actor_PreviousWriter: Keep a private draft.' },
      ] }, 'old-six-writer'));
      await writing.promise;
      yield* snapshot(f, board('prior-six-has-active-writer'));
      await held.promise;
      await finished(oldRun, 'PreviousWriter');
      yield* waitForNativeExit('ConductorFixture.PreviousWriter', 'drain-six-writer');
    },
    async *PreviousWriter() {
      yield* inspectNative(x, 'six-writer-observes-input', originalSource);
      yield* native(marked(edit(x, 'request=old', 'request=legacy-left'), 'six-private-edit'));
      yield* inspectNative(x, 'six-writer-observes-private-edit', left);
      yield* native(marked(shell(`node probe.cjs hold ${new URL('/hold', oldRun.server.url)} PreviousWriter &`), 'six-held-writer'));
      await held.promise;
      assert.match(yield* native(wait('drain-six-provider-write-handle')), /^\s*exit 0\s*$/m);
      yield* run(handoff('six-private-draft-blocked', 'blocked'));
    },
  });
  oldRun.hold = async pid => {
    writing.resolve(pid);
    await held.promise;
    return new Response(null, { status: 200 });
  };
  f.launcherOverride = old.launcher;
  const priorRun = rpc(oldRun, input);
  void priorRun.catch(error => oldRun.fail(error));
  try {
    await arrived(oldRun, 'prior-six-has-active-writer');
    const active = observe('format-six-has-live-writer', 6);
    const group = object(rows(active.board.groups).find(row => row.groupId === 'PreviousDrafts'));
    const mount = string(object(group.view).cwd);
    assertFiles(f, 'held-six-native-writer-and-private-draft', mount, { [x]: left, 'src/parallel.tmp': 'PreviousWriter\n' });
    record('active-format-six-mounted-writer', { pid: await writing.promise });
    f.launcherOverride = undefined;
    await refuseClaim(f, /active|(?:already|still).*(?:coordinator|running)|owner|reconcile/i, 'reject-active-six-owner');
    assert.equal(observe('active-format-six-not-replaced', 6).snapshot, active.snapshot);
  } finally {
    held.resolve();
    try { await priorRun; } finally { oldRun.stop(); f.launcherOverride = undefined; }
  }

  const stopped = await reconcileOriginal(f, old, 6, observe);
  const priorWs = object(stopped.board.workspace);
  const priorExecution = rows(stopped.board.executions)[0]!;
  const priorHistory = object(rows(priorExecution.history).at(-1));
  assert.equal(priorHistory.role, 'task');
  assert.equal(priorHistory.roleSource, undefined);
  const priorSupervision = object(stopped.board.supervision);
  const reports = (state: Json) => [...rows(state.history), ...(state.current ? [object(state.current)] : [])];
  const priorReport = reports(priorSupervision).findLast(entry => entry.git !== undefined);
  assert.equal(object(priorReport?.git).state, 'not_committed');
  assertFiles(f, 'real-input-before-six-migration', f.cwd, expectOriginal);
  assert.deepEqual(f.gitState('before-six-migration'), initial);

  const reader = scripted(f, { async *Main() { yield* snapshot(f, board('format-six-read-without-claim')); } });
  try { await rpc(reader, fixturePrompt('Inspect the board without upgrading it.')); }
  finally { reader.stop(); }
  assert.equal(observe('six-snapshot-unchanged-by-read', 6).snapshot, stopped.snapshot);
  {
    using db = new Database(database, { strict: true });
    db.exec(`CREATE TRIGGER acceptance_abort_format_upgrade BEFORE UPDATE OF format ON goals
      WHEN OLD.format=6 AND NEW.format=7 BEGIN SELECT RAISE(ABORT, 'acceptance-six-migration-interrupted'); END;`);
  }
  try {
    await refuseClaim(f, /acceptance-six-migration-interrupted/, 'abort-six-transaction');
    assert.equal(observe('format-six-rollback-intact', 6).snapshot, stopped.snapshot);
    assert.deepEqual(f.gitState('format-six-rollback-preserves-git'), initial);
  } finally {
    using db = new Database(database, { strict: true });
    db.exec('DROP TRIGGER acceptance_abort_format_upgrade');
  }

  const migrated: Driver = scripted(f, {
    async *Main() {
      yield* native(lead('claim-six-and-advance', 'NewLead'));
      await finished(migrated, 'Coordinator');
      yield* waitForNativeExit('NewLead', 'claim-six-and-advance-stopped');
    },
    async *Coordinator() {
      const current = yield* snapshot(f, project('view', {}, 'verify-upgraded-six-goal'));
      assert.deepEqual(current.goalPlan, stopped.board.goalPlan);
      const state = yield* snapshot(f, board('no-new-work-during-six-migration'));
      assert(rows(state.executions).every(execution => !execution.active));
      assert.equal(migrated.entered.size, 2);
      const group = object(rows(state.groups).find(row => row.groupId === 'PreviousDrafts'));
      yield* run(call('group', { action: 'revise', groupId: group.groupId, planRev: group.planRev, memberNames: ['InspectPrior'] },
        'reopen-six-draft-group'));
      yield* native(nativeBatch('inspect-six-restored-private-draft', [['InspectPrior', 'Inspect the retired private draft without adopting it.']]));
      await arrived(migrated, 'inspect-prior-draft-bytes');
      await finished(migrated, 'InspectPrior');
      yield* waitForNativeExit('NewLead.InspectPrior', 'observe-current-inspection-exit');
    },
    async *InspectPrior() {
      yield* inspectNative(x, 'inspect-prior-draft-bytes', left);
    },
  });
  try { await rpc(migrated, fixturePrompt('Recover the prior team state; inspect and preserve the old draft.')); }
  finally { migrated.stop(); }
  const after = observe('current-format-preserves-format-six-evidence', currentGoalFormat);
  const current = object(rows(after.board.executions).find(row => row.id === priorExecution.id));
  assert.equal(after.id, stopped.id);
  assert.equal(object(after.board.workspace).baselineId, priorWs.baselineId);
  assert.deepEqual(rows(current.history).at(-1), { ...priorHistory, roleSource: { kind: 'task', name: 'task' } });
  assert.deepEqual(reports(object(after.board.supervision)).find(entry => entry.id === priorReport?.id), priorReport);
  assertFiles(f, 'six-draft-remains-private-in-real-worktree', f.cwd, expectOriginal);
  await refuseOldReader(f, old, record);
  assert.equal(observe('current-format-unchanged-by-old-reader', currentGoalFormat).snapshot, after.snapshot);
  assert.deepEqual(f.gitState('six-upgrade-does-not-change-git'), initial);
}

export async function formatSixCorruptSnapshot(f: InstalledFixture, e: LiveEvidence, old: PriorInstallation) {
  assert.equal(f.evidence, e);
  const { record, observe, database } = upgradeTrace(f, 'T-A42: separate corrupt-source specimen only', { formatSix: old });
  record('specimen-scope', { observations: ['Unverified instruction provenance'], separateCases: ['pending-publication', 'pending-git'] });
  const before = f.gitState('before-independent-corrupt-fixture');
  const fixture: Driver = scripted(f, {
    async *Main() {
      yield* native(lead('seed-format-six-corruption-specimen'));
      await finished(fixture, 'Coordinator');
      yield* native(wait('stop-six-corruption-specimen'));
    },
    async *Coordinator() {
      const startup = yield* run(project('view', {}, 'corruption-specimen-original-request'));
      yield* run(project('create', { source: 'startup', text: string(startup.original) }, 'corruption-specimen-create'));
    },
  });
  f.launcherOverride = old.launcher;
  try { await rpc(fixture, fixturePrompt('Independently seed the format-6 goal that will be corrupted.')); }
  finally { fixture.stop(); f.launcherOverride = undefined; }
  const stopped = await reconcileOriginal(f, old, 6, observe);
  assert.equal(object(rows(stopped.board.goalHistory)[0]?.source).kind, 'startup');
  {
    using db = new Database(database, { strict: true });
    db.run("UPDATE goals SET snapshot=json_remove(snapshot,'$.board.goalHistory[0].source') WHERE id=?", [stopped.id]);
  }
  const damaged = observe('independent-format-six-damaged-source', 6);
  assert.notEqual(damaged.snapshot, stopped.snapshot);
  await refuseClaim(f, /no verified instruction source/, 'reject-six-damaged-source');
  assert.equal(observe('format-six-damaged-source-retained', 6).snapshot, damaged.snapshot);
  assertFiles(f, 'format-six-corrupted-source-unchanged-real-worktree', f.cwd, expectOriginal);
  assert.deepEqual(f.gitState('format-six-corrupted-source-unchanged-git'), before);
}

export async function formatSevenUpgrade(f: InstalledFixture, e: LiveEvidence, old: PriorInstallation) {
  assert.equal(f.evidence, e);
  assert.equal(old.evidence.version, '0.5.1', 'Input history acceptance requires the real released format-7 package');
  const { record, observe, database } = upgradeTrace(f, 'format-7 installed input history', { formatSeven: old });
  const input = fixturePrompt(`Preserve the external change, published work, staged file and independent user bytes during upgrade. ${prohibition}`);
  const realFiles = { [x]: left, [y]: 'external-observation\n', 'user.txt': 'user-unstaged\n' };
  writeFileSync(join(f.cwd, 'user.txt'), 'user-staged\n');
  f.git('add', '--', 'user.txt');
  writeFileSync(join(f.cwd, 'user.txt'), realFiles['user.txt']);
  const initial = f.gitState('before-format-seven-history');
  const seed: Driver = scripted(f, {
    async *Main() {
      yield* native(lead('seed-seven-input-history'));
      await finished(seed, 'Coordinator');
      yield* waitForNativeExit('ConductorFixture', 'format-seven-seed-stopped');
    },
    async *Coordinator() {
      yield* initializeGoal(f, input, [prohibition]);
      yield* run(makeGroup('PriorSources', ['OriginalWriter']));
      yield* native(nativeBatch('seed-seven-writer', [['OriginalWriter', 'Publish the link correction, without a Git change.']]));
      await finished(seed, 'OriginalWriter');
      yield* waitForNativeExit('ConductorFixture.OriginalWriter', 'format-seven-publication-stopped');
      const published = yield* snapshot(f, board('format-seven-has-team-publication'));
      assert.equal(rows(published.handoffs).length, 1);
      const teamHead = string(object(published.workspace).head);
      // This write is from the external fixture process, not a child or a file-edit tool.
      writeFileSync(join(f.cwd, y), realFiles[y]);
      for (let i = 0; i < 20; ++i) {
        const observed = yield* snapshot(f, board(`format-seven-observe-external-${i}`));
        if (object(observed.workspace).head !== teamHead) return;
      }
      assert.fail('The released package did not record the external file as a shared input');
    },
    async *OriginalWriter() {
      yield* inspectNative(x, 'format-seven-old-writer-preimage', originalSource);
      yield* native(marked(edit(x, 'request=old', 'request=legacy-left'), 'format-seven-publish-team-file'));
      yield* run(handoff('format-seven-original-handoff', 'submit', { paths: [x] }));
    },
  });
  f.launcherOverride = old.launcher;
  try { await rpc(seed, input); }
  finally { seed.stop(); f.launcherOverride = undefined; }

  const stopped = await reconcileOriginal(f, old, 7, observe);
  const ws = object(stopped.board.workspace);
  const real = rows(stopped.board.realInputs);
  const external = rows(stopped.board.externalInputs);
  const identities = object(ws.realIdentities);
  assert(real.some(step => step.writebackId && rows(step.files).some(file => file.path === x)));
  assert(real.some(step => !step.writebackId && rows(step.files).some(file => file.path === y)));
  assert(external.some(step => rows(step.files).some(file => file.path === y)));
  const diskReceipts = rows(stopped.board.publications).flatMap(pub => rows(pub.diskReceipts));
  assert.deepEqual(diskReceipts.map(receipt => receipt.path), [x]);
  const publishedIdentity = string(diskReceipts[0]?.afterIdentity);
  assert.equal(identities[x], publishedIdentity, 'The persisted handoff identity must match its disk receipt');
  assert.equal(Object.hasOwn(identities, y), false, 'An in-place rewrite should inherit the original identity');
  assertFiles(f, 'released-format-seven-real-and-user-files', f.cwd, realFiles);
  const before = f.gitState('format-seven-index-and-head-before-upgrade');
  const { baselinePayload, priorReceipts } = (() => {
    using db = new Database(database, { readonly: true, strict: true });
    return {
      baselinePayload: string(db.query<{ payload: string }, [string]>('SELECT payload FROM workspace_baselines WHERE goal_id=?')
        .get(string(ws.goalId))?.payload),
      priorReceipts: db.query<{ payload: string }, []>('SELECT payload FROM workspace_receipts ORDER BY attempt_id,key').all(),
    };
  })();
  const inheritedIdentity = string(object(json(baselinePayload).diskIdentities)[y]);
  const observed = stat(join(f.cwd, y));
  if (!observed || !observed.isFile()) throw new Error(`Expected the observed external file at ${y}`);
  assert.equal(identity(observed), inheritedIdentity, 'The external content change must preserve the baseline file identity');
  record('format-seven-disk-identity-sources', { publishedPath: x, publishedIdentity, inheritedPath: y, inheritedIdentity });
  assert.deepEqual({ head: before.head, indexBytes: before.indexBytes }, { head: initial.head, indexBytes: initial.indexBytes });

  // Read the stopped old installation's physical bytes before any adoption.
  const storage = join(f.cwd, '.omp', 'conductor');
  const inherited = ([x, y] as const).map(path => {
    const bytes = Buffer.from(realFiles[path]);
    const object = digest(bytes);
    const loose = join(storage, 'objects', object);
    assert.deepEqual(readFileSync(loose), bytes);
    return { path, object, loose, bytes };
  });
  const checkLegacyBytes = () => {
    for (const { loose, bytes } of inherited) assert.deepEqual(readFileSync(loose), bytes);
  };

  {
    using db = new Database(database, { strict: true });
    db.exec(`CREATE TRIGGER acceptance_abort_format_upgrade BEFORE UPDATE OF format ON goals
      WHEN OLD.format=7 AND NEW.format=${currentGoalFormat} BEGIN SELECT RAISE(ABORT, 'acceptance-seven-cutover-interrupted'); END;`);
  }
  try {
    await refuseClaim(f, /acceptance-seven-cutover-interrupted/, 'abort-seven-final-cutover');
    assert.equal(observe('old-format-seven-unchanged-after-cutover-failure', 7).snapshot, stopped.snapshot);
    const oldReader = scripted(f, { async *Main() { yield* snapshot(f, board('released-package-still-reads-format-seven')); } });
    f.launcherOverride = old.launcher;
    try { await rpc(oldReader, fixturePrompt('Read the intact format-7 goal without starting a coordinator.')); }
    finally { oldReader.stop(); f.launcherOverride = undefined; }
    assert.equal(observe('old-reader-did-not-mutate-after-failure', 7).snapshot, stopped.snapshot);
    checkLegacyBytes();
    assert.deepEqual(f.gitState('format-seven-final-rollback-unchanged-git'), before);
  } finally {
    using db = new Database(database, { strict: true });
    db.exec('DROP TRIGGER acceptance_abort_format_upgrade');
  }

  const upgraded: Driver = scripted(f, {
    async *Main() {
      yield* native(lead('upgrade-format-seven-native', 'HistoryLead'));
      await finished(upgraded, 'Coordinator');
      yield* waitForNativeExit('HistoryLead', 'upgraded-first-coordinator-stopped');
    },
    async *Coordinator() {
      const state = yield* snapshot(f, board('upgraded-control-without-history-body'));
      assert.equal(object(state.workspace).head, ws.head);
      assert.deepEqual(state.goalPlan, stopped.board.goalPlan);
      assert.equal(upgraded.entered.size, 2, 'Migration dispatched work on its own');
    },
  });
  try { await rpc(upgraded, fixturePrompt('Resume the installed goal and inspect control history without starting more work.')); }
  finally { upgraded.stop(); }

  const after = observe('current-format-verified-after-exit', currentGoalFormat);
  const afterWs = object(after.board.workspace);
  assert.equal(after.id, stopped.id);
  for (const key of ['goalId', 'baselineId', 'head', 'realRev', 'mode']) assert.equal(afterWs[key], ws[key]);
  assert.equal(afterWs.runEpoch, Number(ws.runEpoch) + 1);
  for (const key of ['coordinator', 'provider', 'recovery', 'realIdentities']) assert.equal(afterWs[key], undefined);
  for (const key of ['realInputs', 'externalInputs']) assert.equal(Object.hasOwn(after.board, key), false);
  for (const key of ['executions', 'publications', 'sealedBatches']) assert.deepEqual(after.board[key], stopped.board[key]);
  checkLegacyBytes();
  {
    using catalog = new Database(join(storage, 'objects.db'), { readonly: true, strict: true });
    for (const { path, object, bytes } of inherited) {
      assert.deepEqual(catalog.query('SELECT kind,size,body FROM content_objects WHERE digest=?').get(object),
        { kind: 0, size: bytes.length, body: null }, `${path}: existing legacy bytes must be registered in place`);
      assert.deepEqual(readContent(f.cwd, object, bytes.length), bytes);
    }
    record('exact-legacy-object-adoption', { objects: inherited.map(({ path, object, bytes }) => ({ path, object, size: bytes.length })) });
  }
  const historyModule = pathToFileURL(join(f.packageRoot, 'src', 'storage', 'input-history.ts')).href;
  // Read through the selected installation, not through the source checkout.
  const history: typeof InstalledHistory = await import(historyModule);
  {
    using db = new Database(database, { readonly: true, strict: true });
    db.transaction(() => {
      const compact = after.board as unknown as Board;
      const migratedReal = history.realInputs(db, compact), migratedExternal = history.externalInputs(db, compact);
      assert.equal(JSON.stringify(migratedReal), JSON.stringify(real));
      assert.equal(JSON.stringify(migratedExternal), JSON.stringify(external));
      assert.deepEqual({ ...history.realIdentities(db, compact) }, identities);
      assert.equal(db.query<{ payload: string }, [string]>('SELECT payload FROM workspace_baselines WHERE goal_id=?')
        .get(string(afterWs.goalId))?.payload, baselinePayload, 'Migration must preserve the inherited baseline identities');
      assert.deepEqual(db.query('SELECT payload FROM workspace_receipts ORDER BY attempt_id,key').all(), priorReceipts);
      const committed = db.query<{ backup: string; source_digest: string }, [number]>(`SELECT backup,source_digest
        FROM workspace_input_upgrades WHERE source_format=7 AND target_format=? AND state='committed'`).all(currentGoalFormat);
      assert.equal(committed.length, 1);
      assert.equal(committed[0]!.source_digest, digest(stopped.snapshot));
      const { directory, auditDigest } = json(committed[0]!.backup);
      const backupPath = join(f.cwd, '.omp', 'conductor', 'input-history-backups', string(directory));
      assert.equal(digest(readFileSync(join(backupPath, 'audit.json'))), auditDigest);
      using backup = new Database(join(backupPath, 'state.db'), { readonly: true, strict: true });
      assert.equal(savedGoal(backup, 7).snapshot, stopped.snapshot);
      record('exact-input-roundtrip-from-installed-format-seven', { realCount: migratedReal.length, sharedCount: migratedExternal.length,
        realDigest: digest(JSON.stringify(migratedReal)), sharedDigest: digest(JSON.stringify(migratedExternal)),
        identityCount: Object.keys(identities).length, teamAttemptIds: rows(stopped.board.publications)[0]?.attemptIds,
        oldSnapshotBytes: Buffer.byteLength(stopped.snapshot), currentSnapshotBytes: Buffer.byteLength(after.snapshot), auditDigest });
    }).deferred();
  }
  await refuseOldReader(f, old, record);
  assert.equal(observe('current-format-unchanged-after-rejected-downgrade', currentGoalFormat).snapshot, after.snapshot);
  assert.deepEqual(f.gitState('upgrade-did-not-touch-user-index-or-refs'), before);
  assertFiles(f, 'upgrade-preserves-user-and-team-file-bytes', f.cwd, realFiles);
  f.usage('stopped-current-format', {});
}

export async function formatTenUpgrade(f: InstalledFixture, e: LiveEvidence, old: PriorInstallation) {
  assert.equal(f.evidence, e);
  const { record, observe, database } = upgradeTrace(f, 'format-10 original graph and Merkle activation', { formatTen: old });
  const input = fixturePrompt(`Retain the original published team's correction, without changing Git. ${prohibition}`);
  const initial = f.gitState('before-format-ten-publication');
  const seed: Driver = scripted(f, {
    async *Main() {
      yield* native(lead('seed-ten-version-graph'));
      await finished(seed, 'Coordinator');
      yield* waitForNativeExit('ConductorFixture', 'format-ten-owner-stopped');
    },
    async *Coordinator() {
      yield* initializeGoal(f, input, [prohibition]);
      yield* run(makeGroup('PriorSources', ['OriginalWriter']));
      yield* native(nativeBatch('seed-ten-writer', [['OriginalWriter', 'Publish only the request correction.']]));
      await finished(seed, 'OriginalWriter');
      yield* waitForNativeExit('ConductorFixture.OriginalWriter', 'format-ten-author-stopped');
      const state = yield* snapshot(f, board('format-ten-publication'));
      assert.equal(rows(state.handoffs).length, 1);
    },
    async *OriginalWriter() {
      yield* inspectNative(x, 'format-ten-writer-preimage', originalSource);
      yield* native(marked(edit(x, 'request=old', 'request=legacy-left'), 'format-ten-publish-team-file'));
      yield* run(handoff('format-ten-original-handoff', 'submit', { paths: [x] }));
    },
  });
  f.launcherOverride = old.launcher;
  try { await rpc(seed, input); }
  finally { seed.stop(); f.launcherOverride = undefined; }

  const stopped = await reconcileOriginal(f, old, 10, observe);
  const workspace = object(stopped.board.workspace);
  const goalId = string(workspace.goalId);
  const { old: prior, versions, replay } = await loadFormatTen(old.launcher);
  const baseline = (() => {
    const store = prior.openWorkspaceStore(f.cwd, e.mode);
    try { return store.baseline(); } finally { store.close(); }
  })();
  const stored = (() => {
    using db = new Database(database, { readonly: true, strict: true });
    const revisions = db.query<{ revision: string }, [string]>('SELECT revision FROM workspace_versions WHERE goal_id=? ORDER BY revision')
      .all(goalId).map(row => row.revision);
    assert(revisions.length > 1, 'A real installed handoff must have advanced the original graph');
    return { revisions, graph: formatTenGraphRows(db),
      images: revisions.map(revision => comparableVersionTree(versions.revisionTree(db, baseline, revision, goalId), replay.baselineIdentities)) };
  })();
  assert.equal(rows(stopped.board.publications).length, 1);
  assertFiles(f, 'format-ten-landed-original-publication', f.cwd, { [x]: left });
  const before = f.gitState('format-ten-original-index-and-head');
  assert.deepEqual({ head: before.head, indexBytes: before.indexBytes }, { head: initial.head, indexBytes: initial.indexBytes });

  // Keep the format-10 graph, handoff journal and physical input intact; corrupt only the public classification.
  {
    using db = new Database(database, { strict: true });
    db.run("UPDATE goals SET snapshot=json_set(snapshot,'$.board.publications[0].diskReceipts',json('[]')) WHERE id=?", [stopped.id]);
  }
  try {
    const damaged = observe('format-ten-handoff-with-missing-disk-receipts', 10);
    await refuseClaim(f, /original physical handoff receipts/, 'forged-synthetic-publication');
    assert.equal(observe('damaged-format-ten-handoff-left-unchanged', 10).snapshot, damaged.snapshot);
    using db = new Database(database, { readonly: true, strict: true });
    assert.deepEqual(formatTenGraphRows(db), stored.graph);
  } finally {
    using db = new Database(database, { strict: true });
    db.run('UPDATE goals SET snapshot=? WHERE id=?', [stopped.snapshot, stopped.id]);
  }

  {
    using db = new Database(database, { strict: true });
    db.exec(`CREATE TRIGGER acceptance_abort_merkle_activate BEFORE UPDATE OF format ON goals
      WHEN OLD.format=10 AND NEW.format=${currentGoalFormat} BEGIN SELECT RAISE(ABORT, 'acceptance-merkle-activation-interrupted'); END;`);
  }
  try {
    await refuseClaim(f, /acceptance-merkle-activation-interrupted/, 'abort-merkle-activation');
    assert.equal(observe('original-format-ten-after-rollback', 10).snapshot, stopped.snapshot);
    using db = new Database(database, { readonly: true, strict: true });
    assert.deepEqual(formatTenGraphRows(db), stored.graph);
  } finally {
    using db = new Database(database, { strict: true });
    db.exec('DROP TRIGGER acceptance_abort_merkle_activate');
  }

  const resume: Driver = scripted(f, {
    async *Main() {
      yield* native(lead('activate-format-eleven', 'MerkleLead'));
      await finished(resume, 'Coordinator');
      yield* waitForNativeExit('MerkleLead', 'format-eleven-owner-stopped');
    },
    async *Coordinator() {
      const state = yield* snapshot(f, board('after-merkle-activation'));
      assert.equal(object(state.workspace).head, workspace.head);
      assert.equal(rows(state.handoffs).length, 1);
    },
  });
  try { await rpc(resume, fixturePrompt('Resume the previous goal without duplicating or altering the original handoff.')); }
  finally { resume.stop(); }

  const upgraded = observe('format-eleven-stopped', currentGoalFormat);
  assert.equal(upgraded.id, stopped.id);
  assert.deepEqual(upgraded.board.publications, stopped.board.publications);
  assert.deepEqual(upgraded.board.sealedBatches, stopped.board.sealedBatches);
  // Evaluate the new reader from the selected installed candidate against the old installed reader.
  const candidateVersions: typeof InstalledVersions = await import(pathToFileURL(join(f.packageRoot, 'src', 'storage', 'version-store.ts')).href);
  const candidateReplay: typeof replay = await import(pathToFileURL(join(f.packageRoot, 'src', 'collaboration', 'contribution-replay.ts')).href);
  {
    using db = new Database(database, { readonly: true, strict: true });
    assert.deepEqual(formatTenGraphRows(db), stored.graph);
    assert.deepEqual(stored.revisions.map(revision => comparableVersionTree(
      candidateVersions.revisionTree(db, baseline, revision, goalId), candidateReplay.baselineIdentities)), stored.images);
    const committed = db.query<{ backup: string }, []>(`SELECT backup FROM workspace_input_upgrades
      WHERE source_format=10 AND target_format=${currentGoalFormat} AND state='committed'`).all();
    assert.equal(committed.length, 1);
    const audit = json(committed[0]!.backup);
    const folder = join(f.cwd, '.omp', 'conductor', 'input-history-backups', string(audit.directory));
    const manifest = readFileSync(join(folder, 'audit.json'));
    assert.equal(digest(manifest), audit.auditDigest);
    using archive = new Database(join(folder, 'state.db'), { readonly: true, strict: true });
    assert.equal(savedGoal(archive, 10).snapshot, stopped.snapshot);
    assert.deepEqual(formatTenGraphRows(archive), stored.graph);
    record('original-ten-graph-and-all-merkle-images-agree', { revisions: stored.revisions.length,
      originalGraphDigest: digest(JSON.stringify(stored.graph)), auditDigest: audit.auditDigest });
  }
  await refuseOldReader(f, old, record);
  assert.deepEqual(f.gitState('merkle-upgrade-did-not-touch-user-index-or-refs'), before);
  assertFiles(f, 'merkle-upgrade-preserved-original-publication', f.cwd, { [x]: left });
}

const legacyDraftPath = 'src/legacy-outside.txt';
const legacyDraftBytes = 'Historical outside-scope draft\n';
const legacyBlockerKey = 'original-author-private-blocked';

function legacyTickets(tickets: unknown) {
  const records = rows(tickets);
  const names = new Map(records.map(record => [record.id, record.name]));
  return records.map(({ name, title, brief, depends, recordStatus }) => {
    assert(Array.isArray(depends));
    return { name, title, brief, recordStatus, dependencies: depends.map(id => string(names.get(id))) };
  }).toSorted((left, right) => String(left.name).localeCompare(String(right.name)));
}

function legacyBusiness(state: Json) {
  const author = object(rows(state.tickets).find(ticket => ticket.name === 'OriginalAuthor'));
  return {
    goal: state.goal, plan: state.goalPlan, tickets: legacyTickets(state.tickets),
    authors: rows(author.history).map(({ member, role, state: attemptState, report }) => ({ member, role, state: attemptState, report })),
  };
}

function legacyFragments(fragments: Json[], read: (hash: string, size: number) => Buffer) {
  return fragments.map(fragment => ({
    member: fragment.member, status: fragment.status,
    files: rows(fragment.files).map(file => {
      const version = (value: unknown) => {
        if (!value) return null;
        const entry = object(value);
        const hash = string(entry.object);
        assert.match(hash, /^[a-f0-9]{64}$/);
        const size = Number(entry.size);
        const bytes = read(hash, size);
        assert.equal(bytes.length, entry.size);
        assert.equal(digest(bytes), hash);
        return { hash, text: bytes.toString('utf8') };
      };
      return { path: file.path, before: version(file.before), after: version(file.after) };
    }),
  }));
}

export async function legacyUpgradePaths(direct: InstalledFixture, stepped: InstalledFixture, prior: {
  baseline: PriorInstallation; formatThree: PriorInstallation; formatFour: PriorInstallation;
  formatFive: PriorInstallation; formatSix: PriorInstallation; formatSeven: PriorInstallation;
}) {
  assert.equal(direct.evidence.mode, stepped.evidence.mode);
  assert.notEqual(direct.cwd, stepped.cwd, 'The direct and stepped upgrades require independent workspaces');
  const goal = `Keep the startup request, required condition, and unfinished obligation during an installed upgrade. ${prohibition}`;
  async function path(f: InstalledFixture, stepwise: boolean) {
    const { observe, record, database } = upgradeTrace(f, stepwise ? 'T-A40: stepped' : 'T-A40: direct', prior);
    const initial = f.gitState('before-original-0.4.0');
    const seed: Driver = scripted(f, {
      async *Main() {
        yield* native(call('task', { name: 'StartupLead', goal }, 'original-040-start'));
        await finished(seed, 'Coordinator');
        yield* waitForNativeExit('StartupLead', 'original-040-stop');
      },
      async *Coordinator() {
        yield* run(project('prepare', {}, 'original-040-baseline'));
        yield* run(project('revise', { revision: 0, goal: { text: goal, constraints: [prohibition], conditions: [
          { id: 'KeepOriginalCondition', text: 'Retain the original unrelated source.', required: true },
        ] } }, 'original-040-plan'));
        yield* run(call('group', { action: 'create', name: 'OriginalWork' }, 'original-040-group'));
        const author = yield* run(call('ticket', { action: 'create', spec: { name: 'OriginalAuthor', groupId: 'OriginalWork',
          title: 'Original authored draft', brief: 'P0Actor_OriginalAuthor: Author private fixture bytes.', access: 'produce', resources: [x],
          criteria: ['Keep authored draft bytes private.'] } }, 'original-040-author-ticket'));
        const authorId = string(author.id);
        // The original launcher schedules other ready tickets after an explicit task call.
        yield* run(call('ticket', { action: 'create', spec: { name: 'OriginalDuty', groupId: 'OriginalWork',
          title: 'Original unfinished duty', brief: 'Verify the original author’s result once it is available.',
          access: 'produce', resources: [y], depends: [authorId],
          criteria: ['Leave the obligation open until the prerequisite bytes can be verified.'] } }, 'original-040-duty-ticket'));
        yield* native(call('task', { ids: [authorId] }, 'original-040-start-author'));
        await finished(seed, 'OriginalAuthor');
        yield* waitForNativeExit('StartupLead.OriginalAuthor', 'original-040-stop-author');
      },
      async *OriginalAuthor() {
        yield* inspectNative(x, 'original-040-author-observes-input', originalSource);
        yield* native(marked(edit(x, 'request=old', 'request=legacy-left'), 'original-040-private-edit'));
        yield* inspectNative(x, 'original-040-author-observes-private-edit', left);
        // The old launcher rejects predeclared out-of-scope paths; its audited shell can
        // genuinely preserve an unexpected out-of-scope effect as an unauthorized draft.
        const command = `node -e "require('node:fs').writeFileSync('${legacyDraftPath}', '${legacyDraftBytes.trimEnd()}' + String.fromCharCode(10))"`;
        const outside = yield marked(shell(command), 'original-040-observe-shell-outside-resources');
        record('original-040-shell-result', { result: outside.text, error: outside.error });
        yield* run(handoff(legacyBlockerKey, 'blocked'));
      },
    });
    f.launcherOverride = prior.baseline.launcher;
    try { await rpc(seed, fixturePrompt(goal)); }
    finally { seed.stop(); f.launcherOverride = undefined; }
    const originalGoal = await reconcileOriginal(f, prior.baseline, 2, observe);
    const originalWs = object(originalGoal.board.workspace);
    const originalBusiness = legacyBusiness(originalGoal.board);
    const author = object(rows(originalGoal.board.tickets).find(ticket => ticket.name === 'OriginalAuthor'));
    const attempt = object(rows(author.history).at(-1));
    const attemptId = string(attempt.attemptId);
    const goalId = string(originalWs.goalId);
    const readDrafts = (db: Database) => db.query<{ payload: string }, [string]>(
      'SELECT payload FROM workspace_proof_fragments WHERE goal_id=? ORDER BY group_id,position').all(goalId)
      .map(row => json(row.payload));
    const readReceipt = (db: Database) => db.query<{ payload: string }, [string, string, string]>(
      'SELECT payload FROM workspace_receipts WHERE goal_id=? AND attempt_id=? AND key=?')
      .get(goalId, attemptId, legacyBlockerKey)?.payload;
    const beforePayload = (() => {
      using db = new Database(database, { readonly: true, strict: true });
      return { fragments: readDrafts(db), receipt: string(readReceipt(db)) };
    })();
    const privateDrafts = legacyFragments(beforePayload.fragments, hash =>
      readFileSync(join(f.cwd, '.omp', 'conductor', 'objects', hash)));
    assert.equal(object(attempt.report).outcome, 'blocked');
    for (const [path, text, status] of [[x, left, 'eligible'], [legacyDraftPath, legacyDraftBytes, 'unauthorized']] as const) {
      const fragment = object(beforePayload.fragments.find(row => rows(row.files).some(file => file.path === path)));
      assert.equal(fragment.attemptId, attemptId);
      assert.equal(fragment.member, attempt.member);
      assert.equal(fragment.status, status);
      assert(privateDrafts.some(draft => draft.status === status && draft.files.some(file => file.path === path && file.after?.text === text)));
    }
    record('original-040-authorship-and-private-drafts', { attemptId, report: attempt.report, privateDrafts });
    f.evidence.snapshot('files', { label: 'original-040-private-draft-objects', fragments: privateDrafts });
    const latestStep = [currentGoalFormat, undefined, 'RecoveryLead'] as const;
    const upgrades = stepwise ? [
      [3, prior.formatThree, 'PlanningLead'],
      [4, prior.formatFour, 'ControlLead'],
      [5, prior.formatFive, 'WorkspaceLead'],
      [6, prior.formatSix, 'NativeLead'],
      [7, prior.formatSeven, 'HistoryLead'],
      latestStep,
    ] as const : [latestStep];
    for (const [format, installation, successor] of upgrades) {
      const driver: Driver = scripted(f, {
        async *Main() {
          yield* native(format < 6 ? call('task', { name: successor, resume: true }, `resume-with-format-${format}`) :
            lead(`resume-with-format-${format}`, successor));
          await finished(driver, 'Coordinator');
          yield* waitForNativeExit(successor, `format-${format}-successor-stopped`);
        },
        async *Coordinator() {
          yield* snapshot(f, board(`format-${format}-history-before-any-work`));
        },
      });
      f.launcherOverride = installation?.launcher;
      try { await rpc(driver, fixturePrompt('Resume the installed goal without redispatching unfinished work.')); }
      finally { driver.stop(); f.launcherOverride = undefined; }
      const updated = installation ? await reconcileOriginal(f, installation, format, observe) : observe('newest-format-observed', format);
      assert.equal(updated.id, originalGoal.id);
      assert.equal(object(updated.board.workspace).goalId, originalWs.goalId);
      assert.equal(object(updated.board.workspace).baselineId, originalWs.baselineId);
      assert.equal(driver.entered.size, 2, 'Upgrade started an expert without a native request');
    }
    const latest = observe('upgraded-business-state', currentGoalFormat);
    const { board: state } = latest;
    assert.equal(state.goal, goal);
    assert.deepEqual(state.goalPlan, originalGoal.board.goalPlan);
    const tickets = legacyTickets(state.tickets);
    assert(tickets.some(ticket => ticket.title === 'Original unfinished duty' && ticket.recordStatus === 'pending'));
    const execution = object(rows(state.executions).find(row => row.name === 'OriginalAuthor'));
    const retained = object(rows(execution.history).at(-1));
    assert.equal(retained.attemptId, attemptId);
    assert.equal(retained.member, attempt.member);
    assert.deepEqual(retained.report, attempt.report);
    assert.deepEqual(retained.roleSource, { kind: 'task', name: 'task' });
    assert.equal(execution.active, undefined);
    assert.equal(rows(state.publications ?? []).length, 0);
    assertFiles(f, '0.4.0-upgrade-unchanged-real-worktree', f.cwd, { ...expectOriginal, [legacyDraftPath]: null });
    {
      using db = new Database(database, { readonly: true, strict: true });
      const retainedDrafts = readDrafts(db);
      assert.deepEqual(retainedDrafts, beforePayload.fragments, 'Migration rewrote private fragment authorship or disposition');
      assert.equal(readReceipt(db), beforePayload.receipt, 'Migration rewrote the blocked handoff receipt');
      const snapshots = [];
      for (const table of ['workspace_goal_migrations', 'workspace_legacy_workflow', 'workspace_legacy_cutover']) {
        if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) continue;
        for (const archived of db.query<{ format: number; snapshot: string }, [number]>(
          `SELECT format,snapshot FROM ${table} WHERE goal_row_id=?`).all(latest.id)) {
          const archivedBoard = object(json(archived.snapshot).board);
          assert.equal(object(archivedBoard.workspace).goalId, goalId);
          const historical = legacyBusiness(archivedBoard);
          assert.deepEqual(historical, originalBusiness);
          snapshots.push({ table, format: archived.format, sha256: digest(archived.snapshot), historical });
        }
      }
      for (const format of stepwise ? [3, 4, 5] : [2]) {
        assert(snapshots.some(archive => archive.format === format), `Missing historical archive for format ${format}`);
      }
      record('immutable-legacy-snapshots-and-receipts', { snapshots, receipt: json(beforePayload.receipt), privateDrafts });
      const retainedObjects = legacyFragments(retainedDrafts, (hash, size) => readContent(f.cwd, hash, size));
      assert.deepEqual(retainedObjects, privateDrafts);
      f.evidence.snapshot('files', { label: 'retained-0.4.0-private-draft-objects', fragments: retainedObjects });
    }
    await refuseOldReader(f, prior.baseline, record);
    assert.equal(observe('old-0.4.0-reader-leaves-new-format-unchanged', currentGoalFormat).snapshot, latest.snapshot);
    assert.deepEqual(f.gitState('0.4.0-upgrade-unchanged-git'), initial);
    return { goal: state.goal, goalPlan: state.goalPlan, tickets, checks: state.requiredChecks, originalBusiness, privateDrafts,
      execution: { name: execution.name, status: execution.status, member: retained.member, report: retained.report, roleSource: retained.roleSource } };
  }
  const directState = await path(direct, false);
  const steppedState = await path(stepped, true);
  assert.deepEqual(steppedState, directState, 'Direct and stepped upgrades disagreed on original business data');
  stepped.evidence.note('direct-and-stepped-business-state-matched', { directEvidence: direct.evidence.dir, state: steppedState });
}
