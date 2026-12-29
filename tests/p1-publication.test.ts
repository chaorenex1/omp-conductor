import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { checkRegistry } from '../src/collaboration/check-registry.ts';
import { contributionObjects } from '../src/collaboration/contribution-replay.ts';
import { acquireBranchFence, beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { submissionCheckDefinition } from '../src/collaboration/submission-check.ts';
import { revokeChangedGoalInputs } from '../src/planning/control.ts';
import type { Board } from '../src/planning/model.ts';
import { bindAttempt, createPlanGroup, planExecution, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { reconcileRealInputs } from '../src/publication/external-input.ts';
import { publicationPlan } from '../src/publication/publication-state.ts';
import { assertWorktreePublicationClear, publishContribution, type PublicationPayload } from '../src/publication/publication.ts';
import { readExecutionReport } from '../src/storage/execution-reports.ts';
import { realInputs } from '../src/storage/input-history.ts';
import { realIndexPaths } from '../src/storage/real-index.ts';
import { readVersionRefs } from '../src/storage/version-refs.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { coordinatorMonitor } from '../src/supervision/monitor.ts';
import { applyExpertReport } from '../src/tools/expert.ts';
import { createSharedPanelData } from '../src/ui/panel-data.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { fragmentHistory, ledger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { mountWorkspace, WorkspaceError, type Workspace } from '../src/workspace/workspace.ts';
import { beginExecution } from './execution-fixture.ts';
import { cycleWorkspaceRefs, posixP2, waitForReleasedWriters } from './p2-recovery-fixture.ts';

const live = test.skipIf((process.platform !== 'win32' && !posixP2) || process.env.OMP_CONDUCTOR_LIVE !== '1');
const timeout = 20_000;
const mode = process.env.OMP_CONDUCTOR_TEST_MODE === 'local' ? 'local' : 'isolated';
const before = { 'first.txt': 'one=0; two=0; three=0\n', 'second.txt': 'second=0\n', 'other.txt': 'other=0\n' };
const bytes = (root: string, path: string) => readFileSync(join(root, path), 'utf8');
const payload: PublicationPayload = { outcome: 'ready', summary: 'Verified fixture change', evidence: ['fixture verification'] };

interface Fixture { baseline: Baseline; store: WorkspaceStore; workspace: Workspace; lease: WorkspaceLease; a: SharedAssignment; b: SharedAssignment }
async function mounted(groups: readonly [string, string], run: (fixture: Fixture) => Promise<void>,
  goal = 'Protected publication fixture', configure?: (board: Board) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'conductor-p1-publication-')));
  let store: WorkspaceStore | undefined;
  let workspace: Workspace | undefined;
  let failed: { error: unknown } | undefined;
  try {
    git(root, ['init', '-b', 'fixture']).check();
    for (const [path, value] of Object.entries(before)) writeFileSync(join(root, path), value);
    writeFileSync(join(root, '.gitignore'), 'ignored.out\n');
    git(root, ['add', '--', '.gitignore', ...Object.keys(before)]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture']).check();
    const baseline = prepareBaseline(root);
    const control = store = openWorkspaceStore(root, mode);
    control.start(goal);
    const lease = control.claimCoordinator('fixture');
    control.setBaseline(baseline, lease);
    const names = ['PrimaryEdit', 'ParallelEdit'];
    const attempts = control.mutate(board => {
      configure?.(board);
      for (const group of new Set(groups)) createPlanGroup(board, group, { memberNames: names.filter((_name, i) => groups[i] === group) });
      return names.map(name => beginExecution(board, { name, parentSid: lease.session }));
    }, lease);
    workspace = await mountWorkspace(baseline, lease.runEpoch);
    const roots = new Map<string, { cwd: string; rootIdentity: string }>();
    for (const group of new Set(groups)) roots.set(group, await recoverGroup(control, workspace, group));
    const [a, b] = control.mutate(board => attempts.map(attempt => {
      const mounted = roots.get(attempt.group)!;
      return bindAttempt(board, startAttempt(board, attempt, mounted.cwd, mounted.rootIdentity), `fixture-${attempt.id}`);
    }), lease);
    await run({ baseline, store: control, workspace, lease, a: a!, b: b! });
  } catch (error) {
    failed = { error };
    throw error;
  } finally {
    const errors: unknown[] = [];
    try { await workspace?.close(); } catch (error) { errors.push(error); }
    try { store?.close(); } catch (error) { errors.push(error); }
    // Do not remove the directory if a resource could still own it.
    if (!errors.length) {
      try { rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    }
    if (errors.length) {
      if (failed) errors.unshift(failed.error);
      throw new AggregateError(errors, `Publication fixture cleanup failed: ${root}`);
    }
  }
}

async function save(fixture: Fixture, attempt: SharedAssignment, path: string, value: string) {
  const key = crypto.randomUUID();
  await beginOperation(fixture.store, fixture.workspace, attempt, key, [path]);
  writeFileSync(join(attempt.cwd!, path), value);
  await waitForReleasedWriters(fixture.workspace, attempt.group);
  const result = await endOperation(fixture.store, fixture.workspace, attempt, key, true);
  expect(result.status).toBe('succeeded');
  return result.changes[0]!;
}

function intentFor(store: WorkspaceStore, attempt: SharedAssignment): WorkspaceIntent {
  const workspace = store.view().workspace!;
  return { goalId: workspace.goalId, runEpoch: workspace.runEpoch, actorSid: attempt.sid!,
    kind: 'contribution', expectedRevision: workspace.goalRev, attemptId: attempt.attemptId, opKey: crypto.randomUUID(),
    authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity };
}

live('ready and submit land selected bytes immediately, retaining unsubmitted same-group work and Git staging', async () => {
  await mounted(['team', 'team'], async fixture => {
    const { baseline, store, workspace, a, b } = fixture;
    const { root, repository } = baseline;
    writeFileSync(join(root, 'first.txt'), 'staged intermediate\n');
    git(root, ['add', '--', 'first.txt']).check();
    writeFileSync(join(root, 'first.txt'), before['first.txt']);
    const index = readFileSync(repository.indexPath);
    const retained = await save(fixture, b, 'other.txt', 'unselected teammate\n');
    const first = await save(fixture, a, 'first.txt', 'first landed\n');
    const second = await save(fixture, a, 'second.txt', 'second landed\n');
    for (const selection of [{ paths: [] }, { changeIds: [] }, { paths: ['first.txt'] }]) {
      const rejection = await publishContribution(store, workspace, a, intentFor(store, a), { ...payload, outcome: 'submit', ...selection });
      expect(rejection).toMatchObject({ state: 'aborted', result: { code: 'UNRESOLVED_DRAFTS',
        evidence: { changeIds: expect.arrayContaining([second.id]), paths: expect.arrayContaining(['second.txt']) } } });
    }
    expect(bytes(root, 'first.txt')).toBe(before['first.txt']);
    expect(bytes(root, 'second.txt')).toBe(before['second.txt']);
    expect(store.view().sealedBatches).toBeUndefined();
    const ready = { ...payload, changeIds: [first.id] };
    const intent = intentFor(store, a);
    const response = await publishContribution(store, workspace, a, intent, ready);
    expect(response).toMatchObject({ state: 'succeeded', result: { disposition: 'published', paths: ['first.txt'], sealed: false } });
    expect(bytes(root, 'first.txt')).toBe('first landed\n');
    expect(bytes(root, 'second.txt')).toBe(before['second.txt']);
    expect(bytes(root, 'other.txt')).toBe(before['other.txt']);
    expect(bytes(a.cwd!, 'other.txt')).toBe('unselected teammate\n');
    expect(await publishContribution(store, workspace, a, intent, ready)).toEqual(response);
    const differentScope = { ...a, authRev: a.authRev + 1 };
    await expect(publishContribution(store, workspace, differentScope, { ...intent, authRev: differentScope.authRev }, ready))
      .rejects.toThrow('does not belong to this attempt and mount');
    expect(store.view().publications?.[0]?.diskReceipts).toMatchObject([{ path: 'first.txt', afterIdentity: expect.any(String) }]);
    expect(planExecution(store.view(), a.id).active?.attemptId).toBe(a.attemptId);

    expect(await publishContribution(store, workspace, a, intentFor(store, a), { ...payload, outcome: 'submit' }))
      .toMatchObject({ state: 'succeeded', result: { disposition: 'published', paths: ['second.txt'], sealed: true } });
    expect(store.view().sealedBatches?.at(-1)).toMatchObject({ outcome: 'submit', sealed: true });
    expect(bytes(root, 'second.txt')).toBe('second landed\n');
    expect(bytes(root, 'other.txt')).toBe(before['other.txt']);
    expect(ledger(store, a.group, tx => fragmentHistory(tx)).map(({ id, attemptId }) => ({ id, attemptId })))
      .toEqual([{ id: retained.id, attemptId: b.attemptId }]);
    expect(store.view().tickets).toEqual([]);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
    expect(readFileSync(repository.indexPath)).toEqual(index);
    assertWorktreePublicationClear(baseline);
  }, 'Repair the fixture but do not commit Git.');
}, timeout);

live('packed refs and a split index do not gate physical handoff or change during it', async () => {
  await mounted(['team', 'consumer'], async fixture => {
    const { baseline, store, workspace, a } = fixture;
    const { root, repository } = baseline;
    git(root, ['update-index', '--split-index']).check();
    git(root, ['pack-refs', '--all', '--prune']).check();
    const packedPath = join(repository.commonDir, 'packed-refs');
    const packed = readFileSync(packedPath);
    const index = readFileSync(repository.indexPath);
    await save(fixture, a, 'first.txt', 'ordinary worktree bytes\n');
    expect(await publishContribution(store, workspace, a, intentFor(store, a), payload)).toMatchObject({ state: 'succeeded' });
    expect(bytes(root, 'first.txt')).toBe('ordinary worktree bytes\n');
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
    expect(readFileSync(repository.indexPath)).toEqual(index);
    expect(readFileSync(packedPath)).toEqual(packed);
  });
}, timeout);

live('a handoff of ignored working files writes and synchronizes them without adding them to Git', async () => {
  await mounted(['team', 'consumer'], async fixture => {
    const { baseline, store, workspace, a, b } = fixture;
    await save(fixture, a, 'ignored.out', 'working sample\n');
    await save(fixture, a, 'first.txt', 'tracked update\n');
    const receipt = await publishContribution(store, workspace, a, intentFor(store, a), payload);
    expect(receipt).toMatchObject({ state: 'succeeded', result: { disposition: 'published', paths: ['first.txt', 'ignored.out'] } });
    for (const root of [baseline.root, b.cwd!]) {
      expect(bytes(root, 'ignored.out')).toBe('working sample\n');
      expect(bytes(root, 'first.txt')).toBe('tracked update\n');
    }
    expect(git(baseline.root, ['ls-files', '--', 'ignored.out']).text()).toBe('');
  });
}, timeout);

live('three-way handoff protects overlapping user bytes and keeps the separate team edit on the same line', async () => {
  await mounted(['team', 'consumer'], async fixture => {
    const { baseline, store, workspace, a, b } = fixture;
    const original = before['first.txt'];
    const draft = await save(fixture, a, 'first.txt', original.replace('one=0', 'one=3').replace('three=0', 'three=2'));
    writeFileSync(join(baseline.root, 'first.txt'), original.replace('one=0', 'one=7').replace('two=0', 'two=8'));
    expect(await publishContribution(store, workspace, a, intentFor(store, a), { ...payload, outcome: 'submit' }))
      .toMatchObject({ state: 'succeeded', result: { disposition: 'published', paths: ['first.txt'] } });
    for (const root of [baseline.root, a.cwd!, b.cwd!]) expect(bytes(root, 'first.txt')).toBe('one=7; two=8; three=2\n');
    const landed = store.view().publications![0]!;
    expect(landed.fragments).toMatchObject([{ id: draft.id, attemptId: a.attemptId }]);
    expect(landed.diskReceipts).toMatchObject([{ path: 'first.txt', operation: 'replace' }]);
    const [file] = landed.files;
    expect(file?.before?.fileId).toEqual(expect.any(String));
    expect(file?.after?.fileId).toBe(file?.before?.fileId);
    expect(store.read((board, db) => realInputs(db, board).map(step => Boolean(step.writebackId)))).toEqual([false, true]);
  });
}, timeout);

live('a no-change final handoff records a report without a disk receipt or changing the file', async () => {
  await mounted(['team', 'consumer'], async ({ baseline, store, workspace, a }) => {
    const path = join(baseline.root, 'first.txt');
    const stamp = statSync(path, { bigint: true }).mtimeNs;
    expect(await publishContribution(store, workspace, a, intentFor(store, a), payload))
      .toMatchObject({ state: 'aborted', result: { code: 'NO_CHANGES' } });
    expect(store.view().sealedBatches).toBeUndefined();
    expect(planExecution(store.view(), a.id).active?.attemptId).toBe(a.attemptId);
    const report = { ...payload, outcome: 'submit' as const, evidence: ['审查原文😀\\\n'.repeat(3000)] };
    const result = await publishContribution(store, workspace, a, intentFor(store, a), report);
    expect(result).toMatchObject({ state: 'succeeded', result: { disposition: 'no_change', paths: [], sealed: true } });
    expect(store.view().publications).toBeUndefined();
    store.read((board, db) => {
      const execution = planExecution(board, a.id);
      expect(execution.status).toBe('done');
      const entry = execution.history.find(row => row.attemptId === a.attemptId)!;
      expect(entry.report?.detail?.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(readExecutionReport(db, board, execution.id, entry)).toEqual(report);
    });
    expect(statSync(path, { bigint: true }).mtimeNs).toBe(stamp);
  });
}, timeout);

live('a final report can reference its own landed batch without applying that batch again', async () => {
  await mounted(['producer', 'consumer'], async fixture => {
    const { baseline, store, workspace, a, b } = fixture;
    const first = join(baseline.root, 'first.txt');
    await save(fixture, a, 'first.txt', 'landed draft\n');
    await publishContribution(store, workspace, a, intentFor(store, a), payload);
    const landed = store.view().publications![0]!;
    const reference = { ...payload, outcome: 'submit', batchId: landed.batchId } as const;
    const stamp = statSync(first, { bigint: true }).mtimeNs;
    expect(await publishContribution(store, workspace, b, intentFor(store, b), reference))
      .toMatchObject({ state: 'aborted', result: { code: 'INVALID_BATCH_REFERENCE' } });
    const extra = await save(fixture, a, 'second.txt', 'still private\n');
    expect(await publishContribution(store, workspace, a, intentFor(store, a), reference))
      .toMatchObject({ state: 'aborted', result: { code: 'UNRESOLVED_DRAFTS', evidence: { changeIds: [extra.id] } } });
    await publishContribution(store, workspace, a, intentFor(store, a), { ...payload, changeIds: [extra.id] });
    const intent = intentFor(store, a);
    const reported = await publishContribution(store, workspace, a, intent, reference);
    expect(reported).toMatchObject({ state: 'succeeded', result: { disposition: 'no_change', paths: [], sealed: true,
      referencedBatchId: landed.batchId } });
    expect(await publishContribution(store, workspace, a, intent, reference)).toEqual(reported);
    expect(store.view().sealedBatches?.at(-1)).toMatchObject({ paths: [], referencedBatchId: landed.batchId });
    expect(store.view().publications).toHaveLength(2);
    expect(statSync(first, { bigint: true }).mtimeNs).toBe(stamp);
  });
}, timeout);

live('a report cannot hide an unknown write, but reporting the blocker does not discard its bytes', async () => {
  await mounted(['team', 'consumer'], async ({ baseline, store, workspace, a }) => {
    writeFileSync(join(a.cwd!, 'first.txt'), 'unattributed draft\n');
    await waitForReleasedWriters(workspace, a.group);
    const empty = { ...payload, paths: [] };
    expect(await publishContribution(store, workspace, a, intentFor(store, a), empty))
      .toMatchObject({ state: 'aborted', result: { code: 'AUDIT_UNKNOWN', evidence: { paths: ['first.txt'] } } });
    // Reconciliation must retain the real input and still report the actual
    // unknown path, rather than treating the source as a healthy empty draft.
    writeFileSync(join(baseline.root, 'second.txt'), 'external input\n');
    expect(await publishContribution(store, workspace, a, intentFor(store, a), { ...empty, outcome: 'submit' }))
      .toMatchObject({ state: 'aborted', result: { code: 'AUDIT_UNKNOWN', evidence: { paths: ['first.txt'] } } });
    expect(store.read((board, db) => realInputs(db, board).flatMap(step => step.files.map(file => file.path)))).toEqual(['second.txt']);
    const receipt = applyExpertReport(store, { ...intentFor(store, a), kind: 'handoff' }, a, {
      outcome: 'blocked', summary: 'Cannot verify who wrote the draft.', evidence: [],
    });
    expect(receipt).toMatchObject({ state: 'succeeded', result: { disposition: 'blocked' } });
    expect(planExecution(store.view(), a.id).history.at(-1)?.report?.outcome).toBe('blocked');
    expect(store.view().sealedBatches).toBeUndefined();
    expect(bytes(a.cwd!, 'first.txt')).toBe('unattributed draft\n');
    expect(bytes(baseline.root, 'first.txt')).toBe(before['first.txt']);
    expect(bytes(baseline.root, 'second.txt')).toBe('external input\n');
  });
}, timeout);

live('a changed scoped condition invalidates the old handoff preview without revoking an unrelated report', async () => {
  await mounted(['team', 'consumer'], async fixture => {
    const { baseline, store, workspace, lease, a, b } = fixture;
    const authored = await save(fixture, a, 'first.txt', 'draft for the old requirement\n');
    const snapshot = workspace.snapshot.bind(workspace);
    let changed = false;
    workspace.snapshot = async (...args) => {
      if (!changed) {
        changed = true;
        store.mutate(board => {
          const goal = board.goalPlan!;
          board.goalPlan = { ...goal, revision: 2, conditions: [
            { ...goal.conditions[0]!, revision: 2, text: 'Revised first requirement.' }, goal.conditions[1]!,
          ] };
          revokeChangedGoalInputs(board, 2);
        }, lease);
      }
      return snapshot(...args);
    };
    expect(await publishContribution(store, workspace, a, intentFor(store, a), { ...payload, outcome: 'submit' }))
      .toMatchObject({ state: 'aborted', result: { reason: expect.stringContaining('authority') } });
    expect(bytes(a.cwd!, 'first.txt')).toBe('draft for the old requirement\n');
    expect(bytes(baseline.root, 'first.txt')).toBe(before['first.txt']);
    expect(ledger(store, a.group, tx => fragmentHistory(tx).map(fragment => fragment.id))).toEqual([authored.id]);
    expect(await publishContribution(store, workspace, b, intentFor(store, b), { ...payload, outcome: 'submit' }))
      .toMatchObject({ state: 'succeeded', result: { sealed: true, goalRevision: 1, conditionRevisions: { second: 1 } } });
    expect(store.view().sealedBatches).toMatchObject([{ producerAttemptId: b.attemptId, conditionRevisions: { second: 1 } }]);
  }, undefined, board => {
    board.goalPlan = { text: 'Scoped requirements.', revision: 1, conditions: [
      { id: 'first', text: 'First requirement.', memberNames: ['PrimaryEdit'], revision: 1 },
      { id: 'second', text: 'Second requirement.', memberNames: ['ParallelEdit'], revision: 1 },
    ] };
  });
}, timeout);

live('an unscoped native write can land both endpoints of a move while another actual path stays private', async () => {
  await mounted(['producer', 'consumer'], async fixture => {
    const { baseline, store, workspace, a, b } = fixture;
    const call = crypto.randomUUID();
    await beginOperation(store, workspace, a, call, null);
    renameSync(join(a.cwd!, 'other.txt'), join(a.cwd!, 'renamed.txt'));
    writeFileSync(join(a.cwd!, 'caller.ts'), 'export const renamed = true;\n');
    await waitForReleasedWriters(workspace, a.group);
    expect(await endOperation(store, workspace, a, call, true)).toMatchObject({ status: 'succeeded' });
    expect(await publishContribution(store, workspace, a, intentFor(store, a), { ...payload, paths: ['renamed.txt'] }))
      .toMatchObject({ state: 'succeeded', result: { paths: ['other.txt', 'renamed.txt'] } });
    for (const root of [baseline.root, b.cwd!]) {
      expect(existsSync(join(root, 'other.txt'))).toBe(false);
      expect(bytes(root, 'renamed.txt')).toBe(before['other.txt']);
      expect(existsSync(join(root, 'caller.ts'))).toBe(false);
    }
    expect(bytes(a.cwd!, 'caller.ts')).toBe('export const renamed = true;\n');
    expect(await publishContribution(store, workspace, a, intentFor(store, a), { ...payload, outcome: 'submit' }))
      .toMatchObject({ state: 'succeeded', result: { paths: ['caller.ts'], sealed: true } });
    expect(bytes(b.cwd!, 'caller.ts')).toBe('export const renamed = true;\n');
  });
}, timeout);

live('an eligible check failure leaves real bytes and the active author draft intact', async () => {
  const prior = checkRegistry.current;
  const registry = { 'physical-input-check': [process.execPath, '--no-env-file', '--eval', `
    let content;
    try { content = require('node:fs').readFileSync('first.txt', 'utf8'); }
    finally { process.chdir(${JSON.stringify(tmpdir())}); }
    process.exitCode = content === 'unverified change\\n' ? 9 : 8;
  `] };
  checkRegistry.current = registry;
  try {
    await mounted(['team', 'consumer'], async fixture => {
      const { baseline, store, workspace, lease, a } = fixture;
      store.mutate(board => {
        board.requiredChecks = [{ name: 'physical-input-check', definitionDigest: submissionCheckDefinition('physical-input-check')!.digest,
          scope: 'development', ticketId: a.id, ticketVersion: a.version }];
      }, lease);
      expect(await publishContribution(store, workspace, a, intentFor(store, a), payload))
        .toMatchObject({ state: 'aborted', result: { code: 'NO_CHANGES' } });
      const draft = await save(fixture, a, 'first.txt', 'unverified change\n');
      checkRegistry.current = undefined;
      expect(await publishContribution(store, workspace, a, intentFor(store, a), { ...payload, paths: ['second.txt'] }))
        .toMatchObject({ state: 'aborted', result: { code: 'NO_CHANGES' } });
      checkRegistry.current = registry;
      const intent = intentFor(store, a);
      const result = await publishContribution(store, workspace, a, intent, payload);
      expect(result).toMatchObject({ state: 'aborted', result: { code: 'CHECK_FAILED', reason: expect.stringContaining('status 9') } });
      expect(await publishContribution(store, workspace, a, intent, payload)).toEqual(result);
      expect(bytes(baseline.root, 'first.txt')).toBe(before['first.txt']);
      expect(bytes(a.cwd!, 'first.txt')).toBe('unverified change\n');
      expect(ledger(store, a.group, tx => fragmentHistory(tx).map(fragment => fragment.id))).toEqual([draft.id]);
      expect(planExecution(store.view(), a.id).active?.attemptId).toBe(a.attemptId);
    });
  } finally { checkRegistry.current = prior; }
}, timeout);

live('a same-key replay during selection cannot publish twice or claim a different payload', async () => {
  await mounted(['team', 'team'], async fixture => {
    const { baseline, store, workspace, a } = fixture;
    await save(fixture, a, 'first.txt', 'one executor\n');
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const snapshot = workspace.snapshot.bind(workspace);
    workspace.snapshot = async (...args) => {
      entered.resolve();
      await resume.promise;
      return snapshot(...args);
    };
    const intent = intentFor(store, a);
    const original = publishContribution(store, workspace, a, intent, payload);
    try {
      await Promise.race([entered.promise, original.then(receipt => {
        throw new Error(`Selection did not reach its preview: ${JSON.stringify(receipt.result)}`);
      })]);
      expect(await publishContribution(store, workspace, a, intent, payload)).toMatchObject({ state: 'pending' });
      expect(bytes(baseline.root, 'first.txt')).toBe(before['first.txt']);
      await expect(publishContribution(store, workspace, a, intent, { ...payload, summary: 'different' })).rejects.toThrow('KEY_REUSED');
      resume.resolve();
      const settled = await original;
      expect(settled.state).toBe('succeeded');
      const stamp = statSync(join(baseline.root, 'first.txt'), { bigint: true }).mtimeNs;
      expect(await publishContribution(store, workspace, a, intent, payload)).toEqual(settled);
      expect(statSync(join(baseline.root, 'first.txt'), { bigint: true }).mtimeNs).toBe(stamp);
      expect(bytes(baseline.root, 'first.txt')).toBe('one executor\n');
      expect(store.view().publications).toHaveLength(1);
    } finally { resume.resolve(); await original; }
  });
}, timeout);

live('same-key replay resumes failed and busy consumer sync without rewriting the verified worktree', async () => {
  await mounted(['producer', 'consumer'], async fixture => {
    const { baseline, store, workspace, lease, a, b } = fixture;
    const original = join(baseline.root, 'first.txt');
    const landed = 'landed before views synchronize\n';
    await save(fixture, a, 'first.txt', landed);
    workspace.notifyPublished = async () => { throw new Error('provider notification failed'); };
    const intent = intentFor(store, a);
    const final = { ...payload, outcome: 'submit' } satisfies PublicationPayload;
    const failed = await publishContribution(store, workspace, a, intent, final);
    expect(failed).toMatchObject({ state: 'succeeded', result: { disposition: 'published', paths: ['first.txt'],
      synchronization: { status: 'failed', code: 'SYNC_FAILED', reason: 'provider notification failed' } } });
    expect(store.receipt(intent, a.attemptId, intent.opKey)).toEqual(failed);
    expect(readFileSync(original, 'utf8')).toBe(landed);
    expect(bytes(b.cwd!, 'first.txt')).toBe(before['first.txt']);
    const stamp = statSync(original, { bigint: true }).mtimeNs;
    const publication = store.view().publications![0]!;
    expect(publication.diskReceipts[0]?.path).toBe('first.txt');
    expect(planExecution(store.view(), a.id).active).toBeUndefined();

    workspace.notifyPublished = undefined;
    const busy = await acquireBranchFence(store, workspace, b.group);
    let previous: string | undefined;
    try {
      previous = store.mutate(board => {
        const consumer = board.groups!.find(group => group.groupId === b.group)!;
        const before = consumer.syncedRev;
        consumer.syncedRev = publication.publishedRev;
        return before;
      }, lease);
      const waiting = await publishContribution(store, workspace, a, intent, final);
      expect(waiting).toMatchObject({ state: 'succeeded', result: { batchId: publication.batchId,
        synchronization: { status: 'pending', groups: [b.group] } } });
      expect(bytes(b.cwd!, 'first.txt')).toBe(before['first.txt']);
      expect(statSync(original, { bigint: true }).mtimeNs).toBe(stamp);
    } finally {
      if (previous !== undefined) {
        const restored = previous;
        store.mutate(board => { board.groups!.find(group => group.groupId === b.group)!.syncedRev = restored; }, lease);
      }
      busy.release();
    }

    const replay = await publishContribution(store, workspace, a, intent, final);
    expect(replay).toMatchObject({ state: 'succeeded', result: { batchId: publication.batchId,
      synchronization: { status: 'synchronized' } } });
    expect(store.receipt(intent, a.attemptId, intent.opKey)).toEqual(replay);
    expect(bytes(b.cwd!, 'first.txt')).toBe(landed);
    expect(statSync(original, { bigint: true }).mtimeNs).toBe(stamp);
    expect(store.view().publications).toEqual([publication]);
  });
}, timeout);

live('a delayed receipt remains bound to its original revision after another author lands a later batch', async () => {
  await mounted(['producer', 'consumer'], async fixture => {
    const { baseline, store, workspace, a, b } = fixture;
    await save(fixture, a, 'first.txt', before['first.txt'].replace('one=0', 'one=1'));
    await save(fixture, b, 'first.txt', before['first.txt'].replace('two=0', 'two=2'));
    const received = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
    let notifications = 0;
    workspace.notifyPublished = async () => { notifications++; received.resolve(); await reply.promise; };
    const final = { ...payload, outcome: 'submit' } satisfies PublicationPayload;
    const intent = intentFor(store, a);
    const first = publishContribution(store, workspace, a, intent, final);
    try {
      await Promise.race([received.promise, first.then(receipt => {
        throw new Error(`No verified publication wake: ${JSON.stringify(receipt.result)}`);
      })]);
      const firstRev = store.view().workspace!.head!;
      const replay = publishContribution(store, workspace, a, intent, final);
      workspace.notifyPublished = undefined;
      expect(await publishContribution(store, workspace, b, intentFor(store, b), payload))
        .toMatchObject({ state: 'succeeded', result: { previousRev: firstRev, paths: ['first.txt'] } });
      expect(store.view().workspace!.head).not.toBe(firstRev);
      expect(bytes(baseline.root, 'first.txt')).toBe('one=1; two=2; three=0\n');
      const original = store.read((_board, db) => revisionTree(db, baseline, firstRev).get('first.txt')!);
      expect(contributionObjects(baseline.root).read(original).toString()).toBe('one=1; two=0; three=0\n');
      reply.resolve();
      const receipt = await first;
      expect(receipt).toMatchObject({ state: 'succeeded', result: { publishedRev: firstRev, paths: ['first.txt'], sealed: true } });
      expect(await replay).toEqual(receipt);
      expect(await publishContribution(store, workspace, a, intent, final)).toEqual(receipt);
      expect(notifications).toBe(1);
      expect(store.view().publications).toHaveLength(2);
    } finally { reply.resolve(); await first; }
  });
}, timeout);

live('a held source fence blocks publication without damaging the original file', async () => {
  await mounted(['team', 'team'], async fixture => {
    const { baseline, store, workspace, a } = fixture;
    await save(fixture, a, 'first.txt', 'ready after release\n');
    const hold = await acquireBranchFence(store, workspace, a.group);
    try {
      expect(await publishContribution(store, workspace, a, intentFor(store, a), payload)).toMatchObject({ state: 'aborted', result: { code: 'BUSY' } });
      expect(bytes(baseline.root, 'first.txt')).toBe(before['first.txt']);
    } finally { hold.release(); }
    expect(await publishContribution(store, workspace, a, intentFor(store, a), payload)).toMatchObject({ state: 'succeeded' });
    expect(bytes(baseline.root, 'first.txt')).toBe('ready after release\n');
  });
}, timeout);

live('a real input change after preview is reconciled before any worktree write', async () => {
  await mounted(['team', 'consumer'], async fixture => {
    const { baseline, store, workspace, a } = fixture;
    const original = before['first.txt'];
    await save(fixture, a, 'first.txt', original.replace('three=0', 'three=2'));
    const snapshot = workspace.snapshot.bind(workspace);
    let injected = false;
    workspace.snapshot = async (...args) => {
      const result = await snapshot(...args);
      if (!injected) {
        injected = true;
        writeFileSync(join(baseline.root, 'first.txt'), original.replace('one=0', 'one=7'));
      }
      return result;
    };
    expect(await publishContribution(store, workspace, a, intentFor(store, a), payload)).toMatchObject({ state: 'succeeded' });
    expect(injected).toBe(true);
    expect(bytes(baseline.root, 'first.txt')).toBe('one=7; two=0; three=2\n');
    expect(store.read((board, db) => realInputs(db, board).map(step => Boolean(step.writebackId)))).toEqual([false, true]);
  });
}, timeout);

live('a disjoint input during final verification is composed without reapplying the handoff', async () => {
  await mounted(['team', 'consumer'], async fixture => {
    const { baseline, store, workspace, lease, a, b } = fixture;
    const shared = 'published once\n';
    const external = 'independent external edit\n';
    await save(fixture, a, 'first.txt', shared);
    const other = openWorkspaceStore(baseline.root, mode);
    const status = workspace.status.bind(workspace);
    let observed: { inputHead: string; appliedStamp: bigint } | undefined;
    try {
      workspace.status = async () => {
        if (!observed) {
          const plan = store.read((board, db) => {
            const pending = board.publicationPending;
            return pending && publicationPlan(db, lease.goalId, pending.batchId);
          });
          if (plan?.receipts.length === 1) {
            const appliedStamp = statSync(join(baseline.root, 'first.txt'), { bigint: true }).mtimeNs;
            writeFileSync(join(baseline.root, 'other.txt'), external);
            await reconcileRealInputs(other, { lease, paths: ['other.txt'] });
            const inputHead = other.view().workspace?.head;
            if (!inputHead) throw new Error('The independent store did not confirm a mainline revision.');
            observed = { inputHead, appliedStamp };
          }
        }
        return status();
      };
      const receipt = await publishContribution(store, workspace, a, intentFor(store, a), payload);
      if (!observed) throw new Error('No independent input was observed after the handoff write.');
      const { inputHead, appliedStamp } = observed;
      expect(receipt).toMatchObject({ state: 'succeeded', result: { previousRev: inputHead, paths: ['first.txt'] } });
      store.read((board, db) => {
        const landed = board.publications![0]!;
        expect(landed).toMatchObject({ previousRev: inputHead, diskReceipts: [{ path: 'first.txt' }] });
        expect(realIndexPaths(db, board, ['first.txt'])[0]).toMatchObject({
          path: 'first.txt', entry: landed.files[0]!.after, identity: landed.diskReceipts[0]!.afterIdentity,
        });
        const steps = realInputs(db, board);
        expect(steps.map(step => step.files.map(file => file.path))).toEqual([['other.txt'], ['first.txt']]);
        const original = publicationPlan(db, lease.goalId, landed.batchId).versionRefs!;
        expect(readVersionRefs(db, board)).toMatchObject({
          shared: { revision: landed.publishedRev, seq: original.shared.seq + 2 },
          real: { revision: landed.batchId, seq: original.real.seq + 2 },
        });
      });
      expect(statSync(join(baseline.root, 'first.txt'), { bigint: true }).mtimeNs).toBe(appliedStamp);
      for (const root of [baseline.root, a.cwd!, b.cwd!]) {
        expect(bytes(root, 'first.txt')).toBe(shared);
        expect(bytes(root, 'other.txt')).toBe(external);
      }
    } finally {
      workspace.status = status;
      other.close();
    }
  });
}, timeout);

live('a check required after issuance does not unverify the worktree effect or seal the report', async () => {
  await mounted(['producer', 'consumer'], async fixture => {
    const { baseline, store, workspace, lease, a, b } = fixture;
    const content = 'applied under the original check requirements\n';
    await save(fixture, a, 'first.txt', content);
    const monitor = coordinatorMonitor(store, lease, () => {});
    const status = workspace.status.bind(workspace);
    let added = false;
    workspace.status = async () => {
      if (!added && store.read((board, db) => {
        const pending = board.publicationPending;
        return pending && publicationPlan(db, lease.goalId, pending.batchId).receipts.length === 1;
      })) {
        added = true;
        store.mutate(board => {
          board.requiredChecks = [{ name: 'newly-required', scope: 'development', ticketId: a.id, awaitingDefinition: true }];
        }, lease);
      }
      return status();
    };
    const intent = intentFor(store, a);
    const report = { ...payload, outcome: 'submit' } satisfies PublicationPayload;
    const receipt = await publishContribution(store, workspace, a, intent, report);
    expect(receipt).toMatchObject({ state: 'succeeded', result: {
      disposition: 'published', worktreeApplied: true, sealed: false, checksSuperseded: true,
    } });
    for (const root of [baseline.root, a.cwd!, b.cwd!]) expect(bytes(root, 'first.txt')).toBe(content);
    const board = store.view();
    expect(planExecution(board, a.id).active?.attemptId).toBe(a.attemptId);
    const batch = board.sealedBatches![0]!;
    expect(batch).toMatchObject({ outcome: 'submit', sealed: false });
    const panel = store.read((board, db) => createSharedPanelData(board, db)(3)!.rows.find(row => row.title === batch.batchId));
    expect(panel?.status).toBe('已落盘');
    expect(panel?.preview?.()[0]?.text).toBe('提交未封存');
    expect(panel?.detail()).toContain('Submission did not seal the issuing attempt.');
    monitor(board);
    expect(store.view().supervision?.current?.evidence).toContain(`${a.id}: unsealed submission ${batch.batchId}`);
    expect(await publishContribution(store, workspace, a, intent, report)).toEqual(receipt);
    expect(store.view().publications).toHaveLength(1);
  });
}, timeout);

live('a reference ABA after the protected write does not seal the handoff or repeat the write', async () => {
  await mounted(['team', 'consumer'], async fixture => {
    const { baseline, store, workspace, lease, a, b } = fixture;
    await save(fixture, a, 'first.txt', 'already applied\n');
    const status = workspace.status.bind(workspace);
    let stamp: bigint | undefined;
    try {
      workspace.status = async () => {
        if (stamp === undefined && store.read((board, db) => {
          const pending = board.publicationPending;
          return pending && publicationPlan(db, lease.goalId, pending.batchId).receipts.length === 1;
        })) {
          stamp = statSync(join(baseline.root, 'first.txt'), { bigint: true }).mtimeNs;
          store.mutate((board, db) => cycleWorkspaceRefs(db, board, baseline), lease);
        }
        return status();
      };
      const intent = intentFor(store, a);
      const result = await publishContribution(store, workspace, a, intent, payload);
      if (stamp === undefined) throw new Error('The ABA fixture did not observe the protected write.');
      expect(result).toMatchObject({ state: 'pending', result: { disposition: 'recovery_required',
        items: [{ path: 'first.txt', state: 'receipted' }] } });
      expect(await publishContribution(store, workspace, a, intent, payload)).toEqual(result);
      await expect(publishContribution(store, workspace, a, intent, { ...payload, summary: 'Different after write' }))
        .rejects.toThrow('KEY_REUSED');
      store.read((board, db) => {
        const plan = publicationPlan(db, lease.goalId, board.publicationPending!.batchId);
        expect(board.publications).toBeUndefined();
        expect(realInputs(db, board)).toEqual([]);
        expect(readVersionRefs(db, board)).toMatchObject({
          shared: { revision: plan.expectedMain, seq: plan.versionRefs!.shared.seq + 2 },
          real: { revision: plan.realRev, seq: plan.versionRefs!.real.seq + 2 },
        });
      });
      expect(statSync(join(baseline.root, 'first.txt'), { bigint: true }).mtimeNs).toBe(stamp);
      expect(bytes(baseline.root, 'first.txt')).toBe('already applied\n');
      expect(bytes(b.cwd!, 'first.txt')).toBe(before['first.txt']);
    } finally { workspace.status = status; }
  });
}, timeout);

live('a conflicting path stays private while an independently selected path can land', async () => {
  await mounted(['winner', 'waiting'], async fixture => {
    const { baseline, store, workspace, a, b } = fixture;
    const winner = before['first.txt'].replace('one=0', 'one=1');
    const waiting = before['first.txt'].replace('one=0', 'one=2');
    await save(fixture, a, 'first.txt', winner);
    await save(fixture, b, 'first.txt', waiting);
    await save(fixture, b, 'second.txt', 'independent authored change\n');
    expect(await publishContribution(store, workspace, a, intentFor(store, a), payload)).toMatchObject({ state: 'succeeded' });
    const publishedRev = store.view().workspace!.head!;
    expect(await publishContribution(store, workspace, b, intentFor(store, b), { ...payload, paths: ['first.txt'] }))
      .toMatchObject({ state: 'aborted', result: { code: 'MERGE_CONFLICT', evidence: { paths: ['first.txt'] },
        conflicts: [{ targetRev: publishedRev, contributors: [
          { attemptId: b.attemptId, groupId: b.group, origin: 'draft', side: 'ours' },
          { attemptId: a.attemptId, groupId: a.group, origin: 'published', side: 'theirs', revision: publishedRev },
        ] }] } });
    expect(bytes(baseline.root, 'first.txt')).toBe(winner);
    expect(bytes(baseline.root, 'second.txt')).toBe(before['second.txt']);
    expect(await publishContribution(store, workspace, b, intentFor(store, b), { ...payload, paths: ['second.txt'] }))
      .toMatchObject({ state: 'succeeded', result: { paths: ['second.txt'] } });
    expect(bytes(baseline.root, 'first.txt')).toBe(winner);
    expect(bytes(baseline.root, 'second.txt')).toBe('independent authored change\n');
    expect(bytes(b.cwd!, 'first.txt')).toBe(waiting);
  });
}, timeout);

live('a lost source provider at the selection fence cannot change the real worktree', async () => {
  await mounted(['origin', 'bystander'], async fixture => {
    const { baseline, store, workspace, a } = fixture;
    await save(fixture, a, 'first.txt', 'private draft\n');
    const snapshot = workspace.snapshot.bind(workspace);
    workspace.snapshot = async (...args) => {
      const result = await snapshot(...args);
      workspace.status = async () => { throw new WorkspaceError('WORKSPACE_IO', 'provider connection closed'); };
      return result;
    };
    expect(await publishContribution(store, workspace, a, intentFor(store, a), payload)).toMatchObject({ state: 'aborted' });
    expect(bytes(baseline.root, 'first.txt')).toBe(before['first.txt']);
    expect(store.view().publications).toBeUndefined();
    expect(existsSync(join(baseline.repository.gitDir, 'omp-conductor-pending-publication'))).toBe(false);
  });
}, timeout);
