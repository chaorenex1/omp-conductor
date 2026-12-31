// OMP_CONDUCTOR_LIVE=1 bun tests/branch-scaling-benchmark.ts [1,10,100] [index-files=2048] [rounds=1] [installed-launcher] [supplied.tgz]
// OMP_CONDUCTOR_LIVE=1 bun tests/branch-scaling-benchmark.ts --smoke [rounds=1]
import { strict as assert } from 'node:assert';
import { closeSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statfsSync, statSync, writeSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as Component from '../bin/workspace-component.mjs';
import type * as Owner from '../src/host/dispatch.ts';
import type * as Branch from '../src/workspace/branch-state.ts';
import type * as Checkpoints from '../src/workspace/checkpoints.ts';
import type * as Planning from '../src/planning/plan.ts';
import type * as RealInput from '../src/publication/external-input.ts';
import type * as Cache from '../src/storage/storage-read-cache.ts';
import type * as Control from '../src/storage/workspace-store.ts';
import type * as Content from '../src/storage/content-objects.ts';
import type * as VersionRefs from '../src/storage/version-refs.ts';
import type * as Project from '../src/tools/project.ts';
import type * as Native from '../src/workspace/workspace.ts';
import type { Workspace, WorkspaceCheckpoint, WorkspaceStatus } from '../src/workspace/workspace.ts';
import { branchStorage, processObserver } from './branch-scaling-observations.ts';
import { contentBytes, contentDigest } from './content-interoperability-fixture.ts';
import { assertProjection, enumerate, pathIndexRepository } from './path-index-fixture.ts';
import { hashFile, MiB } from './scan-background-fixture.ts';

const workloads = ['empty-draft', 'same-byte', 'different-file', 'directory'] as const;
const groupTopics = ['Amber', 'Birch', 'Cedar', 'Dune', 'Elm', 'Fern', 'Grove', 'Hazel', 'Indigo', 'Juniper'] as const;
const groupRoles = ['Build', 'Docs', 'Events', 'Index', 'Lint', 'Proxy', 'Queue', 'Search', 'Tools', 'Views'] as const;
type Workload = (typeof workloads)[number];
type Case = { groups: number; indexFiles: number; round: number; workload: Workload };
type MountedView = Pick<WorkspaceStatus['views'][string], 'cwd' | 'rootIdentity' | 'generation'>;
type Phase = { type: 'phase'; case: Case; phase: string; operations: number; elapsedMs: number; operationMs: number[] };
const emit = (record: unknown) => console.log(JSON.stringify(record));
const common = 'shared/common.bin';
const large = 'shared/large.bin';
const directory = 'draft-directory';
const directoryFiles = 12;
const comparable = (entry: { path: string; mode: number; size: number; object: string | null }) =>
  ({ path: entry.path, mode: entry.mode, size: entry.size, object: entry.object });
const firstReadOffset = 4093;
const fileMode = 0o100644;
const number = (raw: string, min: number, max: number, name: string) => {
  const value = Number(raw);
  assert(Number.isSafeInteger(value) && value >= min && value <= max, `${name} must be in ${min}–${max}`);
  return value;
};

function phaseSink(sample: Case) {
  return (name: string) => {
    const operationMs: number[] = [];
    return {
      sync<T>(run: () => T) {
        const start = performance.now();
        const result = run();
        operationMs.push(performance.now() - start);
        return result;
      },
      async async<T>(run: () => Promise<T>) {
        const start = performance.now();
        const result = await run();
        operationMs.push(performance.now() - start);
        return result;
      },
      emit() {
        const elapsedMs = operationMs.reduce((sum, next) => sum + next, 0);
        emit({ type: 'phase', case: sample, phase: name, operations: operationMs.length, elapsedMs, operationMs } satisfies Phase);
      },
    };
  };
}

function readRange(path: string, scratch: Buffer, offset: number) {
  const fd = openSync(path, 'r');
  try { return readSync(fd, scratch, 0, scratch.length, offset); }
  finally { closeSync(fd); }
}

function writeByte(path: string, byte: Buffer, offset: number) {
  const fd = openSync(path, 'r+');
  try { return writeSync(fd, byte, 0, byte.length, offset); }
  finally { closeSync(fd); }
}

function fixture(indexFiles: number) {
  const repo = pathIndexRepository({ 'base.txt': 'The real and shared input stays unchanged.\n' });
  try {
    const files = new Map<string, Buffer>([[common, contentBytes(8192, 51)], [large, contentBytes(MiB + 13, 52)]]);
    const targets = Array.from({ length: 100 }, (_, i) => `targets/target-${i}.bin`);
    const directoryPaths = Array.from({ length: directoryFiles }, (_, i) => `${directory}/entry-${i}.bin`);
    for (const [i, path] of [...targets, ...directoryPaths].entries()) files.set(path, contentBytes(8192, 100 + i));
    // File metadata grows with the scale parameter, but repeated dependency bytes are deliberately shared.
    const bodies = [128, 512, 4096, 8192].map((size, i) => contentBytes(size, 71 + i));
    const listDir = 'node_modules/dep-0';
    const firstNames: string[] = [];
    for (let i = 0; i < indexFiles; i++) {
      const parent = `node_modules/dep-${Math.floor(i / 128)}`;
      const name = `file-${i}.dat`;
      if (parent === listDir) firstNames.push(name);
      files.set(`${parent}/${name}`, bodies[i % bodies.length]!);
    }
    for (const [path, bytes] of files) repo.write(path, bytes);
    return { ...repo, files, targets, directoryPaths, listDir, firstNames: firstNames.sort() };
  } catch (error) { repo[Symbol.dispose](); throw error; }
}

async function run(sample: Case, launcher?: string, archive?: string) {
  const executable = realpathSync.native(launcher ?? resolve(import.meta.dir, '../bin/omp-conductor.mjs'));
  const runtime = dirname(dirname(executable));
  assert.equal(executable, join(runtime, 'bin', 'omp-conductor.mjs'));
  const load = <T>(path: string): Promise<T> => import(pathToFileURL(join(runtime, path)).href);
  const [component, host, planning, input, cache, control, content, refs, project, native, branch, checkpoints] = await Promise.all([
    load<typeof Component>('bin/workspace-component.mjs'), load<typeof Owner>('src/host/dispatch.ts'),
    load<typeof Planning>('src/planning/plan.ts'), load<typeof RealInput>('src/publication/external-input.ts'),
    load<typeof Cache>('src/storage/storage-read-cache.ts'), load<typeof Control>('src/storage/workspace-store.ts'),
    load<typeof Content>('src/storage/content-objects.ts'), load<typeof VersionRefs>('src/storage/version-refs.ts'),
    load<typeof Project>('src/tools/project.ts'), load<typeof Native>('src/workspace/workspace.ts'),
    load<typeof Branch>('src/workspace/branch-state.ts'), load<typeof Checkpoints>('src/workspace/checkpoints.ts'),
  ]);
  await native.assertWorkspaceAvailable();
  using repo = fixture(sample.indexFiles);
  using processes = processObserver();
  const { root, files } = repo;
  const selected = (i: number) => {
    switch (sample.workload) {
      case 'empty-draft': return [];
      case 'same-byte': return [common];
      case 'different-file': return [repo.targets[i]!];
      case 'directory': return repo.directoryPaths;
    }
  };
  const editsPerGroup = selected(0).length;
  const names = Array.from({ length: sample.groups },
    (_, i) => `${groupTopics[Math.floor(i / groupRoles.length)]!}${groupRoles[i % groupRoles.length]!}`);
  const manifest = JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')) as { name: string; version: string; dependencies: Record<string, string> };
  const oracle = enumerate(root);
  const sizes: Record<number, number> = {};
  const unique = new Map<string, number>();
  let logicalBytes = 0;
  for (const { entry } of oracle.paths.values()) if (entry.object) {
    sizes[entry.size] = (sizes[entry.size] ?? 0) + 1;
    unique.set(entry.object, entry.size);
    logicalBytes += entry.size;
  }
  const uniqueBytes = [...unique.values()].reduce((sum, bytes) => sum + bytes, 0);
  emit({ type: 'fixture', case: sample, package: manifest.name, version: manifest.version, launcher: executable,
    suppliedArchiveSha256: archive && await hashFile(archive), providerSha256: await hashFile(component.providerPath()),
    bun: Bun.version, omp: manifest.dependencies['@oh-my-pi/pi-coding-agent'], driver: component.driver,
    backend: component.backend, protocol: component.protocol, platform: process.platform, arch: process.arch, release: release(),
    cpu: cpus()[0]?.model, cores: cpus().length, memoryBytes: totalmem(), filesystemType: statfsSync(root).type,
    filesBySize: sizes, logicalBytes, uniqueBytes, deduplicatedBytes: logicalBytes - uniqueBytes,
    editsPerGroup,
    cache: 'new host process, fixture, and native provider per case; OS cache is not dropped; every branch performs its own first listing/read',
    memory: 'OS peaks are per process lifetime and include that process’s setup and correctness work',
    storage: 'objects/bodyBytes are logical data; database, WAL, SHM, and manifest bytes are actual file lengths; OS allocation when available',
    scope: 'production virtual branch forks, mounted COW, commits and recovery; logical branches, not active experts' });

  const phase = phaseSink(sample);
  const coordinator = 'BranchScaling';
  const claim = (store: Control.WorkspaceStore, session: string) => store.claimCoordinator(session, board => {
    board.workspace!.coordinatorMember = coordinator;
  });
  let store = control.openNamedTeam(root, coordinator, 'Measure mounted private draft scaling');
  let lease: Control.WorkspaceLease;
  let workspace: Workspace | undefined;
  let owner: Owner.WorkspaceOwner;
  const evidence = async (point: string, provider?: Workspace) => {
    assert(!provider || provider.stats, 'The mounted candidate does not expose native resource counters');
    const nativeStats = provider && await provider.stats!();
    const status = provider && await provider.status();
    const result = { type: 'resources', case: sample, point, native: nativeStats, providerInstance: status?.instance,
      runEpoch: status?.epoch, mountedGroups: status && Object.keys(status.views).length,
      writableHandles: status && Object.values(status.views).reduce((sum, view) => {
        assert.equal(view.ioFault, undefined);
        return sum + view.writableHandles;
      }, 0),
      provider: status && processes.sample(status.pid), host: processes.sample(process.pid),
      storage: branchStorage(root), hostCache: cache.storageReadCacheStats() };
    if (nativeStats) assert(nativeStats.cleanBytes <= nativeStats.cleanBudgetBytes, 'Actual clean cache exceeds its byte budget');
    emit(result);
    return result;
  };
  const shutdown = async (reopened = false) => {
    const close = phase(reopened ? 'reopened_provider_close' : 'provider_close');
    await close.async(() => owner.drain());
    close.emit();
    assert.equal(store.view().workspace!.provider, undefined);
    assert.equal(store.view().workspace!.coordinator, undefined);
    workspace = undefined;
  };

  try {
    lease = claim(store, 'branch-scaling-initial');
    await project.prepareStartupBaseline({ root, store, lease });
    const scan = await input.reconcileRealInputs(store, { lease });
    assert.deepEqual(scan.issues, []);
    assert.deepEqual(scan.deferred, []);
    assertProjection(root, store, oracle);
    const base = store.baseline();
    const originalRefs = store.read((board, db, format) => {
      const version = refs.readVersionRefs(db, board);
      assert.equal(board.workspace!.goalId, lease.goalId);
      assert.equal(version.shared.revision, base.tree);
      return { format, version };
    });
    const sqlite = store.read((_board, db) => ({ version: db.query('SELECT sqlite_version() AS version').get(),
      pageSize: db.query('PRAGMA page_size').get(), journal: db.query('PRAGMA journal_mode').get(),
      synchronous: db.query('PRAGMA synchronous').get() }));
    const initial = await evidence('shared_reference');
    const initialObjects = content.listContentObjects(root);
    store.mutate(planning.ensureMainBranch, lease);
    const create = phase('fork');
    const ids = names.map(name => create.sync(() => store.mutate(board => {
      planning.createPlanGroup(board, `${name}Branch`, { memberNames: [name] });
      return planning.reserveNativeBranch(board, {
        name, role: 'developer', parentSid: lease.session, parentMember: coordinator, callId: 'scaling', spawnKey: name,
      }).group;
    }, lease)));
    create.emit();
    const referenced = await evidence('references_created');
    assert.deepEqual(referenced.storage.objects, initial.storage.objects, 'Creating references added file bodies');
    assert.deepEqual(content.listContentObjects(root), initialObjects, 'Creating references changed the catalog identities');
    assert.deepEqual(referenced.storage.control.index, initial.storage.control.index, 'Creating references copied file-index rows');
    assert.deepEqual(referenced.storage.native, initial.storage.native, 'Creating references created native snapshots');
    assert.deepEqual(store.view().groups?.filter(group => group.kind === 'branch')
      .map(group => [group.groupId, group.fork, group.head, group.workRev, group.view]),
      ids.map(id => [id, base.tree, base.tree, 0, undefined]));

    const bootstrap = phase('provider_bootstrap');
    owner = new host.WorkspaceOwner(store, root, lease, coordinator, 'Main');
    const first = workspace = await bootstrap.async(() => owner.ensureProvider());
    bootstrap.emit();
    const started = await evidence('provider_started', first);
    assert.equal(started.mountedGroups, 0);
    const firstMount = phase('first_mount');
    const views: MountedView[] = [];
    for (const id of ids) {
      const view = await firstMount.async(() => checkpoints.recoverGroup(store, first, id));
      views.push({ ...view, generation: planning.logicalGroup(store.view(), id).mountGeneration });
    }
    firstMount.emit();
    assert.equal(new Set(views.map(view => view.rootIdentity)).size, sample.groups);
    await evidence('mounted_without_fs_access', first);

    const list = phase('first_list');
    for (const view of views) {
      const entries = list.sync(() => readdirSync(join(view.cwd, repo.listDir), { withFileTypes: true }));
      assert(entries.every(entry => entry.isFile()));
      assert.deepEqual(entries.map(entry => entry.name).sort(), repo.firstNames);
    }
    list.emit();
    const listed = await evidence('after_first_list', first);
    assert.deepEqual(listed.storage.objects, initial.storage.objects, 'Listing wrote bodies to storage');

    const scratch = Buffer.alloc(4096);
    for (const [name, path] of [['blob', common], ['loose', large]] as const) {
      const expected = files.get(path)!.subarray(firstReadOffset, firstReadOffset + scratch.length);
      for (const temperature of ['first', 'warm'] as const) {
        const read = phase(`${temperature}_read_${name}`);
        for (const { cwd } of views) {
          const count = read.sync(() => readRange(join(cwd, path), scratch, firstReadOffset));
          assert.equal(count, expected.length);
          assert(scratch.equals(expected), `${temperature} mounted ${name} read`);
        }
        read.emit();
      }
    }
    await evidence('after_range_reads', first);

    const variant = (i: number, inputByte: number) => inputByte ^ (sample.workload === 'same-byte' ? 0x80 : i + 1);
    const offset = 4101;
    if (editsPerGroup) {
      const write = phase('private_write');
      const byte = Buffer.alloc(1);
      for (const [i, view] of views.entries()) {
        for (const path of selected(i)) {
          const original = files.get(path)!;
          const absolute = join(view.cwd, path);
          // A later draft must still see the original after all prior drafts have written.
          assert.equal(readRange(absolute, byte, offset), 1);
          assert.equal(byte[0], original[offset], `Draft leaked into ${ids[i]}: ${path}`);
          byte[0] = variant(i, original[offset]!);
          assert.equal(write.sync(() => writeByte(absolute, byte, offset)), 1);
        }
      }
      write.emit();
      await evidence('after_private_writes', first);
    }

    const durable = phase('virtual_commit');
    const commits: Branch.BranchSaveResult[] = [];
    const points: WorkspaceCheckpoint[] = [];
    const expectedObjects = new Map<string, number>();
    const directoryNames = repo.directoryPaths.map(path => path.slice(directory.length + 1)).sort();
    function verifyDraft(i: number, cwd: string, point: WorkspaceCheckpoint) {
      const revisions = new Map(point.revisions.map(entry => [entry.path, entry.revision]));
      const expected = selected(i).map(path => {
        const bytes = Buffer.from(files.get(path)!);
        bytes[offset] = variant(i, bytes[offset]!);
        const object = contentDigest(bytes);
        expectedObjects.set(object, bytes.length);
        const full = join(cwd, path);
        assert(readFileSync(full).equals(bytes), `Wrong full private bytes in ${ids[i]}: ${path}`);
        const stat = statSync(full);
        assert(stat.isFile());
        if (process.platform !== 'win32') assert.equal(stat.mode & 0o170777, fileMode, path);
        return { path, object, size: bytes.length, mode: fileMode };
      });
      for (const entry of point.changes) assert(entry.fileId && revisions.get(entry.path) === entry.revision);
      assert.deepEqual(point.changes.map(comparable).sort((a, b) => a.path.localeCompare(b.path)),
        expected.sort((a, b) => a.path.localeCompare(b.path)), `Private checkpoint delta in ${ids[i]}`);
      if (sample.workload === 'directory') assert.deepEqual(readdirSync(join(cwd, directory)).sort(), directoryNames);
      if (sample.workload === 'different-file' && ids.length > 1) {
        const peer = repo.targets[(i + 1) % ids.length]!;
        assert(readFileSync(join(cwd, peer)).equals(files.get(peer)!), `Other branch's changes leaked into ${ids[i]}`);
      }
    }
    for (const [i, id] of ids.entries()) commits.push(await durable.async(() =>
      branch.saveBranch(store, first, lease, id, names[i]!, undefined, 'initial-save')));
    durable.emit();
    for (const id of ids) points.push(await first.capture(id));
    assert.equal(new Set(commits.map(commit => commit.head)).size, editsPerGroup ? ids.length : 1);
    function verifyCommits() {
      store.read((board, db) => {
        assert.equal(board.workspace!.head, base.tree);
        assert.equal(board.executions?.length ?? 0, 0);
        for (const [i, id] of ids.entries()) {
          const record = planning.logicalGroup(board, id);
          const commit = commits[i]!;
          const edited = new Set(selected(i));
          assert.equal(record.fork, base.tree);
          assert.equal(record.head, commit.head);
          assert.equal(commit.state, editsPerGroup ? 'saved' : 'no_change');
          assert.deepEqual(commit.paths, [...edited].sort());
          const tree = branch.revisionTree(db, base, commit.head, lease.goalId);
          assert.equal(tree.size, oracle.paths.size);
          if (editsPerGroup) {
            const row = db.query<{ parent: string; source: string }, [string, string]>(
              'SELECT parent,source FROM workspace_versions WHERE goal_id=? AND revision=?').get(lease.goalId, commit.head);
            assert(row && row.parent === base.tree);
            assert.deepEqual(JSON.parse(row.source), { kind: 'branch-commit', id: JSON.stringify([id, names[i]]) });
          }
          for (const [path, { entry }] of oracle.paths) {
            const actual = tree.get(path);
            assert(actual, `${id}: missing ${path}`);
            let expected = entry;
            if (edited.has(path)) {
              const changed = Buffer.from(files.get(path)!);
              changed[offset] = variant(i, changed[offset]!);
              expected = { ...entry, object: contentDigest(changed) };
            }
            assert.deepEqual(comparable(actual), expected, `${id}: committed ${path}`);
          }
        }
      }, lease);
    }
    verifyCommits();
    const saved = await evidence('checkpointed', first);
    assert.equal(saved.writableHandles, 0);
    assert.equal(new Set(points.map(point => point.id)).size, ids.length);
    for (const [i, view] of views.entries()) verifyDraft(i, view.cwd, points[i]!);
    assert.equal(expectedObjects.size, sample.workload === 'same-byte' ? 1 : sample.groups * editsPerGroup);
    const currentObjects = new Map(content.listContentObjects(root).map(object => [object.digest, object.size]));
    for (const { digest, size } of initialObjects) {
      assert.equal(currentObjects.get(digest), size, `Baseline object changed: ${digest}`);
      currentObjects.delete(digest);
    }
    assert.deepEqual(currentObjects, expectedObjects, 'Draft checkpoints persisted the wrong set of distinct bodies');
    content.withContentReader(root, reader => {
      for (const [digest, size] of expectedObjects) reader.verify(digest, size);
    });
    const beforeIndex = initial.storage.control.index, afterIndex = saved.storage.control.index;
    for (const table of Object.keys(beforeIndex).filter(table => !/^workspace_(?:version|merkle)/.test(table))) {
      assert.equal(afterIndex[table], beforeIndex[table], `Virtual commits rewrote ${table}`);
    }
    const changedVersions = editsPerGroup ? ids.length : 0;
    assert.equal(afterIndex.workspace_versions! - beforeIndex.workspace_versions!, changedVersions);
    assert.equal(afterIndex.workspace_version_roots! - beforeIndex.workspace_version_roots!, changedVersions);
    assert.equal(afterIndex.workspace_version_entries! - beforeIndex.workspace_version_entries!, ids.length * editsPerGroup);
    for (const table of ['workspace_version_stages', 'workspace_version_snapshot_entries', 'workspace_version_snapshots', 'workspace_version_pins']) {
      assert.equal(afterIndex[table], beforeIndex[table], `Unexpected branch storage growth: ${table}`);
    }
    await shutdown();
    const stopped = phase('stopped_checkpoint_proof');
    for (const [i, id] of ids.entries()) {
      const point = points[i]!;
      const key = native.nativeWorkspaceGroup(id, lease.goalId);
      const tail = stopped.sync(() => native.stoppedWorkspaceTail(root, base.tree, key));
      assert(tail && !tail.dirty);
      assert.deepEqual({ id: tail.id, seq: tail.seq, generation: tail.generation },
        { id: point.id, seq: point.seq, generation: views[i]!.generation });
      stopped.sync(() => native.assertStoppedWorkspaceCheckpoint(root, base.tree, key, tail));
    }
    stopped.emit();

    store.close();
    const reopenStore = phase('reopen_control_store');
    store = reopenStore.sync(() => control.openWorkspaceStore(root, lease.goalId));
    lease = reopenStore.sync(() => claim(store, 'branch-scaling-successor'));
    reopenStore.emit();
    const bootstrapAgain = phase('reopen_provider');
    owner = new host.WorkspaceOwner(store, root, lease, coordinator, 'Main');
    const second = workspace = await bootstrapAgain.async(() => owner.ensureProvider());
    bootstrapAgain.emit();
    const reopen = phase('reopen_mount');
    const restoredViews: Array<Pick<MountedView, 'cwd' | 'rootIdentity'>> = [];
    for (const id of ids) restoredViews.push(await reopen.async(() => checkpoints.recoverGroup(store, second, id)));
    reopen.emit();
    const reopened = await evidence('reopened_without_fs_access', second);
    assert(reopened.providerInstance && started.providerInstance && reopened.providerInstance !== started.providerInstance);
    assert.equal(reopened.runEpoch, started.runEpoch! + 1);
    assert.equal(reopened.mountedGroups, sample.groups);
    const recapture = phase('reopened_capture');
    for (const [i, id] of ids.entries()) {
      const restored = await recapture.async(() => second.capture(id));
      assert.deepEqual(restored, points[i], `Reopen changed the group checkpoint for ${id}`);
      assert.notEqual(restoredViews[i]!.rootIdentity, views[i]!.rootIdentity);
      verifyDraft(i, restoredViews[i]!.cwd, restored);
    }
    recapture.emit();
    const verified = await evidence('reopened_verified', second);
    assert.equal(verified.writableHandles, 0);
    assert.deepEqual(verified.storage.objects, saved.storage.objects, 'Reopen wrote additional objects');
    verifyCommits();
    await shutdown(true);
    assert.equal(store.view().workspace!.provider, undefined);
    assert.deepEqual(store.read((board, db) => refs.readVersionRefs(db, board)), originalRefs.version);
    assertProjection(root, store, oracle);
    const disk = enumerate(root);
    assert.equal(disk.paths.size, oracle.paths.size);
    for (const [path, image] of disk.paths) assert.deepEqual(image.entry, oracle.paths.get(path)?.entry, path);
    repo.checkGit();
    emit({ type: 'correctness', case: sample, sqlite, format: originalRefs.format, versions: originalRefs.version,
      referenceCreation: { newContentObjects: 0, copiedFileIndexRows: 0,
        hotSnapshotBytesAdded: referenced.storage.control.snapshotBytes - initial.storage.control.snapshotBytes },
      realPaths: oracle.paths.size, privatePathsVerified: ids.length * editsPerGroup,
      newObjects: expectedObjects.size, newObjectBytes: [...expectedObjects.values()].reduce((sum, bytes) => sum + bytes, 0),
      checkpointReceipts: points.map(({ id, seq }, i) => ({ group: ids[i], id, seq })),
      commits: commits.map(commit => commit.head),
      cleanup: { coordinator: store.view().workspace!.coordinator === undefined, provider: store.view().workspace!.provider === undefined } });
  } finally {
    try { await workspace?.close(); } finally { store.close(); }
  }
}

function stats(values: readonly number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
  return { samples: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) };
}

assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Set OMP_CONDUCTOR_LIVE=1 to use the actual provider');
if (process.argv[2] === '--case') {
  const [, , , encoded, launcher, archive] = process.argv;
  await run(JSON.parse(encoded!) as Case, launcher, archive);
} else {
  const [, , scales = '1,10,100', files = '2048', repetitions = '1', launcher, archive] = process.argv;
  const smoke = scales === '--smoke';
  assert(!archive || launcher, 'Pass the installed launcher when supplying an archive digest');
  const counts = smoke ? [2] : scales.split(',').map(raw => number(raw, 1, 100, 'branch count'));
  assert.equal(new Set(counts).size, counts.length, 'Select distinct group counts');
  const indexFiles = smoke ? 8 : number(files, 1, 100_000, 'index-files');
  const rounds = number(smoke ? process.argv[3] ?? '1' : repetitions, 1, 15, 'rounds');
  const summaries = new Map<string, Phase[]>();
  for (let round = 1; round <= rounds; round++) {
    for (const groups of counts) for (const workload of smoke ? ['same-byte'] as const : workloads) {
      const sample = { groups, indexFiles, workload, round } satisfies Case;
      const child = Bun.spawn([process.execPath, fileURLToPath(import.meta.url), '--case', JSON.stringify(sample),
        ...(launcher ? [launcher] : []), ...(archive ? [archive] : [])], { stdout: 'pipe', stderr: 'inherit', windowsHide: true });
      const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      assert.equal(exitCode, 0, `${groups}/${workload} round ${round} failed`);
      let correct = 0;
      for (const line of output.trim().split('\n')) {
        const row = JSON.parse(line) as Phase | { type: 'correctness' } | { type: 'fixture' | 'resources' };
        if (row.type === 'correctness') correct++;
        if (row.type !== 'phase') continue;
        const key = `${groups}/${workload}/${row.phase}`;
        const rows = summaries.get(key);
        if (rows) rows.push(row); else summaries.set(key, [row]);
      }
      assert.equal(correct, 1, 'Native case produced no unique correctness receipt');
      process.stdout.write(output);
    }
  }
  for (const [scenario, rows] of summaries) {
    const elapsed = rows.map(row => row.elapsedMs);
    const rates = rows.map(row => row.operations * 1000 / row.elapsedMs);
    emit({ type: 'summary', scenario, elapsedMs: stats(elapsed), operationMs: stats(rows.flatMap(row => row.operationMs)),
      operationsPerSecond: stats(rates), ...(elapsed.length <= 5 && { rawElapsedMs: elapsed }) });
  }
}
