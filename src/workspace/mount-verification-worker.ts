import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, opendirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readBaselineRecord } from '../baseline/baseline-capture.ts';
import { directoryMode, executableMode, hashStable } from '../baseline/baseline-files.ts';
import { checkPath, digest, directoryIdentity, fold, identity, isControl } from '../baseline/baseline-git.ts';
import type { BaseEntry, Baseline } from '../baseline/baseline.ts';
import { overlayTree, portableDelta, treeDeltas, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { withContentReader } from '../storage/content-objects.ts';
import { controlGoal, controlLocation, firstVersionGraphFormat, readControlBoard } from '../storage/control-db.ts';
import { legacyRevisionTree } from '../storage/version-legacy.ts';
import { assertVersionRoot, revisionEntries } from '../storage/version-store.ts';
import { serveBackground, type BackgroundControl } from './background.ts';
import { verifyStoppedBranch } from './branch-engine.ts';
import { ContributionError, mountSeedEntries, readAuthorizedRestore, readLedger, readStagedRestoreCheckpoint, reservedRestore,
  stageRestoreCheckpoint, stoppedRestoreBinding } from './checkpoints.ts';
import { assertDeltaBindings, attestOpen, attestSeed, mergeDeltaBindings, mountBaseline, referencedBaselineDeltas, verifyReferencedDeltas,
  verifyStoppedSeed, verifyUnattestedSeed, type SealedDeltaImage } from './mount-mapping.ts';
import { lookupOrigins, type AttestedCheckpoint, type AttestedOpen, type AuthorizedRestoreProof, type ImageEvidence, type MountVerification, type MountWorkerRequest,
  type PreparedColdRestore, type PreparedRestore, type RestoreScope, type StoppedRestoreProof } from './mount-verification.ts';
import { assertStoppedWorkspaceCheckpoint, encodeSwitchEntries, nativeCheckpointStamp, nativeWorkspaceGroup,
  stoppedWorkspaceTail, WorkspaceError } from './workspace.ts';

type Staged = Extract<MountVerification, { op: 'view' }>['files'];
const byteBatch = 4 * 1024 * 1024;
const fileBatch = 256;
const windows = process.platform === 'win32';

function progress(stage: string, control: BackgroundControl) {
  let files = 0, bytes = 0, batches = 0, previousFiles = 0, previousBytes = 0;
  function send() {
    control.signal.throwIfAborted();
    previousFiles = files;
    previousBytes = bytes;
    control.progress({ stage, files, bytes, batches: ++batches, errors: 0 });
  }
  return {
    onBytes(count: number) { bytes += count; if (bytes - previousBytes >= byteBatch) send(); },
    file() { if (++files - previousFiles >= fileBatch) send(); },
    finish() { if (files !== previousFiles || bytes !== previousBytes) send(); return { files, bytes }; },
  };
}

function assertProject(root: string, expected: string) {
  if (directoryIdentity(root) !== expected) throw new WorkspaceError('WORKSPACE_ROOT', 'The project root changed during mount verification.');
}

function assertEntryPath(path: string) {
  checkPath(path);
  if (isControl(path)) throw new WorkspaceError('AUDIT_UNKNOWN', 'The mount evidence includes a control path.');
}

function checkObjects(root: string, entries: Iterable<BaseEntry>, control: BackgroundControl) {
  const counts = progress('verifying_objects', control);
  const options = { signal: control.signal, onBytes: counts.onBytes };
  const verified = new Map<string, number>();
  let deltas: SealedDeltaImage[] | undefined;
  withContentReader(root, reader => {
    const hasDeltas = reader.hasDeltas();
    for (const entry of entries) {
      const { path, object, size } = entry;
      control.signal.throwIfAborted();
      if (!object || verified.get(object) === size) continue;
      try {
        const seal = hasDeltas ? reader.deltaSeal(object, size) : undefined;
        if (seal) {
          reader.verifyDelta(object, size, seal, options);
          (deltas ??= []).push({ ...entry, object, seal });
        } else reader.verify(object, size, options);
      } catch {
        control.signal.throwIfAborted();
        throw new ContributionError('PREIMAGE_UNAVAILABLE', `Cannot verify the durable preimage for ${path}.`, { path, object });
      }
      verified.set(object, size);
      counts.file();
    }
  });
  return { ...counts.finish(), deltas };
}

async function checkDeltas(root: string, entries: Iterable<BaseEntry & { seal?: string }>, control: BackgroundControl, requireAvailable = false) {
  const counts = progress('verifying_objects', control);
  const deltas = await verifyReferencedDeltas(root, entries,
    { signal: control.signal, onBytes: counts.onBytes, onObject: counts.file, requireAvailable });
  counts.finish();
  return deltas;
}

function* unshadowedBaseline<T extends BaseEntry>(baseline: readonly T[], overlay: readonly TreeEntry[]) {
  if (!overlay.length) { yield* baseline; return; }
  const shadowed = new Set(overlay.map(entry => entry.path));
  for (const entry of baseline) if (!shadowed.has(entry.path)) yield entry;
}

function mountedIdentity(cwd: string) {
  const info = lstatSync(cwd, { bigint: true });
  if (!info.isDirectory()) throw new WorkspaceError('AUDIT_UNKNOWN', 'The mounted workspace root is not a directory.');
  return identity(info);
}

function mountedVerifier(cwd: string, control: BackgroundControl) {
  const before = mountedIdentity(cwd);
  const counts = progress('verifying_content', control);
  return {
    entry(path: string, after: BaseEntry | null) {
      assertEntryPath(path);
      control.signal.throwIfAborted();
      const target = join(cwd, path);
      const mismatch = () => new WorkspaceError('AUDIT_UNKNOWN', `The mounted view does not expose the verified working image at ${path}.`);
      try {
        let info;
        try { info = lstatSync(target, { bigint: true, throwIfNoEntry: false }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error; }
        if (!after) { if (info) throw mismatch(); }
        else if (after.mode === directoryMode) { if (!info?.isDirectory()) throw mismatch(); }
        else if (!info?.isFile() || info.size !== BigInt(after.size) ||
            !windows && Boolean(info.mode & 0o100n) !== (after.mode === executableMode) ||
            hashStable(target, info, { signal: control.signal, onBytes: counts.onBytes }).object !== after.object) throw mismatch();
      } catch (error) {
        control.signal.throwIfAborted();
        if (error instanceof WorkspaceError) throw error;
        throw mismatch();
      }
      counts.file();
    },
    finish() {
      if (mountedIdentity(cwd) !== before) throw new WorkspaceError('AUDIT_UNKNOWN', 'The mounted workspace root changed during verification.');
      return counts.finish();
    },
  };
}

function readEvidence<T>(file: Staged, control: BackgroundControl, visit: (entry: T) => void) {
  const fd = openSync(file.path, 'r');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const hash = createHash('sha256');
  const changed = () => new WorkspaceError('AUDIT_UNKNOWN', 'The mounted proof input changed.');
  let count = 0, pending = '';
  try {
    for (let bytes: number; (bytes = readSync(fd, buffer)) > 0;) {
      control.signal.throwIfAborted();
      const chunk = buffer.subarray(0, bytes);
      hash.update(chunk);
      const text = pending + decoder.decode(chunk, { stream: true });
      let from = 0;
      for (let end: number; (end = text.indexOf('\n', from)) !== -1; from = end + 1) {
        control.signal.throwIfAborted();
        if (++count > file.count) throw changed();
        visit(JSON.parse(text.slice(from, end)) as T);
      }
      pending = text.slice(from);
      if (pending.length > buffer.length) throw changed();
    }
    if (pending || decoder.decode() || count !== file.count || hash.digest('hex') !== file.digest) throw changed();
  } finally { closeSync(fd); }
}

function restoreImages(entries: readonly BaseEntry[], previous: readonly TreeEntry[], seed: readonly TreeEntry[] | undefined) {
  const changes = seed ?? previous;
  const baseline = overlayTree(entries, []);
  const expected = changes.length ? overlayTree(entries, changes) : baseline;
  const files = changes.length ? treeDeltas(baseline, expected, changes) : [];
  if (seed && previous.length) {
    const paths = new Set(files.map(file => file.path));
    for (const file of treeDeltas(overlayTree(entries, previous), expected, seed)) {
      if (!paths.has(file.path)) files.push(file);
    }
  }
  return { files, expected };
}

function* durableRestoreEntries(expected: Iterable<TreeEntry>, previous: readonly TreeEntry[], seed: readonly TreeEntry[] | undefined) {
  yield* expected;
  if (seed) yield* previous;
}

function changedScope(paths: Iterable<string>): RestoreScope {
  const scope: RestoreScope = { paths: [], count: 0, digest: '' };
  const hash = createHash('sha256');
  for (const path of paths) {
    scope.count++;
    hash.update(path).update('\0');
    if (scope.paths.length < 8 && Buffer.byteLength(path) <= 512) scope.paths.push(path);
  }
  scope.digest = hash.digest('hex');
  return scope;
}

function prepareRestoreInput(previous: readonly TreeEntry[], seed: readonly TreeEntry[] | undefined, seedFile: string | undefined): PreparedRestore {
  const paths = new Set<string>();
  for (const { path } of previous) paths.add(path);
  if (seed) for (const { path } of seed) paths.add(path);
  const scope = changedScope(Array.from(paths).sort());
  if (!seed) return { scope };
  if (!seedFile) throw new ContributionError('AUDIT_UNKNOWN', 'The prepared branch has no switch destination.');
  const bytes = encodeSwitchEntries(seed);
  writeFileSync(seedFile, bytes, { flag: 'wx', mode: 0o600 });
  return { seed: { path: seedFile, bytes: bytes.length, digest: digest(JSON.stringify(seed)) }, scope };
}

function storedBaseline(db: Database, ref: { goalId: string; root: string; rootIdentity: string }, baseline: string): Baseline {
  const stored = readBaselineRecord(db, ref.goalId);
  const disk = stored && JSON.parse(stored.payload) as Baseline;
  if (!disk || disk.tree !== baseline || disk.root !== ref.root || disk.rootIdentity !== ref.rootIdentity) {
    throw new ContributionError('STALE_WORKSPACE', 'The reserved baseline changed.');
  }
  return disk;
}

serveBackground<MountWorkerRequest, unknown>(async (request, control) => {
  control.signal.throwIfAborted();
  const { root, rootIdentity } = request.ref;
  assertProject(root, rootIdentity);
  using db = new Database(controlLocation(root).file, { readonly: true, strict: true });
  db.exec('PRAGMA busy_timeout=5000');
  const row = controlGoal(db, request.ref.goalId);
  const board = row && readControlBoard(row);
  if (request.op === 'cold_seed') {
    const { ref } = request;
    const project = board?.workspace;
    if (!row || row.format <= firstVersionGraphFormat || board?.closed || !project?.coordinator || project.recovery ||
        project.goalId !== ref.goalId || project.runEpoch !== ref.epoch || project.baselineId !== ref.baseline ||
        project.root !== ref.root || project.rootIdentity !== ref.rootIdentity) {
      throw new ContributionError('STALE_WORKSPACE', 'The shared mount seed no longer belongs to the current workspace.');
    }
    const disk = storedBaseline(db, ref, ref.baseline);
    const { digest: baselineMapping, entries } = mountBaseline(disk, control.signal);
    // Selection is shared across cold mounts; byte verification uses these
    // exact seals after each native open, without revisiting the whole baseline.
    const baselineDeltas = referencedBaselineDeltas(ref.root, entries, control.signal);
    const seed = ref.head === ref.baseline ? undefined : mountSeedEntries(db, disk, ref.head, ref.goalId);
    assertProject(ref.root, ref.rootIdentity);
    return { ...prepareRestoreInput([], seed, request.seedFile), baselineMapping, baselineDeltas } satisfies PreparedColdRestore;
  }
  const { ref } = request;
  const nativeGroup = nativeWorkspaceGroup(ref.groupId, board?.workspace?.nativeScope);
  const tx = board && readLedger(board, db, ref.groupId);
  if (!tx) throw new ContributionError('STALE_WORKSPACE', 'The reserved mount ledger is no longer present.');
  if (request.op === 'view') {
    const { ref } = request;
    const { state, key, group, epoch, board } = tx;
    const project = board.workspace!;
    if (key.goalId !== ref.goalId || epoch !== ref.epoch || project.root !== ref.root || project.rootIdentity !== ref.rootIdentity ||
        state.fence?.token !== ref.token || state.fence.kind !== 'advance' || state.fence.epoch !== epoch ||
        state.fence.generation !== ref.generation || group.mountGeneration !== ref.generation ||
        group.head !== ref.head || group.workRev !== ref.workRev || state.checkpoint?.id !== ref.checkpoint ||
        project.provider?.instance !== ref.instance || group.state === 'discarded' ||
        group.view?.epoch !== epoch || group.view.cwd !== ref.cwd || group.view.rootIdentity !== ref.viewRoot) {
      throw new ContributionError('STALE_WORKSPACE', 'The branch advance reservation changed during mounted verification.');
    }
    const mounted = mountedVerifier(ref.cwd, control);
    const aliases = windows ? new Set<string>() : undefined;
    const removed: string[] = [];
    readEvidence<ImageEvidence>(request.files, control, ({ path, after }) => {
      if (after) { aliases?.add(fold(path)); mounted.entry(path, after); }
      else removed.push(path);
    });
    for (const path of removed) if (!aliases?.has(fold(path))) mounted.entry(path, null);
    assertProject(ref.root, ref.rootIdentity);
    return mounted.finish();
  }

  if (request.op === 'stopped_branch') {
    const proof = await verifyStoppedBranch(tx, request, control.signal);
    assertProject(ref.root, ref.rootIdentity);
    return proof;
  }

  if (request.op === 'authorized') {
    const { ref } = request;
    const { binding, point, deltas: accepted } = readAuthorizedRestore(tx, ref);
    const disk = storedBaseline(db, ref, ref.baseline);
    function* expected() {
      // Exact previously accepted seals take precedence over any fresh catalog lookup.
      if (accepted) yield* accepted;
      yield* point.changes;
      yield* unshadowedBaseline(disk.entries, point.changes);
    }
    const deltas = await checkDeltas(ref.root, expected(), control, true);
    assertProject(ref.root, ref.rootIdentity);
    return { binding, deltas } satisfies AuthorizedRestoreProof;
  }

  const { ref: restore } = request;
  const reserved = reservedRestore(tx, restore, request.op === 'stopped' && row!.format < firstVersionGraphFormat
    ? (disk, revision) => portableDelta(overlayTree(disk.entries, []), legacyRevisionTree(db, disk, revision))
    : undefined);
  const previous = reserved.source?.changes ?? [];
  if (request.op === 'prepare') {
    const result = prepareRestoreInput(previous, reserved.seed(), request.seedFile);
    assertProject(ref.root, ref.rootIdentity);
    return result;
  }
  if (request.op === 'stopped') {
    const disk = storedBaseline(db, ref, restore.baseline);
    const seed = reserved.seed(disk);
    const checked = stoppedRestoreBinding(tx, request.tail);
    if (!checked) throw new ContributionError('RECOVERY_REQUIRED', `Cannot verify the stopped restore for ${ref.groupId}.`);
    const native: StoppedRestoreProof['native'] = [];
    const unstaged = checked.disposition === 'confirmable' && !checked.stage ? checked.point : undefined;
    let verifiedStoppedSeed = false;
    for (const { point, earlier } of checked.native) {
      try {
        const stamp = nativeCheckpointStamp(ref.root, point.id);
        if (seed && unstaged?.id === point.id) {
          verifyStoppedSeed(disk, nativeGroup, point, seed, unstaged, reserved.source, control.signal);
          verifiedStoppedSeed = true;
        } else {
          assertStoppedWorkspaceCheckpoint(ref.root, restore.baseline, nativeGroup, point, earlier, control.signal);
        }
        if (nativeCheckpointStamp(ref.root, point.id) !== stamp) throw new Error('The native manifest or marker changed.');
        native.push({ id: point.id, stamp });
      } catch (error) {
        control.signal.throwIfAborted();
        if (checked.disposition === 'unchanged') throw new ContributionError('RESTORE_SOURCE_INVALID',
          `The original restore source for ${ref.groupId} has a missing or mismatched checkpoint manifest or receipt.`);
        throw new ContributionError('RECOVERY_REQUIRED', `The stopped restore for ${ref.groupId} cannot be confirmed: ${String(error)}`);
      }
    }
    let deltas: readonly SealedDeltaImage[] | undefined;
    if (checked.disposition === 'unchanged') {
      const original = checkObjects(disk.root, overlayTree(disk.entries, previous).values(), control);
      const input = seed?.length ? checkObjects(disk.root, seed, control) : undefined;
      deltas = mergeDeltaBindings(original.deltas, input?.deltas);
    } else {
      const installed = checked.point!;
      if ((seed && digest(JSON.stringify(seed))) !== reserved.intent.install?.seed ||
          !seed && (reserved.progress.previous ? installed.id !== reserved.progress.previous.id : installed.changes.length !== 0)) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The stopped checkpoint does not contain the originally reserved restore input.');
      }
      if (seed && !checked.stage && !verifiedStoppedSeed) {
        throw new ContributionError('RECOVERY_REQUIRED', 'The stopped seed has no sealed native identity evidence.');
      }
      const accepted = reserved.intent.verifiedDeltas;
      assertDeltaBindings(disk.root, accepted);
      const confirmed = checkObjects(disk.root, overlayTree(disk.entries, installed.changes).values(), control);
      deltas = mergeDeltaBindings(accepted, confirmed.deltas);
    }
    const tail = request.tail?.fingerprint ?? null;
    if ((stoppedWorkspaceTail(ref.root, restore.baseline, nativeGroup)?.fingerprint ?? null) !== tail ||
        native.some(({ id, stamp }) => nativeCheckpointStamp(ref.root, id) !== stamp)) {
      throw new ContributionError('UNCONFIRMED_TAIL', `The stopped native evidence for ${ref.groupId} changed during verification.`);
    }
    assertProject(ref.root, ref.rootIdentity);
    return { binding: checked.binding, native, tail, deltas } satisfies StoppedRestoreProof;
  }

  const { progress: state, intent } = reserved;
  const native = state.native;
  if (!native || native.generation !== ref.generation || native.source?.id !== reserved.source?.id ||
      native.seq !== (reserved.source?.seq ?? 0)) {
    throw new ContributionError('STALE_WORKSPACE', 'The native restore source changed.');
  }
  if (request.op === 'attested_open' || request.op === 'attested_checkpoint') {
    const { ref, proof, coldBaseline } = request;
    if (!intent.openIssued || proof.instance !== ref.instance || proof.instance !== intent.mount.instance || proof.epoch !== ref.epoch ||
        proof.group !== ref.groupId || proof.generation !== ref.generation || proof.token !== ref.token ||
        proof.rootIdentity !== native.rootIdentity || proof.mountRoot !== intent.mount.mountRoot ||
        proof.mountIdentity !== intent.mount.rootIdentity || dirname(native.cwd) !== proof.mountRoot ||
        !/^[0-9a-f]{64}$/.test(proof.checkpointId)) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The native mapping proof does not belong to the reserved installation.');
    }
    const lookup = lookupOrigins(request.originPort, control.signal);
    const binding = { tree: restore.baseline, rootIdentity: restore.rootIdentity };
    if (coldBaseline !== undefined && (reserved.source || intent.before || intent.prior.view || intent.discard ||
        intent.recoveredSeed || row!.format <= firstVersionGraphFormat || !/^[0-9a-f]{64}$/.test(coldBaseline))) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The shared baseline proof is not applicable to this restore reservation.');
    }
    const baseline = coldBaseline === undefined ? mountBaseline(storedBaseline(db, ref, restore.baseline), control.signal) : {
      digest: coldBaseline,
      entriesFor(paths: ReadonlySet<string>) {
        const entries: BaseEntry[] = [];
        for (const [path, entry] of revisionEntries(db, binding, restore.baseline, paths, ref.goalId)) {
          if (entry.path === path) entries.push(entry);
        }
        return entries;
      },
    };
    if (request.op === 'attested_open') {
      if (proof.seq !== native.seq || reserved.source && proof.checkpointId !== reserved.source.id) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The native open proof does not belong to the reserved checkpoint.');
      }
      if (coldBaseline !== undefined) assertVersionRoot(db, binding, restore.baseline, ref.goalId);
      const opened = await attestOpen(ref.root, baseline, reserved.source, proof, lookup, control.signal);
      const deltas = 'entries' in baseline ? mergeDeltaBindings(
        await checkDeltas(ref.root, previous, control, true),
        await checkDeltas(ref.root, unshadowedBaseline(baseline.entries, previous), control),
      ) : request.baselineDeltas && await checkDeltas(ref.root, request.baselineDeltas, control);
      if (nativeCheckpointStamp(ref.root, proof.checkpointId) !== opened.stamp) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The opened restore checkpoint changed during content verification.');
      }
      assertProject(ref.root, ref.rootIdentity);
      return { ...opened, deltas } satisfies AttestedOpen;
    }
    const seed = reserved.seed();
    if (!seed || !intent.install || digest(JSON.stringify(seed)) !== intent.install.seed ||
        intent.install.source.seq !== native.seq || reserved.source && intent.install.source.id !== reserved.source.id ||
        proof.seq !== native.seq + 1 || !state.installed || proof.checkpointId !== state.installed.id || proof.seq !== state.installed.seq) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The native seed proof does not belong to the reserved input.');
    }
    const { point, stamp } = await attestSeed(ref.root, baseline, restore.baseline, nativeGroup, seed, reserved.source, proof, lookup, control.signal);
    const deltas = mergeDeltaBindings(
      await checkDeltas(ref.root, point.changes, control, true),
      await checkDeltas(ref.root, unshadowedBaseline('entries' in baseline ? baseline.entries : request.baselineDeltas ?? [], point.changes), control),
    );
    if (nativeCheckpointStamp(ref.root, point.id) !== stamp) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The installed restore checkpoint changed during content verification.');
    }
    assertProject(ref.root, ref.rootIdentity);
    control.signal.throwIfAborted();
    using writable = new Database(controlLocation(ref.root).file, { strict: true });
    writable.exec('PRAGMA busy_timeout=5000');
    return writable.transaction(() => {
      const row = controlGoal(writable, ref.goalId);
      const current = row && readLedger(readControlBoard(row), writable, ref.groupId);
      if (!current) throw new ContributionError('STALE_WORKSPACE', 'The reserved mount ledger is no longer present.');
      return { stage: stageRestoreCheckpoint(current, restore, proof, point, stamp), deltas } satisfies AttestedCheckpoint;
    }).immediate();
  }

  const disk = storedBaseline(db, ref, restore.baseline);
  const seed = reserved.seed(disk);
  const baseline = mountBaseline(disk, control.signal);
  const { expected, files } = request.full
    ? { expected: overlayTree(baseline.entries, seed ?? previous), files: [] }
    : restoreImages(baseline.entries, previous, seed);
  if (request.cwd !== native.cwd || request.rootIdentity !== native.rootIdentity || dirname(request.cwd) !== intent.mount.mountRoot ||
      !request.rootIdentity.startsWith(`${intent.mount.instance}:`) || request.installed && request.staged ||
      Boolean(request.installed || request.staged) !== Boolean(seed)) {
    throw new ContributionError('STALE_WORKSPACE', 'The mounted root or prepared input changed before verification.');
  }
  if (seed) {
    if (digest(JSON.stringify(seed)) !== intent.install?.seed) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The native checkpoint does not contain the reserved restore input.');
    }
    if (request.staged) readStagedRestoreCheckpoint(tx, restore, request.staged);
    else if (request.installed) {
      const installed: TreeEntry[] = [];
      readEvidence<TreeEntry>(request.installed, control, entry => installed.push(entry));
      verifyUnattestedSeed(baseline.entries, seed, expected, installed, reserved.source, control.signal);
    }
  }
  const durable = checkObjects(disk.root, durableRestoreEntries(request.full ? expected.values() : (seed ?? previous), previous, seed), control);
  const mounted = mountedVerifier(request.cwd, control);
  if (request.full) {
    const { cwd } = request;
    function verifyNames(directory: string) {
      const fd = opendirSync(join(cwd, directory));
      try {
        for (let item; (item = fd.readSync());) {
          control.signal.throwIfAborted();
          const path = directory ? `${directory}/${item.name}` : item.name;
          if (!expected.has(path)) throw new WorkspaceError('AUDIT_UNKNOWN', `The mounted view contains the unexpected path ${path}.`);
        }
      } finally { fd.closeSync(); }
    }
    verifyNames('');
    for (const entry of expected.values()) {
      mounted.entry(entry.path, entry);
      if (entry.mode === directoryMode) verifyNames(entry.path);
    }
  } else {
    const aliases = windows ? new Set(files.flatMap(file => file.after ? [fold(file.path)] : [])) : undefined;
    for (const { path, after } of files) if (after || !aliases?.has(fold(path))) mounted.entry(path, after);
  }
  assertProject(ref.root, ref.rootIdentity);
  const deltas = durable.deltas?.filter(({ path, object, size }) => {
    const visible = expected.get(path);
    return visible?.object === object && visible.size === size;
  });
  return { ...mounted.finish(), objects: durable.files, objectBytes: durable.bytes, deltas };
});
