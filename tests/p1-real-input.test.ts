import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { contributionObjects, describeDelta, type Fragment } from '../src/collaboration/contribution-replay.ts';
import { createPlanGroup } from '../src/planning/plan.ts';
import { captureRealImages, knownRealImages } from '../src/publication/real-files.ts';
import { currentRealTree, publicationIdentities, reconcileRealInputs, recordRealPublication, settleRealInputs } from '../src/publication/external-input.ts';
import { preparePublication, savePublicationPlan, type Publication, type PublicationPlan } from '../src/publication/publication-state.ts';
import { proveDisjointPublication } from '../src/publication/publication.ts';
import { protectDisk } from '../src/publication/protected-disk.ts';
import { externalInputs, externalRealInputPathPage, orphanedInputScans, realIdentities, realInputCount, realInputs } from '../src/storage/input-history.ts';
import { advanceVersionRefs, readVersionRefs, realVersionId } from '../src/storage/version-refs.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { insertRevision, prepareRevision, revisionTree } from '../src/workspace/branch-state.ts';

const initial = 'a=1; b=2; c=3\n';
const tracked = 'tracked.txt';

function fixture(source: 'head' | 'disk' | 'ignored' = 'head', prepare?: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-real-input-'));
  try {
    writeFileSync(join(root, tracked), initial);
    if (source === 'ignored') {
      writeFileSync(join(root, '.gitignore'), 'cache/\n');
      mkdirSync(join(root, 'cache'));
      writeFileSync(join(root, 'cache/start.txt'), 'already ignored\n');
    }
    git(root, ['init', '-q']).check();
    prepare?.(root);
    git(root, ['add', '.']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture']).check();
    const baseline = prepareBaseline(root, { legacyCapture: source !== 'head' ? true : undefined });
    const store = openWorkspaceStore(root);
    store.start('Verified real working input');
    const lease = store.claimCoordinator('real-input-test');
    store.setBaseline(baseline, lease);
    const objects = contributionObjects(root);
    const text = (path: string, main = false) => store.read((board, db) => {
      const tree = main ? revisionTree(db, baseline, board.workspace!.head!) : currentRealTree(db, board, baseline);
      const entry = tree.get(path);
      return entry && objects.read(entry).toString();
    });
    return { root, baseline, store, lease, text, objects, realTree: () => store.read((board, db) => currentRealTree(db, board, baseline)), close() {
      store.close();
      rmSync(root, { recursive: true, force: true });
    } };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

test('a direct scoped sample observes an ignored child created without any watcher', async () => {
  const f = fixture('ignored');
  try {
    const known = knownRealImages(f.realTree(), undefined, f.baseline.diskIdentities);
    mkdirSync(join(f.root, 'cache/nested'));
    writeFileSync(join(f.root, 'cache/nested/new.txt'), 'new ignored input\n');
    writeFileSync(join(f.root, 'unrelated.txt'), 'not requested\n');
    const sample = await captureRealImages(f.baseline, known, new Set(), { paths: ['cache/nested/new.txt'] });
    expect(sample.issues).toEqual([]);
    expect(f.objects.read(sample.images.get('cache/nested/new.txt')!.entry!).toString()).toBe('new ignored input\n');
    expect(sample.images.has('unrelated.txt')).toBe(false);
    expect(f.text('cache/nested/new.txt', true)).toBeUndefined();
  } finally { f.close(); }
});

test('a cancelled multi-batch scan never appears in a pinned reader or the shared tree', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, 'incoming'));
    for (let i = 0; i < 270; i++) writeFileSync(join(f.root, 'incoming', `${i}.txt`), `new ${i}\n`);
    const cancellation = new Error('Cancelled during scan staging');
    const controller = new AbortController();
    const base = f.store.view().workspace!.head;
    const path = 'incoming/269.txt';
    const pinned = f.store.view();
    const cancelled = await settleRealInputs(f.store, { lease: f.lease, paths: ['incoming'], signal: controller.signal,
      onProgress(progress) {
        if (progress.stage !== 'stage') return;
        expect(f.store.view().workspace!.head).toBe(base);
        f.store.read((board, db) => {
          expect(externalRealInputPathPage(db, board, { ordinal: 0, position: -1 }, realInputCount(board), 128)).toEqual([]);
          const [unconfirmed] = orphanedInputScans(db);
          expect(() => revisionTree(db, f.baseline, unconfirmed.scan)).toThrow('UNKNOWN_REVISION');
        });
        controller.abort(cancellation);
      },
    }).catch(error => error);
    expect(cancelled).toBe(cancellation);
    expect(f.text(path, true)).toBeUndefined();
    expect(f.store.read((_board, db) => orphanedInputScans(db))).toEqual([]);

    await reconcileRealInputs(f.store, { lease: f.lease, paths: ['incoming'] });
    const confirmed = f.store.read((board, db) => realInputs(db, board));
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]?.files.some(file => file.path === path)).toBe(true);
    expect(f.text(path, true)).toBe('new 269\n');
    expect(f.store.read((_board, db) => realInputs(db, pinned))).toEqual([]);
  } finally { f.close(); }
});

test('concurrent requests hash their path union once without admitting a stale coordinator', async () => {
  const peer = 'peer.txt', unowned = 'unowned.txt';
  const f = fixture('head', root => {
    writeFileSync(join(root, peer), 'peer before\n');
    writeFileSync(join(root, unowned), 'unowned before\n');
  });
  try {
    await reconcileRealInputs(f.store, { lease: f.lease });
    const sequence = f.store.view().workspace!.realIndex!.sequence;
    const left = 'tracked after\n', right = 'peer after\n';
    writeFileSync(join(f.root, tracked), left);
    writeFileSync(join(f.root, peer), right);
    writeFileSync(join(f.root, unowned), 'not selected by a current lease\n');

    const first = settleRealInputs(f.store, { lease: f.lease, paths: [tracked] });
    const second = settleRealInputs(f.store, { lease: f.lease, paths: [peer, tracked] });
    const stale = settleRealInputs(f.store, { lease: { ...f.lease, session: 'retired' }, paths: [unowned] });
    const [a, b] = await Promise.all([first, second, expect(stale).rejects.toThrow('Coordinator lease is not current')]);
    for (const scan of [a, b]) expect(scan.scanStats).toMatchObject({
      filesHashed: 2, bytesHashed: Buffer.byteLength(left + right), objectsWritten: 2,
    });
    expect(f.store.view().workspace!.realIndex!.sequence).toBe(sequence + 1);
    expect(f.text(unowned, true)).toBe('unowned before\n');
    f.store.read((board, db) => {
      for (const steps of [realInputs(db, board), externalInputs(db, board)]) {
        expect(steps.map(step => step.files.map(file => file.path).sort())).toEqual([[peer, tracked]]);
      }
    });
  } finally { f.close(); }
});

test.each(['covered', 'private'] as const)('cancelling one admitted %s scope leaves the surviving callers together', async variant => {
  const f = fixture();
  try {
    await reconcileRealInputs(f.store, { lease: f.lease });
    const sequence = f.store.view().workspace!.realIndex!.sequence;
    const extra = 'not-admitted.txt';
    const cancel = new AbortController();
    const reason = new Error('Withdraw this sample only');
    writeFileSync(join(f.root, tracked), 'still requested\n');
    writeFileSync(join(f.root, extra), 'requested only by the cancelled caller\n');

    const kept = settleRealInputs(f.store, { lease: f.lease, paths: [tracked], onProgress(progress) {
      if (progress.stage === 'stage') cancel.abort(reason);
    } });
    const other = settleRealInputs(f.store, { lease: f.lease, paths: [tracked] });
    const withdrawn = settleRealInputs(f.store, { lease: f.lease, signal: cancel.signal, paths: [variant === 'covered' ? tracked : extra] });
    const [confirmed, shared] = await Promise.all([kept, other, expect(withdrawn).rejects.toBe(reason)]);
    expect([confirmed.scanStats.filesHashed, shared.scanStats.filesHashed]).toEqual([1, 1]);
    expect(f.store.view().workspace!.realIndex!.sequence).toBe(sequence + 1);
    expect(f.text(tracked, true)).toBe('still requested\n');
    expect(f.text(extra, true)).toBeUndefined();
    expect(f.store.read((board, db) => realInputs(db, board).map(step => step.files.map(file => file.path)))).toEqual([[tracked]]);
  } finally { f.close(); }
});

test('a range union beyond the scan limit keeps equivalent requests together', async () => {
  const peer = 'peer.txt';
  const f = fixture('head', root => writeFileSync(join(root, peer), 'peer before\n'));
  try {
    await reconcileRealInputs(f.store, { lease: f.lease });
    const sequence = f.store.view().workspace!.realIndex!.sequence;
    writeFileSync(join(f.root, tracked), 'tracked after\n');
    writeFileSync(join(f.root, peer), 'peer after\n');

    const first = [tracked, ...Array.from({ length: 128 }, (_, i) => `left-${i}.txt`)];
    const second = [peer, ...Array.from({ length: 128 }, (_, i) => `right-${i}.txt`)];
    const scans = await Promise.all([first, second, [...first].reverse(), [...second].reverse()].map(paths =>
      settleRealInputs(f.store, { lease: f.lease, paths })));
    expect(scans.map(scan => scan.scanStats.filesHashed)).toEqual([1, 1, 1, 1]);
    expect(f.store.view().workspace!.realIndex!.sequence).toBe(sequence + 2);
    expect(f.store.read((board, db) => externalInputs(db, board).map(step => step.files.map(file => file.path))))
      .toEqual([[tracked], [peer]]);
  } finally { f.close(); }
});

test('a newer event waterline rejects an already staged scan instead of advancing its physical and shared heads', async () => {
  const f = fixture();
  try {
    await reconcileRealInputs(f.store, { lease: f.lease });
    const baselineHead = f.store.view().workspace!.head;
    let watermark = 5;
    writeFileSync(join(f.root, tracked), 'sampled\n');
    const obsolete = new Error('A newer event covers this scan');
    const rejected = await settleRealInputs(f.store, { lease: f.lease, paths: [tracked], watermark,
      onProgress(progress) {
        if (progress.stage === 'stage' && watermark === 5) {
          writeFileSync(join(f.root, tracked), 'newest\n');
          watermark++;
        }
      },
      validateWatermark(sampled) { if (sampled !== watermark) throw obsolete; },
    }).catch(error => error);
    expect(rejected).toBe(obsolete);
    expect(f.store.view().workspace!.head).toBe(baselineHead);
    expect(f.text(tracked)).toBe(initial);

    const confirmed = await reconcileRealInputs(f.store, { lease: f.lease, paths: [tracked], watermark });
    expect(confirmed.watermark).toBe(6);
    expect(f.text(tracked, true)).toBe('newest\n');
    expect(f.store.read((board, db) => realInputCount(board))).toBe(1);
  } finally { f.close(); }
});

test.each(['admission', 'native sampling', 'confirmation'] as const)('a writeback reservation generation change fences a scan at %s', async when => {
  const f = fixture();
  try {
    await reconcileRealInputs(f.store, { lease: f.lease });
    writeFileSync(join(f.root, tracked), 'external bytes\n');
    let bumped = false;
    function bump() {
      if (bumped) return;
      bumped = true;
      f.store.mutate((board, db) => {
        const ws = board.workspace!;
        const id = 'aborted-reservation';
        const plan: PublicationPlan = { id, kind: 'handoff', sourceGroup: 'fixture',
          intent: { kind: 'contribution', attemptId: 'fixture', actorSid: 'fixture', opKey: id,
            goalId: ws.goalId, runEpoch: ws.runEpoch, expectedRevision: ws.goalRev },
          executor: { pid: process.pid, providerInstance: 'fixture' }, expectedMain: ws.head!, workRev: 0,
          checkpointId: '', durableSeq: 0, fenceToken: '', attemptIds: ['fixture'], selected: [], nextTree: [],
          treeRef: id, remaining: [], checks: [], git: null, items: [], receipts: [], state: 'prepared' };
        preparePublication(board, db, plan);
        savePublicationPlan(board, db, { ...plan, state: 'aborted' });
      }, f.lease);
    }
    const interrupted: WorkspaceStore = { ...f.store,
      read(read, lease) {
        const result = f.store.read(read, lease);
        if (when === 'admission') bump();
        return result;
      },
      mutate(change, lease, options) {
        if (when === 'confirmation') bump();
        return f.store.mutate(change, lease, options);
      },
    };
    const result = await settleRealInputs(interrupted, { lease: f.lease, paths: [tracked], onProgress(progress) {
      if (when === 'native sampling' && progress.stage === 'sample') bump();
    } }).catch(error => error);
    expect(bumped).toBeTrue();
    expect(result).toMatchObject({ code: 'REAL_INPUT_RACE' });
    expect(f.text(tracked)).toBe(initial);
    expect(f.text(tracked, true)).toBe(initial);
    f.store.read((board, db) => {
      expect(realInputs(db, board)).toEqual([]);
      expect(externalInputs(db, board)).toEqual([]);
      expect(db.query('SELECT operation FROM workspace_content_spools').all()).toEqual([]);
    });
    const retry = await reconcileRealInputs(f.store, { lease: f.lease, paths: [tracked] });
    expect(retry.reservationVersion).toBe(1);
    expect(f.text(tracked, true)).toBe('external bytes\n');
  } finally { f.close(); }
});

test('a scoped scan verifies removals below a moved ancestor without ingesting unrelated siblings', async () => {
  const f = fixture('ignored');
  try {
    renameSync(join(f.root, 'cache'), join(f.root, 'offline-move'));
    writeFileSync(join(f.root, 'unrelated.txt'), 'not part of this sample\n');
    let scope: readonly string[] | undefined;
    await reconcileRealInputs(f.store, { lease: f.lease, paths: ['cache/start.txt'], watermark: 1,
      validateWatermark(_sampled, expanded) { scope = expanded; },
    });
    expect(scope).toEqual(['cache']);
    expect(f.realTree().has('cache')).toBeFalse();
    expect(f.realTree().has('cache/start.txt')).toBeFalse();
    expect(f.realTree().has('unrelated.txt')).toBeFalse();
    expect(f.realTree().has('offline-move/start.txt')).toBeFalse();
  } finally { f.close(); }
});

test('an ignored untracked nested repository is opaque without blocking unrelated real changes', async () => {
  const nested = 'vendor';
  const f = fixture('ignored', root => {
    writeFileSync(join(root, '.gitignore'), `cache/\n/${nested}/\n`);
    mkdirSync(join(root, nested));
    writeFileSync(join(root, nested, '.git'), 'gitdir: missing\n');
    writeFileSync(join(root, nested, 'vendor.txt'), 'not a project input\n');
  });
  try {
    writeFileSync(join(f.root, tracked), 'unrelated update\n');
    const settled = await reconcileRealInputs(f.store, { lease: f.lease });
    expect(settled.issues).toEqual([expect.objectContaining({ path: nested, excluded: true })]);
    expect(f.text(tracked, true)).toBe('unrelated update\n');
    expect(f.realTree().has(`${nested}/vendor.txt`)).toBeFalse();

    writeFileSync(join(f.root, '.gitignore'), 'cache/\n');
    await expect(reconcileRealInputs(f.store, { lease: f.lease, paths: [nested] })).rejects.toThrow('UNCONFIRMED_REAL_INPUT');
  } finally { f.close(); }
});

test('nested Git markers obstruct sampling without reporting confirmed files as removed', async () => {
  const f = fixture('ignored');
  try {
    const known = knownRealImages(f.realTree(), undefined, f.baseline.diskIdentities);
    const nested = join(f.root, 'cache');
    writeFileSync(join(nested, '.git'), 'gitdir: missing\n');
    writeFileSync(join(nested, 'start.txt'), 'modified in the nested repository\n');
    const blocked = await captureRealImages(f.baseline, known, new Set(), { paths: ['cache/start.txt', 'cache/.git'] });
    expect(blocked.issues).toEqual([{ path: 'cache', reason: 'Nested Git repositories are not supported in this workspace.' }]);
    expect(blocked.images.has('cache/start.txt')).toBeFalse();
    expect(blocked.images.has('cache/.git')).toBeFalse();
    rmSync(join(nested, '.git'));
    const recovered = await captureRealImages(f.baseline, known, new Set(), { paths: ['cache'] });
    expect(recovered.issues).toEqual([]);
    expect(f.objects.read(recovered.images.get('cache/start.txt')!.entry!).toString()).toBe('modified in the nested repository\n');
  } finally { f.close(); }
});

test('same bytes under a new identity do not advance the real revision; a rename compares both ends', async () => {
  const f = fixture();
  try {
    await reconcileRealInputs(f.store, { lease: f.lease });
    const previousIdentity = f.store.read((board, db) => realIdentities(db, board, [tracked])[tracked]);
    expect(previousIdentity).toBeTruthy();
    const version = f.store.view().workspace?.realRev ?? f.baseline.tree;
    const temp = join(f.root, '.omp/conductor/replacement');
    writeFileSync(temp, initial);
    renameSync(temp, join(f.root, tracked));
    await reconcileRealInputs(f.store, { lease: f.lease, paths: [tracked] });
    const state = f.store.view().workspace!;
    expect(state.realRev ?? f.baseline.tree).toBe(version);
    const replacementIdentity = f.store.read((board, db) => realIdentities(db, board, [tracked])[tracked]);
    expect(replacementIdentity).toBeTruthy();
    expect(replacementIdentity).not.toBe(previousIdentity);

    renameSync(join(f.root, tracked), join(f.root, 'moved.txt'));
    await reconcileRealInputs(f.store, { lease: f.lease, paths: ['moved.txt'], namespaces: [''] });
    const latest = f.store.read((board, db) => realInputs(db, board).at(-1)!);
    expect(latest.files.map(file => file.path).sort()).toEqual(['moved.txt', tracked]);
    expect(f.text(tracked)).toBeUndefined();
    expect(f.text('moved.txt', true)).toBe(initial);
  } finally { f.close(); }
});

test('legacy sampling defers only paths reserved by an original handoff', async () => {
  const f = fixture('disk');
  try {
    const before = f.realTree().get(tracked)!;
    const team = Buffer.from('a=4; b=2; c=3\n');
    const after = { ...before, object: f.objects.write(team), size: team.length };
    writeFileSync(join(f.root, 'independent.txt'), 'separate path\n');
    await landVerifiedFixture(f, describeDelta({ path: tracked, before, after }, f.objects), [], 'verified-handoff', async () => {
      const captured = await reconcileRealInputs(f.store, { lease: f.lease, paths: [tracked, 'independent.txt'] });
      expect(captured.deferred).toEqual([tracked]);
      expect(f.text(tracked, true)).toBe(initial);
      expect(f.text('independent.txt', true)).toBe('separate path\n');
    });
    expect(f.text(tracked, true)).toBe(team.toString());

    const replacement = join(f.root, '.omp/conductor/user-replacement');
    writeFileSync(replacement, initial);
    renameSync(replacement, join(f.root, tracked));
    await reconcileRealInputs(f.store, { lease: f.lease, paths: [tracked] });
    expect(f.text(tracked, true)).toBe(initial);
    expect(f.store.read((board, db) => realInputs(db, board)).filter(input => input.files.some(file => file.path === tracked)).map(step => step.writebackId))
      .toEqual(['verified-handoff', undefined]);
  } finally { f.close(); }
});

test('indexed reconciliation distinguishes same-length bytes with restored timestamps, an empty file, and removal', async () => {
  const f = fixture('ignored');
  try {
    const path = join(f.root, tracked);
    const second = 1_700_000_000;
    utimesSync(path, second, second);
    const before = await reconcileRealInputs(f.store, { lease: f.lease });
    expect(before.scanStats).toMatchObject({ filesHashed: 3, objectsWritten: 0, bytesReread: 0 });
    const edited = initial.replace('1', '9');
    const options = { lease: f.lease, paths: [tracked] };
    writeFileSync(path, edited);
    utimesSync(path, second, second);
    expect(statSync(path).mtimeMs).toBe(second * 1000);
    const changed = await reconcileRealInputs(f.store, options);
    expect(changed.scanStats).toMatchObject({ directoryEntries: 0, filesHashed: 1, bytesHashed: Buffer.byteLength(edited),
      bytesVerifiedInCas: Buffer.byteLength(initial) + Buffer.byteLength(edited), objectsWritten: 1 });
    expect(f.text(tracked, true)).toBe(edited);
    f.store.read((board, db) => {
      const expected = [{ start: 2, end: 3, outputStart: 2, outputEnd: 3 }];
      expect(realInputs(db, board)[0]!.files[0]!.spans).toEqual(expected);
      expect(externalInputs(db, board)[0]!.files[0]!.spans).toEqual(expected);
    });
    writeFileSync(join(f.root, tracked), '');
    await reconcileRealInputs(f.store, options);
    expect(f.text(tracked, true)).toBe('');
    rmSync(join(f.root, tracked));
    await reconcileRealInputs(f.store, options);
    expect(f.text(tracked, true)).toBeUndefined();
    expect(f.store.read((board, db) => realInputs(db, board).map(step => step.files[0]?.after?.size)))
      .toEqual([Buffer.byteLength(edited), 0, undefined]);
  } finally { f.close(); }
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an unreadable indexed directory keeps its confirmed bytes until it is accessible again', async () => {
    const f = fixture('ignored');
    const directory = join(f.root, 'cache');
    try {
      await reconcileRealInputs(f.store, { lease: f.lease });
      const old = f.store.view().workspace!.realRev;
      writeFileSync(join(directory, 'start.txt'), 'latest ignored input\n');
      chmodSync(directory, 0);
      const blocked = await settleRealInputs(f.store, { lease: f.lease, paths: ['cache'] });
      expect(blocked.issues).toEqual([expect.objectContaining({ path: 'cache', retry: true })]);
      expect(f.store.view().workspace!.realRev).toBe(old);
      expect(f.text('cache/start.txt')).toBe('already ignored\n');

      chmodSync(directory, 0o700);
      await reconcileRealInputs(f.store, { lease: f.lease, paths: ['cache'] });
      expect(f.text('cache/start.txt', true)).toBe('latest ignored input\n');
    } finally {
      chmodSync(directory, 0o700);
      f.close();
    }
  },
);

test('an ignored untracked link stays opaque without blocking unrelated input; removing the ignore denies it', async () => {
  const link = 'cache/bin-link';
  const f = fixture('ignored', root => symlinkSync(join(root, '.git'), join(root, link), process.platform === 'win32' ? 'junction' : 'dir'));
  try {
    expect(f.baseline.workingTree.exclusions.map(entry => entry.path)).toContain(link);
    writeFileSync(join(f.root, tracked), 'unrelated update\n');
    const settled = await reconcileRealInputs(f.store, { lease: f.lease });
    expect(settled.issues).toEqual([expect.objectContaining({ path: link, excluded: true })]);
    expect(f.text(tracked, true)).toBe('unrelated update\n');
    const observed = f.realTree();
    expect(observed.has(link)).toBeFalse();
    expect(observed.has(`${link}/config`)).toBeFalse();

    writeFileSync(join(f.root, '.gitignore'), '');
    await expect(reconcileRealInputs(f.store, { lease: f.lease, paths: [link] })).rejects.toThrow('UNCONFIRMED_REAL_INPUT');
  } finally { f.close(); }
});

test('an ignored link cannot hide a newly tracked path even before any verified real image', async () => {
  const f = fixture('ignored');
  const link = 'cache/tracked-later';
  try {
    const disk = join(f.root, link);
    writeFileSync(disk, 'new index input\n');
    git(f.root, ['add', '-f', '--', link]).check();
    rmSync(disk);
    symlinkSync(join(f.root, '.git'), disk, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(reconcileRealInputs(f.store, { lease: f.lease, paths: [link] })).rejects.toThrow('UNCONFIRMED_REAL_INPUT');
  } finally { f.close(); }
});

test('reconciliation retains ignored input and reports unsupported objects without treating them as deletions', async () => {
  const f = fixture('ignored');
  try {
    await reconcileRealInputs(f.store, { lease: f.lease });
    expect(f.text('cache/start.txt')).toBe('already ignored\n');
    mkdirSync(join(f.root, 'link-target'));
    writeFileSync(join(f.root, 'link-target', 'outside.txt'), 'must not appear through the link\n');
    rmSync(join(f.root, 'cache'), { recursive: true });
    symlinkSync(join(f.root, 'link-target'), join(f.root, 'cache'), process.platform === 'win32' ? 'junction' : 'dir');
    const blocked = await settleRealInputs(f.store, { lease: f.lease, paths: ['cache'] });
    expect(blocked.issues).toEqual([expect.objectContaining({ path: 'cache', reason: 'Symbolic links and special files are not supported.' })]);
    expect(f.text('cache/start.txt')).toBe('already ignored\n');
    expect(f.text('cache/outside.txt')).toBeUndefined();

    rmSync(join(f.root, 'cache'));
    writeFileSync(join(f.root, 'cache'), 'regular file replacement\n');
    await reconcileRealInputs(f.store, { lease: f.lease, paths: ['cache/start.txt'] });
    expect(f.text('cache', true)).toBe('regular file replacement\n');
    expect(f.text('cache/start.txt')).toBeUndefined();
  } finally { f.close(); }
});

async function landVerifiedFixture(f: ReturnType<typeof fixture>, delta: Publication['files'][number], fragments: Fragment[], id: string,
  whileReserved?: () => Promise<void>) {
  const identities = f.store.read((board, db) => publicationIdentities(db, board, [delta]));
  const disk = await protectDisk(f.baseline, [delta], { identities });
  try {
    const { ws, original } = f.store.read((board, db) => ({ ws: board.workspace!, original: readVersionRefs(db, board) }));
    const plan: PublicationPlan = { id, kind: 'handoff', sourceGroup: 'writer',
      intent: { kind: 'contribution', attemptId: 'fixture-writer', actorSid: 'fixture', opKey: id, goalId: ws.goalId,
        runEpoch: ws.runEpoch, expectedRevision: ws.goalRev }, executor: { pid: process.pid, providerInstance: 'fixture' },
      expectedMain: ws.head!, realRev: original.real.revision, versionRefs: original, workRev: 0, checkpointId: '', durableSeq: 0, fenceToken: '',
      attemptIds: ['fixture-writer'], selected: fragments, nextTree: [], treeRef: id, remaining: [], checks: [], git: null,
      items: disk.items, receipts: [], state: 'prepared' };
    f.store.mutate((board, db) => preparePublication(board, db, plan), f.lease);
    const diskReceipts = [await disk.apply(0)];
    disk.verify();
    await whileReserved?.();
    f.store.mutate((board, db) => {
      const refs = readVersionRefs(db, board);
      proveDisjointPublication(db, original, refs, [delta]);
      const previousRev = refs.shared.revision;
      const source = { kind: 'test-handoff', id };
      const before = revisionTree(db, f.baseline, previousRev, refs.goalId);
      const tree = new Map(before).set(delta.path, delta.after!);
      insertRevision(db, prepareRevision(f.baseline, id, tree, { goalId: refs.goalId, parent: previousRev, before, source }));
      const realParent = realVersionId(f.baseline.tree, refs.real.revision);
      const realBefore = currentRealTree(db, board, f.baseline);
      insertRevision(db, prepareRevision(f.baseline, realVersionId(f.baseline.tree, id), new Map(realBefore).set(delta.path, delta.after!),
        { goalId: refs.goalId, parent: realParent, before: realBefore, source }));
      const publication: Publication = { batchId: id, publishedRev: id, previousRev, treeRef: id, sourceGroup: 'writer',
        paths: [delta.path], attemptIds: plan.attemptIds, files: [delta], fragments, diskReceipts };
      recordRealPublication(db, board, f.baseline, publication, refs.real.revision);
      (board.publications ??= []).push(publication);
      advanceVersionRefs(db, board, refs, { real: id, shared: id });
      savePublicationPlan(board, db, { ...plan, state: 'published', verified: true, receipts: diskReceipts });
    }, f.lease);
  } finally { await disk.close(); }
}

test('legacy real input history keeps disjoint physical and shared images', async () => {
  const f = fixture('disk');
  try {
    await reconcileRealInputs(f.store, { lease: f.lease });
    const team = Buffer.from('a=4; b=2; c=6\n');
    const object = f.objects.write(team);
    f.store.mutate((board, db) => {
      createPlanGroup(board, 'pausedview');
      createPlanGroup(board, 'retainedview');
      board.groups!.find(group => group.groupId === 'pausedview')!.state = 'paused';
      const virtual = currentRealTree(db, board, f.baseline);
      const before = virtual.get(tracked)!;
      const after = { ...before, size: team.length, object, fileId: '3' };
      const files = [describeDelta({ path: tracked, before: { ...before, fileId: after.fileId }, after }, f.objects)];
      const fragment: Fragment = { id: 'shared-fragment', callId: 'shared-call', seq: 1, revision: 1, status: 'eligible',
        attemptId: 'author', ticketId: 'ticket', member: 'expert', specRev: 1, files, prerequisites: [] };
      const refs = readVersionRefs(db, board);
      insertRevision(db, prepareRevision(f.baseline, 'shared', new Map(virtual).set(tracked, after),
        { goalId: refs.goalId, parent: refs.shared.revision, before: virtual, source: { kind: 'fixture', id: 'batch' } }));
      board.publications = [{ batchId: 'batch', previousRev: f.baseline.tree, publishedRev: 'shared', sourceGroup: 'pausedview',
        files, fragments: [fragment], treeRef: 'shared', paths: [tracked], attemptIds: ['author'], diskReceipts: [] }];
      advanceVersionRefs(db, board, refs, { shared: 'shared' });
    }, f.lease);
    writeFileSync(join(f.root, tracked), 'a=1; b=5; c=7\n');
    await reconcileRealInputs(f.store, { lease: f.lease, paths: [tracked] });
    expect(f.text(tracked)).toBe('a=1; b=5; c=7\n');
    expect(f.text(tracked, true)).toBe('a=4; b=5; c=7\n');
    f.store.read((board, db) => {
      const [physical] = realInputs(db, board), [shared] = externalInputs(db, board);
      expect(physical?.previousRev).toBe(f.baseline.tree);
      expect(shared?.previousRev).toBe('shared');
      expect(shared?.realRevision).toBe(physical?.revision);
      expect(f.objects.read(physical!.files[0]!.before!).toString()).toBe(initial);
      expect(f.objects.read(shared!.files[0]!.before!)).toEqual(team);
    });
  } finally { f.close(); }
});
