import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { captureProject } from '../src/baseline/baseline-capture.ts';
import { digest, git, inspectRepository } from '../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { overlayTree } from '../src/collaboration/contribution-replay.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { mainBranchId } from '../src/planning/names.ts';
import { NtfsHandles } from '../src/publication/protected-ntfs.ts';
import { deliverTeam, readTeamDelivery } from '../src/publication/team-delivery.ts';
import { blobLimit } from '../src/storage/content-object-files.ts';
import { readContent } from '../src/storage/content-objects.ts';
import { prepareGitDeltaGrant, protectGitCapture, verifyGitDeltaProtection } from '../src/storage/git-protection.ts';
import { processIdentity } from '../src/storage/process-identity.ts';
import { insertRevision, prepareVersionStart, revisionEntry } from '../src/storage/version-store.ts';
import { collectWorkspaceObjects, reclaimWorkspaceCheckpoints } from '../src/storage/workspace-collection.ts';
import { previewWorkspaceCleanup, removeWorkspaces } from '../src/storage/workspace-management.ts';
import { openNamedTeam, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { prepareStartupBaseline } from '../src/tools/project.ts';
import { saveBranch } from '../src/workspace/branch-engine.ts';
import type { Workspace } from '../src/workspace/workspace.ts';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'git-retention-'));
  git(root, ['init', '-b', 'main', '--template=']).check();
  function commit(bytes: string | Buffer) {
    writeFileSync(join(root, 'tracked'), bytes);
    git(root, ['add', '--', 'tracked']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m',
      typeof bytes === 'string' ? bytes : 'binary fixture']).check();
    return git(root, ['rev-parse', 'HEAD']).text();
  }
  const stores: WorkspaceStore[] = [];
  function named(name: string) {
    const store = openNamedTeam(root, name, 'Retain git inputs');
    stores.push(store);
    return store;
  }
  const store = named('Atlas');
  const db = new Database(join(root, '.omp', 'conductor', 'state.db'), { strict: true });
  const refs = () => git(root, ['for-each-ref', '--format=%(refname)', 'refs/omp-conductor/baselines']).text();
  return { root, commit, named, refs, store, db, [Symbol.dispose]() {
    db.close();
    for (const item of stores) item.close();
    rmSync(root, { recursive: true, force: true });
  } };
}

function readFromBoundRoot({ root, worktreeCapabilities }: Baseline, object: string) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || worktreeCapabilities?.volume?.fileSystem !== 'NTFS') {
    return readContent(root, object);
  }
  const nt = new NtfsHandles();
  try {
    const drive = parse(root).root;
    let directory = nt.drive(drive);
    for (const leaf of root.slice(drive.length).split('\\').filter(Boolean)) {
      directory = nt.child(directory, leaf, join(directory.path, leaf), true, 'read', false);
    }
    const volumeRoot = nt.volumePath(directory);
    expect(volumeRoot).toMatch(/^\\\\\?\\Volume\{/i);
    return readContent(volumeRoot, object);
  } finally { nt.close(); }
}

function removeFixtureTeam(root: string, id: string, discardWork = false) {
  const selection = new Set([id]);
  const preview = previewWorkspaceCleanup(root, { id });
  expect(removeWorkspaces(preview, selection, discardWork ? selection : new Set())[0]).toMatchObject({ id, state: 'removed' });
}

function collectFixtureObjects(root: string) {
  const preview = collectWorkspaceObjects(root);
  collectWorkspaceObjects(root, preview.approval);
}

test.each(['intent', 'pin'] as const)('stopped capture after %s reclaims only its own reference', phase => {
  using f = fixture();
  const { root, store, db, refs } = f;
  const oid = f.commit('base');
  const lease = store.claimCoordinator('owner');
  const authority = store.reserveBaselineCapture(lease);
  const foreign = 'refs/omp-conductor/baselines/other-project';
  git(root, ['update-ref', foreign, oid]).check();
  const protect = () => protectGitCapture(db, authority, inspectRepository(root), () => {
    store.assertBaselineCapture(authority);
    if (phase === 'intent' && db.query('SELECT 1 FROM workspace_git_protections').get()) throw new Error('interrupted before ref creation');
  });
  if (phase === 'intent') expect(protect).toThrow('interrupted before ref creation');
  else {
    protect();
    expect(refs()).toContain(authority.id);
  }
  const stopped = processIdentity(process.pid) === '1' ? '2' : '1';
  db.run("UPDATE goals SET snapshot=json_set(snapshot,'$.board.workspace.coordinator.identity',?)", [stopped]);
  expect(() => store.discardBaselineCapture(authority)).toThrow();
  expect(db.query('SELECT id FROM workspace_git_protections').get()).toEqual({ id: authority.id });
  const recovery = store.beginEpochRecovery(() => {})!;
  expect(store.finishEpochRecovery(recovery, () => {})).toBe(true);
  expect(refs()).toBe(foreign);
  expect(db.query('SELECT id FROM workspace_git_protections').get()).toBeNull();
  expect(db.query('SELECT id FROM workspace_baseline_captures').get()).toBeNull();
  expect(() => store.baseline()).toThrow('not fixed');
});

test('worker cancellation runs compare-delete after protection, and a retry retains the original commit after rewrite and GC', async () => {
  using f = fixture();
  const { root, store, refs, db } = f;
  const initial = f.commit('original');
  const lease = store.claimCoordinator('first');
  const cancel = new AbortController();
  await expect(captureProject(store, lease, { signal: cancel.signal, onProgress({ stage }) {
    if (stage === 'baseline-protected') cancel.abort(new Error('cancel while pinned'));
  } })).rejects.toThrow('cancel while pinned');
  expect(refs()).toBe('');
  expect(db.query('SELECT goal_id FROM workspace_baselines').get()).toBeNull();
  await captureProject(store, lease);
  const ref = refs();
  expect(git(root, ['rev-parse', ref]).text()).toBe(initial);
  store.releaseCoordinator(lease);
  git(root, ['update-ref', '-d', 'refs/heads/main', initial]).check();
  const current = f.commit('replacement');
  git(root, ['reflog', 'expire', '--expire=now', '--all']).check();
  git(root, ['gc', '--prune=now']).check();
  const next = store.claimCoordinator('second');
  store.verifyBaselineSources(next);
  const entry = store.baseline().entries.find(item => item.path === 'tracked')!;
  expect(readContent(root, entry.object!).toString()).toBe('original');
  git(root, ['update-ref', '-d', ref, initial]).check();
  store.verifyBaselineSources(next);
  expect(git(root, ['rev-parse', ref]).text()).toBe(initial);
  git(root, ['update-ref', ref, current, initial]).check();
  expect(() => store.verifyBaselineSources(next)).toThrow(/protection .*changed/);
  expect(git(root, ['rev-parse', ref]).text()).toBe(current);
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(current);
}, 15_000);

test('a swapped staged Git binding rolls back the baseline and releases its reservation', async () => {
  using f = fixture();
  f.commit('base');
  const lease = f.store.claimCoordinator('owner');
  await expect(captureProject(f.store, lease, { onProgress({ stage }) {
    if (stage === 'baseline-staged') {
      f.db.run("UPDATE workspace_baseline_payloads SET payload=json_set(payload,'$.targetRef','refs/heads/other') WHERE goal_id=?", [lease.goalId]);
    }
  } })).rejects.toThrow('staged baseline payload is missing or changed');
  expect(f.store.view().workspace?.baselineId).toBeUndefined();
  expect(f.db.query('SELECT 1 FROM workspace_baselines').get()).toBeNull();
  expect(f.refs()).toBe('');
});

test.each(['missing', 'damaged'] as const)('a %s staged shared manifest prevents acceptance and releases the pin', async damage => {
  using f = fixture();
  f.commit('base');
  const lease = f.store.claimCoordinator('owner');
  await expect(captureProject(f.store, lease, { onProgress({ stage }) {
    if (stage !== 'baseline-staged') return;
    if (damage === 'missing') f.db.exec('DELETE FROM workspace_git_manifests');
    else f.db.exec("UPDATE workspace_git_manifests SET payload='{}'");
  } })).rejects.toThrow(/Git manifest/i);
  expect(f.store.view().workspace?.baselineId).toBeUndefined();
  expect(f.db.query('SELECT 1 FROM workspace_baselines').get()).toBeNull();
  expect(f.db.query('SELECT 1 FROM workspace_git_protections').get()).toBeNull();
  expect(f.refs()).toBe('');
});

test('a branch update between direct inspection and pin creation rejects the unstamped HEAD', () => {
  using f = fixture();
  const initial = f.commit('original');
  const replacement = f.commit('replacement');
  git(f.root, ['update-ref', 'refs/heads/main', initial, replacement]).check();
  const lease = f.store.claimCoordinator('first');
  const base = prepareBaseline(f.root);
  let advanced = false;
  const concurrent: WorkspaceStore = { ...f.store, assertBaselineCapture(authority) {
    f.store.assertBaselineCapture(authority);
    if (!advanced && f.db.query('SELECT 1 FROM workspace_git_protections WHERE id=?').get(authority.id)) {
      git(f.root, ['update-ref', 'refs/heads/main', replacement, initial]).check();
      advanced = true;
    }
  } };
  expect(() => concurrent.setBaseline(base, lease)).toThrow(/reference changed/);
  expect(git(f.root, ['rev-parse', 'HEAD']).text()).toBe(replacement);
  expect(f.refs()).toBe('');
  expect(f.store.view().workspace?.baselineId).toBeUndefined();
});

test('resume source verification observes cancellation and rejects a lease lost after worker verification', async () => {
  using f = fixture();
  f.commit('accepted');
  const lease = f.store.claimCoordinator('first');
  await captureProject(f.store, lease);
  const refs = f.refs();
  const abort = new AbortController();
  const owner = { root: f.root, store: f.store, lease };
  await expect(prepareStartupBaseline(owner, { signal: abort.signal, onProgress({ stage }) {
    if (stage === 'verifying-baseline-sources') abort.abort(new Error('stop resume'));
  } })).rejects.toThrow('stop resume');
  await expect(prepareStartupBaseline(owner, { onProgress({ stage }) {
    if (stage === 'baseline-sources-verified') f.store.releaseCoordinator(lease);
  } })).rejects.toThrow(/lease is not current/);
  expect(f.store.view().workspace?.coordinator).toBeUndefined();
  await prepareStartupBaseline({ ...owner, lease: f.store.claimCoordinator('next') });
  expect(f.refs()).toBe(refs);
}, 15_000);

test('epoch-zero direct acceptance rejects stale inputs, and missing Git blobs cannot resume from disk', () => {
  using f = fixture();
  const { root, store, refs } = f;
  f.commit('retained');
  const candidate = prepareBaseline(root);
  writeFileSync(join(root, '.gitignore'), 'changed while accepting');
  expect(() => store.setBaseline(candidate)).toThrow(/gitignore changed/);
  expect(refs()).toBe('');
  rmSync(join(root, '.gitignore'));
  store.setBaseline(candidate);
  const lease = store.claimCoordinator('first');
  const oid = candidate.headTree.entries[0]!.oid;
  rmSync(join(root, '.git', 'objects', oid.slice(0, 2), oid.slice(2)));
  expect(() => store.verifyBaselineSources(lease)).toThrow(/Git.*blob|Git.*source/);
  expect(readFileSync(join(root, 'tracked'), 'utf8')).toBe('retained');
});

test('D1 grants exclude pending, mismatched, and unprotected Git sources', () => {
  using f = fixture();
  const { root, store, db } = f;
  const commit = f.commit(Buffer.alloc(blobLimit + 17, 0x41));
  const baseline = prepareBaseline(root);
  const entry = baseline.headTree.entries[0]!;
  const { commonDir, commonIdentity, objectFormat } = baseline.repository;
  const source = { digest: entry.object!, size: entry.size, oid: entry.oid,
    common_dir: commonDir, common_identity: commonIdentity, object_format: objectFormat };
  const lease = store.claimCoordinator('owner');
  const pending = store.reserveBaselineCapture(lease);
  protectGitCapture(db, pending, inspectRepository(root), () => store.assertBaselineCapture(pending));
  expect(f.refs()).toContain(pending.id);
  expect(prepareGitDeltaGrant(baseline, lease.goalId, undefined)).toBeUndefined();
  expect(() => prepareGitDeltaGrant(baseline, lease.goalId, pending.id)).toThrow(/accepted Git delta grant/);
  expect(() => verifyGitDeltaProtection(root, baseline.rootIdentity, source, pending.id, commit)).toThrow(/Git delta protection/);
  store.discardBaselineCapture(pending);

  store.setBaseline(baseline, lease);
  const pin = store.view().workspace!.gitProtection!;
  expect(prepareGitDeltaGrant(store.baseline(), lease.goalId, pin)).toEqual({ pin, commit, blobs: [entry.oid] });
  const next = f.commit(Buffer.alloc(blobLimit + 17, 0x42));
  const foreignOid = git(root, ['rev-parse', 'HEAD:tracked']).text();
  expect(() => verifyGitDeltaProtection(root, baseline.rootIdentity, { ...source, oid: foreignOid }, pin, commit)).toThrow(/outside protected commit/);
  expect(() => verifyGitDeltaProtection(root, baseline.rootIdentity, source, pin, next)).toThrow(/Git delta protection/);
  expect(() => prepareGitDeltaGrant({ ...baseline, headTree: { ...baseline.headTree, entries: [{ ...entry, oid: foreignOid }] } },
    lease.goalId, pin)).toThrow(/outside the accepted commit/);
  const ref = f.refs();
  db.run('UPDATE workspace_git_protections SET oid=? WHERE id=?', [next, pin]);
  git(root, ['update-ref', '--no-deref', ref, next, commit]).check();
  expect(() => verifyGitDeltaProtection(root, baseline.rootIdentity, { ...source, oid: foreignOid }, pin, next))
    .toThrow(/accepted workspace baseline/);
  db.run('UPDATE workspace_git_protections SET oid=? WHERE id=?', [commit, pin]);
  git(root, ['update-ref', '--no-deref', ref, commit, next]).check();
  const recheck = verifyGitDeltaProtection(root, baseline.rootIdentity, source, pin, commit);
  git(root, ['update-ref', '--no-deref', '-d', ref, commit]).check();
  expect(recheck).toThrow(/protection is missing/);
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(next);
});

test('removed Git pin survives repack and collection until the last D1 dependency retires', () => {
  using f = fixture();
  const { root, store } = f;
  const bytes = Buffer.alloc(blobLimit + 32, 0x61);
  bytes[0] = 0x80;
  const commit = f.commit(bytes);
  const first = store.claimCoordinator('first');
  store.setBaseline(prepareBaseline(root), first);
  const baseline = store.baseline();
  const pinnedRef = f.refs();
  const pin = store.view().workspace!.gitProtection!;
  const base = baseline.headTree.entries[0]!;
  const indexFile = join(root, '.git', 'index');

  git(root, ['update-ref', '-d', 'refs/heads/main', commit]).check();
  const later = f.commit('a different baseline');
  const index = readFileSync(indexFile);
  const second = f.named('Birch');
  const lease = second.claimCoordinator('second');
  second.setBaseline(prepareBaseline(root), lease);
  const fixed = second.baseline();
  expect(fixed.head).toBe(later);
  const currentRef = f.refs().split(/\r?\n/).find(ref => ref !== pinnedRef)!;
  expect(currentRef).toBeTruthy();

  // Independent pure-truncation D1 vectors; only one is rooted in the other team's history.
  const vectors = [bytes.subarray(0, -1), bytes.subarray(0, -2)];
  const target = digest(vectors[0]!);
  const orphan = digest(vectors[1]!);
  using objects = new Database(join(root, '.omp', 'conductor', 'objects.db'), { strict: true });
  for (const body of vectors) {
    const object = digest(body), size = body.length;
    const seal = digest(`D1\n${[object, size, 1, base.object, base.size, size, pin, commit, base.oid].join('\n')}\n`);
    objects.run(`INSERT INTO content_deltas
      (digest,size,version,base_kind,base_digest,base_size,visible,git_pin,git_commit,git_oid,ranges,seal)
      VALUES (?,?,1,1,?,?,?,?,?,?,X'',?)`, [object, size, base.object, base.size, size, pin, commit, base.oid, seal]);
  }
  const revision = 'inherited-delta';
  second.mutate((_board, db) => {
    const entries = overlayTree(fixed.entries, [{ path: 'inherited', mode: 0o100644, object: target, size: vectors[0]!.length }]);
    insertRevision(db, prepareVersionStart(fixed, revision, entries, lease.goalId, { kind: 'fixture', id: revision }));
  }, lease);
  function hasDelta(object: string) {
    return objects.query('SELECT 1 FROM content_deltas WHERE digest=?').get(object) !== null;
  }

  expect(readFromBoundRoot(baseline, target)).toEqual(vectors[0]);
  store.mutate(board => { board.closed = true; }, first);
  store.releaseCoordinator(first);
  removeFixtureTeam(root, first.goalId);
  expect(f.refs().split(/\r?\n/).sort()).toEqual([pinnedRef, currentRef].sort());
  git(root, ['reflog', 'expire', '--expire=now', '--all']).check();
  git(root, ['pack-refs', '--all']).check();
  git(root, ['gc', '--prune=now']).check();
  expect(readFromBoundRoot(baseline, target)).toEqual(vectors[0]);
  expect(() => collectWorkspaceObjects(root)).toThrow(/writers|mounts/);

  second.mutate(board => { board.closed = true; }, lease);
  second.releaseCoordinator(lease);
  collectFixtureObjects(root);
  expect(hasDelta(orphan)).toBe(false);
  expect(hasDelta(target)).toBe(true);
  expect(reclaimWorkspaceCheckpoints(root).pending).toEqual([]);
  expect(f.refs()).toContain(pinnedRef);
  expect(readContent(root, target)).toEqual(vectors[0]);

  removeFixtureTeam(root, lease.goalId);
  expect(f.refs()).toBe(pinnedRef);
  collectFixtureObjects(root);
  expect(hasDelta(target)).toBe(false);
  expect(f.refs()).toBe(pinnedRef);
  expect(reclaimWorkspaceCheckpoints(root).pending).toEqual([]);
  expect(f.refs()).toBe('');
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(later);
  expect(readFileSync(indexFile)).toEqual(index);
}, 15_000);

const native = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' ||
  !(process.platform === 'win32' ? process.arch === 'x64' :
    ['linux', 'darwin'].includes(process.platform) && ['x64', 'arm64'].includes(process.arch)));

async function onMountedMain(store: WorkspaceStore, lease: WorkspaceLease, use: (cwd: string, workspace: Workspace, group: string) => Promise<void>) {
  const owner = new WorkspaceOwner(store, store.baseline().root, lease, lease.session, 'Main');
  try {
    const { cwd } = await owner.prepareCoordinator();
    const workspace = await owner.ensureProvider();
    await use(cwd, workspace, mainBranchId(store.view()));
  } finally { await owner.drain(); }
}

function patchMountedFile(file: string, offset: number, bytes: Buffer) {
  const fd = openSync(file, 'r+');
  try { expect(writeSync(fd, bytes, 0, bytes.length, offset)).toBe(bytes.length); }
  finally { closeSync(fd); }
}

native('reverting inherited Git delta without a grant preserves an archived full object', async () => {
  using f = fixture();
  const { root, store: first, db } = f;
  const seed = Buffer.alloc(4 * blobLimit, 0x41);
  const base = digest(seed);
  const offset = 32 * 1024, patch = Buffer.alloc(4096, 0x42);
  const edited = Buffer.from(seed);
  patch.copy(edited, offset);
  const target = digest(edited);
  const firstHead = f.commit(seed);
  const a = first.claimCoordinator('seed-owner');
  first.setBaseline(prepareBaseline(root), a);
  const pin = first.view().workspace!.gitProtection!;
  const oldRef = f.refs();
  using objects = new Database(join(root, '.omp', 'conductor', 'objects.db'), { readonly: true, strict: true });
  const delta = objects.query<{ git_pin: string; git_commit: string; base_digest: string; seal: string }, [string]>(
    'SELECT git_pin,git_commit,base_digest,seal FROM content_deltas WHERE digest=?');
  const full = objects.query<{ full_kind: number; size: number }, [string]>('SELECT full_kind,size FROM content_objects WHERE digest=?');
  await onMountedMain(first, a, async (cwd, workspace, group) => {
    patchMountedFile(join(cwd, 'tracked'), offset, patch);
    const saved = await saveBranch(first, workspace, a, group, a.session, ['tracked'], 'seed-delta');
    expect(saved.state).toBe('saved');
    expect(revisionEntry(db, first.baseline(), saved.head, 'tracked', a.goalId)?.object).toBe(target);
  });
  const inherited = delta.get(target);
  expect(inherited).toMatchObject({ git_pin: pin, git_commit: firstHead, base_digest: base });
  expect(full.get(base)).toBeNull();
  expect(full.get(target)).toBeNull();

  git(root, ['update-ref', '-d', 'refs/heads/main', firstHead]).check();
  const secondHead = f.commit('a baseline without the Git source');
  const index = readFileSync(join(root, '.git', 'index'));
  const second = f.named('Birch');
  const b = second.claimCoordinator('reverse-owner');
  second.setBaseline(prepareBaseline(root), b);
  const fixed = second.baseline();
  expect(fixed.head).toBe(secondHead);
  expect(fixed.headTree.entries.some(entry => entry.object === base)).toBe(false);
  expect(prepareGitDeltaGrant(fixed, b.goalId, second.view().workspace!.gitProtection)).toBeUndefined();

  const path = 'inherited.bin', opKey = 'deliver-independent-revert';
  await onMountedMain(second, b, async (cwd, workspace, group) => {
    const file = join(cwd, path);
    writeFileSync(file, edited);
    const copied = await saveBranch(second, workspace, b, group, b.session, [path], 'reuse-delta');
    expect(copied.state).toBe('saved');
    expect(revisionEntry(db, fixed, copied.head, path, b.goalId)?.object).toBe(target);
    expect(delta.get(target)).toEqual(inherited);
    expect(full.get(target)).toBeNull();

    patchMountedFile(file, offset, seed.subarray(offset, offset + patch.length));
    const reversed = await saveBranch(second, workspace, b, group, b.session, [path], 'reverse-delta');
    expect(reversed.state).toBe('saved');
    expect(revisionEntry(db, fixed, reversed.head, path, b.goalId)?.object).toBe(base);
    expect(delta.get(base)).toBeNull();
    expect(full.get(base)).toEqual({ full_kind: 0, size: seed.length });
    expect(readFileSync(join(root, '.omp', 'conductor', 'objects', base))).toEqual(seed);
    expect(await deliverTeam(second, b, [path], opKey)).toMatchObject({ state: 'delivered', accepted: [path], written: [path] });
  });

  for (const [team, goalId] of [[first, a.goalId], [second, b.goalId]] as const) {
    const closer = team.claimCoordinator('fixture-removal');
    team.mutate(board => { board.closed = true; }, closer);
    team.releaseCoordinator(closer);
    removeFixtureTeam(root, goalId, true);
  }
  expect(reclaimWorkspaceCheckpoints(root).pending).toEqual([]);
  expect(f.refs()).toContain(oldRef);
  collectFixtureObjects(root);
  expect(delta.get(target)).toBeNull();
  expect(reclaimWorkspaceCheckpoints(root).pending).toEqual([]);
  expect(f.refs()).toBe('');
  git(root, ['reflog', 'expire', '--expire=now', '--all']).check();
  git(root, ['gc', '--prune=now']).check();
  expect(git(root, ['cat-file', '-e', firstHead]).code).not.toBe(0);
  expect(readTeamDelivery(db, b.goalId, opKey)).toMatchObject({ state: 'delivered', accepted: [path] });
  const archived = db.query<{ object: string }, [string, string]>(`SELECT json_extract(payload,'$.landed[0].team.object') AS object
    FROM workspace_team_deliveries WHERE goal_id=? AND op_key=?`).get(b.goalId, opKey);
  expect(archived?.object).toBe(base);
  expect(full.get(base)).toEqual({ full_kind: 0, size: seed.length });
  expect(readContent(root, base, seed.length)).toEqual(seed);
  expect(readFileSync(join(root, path))).toEqual(seed);
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(secondHead);
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
}, 60_000);

test('unborn capture has no private reference and never creates a commit', async () => {
  using f = fixture();
  writeFileSync(join(f.root, '.gitignore'), 'example/');
  const lease = f.store.claimCoordinator('first');
  await captureProject(f.store, lease);
  expect(f.refs()).toBe('');
  expect(f.store.baseline().head).toBeNull();
  expect(git(f.root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
  f.commit('later');
  f.store.verifyBaselineSources(lease);
  expect(f.store.baseline().entries.map(entry => entry.path)).toEqual(['.gitignore']);
});
