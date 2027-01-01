import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import type { BaseEntry } from '../baseline/baseline.ts';
import type { FileDelta } from '../collaboration/contribution-replay.ts';
import type { BackgroundProgress } from './background.ts';
import { runBackground } from './background.ts';
import type { StagedRestoreCheckpoint } from './checkpoints.ts';
import type { SealedDeltaImage } from './mount-mapping.ts';
import type { Workspace, WorkspaceEntryFile, WorkspaceMappingProof, WorkspaceTail } from './workspace.ts';

type MountReference = { root: string; rootIdentity: string; goalId: string; epoch: number; groupId: string;
  token: string; generation: number; head: string; workRev: number };
export type RestoreReference = MountReference & { baseline: string; instance: string };
export type ColdSeedReference = Pick<RestoreReference, 'root' | 'rootIdentity' | 'goalId' | 'epoch' | 'baseline' | 'head'>;
export type MountedBranchReference = MountReference & { cwd: string; viewRoot: string; instance?: string; checkpoint?: string };
type EvidenceFile = { path: string; count: number; digest: string };
export type ImageEvidence = { path: string; after: BaseEntry | null };
export type RestoreScope = { paths: string[]; count: number; digest: string };
export type PreparedRestore = { seed?: WorkspaceEntryFile & { digest: string }; scope: RestoreScope };
export type PreparedColdRestore = PreparedRestore & { baselineMapping: string; baselineDeltas?: readonly SealedDeltaImage[] };
export type AttestedOpen = { stamp: string; manifest?: string; deltas?: readonly SealedDeltaImage[] };
export type AttestedCheckpoint = { stage: StagedRestoreCheckpoint; deltas?: readonly SealedDeltaImage[] };
export type AuthorizedRestoreBinding = { id: string; seq: number; stamp: string; manifest: string };
export type AuthorizedRestoreProof = { binding: AuthorizedRestoreBinding; deltas?: readonly SealedDeltaImage[] };
export type StoppedRestoreProof = {
  binding: string; native: { id: string; stamp: string }[]; tail: string | null; deltas?: readonly SealedDeltaImage[];
};
export type StoppedBranchProof = { binding: string; deltas?: readonly SealedDeltaImage[] };
export type MountVerification =
  | { op: 'cold_seed'; ref: ColdSeedReference; seedFile?: string }
  | { op: 'prepare'; ref: RestoreReference; seedFile?: string }
  | { op: 'mounted'; ref: RestoreReference; cwd: string; rootIdentity: string; installed?: EvidenceFile; staged?: StagedRestoreCheckpoint; full?: true }
  | { op: 'attested_open'; ref: RestoreReference; proof: WorkspaceMappingProof; coldBaseline?: string; baselineDeltas?: readonly SealedDeltaImage[] }
  | { op: 'attested_checkpoint'; ref: RestoreReference; proof: WorkspaceMappingProof; coldBaseline?: string; baselineDeltas?: readonly SealedDeltaImage[] }
  | { op: 'authorized'; ref: RestoreReference }
  | { op: 'stopped'; ref: RestoreReference; tail: WorkspaceTail | null }
  | { op: 'stopped_branch'; ref: Omit<MountReference, 'token'> & { baseline: string }; tail: WorkspaceTail }
  | { op: 'view'; ref: MountedBranchReference; files: EvidenceFile };

export type MountWorkerRequest = MountVerification & { originPort?: MessagePort };
type OriginReply = { ids: (string | null)[] } | { message: string; code?: string };
type RestoreBaseIds = NonNullable<Workspace['restoreBaseIds']>;
export type LookupOrigins = (paths: readonly string[]) => Promise<(string | null)[]>;
export const restoreOriginBatch = 256;

export async function verifyMount<T>(request: MountVerification, signal?: AbortSignal, onProgress?: (progress: BackgroundProgress) => void,
  restoreBaseIds?: RestoreBaseIds) {
  const entry = new URL('./mount-verification-worker.ts', import.meta.url);
  if (!restoreBaseIds || (request.op !== 'attested_open' && request.op !== 'attested_checkpoint')) {
    return runBackground<T>(entry, request, { signal, onProgress });
  }
  const { proof } = request;
  const { port1, port2 } = new MessageChannel();
  let failed: { reason: unknown } | undefined;
  let closed = false;
  port1.on('message', async (paths: readonly string[]) => {
    try {
      signal?.throwIfAborted();
      if (paths.length > restoreOriginBatch) throw new Error('The restore identity query exceeds its batch limit.');
      const ids = await restoreBaseIds(proof, paths);
      if (!closed) port1.postMessage({ ids } satisfies OriginReply);
    } catch (reason) {
      failed = { reason };
      const error = reason as { message?: string; code?: string } | undefined;
      if (!closed) port1.postMessage({ message: error?.message ?? String(reason), code: error?.code } satisfies OriginReply);
    }
  });
  try {
    return await runBackground<T>(entry, { ...request, originPort: port2 } satisfies MountWorkerRequest,
      { signal, onProgress, transferList: [port2] });
  } catch (error) {
    if (failed && !signal?.aborted) throw failed.reason;
    throw error;
  } finally {
    closed = true;
    port1.close();
    port2.close();
  }
}

export function lookupOrigins(port: MessagePort | undefined, signal: AbortSignal): LookupOrigins {
  return async paths => {
    signal.throwIfAborted();
    if (!port) throw new Error('No current native baseline identity lookup is available.');
    const { promise, resolve, reject } = Promise.withResolvers<(string | null)[]>();
    const cleanup = () => {
      port.off('message', receive);
      port.off('close', closed);
      signal.removeEventListener('abort', cancel);
    };
    const receive = (reply: OriginReply) => {
      if ('ids' in reply) resolve(reply.ids);
      else reject(Object.assign(new Error(reply.message), { code: reply.code }));
    };
    const closed = () => reject(new Error('Native baseline identity lookup disconnected.'));
    const cancel = () => reject(signal.reason);
    port.once('message', receive);
    port.once('close', closed);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      port.postMessage(paths);
      return await promise;
    } finally { cleanup(); }
  };
}

export function verificationDirectory() { return mkdtempSync(join(tmpdir(), 'omp-conductor-mount-')); }

/** Stage only the necessary metadata in bounded writes; the Worker receives a checked reference. */
export async function stageEvidence<T>(directory: string, entries: readonly T[], project: (entry: T) => unknown,
  signal?: AbortSignal): Promise<EvidenceFile> {
  const path = join(directory, 'image');
  const file = await open(path, 'wx', 0o600);
  const hash = createHash('sha256');
  try {
    let batch = '', paths = 0, bytes = 0;
    for (const entry of entries) {
      const line = `${JSON.stringify(project(entry))}\n`;
      const size = Buffer.byteLength(line);
      if (paths && (paths === 256 || bytes + size > 4 * 1024 * 1024)) {
        signal?.throwIfAborted();
        hash.update(batch);
        await file.writeFile(batch);
        batch = '';
        paths = bytes = 0;
      }
      batch += line;
      paths++;
      bytes += size;
    }
    signal?.throwIfAborted();
    if (batch) {
      hash.update(batch);
      await file.writeFile(batch);
    }
    return { path, count: entries.length, digest: hash.digest('hex') };
  } finally { await file.close(); }
}

export async function verifyViewFiles(ref: MountedBranchReference, files: readonly FileDelta[], signal?: AbortSignal) {
  if (!files.length) return;
  const directory = verificationDirectory();
  try {
    const evidence = await stageEvidence(directory, files, ({ path, after }) => ({ path, after }), signal);
    await verifyMount({ op: 'view', ref, files: evidence }, signal);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
