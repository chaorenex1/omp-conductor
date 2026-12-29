import { Database } from 'bun:sqlite';
import { readBaselineRecord } from '../baseline/baseline-capture.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { pathKey, type FileDelta, type Tree } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import { discardStreamObjectTemp } from '../storage/content-object-files.ts';
import { currentGoalFormat, latestControlGoal, readControlBoard } from '../storage/control-db.ts';
import { discardInputScan, hasExternalCutover, orphanedInputScans, prepareScannedInputs, realIdentities, registerInputScan,
  type OrphanedScan } from '../storage/input-history.ts';
import { discardOrphanedRealIndexes, discardRealIndex, realIndexChildren, realIndexCoverage, realIndexDirectories,
  realIndexIdentityPaths, realIndexPaths, realIndexRows, stageRealIndex, stagedRealIndexObservations,
  type RealIndexObservation, type RealIndexRow } from '../storage/real-index.ts';
import { processIdentity, processStopped } from '../storage/process-identity.ts';
import { readVersionRefs, realVersionId } from '../storage/version-refs.ts';
import { acquireVersionPin, discardStagedRevision, prepareRevisionDeltas, releaseVersionPin, revisionTree, stageRevision,
  versionBaselineBinding } from '../storage/version-store.ts';
import { recoverContentSpools } from '../storage/workspace-object-maintenance.ts';
import { serveBackground, type BackgroundProgress } from '../workspace/background.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { mainlineSteps, sameImage, type ExternalInput } from './external-input.ts';
import { pendingWritebackPaths } from './publication-state.ts';
import { resolveRealDiscovery } from './real-discovery-scope.ts';
import { captureRealImages, emptyRealScanStats, knownRealImages, type RealImage, type RealKnown, type RealPathIssue } from './real-files.ts';
import { composeRealScan } from './real-scan-deltas.ts';
import { proveDisjointRealScan } from './real-scan-race.ts';
import { checkedControlSource, realInputScanAuthority, realScanAuthorization, realScanReservation, type InputScanReply,
  type InputScanRequest, type InputScanScope } from './real-scan-request.ts';
import type { ScanTiming } from './scan-timing.ts';

const sampledLimit = 256;
const bytesPerBatch = 4 * 1024 * 1024;

const realScanRevision = (scan: string) => `${scan}:real`;
const scopeBytes = 32 * 1024;

function boundedScope(paths: string[]): string[] {
  return paths.length > sampledLimit || paths.reduce((sum, path) => sum + Buffer.byteLength(path), 0) > scopeBytes ? [''] : paths;
}

type ReadScope = {
  add(kind: 'points' | 'subtrees' | 'namespaces' | 'memberships' | 'identities', value: string): void;
  get(allDirectories: boolean): InputScanScope | undefined;
};

function readScope(enabled: boolean): ReadScope {
  const sets = { points: new Set<string>(), subtrees: new Set<string>(), namespaces: new Set<string>(),
    memberships: new Set<string>(), identities: new Set<string>() };
  let count = 0, bytes = 0;
  function add(kind: keyof typeof sets, value: string): void {
    if (!enabled) return;
    const set = sets[kind];
    if (set.has(value)) return;
    bytes += Buffer.byteLength(value);
    if (++count > sampledLimit || bytes > scopeBytes) enabled = false;
    else {
      set.add(value);
      // A point depends on its parent's membership, not on the contents of its siblings.
      if (kind === 'points' && value) add('memberships', value.slice(0, Math.max(0, value.lastIndexOf('/'))));
    }
  }
  return {
    add,
    get(allDirectories: boolean): InputScanScope | undefined {
      if (enabled) return { points: [...sets.points], subtrees: [...sets.subtrees], namespaces: [...sets.namespaces],
        memberships: [...sets.memberships], identities: [...sets.identities], ...(allDirectories && { allDirectories }) };
    },
  };
}

function indexedImages(db: Database, board: Board, whole: boolean, paths: readonly string[] | undefined,
  scope: ReadScope, timing?: ScanTiming) {
  // A fixed index generation owns one cached row per platform key. Cache misses too, but
  // still keep the exact raw spellings on both sides of a rename in the observed history.
  const rows = new Map<string, RealIndexRow | undefined>();
  function read<T>(load: () => T): T {
    if (!timing) return load();
    const start = performance.now();
    const result = load();
    timing.index = (timing.index ?? 0) + performance.now() - start;
    return result;
  }
  function remember(items: Iterable<RealIndexRow>): void {
    for (const row of items) rows.set(pathKey(row.path), row);
  }
  function prime(paths: Iterable<string>): void {
    if (whole) return;
    const pending = new Set<string>();
    for (const path of paths) {
      const key = pathKey(path);
      if (!rows.has(key)) {
        pending.add(path);
        rows.set(key, undefined);
      }
    }
    if (pending.size) read(() => remember(realIndexPaths(db, board, pending)));
  }
  if (whole) read(() => remember(realIndexRows(db, board)));
  else if (paths) {
    const points = new Set<string>();
    for (let path of paths) for (; path && !points.has(path); path = path.slice(0, Math.max(0, path.lastIndexOf('/')))) points.add(path);
    prime(points);
  }
  function byKey(path: string): RealIndexRow | undefined {
    const key = pathKey(path);
    if (!whole && !rows.has(key)) {
      const row = read(() => realIndexPaths(db, board, [path])[0]);
      rows.set(key, row);
    }
    return rows.get(key);
  }
  const known: RealKnown = {
    get(path) {
      scope.add('points', path);
      const row = byKey(path);
      if (row?.path === path) return row;
    },
    *children(path) {
      scope.add('namespaces', path);
      for (const row of read(() => realIndexChildren(db, board, path))) if (row.entry) yield [row.path, row];
    },
    *subtrees(paths) {
      for (const path of paths) scope.add('subtrees', path);
      if (whole && paths.has('')) {
        for (const row of rows.values()) if (row?.entry) yield row.path;
      } else {
        const subtrees = read(() => realIndexPaths(db, board, paths, { subtrees: true }));
        remember(subtrees);
        for (const row of subtrees) if (row.entry) yield row.path;
      }
    },
    directories() {
      // No SQLite cursor remains open while batched namespace I/O waits.
      return read(() => Array.from(realIndexDirectories(db, board), row => row.path));
    },
    identityPaths(identity) {
      scope.add('identities', identity);
      return read(() => realIndexIdentityPaths(db, board, identity));
    },
  };
  return { known, byKey, prime };
}

serveBackground<InputScanRequest, InputScanReply | undefined>(async (request, { signal, progress }) => {
  const timing: ScanTiming | undefined = request.measure ? {} : undefined;
  const started = timing && performance.now();
  const elapsed = (phase: keyof ScanTiming, since: number | undefined) => {
    if (timing && since !== undefined) timing[phase] = (timing[phase] ?? 0) + performance.now() - since;
  };
  checkedControlSource(request);
  using db = new Database(request.file, { readwrite: true, strict: true });
  checkedControlSource(request);
  db.exec('PRAGMA busy_timeout=5000');
  const { scan, goalId, authority, discovery, watermark, rebase } = request;
  const discard = (id: string, goal: string, pending?: OrphanedScan) => {
    checkedControlSource(request);
    if (!recoverContentSpools(request.root, db, id)) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The native real input scan still owns its content spool.');
    }
    if (pending?.legacy_spool) {
      if (pending.goal_id !== goal || pending.root_identity !== request.rootIdentity ||
          !processStopped(pending.owner_pid, pending.owner_identity)) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The stopped owner of the legacy real input scan could not be verified.');
      }
      discardStreamObjectTemp(request.root, id, request.rootIdentity);
    }
    discardStagedRevision(db, id, goal);
    discardStagedRevision(db, realVersionId(undefined, realScanRevision(id)), goal);
    discardInputScan(db, id);
    discardRealIndex(db, id);
  };
  if (request.operation === 'discard') {
    discard(scan, goalId, orphanedInputScans(db, scan)[0]);
    return;
  }

  const status: BackgroundProgress = { stage: 'load', files: 0, bytes: 0, batches: 0, errors: 0 };
  if (!request.deferEmptyDiscovery) progress({ ...status });
  const { board, refs, binding, pending, resolved } = db.transaction(() => {
    signal.throwIfAborted();
    const row = latestControlGoal(db).get();
    const decoding = timing && performance.now();
    const board = row?.format === currentGoalFormat ? readControlBoard(row) : undefined;
    elapsed('decode', decoding);
    const ws = board?.workspace;
    if (!board || !ws?.coordinator || ws.goalId !== goalId || ws.root !== request.root || ws.rootIdentity !== request.rootIdentity || !ws.repository ||
        request.authorization !== undefined && realScanAuthorization(board) !== request.authorization) {
      throw new ContributionError('STALE_WORKSPACE', 'The real scan is no longer authorized for this workspace.');
    }
    const refs = readVersionRefs(db, board);
    // The full authority also seals writeback reservations. A changed reservation
    // rejects this request as a race, not as lost workspace ownership.
    if (realInputScanAuthority(board, refs, discovery) !== authority) {
      throw new ContributionError('REAL_INPUT_RACE', 'The real scan source no longer matches the current workspace.');
    }
    if (rebase) {
      const checking = timing && performance.now();
      const disjoint = proveDisjointRealScan(db, board, rebase, signal);
      elapsed('index', checking);
      if (!disjoint) throw new ContributionError('REAL_INPUT_RESAMPLE', 'The real scan read or write scope changed; resampling is required.');
    }
    const binding = versionBaselineBinding(db, goalId);
    if (binding.tree !== refs.baselineTree || binding.rootIdentity !== request.rootIdentity) {
      throw new ContributionError('STALE_WORKSPACE', 'The fixed worktree baseline no longer identifies this workspace.');
    }
    const resolving = timing && performance.now();
    const resolved = resolveRealDiscovery(db, board, request, signal);
    elapsed('index', resolving);
    return { board, refs, binding, pending: pendingWritebackPaths(board, db), resolved };
  }).deferred();
  const ws = board.workspace!;
  const { paths, namespaces, resolvedNamespaces } = resolved;
  const checkpoint = resolved.checkpoint && request.confirmDiscovery;
  if (discovery && paths && !paths.length && !namespaces?.length) {
    const settlement = { issues: [], deferred: [], reservationVersion: board.publicationReservationVersion ?? 0,
      watermark, scanStats: emptyRealScanStats() };
    return { settlement, expanded: [], timing, emptyDiscovery: true, ...(checkpoint && { discoveryCovered: true }) } satisfies InputScanReply;
  }
  if (request.deferEmptyDiscovery) progress({ ...status });
  for (const orphan of orphanedInputScans(db)) {
    signal.throwIfAborted();
    if (orphan.state === -1 || processStopped(orphan.owner_pid, orphan.owner_identity)) {
      if (!orphan.goal_id) throw new ContributionError('AUDIT_UNKNOWN', 'An unfinished scan has no owning goal.');
      discard(orphan.scan, orphan.goal_id, orphan);
    }
  }
  const realParent = realVersionId(refs.baselineTree, refs.real.revision);
  const pins: string[] = [];
  function pinParents(): void {
    if (pins.length) return;
    const locking = timing && performance.now();
    const tokens = db.transaction(() => {
      elapsed('lock', locking);
      const options = { purpose: 'real input scan' };
      const real = acquireVersionPin(db, binding, goalId, realParent, options);
      return realParent === refs.shared.revision ? [real] :
        [real, acquireVersionPin(db, binding, goalId, refs.shared.revision, options)];
    }).immediate();
    pins.push(...tokens);
  }
  discardOrphanedRealIndexes(db, board);
  signal.throwIfAborted();
  registerInputScan(db, board, scan, authority, processIdentity(process.pid));
  if (timing && started !== undefined) timing.prepare = performance.now() - started - (timing.decode ?? 0) - (timing.index ?? 0);
  let keep = false;
  try {
    const result = await sample();
    keep = result.index !== undefined;
    return result;
  } finally {
    try { if (!keep) discard(scan, goalId); }
    finally { if (pins.length) db.transaction(() => pins.forEach(token => releaseVersionPin(db, token))).immediate(); }
  }

  async function sample(): Promise<InputScanReply> {
    const whole = !rebase && (paths === undefined || paths.includes(''));
    const checkingIndex = timing && performance.now();
    const indexed = realIndexCoverage(board, db);
    elapsed('index', checkingIndex);
    const scope = readScope(indexed && !whole);
    const index = indexed ? indexedImages(db, board, whole, rebase?.scope.points ?? paths, scope, timing) : undefined;
    let previous: Tree | undefined;
    let known: RealKnown;
    if (index) known = index.known;
    else {
      pinParents();
      const decoding = timing && performance.now();
      const row = readBaselineRecord(db, goalId);
      if (!row) throw new ContributionError('STALE_WORKSPACE', 'The original worktree baseline is not fixed.');
      const baseline = JSON.parse(row.payload) as Baseline;
      elapsed('decode', decoding);
      if (baseline.root !== request.root || baseline.rootIdentity !== request.rootIdentity || baseline.tree !== binding.tree) {
        throw new ContributionError('STALE_WORKSPACE', 'The real scan baseline no longer identifies this workspace.');
      }
      const reading = timing && performance.now();
      previous = revisionTree(db, binding, realParent, goalId);
      known = knownRealImages(previous, realIdentities(db, board), baseline.diskIdentities);
      elapsed('tree', reading);
    }

    const sampling = timing && performance.now();
    const indexBefore = timing?.index ?? 0;
    const objectsBefore = timing?.objects ?? 0;
    let images: Map<string, RealImage>;
    let issues: RealPathIssue[];
    let allDirectories: boolean;
    let result: InputScanReply;
    status.stage = rebase ? 'rebase' : 'sample';
    progress({ ...status });
    if (rebase) {
      if (!index) throw new ContributionError('REAL_INPUT_RESAMPLE', 'The verified real index is no longer available.');
      images = new Map();
      issues = [];
      allDirectories = rebase.scope.allDirectories ?? false;
      for (const kind of ['points', 'subtrees', 'namespaces', 'memberships', 'identities'] as const) {
        for (const name of rebase.scope[kind]) scope.add(kind, name);
      }
      const oldSpellings = process.platform === 'win32' ? new Set(rebase.scope.points) : undefined;
      for (const row of stagedRealIndexObservations(db, rebase.scan)) {
        signal.throwIfAborted();
        if (row.issue !== undefined) {
          issues.push({ path: row.path, reason: row.issue });
          continue;
        }
        const { entry, identity, mtimeNs, ctimeNs } = row;
        let path = row.path;
        // Staging keeps one observation per folded key. Recover the exact retired spelling for
        // a rename as well as a deletion sampled through a differently cased alias.
        if (oldSpellings) {
          const old = index.byKey(path);
          if (old?.entry && old.path !== path) {
            if (!oldSpellings.has(old.path)) {
              throw new ContributionError('REAL_INPUT_RESAMPLE', 'The captured spelling is no longer sufficient to rebase.');
            }
            if (entry) images.set(old.path, { entry: null, identity: null });
            else path = old.path;
          }
        }
        images.set(path, { entry, identity, mtimeNs, ctimeNs });
      }
      result = { settlement: rebase.settlement, expanded: rebase.expanded, namespaces: rebase.namespaces, catalogue: rebase.catalogue, timing };
      status.errors = issues.length;
      if (timing && sampling !== undefined) timing.index = indexBefore + performance.now() - sampling;
    } else {
      pinParents();
      const mountRoot = ws.provider?.state === 'mounted' ? ws.provider.mountRoot : undefined;
      const authorization = realScanAuthorization(board), reservation = realScanReservation(board);
      const checkOwnership = (control: Database) => {
        const row = latestControlGoal(control).get();
        const current = row?.format === currentGoalFormat ? readControlBoard(row) : undefined;
        if (!current?.workspace?.coordinator || realScanAuthorization(current) !== authorization) {
          throw new ContributionError('STALE_WORKSPACE', 'The native real input scan no longer owns this workspace.');
        }
        if (realScanReservation(current) !== reservation) {
          throw new ContributionError('REAL_INPUT_RACE', 'The writeback reservation changed during native real input collection.');
        }
      };
      // Other connections own lease and reservation changes. Re-decode their
      // board only after a commit; the native link calls this at request boundaries.
      const dataVersion = db.query<{ data_version: number }, []>('PRAGMA data_version');
      let checkedVersion: number | undefined;
      let files = 0, bytes = 0;
      const captured = await captureRealImages({ root: request.root, rootIdentity: request.rootIdentity, repository: ws.repository! }, known,
        pending, { paths, mountRoot, signal, namespaces, resolvedNamespaces, discoveryCheckpoint: checkpoint, timing, scan: {
          id: scan,
          assertAuthority() {
            checkedControlSource(request);
            const version = dataVersion.get()!.data_version;
            if (version !== checkedVersion) {
              checkOwnership(db);
              checkedVersion = version;
            }
          },
          admitWriter(control) {
            // The spool reservation and lease release serialize in this control transaction.
            signal.throwIfAborted();
            checkedControlSource(request);
            checkOwnership(control);
          },
          observed(size, complete) {
            if (complete) status.files++;
            status.bytes += size;
            if (status.files - files < sampledLimit && status.bytes - bytes < bytesPerBatch) return;
            files = status.files; bytes = status.bytes;
            status.batches++;
            progress({ ...status });
          },
        } });
      images = captured.images;
      issues = captured.issues;
      allDirectories = captured.scope.allDirectories;
      for (const kind of ['subtrees', 'namespaces', 'identities'] as const) {
        for (const name of captured.scope[kind]) scope.add(kind, name);
      }
      const limitedIssues: RealPathIssue[] = [];
      let responseBytes = 0, omittedIssue = false, opaque = false;
      for (const issue of issues) {
        if (issue.excluded) opaque = true;
        else status.errors++;
        const size = Buffer.byteLength(JSON.stringify(issue));
        if (limitedIssues.length < sampledLimit && responseBytes + size <= scopeBytes) {
          limitedIssues.push(issue);
          responseBytes += size;
        } else if (!issue.excluded) omittedIssue = true;
      }
      if (omittedIssue) limitedIssues.push({ path: '', reason: 'Additional working paths could not be verified.', retry: true });
      const { deferred, expanded, scanStats } = captured;
      const clean = !status.errors && !deferred.length;
      const namespaceScopes = captured.scope.namespaces;
      const namespaceOverflow = namespaceScopes.length > sampledLimit ||
        namespaceScopes.reduce((sum, path) => sum + Buffer.byteLength(path), 0) > scopeBytes;
      result = {
        settlement: { issues: limitedIssues, deferred: boundedScope(deferred), reservations: deferred.length ? board.publicationPending?.batchId : undefined,
          reservationVersion: board.publicationReservationVersion ?? 0, watermark, scanStats, ...(whole && { wholeScan: true }) },
        expanded: namespaceOverflow || discovery && whole ? [''] :
          boundedScope(discovery ? [...new Set([...captured.scope.subtrees, ...expanded])] : expanded),
        namespaces: namespaceOverflow ? undefined : namespaceScopes,
        timing,
        catalogue: { controlParent: captured.controlParent, opaque, opaqueDirectories: captured.opaqueDirectories },
        ...(checkpoint && captured.discoveryVerified && clean && { discoveryCovered: true }),
      };
    }
    if (timing && sampling !== undefined) timing.sample = rebase ? 0 : performance.now() - sampling -
      ((timing.index ?? 0) - indexBefore) - ((timing.objects ?? 0) - objectsBefore);

    status.stage = 'compose';
    progress({ ...status });
    const differing = timing && performance.now();
    const readsBefore = timing?.index ?? 0;
    const changes: FileDelta[] = [];
    const identities: Record<string, string | null> = Object.create(null);
    let identityChanges = 0;
    index?.prime(images.keys());
    for (const [path, image] of images) {
      signal.throwIfAborted();
      // Even a new single-link inode can acquire an alias before this scan confirms.
      if (image.identity !== null) scope.add('identities', image.identity);
      if (!path) continue; // The project directory is not an entry in either content tree.
      const prior = known.get(path);
      const before = prior?.entry ?? null;
      if (image.identity !== (prior?.identity ?? null)) { identities[path] = image.identity; identityChanges++; }
      if (!sameImage(before, image.entry)) changes.push({ path, before, after: image.entry });
      else image.entry = before;
    }
    if (timing && differing !== undefined) timing.diff = performance.now() - differing - ((timing.index ?? 0) - readsBefore);

    const staged = changes.length ? prepare() : undefined;
    function prepare() {
      pinParents();
      const reading = timing && performance.now();
      const history = board.publications?.some(batch => !batch.diskReceipts.length) && !hasExternalCutover(db, board)
        ? mainlineSteps(db, board, binding.tree, refs.shared.revision) : undefined;
      elapsed('index', reading);
      const { real, shared, origins } = composeRealScan({
        db, binding, refs, realParent, realRevision: realScanRevision(scan), root: request.root, previous, known,
        changes, images, history, scanStats: result.settlement.scanStats, signal, timing,
        readPoint(path) { scope.add('points', path); },
        readChildren(path) { scope.add('namespaces', path); },
      });
      const external: ExternalInput = { previousRev: refs.shared.revision, revision: scan, realRevision: real.revision, files: shared, identities: {} };
      const [revision, realVersion] = prepareRevisionDeltas(db, binding,
        { revision: scan, files: shared, origins, parent: { goalId, parent: refs.shared.revision, source: { kind: 'external', id: scan } } },
        { revision: realVersionId(binding.tree, real.revision), files: real.files, parent: { goalId, parent: realParent, source: { kind: 'real-scan', id: scan } } },
        signal, timing);
      return { real, external, revision, realVersion };
    }

    checkedControlSource(request);
    signal.throwIfAborted();
    const batchComplete = () => { status.batches++; progress({ ...status }); };
    status.stage = 'stage';
    const staging = timing && performance.now();
    const stageIndexBefore = timing?.index ?? 0;
    const revision = staged && stageRevision(db, staged.revision, signal, batchComplete);
    const realVersion = staged && stageRevision(db, staged.realVersion, signal, batchComplete);
    if (staged || identityChanges) {
      result.prepared = prepareScannedInputs(db, board, scan, authority,
        { real: staged?.real, external: staged?.external, revision, realVersion,
          identities: identityChanges > 1 ? Object.fromEntries(Object.keys(identities).sort().map(path => [path, identities[path]!])) : identities },
        signal, batchComplete);
    } else discardInputScan(db, scan);

    // Both old and new spellings belong in history, but only the live spelling owns a Windows index key.
    function* observations(): IterableIterator<RealIndexObservation> {
      let names: Set<string> | undefined;
      if (process.platform === 'win32') {
        names = new Set();
        for (const [path, image] of images) if (image.entry) names.add(pathKey(path));
      }
      for (const [path, image] of images) if (image.entry || !names?.has(pathKey(path))) yield { path, ...image };
      for (const issue of issues) if (!issue.excluded) {
        const prior = known.get(issue.path);
        yield { path: issue.path, entry: prior?.entry ?? null, identity: prior?.identity ?? null, issue: issue.reason };
      }
    }
    result.index = stageRealIndex(db, board, scan, observations(),
      { full: whole && !status.errors && !result.settlement.deferred.length, signal, batchComplete });
    if (timing && staging !== undefined) timing.stage = performance.now() - staging - ((timing.index ?? 0) - stageIndexBefore);
    result.scope = scope.get(allDirectories);
    checkedControlSource(request);
    signal.throwIfAborted();
    return result;
  }
});
