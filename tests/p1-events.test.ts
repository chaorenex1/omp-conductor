import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { ReadTool } from '@oh-my-pi/pi-coding-agent/tools/read';
import { digest, git } from '../src/baseline-git.ts';
import { prepareBaseline } from '../src/baseline.ts';
import { advanceBranch, revisionTree, saveRevision } from '../src/branch-state.ts';
import { commitWindows, fragmentHistory, ledger, ledgerTransaction, prepareWindows, recordCheckpoint, workspaceSaves,
  type OperationRecord } from '../src/checkpoints.ts';
import { ackCollaboration, collaborationBoard, collaborationDisputes, recordCollaborationInput, recordCollaborationReads,
  recordDisputes, recordPublication, recordSaves, recordSync, retireCollaborationDrafts, saveCollaboration, toolInbox } from '../src/collaboration.ts';
import { contributionObjects, describeDelta, type FileDelta, type Fragment, type Tree } from '../src/contribution-replay.ts';
import { mergeTrees, type MergeConflict } from '../src/merge.ts';
import { assertWriteObservation, beginReadObservation, recordReadObservation } from '../src/observations.ts';
import { bindAttempt, createPlanGroup, createPlanTicket, reservePlan, startAttempt, type SharedAssignment } from '../src/plan.ts';
import type { Publication } from '../src/publication-state.ts';
import { ntfsProtection } from '../src/worktree-capabilities.ts';
import { workspaceBackend, type Workspace, type WorkspaceCheckpoint, type WorkspaceEntry } from '../src/workspace.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/workspace-store.ts';

const roots: string[] = [];
const stores: WorkspaceStore[] = [];
const original = 'request = 0\nresponse = original\n';
const text = (value: number) => `request = ${value}\nresponse = original\n`;
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function open(root: string) {
  const previous = process.env.OMP_CONDUCTOR_P1;
  try {
    process.env.OMP_CONDUCTOR_P1 = '1';
    const store = openWorkspaceStore(root, 'isolated');
    stores.push(store);
    return store;
  } finally {
    if (previous === undefined) delete process.env.OMP_CONDUCTOR_P1;
    else process.env.OMP_CONDUCTOR_P1 = previous;
  }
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
  const roles = { builder: 'Fixture builder' };
  const assignments = store.mutate((board, db) => {
    const duties = [
      { name: 'Author', group: 'source', paths: ['api.txt', 'private-branch.txt'] },
      { name: 'Teammate', group: 'source', paths: ['api.txt', 'private-branch.txt'] },
      { name: 'Consumer', group: 'consumer', paths: ['api.txt'] },
      { name: 'Reader', group: 'reader', paths: ['unrelated.txt'] },
      { name: 'Other', group: 'other', paths: ['unrelated.txt'] },
    ];
    for (const group of new Set(duties.map(duty => duty.group))) createPlanGroup(board, group);
    return duties.map(({ name, group, paths }) => {
      const ticket = createPlanTicket(board, { group, title: name, taskSummary: name, reviewSummary: `Review${name}`, brief: 'Scoped work',
        reviewer: '', role: 'builder', access: 'produce', criteria: ['Inspect outcomes'], resources: paths, depends: [], sharedResources: paths }, roles);
      const [reservation] = reservePlan(board, db, [ticket.id], lease.session, roles);
      return bindAttempt(board, startAttempt(board, reservation!, root, baseline.rootIdentity), `session-${name}`);
    });
  }, lease);
  const [author, teammate, consumer, reader, other] = assignments as [SharedAssignment, SharedAssignment, SharedAssignment, SharedAssignment, SharedAssignment];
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
  function save(attempt: SharedAssignment, callId: string, changes: [string, string][], abort = false): Fragment[] {
    return ledger(store, attempt.group, tx => {
      const previous = tx.state.checkpoint!;
      const seq = previous.seq + 1;
      const overlay = new Map(previous.changes.map(entry => [entry.path, entry]));
      for (const [path, content] of changes) overlay.set(path, entry(path, content, seq));
      const next = point(attempt.group, seq, [...overlay.values()]);
      const operation: OperationRecord = { attempt, callId, paths: changes.map(([path]) => path),
        resources: ['api.txt', 'private-branch.txt'], generated: [], start: { id: previous.id, seq: previous.seq },
        phase: 'terminal', terminalSeq: seq, success: true };
      const finished = prepareWindows(tx.key, baseline, previous, fragmentHistory(tx), next, [operation]);
      commitWindows(tx, next, finished);
      if (abort) throw new Error('fixture rollback');
      return finished.fragments;
    });
  }
  function notices(attempt: SharedAssignment) { return collaborationBoard(store, { attempt, cursor: 0 }).items; }
  return { store, author, teammate, consumer, reader, other, root, baseline, objects, entry, point, save, notices };
}

test('checkpoint history and scoped call notices commit together, survive reconnect, and acknowledge independently', () => {
  const { store, author, teammate, consumer, reader, other, root, save, notices } = fixture();
  store.mutate((board, db) => recordCollaborationReads(board, db, reader, [{ path: 'api.txt', fileId: '10' }]));
  expect(() => save(author, 'rolled-back', [['api.txt', text(8)]], true)).toThrow('fixture rollback');
  expect(store.read((board, db) => workspaceSaves(db, board.workspace!.goalId, 0))).toEqual([]);
  expect(notices(teammate)).toEqual([]);
  save(consumer, 'consumer-first', [['api.txt', text(3)]]);
  save(author, 'producer-save', [['api.txt', text(1)], ['private-branch.txt', 'source-only draft\n']]);
  const current = saveCollaboration(store, author, 'producer-save');
  expect(current.map(event => event.kind).sort()).toEqual(['risk', 'saved', 'saved']);
  expect(current.every(event => event.callId === 'producer-save')).toBe(true);
  expect(saveCollaboration(store, author, 'rolled-back')).toEqual([]);
  const risk = current.find(event => event.kind === 'risk')!;
  expect(risk.risk).toBe('overlap');
  const otherSide = notices(consumer).find(event => event.eventId === risk.eventId)!;
  expect(otherSide.paths).toEqual(['api.txt']);
  expect(otherSide.contributors?.find(source => source.groupId === 'source')?.changeId).toBeUndefined();
  expect(otherSide.diff).toBeUndefined();
  expect(otherSide.dispute).toBeUndefined();
  const readerSide = notices(reader);
  expect(readerSide.filter(event => event.sourceGroup === 'source').flatMap(event => event.paths)).toEqual(['api.txt']);
  expect(notices(other)).toEqual([]);
  const teammateBefore = notices(teammate);
  const snapshot = store.view().groups;
  const resumed = open(root);
  const reopened = collaborationBoard(resumed, { attempt: teammate, limit: 1 });
  expect(reopened.items[0]).toEqual(teammateBefore[0]);
  expect(toolInbox(resumed, teammate).some(item => item.eventId === risk.eventId)).toBe(true);
  expect(toolInbox(resumed, teammate)).toEqual([]);
  expect(collaborationBoard(resumed, { attempt: teammate }).readCursor).toBe(0);
  expect(() => ackCollaboration(resumed, teammate, Number.MAX_SAFE_INTEGER)).toThrow(/contiguous/);
  ackCollaboration(resumed, teammate, reopened.nextCursor);
  expect(collaborationBoard(resumed, { attempt: teammate })).toMatchObject({ readCursor: reopened.nextCursor, unread: teammateBefore.length - 1 });
  expect(collaborationBoard(resumed, { attempt: author }).readCursor).toBe(0);
  expect(resumed.view().groups).toEqual(snapshot);
  expect(() => collaborationBoard(resumed, { attempt: reader, groupId: author.group })).toThrow(/another branch/);
  store.mutate(recordSaves);
  expect(notices(teammate)).toEqual(teammateBefore);
  save(author, 'continue-api', [['api.txt', text(2)]]);
  save(author, 'revert-api', [['api.txt', original]]);
  expect(saveCollaboration(store, author, 'revert-api').map(event => event.kind)).toEqual(['reverted']);
  expect(notices(consumer).filter(event => event.kind === 'reverted').flatMap(event => event.earlier ?? [])).toContain(risk.eventId);
});

test('stale writes, mainline publication and background conflicts retain separate scoped provenance and receipts', () => {
  const { store, author, teammate, consumer, other, baseline, entry, objects, save, notices } = fixture();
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
  expect(local).toMatchObject({ callId: 'stale-native-edit', kind: 'conflict', dispute: { scope: 'same-group-draft', status: 'open' } });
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
  expect(publish()).toMatchObject({ state: 'published', mainRev: publishedRev, warnings: [{ kind: 'risk' }, { kind: 'risk' }] });
  publish();
  expect(notices(consumer).filter(item => item.kind === 'published')).toHaveLength(1);
  expect(notices(other)).toEqual([]);
  const workRev = store.view().groups!.find(group => group.groupId === consumer.group)!.workRev;
  const unknown: MergeConflict = { ...raw, contributors: raw.contributors.filter(source => source.side === 'ours') };
  const input = { baseRev, targetRev: publishedRev, workRev, groupId: consumer.group, operation: 'publication' as const, attempt: consumer };
  const receipt = store.mutate((board, db) => recordDisputes(board, db, { ...input, conflicts: [raw], key: 'blocked-handoff' }));
  expect(receipt.conflicts[0]).toMatchObject({ scope: 'cross-group-mainline', oursRef: { path: 'api.txt' }, theirsRef: { path: 'api.txt' },
    contributors: [{ member: consumer.member }, { member: author.member, revision: publishedRev, contact: author.member },
      { member: teammate.member, revision: publishedRev, contact: teammate.member }] });
  const counterpart = notices(author).find(item => item.dispute?.conflictId === receipt.conflicts[0]!.conflictId)!;
  expect(counterpart.dispute?.oursRef).toBeUndefined();
  expect(counterpart.dispute?.baseRef).toBeUndefined();
  expect(counterpart.dispute?.contributors.find(source => source.member === consumer.member)?.changeId).toBeUndefined();
  const classified = store.mutate((board, db) => [
    recordDisputes(board, db, { ...input, groupId: author.group, attempt: author, conflicts: [raw], key: 'same-group-main' }).conflicts[0],
    recordDisputes(board, db, { ...input, conflicts: [unknown], key: 'unknown' }).conflicts[0],
    recordDisputes(board, db, { ...input, conflicts: [unknown], external: true, key: 'external' }).conflicts[0],
  ]);
  expect(classified.map(row => row?.scope)).toEqual(['same-group-mainline', 'unknown', 'external']);
  for (const row of classified.slice(1)) {
    expect(row?.theirsRef).toBeUndefined();
    expect(row?.contributors.map(source => source.member)).toEqual([consumer.member]);
  }
  const [first, second] = store.mutate((board, db) => recordDisputes(board, db, { ...input, operation: 'sync', attempt: undefined,
    conflicts: [raw, { ...raw, reason: 'A distinct conflict at the same file revision.', spans: [{ start: 0, end: 1, outputStart: 0, outputEnd: 1 }] }],
  }).conflicts);
  expect(first?.status).toBe('open');
  expect(second?.status).toBe('open');
  expect(first?.conflictId).not.toBe(second?.conflictId);
  expect(store.read((board, db) => collaborationDisputes(board, db, consumer.group, [first!.conflictId, second!.conflictId])))
    .toEqual([first, second]);
  expect(store.read((board, db) => collaborationDisputes(board, db, author.group, [first!.conflictId]))).toEqual([]);
  expect(saveCollaboration(store, consumer, 'unrelated-native-call')).toEqual([]);
  store.mutate((board, db) => recordSync(board, db, { ...input, conflictIds: [first!.conflictId] }));
  const resolved = collaborationBoard(store, { attempt: consumer, view: 'disputes' }).items.map(item => item.dispute);
  expect(resolved.find(item => item?.conflictId === first?.conflictId)?.status).toBe('resolved');
  expect(resolved.find(item => item?.conflictId === second?.conflictId)?.status).toBe('superseded');
  expect(resolved.find(item => item?.conflictId === receipt.conflicts[0]?.conflictId)?.status).toBe('open');
  expect(notices(author).some(item => item.kind === 'resolved' && item.earlier?.includes(first!.conflictId))).toBe(true);
});

test('a protected publication retry closes only external and unknown disputes whose ranges it reverified', () => {
  const { store, author, consumer, root, objects, entry } = fixture();
  const start = store.view().workspace!.head!;
  const path = 'api.txt';
  function change(path: string, before: string, after: string): FileDelta {
    return describeDelta({ path, before: entry(path, before, 1), after: entry(path, after, 2) }, objects);
  }
  const requested = change(path, original, text(1));
  const blocked = store.mutate((board, db) => [true, false].map(external => recordDisputes(board, db, {
    operation: 'publication', groupId: author.group, baseRev: start, targetRev: start, workRev: 0, attempt: author,
    key: external ? 'staged-overlap' : 'disk-drift', external, publicationRetries: [requested],
    conflicts: [{ kind: external ? 'overlap' : 'identity', path, paths: [path], reason: 'Original worktree precheck failed.',
      base: requested.before, ours: requested.after, theirs: null, spans: requested.spans, contributors: [] }],
  }).conflicts[0]!));
  const resumed = open(root);
  const ids = blocked.map(dispute => dispute.conflictId);
  const disputes = () => collaborationBoard(resumed, { attempt: author, view: 'disputes' }).items.map(notice => notice.dispute!);
  expect(disputes().map(dispute => dispute.scope)).toEqual(['external', 'unknown']);
  for (const dispute of disputes()) expect(dispute.theirsRef).toBeUndefined();

  function publish(batchId: string, file: FileDelta) {
    return resumed.mutate((board, db) => {
      const previousRev = board.workspace!.head!;
      const fingerprint = (image: FileDelta['before']) => image && `${image.mode}:${image.size}:${image.object}`;
      const publication: Publication = { batchId, previousRev, publishedRev: batchId, sourceGroup: author.group,
        paths: [file.path], attemptIds: [author.attemptId], treeRef: batchId, files: [file], fragments: [],
        diskReceipts: [{ index: 0, operation: 'replace', path: file.path, parentPath: '', parentIdentity: 'root',
          beforeIdentity: 'physical-file', afterIdentity: 'physical-file', beforeFingerprint: fingerprint(file.before),
          afterFingerprint: fingerprint(file.after), temporary: null, movePeer: null, mechanism: ntfsProtection.replace, volumeSerial: 'volume' }] };
      board.workspace!.head = batchId;
      (board.publications ??= []).push(publication);
      return recordPublication(board, db, publication);
    });
  }
  publish('unrelated-file', change('private-branch.txt', original, text(7)));
  expect(disputes().map(dispute => dispute.status)).toEqual(['open', 'open']);
  const prefix = '# Keep this comment.\n';
  publish('same-file-unrelated-range', change(path, original, prefix + original));
  expect(disputes().map(dispute => dispute.status)).toEqual(['open', 'open']);

  publish('reverified-retry', change(path, prefix + original, prefix + text(2)));
  expect(disputes().map(dispute => dispute.status)).toEqual(['resolved', 'resolved']);
  const closed = collaborationBoard(resumed, { attempt: author, cursor: 0 }).items.filter(notice => notice.kind === 'resolved');
  expect(closed.flatMap(notice => notice.earlier ?? [])).toEqual(ids);
  expect(closed.every(notice => notice.targetRev === 'reverified-retry')).toBe(true);
  expect(collaborationBoard(resumed, { attempt: consumer, view: 'disputes' }).items).toEqual([]);
});

test('revised creation closes a verified absent-target dispute for the same draft identity', () => {
  const { store, author, entry } = fixture();
  const previousRev = store.view().workspace!.head!;
  const path = 'created.txt';
  const draft = entry(path, 'first draft\n', 1);
  const [dispute, differentIdentity] = store.mutate((board, db) =>
    [draft, { ...draft, fileId: 'former-draft' }].map(after => recordDisputes(board, db, {
      operation: 'publication', groupId: author.group, baseRev: previousRev, targetRev: previousRev, workRev: 1, attempt: author,
      key: `occupied-create:${after.fileId}`, publicationRetries: [{ path, before: null, after }],
      conflicts: [{ kind: 'identity', path, paths: [path], reason: 'Original path was occupied.',
        base: null, ours: after, theirs: null, contributors: [] }],
    }).conflicts[0]!));
  const revised = entry(path, 'revised draft\n', 2);
  store.mutate((board, db) => {
    const publication: Publication = { batchId: 'verified-create', previousRev, publishedRev: 'verified-create',
      sourceGroup: author.group, paths: [path], attemptIds: [author.attemptId], treeRef: 'verified-create', fragments: [],
      files: [{ path, before: null, after: revised }], diskReceipts: [{ index: 0, operation: 'create', path,
        parentPath: '', parentIdentity: 'root', beforeIdentity: null, afterIdentity: 'physical-file', beforeFingerprint: null,
        afterFingerprint: `${revised.mode}:${revised.size}:${revised.object}`, temporary: null, movePeer: null,
        mechanism: ntfsProtection.create, volumeSerial: 'volume' }] };
    board.workspace!.head = publication.publishedRev;
    (board.publications ??= []).push(publication);
    recordPublication(board, db, publication);
  });
  const visible = collaborationBoard(store, { attempt: author, view: 'disputes' }).items.map(item => item.dispute);
  expect(visible).toMatchObject([
    { conflictId: dispute!.conflictId, status: 'resolved', scope: 'unknown' },
    { conflictId: differentIdentity!.conflictId, status: 'open', scope: 'unknown' },
  ]);
});

test('native stale replacements and anchored edits attribute the already-published author without writing', async () => {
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
    expect(notice).toMatchObject({ callId: call, dispute: { scope: 'same-group-mainline',
      theirsRef: { object: liveFile.object }, contributors: [{ member: author.member, origin: 'published', revision: 'verified-author-batch' }] } });
    expect(notices(author).some(item => item.eventId === notice!.eventId)).toBe(true);
  }
  expect(await Bun.file(join(root, path)).text()).toBe(text(1));
});

test('retirement retracts directed warnings and does not target later readers using the removed draft', () => {
  const { store, author, teammate, consumer, reader, entry, point, save, notices } = fixture();
  const [removed] = save(author, 'retiring-draft', [['api.txt', text(1)]]);
  save(teammate, 'retained-draft', [['private-branch.txt', text(3)]]);
  const warning = notices(consumer).find(notice => notice.kind === 'risk')!;
  expect(warning.paths).toEqual(['api.txt']);
  ledger(store, author.group, tx => {
    const previous = tx.state.checkpoint!;
    const next = point(author.group, previous.seq + 1, previous.changes.map(file => file.path === 'api.txt'
      ? entry(file.path, original, previous.seq + 1) : file));
    tx.state.fence = { kind: 'advance', token: 'fixture-cancel', epoch: tx.epoch, generation: tx.group.mountGeneration };
    advanceBranch(tx, tx.group.head, next, fragmentHistory(tx).filter(fragment => fragment.id !== removed!.id), []);
    retireCollaborationDrafts(tx.board, tx.db, { groupId: author.group, changeIds: [removed!.id], key: 'cancel-first',
      targetRev: tx.group.head, summary: 'A cancelled duty has no remaining draft.' });
  });
  expect(notices(consumer).find(notice => notice.kind === 'outdated')).toMatchObject({ earlier: [warning.eventId], paths: ['api.txt'] });
  store.mutate((board, db) => recordCollaborationReads(board, db, reader, [
    { path: 'api.txt', fileId: '10' }, { path: 'private-branch.txt', fileId: '11' },
  ]));
  expect(notices(reader).flatMap(notice => notice.paths)).toEqual(['private-branch.txt']);
  expect(notices(reader)[0]?.contributors?.[0]?.member).toBe(teammate.member);
});

test('a stale save dispute can close after an unrelated mainline revision when its author repairs the verified range', () => {
  const { store, author, teammate, baseline, objects, entry, save, notices } = fixture();
  const [changed] = save(teammate, 'teammate-save', [['api.txt', text(2)]]);
  const tree = (contents: string, seq: number): Tree => new Map([['api.txt', entry('api.txt', contents, seq)]]);
  const comparison = mergeTrees(tree(original, 0), tree(text(3), 1), tree(text(2), 1), objects, { theirs: [changed!] });
  expect(comparison.conflicts).toHaveLength(1);
  const [rejected] = saveCollaboration(store, author, 'old-read', { evidence: { conflicts: comparison.conflicts } });
  expect(rejected?.dispute?.status).toBe('open');
  const id = rejected!.dispute!.conflictId;
  store.mutate((board, db) => {
    const tx = ledgerTransaction(board, db, author.group);
    const target = revisionTree(db, baseline, tx.group.head);
    const unrelated = entry('unrelated.txt', 'an independent result\n', 1);
    target.set(unrelated.path, unrelated);
    saveRevision(db, baseline, 'unrelated-mainline', target);
    board.workspace!.head = 'unrelated-mainline';
    tx.state.fence = { kind: 'advance', token: 'fixture-sync', epoch: tx.epoch, generation: tx.group.mountGeneration };
    advanceBranch(tx, 'unrelated-mainline', tx.state.checkpoint, fragmentHistory(tx), []);
  });
  save(author, 'unrelated-save', [['private-branch.txt', 'unrelated changes\n']]);
  expect(notices(teammate).find(item => item.dispute?.conflictId === id)?.dispute?.status).toBe('open');
  save(author, 'current-read', [['api.txt', text(4)]]);
  expect(notices(teammate).find(item => item.dispute?.conflictId === id)?.dispute?.status).toBe('resolved');
  expect(notices(teammate).find(item => item.kind === 'resolved')?.earlier).toEqual([id]);
});

test('personal read-through is bounded and never hides independently durable state changes', () => {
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
  expect(() => ackCollaboration(store, teammate, rest.nextCursor)).toThrow(/contiguous/);
  ackCollaboration(store, teammate, full.nextCursor);
  expect(collaborationBoard(store, { attempt: teammate }).items).toEqual(rest.items);
  expect(collaborationBoard(store, { attempt: other }).unread).toBe(0);
});
