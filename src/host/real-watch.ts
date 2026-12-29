import { addAbortListener } from 'node:events';
import { worktreeBoundary } from '../baseline/baseline-git.ts';
import { coversPath, pathKey, relatedPaths } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import { assertWorkNotCancelled, requireActiveAttempt } from '../planning/plan.ts';
import { settleRealInputs, type RealInputOptions, type RealInputSettlement } from '../publication/external-input.ts';
import type { ResolveDiscoveryFence } from '../publication/real-discovery-scope.ts';
import type { RealPathIssue, RealScanStats } from '../publication/real-files.ts';
import type { DiscoveryBatch } from '../publication/real-scan-request.ts';
import { externalRealInputPathPage, realInputCount } from '../storage/input-history.ts';
import { readRealDiscoveryCursor, sameDiscoveryRoot } from '../storage/real-discovery-cursor.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import type { BackgroundProgress } from '../workspace/background.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { DiscoveryFlag, startDiscovery, type DiscoveryCandidate, type DiscoveryEvents, type DiscoveryLoss,
  type DiscoverySession, type DiscoverySource } from './discovery-wire.ts';

const maxRanges = 256;
const maxRangeBytes = 64 * 1024;
const maxFenceRanges = 16_384;
const maxFenceBytes = 2 * 1024 * 1024;
const noticePage = 128;
const progressIntervalMs = 250;
const cursorToken = /^(?:0|[1-9]\d{0,19})$/;
const namespaceOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

export function formatExternalPaths(paths: readonly string[]): string {
  const escaped = [...new Set(paths)].sort().map(path => path.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, char =>
    `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`));
  return `文件有变化：${escaped.join(', ')}`;
}

export type RealInputScope = Pick<RealInputOptions, 'paths' | 'namespaces'>;
type ExpertSample = RealInputScope & Pick<Extract<RealInputOptions, { expert: unknown }>, 'expert'> & { signal?: AbortSignal };
type Range = { path: string; namespace: boolean; watermark: number };
type Observation = { watermark: number; blocker?: ContributionError; race?: true };
type LiveMessage = DiscoveryEvents | DiscoveryLoss;
type ObservationSource = NonNullable<RealInputOptions['observation']>;
type DiscoveryConnection = {
  session: DiscoverySession; readyAbort: AbortController; source?: DiscoverySource; tail: string; early: LiveMessage[];
  observation: ObservationSource; unprovenObservation: ObservationSource;
  verifyOnFlush?: 'fsevents' | 'degraded';
};
type DiscoveryPrefix = Pick<DiscoveryBatch, 'from' | 'cursor'>;

export type RealScanProgress = BackgroundProgress & { watermark: number; updatedAt: number; scanStats?: RealScanStats };

export interface RealWatcher {
  readonly watermark: number;
  readonly busy: boolean;
  flush(signal?: AbortSignal): Promise<void>;
  sample(options: ExpertSample): Promise<RealInputSettlement>;
  refresh(board: Board): void;
  close(): Promise<void>;
}

function boundary(board: Board) {
  const { root, repository, provider } = board.workspace!;
  return worktreeBoundary(root, repository?.gitDir, repository?.commonDir, repository?.indexPath,
    provider?.state === 'mounted' ? provider.mountRoot : undefined);
}

function sameDiscoverySource(a: Omit<DiscoverySource, 'instance'>, b: DiscoverySource) {
  return a.rootIdentity === b.rootIdentity && a.volume === b.volume && a.journal === b.journal && a.rules === b.rules;
}

function validInterval(from: string, cursor: string) {
  return cursorToken.test(cursor) && BigInt(cursor) <= 0xffff_ffff_ffff_ffffn &&
    (!from || cursorToken.test(from) && BigInt(cursor) >= BigInt(from));
}

async function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const interrupted = Promise.withResolvers<never>();
  using cancelled = addAbortListener(signal, () => interrupted.reject(signal.reason));
  return await Promise.race([work, interrupted.promise]);
}

function touchesTree(range: Range, path: string) {
  return !range.path || !path || relatedPaths(range.path, path);
}

function touchesNamespace(path: string, directory: string) {
  return coversPath(path, directory) || pathKey(namespaceOf(path)) === pathKey(directory);
}

function orderedScope(paths?: readonly string[], namespaces?: Iterable<string>): RealInputScope {
  if (!paths) return {};
  const distinct = new Set(paths);
  if (distinct.has('')) return {};
  const ranges: { path: string; key: string; namespace: boolean }[] = [];
  for (const path of distinct) {
    let covered = false;
    // An ancestor with another spelling can be the missing side of a rename.
    for (let dir = namespaceOf(path); dir; dir = namespaceOf(dir)) {
      if (distinct.has(dir)) { covered = true; break; }
    }
    if (!covered) ranges.push({ path, key: pathKey(path), namespace: false });
  }
  for (const path of new Set(namespaces)) ranges.push({ path, key: pathKey(path), namespace: true });
  if (ranges.length > maxRanges || ranges.reduce((size, range) => size + Buffer.byteLength(range.path), 0) > maxRangeBytes) return {};
  ranges.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const ordered: string[] = [], directories: string[] = [];
  for (const range of ranges) (range.namespace ? directories : ordered).push(range.path);
  return { paths: ordered, namespaces: directories };
}

function rangeKey(path: string, namespace: boolean) { return `${namespace ? 'd' : 'p'}:${path}`; }

class EventClock {
  watermark = 0;
  private gap = 0;
  private bytes = 0;
  // Confirmations may remove pending work while an expert sample is in flight.
  // Retain the most recent observation independently of the scheduler queue.
  private readonly recent = new Map<string, { watermark: number; path: string; candidate?: DiscoveryCandidate; bounded: boolean }>();

  uncertain() {
    this.gap = ++this.watermark;
    this.forgetConfirmedFences();
    return this.watermark;
  }

  lostAfter(watermark: number) {
    return this.gap > watermark;
  }

  forgetConfirmedFences() {
    this.recent.clear();
    this.bytes = 0;
  }

  record(key: string, path: string, retain: boolean, candidate?: DiscoveryCandidate, bounded = false) {
    const watermark = ++this.watermark;
    if (!retain) return;
    const prior = this.recent.get(key);
    if (!prior) this.bytes += Buffer.byteLength(key);
    else if (candidate && prior.candidate) candidate = { ...candidate, flags: candidate.flags | prior.candidate.flags };
    this.recent.set(key, { watermark, path, candidate, bounded });
    if (this.recent.size > maxFenceRanges || this.bytes > maxFenceBytes) return this.uncertain();
  }

  assertSample(scope: RealInputScope, sampled: number, expanded: readonly string[], namespaces: readonly string[] | undefined,
    resolveLater: ResolveDiscoveryFence) {
    const stale = () => new ContributionError('REAL_INPUT_RACE',
      'The watcher observed a change in the sampled working paths or their ancestors.');
    if (this.lostAfter(sampled)) throw stale();
    const inspected = namespaces ?? scope.namespaces;
    const hitsPath = (path: string) => !path || !scope.paths || scope.paths.some(value => relatedPaths(path, value)) ||
      expanded.some(value => !value || relatedPaths(path, value)) || inspected?.some(dir => touchesNamespace(path, dir));
    let journal: DiscoveryCandidate[] | undefined;
    let hints: DiscoveryCandidate[] | undefined;
    for (const { watermark, path, candidate, bounded } of this.recent.values()) {
      if (watermark <= sampled) continue;
      if ((path || !candidate) && hitsPath(path)) throw stale();
      if (candidate) {
        if (bounded) (journal ??= []).push(candidate);
        else (hints ??= []).push(candidate);
      }
    }
    const hits = (ranges: RealInputScope) => !ranges.paths || ranges.paths.some(hitsPath) || ranges.namespaces?.some(dir =>
      !dir || !scope.paths || scope.paths.some(path => relatedPaths(dir, path)) ||
      expanded.some(path => !path || relatedPaths(dir, path)) ||
      inspected?.some(path => !path || relatedPaths(dir, path)));
    if ((journal && hits(resolveLater(journal))) || (hints && hits(resolveLater(hints, false)))) throw stale();
  }
}

function unavailable() {
  return new ContributionError('UNCONFIRMED_REAL_INPUT', 'Real worktree observation is unavailable while its owner is stopped or recovering.');
}

function observationAllowed(board: Board) {
  return !board.closed && board.workspace?.baselineId && !board.workspace.recovery && board.delivery?.state !== 'pending' &&
    board.control?.mode !== 'stopping' && board.control?.mode !== 'stopped';
}

const directWatchers = new WeakMap<WorkspaceStore, {
  owner: WorkspaceLease; discover: typeof startDiscovery; watcher: RealWatcher; users: number;
}>();

/** A direct native workspace follows the same event fence as a routed handoff. */
export async function sampleHandoffRealInputs(store: WorkspaceStore, options: ExpertSample,
  discover = startDiscovery): Promise<RealInputSettlement> {
  options.signal?.throwIfAborted();
  const board = store.view();
  const ws = board.workspace;
  if (!observationAllowed(board) || ws?.coordinator?.pid !== process.pid) throw unavailable();
  const owner = { goalId: ws.goalId, runEpoch: ws.runEpoch, session: ws.coordinator.session };
  let shared = directWatchers.get(store);
  if (!shared || shared.discover !== discover || shared.owner.goalId !== owner.goalId ||
      shared.owner.runEpoch !== owner.runEpoch || shared.owner.session !== owner.session) {
    shared = { owner, discover, watcher: watchRealInputs(store, owner, { wake() {}, ready: () => false, discover }), users: 0 };
    directWatchers.set(store, shared);
  }
  shared.users++;
  try { return await shared.watcher.sample(options); }
  finally {
    if (--shared.users === 0) {
      if (directWatchers.get(store) === shared) directWatchers.delete(store);
      await shared.watcher.close();
    }
  }
}

function blocked(issues: RealPathIssue[], deferred: string[]) {
  return new ContributionError('UNCONFIRMED_REAL_INPUT', 'Some real working paths could not yet be verified.', { issues, deferred });
}

export function watchRealInputs(store: WorkspaceStore, lease: WorkspaceLease,
  callbacks: { wake: () => void; notice?: (text: string) => void | Promise<void>; ready?: () => boolean;
    progress?: (progress: RealScanProgress) => void; discover?: typeof startDiscovery }, from?: number): RealWatcher {
  const initial = store.view();
  const { root, rootIdentity } = initial.workspace!;
  let excluded = boundary(initial);
  let repository = initial.workspace?.repository;
  let mountRoot = initial.workspace?.provider?.state === 'mounted' ? initial.workspace.provider.mountRoot : undefined;
  const cursor = { ordinal: from ?? (initial.workspace?.baselineId ? realInputCount(initial) : 0), position: Number.MAX_SAFE_INTEGER };
  const clock = new EventClock();
  const lifetime = new AbortController();
  const samples = new Map<Promise<RealInputSettlement>, { abort: AbortController; expert: ExpertSample['expert'] }>();
  let observer: DiscoveryConnection | undefined;
  let observationEnabled = !!observationAllowed(initial);
  let starting: Promise<void> | undefined;
  let retiring: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let connectionFailure: ContributionError | undefined;
  let startupPending = false;
  let rearmAfterLoss = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let noticing: ReturnType<typeof setImmediate> | undefined;
  let restartDelay = 100;
  let retryDelay = 50;
  let delayed = false;
  let full = 0;
  let fullReason = '';
  let current: Promise<Observation> | undefined;
  let activeAbort: AbortController | undefined;
  let last: Observation = { watermark: 0 };
  let issued = '';
  let blockedHead: string | undefined;
  let reservation: string | undefined;
  let reservationVersion = 0;
  const pending = new Map<string, Range>();
  const candidates = new Map<string, DiscoveryCandidate>();
  const openWrites = new Map<string, DiscoveryCandidate>();
  let candidateBytes = 0;
  let prefix: DiscoveryPrefix | undefined;
  let prefixPending = false;
  let prefixNeedsFull = false;
  let idlePrefix = false;
  let queuedBytes = 0;
  const waiting = new Set<string>();
  const unresolved = new Map<string, RealPathIssue>();
  let progress: RealScanProgress | undefined;
  let progressAt = -Infinity;

  const notice = (text: string) => {
    // Inbox delivery is advisory and never holds a scan or dispatch open.
    void Promise.resolve().then(() => lifetime.signal.aborted ? undefined : callbacks.notice?.(text)).catch(() => {});
  };
  const warn = (message: string) => {
    if (message && issued !== message) notice(message);
    issued = message;
  };
  const fill = (watermark: number, reason = 'worktree-coverage') => {
    full = watermark;
    fullReason = reason;
    pending.clear();
    candidates.clear();
    queuedBytes = candidateBytes = 0;
  };
  const hasWork = () => full !== 0 || pending.size > 0 || candidates.size > 0 || prefixPending;
  const queue = (range: Range) => {
    if (range.watermark <= full) return;
    if (!range.namespace) {
      for (let dir = namespaceOf(range.path); dir; dir = namespaceOf(dir)) {
        const key = rangeKey(dir, false);
        const ancestor = pending.get(key);
        if (!ancestor) continue;
        // Do not mutate the in-flight range: its confirmation cannot consume this new observation.
        if (range.watermark > ancestor.watermark) pending.set(key, { ...ancestor, watermark: range.watermark });
        return;
      }
      const prefix = `${range.path}/`;
      for (const [key, child] of pending) {
        if (child.namespace || !child.path.startsWith(prefix)) continue;
        pending.delete(key);
        queuedBytes -= Buffer.byteLength(child.path);
        if (child.watermark > range.watermark) range = { ...range, watermark: child.watermark };
      }
    }
    const key = rangeKey(range.path, range.namespace);
    const older = pending.get(key);
    if (!older) queuedBytes += Buffer.byteLength(range.path);
    if (!older || older.watermark <= range.watermark) pending.set(key, range);
    if (pending.size + candidates.size > maxRanges || queuedBytes + candidateBytes > maxRangeBytes) {
      fill(clock.watermark, 'candidate-limit');
    }
  };
  const requeueReleasedPaths = (board: Board) => {
    if (!waiting.size || reservation === board.publicationPending?.batchId &&
        reservationVersion === (board.publicationReservationVersion ?? 0)) return;
    const watermark = ++clock.watermark;
    for (const path of waiting) {
      if (!path) fill(clock.uncertain());
      else queue({ path, namespace: false, watermark });
    }
    waiting.clear();
    reservation = undefined;
    reservationVersion = 0;
  };
  const activeOwner = (board: Board) => board.workspace?.goalId === lease.goalId && board.workspace.runEpoch === lease.runEpoch &&
    board.workspace.root === root && board.workspace.rootIdentity === rootIdentity &&
    board.workspace.coordinator?.session === lease.session && board.workspace.coordinator.pid === process.pid;
  const assertOwner = () => {
    lifetime.signal.throwIfAborted();
    const board = store.view();
    if (!activeOwner(board) || !observationAllowed(board)) throw unavailable();
    store.assertProduction(lease);
  };
  const publish = (board: Board) => {
    if (!activeOwner(board) || lifetime.signal.aborted || callbacks.ready?.() === false || !board.workspace?.baselineId) return;
    const through = realInputCount(board);
    if ((through <= cursor.ordinal && cursor.position === Number.MAX_SAFE_INTEGER) || noticing) return;
    if (!callbacks.notice) {
      cursor.ordinal = through;
      cursor.position = Number.MAX_SAFE_INTEGER;
      return;
    }
    // Read only a bounded path projection; never hydrate the changed files to notify.
    const changes = store.read((state, db) => externalRealInputPathPage(db, state, cursor, through, noticePage));
    const more = changes.length === noticePage;
    const tail = changes.at(-1);
    cursor.ordinal = more ? tail!.ordinal : through;
    cursor.position = more ? tail!.position : Number.MAX_SAFE_INTEGER;
    if (tail) notice(formatExternalPaths(changes.map(change => change.path)));
    if (more) {
      noticing = setImmediate(() => {
        noticing = undefined;
        if (!lifetime.signal.aborted) {
          try { publish(store.view()); }
          catch { warn('The real workspace notification history is unavailable.'); }
        }
      });
    }
  };
  const report = (watermark: number, value: BackgroundProgress, terminal = false, scanStats?: RealScanStats) => {
    if (!callbacks.progress || lifetime.signal.aborted) return;
    if (progress?.watermark === watermark && progress.stage === value.stage && progress.files === value.files &&
        progress.bytes === value.bytes && progress.batches === value.batches && progress.errors === value.errors) return;
    const now = performance.now();
    if (!terminal && progress?.stage === value.stage && now - progressAt < progressIntervalMs) return;
    progressAt = now;
    progress = { ...value, watermark, updatedAt: Date.now(), scanStats };
    callbacks.progress(progress);
  };
  const schedule = (delay: number) => {
    if (lifetime.signal.aborted || !observationEnabled || !observer?.source || current ||
        (observer.verifyOnFlush === 'degraded' && !startupPending) || callbacks.ready?.() === false || timer && !delayed) return;
    clearTimeout(timer);
    delayed = delay > 15;
    timer = setTimeout(() => { void scan(false); }, delay);
    timer.unref();
  };
  function scan(foreground: boolean): Promise<Observation> {
    clearTimeout(timer);
    timer = undefined;
    delayed = false;
    if (current) return current;
    const watermark = clock.watermark;
    const connection = observer;
    if (!connection?.source) return Promise.resolve({ watermark, blocker: connectionFailure ?? unavailable() });
    if (!hasWork() && !(foreground && (idlePrefix || prefixNeedsFull))) return Promise.resolve({ ...last, watermark });
    const whole = full;
    const batch = [...pending.values()];
    const replay = [...candidates];
    const writerFence = openWrites.size ? [...openWrites] : undefined;
    const endpoint = prefix;
    const paths: string[] = [], namespaces: string[] = [];
    if (!whole) for (const range of batch) (range.namespace ? namespaces : paths).push(range.path);
    const scope = orderedScope(whole ? undefined : paths, namespaces);
    // The staged owner catalogue can prove that late bounded journal records
    // during a full scan name identities outside this worktree.
    const observation = connection.observation;
    const discovery = discoveryBatch(connection.source, replay.map(([, candidate]) => candidate),
      !scope.paths ? fullReason || 'worktree-coverage' : undefined, writerFence?.map(([, candidate]) => candidate));
    const deferEmptyDiscovery = !foreground && !startupPending && discovery !== undefined;
    const abort = activeAbort = new AbortController();
    const signal = AbortSignal.any([abort.signal, lifetime.signal]);
    let retry: number | undefined;
    const run = async (): Promise<Observation> => {
      let latest: BackgroundProgress = { stage: 'starting', files: 0, bytes: 0, batches: 0, errors: 0 };
      try {
        assertOwner();
        if (!deferEmptyDiscovery) report(watermark, latest, true);
        let covered: readonly string[] = [];
        let inspected = scope.namespaces;
        // Undefined paths with discovery selects its candidates; an explicit
        // recovery gap is carried in the batch when this scope requires a full scan.
        const settlement = await settleRealInputs(store, { lease, ...scope, signal, watermark, observation, discovery, deferEmptyDiscovery,
          onCoverage(expanded, namespaces) {
            covered = expanded;
            inspected = namespaces ?? inspected;
          },
          onProgress: value => { latest = value; report(watermark, value); } });
        signal.throwIfAborted();
        if (observer !== connection) {
          retry = 0;
          return { watermark, race: true };
        }
        startupPending = false;
        if (full === whole) { full = 0; fullReason = ''; }
        for (const range of batch) {
          const key = rangeKey(range.path, range.namespace);
          if (pending.get(key) === range) {
            pending.delete(key);
            queuedBytes -= Buffer.byteLength(range.path);
          }
        }
        for (const [key, candidate] of replay) {
          if (candidates.get(key) === candidate) {
            candidates.delete(key);
            candidateBytes -= Buffer.byteLength(key);
          }
        }
        if (endpoint) {
          idlePrefix = !!settlement.discoveryEmpty && deferEmptyDiscovery;
          if (settlement.discoveryCursor === endpoint.cursor) {
            for (const [id, candidate] of writerFence ?? []) if (openWrites.get(id) === candidate) openWrites.delete(id);
            prefix = prefix === endpoint ? undefined : prefix && { ...prefix, from: endpoint.cursor };
            prefixPending = prefix !== undefined;
            prefixNeedsFull = false;
          } else {
            // A partially verified batch cannot be forgotten as a clean
            // prefix. Its next confirmation has to cover the missing ranges.
            if (prefix === endpoint) prefixPending = false;
            if (!idlePrefix) prefixNeedsFull = true;
          }
        }
        const complete = settlement.wholeScan === true;
        if (complete) { unresolved.clear(); waiting.clear(); }
        const relevant = (path: string) => complete ||
          scope.paths?.some(value => coversPath(value, path)) || inspected?.includes(path) ||
          covered.some(value => value && coversPath(value, path));
        for (const path of unresolved.keys()) if (relevant(path)) unresolved.delete(path);
        for (const path of waiting) if (relevant(path)) waiting.delete(path);
        for (const path of settlement.deferred) waiting.add(path);
        if (waiting.size > maxRanges) { waiting.clear(); waiting.add(''); }
        reservation = waiting.size ? settlement.reservations : undefined;
        reservationVersion = waiting.size ? settlement.reservationVersion ?? 0 : 0;
        blockedHead = undefined;
        for (const issue of settlement.issues) {
          if (issue.excluded) continue;
          unresolved.set(issue.path, issue);
          if (!issue.retry) continue;
          if (!issue.path) { fill(clock.uncertain()); continue; }
          // A failed namespace invalidates even deeply nested candidate images.
          // A successful direct-child listing alone could not recover them.
          queue({ path: issue.path, namespace: false, watermark });
          if (inspected?.includes(issue.path)) queue({ path: issue.path, namespace: true, watermark });
        }
        if (unresolved.size > maxRanges) {
          unresolved.clear();
          unresolved.set('', { path: '', reason: 'Additional working paths could not be verified.', retry: true });
          fill(clock.uncertain());
        }
        const issues = [...unresolved.values()];
        const deferred = [...waiting];
        const errors = issues.slice(0, 8).map(issue => `${JSON.stringify(issue.path || '.')}: ${issue.reason}`).join('\n');
        warn(errors ? `Some real workspace paths could not be verified:\n${errors}` : '');
        const blocker = issues.length || deferred.length ? blocked(issues, deferred) : undefined;
        if (!(settlement.discoveryEmpty && deferEmptyDiscovery)) {
          report(watermark, { ...latest, stage: blocker ? 'blocked' : 'confirmed', errors: Math.max(latest.errors, issues.length) },
            true, settlement.scanStats);
        }
        retry = issues.some(issue => issue.retry) ? retryDelay : 15;
        retryDelay = issues.some(issue => issue.retry) ? Math.min(retryDelay * 2, 1000) : 50;
        return { watermark, blocker };
      } catch (error) {
        if (signal.aborted) error = signal.reason;
        if (!signal.aborted && (observer !== connection || error instanceof ContributionError && error.code === 'REAL_INPUT_RACE')) {
          retry = 15;
          report(watermark, { ...latest, stage: 'resampling' }, true);
          return { watermark, race: true };
        }
        let blocker = error instanceof ContributionError ? error : new ContributionError('UNCONFIRMED_REAL_INPUT',
          observer?.source ? 'Real workspace reconciliation failed.' : 'The real workspace watcher could not verify the current inputs.');
        if (!signal.aborted) {
          try {
            const board = store.view();
            blockedHead = board.workspace?.head;
            // Native admission can detect a revoked lease before the watcher's next owner check.
            if (blocker.code === 'STALE_WORKSPACE' && (!activeOwner(board) || !observationAllowed(board))) blocker = unavailable();
          } catch { /* A revoked or unavailable owner cannot confirm this scan. */ }
          warn(blocker.message);
          report(watermark, { ...latest, stage: 'blocked', errors: latest.errors + 1 }, true);
        }
        return { watermark, blocker };
      }
    };
    current = Promise.resolve().then(run).then(result => last = result).finally(() => {
      current = undefined;
      activeAbort = undefined;
      if (!samples.size) clock.forgetConfirmedFences();
      if (!lifetime.signal.aborted) {
        try {
          const board = store.view();
          if (activeOwner(board) && observationAllowed(board)) requeueReleasedPaths(board);
          publish(board);
        } catch { warn('The real workspace notification history is unavailable.'); }
        if (retry !== undefined && hasWork()) schedule(retry);
        // A scan may stop being the last busy resource without creating a
        // content version (for example, an identical rewrite).
        callbacks.wake();
      }
    });
    return current;
  }
  function discoveryBatch(source: DiscoverySource, observed: readonly DiscoveryCandidate[], gap?: string,
    writers: readonly DiscoveryCandidate[] = []): DiscoveryBatch | undefined {
    const reason = gap ?? (prefixNeedsFull ? 'unconfirmed-prefix' : undefined);
    if (!reason && !prefix && !observed.length) return;
    // A full scan can establish an anchor, but cannot attest a journal
    // interval across writers reported open until a later interval closes them.
    return { source, from: prefix?.from ?? '', cursor: prefix?.cursor ?? '', gap: reason,
      candidates: reason ? writers : writers.length ? [...observed, ...writers] : observed };
  }

  function observationFence(connection: () => DiscoveryConnection, knownJournalTopology: boolean): ObservationSource {
    return { validate(scope, sampled, expanded, namespaces, resolveLater) {
      lifetime.signal.throwIfAborted();
      if (observer !== connection()) throw new ContributionError('REAL_INPUT_RACE', 'The real worktree subscription changed during sampling.');
      clock.assertSample(scope, sampled, expanded, namespaces,
        (later, bounded = true) => resolveLater(later, bounded && knownJournalTopology));
    } };
  }

  function retainWriters(observed: readonly DiscoveryCandidate[]) {
    for (const candidate of observed) {
      const id = candidate.fileId;
      if (!(candidate.flags & DiscoveryFlag.unclosed)) {
        if (id) openWrites.delete(id);
        continue;
      }
      if (!id || id.length > 256 || candidate.parentId.length > 256 || openWrites.size >= maxRanges && !openWrites.has(id)) return false;
      openWrites.set(id, { ...candidate, path: '' });
    }
    return true;
  }

  function enqueueCandidates(observed: readonly DiscoveryCandidate[], bounded: boolean, fsevents = false) {
    let any = false;
    let whole = false;
    for (const candidate of observed) {
      let path = candidate.path;
      const unknown = !!(candidate.flags & DiscoveryFlag.uncertainMembership);
      if (path && excluded(path)) {
        const marker = path.match(/^(.+)\/\.git$/i)?.[1];
        if (marker && !excluded(marker)) path = marker;
        else if (!candidate.fileId && !unknown) continue;
        else path = '';
      }
      any = true;
      // FSEvents requests periodic verification of nested mounts; these
      // directory-only frames do not assert a mutation during this sample.
      const periodic = fsevents && !bounded && !!path && !candidate.fileId && !candidate.parentId &&
        candidate.flags === DiscoveryFlag.directory;
      const retain = !periodic && (current !== undefined || samples.size > 0);
      const key = JSON.stringify([candidate.path, candidate.fileId, candidate.parentId]);
      const identity = (candidate.fileId || bounded && candidate.parentId) ? candidate : undefined;
      if (retain && (unknown || !path && !identity)) clock.uncertain();
      else {
        const overflow = clock.record(bounded ? `j:${key}` : key, path, retain, identity, bounded);
        if (overflow !== undefined) {
          fill(overflow, 'live-fence-limit');
          whole = true;
        }
      }
      if (whole) continue;
      const previous = candidates.get(key);
      if (!previous) candidateBytes += Buffer.byteLength(key);
      // Replace the object even when its scope is unchanged: a running scan
      // must not delete a newer observation of the same name.
      const earlierFlags = previous?.flags ?? 0;
      candidates.set(key, { ...candidate, flags: candidate.flags | (bounded ? earlierFlags & ~DiscoveryFlag.unclosed : earlierFlags) });
      if (candidates.size + pending.size > maxRanges || candidateBytes + queuedBytes > maxRangeBytes) {
        // The next scan covers the dropped queue. Keep recording the frame
        // for the current sample: only overlapping events can invalidate it.
        fill(clock.watermark, 'candidate-limit');
        whole = true;
      }
    }
    return any;
  }

  function disconnected(previous: DiscoveryConnection | undefined, reason: unknown) {
    if (observer !== previous || lifetime.signal.aborted) return;
    observer = undefined;
    clearTimeout(timer);
    timer = undefined;
    rearmAfterLoss = true;
    prefix = undefined;
    startupPending = prefixPending = prefixNeedsFull = idlePrefix = false;
    openWrites.clear();
    fill(clock.uncertain());
    const detail = reason instanceof Error ? reason.message : String(reason);
    connectionFailure = new ContributionError('UNCONFIRMED_REAL_INPUT', `Real workspace discovery is unavailable: ${detail}`);
    previous?.readyAbort.abort(connectionFailure);
    warn(connectionFailure.message);
    retiring = previous?.session.close();
    void retiring?.catch(() => {}); // Closure is also awaited before another instance is admitted.
    reconnect = setTimeout(() => { void subscribe(); }, restartDelay);
    reconnect.unref();
    restartDelay = Math.min(restartDelay * 2, 2_000);
    callbacks.wake();
  }

  function live(opened: DiscoveryConnection, message: LiveMessage) {
    if (lifetime.signal.aborted || observer !== opened) return;
    const source = opened.source;
    if (!source) {
      if (message.type === 'loss') disconnected(opened, message.reason);
      else if (opened.early.length >= 8) disconnected(opened, 'events exceeded the readiness buffer');
      else opened.early.push(message);
      return;
    }
    if (!sameDiscoverySource(source, message.source) || source.instance !== message.source.instance) {
      disconnected(opened, 'subscription source changed');
      return;
    }
    if (message.type === 'loss') {
      disconnected(opened, message.reason);
      return;
    }
    if (message.from || message.cursor) {
      if (!opened.tail || message.from !== opened.tail || !validInterval(message.from, message.cursor)) {
        disconnected(opened, 'the live cursor did not extend the observed prefix');
        return;
      }
      if (message.cursor !== opened.tail) {
        prefix = { from: prefix?.from ?? opened.tail, cursor: message.cursor };
        opened.tail = message.cursor;
        prefixPending = true;
        ++clock.watermark;
      } else if (message.candidates.length) {
        disconnected(opened, 'a zero-length live interval carried candidates');
        return;
      }
    }
    if (message.cursor && !retainWriters(message.candidates)) {
      disconnected(opened, 'journal writer tracking limit was exceeded');
      return;
    }
    if (enqueueCandidates(message.candidates, Boolean(message.cursor), opened.verifyOnFlush === 'fsevents')) {
      blockedHead = undefined;
      retryDelay = 50;
      schedule(15);
    }
    // An empty live interval is available to flush or the next real batch.
    // Confirming it on a timer alone can track our own cursor write forever.
  }

  function subscribe(): Promise<void> {
    if (starting) return starting;
    clearTimeout(reconnect);
    reconnect = undefined;
    const connect = async () => {
      if (retiring) await Promise.allSettled([retiring]);
      if (lifetime.signal.aborted) return;
      retiring = undefined;
      let opened: DiscoveryConnection | undefined;
      try {
        const saved = rearmAfterLoss ? undefined : readRealDiscoveryCursor(store.view());
        const session = (callbacks.discover ?? startDiscovery)({ root, rootIdentity, ...(saved && {
          volume: saved.volume, journal: saved.journal, cursor: saved.cursor,
        }) }, message => { if (opened) live(opened, message); });
        const connection: DiscoveryConnection = opened = observer = { session, readyAbort: new AbortController(), tail: '', early: [],
          observation: observationFence(() => connection, true), unprovenObservation: observationFence(() => connection, false) };
        const admitted = session.ready.then(ready => {
          if (lifetime.signal.aborted || observer !== connection) return;
          if (!sameDiscoveryRoot(rootIdentity, ready.source.rootIdentity)) {
            throw new Error('The discovery subscription belongs to a different worktree root.');
          }
          if (ready.gap.startsWith('inotify-degraded:')) {
            connection.verifyOnFlush = 'degraded';
            warn(`Real workspace discovery is limited (${ready.gap}); explicit flushes will verify all working paths.`);
          } else if (ready.gap.startsWith('fsevents-')) connection.verifyOnFlush = 'fsevents';
          const endpoint = connection.verifyOnFlush !== 'degraded' && validInterval(ready.from, ready.cursor) ? ready.cursor : '';
          connection.source = ready.source;
          connection.tail = endpoint;
          startupPending = true;
          connectionFailure = undefined;
          restartDelay = 100;
          const continuous = saved && !ready.gap && endpoint && ready.from === saved.cursor &&
            sameDiscoverySource(saved, { ...ready.source, rootIdentity });
          if (endpoint && !retainWriters(ready.candidates)) throw new Error('Journal writer tracking limit was exceeded.');
          if (!continuous) fill(clock.uncertain(), ready.gap || 'unproven-prefix');
          else enqueueCandidates(ready.candidates, true);
          // A gap endpoint only anchors a full scan begun after subscription.
          if (endpoint) {
            prefix = { from: ready.from, cursor: endpoint };
            prefixPending = true;
            ++clock.watermark;
          }
          for (const message of connection.early) live(connection, message);
          connection.early.length = 0;
          schedule(0);
        });
        await until(admitted, AbortSignal.any([connection.readyAbort.signal, lifetime.signal, AbortSignal.timeout(10_000)]));
      } catch (error) { disconnected(opened, error); }
    };
    return starting = connect().finally(() => { starting = undefined; });
  }

  async function readyForSample(signal: AbortSignal) {
    if (!observer?.source) await until(subscribe(), signal);
    signal.throwIfAborted();
    const connection = observer;
    if (!connection?.source) throw connectionFailure ?? unavailable();
    return connection;
  }

  function sample(options: ExpertSample) {
    assertOwner();
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, lifetime.signal, ...(options.signal ? [options.signal] : [])]);
    signal.throwIfAborted();
    const promise = (async () => {
      const connection = await readyForSample(signal);
      assertOwner();
      const namespaces = new Set(options.namespaces);
      if (options.paths) for (const range of pending.values()) {
        if (range.namespace && options.paths.some(path => touchesTree(range, path))) namespaces.add(range.path);
      }
      // Catch-up belongs to the owner queue. An expert supplies the paths and
      // namespaces it needs; the collector verifies their actual dependencies.
      const scope = orderedScope(options.paths, namespaces);
      const watermark = clock.watermark;
      const observation = full || prefixNeedsFull ? connection.unprovenObservation : connection.observation;
      // Start already scheduled owner work in the same turn, without moving
      // degraded observation or structural retry backoff into the expert path.
      if (timer && !delayed && callbacks.ready?.() !== false) void scan(false);
      return await settleRealInputs(store, { ...options, paths: scope.paths, namespaces: scope.namespaces, signal, watermark, observation });
    })();
    samples.set(promise, { abort, expert: options.expert });
    const settled = () => {
      samples.delete(promise);
      if (!samples.size && !current) clock.forgetConfirmedFences();
      if (!lifetime.signal.aborted) callbacks.wake();
    };
    void promise.then(settled, settled);
    return promise;
  }
  void subscribe();
  return {
    get watermark() { return clock.watermark; },
    get busy() { return current !== undefined || samples.size > 0; },
    async flush(signal) {
      const stop = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
      let requested = clock.watermark;
      let requestedFull = false;
      for (;;) {
        const connection = await readyForSample(stop);
        assertOwner();
        if (!requestedFull && connection.verifyOnFlush) {
          requestedFull = true;
          // FSEvents can withhold open writes; degraded inotify has no complete
          // subscription. Silence cannot satisfy either source's explicit flush.
          if (!full || current) fill(++clock.watermark, 'explicit-worktree-verification');
          requested = clock.watermark;
        }
        const shared = current !== undefined;
        const result = await until(scan(true), stop);
        stop.throwIfAborted();
        if (result.race || clock.lostAfter(result.watermark) || result.watermark < requested ||
            (!result.blocker && (idlePrefix || shared && prefixNeedsFull))) continue;
        if (result.blocker) throw result.blocker;
        return;
      }
    },
    sample,
    refresh(board) {
      if (lifetime.signal.aborted) return;
      if (!activeOwner(board)) { void this.close(); return; }
      const currentMount = board.workspace?.provider?.state === 'mounted' ? board.workspace.provider.mountRoot : undefined;
      if (currentMount !== mountRoot || repository?.indexPath !== board.workspace?.repository?.indexPath ||
          repository?.gitDir !== board.workspace?.repository?.gitDir || repository?.commonDir !== board.workspace?.repository?.commonDir) {
        mountRoot = currentMount;
        repository = board.workspace?.repository;
        excluded = boundary(board);
        fill(clock.uncertain());
      }
      observationEnabled = !!observationAllowed(board);
      if (!observationEnabled) {
        activeAbort?.abort(unavailable());
        for (const { abort } of samples.values()) abort.abort(unavailable());
        return;
      }
      for (const { abort, expert: { attempt, intent } } of samples.values()) {
        if (abort.signal.aborted) continue;
        try { assertWorkNotCancelled(board, requireActiveAttempt(board, attempt, intent.actorSid, true)); }
        catch (error) { abort.abort(error); }
      }
      try { publish(board); }
      catch { warn('The real workspace notification history is unavailable.'); }
      requeueReleasedPaths(board);
      // Structural failures wait for a new change or a new target, not a busy loop.
      if ((!blockedHead || blockedHead !== board.workspace?.head) && hasWork()) schedule(15);
    },
    close() {
      if (closing) return closing;
      lifetime.abort(unavailable());
      clearTimeout(timer);
      clearTimeout(reconnect);
      clearImmediate(noticing);
      const session = observer?.session;
      observer = undefined;
      return closing = Promise.allSettled([session?.close(), retiring, starting, current, ...samples.keys()]).then(() => {});
    },
  };
}
