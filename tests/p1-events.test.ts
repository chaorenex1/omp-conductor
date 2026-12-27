import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { ReadTool } from '@oh-my-pi/pi-coding-agent/tools/read';
import { AsyncJobManager } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { digest, directoryIdentity, git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { advanceBranch, revisionTree, saveRevision } from '../src/workspace/branch-state.ts';
import { commitWindows, fragmentHistory, getCall, ledger, ledgerTransaction, prepareWindows, recordCheckpoint, workspaceSaves, writeState,
  type OperationRecord } from '../src/workspace/checkpoints.ts';
import { collaborationBoard, coordinatorNotices, recordCollaborationInput, recordConflicts, recordPublication, recordSaves,
  retireCollaborationDrafts, saveCollaboration } from '../src/collaboration/collaboration.ts';
import { contributionObjects, type Fragment, type Tree } from '../src/collaboration/contribution-replay.ts';
import { mergeTrees } from '../src/collaboration/merge.ts';
import { assertAttemptDrained, beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { NativeJobAudit } from '../src/host/jobs.ts';
import { shellJobKey } from '../src/host/boundary.ts';
import { SharedExpert } from '../src/tools/expert.ts';
import { assertWriteObservation, beginReadObservation, recordReadObservation } from '../src/workspace/observations.ts';
import { bindAttempt, createPlanGroup, startAttempt, teamMemberName, type SharedAssignment } from '../src/planning/plan.ts';
import { reconcileRealInputs } from '../src/publication/external-input.ts';
import type { Publication } from '../src/publication/publication-state.ts';
import { workspaceBackend, type Workspace, type WorkspaceCheckpoint, type WorkspaceEntry, type WorkspaceStatus } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { beginExecution } from './execution-fixture.ts';

const roots: string[] = [];
const stores: WorkspaceStore[] = [];
const original = 'request = 0\nresponse = original\n';
const text = (value: number) => `request = ${value}\nresponse = original\n`;
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function open(root: string) {
  const store = openWorkspaceStore(root, 'isolated');
  stores.push(store);
  return store;
}

function trackedView(store: WorkspaceStore, attempt: SharedAssignment, root: string) {
  const backend = workspaceBackend;
  if (!backend) throw new Error('The execution fixture requires a supported workspace backend.');
  let live: WorkspaceCheckpoint = ledger(store, attempt.group, tx => tx.state.checkpoint!);
  const unsupported = async (): Promise<never> => { throw new Error('The execution fixture only observes an existing view.'); };
  const workspace: Workspace = {
    openView: unsupported,
    snapshot: unsupported,
    close: unsupported,
    async status(): Promise<WorkspaceStatus> {
      return { instance: 'execution-fixture', backend, pid: process.pid, epoch: attempt.runEpoch!,
        mountRoot: root, rootIdentity: attempt.rootIdentity!,
        views: { [attempt.group!]: { cwd: root, rootIdentity: attempt.rootIdentity!, generation: attempt.generation!,
          seq: live.seq, writableHandles: 0 } } };
    },
    async capture() { return live; },
    async checkpoint() { return live; },
    async inspect(_group, paths) {
      return paths.map(path => {
        const file = live.changes.find(file => file.path === path);
        return file ? { ...file, basename: path } : null;
      });
    },
  };
  return { workspace, changes: () => live.changes, capture(next: WorkspaceCheckpoint) { live = next; } };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-events-'));
  roots.push(root);
  git(root, ['init', '-b', 'fixture', '-q']).check();
  for (const path of ['api.txt', 'unrelated.txt', 'private-branch.txt']) writeFileSync(join(root, path), original);
  git(root, ['add', '--', 'api.txt', 'unrelated.txt', 'private-branch.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline']).check();
  const store = open(root);
  store.start('Trace scoped collaborative changes');
  const lease = store.claimCoordinator('events-fixture');
  const baseline = prepareBaseline(root);
  const objects = contributionObjects(root);
  store.setBaseline(baseline, lease);
  const [author, teammate, consumer, reader, other] = store.mutate(board => {
    board.workspace!.coordinatorMember = 'EventsLead';
    createPlanGroup(board, 'source', { memberNames: ['Author', 'Teammate'] });
    createPlanGroup(board, 'consumer', { memberNames: ['ConsumeApi'] });
    createPlanGroup(board, 'reader', { memberNames: ['ReadNotes'] });
    createPlanGroup(board, 'other', { memberNames: ['UpdateNotes'] });
    const bind = (name: string) => {
      const claim = beginExecution(board, { name, parentSid: lease.session });
      return bindAttempt(board, startAttempt(board, claim, root, baseline.rootIdentity), `session-${name}`);
    };
    return [bind('Author'), bind('Teammate'), bind('ConsumeApi'), bind('ReadNotes'), bind('UpdateNotes')] as const;
  }, lease);
  function entry(path: string, contents: string, seq: number): WorkspaceEntry {
    const bytes = Buffer.from(contents);
    return { path, mode: 0o100644, size: bytes.length, object: objects.write(bytes), fileId: path === 'api.txt' ? '10' : '11', revision: String(seq) };
  }
  function point(group: string, seq: number, changes: WorkspaceEntry[]): WorkspaceCheckpoint {
    return { id: digest(JSON.stringify([group, seq, changes])), seq, changes, revisions: changes.map(({ path, revision }) => ({ path, revision })) };
  }
  for (const group of ['source', 'consumer', 'reader', 'other']) ledger(store, group, tx => {
    recordCheckpoint(tx, point(group, 0, [entry('api.txt', original, 0), entry('private-branch.txt', original, 0)]), false, []);
  });
  function save(attempt: typeof author, callId: string, changes: [string, string][], abort = false): Fragment[] {
    return ledger(store, attempt.group, tx => {
      const previous = tx.state.checkpoint!;
      const seq = previous.seq + 1;
      const overlay = new Map(previous.changes.map(entry => [entry.path, entry]));
      for (const [path, content] of changes) overlay.set(path, entry(path, content, seq));
      const next = point(attempt.group, seq, [...overlay.values()]);
      const operation: OperationRecord = { attempt, callId, paths: changes.map(([path]) => path),
        start: { id: previous.id, seq: previous.seq },
        phase: 'terminal', terminalSeq: seq, success: true };
      const finished = prepareWindows(tx.key, baseline, previous, fragmentHistory(tx), next, [operation]);
      commitWindows(tx, next, finished);
      if (abort) throw new Error('fixture rollback');
      return finished.fragments;
    });
  }
  function notices(attempt: typeof author) { return collaborationBoard(store, { attempt, cursor: 0 }).items; }
  return { store, lease, author, teammate, consumer, reader, other, root, baseline, objects, entry, point, save, notices };
}

test('checkpoint and same-call evidence commit together without generating peer inbox records', () => {
  const { store, author, teammate, consumer, reader, other, root, save, notices } = fixture();
  const { nextCursor } = coordinatorNotices(store);
  expect(() => save(author, 'rolled-back', [['api.txt', text(8)]], true)).toThrow('fixture rollback');
  expect(store.read((board, db) => workspaceSaves(db, board.workspace!.goalId, 0))).toEqual([]);
  expect(notices(teammate)).toEqual([]);
  save(consumer, 'consumer-first', [['api.txt', text(3)]]);
  save(author, 'producer-save', [['api.txt', text(1)], ['private-branch.txt', 'source-only draft\n']]);
  const current = saveCollaboration(store, author, 'producer-save');
  expect(current.map(event => [event.kind, event.paths, event.callId])).toEqual([
    ['saved', ['api.txt'], 'producer-save'], ['saved', ['private-branch.txt'], 'producer-save'],
  ]);
  expect(saveCollaboration(store, author, 'rolled-back')).toEqual([]);
  expect(coordinatorNotices(store, nextCursor).items).toEqual([]);
  expect(notices(consumer).map(event => event.kind)).toEqual(['saved']);
  expect(notices(reader)).toEqual([]);
  expect(notices(other)).toEqual([]);
  const teammateBefore = notices(teammate);
  const snapshot = store.view().groups;
  const resumed = open(root);
  const reopened = collaborationBoard(resumed, { attempt: teammate, limit: 1 });
  expect(reopened.items[0]).toEqual(teammateBefore[0]);
  expect(collaborationBoard(resumed, { attempt: teammate, limit: 1 })).toEqual(reopened);
  expect(resumed.view().groups).toEqual(snapshot);
  expect(() => collaborationBoard(resumed, { attempt: reader, groupId: author.group })).toThrow(/another branch/);
  store.mutate(recordSaves);
  expect(notices(teammate)).toEqual(teammateBefore);
  save(author, 'continue-api', [['api.txt', text(2)]]);
  save(author, 'revert-api', [['api.txt', original]]);
  expect(saveCollaboration(store, author, 'revert-api').map(event => event.kind)).toEqual(['reverted']);
  expect(notices(consumer).map(event => event.kind)).toEqual(['saved']);
});

for (const [name, opaque, promoted] of [
  ['extra_native_tool', false, false], ['read', true, false], ['eval', false, false], ['eval', false, true],
] as const)
test(`a native tool holds its actual mount changes until its own jobs drain: ${promoted ? 'promoted eval' : name}`, async () => {
  const { store, author, root, entry, point } = fixture();
  const view = trackedView(store, author, root);
  const manager = new AsyncJobManager({});
  const audit = new NativeJobAudit(manager, author.member);
  const ctx = { cwd: root, agent: { kind: 'sub', depth: 2, id: author.member, parentId: 'EventsLead', name: author.role },
    sessionManager: { getSessionId: () => author.sid }, setInterval, clearTimer: clearInterval } as unknown as ExtensionContext;
  const expert = new SharedExpert(store, view.workspace, author, ctx, directoryIdentity(root), audit);
  const write = Promise.withResolvers<void>();
  const resumeCell = Promise.withResolvers<void>();
  const unrelated = Promise.withResolvers<string>();
  let ownId = '';
  let cellId: string | undefined;
  const save = async () => {
    await write.promise;
    view.capture(point(author.group, 1, [...view.changes(), { ...entry('new-caller.txt', 'actual tool output\n', 1), fileId: '19' }]));
    return 'saved';
  };
  try {
    const { nextCursor } = coordinatorNotices(store);
    const result = await expert.execute(name, root, async callId => {
      manager.register('task', 'Unrelated call', () => unrelated.promise,
        { ownerId: author.member, toolCallId: 'unrelated-call' });
      if (promoted) {
        cellId = manager.register('eval', 'Promoted eval', async () => {
          await resumeCell.promise;
          await expert.executeDelegated(callId, 'bash', root, async nestedId => {
            const shell = manager.register('bash', 'Foreground bridge command', async () => 'launched',
              { ownerId: author.member, toolCallId: nestedId, foreground: true });
            const parent = manager.getJob(shell)!;
            ownId = manager.register('bash', 'Delayed writer', save,
              { ownerId: author.member, origin: 'shellChild', toolCallId: shellJobKey(parent.id, parent.generation) });
            await parent.promise;
            return { content: [], details: { backgroundJobs: [{ id: ownId, label: 'Delayed writer' }] } };
          }, ['nested-shell', { command: 'node delayed-writer.js &' }]);
          expect(ledger(store, author.group, tx => getCall(tx, author.attemptId, callId)?.job?.ids)).toContain(ownId);
          return 'cell complete';
        }, { ownerId: author.member, toolCallId: callId, foreground: true });
        manager.backgroundJob(cellId);
        return { content: [], details: { async: { state: 'running', jobId: cellId, type: 'eval' } } };
      }
      if (name === 'eval') {
        const id = manager.register('eval', 'Foreground eval', async () => 'cell complete',
          { ownerId: author.member, toolCallId: callId, foreground: true });
        const parent = manager.getJob(id)!;
        ownId = manager.register('bash', 'Delayed writer', save,
          { ownerId: author.member, origin: 'shellChild', toolCallId: shellJobKey(parent.id, parent.generation) });
        await parent.promise;
        return { content: [], details: { backgroundJobs: [{ id: ownId, label: 'Delayed writer' }] } };
      }
      return expert.executeDelegated(callId, 'native_bridge_writer', root, async nestedId => {
        ownId = manager.register('extension', 'Create actual caller', save, { ownerId: author.member, toolCallId: nestedId });
        return { content: [{ type: 'text', text: 'Native output' }], details: {} };
      }, ['nested-call', {}]);
    }, ['extra-call', {}], undefined, opaque);
    expect(result.details).toMatchObject({ workspaceOperation: { status: 'pending' } });
    expect(() => assertAttemptDrained(store, author)).toThrow('WRITERS_PENDING');
    expect(saveCollaboration(store, author, 'extra-call')).toEqual([]);

    const cell = cellId ? manager.getJob(cellId)! : undefined;
    if (cell) {
      resumeCell.resolve();
      await cell.promise;
      await expert.reconcile();
      expect(() => assertAttemptDrained(store, author)).toThrow('WRITERS_PENDING');
    }
    const job = manager.getJob(ownId)!;
    // Some native runners publish the process exit time before their wrapper reports final status.
    job.endTime = Date.now();
    audit.refresh();
    write.resolve();
    await job.promise;
    await expert.drained();
    const jobs = cell ? [cell, job] : [job];
    expect(ledger(store, author.group, tx => getCall(tx, author.attemptId, 'extra-call')?.job)).toMatchObject({
      ids: jobs.map(row => row.id), generations: Object.fromEntries(jobs.map(row => [row.id, row.generation])),
      terminal: jobs.map(row => ({ id: row.id, status: 'completed' })),
    });
    const events = saveCollaboration(store, author, 'extra-call');
    expect(events).toEqual([expect.objectContaining({ kind: 'saved', paths: ['new-caller.txt'],
      contributors: [expect.objectContaining({ attemptId: author.attemptId, member: 'Author' })] })]);
    expect(coordinatorNotices(store, nextCursor).items).toEqual([]);
  } finally {
    write.resolve();
    resumeCell.resolve();
    unrelated.resolve('done');
    await manager.dispose();
    await expert.shutdown();
  }
});

test('nested native observation and mutation stay within the enclosing author window', async () => {
  const { store, author, root, entry, point } = fixture();
  const view = trackedView(store, author, root);
  const nested = (sid: string) => new SharedExpert(store, view.workspace, author, {
    sessionManager: { getSessionId: () => sid },
  } as unknown as ExtensionContext, directoryIdentity(root));
  const first = nested('first-nested-session'), second = nested('second-nested-session');
  const reader = new ReadTool({ cwd: root, settings: Settings.isolated(), hasUI: false,
    getSessionFile: () => null, getSessionSpawns: () => '*' });
  const read = () => reader.execute('same-native-id', { path: 'api.txt' });
  const change = { path: 'api.txt', content: text(7) };
  const execute = async () => {
    writeFileSync(join(root, change.path), change.content);
    view.capture(point(author.group, 1, view.changes().map(file => file.path === change.path ? entry(file.path, change.content, 1) : file)));
    return { content: [], details: {} };
  };

  await expect(first.executeDelegated('outer-task', 'read', root, read, ['same-native-id', { path: 'api.txt' }]))
    .rejects.toThrow('enclosing native operation');
  await beginOperation(store, view.workspace, author, 'outer-task', null);
  const observed = await first.executeDelegated('outer-task', 'read', root, read, ['same-native-id', { path: 'api.txt' }]);
  expect(observed.isError).toBeFalsy();
  await expect(second.executeDelegated('outer-task', 'write', root, execute, ['save', change])).rejects.toThrow('READ_REQUIRED');
  await expect(first.executeDelegated('outer-task', 'handoff', root, execute, ['report', {}])).rejects.toThrow('project tools');
  await first.executeDelegated('outer-task', 'write', root, execute, ['save', change]);
  const result = await endOperation(store, view.workspace, author, 'outer-task', true);
  expect(result.changes).toEqual([expect.objectContaining({ attemptId: author.attemptId, callId: 'outer-task',
    files: [expect.objectContaining({ path: 'api.txt' })] })]);
  await expect(first.executeDelegated('outer-task', 'write', root, execute, ['late-save', change])).rejects.toThrow('enclosing native operation');
});

test('concurrent sibling saves wait for a missing parent checkpoint but not an existing parent', async () => {
  const { store, root, author, teammate, entry, point } = fixture();
  const peer = open(root);
  const view = trackedView(store, author, root);
  const workspace = view.workspace;
  const directory: WorkspaceEntry = { path: 'new', mode: 0o040000, size: 0, object: null, fileId: '21', revision: '1' };
  const a = { ...entry('new/a.ts', 'first author', 2), fileId: '22' };
  const b = { ...entry('new/b.ts', 'second author', 3), fileId: '23' };
  const c = { ...entry('new/c.ts', 'first author again', 4), fileId: '24' };
  await beginOperation(store, workspace, author, 'create-a', [a.path]);
  view.capture(point(author.group, 2, [...view.changes(), directory, a]));
  const waiting = new AbortController();
  let entered = false;
  const second = beginOperation(peer, workspace, teammate, 'create-b', [b.path], waiting.signal).then(() => { entered = true; });
  try {
    const turn = Promise.withResolvers<void>();
    setImmediate(turn.resolve);
    await Promise.race([second, turn.promise]);
    expect(entered).toBe(false);
    expect((await endOperation(store, workspace, author, 'create-a', true)).status).toBe('succeeded');
    await second;

    // The same parent has now been checkpointed, so disjoint child writes can overlap.
    await beginOperation(store, workspace, author, 'create-c', [c.path], AbortSignal.timeout(1_000));
    view.capture(point(author.group, 4, [...view.changes(), b, c]));
    await endOperation(peer, workspace, teammate, 'create-b', true);
    await endOperation(store, workspace, author, 'create-c', true);
    expect(ledger(store, author.group, tx => fragmentHistory(tx).map(fragment => ({
      author: fragment.attemptId, status: fragment.status, paths: fragment.files.map(file => file.path),
    })))).toEqual([
      { author: author.attemptId, status: 'eligible', paths: ['new', a.path] },
      { author: teammate.attemptId, status: 'eligible', paths: [b.path] },
      { author: author.attemptId, status: 'eligible', paths: [c.path] },
    ]);
  } finally {
    waiting.abort();
    await second.catch(() => {});
  }
});

test('stale writes and actual publication conflicts retain separate provenance across reopen', () => {
  const { store, author, teammate, consumer, other, root, baseline, entry, objects, save, notices } = fixture();
  const baseRev = store.view().workspace!.head!;
  const [a] = save(author, 'a-first', [['api.txt', text(1)]]);
  const [b] = save(teammate, 'b-continuation', [['api.txt', text(2)]]);
  const [c] = save(consumer, 'consumer-local', [['api.txt', text(3)]]);
  const tree = (content: string, seq: number): Tree => new Map([['api.txt', entry('api.txt', content, seq)]]);
  const base = tree(original, 0), theirs = tree(text(2), 2);
  const compared = mergeTrees(base, tree(text(3), 1), theirs, objects, { ours: [c!], theirs: [a!, b!] });
  expect(compared.conflicts).toHaveLength(1);
  const raw = compared.conflicts[0]!;
  expect(raw.contributors.filter(source => source.side === 'theirs').map(source => source.attemptId)).toEqual([author.attemptId, teammate.attemptId]);
  const error = Object.assign(new Error('The observed version no longer matches.'), { evidence: { conflicts: [{ ...raw,
    contributors: raw.contributors.filter(source => source.side === 'theirs') }] } });
  const [local] = saveCollaboration(store, author, 'stale-native-edit', error);
  expect(local).toMatchObject({ callId: 'stale-native-edit', kind: 'stale-write', contributors: [
    { attemptId: author.attemptId }, { attemptId: teammate.attemptId },
  ] });
  expect(saveCollaboration(store, author, 'stale-native-edit', error)).toEqual([local]);

  const publishedRev = 'p1-events-batch-one';
  const publication: Publication = { batchId: 'batch-one', previousRev: baseRev, publishedRev,
    sourceGroup: author.group, paths: ['api.txt'], attemptIds: [author.attemptId, teammate.attemptId], treeRef: publishedRev,
    files: [{ path: 'api.txt', before: base.get('api.txt')!, after: theirs.get('api.txt')! }], fragments: [a!, b!], diskReceipts: [] };
  const publish = () => store.mutate((board, db) => {
    const tx = ledgerTransaction(board, db, author.group);
    if (tx.group.head !== publishedRev) {
      const target = revisionTree(db, baseline, baseRev);
      target.set('api.txt', theirs.get('api.txt')!);
      saveRevision(db, baseline, publishedRev, target);
      board.workspace!.head = publishedRev;
      tx.state.fence = { kind: 'advance', token: 'fixture-publish', epoch: tx.epoch, generation: tx.group.mountGeneration };
      advanceBranch(tx, publishedRev, tx.state.checkpoint, [], []);
    }
    board.publications ??= [publication];
    return recordPublication(board, db, publication);
  });
  publish();
  publish();
  expect(notices(author).filter(item => item.kind === 'published')).toHaveLength(1);
  expect(notices(consumer).filter(item => item.kind === 'published')).toEqual([]);
  expect(notices(other)).toEqual([]);

  const workRev = store.view().groups!.find(group => group.groupId === consumer.group)!.workRev;
  const input = { baseRev, targetRev: publishedRev, workRev, groupId: consumer.group, operation: 'publication' as const,
    attempt: consumer, conflicts: [raw] };
  const { nextCursor } = coordinatorNotices(store);
  const [comparison] = store.mutate((board, db) => recordConflicts(board, db, input));
  store.mutate((board, db) => recordConflicts(board, db, input));
  expect(comparison).toMatchObject({ baseRev, targetRev: publishedRev, workRev, paths: ['api.txt'],
    oursRef: { object: raw.ours!.object }, theirsRef: { object: raw.theirs!.object }, coordinates: raw.coordinates,
    contributors: [
      { attemptId: consumer.attemptId, origin: 'draft' },
      { attemptId: author.attemptId, origin: 'published', executionId: author.id },
      { attemptId: teammate.attemptId, origin: 'published', executionId: teammate.id },
    ] });
  const page = collaborationBoard(store, { attempt: consumer, view: 'conflicts' });
  expect(page.items.map(({ conflict }) => conflict?.targetRev)).toEqual([publishedRev]);
  expect(collaborationBoard(open(root), { attempt: consumer, view: 'conflicts' })).toEqual(page);
  expect(coordinatorNotices(store, nextCursor).items.map(event => event.eventId)).toEqual(page.items.map(event => event.eventId));
  expect(collaborationBoard(store, { attempt: author, view: 'conflicts' }).items.map(item => item.kind)).toEqual(['stale-write']);
  expect(saveCollaboration(store, consumer, 'unrelated-native-call')).toEqual([]);
});

test('rejected team writes attribute the author and allow accepting the current bytes without another write', async () => {
  const { store, root, baseline, author, teammate, entry, save, notices } = fixture();
  const path = 'api.txt';
  let liveFile = entry(path, original, 0);
  const workspace = {
    async status() {
      const { workspace, groups } = store.view();
      return { backend: workspaceBackend!, pid: process.pid, mountRoot: root, rootIdentity: baseline.rootIdentity, epoch: workspace!.runEpoch,
        instance: 'observed-publication', views: { [author.group]: { ...groups!.find(group => group.groupId === author.group)!.view!,
          seq: Number(liveFile.revision), writableHandles: 0 } } };
    },
    async inspect(_group, paths) { return paths.map(path => path === liveFile.path ? { ...liveFile, basename: path } : null); },
  } satisfies Pick<Workspace, 'status' | 'inspect'>;
  const reader = new ReadTool({ cwd: root, settings: Settings.isolated(), hasUI: false, getSessionFile: () => null, getSessionSpawns: () => '*' });
  const observed = await beginReadObservation(store, workspace, teammate, 'observed', 'read', { path }, [path]);
  await recordReadObservation(store, workspace, teammate, observed, await reader.execute('observed', { path }));

  const [published] = save(author, 'published-save', [[path, text(1)]]);
  liveFile = entry(path, text(1), 1);
  writeFileSync(join(root, path), text(1));
  store.mutate((board, db) => {
    const previousRev = board.workspace!.head!;
    const tx = ledgerTransaction(board, db, author.group);
    const target = revisionTree(db, baseline, previousRev);
    target.set(path, liveFile);
    const publishedRev = 'verified-author-batch';
    saveRevision(db, baseline, publishedRev, target);
    board.workspace!.head = publishedRev;
    tx.state.fence = { kind: 'advance', token: 'fixture-publish', epoch: tx.epoch, generation: tx.group.mountGeneration };
    advanceBranch(tx, publishedRev, tx.state.checkpoint, [], []);
    delete tx.state.fence;
    writeState(tx);
    (board.publications ??= []).push({ batchId: publishedRev, previousRev, publishedRev, sourceGroup: author.group,
      paths: [path], attemptIds: [author.attemptId], treeRef: publishedRev, files: published!.files, fragments: [published!], diskReceipts: [] });
  });

  const edit = await assertWriteObservation(store, workspace, teammate, 'edit',
    { path, old_string: 'request = 0', new_string: 'request = 2' }, [path], 'replace').catch((error: unknown) => error);
  const overwrite = await assertWriteObservation(store, workspace, teammate, 'write', { path, content: original }, [path]).catch((error: unknown) => error);
  for (const [call, error] of [['stale-edit', edit], ['stale-overwrite', overwrite]] as const) {
    expect(error).toMatchObject({ code: 'STALE_WRITE', evidence: { conflicts: [{ path,
      contributors: [{ changeId: published!.id, member: author.member, side: 'theirs' }] }] } });
    const [notice] = saveCollaboration(store, teammate, call, error);
    expect(notice).toMatchObject({ callId: call, kind: 'stale-write', paths: [path],
      contributors: [{ member: teamMemberName(author.member), origin: 'published', revision: 'verified-author-batch' }] });
  }
  expect(notices(author).filter(item => item.kind === 'conflict')).toEqual([]);
  const fresh = await beginReadObservation(store, workspace, teammate, 'reread-and-accept', 'read', { path }, [path]);
  await recordReadObservation(store, workspace, teammate, fresh, await reader.execute('reread-and-accept', { path }));
  expect(await Bun.file(join(root, path)).text()).toBe(text(1));
});

test('a stale overwrite of a verified external change requires rereading, not team arbitration', async () => {
  const { store, lease, root, baseline, author, entry, point, notices } = fixture();
  const path = 'api.txt';
  let live = entry(path, original, 0);
  const workspace = {
    async status() {
      const { workspace, groups } = store.view();
      return { backend: workspaceBackend!, pid: process.pid, mountRoot: root, rootIdentity: baseline.rootIdentity, epoch: workspace!.runEpoch,
        instance: 'observed-external', views: { [author.group]: { ...groups!.find(group => group.groupId === author.group)!.view!,
          seq: Number(live.revision), writableHandles: 0 } } };
    },
    async inspect(_group, paths) { return paths.map(name => name === path ? { ...live, basename: path } : null); },
  } satisfies Pick<Workspace, 'status' | 'inspect'>;
  const reader = new ReadTool({ cwd: root, settings: Settings.isolated(), hasUI: false, getSessionFile: () => null, getSessionSpawns: () => '*' });
  async function read(call: string) {
    const observed = await beginReadObservation(store, workspace, author, call, 'read', { path }, [path]);
    await recordReadObservation(store, workspace, author, observed, await reader.execute(call, { path }));
  }

  await read('before-external-write');
  writeFileSync(join(root, path), text(9));
  reconcileRealInputs(store, { lease, paths: [path] });
  const latest = store.view();
  const external = latest.externalInputs!.at(-1)!;
  live = entry(path, text(9), 1);
  expect(external.files[0]!.after!.fileId).not.toBe(live.fileId);
  ledger(store, author.group, tx => {
    tx.state.fence = { kind: 'advance', token: 'applied-external', epoch: tx.epoch, generation: tx.group.mountGeneration };
    advanceBranch(tx, external.revision, point(author.group, 1, [live]), [], []);
    delete tx.state.fence;
    writeState(tx);
  }, lease);

  const stale = await assertWriteObservation(store, workspace, author, 'write', { path, content: original }, [path])
    .catch((error: unknown) => error);
  expect(stale).toMatchObject({ code: 'STALE_WRITE', message: expect.stringContaining('Read the current file'),
    evidence: { conflicts: [{ path, contributors: [{ side: 'theirs', changeId: external.revision, attemptId: null }] }] } });
  expect(saveCollaboration(store, author, 'rejected-obsolete-overwrite', stale)).toMatchObject([{
    kind: 'stale-write', paths: [path], conflict: { external: true, externalRevisions: [external.revision], contributors: [] },
  }]);
  expect(notices(author).filter(notice => notice.kind === 'conflict')).toEqual([]);

  await read('after-external-write');
  await assertWriteObservation(store, workspace, author, 'write', { path, content: text(9) }, [path]);
  expect(await Bun.file(join(root, path)).text()).toBe(text(9));
});

test('retiring a draft records its disposition only in the originating branch and coordinator stream', () => {
  const { store, author, teammate, consumer, reader, entry, point, save, notices } = fixture();
  const [removed] = save(author, 'retiring-draft', [['api.txt', text(1)]]);
  save(teammate, 'retained-draft', [['private-branch.txt', text(3)]]);
  const { nextCursor } = coordinatorNotices(store);
  ledger(store, author.group, tx => {
    const previous = tx.state.checkpoint!;
    const next = point(author.group, previous.seq + 1, previous.changes.map(file => file.path === 'api.txt'
      ? entry(file.path, original, previous.seq + 1) : file));
    tx.state.fence = { kind: 'advance', token: 'fixture-cancel', epoch: tx.epoch, generation: tx.group.mountGeneration };
    advanceBranch(tx, tx.group.head, next, fragmentHistory(tx).filter(fragment => fragment.id !== removed!.id), []);
    retireCollaborationDrafts(tx.board, tx.db, { groupId: author.group, changeIds: [removed!.id], key: 'cancel-first',
      targetRev: tx.group.head, summary: 'A cancelled duty has no remaining draft.' });
  });
  const [notice] = coordinatorNotices(store, nextCursor).items;
  expect(notice).toMatchObject({ kind: 'outdated', groupId: author.group, summary: 'A cancelled duty has no remaining draft.' });
  expect(notices(teammate).find(event => event.eventId === notice!.eventId)).toEqual(notice);
  expect(notices(consumer)).toEqual([]);
  expect(notices(reader)).toEqual([]);
});

test('on-demand event pages are bounded and repeatable without hiding durable state changes', () => {
  const { store, author, teammate, other, save } = fixture();
  save(author, 'save-1', [['api.txt', text(1)]]);
  save(author, 'save-2', [['api.txt', text(2)]]);
  store.mutate((board, db) => {
    for (let i = 0; i < 51; i++) recordCollaborationInput(board, db, {
      kind: i % 2 ? 'ready' : 'outdated', groupId: author.group, key: `input-${i}`, summary: `Input transition ${i}.`,
    });
  });
  const full = collaborationBoard(store, { attempt: teammate, cursor: 0, limit: 100 });
  expect(full.items).toHaveLength(50);
  const personal = collaborationBoard(store, { attempt: teammate });
  expect(personal.items[0]?.kind).toBe('saved');
  expect(personal.items[0]?.earlier).toEqual([full.items[0]?.eventId]);
  expect(personal.items.slice(1).map(item => item.eventId)).toEqual(full.items.slice(2).map(item => item.eventId));
  const rest = collaborationBoard(store, { attempt: teammate, cursor: full.nextCursor });
  expect(rest.items.map(item => item.summary)).toEqual(['Input transition 48.', 'Input transition 49.', 'Input transition 50.']);
  expect(collaborationBoard(store, { attempt: teammate, cursor: full.nextCursor })).toEqual(rest);
  expect(collaborationBoard(store, { attempt: teammate, cursor: 0 })).toEqual(full);
  expect(collaborationBoard(store, { attempt: other })).toEqual({ items: [], nextCursor: 0 });
});
