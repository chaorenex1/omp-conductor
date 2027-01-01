import assert from 'node:assert/strict';
import { closeSync, lstatSync, openSync, readdirSync, readSync, renameSync, rmSync, statfsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { digest, directoryMode } from '../../src/baseline/baseline-git.ts';
import { mainBranchId } from '../../src/planning/names.ts';
import { worktreeCapabilities, type WorktreeCapabilities } from '../../src/publication/worktree-capabilities.ts';
import { processOwnerState } from '../../src/storage/process-identity.ts';
import { assertStoppedWorkspaceCheckpoint, nativeWorkspaceGroup, stoppedWorkspaceTail, workspaceBackend,
  type Workspace, type WorkspaceCheckpoint, type WorkspaceStats, type WorkspaceStatus, type WorkspaceTail } from '../../src/workspace/workspace.ts';
import { bytes, control, dispatch, file, item, repository, sandbox, stopped, team, text, withMain, type Host } from './git-baseline.ts';
import { objectInventory } from './git-baseline-storage.ts';
import type { VfsCaseContext } from './vfs-evidence.ts';
import { latencySummary, observe, processMeter, timed, type ProcessMeter } from './vfs-measure.ts';

const teamName = 'TreeTeam';
const incomingGroup = 'IncomingBranch';
const incomingExperts = Array.from({ length: 7 }, (_, i) => `TreeIncomingExpert${i + 1}`);
const source = 'app/source.ts';
const incoming = 'incoming.ts';
const deps = 'app/deps';
const ancestorRules = 'app/.gitignore';
const nestedRules = `${deps}/.gitignore`;
const unrelatedRules = 'other/.gitignore';
const unrelatedSaved = 'other/saved.ts';
const unrelatedIgnore = 'app/generated.trace';
const packages = 8;
const promotedPackage = `${deps}/pkg-00`;
const promoted = `${promotedPackage}/module-000.tmp`;
const adjacent = `${promotedPackage}/module-001.tmp`;
const allowed = `${promotedPackage}/allowed.js`;
const hiddenTail = `${deps}/z.tmp`;
const hiddenTailBody = 'live ignored file after the deleted prefix\n';
const deletedPrefix = '!deleted-';
const originalPackage = `${deps}/pkg-07`;
const movedPackage = `${deps}/moved-pkg-07`;
const rebuiltPackage = `${deps}/pkg-06`;
const originalModule = `${originalPackage}/module-000.tmp`;
const movedModule = `${movedPackage}/module-000.tmp`;
const movedNeighbor = `${movedPackage}/module-001.tmp`;
const rebuiltModule = `${rebuiltPackage}/module-000.tmp`;
const rebuiltRules = `${rebuiltPackage}/.gitignore`;
const rebuiltBody = 'rebuild marker: new module, same path\n';
const moveRules = '*.tmp\n/deps/.gitignore\n/deps/pkg-00/allowed.js\n/deps/pkg-07/\n!/deps/moved-pkg-07/module-000.tmp\n';
const siblingSeries = [
  { prefix: 'sibling', revisions: [1, 2, 3] },
  { prefix: 'file-only-sibling', revisions: [4, 5, 6] },
] as const;
const initial = {
  '.gitignore': '# root fixture rules\n',
  [ancestorRules]: 'deps/\n',
  [unrelatedRules]: '# independent subtree rules\n',
  [source]: 'export const source = 0;\n',
  [incoming]: 'export const incoming = 0;\n',
};

const passCounters = {
  scan: 'directoryScanVisits', collect: 'directoryCollectVisits', diff: 'directoryDiffVisits',
  namespace: 'directoryNamespaceVisits', move: 'directoryMoveVisits', collision: 'directoryCollisionVisits', carry: 'directoryCarryVisits',
} as const;
type Pass = keyof typeof passCounters;
const passes = Object.keys(passCounters) as Pass[];
const counters = [...Object.values(passCounters), 'directoryNodesBuilt', 'directoryNodeBytes'] as const;
type DirectoryCounters = Pick<WorkspaceStats, typeof counters[number]>;
type Measurement = { name: string; elapsedMs: number; delta: DirectoryCounters; samples: Partial<Record<Pass, string>> };

function expectedDependencies(leaves: number) {
  const expected = new Map<string, string>([[nestedRules, '# nested dependency rules\n'], [allowed, 'export const allowed = true;\n']]);
  for (let pack = 0; pack < packages; pack++) {
    const pkg = `pkg-${String(pack).padStart(2, '0')}`;
    for (let leaf = 0; leaf < leaves; leaf++) {
      const name = `module-${String(leaf).padStart(3, '0')}`;
      expected.set(`${deps}/${pkg}/${name}.tmp`, `module ${pkg}/${name}: independent dependency bytes\n`);
    }
  }
  return expected;
}

function enumerate(cwd: string, parent: string, files: string[], directories: string[]) {
  for (const entry of readdirSync(join(cwd, parent), { withFileTypes: true })) {
    const path = parent ? `${parent}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      directories.push(path);
      enumerate(cwd, path, files, directories);
    } else {
      assert(entry.isFile(), `Unexpected directory entry type: ${path}`);
      files.push(path);
    }
  }
}

function parentDirectories(paths: Iterable<string>) {
  const parents = new Set<string>();
  for (const path of paths) {
    for (let i = path.lastIndexOf('/'); i > 0; i = path.lastIndexOf('/', i - 1)) parents.add(path.slice(0, i));
  }
  return parents;
}

function observeTree(cwd: string, expected: ReadonlyMap<string, string>) {
  const files: string[] = [];
  const directories: string[] = [];
  const expectedDirectories = parentDirectories(expected.keys());
  enumerate(cwd, '', files, directories);
  assert.deepEqual(files.sort(), [...expected.keys()].sort(), 'Mounted file enumeration changed');
  assert.deepEqual(directories.sort(), [...expectedDirectories].sort(), 'Mounted directory enumeration changed');
  const observed = files.map(path => {
    const body = bytes(cwd, path);
    assert.equal(body.toString(), expected.get(path), path);
    return { path, bytes: body.length, sha256: digest(body) };
  });
  return { files: observed.length, directories, sha256: digest(JSON.stringify(observed)), entries: observed };
}

function under(path: string, root: string) { return path === root || path.startsWith(`${root}/`); }

function eligible(point: WorkspaceCheckpoint, expected: readonly string[]) {
  const changes = point.changes.filter(({ path }) => under(path, deps));
  const directories = [...parentDirectories(expected)].filter(path => under(path, deps));
  assert.deepEqual(changes.filter(({ object }) => object !== null).map(({ path }) => path).sort(), [...expected].sort(),
    'Unexpected dependency files in projection');
  assert.deepEqual(changes.filter(({ mode }) => mode === directoryMode).map(({ path }) => path).sort(), directories.sort(),
    'Unexpected dependency directories in projection');
  assert(changes.every(({ mode }) => mode !== 0), 'A temporary tombstone escaped projection');
  const allowed = new Set([...expected, ...directories]);
  for (const { path } of point.revisions) {
    if (under(path, deps)) assert(allowed.has(path), `Temporary namespace revision escaped projection: ${path}`);
  }
}

function absent(cwd: string, path: string) {
  assert.equal(lstatSync(join(cwd, path), { throwIfNoEntry: false }), undefined, `Unexpected mounted path: ${path}`);
}

function readOld(fd: number, expected: string) {
  const size = Buffer.byteLength(expected);
  const body = Buffer.alloc(size + 1);
  assert.equal(readSync(fd, body, 0, body.length, 0), size, 'Old reader length changed');
  assert.equal(body.toString('utf8', 0, size), expected, 'Old reader was retargeted');
}

function windowsOpenChildRefusal(cwd: string, expected: string) {
  const fd = openSync(join(cwd, originalModule), 'r');
  try {
    assert.throws(() => renameSync(join(cwd, originalPackage), join(cwd, movedPackage)), { code: 'EPERM' });
    absent(cwd, movedPackage);
    assert.equal(text(cwd, originalModule), expected, 'Refused rename changed the source bytes');
    readOld(fd, expected);
    return { code: 'EPERM', reader: expected };
  } finally { closeSync(fd); }
}

function windowsPhysicalRename(cwd: string, expected: string) {
  file(cwd, originalModule, expected);
  const before = lstatSync(join(cwd, originalModule), { bigint: true });
  const refused = windowsOpenChildRefusal(cwd, expected);
  renameSync(join(cwd, originalPackage), join(cwd, movedPackage));
  absent(cwd, originalPackage);
  const after = lstatSync(join(cwd, movedModule), { bigint: true });
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino, 'Physical rename after reader release changed file identity');
  assert.equal(text(cwd, movedModule), expected);
  return { cwd, refused, moved: movedModule, device: after.dev.toString(), inode: after.ino.toString() };
}

function visits(delta: DirectoryCounters) {
  return passes.reduce((sum, pass) => sum + delta[passCounters[pass]], 0);
}

type Mount = {
  workspace: Pick<Workspace, 'status' | 'inspect' | 'capture' | 'stats'>;
  status: WorkspaceStatus;
  groupId: string;
  identity: string;
  fileSystem: { type: number; blockSize: number };
  volume: NonNullable<WorktreeCapabilities['volume']>;
};

async function observeMount(root: string, coordinator: Host): Promise<Mount> {
  const workspace = coordinator.observeWorkspace?.();
  assert(workspace?.stats, 'The mounted provider did not expose native statistics');
  const board = team(root, teamName);
  const provider = board.workspace!.provider;
  assert(provider?.state === 'mounted' && provider.identity);
  const status = await workspace.status();
  const groupId = mainBranchId(board);
  const view = status.views[groupId];
  assert(view && !view.ioFault);
  assert.equal(view.cwd, coordinator.ctx.cwd);
  assert.notEqual(view.cwd, root);
  assert.equal(status.backend, workspaceBackend);
  assert.equal(status.instance, provider.instance);
  assert.equal(status.pid, provider.pid);
  assert.equal(status.epoch, board.workspace!.runEpoch);
  assert.equal(status.mountRoot, provider.mountRoot);
  assert.equal(status.rootIdentity, provider.rootIdentity);
  assert.equal(processOwnerState(status.pid, provider.identity), 'active');
  const fs = statfsSync(view.cwd);
  const physical = worktreeCapabilities(root);
  assert(physical.volume && !physical.issue);
  return { workspace, status, groupId, identity: provider.identity, fileSystem: { type: fs.type, blockSize: fs.bsize }, volume: physical.volume };
}

function stopEvidence(mount: Mount) {
  const { pid, instance, epoch } = mount.status;
  const owner = processOwnerState(pid, mount.identity);
  assert.equal(owner, 'stopped', 'Provider owner survived settled fixture shutdown');
  return { pid, instance, epoch, owner };
}

function readCounters(stats: WorkspaceStats): DirectoryCounters {
  const result = {} as DirectoryCounters;
  for (const key of counters) {
    const value = stats[key];
    assert(Number.isSafeInteger(value) && value >= 0, `Missing native traversal counter: ${key}`);
    result[key] = value;
  }
  return result;
}

async function workload(ctx: VfsCaseContext, root: string, scale: string, leaves: number, meter: ProcessMeter) {
  repository(root, initial);
  const generated = expectedDependencies(leaves);
  const deletedNames = Array.from({ length: packages * leaves }, (_, i) => `${deletedPrefix}${String(i).padStart(3, '0')}.tmp`);
  const deletedEndpoints = [`${deps}/${deletedNames[0]!}`, `${deps}/${deletedNames.at(-1)!}`];
  const deletedBody = (name: string) => `temporary deleted prefix member: ${name}\n`;
  const expected = new Map(Object.entries(initial));
  const recovered = new Map(expected);
  const measurements = new Map<string, Measurement>();
  const record = (label: string, observed: unknown) => ctx.record(`${scale}-${label}`, observed);
  record('input', { project: root, packages, leavesPerPackage: leaves, files: generated.size,
    entries: [...generated].map(([path, body]) => ({ path, bytes: Buffer.byteLength(body), sha256: digest(body) })) });
  await withMain(root, async main => {
    let opened: Mount | undefined;
    let savedHead: string | undefined;
    let protectedFileId: string | undefined;
    let finalAutomatic: Pick<WorkspaceTail, 'id' | 'seq' | 'generation'> | undefined;
    await dispatch(main, [item(teamName)], async coordinator => {
      const mounted = opened = await observeMount(root, coordinator);
      const { groupId, workspace, status, identity, fileSystem, volume } = mounted;
      const cwd = coordinator.ctx.cwd;
      function processSample() {
        const host = meter.sample(process.pid);
        const provider = meter.sample(status.pid, { identity });
        assert(host && provider, 'Mounted phase lost its bound process sample');
        return { host, provider };
      }
      record('first-mount', { status, identity, fileSystem, volume, processes: processSample() });
      const binding = team(root, teamName).workspace!;
      const baselineId = binding.baselineId!;
      assert(baselineId);
      async function projectedWrite(viewCwd: string, branch: string, path: string, value: string) {
        const nativeGroup = nativeWorkspaceGroup(branch, binding.nativeScope);
        const owner = await workspace.status();
        const before = owner.views[branch];
        assert(before && before.cwd === viewCwd && !before.ioFault && !before.checkpoint.uncertain, `Unhealthy mounted branch: ${branch}`);
        file(viewCwd, path, value);
        const hash = digest(value);
        const timeoutMs = 10_000;
        const signal = AbortSignal.timeout(timeoutMs);
        return observe(`No automatic projected recovery point for ${branch}:${path}`, async () => {
          const current = await workspace.status(signal);
          assert.equal(current.instance, owner.instance);
          assert.equal(current.epoch, owner.epoch);
          const view = current.views[branch];
          assert(view && !view.ioFault && !view.checkpoint.uncertain, `Automatic recovery became uncertain for ${branch}:${path}`);
          assert.equal(view.rootIdentity, before.rootIdentity);
          assert.equal(view.generation, before.generation);
          const checkpoint = view.checkpoint;
          if (view.writableHandles || checkpoint.dirty || !checkpoint.checkpointId ||
              checkpoint.seq <= before.seq || checkpoint.seq !== view.seq) return;
          const point = { id: checkpoint.checkpointId, seq: checkpoint.seq, generation: view.generation };
          assertStoppedWorkspaceCheckpoint(root, baselineId, nativeGroup, point);
          if (bytes(join(control(root), 'checkpoints'), `${point.id}.checkpoint`).includes(hash)) return point;
        }, timeoutMs);
      }
      async function autoWrite(path: string, value: string) {
        const point = await projectedWrite(cwd, groupId, path, value);
        expected.set(path, value);
        return point;
      }
      async function measure<T>(name: string, operation: () => Promise<T> | T) {
        const start = await workspace.stats!();
        const before = readCounters(start);
        const { value, elapsedMs } = await timed(operation);
        const end = await workspace.stats!();
        const after = readCounters(end);
        const delta = {} as DirectoryCounters;
        for (const key of counters) {
          delta[key] = after[key] - before[key];
          assert(delta[key] >= 0, `Native counter reset within ${name}: ${key}`);
        }
        const samples: Measurement['samples'] = {};
        for (const pass of passes) {
          const previous = start.directoryVisitSamples[pass].sequence;
          const { path, sequence } = end.directoryVisitSamples[pass];
          assert(Number.isSafeInteger(previous) && Number.isSafeInteger(sequence) && sequence >= previous);
          if (sequence > previous) samples[pass] = path;
        }
        const observed = { name, elapsedMs, delta, samples };
        measurements.set(name, observed);
        record(name, { before, after, ...observed, samplesBefore: start.directoryVisitSamples, samplesAfter: end.directoryVisitSamples });
        return value;
      }
      async function save(key: string, path: string, expectedPaths: readonly string[] = [path]) {
        const value = await coordinator.execute('project', { action: 'save', opKey: key, paths: [path] }) as { state: string; paths: string[] };
        assert.equal(value.state, 'saved', JSON.stringify(value));
        assert.deepEqual(value.paths, expectedPaths);
        record(key, value);
      }
      const capture = () => workspace.capture(groupId);
      const seeded = await measure('cold-population-and-auto-refresh', async () => {
        for (const [path, body] of generated) { file(cwd, path, body); expected.set(path, body); }
        return autoWrite(source, 'export const source = -1;\n');
      });
      const first = await measure('first-populated-capture', capture);
      eligible(first, []);
      record('populated-mount', { seeded, processes: processSample(), tree: observeTree(cwd, expected) });
      const stablePaths = [nestedRules, promoted, adjacent, rebuiltModule, originalModule, allowed];
      const stable = await workspace.inspect(groupId, stablePaths);
      assert(stable.every(Boolean));
      assert.equal(new Set(stable.map(entry => entry?.fileId)).size, stablePaths.length);
      const formed = await coordinator.execute('group', { action: 'create', name: incomingGroup, memberNames: incomingExperts }) as { state: string };
      assert.equal(formed.state, 'accepted', JSON.stringify(formed));
      {
        let incomingCwd: string | undefined;
        const attempts = new Set<string>();
        // A successful submit closes its expert attempt. Each successor resumes the same saved branch.
        async function merge(phase: string, n: number) {
          await dispatch(coordinator, [item(incomingExperts[n - 1]!)], async expert => {
            const branch = team(root, teamName).groups?.find(group => group.groupId === incomingGroup);
            assert(branch?.kind === 'branch' && expert.ctx.cwd !== cwd);
            incomingCwd ??= expert.ctx.cwd;
            assert.equal(expert.ctx.cwd, incomingCwd, 'Successor did not resume the same branch view');
            absent(expert.ctx.cwd, deps);
            const previous = expected.get(incoming)!;
            assert.equal(text(expert.ctx.cwd, incoming), previous, 'Successor did not inherit the last saved branch bytes');
            const next = `export const incoming = ${n};\n`;
            const before = team(root, teamName).workspace!.head;
            const handle = openSync(join(cwd, incoming), 'r');
            try {
              await projectedWrite(expert.ctx.cwd, branch.groupId, incoming, next);
              const receipt = await measure(phase, () => expert.execute('handoff', { outcome: 'submit', kind: 'files',
                summary: 'Submit a neighboring source update', opKey: phase, paths: [incoming] })) as {
                attemptId: string; state: string; disposition: string; push: { state: string; paths: string[] };
              };
              assert.equal(receipt.state, 'succeeded', JSON.stringify(receipt));
              assert.equal(receipt.disposition, 'merged', JSON.stringify(receipt));
              assert.equal(receipt.push.state, 'merged');
              assert.deepEqual(receipt.push.paths, [incoming]);
              assert(receipt.attemptId && !attempts.has(receipt.attemptId), 'Successor reused a closed attempt');
              attempts.add(receipt.attemptId);
              const after = team(root, teamName).workspace!.head;
              assert(after && after !== before, 'No saved mainline change from handoff');
              expected.set(incoming, next);
              recovered.set(incoming, next);
              assert.equal(text(cwd, incoming), next);
              readOld(handle, previous);
              absent(expert.ctx.cwd, deps);
              record(`${phase}-receipt`, { receipt, before, after, branch: branch.groupId, cwd: expert.ctx.cwd,
                oldReader: previous, freshReader: next });
            } finally { closeSync(handle); }
          })[0]!;
        }
        async function exerciseSiblings(series: typeof siblingSeries[number], eligibleFiles: readonly string[]) {
          for (const revision of series.revisions) {
            const body = `export const source = ${revision};\n`;
            const automatic = await measure(`${series.prefix}-auto-${revision}`, () => autoWrite(source, body));
            recovered.set(source, body);
            const warm = await measure(`${series.prefix}-projection-${revision}`, capture);
            eligible(warm, eligibleFiles);
            assert.equal(warm.seq, automatic.seq, 'Read-only capture changed the confirmed sequence');
            await merge(`${series.prefix}-install-${revision}`, revision);
            assert.deepEqual(await workspace.inspect(groupId, stablePaths), stable,
              'Unrelated merge replaced or edited files in the dependency tree');
          }
        }
        await exerciseSiblings(siblingSeries[0], []);
        record('unrelated-installed-tree', { identity: stable, tree: observeTree(cwd, expected), processes: processSample() });

        const siblingSavedBody = 'export const other = "saved";\n';
        await autoWrite(unrelatedSaved, siblingSavedBody);
        await measure('unrelated-protection', () => save('save-other', unrelatedSaved));
        const otherRule = 'saved.ts\n';
        await measure('unrelated-ancestor-rule', () => autoWrite(unrelatedRules, otherRule));
        recovered.set(unrelatedRules, otherRule);
        const siblingDraft = 'export const other = "protected draft";\n';
        await autoWrite(unrelatedSaved, siblingDraft);
        recovered.set(unrelatedSaved, siblingDraft);
        const neighbor = await measure('unrelated-rule-projection', capture);
        eligible(neighbor, []);
        assert(neighbor.changes.some(({ path, object }) => path === unrelatedSaved && object === digest(siblingDraft)),
          'Saved sibling protection did not override its own new ignore rule');
        assert.deepEqual(await workspace.inspect(groupId, stablePaths), stable);
        const unrelatedPattern = await measure('unrelated-pattern-in-dependency-ancestor', async () => {
          await autoWrite(ancestorRules, 'deps/\n/generated.trace\n');
          return capture();
        });
        eligible(unrelatedPattern, []);
        const ignoredSibling = 'excluded by the added sibling pattern\n';
        file(cwd, unrelatedIgnore, ignoredSibling);
        const siblingProof = await capture();
        assert(!siblingProof.changes.some(({ path }) => path === unrelatedIgnore));
        assert(!siblingProof.revisions.some(({ path }) => path === unrelatedIgnore));
        assert.equal(text(cwd, unrelatedIgnore), ignoredSibling);
        rmSync(join(cwd, unrelatedIgnore));
        assert.deepEqual(await workspace.inspect(groupId, stablePaths), stable);

        const widened = await measure('related-ancestor-rule', async () => {
          await autoWrite(ancestorRules, '*.tmp\n');
          return capture();
        });
        const fileOnlyEligible = [nestedRules, allowed];
        eligible(widened, fileOnlyEligible);
        // The directory and allowed.js are eligible; only the dependency files are excluded by the rule.
        // Warm refresh and install must reuse this mixed projection as well as a directly ignored root.
        await exerciseSiblings(siblingSeries[1], fileOnlyEligible);
        const fileOnlyInstalled = await capture();
        eligible(fileOnlyInstalled, fileOnlyEligible);
        record('file-only-installed-tree', { capture: fileOnlyInstalled, tree: observeTree(cwd, expected), processes: processSample() });
        const promotedRules = '!pkg-00/module-000.tmp\n';
        const nested = await measure('related-nested-rule', async () => {
          await autoWrite(nestedRules, promotedRules);
          return capture();
        });
        eligible(nested, [nestedRules, allowed, promoted]);
        await measure('related-protection', () => save('save-dependency', promoted, [deps, promotedPackage, promoted]));
        protectedFileId = stable[1]!.fileId;
        const protectedBody = 'protected dependency after its ancestor closes\n';
        const scoped = await measure('related-protected-projection', async () => {
          // A saved path is protected even though the enclosing directory is again excluded.
          file(cwd, ancestorRules, initial[ancestorRules]);
          expected.set(ancestorRules, initial[ancestorRules]);
          const ignoredBody = 'still temporary beside a protected child\n';
          file(cwd, adjacent, ignoredBody);
          expected.set(adjacent, ignoredBody);
          await autoWrite(promoted, protectedBody);
          return capture();
        });
        eligible(scoped, [promoted]);
        assert(scoped.changes.some(({ path, object }) => path === promoted && object === digest(protectedBody)));
        recovered.set(promoted, protectedBody);
        record('changed-projections', { widened, nested, scoped });
        file(cwd, hiddenTail, hiddenTailBody);
        expected.set(hiddenTail, hiddenTailBody);
        const dependencyDir = join(cwd, deps);
        const presentNames = readdirSync(dependencyDir).sort();
        // These names sort before every remaining live slot, including .gitignore.
        // Unlink in the same directory without renaming/rebuilding it or switching roots.
        assert(presentNames[0] && deletedNames.at(-1)! < presentNames[0]);
        for (const name of deletedNames) file(cwd, `${deps}/${name}`, deletedBody(name));
        assert.deepEqual(readdirSync(dependencyDir).filter(name => name.startsWith(deletedPrefix)).sort(), deletedNames);
        const beforeDelete = await workspace.inspect(groupId, deletedEndpoints);
        assert(beforeDelete.every(Boolean));
        for (const name of deletedNames) unlinkSync(join(dependencyDir, name));
        assert.deepEqual(readdirSync(dependencyDir).sort(), presentNames);
        assert.deepEqual(await workspace.inspect(groupId, deletedEndpoints), [null, null]);
        const settled = await autoWrite(source, 'export const source = 7;\n');
        const warmup = await capture();
        eligible(warmup, [promoted]);
        assert.equal(warmup.seq, settled.seq);
        const protectedPaths = [promoted, adjacent, hiddenTail, ...deletedEndpoints];
        const protectedMetadata = await workspace.inspect(groupId, protectedPaths);
        assert.equal(protectedMetadata[0]?.fileId, protectedFileId);
        assert(protectedMetadata[1] && protectedMetadata[2]);
        assert.deepEqual(protectedMetadata.slice(3), [null, null]);
        const neighborBody = 'export const source = 8;\n';
        const auto = await measure('partially-protected-auto', () => autoWrite(source, neighborBody));
        recovered.set(source, neighborBody);
        const projected = await measure('partially-protected-projection', capture);
        eligible(projected, [promoted]);
        assert.equal(projected.seq, auto.seq);
        await merge('partially-protected-install', 7);
        const installed = await capture();
        eligible(installed, [promoted]);
        assert.deepEqual(await workspace.inspect(groupId, protectedPaths), protectedMetadata);
        assert.deepEqual(readdirSync(dependencyDir).sort(), presentNames);
        record('protected-tree-deleted-prefix', { directory: deps, deletedNames, beforeDelete, presentNames, settled, auto,
          protectedMetadata, projected, installed, tree: observeTree(cwd, expected) });

        await autoWrite(ancestorRules, moveRules);
        recovered.set(ancestorRules, moveRules);
        const beforeMove = await capture();
        eligible(beforeMove, [promoted]);
        const old = await workspace.inspect(groupId, [originalModule, movedModule]);
        assert(old[0]);
        assert.equal(old[1], null);
        absent(cwd, movedPackage);
        const oldBody = expected.get(originalModule)!;
        const windows = process.platform === 'win32';
        if (windows) {
          const physical = windowsPhysicalRename(join(root, '..', `${scale}-physical-rename`), oldBody);
          const mounted = windowsOpenChildRefusal(cwd, oldBody);
          assert.deepEqual(await workspace.inspect(groupId, [originalModule, movedModule]), old,
            'Refused mounted rename changed the namespace');
          record('windows-open-child-rename-parity', { physical, mounted });
        }
        const oldReader = windows ? undefined : openSync(join(cwd, originalModule), 'r');
        try {
          const moved = await measure('related-move', async () => {
            renameSync(join(cwd, originalPackage), join(cwd, movedPackage));
            return capture();
          });
          eligible(moved, [promoted, movedModule]);
          assert(moved.changes.some(({ path, object }) => path === movedModule && object === digest(oldBody)));
          recovered.set(movedModule, oldBody);
          for (const [path, body] of generated) {
            if (!under(path, originalPackage)) continue;
            expected.delete(path);
            expected.set(movedPackage + path.slice(originalPackage.length), body);
          }
          absent(cwd, originalPackage);
          const renamed = await workspace.inspect(groupId, [originalModule, movedModule]);
          assert.equal(renamed[0], null);
          assert.equal(renamed[1]?.fileId, old[0].fileId);
          assert.equal(text(cwd, movedModule), oldBody);
          if (oldReader !== undefined) readOld(oldReader, oldBody);
          record('relocated-ignored-tree', { beforeMove, moved, old, renamed,
            oldReader: oldReader === undefined ? undefined : oldBody, tree: observeTree(cwd, expected) });
        } finally { if (oldReader !== undefined) closeSync(oldReader); }
        const beforeRebuild = (await workspace.inspect(groupId, [rebuiltModule]))[0];
        assert(beforeRebuild && !beforeMove.changes.some(({ path }) => path === rebuiltModule));
        const newNestedRule = '!module-000.tmp\n';
        const rebuilt = await measure('related-rebuild', async () => {
          rmSync(join(cwd, rebuiltPackage), { recursive: true });
          absent(cwd, rebuiltPackage);
          assert.deepEqual(await workspace.inspect(groupId, [rebuiltModule, rebuiltRules]), [null, null]);
          file(cwd, rebuiltRules, newNestedRule);
          file(cwd, rebuiltModule, rebuiltBody);
          return capture();
        });
        const finalEligible = [promoted, movedModule, rebuiltModule, rebuiltRules];
        eligible(rebuilt, finalEligible);
        assert(rebuilt.changes.some(({ path, object }) => path === rebuiltModule && object === digest(rebuiltBody)));
        for (const path of expected.keys()) if (under(path, rebuiltPackage)) expected.delete(path);
        for (const image of [expected, recovered]) {
          image.set(rebuiltRules, newNestedRule);
          image.set(rebuiltModule, rebuiltBody);
        }
        const fresh = await workspace.inspect(groupId, [rebuiltModule, originalModule, movedModule]);
        assert(fresh[0] && fresh[0].fileId !== beforeRebuild.fileId, 'Recreated file reused a deleted live identity');
        assert.equal(fresh[1], null);
        assert.equal(fresh[2]?.fileId, old[0].fileId);
        const finalSource = 'export const source = 9;\n';
        const finalTail = finalAutomatic = await autoWrite(source, finalSource);
        recovered.set(source, finalSource);
        const finalProjection = await capture();
        eligible(finalProjection, finalEligible);
        assert.equal(finalProjection.seq, finalTail.seq);
        assert.equal(finalProjection.id, finalTail.id);
        savedHead = team(root, teamName).workspace!.head;
        assert(savedHead);
        record('pre-unmount', { beforeRebuild, fresh, rebuilt, finalTail, finalProjection, savedHead,
          tree: observeTree(cwd, expected), processes: processSample() });
      }
    })[0]!;
    assert(opened && protectedFileId && savedHead && finalAutomatic);
    const stoppedBinding = await stopped(root, teamName);
    const stoppedOwner = stopEvidence(opened);
    assert(stoppedBinding.baselineId);
    const nativeGroup = nativeWorkspaceGroup(opened.groupId, stoppedBinding.nativeScope);
    const tail = stoppedWorkspaceTail(root, stoppedBinding.baselineId, nativeGroup);
    assert(tail && !tail.dirty, 'Automatic checkpoint was not recoverable after provider exit');
    assert.deepEqual({ id: tail.id, seq: tail.seq, generation: tail.generation }, finalAutomatic,
      'Stopped tail did not match the last automatic native acknowledgement');
    assertStoppedWorkspaceCheckpoint(root, stoppedBinding.baselineId, nativeGroup, tail);
    record('first-provider-stopped', { ...stoppedOwner, tail, finalAutomatic });
    const inventory = objectInventory(root);
    const stored = new Set([...inventory.cas, ...inventory.sources, ...inventory.retained].map(row => row.digest));
    const becameEligible = new Set([nestedRules, allowed, promoted, originalModule]);
    for (const [path, value] of generated) {
      if (!becameEligible.has(path)) assert(!stored.has(digest(value)), `Ignored body was persisted: ${path}`);
    }
    for (const path of [promoted, movedModule, rebuiltModule]) {
      assert(stored.has(digest(recovered.get(path)!)), `Eligible recovery body was not persisted: ${path}`);
    }
    assert(!stored.has(digest(hiddenTailBody)), 'Live excluded tail was persisted');
    for (const name of deletedNames) assert(!stored.has(digest(deletedBody(name))), `Deleted temporary body was persisted: ${name}`);
    let reopened: Mount | undefined;
    await dispatch(main, [item(teamName)], async coordinator => {
      const mounted = reopened = await observeMount(root, coordinator);
      assert.notEqual(mounted.status.instance, opened!.status.instance);
      assert(mounted.status.epoch > opened!.status.epoch);
      assert.equal(team(root, teamName).workspace!.head, savedHead);
      const cwd = coordinator.ctx.cwd;
      assert.equal(mounted.groupId, opened!.groupId);
      const { value, elapsedMs } = await timed(async () => {
        const temporary = [adjacent, originalModule, movedNeighbor, hiddenTail, ...deletedEndpoints];
        const identity = await mounted.workspace.inspect(mounted.groupId, [promoted, movedModule, rebuiltModule, ...temporary]);
        assert.equal(identity[0]?.fileId, protectedFileId, 'Cold recovery changed the saved file identity');
        assert(identity[1] && identity[2], 'Cold lookup lost newly eligible paths');
        assert.deepEqual(identity.slice(3), temporary.map(() => null), 'Cold lookup exposed a temporary namespace');
        return { identity, tree: observeTree(cwd, recovered) };
      });
      record('cold-recovery', { status: mounted.status, providerIdentity: mounted.identity, savedHead, ...value, elapsedMs,
        catalog: { bodies: stored.size, pages: inventory.pages },
        processes: { host: meter.sample(process.pid), provider: meter.sample(mounted.status.pid, { identity: mounted.identity }) } });
    })[0]!;
    assert(reopened);
    await stopped(root, teamName);
    record('recovered-provider-stopped', stopEvidence(reopened));
    assert.deepEqual(observeTreeOnDisk(root), initial, 'Mount-only writes changed the real project');
  });
  return measurements;
}

function observeTreeOnDisk(root: string) {
  const names = Object.keys(initial);
  for (const path of [deps, unrelatedSaved, movedPackage]) absent(root, path);
  return Object.fromEntries(names.map(path => [path, text(root, path)]));
}

export async function case11(ctx: VfsCaseContext) {
  const fixture = sandbox();
  using meter = processMeter();
  try {
    const small = await workload(ctx, fixture.folder('small'), 'small', 16, meter);
    const large = await workload(ctx, fixture.folder('large'), 'large', 64, meter);
    const comparison = siblingSeries.flatMap(({ prefix, revisions }) => ['auto', 'projection', 'install'].map(operation => {
      const phase = `${prefix}-${operation}`;
      const atSmall = revisions.map(n => small.get(`${phase}-${n}`)!);
      const atLarge = revisions.map(n => large.get(`${phase}-${n}`)!);
      return { phase, small: atSmall, large: atLarge, latencyMs: {
        small: latencySummary(atSmall.map(({ elapsedMs }) => elapsedMs)), large: latencySummary(atLarge.map(({ elapsedMs }) => elapsedMs)),
      } };
    }));
    const parentIgnoreScope = (name: string) => name.startsWith('sibling-') || name.startsWith('unrelated-') || name === 'partially-protected-install';
    const stableScope = (name: string) => parentIgnoreScope(name) || name.startsWith('file-only-sibling-') || name.startsWith('partially-protected-');
    const unchanged = [...small.values()].filter(({ name }) => stableScope(name)).map(row => ({ small: row, large: large.get(row.name)! }));
    ctx.record('tree-scaling', { comparison, unchanged,
      changes: [small, large].map(observations => [...observations.values()].filter(({ name }) => name.startsWith('related-'))) });
    for (const { small: a, large: b } of unchanged) {
      assert.deepEqual(b.delta, a.delta, `${a.name}: visit/allocation counts changed with an untouched dependency subtree`);
    }
    for (const [observations, leaves] of [[small, 16], [large, 64]] as const) {
      const unmodified = [...observations.values()].filter(({ name }) => parentIgnoreScope(name));
      for (const { prefix, revisions } of siblingSeries) {
        const dependencySample = (path: string) => under(deps, path) || (prefix === 'file-only-sibling' && under(path, deps));
        assert(revisions.some(n => Object.values(observations.get(`${prefix}-auto-${n}`)!.samples).some(dependencySample)),
          `${prefix}: no fresh dependency skip observed during automatic refresh`);
        assert(revisions.some(n => {
          const path = observations.get(`${prefix}-install-${n}`)!.samples.carry;
          return path && dependencySample(path);
        }), `${prefix}: no fresh dependency reuse observed during mainline installation`);
      }
      const edits = unmodified.filter(({ name }) => name.startsWith('sibling-auto-'));
      const leafCount = packages * leaves;
      for (const { name, delta } of unmodified) {
        for (const key of Object.values(passCounters)) assert(delta[key] < leafCount, `${name}: ${key} traversed at least a whole dependency tree`);
        assert(delta.directoryNodesBuilt < leafCount, `${name}: built at least a whole dependency tree`);
      }
      const changed = observations.get('related-ancestor-rule')!;
      assert(visits(changed.delta) > Math.max(...edits.map(row => visits(row.delta))), 'Related ancestor invalidation visited no more paths than sibling edits');
      assert(observations.get('related-rebuild')!.delta.directoryNodesBuilt > 0, 'Directory rebuild allocated no new nodes');
    }
    fixture[Symbol.dispose]();
  } catch (error) {
    // Preserve the mounted project and native diagnostics if ownership failed to settle.
    ctx.record('retained-tree-projects', { directory: fixture.dir });
    throw error;
  }
}
