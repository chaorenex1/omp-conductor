import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { digest } from '../src/baseline/baseline-git.ts';
import { checkRegistry } from '../src/collaboration/check-registry.ts';
import { treeHash, type Fragment, type Tree } from '../src/collaboration/contribution-replay.ts';
import { runSubmissionChecks, submissionCheckDefinition } from '../src/collaboration/submission-check.ts';
import { assertPlanWorkSettled } from '../src/planning/group-checks.ts';
import { initializeVersionBaseline } from '../src/storage/version-store.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import type { Board } from '../src/planning/model.ts';
import { bindAttempt, closeAttempt, createPlanGroup, discardPlanGroup, logicalGroup, pausePlanGroup, settlePublishedAttempt, startAttempt } from '../src/planning/plan.ts';
import { advanceBranch } from '../src/workspace/branch-state.ts';
import { commitWindows, fragmentHistory, ledger, ledgerTransaction, recoverGroup, writeState } from '../src/workspace/checkpoints.ts';
import { isWorkspaceEntryFile } from '../src/workspace/workspace.ts';
import { beginExecution } from './execution-fixture.ts';
import { posixP2, rejectedOperation } from './p2-recovery-fixture.ts';
import { branch, initialize, publishedText, seedPublishedInput, startOwner, tracked } from './p2-restore-fixture.ts';

const lead = 'coordinator';
const baselineTree = digest('[]');
const path = 'src/contract.ts';
const evidence = ['Verified the actual contract.'];

function fixture() {
  const board: Board = { goal: 'Pagination', paused: false, closed: false, tickets: [], decisions: [],
    workspace: { goalId: 'paging', root: 'workspace', rootIdentity: 'repo', mode: 'isolated', protocol: 1, runEpoch: 1,
      goalRev: 0, coordinator: { session: lead, pid: process.pid }, coordinatorMember: 'PageLead', baselineId: baselineTree, head: baselineTree } };
  const group = createPlanGroup(board, 'backend', { memberNames: ['Author'] });
  const claim = beginExecution(board, { name: 'Author', parentSid: lead });
  const attempt = bindAttempt(board, startAttempt(board, claim, 'backend-cwd', 'backend-root'), 'author-session');
  return { board, group, attempt };
}

test('real launcher checks bind to the submitted tree, not an expert report or a changed definition', async () => {
  const { board, attempt } = fixture();
  const previous = checkRegistry.current;
  const command = [process.execPath, '--version'];
  const change = { path, mode: 0o100644, size: 3, object: digest('new') };
  const candidate: Tree = new Map([[path, change]]);
  checkRegistry.current = { validate: command };
  try {
    const definitionDigest = submissionCheckDefinition('validate')!.digest;
    const requirements = board.requiredChecks = [{ name: 'validate', definitionDigest, scope: 'development', ticketId: attempt.id }];
    expect(() => closeAttempt(board, attempt, 'submit', 'Claimed a pass in a report', evidence)).toThrow(/verified check evidence/);
    const candidateTree = treeHash(candidate);
    const checks = await runSubmissionChecks(requirements, process.cwd(), candidateTree);
    expect(checks).toEqual([{ name: 'validate', definitionDigest, candidateTree, outcome: 'passed' }]);
    board.sealedBatches = [{ batchId: 'verified-result', sourceGroup: attempt.group, previousRev: baselineTree, baseRev: baselineTree, treeRef: 'candidate',
      paths: [path], files: [{ path, before: null, after: change }], fragments: [], attemptIds: [attempt.attemptId], checks,
      outcome: 'submit', producerAttemptId: attempt.attemptId, ticketId: attempt.id, ticketVersion: attempt.version, receiptKey: 'result' }];
    expect(settlePublishedAttempt(board, attempt, 'Verified actual result', evidence, 'verified-result').history[0]).toMatchObject({
      state: 'sealed', batchId: 'verified-result',
    });
    checkRegistry.current = { validate: [...command, '--changed'] };
    await expect(runSubmissionChecks(requirements, process.cwd(), candidateTree)).rejects.toThrow(/differs from its bound definition/);
  } finally {
    checkRegistry.current = previous;
  }
});

test('group discard protects live attempts, checkpoint fences, and even generated unsealed drafts', () => {
  using db = new Database(':memory:');
  const { board, group, attempt } = fixture();
  initializeVersionBaseline(db, { tree: baselineTree, rootIdentity: board.workspace!.rootIdentity!,
    workingTree: { tree: baselineTree }, entries: [] }, board.workspace!.goalId);
  const discard = () => discardPlanGroup(board, group.groupId, group.planRev, 'Retire group', db);
  expect(discard).toThrow(/unsettled workspace work/);
  expect(() => assertPlanWorkSettled(board, db)).toThrow(/not settled/);

  const tx = ledgerTransaction(board, db, group.groupId);
  tx.state.fence = { token: 'active-checkpoint', epoch: tx.epoch, kind: 'checkpoint' };
  writeState(tx);
  closeAttempt(board, attempt, 'interrupt');
  expect(discard).toThrow(/unsettled workspace work/);
  delete tx.state.fence;
  writeState(tx);
  assertPlanWorkSettled(board, db);

  const change = { path, mode: 0o100644, size: 5, object: digest('draft'), fileId: 'contract-file', revision: '2' };
  const draft: Fragment = { id: 'draft', revision: 1, callId: 'save-draft', attemptId: attempt.attemptId, ticketId: attempt.id,
    member: attempt.member, specRev: attempt.version, seq: 2, files: [{ path, before: null, after: change }],
    prerequisites: [], status: 'generated' };
  commitWindows(tx, { id: 'b'.repeat(64), seq: 2, changes: [change], revisions: [{ path, revision: '2' }] },
    { fragments: [draft], results: new Map() });
  pausePlanGroup(board, group.groupId, group.planRev, true);
  pausePlanGroup(board, group.groupId, group.planRev, false);
  expect(discard).toThrow(/unsettled workspace work/);
  expect(fragmentHistory(tx)).toMatchObject([draft]);
  expect(group.state).toBe('active');

  tx.state.fence = { token: 'verified-rebase', epoch: tx.epoch, generation: group.mountGeneration, kind: 'advance' };
  advanceBranch(tx, baselineTree, { id: 'c'.repeat(64), seq: 3, changes: [], revisions: [] }, [], [], { superseded: [draft.id] });
  expect(fragmentHistory(tx)).toEqual([]);
  expect(discard().state).toBe('discarded');

  const empty = createPlanGroup(board, 'Empty');
  expect(discardPlanGroup(board, empty.groupId, empty.planRev, 'Never used', db).state).toBe('discarded');
});

const liveGroup = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' ||
  !(posixP2 || process.platform === 'win32' && process.arch === 'x64'));
liveGroup(
  'one group preparation admits independent waiters and rejects a retired root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-p1-group-admission-'));
    try {
      initialize(root);
      const store = openWorkspaceStore(root, 'local');
      try {
        store.start('Prepare one group for independent experts.');
        const owner = startOwner(store, root, 'group-admission');
        const { lease } = owner;
        const group = 'backend';
        store.mutate(board => {
          board.workspace!.coordinatorMember = owner.member;
          createPlanGroup(board, group, { memberNames: ['First', 'Second', 'Leaving', 'Reentering'] });
        }, lease);
        const provider = await owner.ensureProvider();
        const open = provider.openView.bind(provider);
        const release = provider.releaseRestoreView!.bind(provider);
        const status = provider.status.bind(provider);
        const opened = Promise.withResolvers<void>();
        const resumeOpen = Promise.withResolvers<void>();
        let opens = 0;
        let released = false;
        let postReleaseSamples = 0;
        provider.openView = async (...args) => {
          opens++;
          opened.resolve();
          await resumeOpen.promise;
          return open(...args);
        };
        provider.releaseRestoreView = async binding => { await release(binding); released = true; };
        provider.status = async () => { if (released) postReleaseSamples++; return status(); };
        const cancel = new AbortController();
        const abandon = new AbortController();
        const admit = (name: string, itemIndex: number, signal = abandon.signal) =>
          owner.prepareExpert({ name, member: `${owner.member}.${name}`, role: 'task', callId: 'same-mount', itemIndex, signal });
        const first = admit('First', 0), second = admit('Second', 1);
        const leaving = admit('Leaving', 2, AbortSignal.any([cancel.signal, abandon.signal]));
        const operations = [first, second, leaving];
        const settled = Promise.allSettled(operations);
        const joined = Promise.withResolvers<void>();
        const observeWaiters = () => {
          const waiters = store.view().preparations?.filter(row => row.group === group && row.callId === 'same-mount');
          if (waiters?.length === 3 && waiters.every(row => row.outstanding.includes('group-restore'))) joined.resolve();
        };
        const unwatch = store.watchSignals(observeWaiters);
        let completed = false;
        try {
          observeWaiters();
          const earlyExit = operations.map(operation => operation.then(() => { throw new Error('A route escaped the held open.'); }));
          await Promise.race([Promise.all([opened.promise, joined.promise]), ...earlyExit]);
          unwatch();
          expect(opens).toBe(1);
          cancel.abort();
          expect((await rejectedOperation(leaving)).message).toMatch(/cancelled/i);
          resumeOpen.resolve();
          const [a, b] = await Promise.all([first, second]);
          expect(opens).toBe(1);
          expect(postReleaseSamples).toBeLessThanOrEqual(2); // Native release observation plus at most one cohort admission sample.
          expect(a.route.cwd).toBe(b.route.cwd);
          expect(a.route.attempt.rootIdentity).toBe(b.route.attempt.rootIdentity);
          expect(a.route.attempt.attemptId).not.toBe(b.route.attempt.attemptId);
          a.revalidate();
          b.revalidate();

          const token = crypto.randomUUID();
          ledger(store, group, tx => {
            tx.state.fence = { kind: 'checkpoint', token, epoch: tx.epoch, generation: tx.group.mountGeneration };
            writeState(tx);
          }, lease);
          try {
            const blocked = await rejectedOperation(admit('Reentering', 3).then(grant => {
              grant.terminal(undefined, false);
            }));
            expect('code' in blocked && blocked.code).toBe('WORKSPACE_BUSY');
            expect(store.view().preparations?.find(row => row.member === `${owner.member}.Reentering`))
              .toMatchObject({ phase: 'settled', outstanding: [] });
          } finally {
            ledger(store, group, tx => {
              expect(tx.state.fence?.token).toBe(token);
              delete tx.state.fence;
              writeState(tx);
            }, lease);
          }

          const identity = a.route.attempt.rootIdentity!;
          store.mutate(board => { logicalGroup(board, group).view!.rootIdentity = 'retired'; }, lease);
          try {
            expect(() => a.revalidate()).toThrow(/no longer owns this workspace/);
            expect(() => b.revalidate()).toThrow(/no longer owns this workspace/);
          } finally { store.mutate(board => { logicalGroup(board, group).view!.rootIdentity = identity; }, lease); }
          completed = true;
        } finally {
          unwatch();
          if (!completed) abandon.abort();
          resumeOpen.resolve();
          for (const outcome of await settled) if (outcome.status === 'fulfilled') outcome.value.terminal(undefined, false);
          provider.openView = open;
          provider.releaseRestoreView = release;
          provider.status = status;
          await owner.drain({ getAsyncJobSnapshot: () => null } as unknown as ExtensionContext);
        }
      } finally { store.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 12_000);

liveGroup('cold groups share the sealed sparse input but confirm separate native checkpoints', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-p1-shared-mount-seed-'));
  try {
    initialize(root);
    const store = openWorkspaceStore(root, 'local');
    try {
      store.start('Mount two groups at the same shared version.');
      const owner = startOwner(store, root, 'cold-mounts');
      const { lease } = owner;
      seedPublishedInput(store, lease);
      store.mutate(board => { createPlanGroup(board, 'observer'); }, lease);
      const provider = await owner.ensureProvider();
      const install = provider.installRestoreView!.bind(provider);
      const both = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const seeds = new Map<string, string>();
      provider.installRestoreView = async (...args) => {
        const [group, , , entries] = args;
        if (!isWorkspaceEntryFile(entries)) throw new Error('A cold seed was not staged as a sparse input.');
        seeds.set(group, entries.path);
        if (seeds.size === 2) both.resolve();
        await proceed.promise;
        return install(...args);
      };
      const operations = [recoverGroup(store, provider, branch), recoverGroup(store, provider, 'observer')];
      const ready = Promise.all(operations);
      try {
        await Promise.race([both.promise, ready.then(() => { throw new Error('Both groups did not reach their own install.'); })]);
        expect(seeds.get(branch)).toBe(seeds.get('observer')!);
        proceed.resolve();
        const [first, second] = await ready;
        expect(first!.rootIdentity).not.toBe(second!.rootIdentity);
        for (const view of [first!, second!]) expect(readFileSync(join(view.cwd, tracked), 'utf8')).toBe(publishedText);
        const groups = store.view().groups!;
        expect(groups[0]?.checkpointId).toMatch(/^[a-f0-9]{64}$/);
        expect(groups[1]?.checkpointId).toMatch(/^[a-f0-9]{64}$/);
        expect(groups[0]?.checkpointId).not.toBe(groups[1]?.checkpointId);
      } finally {
        proceed.resolve();
        await Promise.allSettled(operations);
        provider.installRestoreView = install;
        await owner.drain({ getAsyncJobSnapshot: () => null } as unknown as ExtensionContext);
      }
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 12_000);
