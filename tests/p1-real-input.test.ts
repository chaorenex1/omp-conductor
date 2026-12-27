import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { contributionObjects, describeDelta, type ContributionObjects, type Fragment, type TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { compare as compareView, syncConsumers, syncStatus } from '../src/collaboration/sync.ts';
import { consumerWake } from '../src/host/wakes.ts';
import { formatExternalPaths, watchRealInputs } from '../src/host/real-watch.ts';
import { createPlanGroup } from '../src/planning/plan.ts';
import { captureRealImages } from '../src/publication/real-files.ts';
import { currentRealTree, mainlineSteps, reconcileRealInputs, recordRealPublication } from '../src/publication/external-input.ts';
import { preparePublication, savePublicationPlan, type Publication, type PublicationPlan } from '../src/publication/publication-state.ts';
import { protectDisk } from '../src/publication/protected-disk.ts';
import { externalLineage } from '../src/publication/external-lineage.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { revisionTree, saveRevision } from '../src/workspace/branch-state.ts';
import { verifyViewFiles } from '../src/workspace/workspace.ts';

const initial = 'a=1; b=2; c=3\n';
const tracked = 'tracked.txt';

function fixture(ignored = false, prepare?: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-real-input-'));
  try {
    writeFileSync(join(root, tracked), initial);
    if (ignored) {
      writeFileSync(join(root, '.gitignore'), 'cache/\n');
      mkdirSync(join(root, 'cache'));
      writeFileSync(join(root, 'cache/start.txt'), 'already ignored\n');
    }
    git(root, ['init', '-q']).check();
    prepare?.(root);
    git(root, ['add', '.']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture']).check();
    const baseline = prepareBaseline(root);
    const store = openWorkspaceStore(root, 'isolated');
    store.start('Verified real working input');
    const lease = store.claimCoordinator('real-input-test');
    store.setBaseline(baseline, lease);
    const objects = contributionObjects(root);
    const text = (path: string, main = false) => store.read((board, db) => {
      const tree = main ? revisionTree(db, baseline, board.workspace!.head!) : currentRealTree(board, baseline);
      const entry = tree.get(path);
      return entry && objects.read(entry).toString();
    });
    return { root, baseline, store, lease, text, objects, close() {
      store.close();
      rmSync(root, { recursive: true, force: true });
    } };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function noticeContaining(path: string, notices: string[]) {
  const received = Promise.withResolvers<string>();
  // Bound the wait for the actual OS notification; the happy path never sleeps.
  const timeout = setTimeout(() => received.reject(new Error(`Missing notice for ${path}: ${JSON.stringify(notices)}`)), 1800);
  const receive = (text: string) => {
    if (text.startsWith('文件有变化：') && text.includes(path)) received.resolve(text);
  };
  for (const text of notices) receive(text);
  return { receive, result: received.promise.finally(() => clearTimeout(timeout)) };
}

test('subscribes before reconciliation and follows external edits below newly created ignored directories', async () => {
  const f = fixture(true);
  const notices: string[] = [];
  const start = noticeContaining('cache/start.txt', notices);
  const watcher = watchRealInputs(f.store, f.lease, { wake() {}, notice(text) {
    notices.push(text);
    start.receive(text);
    next?.receive(text);
  } });
  let next: ReturnType<typeof noticeContaining> | undefined;
  try {
    writeFileSync(join(f.root, 'cache/start.txt'), 'startup window\n');
    expect(await start.result).toBe('文件有变化：cache/start.txt');
    expect(f.text('cache/start.txt', true)).toBe('startup window\n');

    // The callback from this save may be coalesced with directory creation.
    next = noticeContaining('cache/nested/new.txt', notices);
    mkdirSync(join(f.root, 'cache/nested'));
    writeFileSync(join(f.root, 'cache/nested/new.txt'), 'new ignored input\n');
    await next.result;
    expect(f.text('cache/nested/new.txt', true)).toBe('new ignored input\n');
    expect(notices.every(notice => !notice.includes('.git/') && !notice.includes('.omp/conductor/'))).toBe(true);
  } finally { watcher.close(); f.close(); }
});

test('an ignored untracked nested repository is opaque without blocking unrelated real changes', () => {
  const nested = 'vendor';
  const f = fixture(true, root => {
    writeFileSync(join(root, '.gitignore'), `cache/\n/${nested}/\n`);
    mkdirSync(join(root, nested));
    writeFileSync(join(root, nested, '.git'), 'gitdir: missing\n');
    writeFileSync(join(root, nested, 'vendor.txt'), 'not a project input\n');
  });
  try {
    writeFileSync(join(f.root, tracked), 'unrelated update\n');
    const settled = reconcileRealInputs(f.store, { lease: f.lease });
    expect(settled.issues).toEqual([expect.objectContaining({ path: nested, excluded: true })]);
    expect(f.text(tracked, true)).toBe('unrelated update\n');
    expect(currentRealTree(f.store.view(), f.baseline).has(`${nested}/vendor.txt`)).toBeFalse();

    writeFileSync(join(f.root, '.gitignore'), 'cache/\n');
    expect(() => reconcileRealInputs(f.store, { lease: f.lease, paths: [nested] })).toThrow('UNCONFIRMED_REAL_INPUT');
  } finally { f.close(); }
});

test('nested Git markers obstruct sampling without reporting confirmed files as removed', () => {
  const f = fixture(true);
  try {
    const known = currentRealTree(f.store.view(), f.baseline);
    const nested = join(f.root, 'cache');
    writeFileSync(join(nested, '.git'), 'gitdir: missing\n');
    writeFileSync(join(nested, 'start.txt'), 'modified in the nested repository\n');
    const blocked = captureRealImages(f.baseline, known, new Set(), ['cache/start.txt', 'cache/.git']);
    expect(blocked.issues).toEqual([{ path: 'cache', reason: 'Nested Git repositories are not supported in this workspace.' }]);
    expect(blocked.images.has('cache/start.txt')).toBeFalse();
    expect(blocked.images.has('cache/.git')).toBeFalse();
    rmSync(join(nested, '.git'));
    const recovered = captureRealImages(f.baseline, known, new Set(), ['cache']);
    expect(recovered.issues).toEqual([]);
    expect(f.objects.read(recovered.images.get('cache/start.txt')!.entry!).toString()).toBe('modified in the nested repository\n');
  } finally { f.close(); }
});

test('same bytes under a new identity do not advance the real revision; a rename compares both ends', () => {
  const f = fixture();
  try {
    const version = f.store.view().workspace?.realRev ?? f.baseline.tree;
    const temp = join(f.root, '.omp/conductor/replacement');
    writeFileSync(temp, initial);
    renameSync(temp, join(f.root, tracked));
    reconcileRealInputs(f.store, { lease: f.lease, paths: [tracked] });
    const state = f.store.view().workspace!;
    expect(state.realRev ?? f.baseline.tree).toBe(version);
    expect(state.realIdentities?.[tracked]).not.toBe(f.baseline.diskIdentities?.[tracked]);

    renameSync(join(f.root, tracked), join(f.root, 'moved.txt'));
    reconcileRealInputs(f.store, { lease: f.lease, paths: ['moved.txt'], namespaces: [''] });
    const latest = f.store.view().realInputs!.at(-1)!;
    expect(latest.files.map(file => file.path).sort()).toEqual(['moved.txt', tracked]);
    expect(f.text(tracked)).toBeUndefined();
    expect(f.text('moved.txt', true)).toBe(initial);
    expect(formatExternalPaths(['moved.txt', tracked, 'x\n\u202ename', tracked]))
      .toBe('文件有变化：moved.txt, tracked.txt, x\\u000a\\u202ename');
  } finally { f.close(); }
});

test('only paths reserved by the pending handoff wait; verified team results do not alert the watcher', async () => {
  const f = fixture();
  const notices: string[] = [];
  const watcher = watchRealInputs(f.store, f.lease, { wake() {}, notice(text) { notices.push(text); event?.receive(text); } });
  let event: ReturnType<typeof noticeContaining> | undefined;
  try {
    const base = currentRealTree(f.store.view(), f.baseline);
    const before = base.get(tracked)!;
    const team = Buffer.from('a=4; b=2; c=3\n');
    const after = { ...before, object: f.objects.write(team), size: team.length };
    writeFileSync(join(f.root, 'independent.txt'), 'separate path\n');
    await landVerifiedFixture(f, describeDelta({ path: tracked, before, after }, f.objects), [], 'verified-handoff', () => {
      const captured = reconcileRealInputs(f.store, { lease: f.lease, paths: [tracked, 'independent.txt'] });
      expect(captured.deferred).toEqual([tracked]);
      expect(f.text(tracked, true)).toBe(initial);
      expect(f.text('independent.txt', true)).toBe('separate path\n');
    });
    watcher.flush();
    expect(f.text(tracked, true)).toBe(team.toString());
    expect(notices.some(notice => notice.includes(tracked))).toBe(false);

    // Restoring the exact pre-handoff bytes is a real change, not an old cached echo.
    event = noticeContaining(tracked, notices);
    writeFileSync(join(f.root, tracked), initial);
    expect(await event.result).toBe('文件有变化：tracked.txt');
    expect(f.text(tracked, true)).toBe(initial);
    expect(f.store.view().realInputs!.filter(input => input.files.some(file => file.path === tracked)).map(step => step.writebackId))
      .toEqual(['verified-handoff', undefined]);
  } finally { watcher.close(); f.close(); }
});

test('restarting observation reconciles missed offline changes without replaying old notices', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, tracked), 'earlier change\n');
    reconcileRealInputs(f.store, { lease: f.lease, paths: [tracked] });
    const before = f.store.view().workspace!.realRev;
    writeFileSync(join(f.root, 'offline.txt'), 'changed while unwatched\n');
    const notices: string[] = [];
    const event = noticeContaining('offline.txt', notices);
    const restarted = watchRealInputs(f.store, f.lease, {
      wake() {},
      notice(message) { notices.push(message); event.receive(message); },
    });
    try {
      expect(await event.result).toBe('文件有变化：offline.txt');
      expect(f.text(tracked, true)).toBe('earlier change\n');
      expect(f.text('offline.txt', true)).toBe('changed while unwatched\n');
      expect(f.store.view().realInputs!.at(-1)?.previousRev).toBe(before);
      expect(notices.some(message => message.includes(tracked))).toBe(false);
    } finally { restarted.close(); }
  } finally { f.close(); }
});

test('verification reads actual bytes rather than accepting a matching file length', async () => {
  const f = fixture();
  try {
    const expected = currentRealTree(f.store.view(), f.baseline).get(tracked)!;
    writeFileSync(join(f.root, tracked), initial.replace('1', '9'));
    await expect(verifyViewFiles(f.root, [{ path: tracked, before: expected, after: expected }]))
      .rejects.toMatchObject({ code: 'AUDIT_UNKNOWN' });
    writeFileSync(join(f.root, tracked), initial);
    await verifyViewFiles(f.root, [{ path: tracked, before: null, after: expected }]);
    writeFileSync(join(f.root, tracked), '');
    await expect(verifyViewFiles(f.root, [{ path: tracked, before: expected, after: null }]))
      .rejects.toMatchObject({ code: 'AUDIT_UNKNOWN' });
  } finally { f.close(); }
});

test('an ignored untracked link stays opaque without blocking unrelated input; removing the ignore denies it', () => {
  const link = 'cache/bin-link';
  const f = fixture(true, root => symlinkSync(join(root, '.git'), join(root, link), process.platform === 'win32' ? 'junction' : 'dir'));
  try {
    expect(f.baseline.workingTree.exclusions.map(entry => entry.path)).toContain(link);
    writeFileSync(join(f.root, tracked), 'unrelated update\n');
    const settled = reconcileRealInputs(f.store, { lease: f.lease });
    expect(settled.issues).toEqual([expect.objectContaining({ path: link, excluded: true })]);
    expect(f.text(tracked, true)).toBe('unrelated update\n');
    const observed = currentRealTree(f.store.view(), f.baseline);
    expect(observed.has(link)).toBeFalse();
    expect(observed.has(`${link}/config`)).toBeFalse();

    writeFileSync(join(f.root, '.gitignore'), '');
    expect(() => reconcileRealInputs(f.store, { lease: f.lease, paths: [link] })).toThrow('UNCONFIRMED_REAL_INPUT');
  } finally { f.close(); }
});

test('an ignored link cannot hide a newly tracked path even before any verified real image', () => {
  const f = fixture(true);
  const link = 'cache/tracked-later';
  try {
    const disk = join(f.root, link);
    writeFileSync(disk, 'new index input\n');
    git(f.root, ['add', '-f', '--', link]).check();
    rmSync(disk);
    symlinkSync(join(f.root, '.git'), disk, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => reconcileRealInputs(f.store, { lease: f.lease, paths: [link] })).toThrow('UNCONFIRMED_REAL_INPUT');
  } finally { f.close(); }
});

test('reconciliation retains ignored input and reports unsupported objects without treating them as deletions', () => {
  const f = fixture(true);
  try {
    const known = currentRealTree(f.store.view(), f.baseline);
    expect(known.has('cache/start.txt')).toBe(true);
    mkdirSync(join(f.root, 'link-target'));
    rmSync(join(f.root, 'cache'), { recursive: true });
    symlinkSync(join(f.root, 'link-target'), join(f.root, 'cache'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => reconcileRealInputs(f.store, { lease: f.lease }))
      .toThrow('UNCONFIRMED_REAL_INPUT');
    expect(f.text('cache/start.txt')).toBe('already ignored\n');
  } finally { f.close(); }
});

function authoredDelta(objects: ContributionObjects, id: string, before: TreeEntry, after: TreeEntry): Fragment {
  return { id, callId: id, status: 'eligible', revision: 1, seq: 1, attemptId: id, ticketId: id, member: id,
    specRev: 1, prerequisites: [], files: [describeDelta({ path: before.path, before, after }, objects)] };
}

async function landVerifiedFixture(f: ReturnType<typeof fixture>, delta: Publication['files'][number], fragments: Fragment[], id: string,
  whileReserved?: () => void) {
  const disk = await protectDisk(f.baseline, [delta], { identities: f.store.view().workspace!.realIdentities });
  try {
    const ws = f.store.view().workspace!;
    const plan: PublicationPlan = { id, kind: 'handoff', sourceGroup: 'writer',
      intent: { kind: 'contribution', attemptId: 'fixture-writer', actorSid: 'fixture', opKey: id, goalId: ws.goalId,
        runEpoch: ws.runEpoch, expectedRevision: ws.goalRev }, executor: { pid: process.pid, providerInstance: 'fixture' },
      expectedMain: ws.head!, workRev: 0, checkpointId: '', durableSeq: 0, fenceToken: '',
      attemptIds: ['fixture-writer'], selected: fragments, nextTree: [], treeRef: id, remaining: [], checks: [], git: null,
      items: disk.items, receipts: [], state: 'prepared' };
    f.store.mutate((board, db) => preparePublication(board, db, plan), f.lease);
    const diskReceipts = [await disk.apply(0)];
    disk.verify();
    whileReserved?.();
    f.store.mutate((board, db) => {
      const previousRev = board.workspace!.head!;
      const tree = revisionTree(db, f.baseline, previousRev);
      tree.set(delta.path, delta.after!);
      saveRevision(db, f.baseline, id, tree);
      const publication: Publication = { batchId: id, publishedRev: id, previousRev, treeRef: id, sourceGroup: 'writer',
        paths: [delta.path], attemptIds: plan.attemptIds, files: [delta], fragments, diskReceipts };
      recordRealPublication(board, f.baseline, publication);
      (board.publications ??= []).push(publication);
      board.workspace!.head = id;
      savePublicationPlan(board, db, { ...plan, state: 'published', verified: true, receipts: diskReceipts });
    }, f.lease);
  } finally { await disk.close(); }
}

test('restoring a real handoff retires the overlapping old draft without dropping its separate edit', async () => {
  const f = fixture();
  try {
    const base = currentRealTree(f.store.view(), f.baseline);
    const before = { ...base.get(tracked)!, fileId: '2' };
    const teamBytes = Buffer.from('a=4; b=2; c=3\n');
    const team = { ...before, size: teamBytes.length, object: f.objects.write(teamBytes) };
    const authored = authoredDelta(f.objects, 'written-team', before, team);
    const privateBytes = Buffer.from('a=2; b=2; c=8\n');
    const draft = { ...before, size: privateBytes.length, object: f.objects.write(privateBytes) };
    const privateEdit = authoredDelta(f.objects, 'busy-author', before, draft);
    const work = new Map(base).set(tracked, draft);
    await landVerifiedFixture(f, authored.files[0]!, [authored], 'handoff-1');

    function compareCurrent() {
      return f.store.read((board, db) => {
        const targetRev = board.workspace!.head!;
        const steps = mainlineSteps(board, f.baseline.tree, targetRev);
        return compareView({
          binding: { baseRev: f.baseline.tree, targetRev, epoch: f.lease.runEpoch, generation: 1, workRev: 1 },
          base: new Map(base), work, target: revisionTree(db, f.baseline, targetRev), drafts: [privateEdit], board,
          incoming: steps.flatMap(step => 'batchId' in step ? step.fragments : externalLineage(step)),
          verified: new Set(), externalRevisions: new Set(steps.flatMap(step => 'batchId' in step ? [] : [step.revision])),
          realRevisions: new Set(board.realInputs!.map(input => input.revision)),
        }, f.baseline).result;
      });
    }

    const teamOnly = compareCurrent();
    expect(teamOnly.conflicts).toHaveLength(1);
    expect(teamOnly.superseded).toEqual([]);

    writeFileSync(join(f.root, tracked), initial);
    reconcileRealInputs(f.store, { lease: f.lease, paths: [tracked] });
    const restored = compareCurrent();
    expect(restored.conflicts).toEqual([]);
    expect(f.objects.read(restored.tree.get(tracked)!).toString()).toBe('a=1; b=2; c=8\n');
    expect(restored.superseded).toEqual([privateEdit.id]);
    expect(restored.fragments.map(fragment => fragment.attemptId)).toEqual([privateEdit.attemptId]);
  } finally { f.close(); }
});

test('a shared edit on a common external file merges across provider IDs but a replacement still conflicts', () => {
  const f = fixture();
  try {
    const path = 'external.txt';
    writeFileSync(join(f.root, path), initial);
    reconcileRealInputs(f.store, { lease: f.lease, paths: [path] });
    const board = f.store.view();
    const base = currentRealTree(board, f.baseline);
    const raw = base.get(path)!;
    const local = { ...raw, fileId: '113' };
    const foreign = { ...raw, fileId: '109' };
    const localBytes = Buffer.from('a=1; b=2; c=8\n');
    const localAfter = { ...local, size: localBytes.length, object: f.objects.write(localBytes) };
    const remoteBytes = Buffer.from('a=4; b=2; c=3\n');
    const remoteAfter = { ...foreign, size: remoteBytes.length, object: f.objects.write(remoteBytes) };
    const drafts = [authoredDelta(f.objects, 'receiver', local, localAfter)];
    const work = new Map(base).set(path, localAfter);

    function compareShare(after: TreeEntry) {
      return compareView({
        binding: { baseRev: board.workspace!.head!, targetRev: 'incoming-share', epoch: f.lease.runEpoch, generation: 1, workRev: 1 },
        base: new Map(base), work, target: new Map(base).set(path, after), drafts, board,
        incoming: [authoredDelta(f.objects, 'sender', foreign, after)],
        verified: new Set(), externalRevisions: new Set(), realRevisions: new Set(),
      }, f.baseline).result;
    }

    const merged = compareShare(remoteAfter);
    expect(merged.conflicts).toEqual([]);
    const installed = merged.tree.get(path)!;
    expect(f.objects.read(installed).toString()).toBe('a=4; b=2; c=8\n');
    expect(installed.fileId).toBe(foreign.fileId);
    expect(merged.fragments[0]?.files[0]).toMatchObject({ before: { fileId: foreign.fileId }, after: { fileId: foreign.fileId } });

    const replacement = compareShare({ ...remoteAfter, fileId: '115' });
    expect(replacement.conflicts).not.toHaveLength(0);
    expect(replacement.tree.get(path)?.fileId).toBe(local.fileId);
    expect(f.objects.read(replacement.tree.get(path)!).toString()).toBe('a=1; b=2; c=8\n');
  } finally { f.close(); }
});

test('real input keeps disjoint shared bytes and advances every retained clean seed without a provider', async () => {
  const f = fixture();
  try {
    f.store.mutate((board, db) => {
      createPlanGroup(board, 'pausedview');
      createPlanGroup(board, 'retainedview');
      board.groups!.find(group => group.groupId === 'pausedview')!.state = 'paused';
      const virtual = currentRealTree(board, f.baseline);
      const before = virtual.get(tracked)!;
      const team = Buffer.from('a=4; b=2; c=6\n');
      const after = { ...before, size: team.length, object: f.objects.write(team), fileId: '3' };
      const files = [describeDelta({ path: tracked, before: { ...before, fileId: after.fileId }, after }, f.objects)];
      const fragment: Fragment = { id: 'shared-fragment', callId: 'shared-call', seq: 1, revision: 1, status: 'eligible',
        attemptId: 'author', ticketId: 'ticket', member: 'expert', specRev: 1, files, prerequisites: [] };
      virtual.set(tracked, after);
      saveRevision(db, f.baseline, 'shared', virtual);
      board.publications = [{ batchId: 'batch', previousRev: f.baseline.tree, publishedRev: 'shared', sourceGroup: 'pausedview',
        files, fragments: [fragment], treeRef: 'shared', paths: [tracked], attemptIds: ['author'], diskReceipts: [] }];
      board.workspace!.head = 'shared';
    }, f.lease);
    writeFileSync(join(f.root, tracked), 'a=1; b=5; c=7\n');
    reconcileRealInputs(f.store, { lease: f.lease, paths: [tracked] });
    expect(f.text(tracked)).toBe('a=1; b=5; c=7\n');
    expect(f.text(tracked, true)).toBe('a=4; b=5; c=7\n');
    expect(consumerWake(f.store, f.lease)?.key).toContain('pausedview');
    expect(consumerWake(f.store, f.lease)?.key).toContain('retainedview');
    await syncConsumers(f.store, undefined, { lease: f.lease });
    for (const groupId of ['pausedview', 'retainedview']) {
      expect(syncStatus(f.store, groupId, f.lease)).toMatchObject({ status: 'current', head: f.store.view().workspace!.head });
    }
  } finally { f.close(); }
});
