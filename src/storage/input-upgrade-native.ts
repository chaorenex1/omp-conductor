import type { Database } from 'bun:sqlite';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { directoryMode, executableMode, fileMode, readStable } from '../baseline/baseline-files.ts';
import { checkPath, decode, digest, identity, isControl, stat } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import type { Board } from '../planning/model.ts';
import { ContributionError, readLedger, readNativeCheckpoint, type DurableCheckpoint } from '../workspace/checkpoints.ts';
import { nativeWorkspaceGroup, stoppedWorkspaceTail, type WorkspaceTail } from '../workspace/workspace.ts';

const sha256 = /^[a-f0-9]{64}$/;
// OMPC02/OMPI01 use the provider's 48-bit file ID space. Baseline IDs are below the dynamic range.
const firstDynamic = 1n << 32n;
const identityLimit = 1n << 48n;
const maxManifest = 64n * 1024n * 1024n;
type NativePoint = Pick<WorkspaceTail, 'id' | 'seq' | 'generation'>;

interface NativeInputUpgrade {
  board: Board;
  db: Database;
  baseline: Baseline | undefined;
  directory: string;
  copyLog(name: string, trackOriginal?: boolean): Buffer | undefined;
  trackArtifact(path: string, info: BigIntStats | undefined, checkpointId?: string): void;
  markObject(path: string, object: string, size: number): void;
}

/** Certify stopped native rollback inputs from the original backup, without mounting or writing them. */
export function prepareNativeInputUpgrade({ board, db, baseline, directory, copyLog, trackArtifact, markObject }: NativeInputUpgrade) {
  const ws = board.workspace!;
  function problem(message: string): never { throw new ContributionError('AUDIT_UNKNOWN', `Goal ${ws.goalId}: ${message}`); }

  const checkpointDir = join(directory, 'checkpoints');
  const folder = stat(checkpointDir);
  if (folder && !folder.isDirectory()) problem('Unsafe checkpoint directory.');
  function reservationWatermark(reservation: Buffer | undefined) {
    if (!reservation) return firstDynamic;
    if (reservation.length !== 78 || reservation.toString('ascii', 0, 6) !== 'OMPI01' ||
        digest(reservation.subarray(0, 14)) !== reservation.toString('ascii', 14)) problem('Damaged native identity reservation.');
    const through = reservation.readBigUInt64LE(6);
    if (through < firstDynamic || through > identityLimit) problem('Invalid native identity reservation watermark.');
    return through;
  }
  const reservedThrough = reservationWatermark(copyLog('identities.next', false));

  const tails = new Map<string, string | null>();
  const manifests = new Map<string, { group: string; seq: number; generation: bigint; receipted: boolean }>();
  let requiredThrough = firstDynamic;
  let requiredCheckpoint: string | undefined;
  function verifyManifest(group: string, point: NativePoint, requiredReceipt: boolean) {
    const invalid = () => problem(`Invalid native checkpoint ${point.id} for ${group}.`);
    if (!sha256.test(point.id) || !Number.isSafeInteger(point.seq) || point.seq < 0 ||
        !Number.isSafeInteger(point.generation) || point.generation < 1) invalid();
    const known = manifests.get(point.id);
    if (known) {
      if (known.group !== group || known.seq !== point.seq || known.generation > BigInt(point.generation) ||
          requiredReceipt && !known.receipted) invalid();
      return;
    }
    const path = join(checkpointDir, `${point.id}.checkpoint`);
    const info = stat(path);
    if (!info?.isFile() || info.size > maxManifest) invalid();
    const bytes = readStable(path, info!);
    let offset = 6;
    function number() {
      if (offset + 8 > bytes.length) invalid();
      const value = bytes.readBigUInt64LE(offset);
      offset += 8;
      return value;
    }
    function text() {
      const length = number();
      if (length > BigInt(bytes.length - offset)) invalid();
      const end = offset + Number(length);
      const value = decode(bytes.subarray(offset, end));
      offset = end;
      return value;
    }
    if (digest(bytes) !== point.id || bytes.toString('ascii', 0, 6) !== 'OMPC02' || text() !== baseline!.tree || text() !== group) invalid();
    const generation = number(), seq = number(), nextId = number(), count = number();
    if (generation < 1n || generation > BigInt(point.generation) || seq !== BigInt(point.seq) ||
        nextId < 2n || nextId > identityLimit || count > BigInt(Math.floor((bytes.length - offset) / 49))) invalid();
    const paths = new Set<string>();
    for (let n = 0n; n < count; n++) {
      const path = text(), object = text(), size = number(), mode = Number(number()), id = number(), revision = number();
      if (offset >= bytes.length || !id || id >= nextId || revision > seq) invalid();
      const net = bytes[offset++];
      if (net !== 0 && net !== 1) invalid();
      if (path) {
        checkPath(path);
        if (isControl(path) || paths.has(path) || (mode !== 0 && id === 1n)) invalid();
        paths.add(path);
      } else if (n !== 0n || net || mode !== directoryMode || id !== 1n || !revision) invalid();
      if (mode === fileMode || mode === executableMode) markObject(path, object, Number(size));
      else if ((mode !== 0 && mode !== directoryMode) || object || size !== 0n) invalid();
    }
    const revisions = number();
    if (revisions > BigInt(Math.floor((bytes.length - offset) / 17))) invalid();
    paths.clear();
    for (let n = 0n; n < revisions; n++) {
      const path = text(), revision = number();
      checkPath(path);
      if (isControl(path) || paths.has(path) || !revision || revision > seq) invalid();
      paths.add(path);
    }
    if (offset !== bytes.length) invalid();
    if (nextId > requiredThrough) { requiredThrough = nextId; requiredCheckpoint = point.id; }

    const receipt = join(checkpointDir, `${point.id}.receipt`), marker = stat(receipt);
    if (marker ? !marker.isFile() || marker.size !== 64n || readStable(receipt, marker).toString('ascii') !== point.id : requiredReceipt) {
      problem(`Missing or invalid native checkpoint receipt ${point.id} for ${group}.`);
    }
    trackArtifact(path, info, point.id);
    trackArtifact(receipt, marker);
    manifests.set(point.id, { group, seq: point.seq, generation, receipted: !!marker });
  }

  if (baseline) {
    for (const group of board.groups ?? []) {
      const id = group.groupId;
      const state = readLedger(board, db, id)?.state;
      const restored = state?.restoreCheckpointId ? readNativeCheckpoint(db, { goalId: ws.goalId, groupId: id }, state.restoreCheckpointId) : undefined;
      if (state?.restoreCheckpointId && restored?.id !== state.restoreCheckpointId) problem(`Missing native restore checkpoint for ${id}.`);
      const source = state?.checkpoint ?? restored;
      const nativeGroup = nativeWorkspaceGroup(id, ws.nativeScope);
      const tail = stoppedWorkspaceTail(baseline.root, baseline.tree, nativeGroup);
      const fingerprint = tail?.fingerprint ?? null;
      if (!board.closed && group.state !== 'discarded') {
        const approved = ws.epochDiscards?.[id];
        if (approved && (approved.epoch >= ws.runEpoch || !ws.recoveries?.some(recovery => recovery.epoch === approved.epoch) ||
            approved.tail !== fingerprint || approved.head !== group.head || approved.generation !== group.mountGeneration ||
            approved.workRev !== group.workRev)) problem(`The approved native tail changed for ${id}.`);
        if (source && !tail) problem(`The confirmed checkpoint has a missing native tail for ${id}.`);
        const knownGeneration = Math.max(group.mountGeneration, state?.triedGeneration ?? 0);
        const newGeneration = group.view || source || state?.triedGeneration ? knownGeneration + 1 : group.mountGeneration;
        if (tail && (tail.generation >= newGeneration || ((group.view || source) && tail.generation < group.mountGeneration) ||
            (source && (tail.seq < source.seq || tail.generation < source.generation)))) {
          problem(`The native tail cannot restore the confirmed checkpoint for ${id}.`);
        }
        if (tail && !approved && (tail.dirty || tail.id !== (source?.id ?? '') || tail.seq !== (source?.seq ?? 0))) {
          problem(`The native tail is unconfirmed and has no approved discard for ${id}.`);
        }
      }
      if (state?.checkpoint) verifyManifest(nativeGroup, state.checkpoint, true);
      if (restored) verifyManifest(nativeGroup, restored, true);
      const pending = state?.restoreIntent?.verified;
      const verified = pending && ('stage' in pending ? pending.stage : pending.checkpoint);
      if (verified) {
        if (!state?.restoreProgress) problem(`Missing native restore progress for ${id}.`);
        verifyManifest(nativeGroup, { id: verified.id, seq: verified.seq, generation: state.restoreProgress.generation }, false);
      }
      // An explicitly discarded tail may have a native manifest without a publication receipt.
      if (tail?.id) verifyManifest(nativeGroup, tail, false);
      const copy = copyLog(`${digest(`${baseline.tree}\0${nativeGroup}`)}.tail`);
      if (fingerprint === null ? !!copy : !copy || copy.toString('ascii', copy.length - 64) !== fingerprint ||
          digest(copy.subarray(0, -64)) !== fingerprint) problem(`The stopped native tail changed for ${id}.`);
      tails.set(nativeGroup, fingerprint);
    }
    if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_proof_checkpoints'").get()) {
      for (const row of db.query<{ group_id: string; checkpoint_id: string; payload: string }, [string]>(
        `SELECT group_id,checkpoint_id,payload FROM workspace_proof_checkpoints WHERE goal_id=?`,
      ).iterate(ws.goalId)) {
        const point: DurableCheckpoint = JSON.parse(row.payload);
        if (point.id !== row.checkpoint_id) problem(`Mismatched retained native checkpoint ${row.checkpoint_id} for ${row.group_id}.`);
        verifyManifest(nativeWorkspaceGroup(row.group_id, ws.nativeScope), point, true);
      }
    }
  }
  if (reservedThrough < requiredThrough) problem(`The native identity reservation is missing or precedes retained checkpoint ${requiredCheckpoint}.`);

  // Artifact identity pins are rechecked by the caller; reread the tiny mutable pointer journals here.
  return () => {
    const current = stat(checkpointDir);
    if (current && !current.isDirectory() || folder && (!current || identity(current) !== identity(folder))) {
      problem('The native checkpoint directory changed identity during upgrade.');
    }
    const allocation = join(checkpointDir, 'identities.next');
    const marker = stat(allocation);
    if (marker && (!marker.isFile() || marker.size !== 78n)) problem('Damaged native identity reservation.');
    if (reservationWatermark(marker && readStable(allocation, marker)) < reservedThrough) {
      problem('The native identity reservation moved backwards during upgrade.');
    }
    if (baseline) for (const [group, fingerprint] of tails) {
      if ((stoppedWorkspaceTail(baseline.root, baseline.tree, group)?.fingerprint ?? null) !== fingerprint) {
        problem(`The stopped native tail changed for ${group}.`);
      }
    }
  };
}
