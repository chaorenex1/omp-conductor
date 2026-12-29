import type { Database } from 'bun:sqlite';
import { addAbortListener } from 'node:events';
import { directoryMode } from '../baseline/baseline-files.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { overlayTree, type ContributionObjects, type FileDelta, type Fragment, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { mergeTrees } from '../collaboration/merge.ts';
import { confirmStagedRevision, revisionEntries, revisionTree } from '../workspace/branch-state.ts';
import { runBackground, type BackgroundProgress } from '../workspace/background.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import type { Board } from '../planning/model.ts';
import { assertWorkNotCancelled, requireActiveAttempt, type SharedAssignment } from '../planning/plan.ts';
import { diskFingerprint } from './protected-disk.ts';
import type { PublicationGitInput } from './publication-input.ts';
import type { Publication } from './publication-state.ts';
import { resolveDiscoveryFence, type ResolveDiscoveryFence } from './real-discovery-scope.ts';
import { emptyRealScanStats, type RealPathIssue, type RealScanStats } from './real-files.ts';
import { checkedControlSource, controlSource, realInputScanAuthority, realScanAuthorization, realScanReservation,
  type DiscoveryBatch, type InputScanReply, type InputScanRequest } from './real-scan-request.ts';
import type { ScanTiming } from './scan-timing.ts';
import { inputFragment } from './external-lineage.ts';
import { appendRealInput, confirmedScannedInputs, confirmScannedInputs, externalInputAfter, externalInputAt, realIdentities,
  updateRealIdentities } from '../storage/input-history.ts';
import { advanceVersionRefs, readVersionRefs, realVersionId, sameVersionRefs } from '../storage/version-refs.ts';
import { discoveryCheckpoint } from '../storage/real-discovery-cursor.ts';
import { confirmedRealIndex, confirmRealIndex, realIndexDiscoveryCoverage, realIndexIdentities } from '../storage/real-index.ts';
import type { ReceiptIndexRequest } from '../storage/real-index-receipt-worker.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceState, WorkspaceStore } from '../storage/workspace-store.ts';

/** Immutable non-team input verified in the protected original worktree. */
export interface ExternalInput {
  previousRev: string;
  revision: string;
  files: FileDelta[];
  identities: Record<string, string>;
  realRevision?: string;
  observed?: PublicationGitInput;
  observedByGroup?: string;
  /** Only migration uses this neutral transition from the old virtual head to the verified worktree. */
  cutover?: true;
  writeback?: { id: string; fragments: readonly Fragment[] };
  /** A recovery revision is an observation, not a successful publication of its old key. */
  recovery?: Pick<Publication, 'batchId' | 'files' | 'fragments' | 'diskReceipts' | 'attemptIds'>;
}

export function externalFiles(step: ExternalInput): FileDelta[] {
  if (!step.recovery && !step.writeback) return step.files;
  const team = new Set(step.recovery?.files.map(file => file.path) ??
    step.writeback?.fragments.flatMap(fragment => fragment.attemptId ? fragment.files.map(file => file.path) : []));
  return step.files.filter(file => !team.has(file.path));
}

declare module '../storage/workspace-store.ts' {
  interface WorkspaceState {
    realRev?: string;
  }
}

export type RealInput = {
  previousRev: string; revision: string; files: FileDelta[]; writebackId?: string; fragments?: readonly Fragment[];
};

export function advanceReal(tree: Tree, files: readonly FileDelta[], signal?: AbortSignal): void {
  for (const { path, before, after } of files) {
    signal?.throwIfAborted();
    if (!sameImage(tree.get(path) ?? null, before)) {
      throw new ContributionError('STALE_REAL_INPUT', `The confirmed real preimage changed at ${path}.`, { path });
    }
    if (after) tree.set(path, after); else tree.delete(path);
  }
}

export function replayRealInputs(steps: readonly RealInput[], baseline: Baseline, confirmed: string | undefined,
  observe?: (step: RealInput, tree: Tree, applied: boolean) => void, signal?: AbortSignal): Tree {
  const tree = overlayTree(baseline.entries, []);
  let head = baseline.tree;
  for (const step of steps) {
    signal?.throwIfAborted();
    if (step.previousRev !== head) throw new ContributionError('AUDIT_UNKNOWN', 'The real input lineage is discontinuous.');
    observe?.(step, tree, false);
    advanceReal(tree, step.files, signal);
    observe?.(step, tree, true);
    head = step.revision;
  }
  if (confirmed && head !== confirmed) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The real input lineage does not reach the confirmed revision.');
  }
  return tree;
}

export function currentRealTree(db: Database, board: Board, baseline: Baseline): Tree {
  const refs = readVersionRefs(db, board);
  return revisionTree(db, baseline, realVersionId(baseline.tree, refs.real.revision), refs.goalId);
}

/** Read the confirmed paths without hydrating their siblings or replaying the real chain. */
export function currentRealPaths(db: Database, board: Board, baseline: Baseline, paths: Iterable<string>): Tree {
  const refs = readVersionRefs(db, board);
  const entries = revisionEntries(db, baseline, realVersionId(baseline.tree, refs.real.revision), paths, refs.goalId);
  // A disk rename journal records both spellings, even when they share the platform's lookup key.
  for (const [path, entry] of entries) if (entry.path !== path) entries.delete(path);
  return entries;
}

export function publicationIdentities(db: Database, board: Board, files: readonly FileDelta[]): Record<string, string | null> {
  const paths = new Set<string>();
  // Disk guards also bind the original identities of existing ancestor directories.
  for (const file of files) {
    for (let path = file.path; path && !paths.has(path); path = path.slice(0, Math.max(0, path.lastIndexOf('/')))) paths.add(path);
  }
  const indexed = realIndexIdentities(db, board, paths);
  for (const path in indexed) paths.delete(path);
  return Object.assign(indexed, realIdentities(db, board, paths));
}

export function compareRealChange(previous: Tree, current: Tree, main: Tree, step: RealInput,
  steps: Array<Publication | ExternalInput>, objects: ContributionObjects, signal?: AbortSignal): Tree {
  // Logical IDs come from verified native checkpoints, not from disk inodes.
  // Reuse a proven binding for an unchanged namespace when composing by path.
  for (const [path, before] of previous) {
    signal?.throwIfAborted();
    if (before.fileId) continue;
    const after = current.get(path);
    const id = main.get(path)?.fileId ??
      steps.findLast(history => history.files.some(file => file.path === path && sameImage(file.before, before)))?.files
        .find(file => file.path === path)?.before?.fileId;
    if (!id) continue;
    previous.set(path, { ...before, fileId: id });
    if (after && (before.mode === directoryMode) === (after.mode === directoryMode)) current.set(path, { ...after, fileId: id });
  }
  const virtual = mergeTrees(previous, main, current, objects, {
    ours: steps.flatMap(history => 'batchId' in history ? history.fragments : history.writeback?.fragments ?? []),
    theirs: [inputFragment(step.revision, step.files)],
    preferTheirs: true,
  });
  if (virtual.conflicts.length) {
    throw new ContributionError('UNCONFIRMED_REAL_MERGE', 'Verified real inputs could not be safely composed with historical shared results.',
      { paths: [...new Set(virtual.conflicts.flatMap(conflict => conflict.paths))].slice(0, 256) });
  }
  return virtual.tree;
}

export function assertRealPreimages(db: Database, board: Board, baseline: Baseline, files: readonly FileDelta[]): void {
  if (!files.length) return;
  const real = currentRealPaths(db, board, baseline, files.map(file => file.path));
  for (const file of files) if (diskFingerprint(real.get(file.path) ?? null) !== diskFingerprint(file.before)) {
    throw new ContributionError('STALE_REAL_INPUT', `The confirmed worktree preimage differs at ${file.path}.`, { path: file.path });
  }
}

/** Append the physically verified team result without recomposing the already verified merge. */
export function recordRealPublication(db: Database, board: Board, baseline: Baseline,
  publication: Pick<Publication, 'batchId' | 'files' | 'fragments' | 'diskReceipts'>, previousRev: string): void {
  const { batchId, files, fragments, diskReceipts } = publication;
  const byPath = new Map(files.map(file => [file.path, file]));
  const verified = new Set<string>();
  if (byPath.size !== files.length || diskReceipts.length !== files.length || diskReceipts.some(receipt => {
    const file = byPath.get(receipt.path);
    if (!file || verified.has(file.path) || receipt.beforeFingerprint !== diskFingerprint(file.before) ||
      receipt.afterFingerprint !== diskFingerprint(file.after)) return true;
    verified.add(file.path);
    return false;
  })) throw new ContributionError('RECOVERY_REQUIRED', 'The handoff receipt does not verify its exact physical effects.');
  if (!files.length) return;
  assertRealPreimages(db, board, baseline, files);
  appendRealInput(db, board, { previousRev, revision: batchId, files, writebackId: batchId, fragments });
  updateRealIdentities(db, board, Object.fromEntries(diskReceipts.map(receipt => [receipt.path, receipt.afterIdentity])));
}

export function recordRecoveredExternalInput(db: Database, board: Board, baseline: Baseline, input: ExternalInput, previousRev: string): void {
  const files = externalFiles(input);
  if (!files.length) return;
  assertRealPreimages(db, board, baseline, files);
  appendRealInput(db, board, { previousRev, revision: input.revision, files });
  updateRealIdentities(db, board, input.identities);
}

export type RealInputSettlement = {
  issues: RealPathIssue[]; deferred: string[]; reservations?: string; watermark?: number; reservationVersion?: number;
  scanStats: RealScanStats; timing?: ScanTiming; discoveryCursor?: string; discoveryEmpty?: true; wholeScan?: true;
};
type ScanRange = { paths?: readonly string[]; namespaces?: readonly string[] };
type WatermarkCheck = (sampled: number, expanded: readonly string[], namespaces: readonly string[] | undefined,
  resolveLater: ResolveDiscoveryFence) => void;

export type RealInputOptions = ScanRange & {
  signal?: AbortSignal;
  watermark?: number;
  /** Shared only by callers using the same uninterrupted observation source. */
  observation?: { validate: (scope: ScanRange, ...args: Parameters<WatermarkCheck>) => void };
  validateWatermark?: WatermarkCheck;
  onCoverage?: (expanded: readonly string[], namespaces: readonly string[] | undefined) => void;
  discovery?: DiscoveryBatch; validateDiscovery?: () => void; deferEmptyDiscovery?: boolean;
  onProgress?: (progress: BackgroundProgress) => void;
  measure?: boolean;
} & ({ lease: WorkspaceLease; expert?: never } | { lease?: never; expert: { attempt: SharedAssignment; intent: WorkspaceIntent } });

const realScanner = new URL('./real-scan-worker.ts', import.meta.url);
const receiptIndexer = new URL('../storage/real-index-receipt-worker.ts', import.meta.url);

export type PreparedPublicationIndex = { batch: string; digest: string; authority: string };

/** The Worker reads the durable receipt by ID; the protected window still verifies disk before confirmation. */
export async function withPublicationRealIndex<T>(baseline: Baseline, goalId: string, id: string, authority: string, partial: boolean,
  confirm: (index: PreparedPublicationIndex) => T | Promise<T>): Promise<T> {
  const request = { ...controlSource(baseline.root, baseline.rootIdentity), batch: crypto.randomUUID(),
    goalId, id, authority, partial, operation: 'prepare' } satisfies ReceiptIndexRequest;
  try {
    const digest = await runBackground<string>(receiptIndexer, request, {});
    checkedControlSource(request);
    return await confirm({ batch: request.batch, digest, authority });
  } catch (error) {
    try { await runBackground(receiptIndexer, { ...request, operation: 'discard' } satisfies ReceiptIndexRequest, {}); }
    catch (cleanup) {
      if (error instanceof Error && error.cause === undefined) error.cause = cleanup;
    }
    throw error;
  }
}

class ScanReferenceRace extends ContributionError {
  constructor() { super('REAL_INPUT_RACE', 'The real or shared workspace reference or index moved during reconciliation.'); }
}

function restoreScanError(error: unknown): unknown {
  if (error instanceof Error && !(error instanceof ContributionError) && 'code' in error &&
      typeof error.code === 'string' && error.message.startsWith(`${error.code}: `)) {
    return new ContributionError(error.code, error.message.slice(error.code.length + 2),
      'evidence' in error ? error.evidence : undefined);
  }
  return error;
}

function scanWorkspace(board: Board): WorkspaceState {
  const ws = board.workspace;
  if (board.closed || !ws?.coordinator || ws.recovery || board.delivery?.state === 'pending' ||
      board.control?.mode === 'stopping' || board.control?.mode === 'stopped') {
    throw new ContributionError('STALE_WORKSPACE', 'The real worktree is not open for reconciliation.');
  }
  return ws;
}

function authorizeMember(board: Board, ws: WorkspaceState, options: RealInputOptions, baseline?: Baseline) {
  options.signal?.throwIfAborted();
  if (options.expert) {
    const { attempt, intent } = options.expert;
    if (intent.goalId !== ws.goalId || intent.runEpoch !== ws.runEpoch ||
        intent.attemptId !== attempt.attemptId || intent.authRev !== attempt.authRev ||
        intent.mountGeneration !== attempt.generation || intent.rootIdentity !== attempt.rootIdentity) {
      throw new ContributionError('STALE_WORKSPACE', 'The handoff does not own the source attempt.');
    }
    assertWorkNotCancelled(board, requireActiveAttempt(board, attempt, intent.actorSid, true));
  }
  if (!ws.baselineId || !ws.head || baseline && (baseline.root !== ws.root || baseline.rootIdentity !== ws.rootIdentity ||
      baseline.tree !== ws.baselineId)) throw new ContributionError('STALE_WORKSPACE', 'The real worktree baseline changed.');
}

type ScanMember = Pick<PromiseWithResolvers<RealInputSettlement>, 'resolve' | 'reject'> & {
  options: RealInputOptions;
  baseline?: Baseline;
  failure?: { error: unknown };
};

const queuedScans = new WeakMap<WorkspaceStore, ScanMember[]>();
const wholeRange = (scope: ScanRange) => !scope.paths || scope.paths.includes('');

function includesAncestor(paths: ReadonlySet<string>, path: string) {
  for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
    if (paths.has(path.slice(0, slash))) return true;
  }
  return false;
}

function unionRange(members: readonly ScanMember[]): ScanRange {
  if (members.some(({ options }) => wholeRange(options))) return {};
  const paths = new Set<string>(), namespaces = new Set<string>();
  for (const { options } of members) {
    for (const path of options.paths!) paths.add(path);
    for (const dir of options.namespaces ?? []) namespaces.add(dir);
  }
  // Do not fold spelling: on Windows both names may be needed to observe a rename.
  return { paths: [...paths].filter(path => !includesAncestor(paths, path)).sort(), namespaces: [...namespaces].sort() };
}

function coversRange(outer: ScanRange, inner: ScanRange) {
  if (wholeRange(outer)) return true;
  if (wholeRange(inner)) return false;
  const paths = new Set(outer.paths);
  if (inner.paths!.some(path => !paths.has(path) && !includesAncestor(paths, path))) return false;
  if (!inner.namespaces?.length) return true;
  const namespaces = new Set(outer.namespaces);
  return inner.namespaces.every(dir => namespaces.has(dir));
}

class SeparateScanMembers extends Error {
  constructor(readonly reason: 'shrink' | 'scope' | 'limit') { super(); }
}

export async function settleRealInputs(store: WorkspaceStore, options: RealInputOptions, baseline?: Baseline): Promise<RealInputSettlement> {
  // An arbitrary callback (or journal from another subscription) is not proof
  // that its numeric watermark describes anyone else's read.
  if (options.validateDiscovery || options.validateWatermark || options.discovery && !options.observation) {
    return captureRealInputs(store, options, baseline);
  }
  options.signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<RealInputSettlement>();
  let queued = queuedScans.get(store);
  if (!queued) {
    queuedScans.set(store, queued = []);
    const pending = queued;
    setImmediate(() => {
      queuedScans.delete(store);
      if (pending.length === 1) { void captureMembers(store, pending); return; }
      const observations = new Map<RealInputOptions['observation'], Map<number | undefined, ScanMember[]>>();
      for (const member of pending) {
        const { observation, watermark } = member.options;
        let watermarks = observations.get(observation);
        if (!watermarks) observations.set(observation, watermarks = new Map());
        let members = watermarks.get(watermark);
        if (!members) watermarks.set(watermark, members = []);
        members.push(member);
      }
      for (const watermarks of observations.values()) for (const members of watermarks.values()) {
        void captureMembers(store, members);
      }
    });
  }
  queued.push({ options, baseline, resolve, reject });
  return promise;
}

async function captureMembers(store: WorkspaceStore, initial: ScanMember[]) {
  let members = initial;
  for (;;) {
    const pending: ScanMember[] = [];
    for (const member of members) {
      if (member.failure) member.reject(member.failure.error);
      else if (member.options.signal?.aborted) member.reject(member.options.signal.reason);
      else pending.push(member);
    }
    if (!pending.length) return;
    try {
      if (pending.length === 1) {
        const member = pending[0]!;
        member.resolve(await captureRealInputs(store, member.options, member.baseline));
      } else await captureUnion(store, pending);
      return;
    } catch (error) {
      if (!(error instanceof SeparateScanMembers)) {
        for (const member of pending) {
          member.reject(member.failure ? member.failure.error : member.options.signal?.aborted ? member.options.signal.reason : error);
        }
        return;
      }
      if (error.reason === 'shrink') {
        members = pending;
        continue;
      }
      // Equivalent requests can still share the fallback. Confirm the smaller
      // flights in order so they do not invalidate each other's index binding.
      const scopes = new Map<string, ScanMember[]>();
      const batches: ScanMember[][] = [];
      for (const member of pending) {
        if (member.failure) { member.reject(member.failure.error); continue; }
        if (member.options.signal?.aborted) { member.reject(member.options.signal.reason); continue; }
        if (member.options.discovery || member.options.onCoverage) { batches.push([member]); continue; }
        const key = JSON.stringify(unionRange([member]));
        let peers = scopes.get(key);
        if (!peers) { scopes.set(key, peers = []); batches.push(peers); }
        peers.push(member);
      }
      if (error.reason === 'limit' && batches.length > 2) {
        const middle = Math.ceil(batches.length / 2);
        await captureMembers(store, batches.slice(0, middle).flat());
        await captureMembers(store, batches.slice(middle).flat());
      } else {
        for (const batch of batches) await captureMembers(store, batch);
      }
      return;
    }
  }
}

async function captureUnion(store: WorkspaceStore, members: ScanMember[]) {
  const check = (board: Board, ws: WorkspaceState, checkedLease?: WorkspaceLease) => {
    for (const member of members) {
      if (member.failure) continue;
      try {
        authorizeMember(board, ws, member.options, member.baseline);
        if (member.options.lease && member.options.lease !== checkedLease) store.assertLease(member.options.lease);
      } catch (error) { member.failure = { error }; }
    }
  };
  store.read(board => check(board, scanWorkspace(board)));
  const admitted = members.filter(member => !member.failure);
  if (admitted.length < 2) throw new SeparateScanMembers('shrink');
  const journals = admitted.filter(member => member.options.discovery);
  const owner = journals[0] ?? admitted.find(member => member.options.lease) ?? admitted[0]!;
  if (journals.length > 1 || admitted.some(member => member !== owner && member.options.onCoverage)) throw new SeparateScanMembers('scope');
  const scope = unionRange(admitted);
  const paths = owner.options.discovery && wholeRange(scope) ? [''] : scope.paths;
  const { namespaces } = scope;
  const distinctScopes = admitted.some(member => !coversRange(member.options, scope) || owner.options.discovery && member !== owner);
  if (distinctScopes) {
    const ranges = (scope.paths?.length ?? 0) + (namespaces?.length ?? 0);
    let bytes = 0;
    for (const values of [scope.paths, namespaces]) if (values) for (const path of values) bytes += Buffer.byteLength(path);
    if (ranges > 256 || bytes > 64 * 1024) throw new SeparateScanMembers('limit');
  }
  const { observation } = owner.options;
  const abort = new AbortController();
  const cancelIfUnowned = () => {
    if (admitted.every(member => member.failure || member.options.signal?.aborted)) {
      const first = admitted[0]!;
      abort.abort(first.failure ? first.failure.error : first.options.signal!.reason);
    }
  };
  const listeners = admitted.flatMap(({ options }) => options.signal ? [addAbortListener(options.signal, cancelIfUnowned)] : []);
  try {
    const settlement = await captureRealInputs(store, {
      ...owner.options, paths, namespaces, signal: abort.signal,
      observation: observation && distinctScopes ? { validate(...args) {
        try { observation.validate(...args); }
        catch (error) {
          if (error instanceof ContributionError && error.code === 'REAL_INPUT_RACE') throw new SeparateScanMembers('scope');
          throw error;
        }
      } } : observation,
      measure: admitted.some(({ options }) => options.measure),
      onProgress: admitted.some(({ options }) => options.onProgress) ? progress => {
        for (const member of admitted) if (!member.failure && !member.options.signal?.aborted) {
          try { member.options.onProgress?.(progress); }
          catch (error) { member.failure = { error }; }
        }
        cancelIfUnowned();
      } : undefined,
    }, undefined, (board, ws, settlement) => {
      check(board, ws, owner.options.lease);
      if (admitted.some(member => member.failure)) {
        const remaining = admitted.filter(member => !member.failure);
        // A revoked member cannot widen the paths confirmed by its survivors.
        if (!remaining.length || owner.options.discovery && owner.failure ||
            !coversRange(unionRange(remaining), scope)) throw new SeparateScanMembers('shrink');
      }
      if (distinctScopes && settlement && (settlement.issues.length || settlement.deferred.length)) {
        // An alias or namespace can be outside a caller's literal paths.
        // Do not guess which request depended on that evidence.
        throw new SeparateScanMembers('scope');
      }
    });
    for (const member of admitted) if (!member.failure) {
      const { discoveryCursor, discoveryEmpty, wholeScan, timing, ...result } = settlement;
      member.resolve({ ...result, issues: [...result.issues], deferred: [...result.deferred], scanStats: { ...result.scanStats },
        ...(member.options.discovery && { discoveryCursor, discoveryEmpty }),
        ...(wholeScan && (member.options.discovery || wholeRange(member.options)) && { wholeScan }),
        ...(member.options.measure && { timing: { ...timing } }) });
    }
    for (const member of members) if (member.failure) member.reject(member.failure.error);
  } finally {
    for (const listener of listeners) listener[Symbol.dispose]();
  }
}

async function captureRealInputs(store: WorkspaceStore, options: RealInputOptions, baseline?: Baseline,
  authorizeBatch?: (board: Board, ws: WorkspaceState, settlement?: RealInputSettlement) => void): Promise<RealInputSettlement> {
  const { lease, signal, paths, namespaces, watermark, observation, validateWatermark, discovery, validateDiscovery,
    deferEmptyDiscovery, onProgress, onCoverage, measure } = options;
  const timing: ScanTiming | undefined = measure ? {} : undefined;
  const checkAuthorization = (board: Board, expected?: InputScanRequest, settlement?: RealInputSettlement) => {
    const ws = scanWorkspace(board);
    if (!authorizeBatch) authorizeMember(board, ws, options, baseline);
    const authorization = realScanAuthorization(board), reservation = realScanReservation(board);
    if (expected && authorization !== expected.authorization) {
      throw new ContributionError('STALE_WORKSPACE', 'The real scan no longer owns the workspace.');
    }
    if (expected && reservation !== expected.reservation) {
      throw new ContributionError('REAL_INPUT_RACE', 'The writeback reservation changed during reconciliation.');
    }
    authorizeBatch?.(board, ws, settlement);
    return { authorization, reservation };
  };
  const bind = (expected?: InputScanRequest) => {
    const started = timing ? performance.now() : 0;
    signal?.throwIfAborted();
    const bound = store.read((board, db) => {
      const admission = checkAuthorization(board, expected);
      const ws = board.workspace!;
      const refs = readVersionRefs(db, board);
      const proof = discovery && discoveryCheckpoint(board, discovery);
      const checkpoint = proof && lease && (validateDiscovery || watermark !== undefined && (observation || validateWatermark)) &&
        !board.publicationPending ? proof.cursor : undefined;
      const fast = proof?.continuous && !discovery!.candidates.length && !paths?.length && !namespaces?.length &&
        realIndexDiscoveryCoverage(db, board);
      const request: InputScanRequest = { ...controlSource(ws.root, ws.rootIdentity), scan: crypto.randomUUID(),
        goalId: ws.goalId, operation: 'sample', ...admission, authority: realInputScanAuthority(board, refs, discovery),
        paths, namespaces, watermark, discovery, confirmDiscovery: !!checkpoint, deferEmptyDiscovery, measure };
      return { refs, index: ws.realIndex, history: ws.inputHistory, request, checkpoint, fast,
        reservationVersion: board.publicationReservationVersion ?? 0 };
    }, lease);
    if (timing) timing.prepare = (timing.prepare ?? 0) + performance.now() - started;
    return bound;
  };
  let active = bind();
  let rebased = false, resampled = false;
  const abandoned = new Set<InputScanRequest>();
  let failure: unknown;
  try {
    for (;;) {
      const { request, refs, index: previousIndex, history, checkpoint, fast, reservationVersion } = active;
      let reply: InputScanReply | undefined;
      let attempted = false, cursorConfirmed = false;
      try {
        if (fast) {
          reply = { settlement: { issues: [], deferred: [], watermark, reservationVersion, scanStats: emptyRealScanStats() },
            expanded: [], emptyDiscovery: true, discoveryCovered: true };
        } else {
          abandoned.add(request);
          reply = await runBackground<InputScanReply>(realScanner, request, { signal, onProgress });
        }
        const { prepared, index, settlement, expanded, namespaces: sampledNamespaces, emptyDiscovery, discoveryCovered, catalogue } = reply;
        if (emptyDiscovery) abandoned.delete(request);
        if (timing && reply.timing) {
          for (const key of Object.keys(reply.timing) as (keyof ScanTiming)[]) {
            timing[key] = (timing[key] ?? 0) + reply.timing[key]!;
          }
        }
        if (!index && !emptyDiscovery) throw new Error('The real scan did not prepare its index proof.');
        signal?.throwIfAborted();
        if (!discovery) checkedControlSource(request);
        const started = timing ? performance.now() : 0;
        let locked = started;
        try {
          const updateCursor = discoveryCovered && !(emptyDiscovery && deferEmptyDiscovery) ? checkpoint : undefined;
          const confirm = (board: Board, db: Database) => {
            // WorkspaceStore admits the lease and loads the board at confirmation.
            if (timing) locked = performance.now();
            signal?.throwIfAborted();
            checkAuthorization(board, request, settlement);
            const current = readVersionRefs(db, board);
            if (!sameVersionRefs(current, refs) || board.workspace!.realIndex?.sequence !== previousIndex?.sequence) {
              throw new ScanReferenceRace();
            }
            if (realInputScanAuthority(board, current, discovery) !== request.authority || settlement.watermark !== watermark) {
              throw new ContributionError('REAL_INPUT_RACE', 'The confirmed scan source or event watermark changed.');
            }
            if (watermark !== undefined) {
              const resolveLater: ResolveDiscoveryFence = (later, bounded = true) => resolveDiscoveryFence(db, board, later, bounded,
                index ? { batch: request.scan, digest: index, catalogue } : undefined, signal);
              observation?.validate(options, watermark, expanded, sampledNamespaces, resolveLater);
              validateWatermark?.(watermark, expanded, sampledNamespaces, resolveLater);
            }
            if (discovery) {
              checkedControlSource(request);
              validateDiscovery?.();
            }
            onCoverage?.(expanded, sampledNamespaces);
            signal?.throwIfAborted();
            attempted = true;
            if (prepared) {
              const { revision, realRevision, logicalRealRevision } = confirmScannedInputs(db, board, request.scan, request.authority, prepared);
              if (revision || realRevision || logicalRealRevision) {
                if (!revision || !realRevision || !logicalRealRevision ||
                    revision.goalId !== refs.goalId || revision.parent !== refs.shared.revision ||
                    realRevision.goalId !== refs.goalId || realRevision.parent !== realVersionId(refs.baselineTree, refs.real.revision)) {
                  throw new ContributionError('AUDIT_UNKNOWN', 'The staged version pair does not extend the captured workspace references.');
                }
                confirmStagedRevision(db, revision);
                confirmStagedRevision(db, realRevision);
                advanceVersionRefs(db, board, refs, { shared: revision.revision, real: logicalRealRevision });
              }
            }
            if (index) confirmRealIndex(db, board, request.scan, index, catalogue);
            if (updateCursor && board.workspace!.realIndex?.clean) {
              board.workspace!.realDiscoveryCursor = updateCursor;
              cursorConfirmed = true;
            }
          };
          if (emptyDiscovery && !updateCursor) store.read(confirm, lease);
          else store.mutate(confirm, lease);
        } finally {
          if (timing) {
            timing.lock = (timing.lock ?? 0) + locked - started;
            timing.confirm = (timing.confirm ?? 0) + performance.now() - locked;
          }
        }
      } catch (caught) {
        const error = restoreScanError(caught);
        let committed = false;
        if (attempted && (reply?.index || cursorConfirmed)) {
          // A failure after COMMIT must not become a second version advance.
          const { index, prepared } = reply!;
          try {
            committed = index ? store.read((_board, db) => confirmedRealIndex(db, request.goalId, request.rootIdentity, request.scan, index) &&
              (!prepared || confirmedScannedInputs(db, request.scan, request.authority, prepared))) :
              store.read(board => JSON.stringify(board.workspace!.realDiscoveryCursor) === JSON.stringify(checkpoint), lease);
          } catch (lookup) {
            if (error instanceof Error && error.cause === undefined) error.cause = lookup;
          }
        }
        if (!committed) {
          const code = error instanceof ContributionError ? error.code : undefined;
          const publicError = code === 'REAL_INPUT_RESAMPLE' ? new ScanReferenceRace() : error;
          if (!discovery && !signal?.aborted && (error instanceof ScanReferenceRace || !reply && code === 'REAL_INPUT_RACE' ||
              request.rebase && code === 'REAL_INPUT_RESAMPLE')) {
            const current = bind(request);
            // A reference rewind is not a competing append; this operation cannot reuse its admission.
            for (const kind of ['real', 'shared'] as const) {
              const before = refs[kind], after = current.refs[kind];
              if (after.seq < before.seq || (after.seq === before.seq) !== (after.revision === before.revision)) throw publicError;
            }
            if (!sameVersionRefs(current.refs, refs) || current.index?.sequence !== previousIndex?.sequence || code === 'REAL_INPUT_RESAMPLE') {
              if (!rebased && reply?.scope && previousIndex?.full && history) {
                rebased = true;
                current.request.rebase = { scan: request.scan, refs, indexSequence: previousIndex.sequence,
                  identitySequence: history.identitySequence, historyBatch: history.batch, scope: reply.scope,
                  settlement: reply.settlement, expanded: reply.expanded, namespaces: reply.namespaces, catalogue: reply.catalogue };
                active = current;
                continue;
              }
              if (!resampled) {
                resampled = true;
                active = current;
                continue;
              }
            }
          }
          throw publicError;
        }
      }
      abandoned.delete(request);
      const { settlement, emptyDiscovery } = reply!;
      if (emptyDiscovery) settlement.discoveryEmpty = true;
      if (cursorConfirmed) settlement.discoveryCursor = checkpoint!.cursor;
      if (timing) settlement.timing = timing;
      return settlement;
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    for (const request of abandoned) {
      try {
        await runBackground(realScanner, { ...request, operation: 'discard', paths: undefined, namespaces: undefined,
          discovery: undefined, rebase: undefined } satisfies InputScanRequest, {});
      } catch (cleanup) {
        if (failure instanceof Error && failure.cause === undefined) failure.cause = cleanup;
        else if (failure === undefined) process.emitWarning(cleanup instanceof Error ? cleanup : String(cleanup), 'WorkspaceScanCleanupWarning');
      }
    }
  }
}

export async function reconcileRealInputs(store: WorkspaceStore, options: RealInputOptions): Promise<RealInputSettlement> {
  const settlement = await settleRealInputs(store, options);
  if (settlement.issues.some(issue => !issue.excluded) || settlement.deferred.length && !options.paths) {
    throw new ContributionError('UNCONFIRMED_REAL_INPUT', 'Some real working paths could not yet be verified.', settlement);
  }
  return settlement;
}

/** Return the exact forward lineage, including non-team revisions without assigning an author. */
export function mainlineSteps(db: Database, board: Board, from: string, to: string): Array<Publication | ExternalInput> {
  if (from === to) return [];
  const publications = new Map<string, Publication>();
  const published = new Set<string>();
  for (const step of board.publications ?? []) {
    if (step.publishedRev === step.previousRev || publications.has(step.previousRev) || published.has(step.publishedRev)) {
      throw new ContributionError('AUDIT_UNKNOWN', 'Mainline revision history is ambiguous.');
    }
    published.add(step.publishedRev);
    publications.set(step.previousRev, step);
  }
  const result: Array<Publication | ExternalInput> = [];
  const visited = new Set<string>();
  for (let rev = from; rev !== to;) {
    if (visited.has(rev)) throw new ContributionError('AUDIT_UNKNOWN', 'Mainline revision history contains a cycle.');
    const publication = publications.get(rev);
    const external = externalInputAfter(db, board, rev);
    if (publication && (external || externalInputAt(db, board, publication.publishedRev)) ||
      external && (external.revision === rev || published.has(external.revision))) {
      throw new ContributionError('AUDIT_UNKNOWN', 'Mainline revision history is ambiguous.');
    }
    const step = publication ?? external;
    if (!step) throw new ContributionError('SYNC_GAP', 'No verified forward history reaches the requested mainline revision.');
    visited.add(rev);
    result.push(step);
    rev = 'batchId' in step ? step.publishedRev : step.revision;
  }
  return result;
}

export function sameImage(a: TreeEntry | null, b: TreeEntry | null): boolean {
  return a?.mode === b?.mode && a?.size === b?.size && a?.object === b?.object;
}

