import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { linkSync, lstatSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { identity } from '../src/baseline/baseline-git.ts';
import { contributionObjects, describeDelta, type FileDelta } from '../src/collaboration/contribution-replay.ts';
import type { Board } from '../src/planning/model.ts';
import { advanceReal, currentRealPaths, currentRealTree, publicationIdentities, reconcileRealInputs, recordRealPublication,
  settleRealInputs, withPublicationRealIndex, type PreparedPublicationIndex } from '../src/publication/external-input.ts';
import { preparePublication, savePublicationPlan, type PublicationObservation, type PublicationPlan } from '../src/publication/publication-state.ts';
import { inspectPublicationDisk, protectDisk, type DiskItem, type DiskReceipt } from '../src/publication/protected-disk.ts';
import { controlSource, realScanAuthority, type InputScanReply, type InputScanRequest } from '../src/publication/real-scan-request.ts';
import { confirmScannedInputs, externalInputs, realInputs } from '../src/storage/input-history.ts';
import { confirmRealIndex, pendingRealIndexes, realIndexChildren, realIndexCoverage, realIndexIdentityPaths,
  realIndexPaths, stageRealIndex } from '../src/storage/real-index.ts';
import { advanceVersionRefs, assertVersionRefs, readVersionRefs, realVersionId, type VersionRefs } from '../src/storage/version-refs.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { runBackground } from '../src/workspace/background.ts';
import { confirmStagedRevision, insertRevision, prepareRevision, revisionTree } from '../src/workspace/branch-state.ts';
import { cycleWorkspaceRefs, rejectedOperation } from './p2-recovery-fixture.ts';
import { assertProjection, enumerate, pathIndexRepository } from './path-index-fixture.ts';
import { confirmedInput, generated, largePath, scanFixture } from './scan-background-fixture.ts';

const scanner = new URL('../src/publication/real-scan-worker.ts', import.meta.url);

function openIndexedFixture(root: string, source: 'head' | 'disk' = 'head') {
  const baseline = prepareBaseline(root, { legacyCapture: source === 'disk' ? true : undefined });
  const store = openWorkspaceStore(baseline.root);
  store.start('Verify real path index visibility');
  const lease = store.claimCoordinator('fixture');
  store.setBaseline(baseline, lease);
  return { store, lease, baseline };
}

function receiptJournal(store: WorkspaceStore, items: readonly DiskItem[], files: FileDelta[]): PublicationPlan {
  const { ws, refs } = store.read((board, db) => ({ ws: board.workspace!, refs: readVersionRefs(db, board) }));
  const id = crypto.randomUUID();
  return { id, kind: 'handoff', sourceGroup: 'receipt-writer',
    intent: { kind: 'contribution', attemptId: 'writer', actorSid: 'writer', opKey: id,
      goalId: ws.goalId, runEpoch: ws.runEpoch, expectedRevision: ws.goalRev },
    executor: { pid: process.pid, providerInstance: 'fixture' }, expectedMain: ws.head!, realRev: refs.real.revision, versionRefs: refs,
    workRev: 0, checkpointId: '',
    durableSeq: 0, fenceToken: '', attemptIds: [], selected: [], nextTree: [], treeRef: id, remaining: [], checks: [],
    items, receipts: [], state: 'prepared', recovery: { files, authorities: [] } };
}

function fullSample(store: WorkspaceStore) {
  return store.read((board, db) => {
    const ws = board.workspace!;
    return { ...controlSource(ws.root, ws.rootIdentity), goalId: ws.goalId, scan: crypto.randomUUID(), operation: 'sample',
      authority: realScanAuthority(board, db) } satisfies InputScanRequest;
  });
}

function commitIndexFixture(db: Database, board: Board, baseline: Baseline, refs: VersionRefs, plan: PublicationPlan,
  files: FileDelta[], diskReceipts: DiskReceipt[], index: PreparedPublicationIndex) {
  assertVersionRefs(db, board, refs);
  expect(realScanAuthority(board, db)).toBe(index.authority);
  const source = { kind: 'fixture', id: plan.id };
  const before = revisionTree(db, baseline, refs.shared.revision, refs.goalId);
  const next = new Map(before);
  advanceReal(next, files);
  insertRevision(db, prepareRevision(baseline, plan.id, next, { goalId: refs.goalId, parent: refs.shared.revision, before, source }));
  const realBefore = currentRealTree(db, board, baseline);
  const real = new Map(realBefore);
  advanceReal(real, files);
  insertRevision(db, prepareRevision(baseline, realVersionId(baseline.tree, plan.id), real,
    { goalId: refs.goalId, parent: realVersionId(baseline.tree, refs.real.revision), before: realBefore, source }));
  recordRealPublication(db, board, baseline, { batchId: plan.id, files, fragments: [], diskReceipts }, refs.real.revision);
  advanceVersionRefs(db, board, refs, { real: plan.id, shared: plan.id });
  confirmRealIndex(db, board, index.batch, index.digest);
}

function interceptConfirmation(store: WorkspaceStore, hooks: { before?: () => void; after?: () => void }): WorkspaceStore {
  let intercepted = false;
  return { ...store, mutate(change, lease, options) {
    if (intercepted) return store.mutate(change, lease, options);
    intercepted = true;
    hooks.before?.();
    const result = store.mutate(change, lease, options);
    hooks.after?.();
    return result;
  } };
}

const competingScopes = ['disjoint', 'sibling-content', 'exact', 'namespace', 'membership', 'identity', 'index-only', 'spelling'] as const;
test.each(competingScopes.filter(scope => scope !== 'spelling' || process.platform === 'win32'))(
  'a staged scoped scan resolves a concurrent %s input through the physical and shared histories',
  async scope => {
    const eventPath = 'left/watched.txt';
    const watched = scope === 'spelling' ? 'left/Watched.txt' : eventPath;
    const initial = 'watched baseline\n';
    const other = scope === 'sibling-content' ? 'left/other.txt' : 'right/other.txt';
    const concurrent = scope === 'exact' || scope === 'index-only' ? watched
      : scope === 'namespace' || scope === 'membership' ? 'left/added.txt' : scope === 'identity' ? 'right/alias.txt' : other;
    using repo = pathIndexRepository({ [watched]: initial, [other]: 'other baseline\n' });
    const { root, write } = repo;
    const objects = contributionObjects(root);
    const { store, lease } = openIndexedFixture(root);
    try {
      await reconcileRealInputs(store, { lease });
      const before = store.read((board, db) => readVersionRefs(db, board));
      const request = { ...fullSample(store), paths: [concurrent] };
      if (scope === 'identity' || scope === 'index-only') {
        const replacement = '.omp/conductor/same-content';
        write(replacement, initial);
        renameSync(join(root, replacement), join(root, watched));
        if (scope === 'identity') linkSync(join(root, watched), join(root, concurrent));
      } else write(concurrent, 'concurrent input\n');
      const staged = await runBackground<InputScanReply>(scanner, request, {});
      let confirmed = false;
      try {
        const hidden = join(root, '.omp/conductor/held-addition');
        // The waiting directory read misses this future member, and the waiting identity read sees only one link.
        if (scope === 'namespace') renameSync(join(root, concurrent), hidden);
        if (scope === 'identity') rmSync(join(root, concurrent));
        if (scope === 'spelling') rmSync(join(root, watched));
        else write(watched, 'sampled input\n');
        const sampled = enumerate(root, { bytes: true });
        const waiting = interceptConfirmation(store, { before() {
          if (scope === 'namespace') renameSync(hidden, join(root, concurrent));
          if (scope === 'identity') linkSync(join(root, watched), join(root, concurrent));
          store.mutate((board, db) => {
            const { revision, realRevision, logicalRealRevision } =
              confirmScannedInputs(db, board, request.scan, request.authority, staged.prepared!);
            if (revision) {
              confirmStagedRevision(db, revision);
              confirmStagedRevision(db, realRevision!);
              advanceVersionRefs(db, board, before, { shared: revision.revision, real: logicalRealRevision! });
            }
            confirmRealIndex(db, board, request.scan, staged.index!);
          }, lease);
          confirmed = true;
          if (scope !== 'spelling') write(watched, 'latest disk bytes\n');
        } });
        const result = await settleRealInputs(waiting, { lease, paths: [eventPath],
          ...(scope === 'namespace' && { namespaces: ['left'] }) });
        expect(result.issues).toEqual([]);

        // Unchanged sibling names do not invalidate a point scan, even when their contents changed.
        const reused = scope === 'disjoint' || scope === 'sibling-content';
        assertProjection(root, store, reused ? sampled : enumerate(root, { bytes: true }), { reverseIdentities: true });
        const latest = reused ? 'sampled input\n' : 'latest disk bytes\n';
        store.read((board, db) => {
          const refs = readVersionRefs(db, board);
          const real = realInputs(db, board);
          const shared = externalInputs(db, board);
          const sampledPaths = scope === 'identity' ? [watched, concurrent] : [watched];
          const paths = scope === 'index-only' ? [sampledPaths] : [[concurrent], sampledPaths];
          expect(real.map(step => step.files.map(file => file.path).sort())).toEqual(paths);
          expect(shared.map(step => step.files.map(file => file.path).sort())).toEqual(paths);
          for (const [steps, ref, head] of [[real, before.real, refs.real], [shared, before.shared, refs.shared]] as const) {
            const revisions = steps.map(step => step.revision);
            expect(steps.map(step => step.previousRev)).toEqual([ref.revision, ...revisions.slice(0, -1)]);
            expect(head.revision).toBe(revisions.at(-1)!);
            const { before: preimage, after } = steps.at(-1)!.files.find(file => file.path === watched)!;
            expect(objects.read(preimage!).toString()).toBe(scope === 'exact' ? 'concurrent input\n' : initial);
            if (scope === 'spelling') expect(after).toBeNull();
            else expect(objects.read(after!).toString()).toBe(latest);
          }
          expect(shared.map(step => step.realRevision)).toEqual(real.map(step => step.revision));
          expect(pendingRealIndexes(db)).toEqual([]);
        });
        repo.checkGit();
      } finally {
        if (!confirmed) await runBackground(scanner, { ...request, operation: 'discard' } satisfies InputScanRequest, {});
      }
    } finally { store.close(); }
  },
);

test('exhausted scan retries surface a public race without confirming the stale candidate', async () => {
  const watched = 'left/watched', sibling = 'right/sibling', initial = 'original image\n';
  using repo = pathIndexRepository({ [watched]: initial, [sibling]: initial });
  const { root, write } = repo;
  const { store, lease, baseline } = openIndexedFixture(root);
  try {
    await reconcileRealInputs(store, { lease });
    const before = store.read((board, db) => readVersionRefs(db, board));
    const { file } = controlSource(root, baseline.rootIdentity);
    using db = new Database(file, { readwrite: true, strict: true });
    function refreshStamps(path: string) {
      const full = join(root, path);
      utimesSync(full, 1_700_000_000, 1_700_000_000);
      const info = lstatSync(full, { bigint: true });
      const board = store.view();
      const observed = realIndexPaths(db, board, [path])[0]!;
      const scan = crypto.randomUUID();
      const digest = stageRealIndex(db, board, scan, [{ ...observed, mtimeNs: String(info.mtimeNs), ctimeNs: String(info.ctimeNs) }],
        { full: false, signal: new AbortController().signal });
      store.mutate((state, control) => confirmRealIndex(control, state, scan, digest), lease);
    }

    write(watched, 'never confirmed\n');
    let afterBind = false, beforeConfirm = false;
    const racing: WorkspaceStore = { ...store,
      read(query, owner) {
        const value = store.read(query, owner);
        if (!afterBind) {
          afterBind = true;
          refreshStamps(sibling);
        }
        return value;
      },
      mutate(change, owner, options) {
        if (!beforeConfirm) {
          beforeConfirm = true;
          write(watched, initial);
          refreshStamps(watched);
        }
        return store.mutate(change, owner, options);
      },
    };
    const rejected = await rejectedOperation(settleRealInputs(racing, { lease, paths: [watched] }));
    expect(rejected).toMatchObject({ code: 'REAL_INPUT_RACE' });
    expect(beforeConfirm).toBeTrue();
    store.read((board, control) => {
      expect(readVersionRefs(control, board)).toEqual(before);
      expect(realInputs(control, board)).toEqual([]);
      expect(externalInputs(control, board)).toEqual([]);
      expect(pendingRealIndexes(control)).toEqual([]);
    });
    assertProjection(root, store, enumerate(root, { bytes: true }));
  } finally { store.close(); }
});

test('a lost confirmation reply resolves the committed scan without applying it again', async () => {
  using f = scanFixture(1, 64);
  const { store, lease } = openIndexedFixture(f.root, 'disk');
  try {
    await reconcileRealInputs(store, { lease });
    const before = store.read((board, db) => readVersionRefs(db, board));
    const expected = f.rewrite(1, f.initial, [largePath]).get(largePath)!;
    let dropped = false;
    const lost = interceptConfirmation(store, { after() { dropped = true; throw new Error('Lost the reply after commit'); } });
    const result = await settleRealInputs(lost, { lease, paths: [largePath], watermark: 8 });
    expect(dropped).toBeTrue();
    expect(result.watermark).toBe(8);
    expect(result.issues).toEqual([]);
    store.read((board, db) => {
      const after = readVersionRefs(db, board);
      expect([after.real.seq, after.shared.seq]).toEqual([before.real.seq + 1, before.shared.seq + 1]);
      expect(realInputs(db, board).map(step => [step.previousRev, step.revision])).toEqual([[before.real.revision, after.real.revision]]);
      expect(externalInputs(db, board).map(step => [step.previousRev, step.revision, step.realRevision]))
        .toEqual([[before.shared.revision, after.shared.revision, after.real.revision]]);
      expect(realIndexPaths(db, board, [largePath])[0]?.entry).toMatchObject(expected);
      expect(pendingRealIndexes(db)).toEqual([]);
    });
  } finally { store.close(); }
});

test('a staged real scan cannot confirm after both reference IDs return to their original positions', async () => {
  using f = scanFixture(1, 64);
  const { store, lease, baseline } = openIndexedFixture(f.root, 'disk');
  try {
    await reconcileRealInputs(store, { lease });
    const before = store.read((board, db) => ({
      refs: readVersionRefs(db, board), index: realIndexPaths(db, board, [largePath])[0],
    }));
    const newEntry = f.rewrite(1, f.initial, [largePath]).get(largePath)!;
    let cycled = false;
    const raced = await rejectedOperation(reconcileRealInputs(store, { lease, paths: [largePath], onProgress(progress) {
      if (cycled || progress.stage !== 'stage') return;
      cycled = true;
      store.mutate((board, db) => cycleWorkspaceRefs(db, board, baseline), lease);
    } }));
    expect(raced).toMatchObject({ code: 'REAL_INPUT_RACE' });
    store.read((board, db) => {
      expect(readVersionRefs(db, board)).toMatchObject({
        real: { revision: before.refs.real.revision, seq: before.refs.real.seq + 2 },
        shared: { revision: before.refs.shared.revision, seq: before.refs.shared.seq + 2 },
      });
      expect(realInputs(db, board)).toEqual([]);
      expect(externalInputs(db, board)).toEqual([]);
      expect(realIndexPaths(db, board, [largePath])[0]).toEqual(before.index);
      expect(pendingRealIndexes(db)).toEqual([]);
    });
    await reconcileRealInputs(store, { lease, paths: [largePath] });
    store.read((board, db) => {
      expect(realIndexPaths(db, board, [largePath])[0]?.entry).toMatchObject(newEntry);
      expect(realInputs(db, board).map(step => step.files.map(file => file.path))).toEqual([[largePath]]);
    });
  } finally { store.close(); }
});

test('a replacement with the same bytes updates only the index, and a stopped epoch gap requires fresh proof', async () => {
  using f = scanFixture(2, 64);
  const { store, lease, baseline } = openIndexedFixture(f.root, 'disk');
  let successor: WorkspaceStore | undefined;
  try {
    expect(store.read((board, db) => realIndexCoverage(board, db))).toBeFalse();
    await reconcileRealInputs(store, { lease });
    const first = store.view();
    const initial = store.read((board, db) => realIndexPaths(db, board, [largePath])[0]!);
    expect(first.workspace!.realIndex?.rootIdentity).toBe(baseline.rootIdentity);
    expect(initial.identity).toBe(identity(lstatSync(join(baseline.root, largePath), { bigint: true })));
    const before = confirmedInput(f.root);
    const replacement = join(baseline.root, generated, 'same-bytes-replacement');
    writeFileSync(replacement, readFileSync(join(baseline.root, largePath)));
    renameSync(replacement, join(baseline.root, largePath));
    await reconcileRealInputs(store, { lease, paths: [largePath] });
    const after = confirmedInput(f.root);
    expect([after.head, after.real, after.realSteps, after.externalSteps, after.revisions])
      .toEqual([before.head, before.real, before.realSteps, before.externalSteps, before.revisions]);
    store.read((board, db) => {
      const current = realIndexPaths(db, board, [largePath])[0]!;
      expect(current.entry).toEqual(initial.entry);
      expect(current.identity).not.toBe(initial.identity);
      expect(current.sequence).toBeGreaterThan(initial.sequence);
      expect(current.parentVersion).toBeGreaterThan(initial.parentVersion);
      expect(realIndexIdentityPaths(db, board, initial.identity!)).toEqual([]);
      expect(realIndexIdentityPaths(db, first, initial.identity!)).toEqual([largePath]);
      expect(realIndexChildren(db, board, generated).map(row => basename(row.path))).toContain(basename(largePath));
    });

    const orphan = fullSample(store);
    const { index } = await runBackground<InputScanReply>(scanner, orphan, {});
    expect(index).toMatch(/^[a-f0-9]{64}$/);
    store.read((board, db) => expect(pendingRealIndexes(db).map(row => row.batch)).toContain(orphan.scan));
    store.releaseCoordinator(lease);
    successor = openWorkspaceStore(baseline.root);
    const next = successor.claimCoordinator('next');
    const expected = f.rewrite(1, f.initial, [largePath]).get(largePath)!;
    await reconcileRealInputs(successor, { lease: next });
    successor.read((board, db) => {
      expect(realIndexCoverage(board, db)).toBeTrue();
      expect(realIndexPaths(db, board, [largePath])[0]?.entry).toMatchObject(expected);
      expect(pendingRealIndexes(db)).toEqual([]);
      expect(realInputs(db, board).map(step => step.files.map(file => file.path))).toEqual([[largePath]]);
    });
    f.checkGit();
  } finally { successor?.close(); store.close(); }
});

const diskTest = test.skipIf(!['win32', 'linux', 'darwin'].includes(process.platform));
diskTest('a staged full scan cannot overwrite a later physical team receipt; rescanning distinguishes the user input', async () => {
  using f = scanFixture(2, 64);
  const { store, lease, baseline } = openIndexedFixture(f.root, 'disk');
  try {
    await reconcileRealInputs(store, { lease });
    const old = store.view();
    const teamPath = [...f.initial.keys()].find(path => path !== largePath)!;
    const user = f.rewrite(2, f.initial, [largePath]).get(largePath)!;
    const sample = fullSample(store);
    try {
      const staged = await runBackground<InputScanReply>(scanner, sample, {});
      expect(staged.index).toMatch(/^[a-f0-9]{64}$/);
      expect(staged.prepared).toMatch(/^[a-f0-9]{64}$/);
      const before = store.read((board, db) => currentRealPaths(db, board, baseline, [teamPath]).get(teamPath)!);
      const objects = contributionObjects(baseline.root);
      const bytes = Buffer.from('the physical team result\n');
      const after = { ...before, size: bytes.length, object: objects.write(bytes), fileId: '1024' };
      const files = [describeDelta({ path: teamPath, before, after }, objects)];
      const identities = store.read((board, db) => publicationIdentities(db, board, files));
      const disk = await protectDisk(baseline, files, { identities });
      try {
        const plan = receiptJournal(store, disk.items, files);
        const { id } = plan;
        store.mutate((board, db) => preparePublication(board, db, plan), lease);
        const receipt = await disk.apply(0);
        plan.receipts.push(receipt);
        plan.state = 'applying';
        store.mutate((board, db) => savePublicationPlan(board, db, plan), lease);
        const authority = store.read(realScanAuthority);
        await withPublicationRealIndex(baseline, plan.intent.goalId, id, authority, false, index => {
          disk.verify();
          store.mutate((board, db) => {
            commitIndexFixture(db, board, baseline, plan.versionRefs!, plan, files, [receipt], index);
            savePublicationPlan(board, db, { ...plan, state: 'published' });
          }, lease);
        });
        expect(() => store.mutate((board, db) => confirmRealIndex(db, board, sample.scan, staged.index!), lease))
          .toThrow('no longer extends');
        store.read((board, db) => {
          expect(realIndexPaths(db, old, [teamPath])[0]?.entry).toEqual(before);
          expect(realIndexCoverage(board, db)).toBeTrue();
          expect(realIndexPaths(db, board, [teamPath])[0]).toMatchObject({ entry: after, identity: receipt.afterIdentity });
          expect(realIndexPaths(db, board, [largePath])[0]?.entry).toMatchObject(f.initial.get(largePath)!);
        });
      } finally { await disk.close(); }
      expect(readFileSync(join(baseline.root, teamPath))).toEqual(bytes);
    } finally { await runBackground(scanner, { ...sample, operation: 'discard' }, {}); }
    await reconcileRealInputs(store, { lease });
    store.read((board, db) => {
      expect(realIndexPaths(db, board, [largePath])[0]?.entry).toMatchObject(user);
      expect(realInputs(db, board).map(step => step.files.map(file => file.path))).toEqual([[teamPath], [largePath]]);
      expect(externalInputs(db, board).flatMap(step => step.files.map(file => file.path))).toEqual([largePath]);
      expect(pendingRealIndexes(db)).toEqual([]);
    });
    f.checkGit();
  } finally { store.close(); }
});

diskTest('partial recovery indexes only the physically verified subset of its durable plan', async () => {
  using f = scanFixture(1, 64);
  const { store, lease, baseline } = openIndexedFixture(f.root, 'disk');
  try {
    await reconcileRealInputs(store, { lease });
    const paths = [...f.initial.keys()];
    const previous = store.read((board, db) => currentRealPaths(db, board, baseline, paths));
    const objects = contributionObjects(baseline.root);
    const files = paths.map((path, i) => {
      const before = previous.get(path)!;
      const bytes = Buffer.from(`Planned result ${i}\n`);
      const after = { ...before, object: objects.write(bytes), size: bytes.length };
      return describeDelta({ path, before, after }, objects);
    });
    const identities = store.read((board, db) => publicationIdentities(db, board, files));
    const disk = await protectDisk(baseline, files, { identities });
    const plan = receiptJournal(store, disk.items, files);
    try {
      store.mutate((board, db) => preparePublication(board, db, plan), lease);
      plan.receipts.push(await disk.apply(0));
      plan.state = 'recovery_required';
      store.mutate((board, db) => savePublicationPlan(board, db, plan), lease);
    } finally { await disk.close(); }
    const receipt = plan.receipts[0]!;
    const inspection = inspectPublicationDisk(baseline, files, plan.items, { identities });
    try {
      const rows = plan.items.map((item, i): PublicationObservation => {
        const observed = inspection.observations[i]!;
        expect(observed.issue).toBeUndefined();
        expect(observed.live).toMatchObject(i === 0 ?
          { identity: receipt.afterIdentity, fingerprint: item.afterFingerprint } :
          { identity: item.beforeIdentity, fingerprint: item.beforeFingerprint });
        return { path: item.path, index: i, disk: observed, ...(i === 0 ? { state: 'applied', receipt } : { state: 'not_started' }) };
      });
      inspection.verify();
      plan.recovery!.observed = rows;
      store.mutate((board, db) => savePublicationPlan(board, db, plan), lease);
      const effects = files.filter(file => file.path === receipt.path);
      const authority = store.read(realScanAuthority);
      await withPublicationRealIndex(baseline, plan.intent.goalId, plan.id, authority, true, index => {
        inspection.verify();
        store.mutate((board, db) => {
          commitIndexFixture(db, board, baseline, plan.versionRefs!, plan, effects, [receipt], index);
          savePublicationPlan(board, db, { ...plan, state: 'aborted_partial' });
        }, lease);
      });
      store.read((board, db) => {
        expect(realIndexCoverage(board, db)).toBeTrue();
        const rows = realIndexPaths(db, board, paths);
        expect(rows.find(row => row.path === receipt.path)?.entry).toEqual(effects[0]!.after);
        const untouched = paths.find(path => path !== receipt.path)!;
        expect(rows.find(row => row.path === untouched)?.entry).toEqual(previous.get(untouched)!);
        expect(realInputs(db, board).map(step => step.files)).toEqual([effects]);
      });
    } finally { inspection.close(); }
    f.checkGit();
  } finally { store.close(); }
});
