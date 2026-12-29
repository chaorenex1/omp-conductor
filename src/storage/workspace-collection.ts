import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, fstatSync, readdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { join, parse } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readBaselineRecord } from '../baseline/baseline-capture.ts';
import { checkPath, decode, digest, directoryIdentity, identity, isControl, stat } from '../baseline/baseline-git.ts';
import { directoryMode, executableMode, fileMode, readStable } from '../baseline/baseline-files.ts';
import type { InitializationJournal } from '../baseline/baseline-init.ts';
import type { Board, Ticket } from '../planning/model.ts';
import { executions } from '../planning/plan.ts';
import { PosixWorktree } from '../publication/posix-worktree.ts';
import { NtfsHandles, type NtfsObject } from '../publication/protected-ntfs.ts';
import { assertWorktreePublicationClear } from '../publication/publication-input.ts';
import { stoppedWorkspaceTail } from '../workspace/workspace.ts';
import { listContentObjects, objectCollectionSpace, removeContentObjectRow, removeContentObjectRows, verifyLegacyContent,
  withContentReader, type ContentMetadata } from './content-objects.ts';
import { controlLocation, currentGoalFormat, firstContentObjectsFormat, firstExecutionFormat, firstInputHistoryFormat,
  firstMerkleFormat, firstVersionGraphFormat, firstWorkspaceFormat, isWorkspaceFormat, latestControlGoal, readControlBoard, type ControlGoal } from './control-db.ts';
import { executionReportStampTable } from './execution-reports.ts';
import { inputHistoryTables, visitDeltas, visitInputHistoryObjects } from './input-history.ts';
import { pageDigest } from './merkle-page-codec.ts';
import { merklePageTable } from './merkle-pages.ts';
import { processIdentity, processOwnerState } from './process-identity.ts';
import { realIndexTables } from './real-index.ts';
import { inputBackupDirectory, verifyInputBackupDatabase, type InputBackupAudit, type InputBackupReference,
  type PendingInputBackup } from './workspace-input-upgrade.ts';
import type { WorkspaceStore } from './workspace-store.ts';
import { assertObjectWritersStopped, contentSpoolTable, contentWriterTable, maintenanceStopped, objectBootstrapTable, ownsObjectMaintenance,
  readObjectMaintenance, reserveObjectMaintenance } from './workspace-object-maintenance.ts';
import { readRevisionPayload } from './version-legacy.ts';
import { readVersionRefs, realVersionId } from './version-refs.ts';
import { assertVersionExists, versionPins, versionTables, visitVersionObjects } from './version-store.ts';
import { archivedMerkleCutovers, merkleUpgradeTable, retireArchivedMerkleCutovers } from './workspace-merkle-upgrade.ts';

type LooseCandidate = { identity: string; mtime: string; ctime: string };
type Candidate = { digest: string; size: number; row: ContentMetadata | null; loose?: LooseCandidate };
type PageCandidate = Pick<Candidate, 'digest' | 'size'>;
type CollectionPlan = { approval: string; goalId: string; runEpoch: number; goalRev: number; rootIdentity: string;
  objectIdentity: string; catalogueIdentity: string; archive?: string; candidates: Candidate[]; pages?: PageCandidate[]; cutovers?: string[] };
type CountAndBytes = { candidates: number; bytes: number };
type StorageStats = { bytes: number; byKind: Record<'blob' | 'loose' | 'retained', CountAndBytes> };
type MerkleSweepStats = { merklePages: CountAndBytes; abandonedMerkleCutovers: number };
type CollectionPreview = StorageStats & MerkleSweepStats & { candidates: number; approval: string; recovering: boolean };
type CollectionResult = StorageStats & MerkleSweepStats & { collected: number; reusablePages: number; reusableBytes: number;
  releasedFileBytes: { database: number; wal: number; loose: number; total: number } };

const sha256 = /^[a-f0-9]{64}$/;
const identityLimit = 1n << 48n;
const maxManifest = 64n * 1024n * 1024n;
const maxBatch = 128;

// Explicit schemas: the encoded indexes are handled separately from JSON file images.
const indexedTables = new Set<string>([...inputHistoryTables, ...realIndexTables, ...versionTables, 'workspace_refs',
  'workspace_input_upgrades', merkleUpgradeTable, 'workspace_execution_reports', executionReportStampTable, 'workspace_main_revisions', 'workspace_main_revision_chunks',
  'workspace_baselines', 'workspace_baseline_payloads', 'workspace_object_maintenance', contentWriterTable, contentSpoolTable, objectBootstrapTable,
  'workspace_signals', 'member_counts',
  'workspace_collab_draft_keys', 'workspace_collab_save_cursor', 'workspace_operation_queue']);
const imageColumns: Readonly<Record<string, string>> = {
  workspace_receipts: 'payload', workspace_baseline_captures: 'payload', workspace_baseline_reviews: 'payload',
  workspace_publication_plans: 'payload', workspace_publication_recovery_source: 'payload',
  workspace_collab_events: 'payload', workspace_collab_drafts: 'payload', workspace_sync_status: 'payload',
  workspace_draft_cancellations: 'payload', workspace_proof_state: 'payload', workspace_proof_checkpoints: 'payload',
  workspace_proof_restore_stages: 'payload',
  workspace_proof_bindings: 'payload', workspace_proof_calls: 'payload', workspace_proof_fragments: 'payload',
  workspace_proof_pending: 'payload', workspace_proof_fragment_transitions: 'payload', workspace_proof_recoveries: 'payload',
  workspace_proof_selections: 'payload', workspace_read_observations: 'payload',
  workspace_save_events: 'changes', workspace_record_receipts: 'result',
};
const derivedTables = new Set(['workspace_collab_draft_keys', 'workspace_collab_save_cursor', 'workspace_execution_reports', executionReportStampTable,
  'workspace_main_revision_chunks', 'workspace_input_identities', 'workspace_input_paths', 'workspace_input_scan_identities',
  'workspace_input_scan_paths', 'workspace_input_delta_items', 'workspace_input_delta_sets', 'workspace_real_index_dirs',
  'workspace_signals', 'member_counts', 'workspace_version_entries', 'workspace_version_snapshot_entries', 'workspace_baseline_payloads',
  merklePageTable]);
const legacyTables = new Set([
  'workspace_goal_migrations', 'workspace_legacy_cutover', 'workspace_legacy_workflow', 'workspace_legacy_receipts',
  'workspace_group_runs', 'workspace_legacy_group_runs',
  ...['collab_cursors', 'collab_reads', 'collab_draft_notices', 'collab_save_rechecks', 'collab_disputes',
    'publication_retries', 'sync_disputes', 'sync_decisions'].flatMap(name => [`workspace_${name}`, `workspace_legacy_${name}`]),
]);

type MarkObject = (object: string, size?: number) => void;
type NativeManifest = { baseline: string; group: string; generation: bigint; seq: bigint };
function visitFileImages(value: unknown, mark: MarkObject): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const child of value) visitFileImages(child, mark);
    return;
  }
  const record = value as Record<string, unknown>;
  const regular = record.mode === fileMode || record.mode === executableMode || record.strength === 'full';
  if (typeof record.path === 'string' && (regular || Object.hasOwn(record, 'object') && Object.hasOwn(record, 'mode'))) {
    const observation = record.strength === 'full' ? record.file as { size?: number } | null : undefined;
    const size = observation ? observation.size : record.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 ||
        (typeof record.object !== 'string' && (regular || record.object !== null))) {
      throw new Error('Invalid retained file image; refusing collection.');
    }
    if (typeof record.object === 'string') mark(record.object, size);
    return;
  }
  for (const child of Object.values(record)) visitFileImages(child, mark);
}

function manifestObjects(data: Buffer, id: string, mark: MarkObject): NativeManifest {
  const invalid = (): never => { throw new Error(`Unverified native manifest ${id}; refusing collection.`); };
  let at = 6;
  function number() {
    if (at + 8 > data.length) return invalid();
    const value = data.readBigUInt64LE(at);
    at += 8;
    return value;
  }
  function text() {
    const length = number();
    if (length > BigInt(data.length - at)) return invalid();
    const start = at;
    at += Number(length);
    return decode(data.subarray(start, at));
  }
  if (data.toString('ascii', 0, 6) !== 'OMPC02' || digest(data) !== id) invalid();
  const baseline = text(), group = text();
  const generation = number(), seq = number(), nextId = number(), count = number();
  if (!sha256.test(baseline) || !group || generation < 1n || nextId < 2n || nextId > identityLimit ||
      count > BigInt(Math.floor((data.length - at) / 49))) invalid();
  const paths = new Set<string>();
  for (let n = 0n; n < count; n++) {
    const path = text(), object = text(), size = number(), mode = number(), fileId = number(), revision = number();
    const net = data[at++];
    if ((net !== 0 && net !== 1) || !fileId || fileId >= nextId || revision > seq) invalid();
    if (path) {
      checkPath(path);
      if (isControl(path) || paths.has(path) || (mode !== 0n && fileId === 1n)) invalid();
      paths.add(path);
    } else if (n || net || mode !== BigInt(directoryMode) || fileId !== 1n || !revision) invalid();
    if (mode === BigInt(fileMode) || mode === BigInt(executableMode)) mark(object, Number(size));
    else if ((mode !== 0n && mode !== BigInt(directoryMode)) || object || size !== 0n) invalid();
  }
  const revisions = number();
  if (revisions > BigInt(Math.floor((data.length - at) / 17))) invalid();
  paths.clear();
  for (let n = 0n; n < revisions; n++) {
    const path = text(), revision = number();
    checkPath(path);
    if (isControl(path) || paths.has(path) || !revision || revision > seq) invalid();
    paths.add(path);
  }
  if (at !== data.length) invalid();
  return { baseline, group, generation, seq };
}

function sameRow(a: ContentMetadata | undefined, b: ContentMetadata | null): boolean {
  if (!b) return a === undefined;
  if (!a || a.digest !== b.digest || a.kind !== b.kind || a.size !== b.size) return false;
  if (a.kind === 'retained') return b.kind === 'retained' && isDeepStrictEqual(a.source, b.source);
  return b.kind !== 'retained' && a.id === b.id;
}

function matchesLoose(info: BigIntStats, item: Candidate): boolean {
  const expected = item.loose!;
  return info.isFile() && info.nlink === 1n && info.size === BigInt(item.size) && identity(info) === expected.identity &&
    info.mtimeNs.toString() === expected.mtime && info.ctimeNs.toString() === expected.ctime;
}

function storageStats(candidates: readonly Candidate[]): StorageStats {
  const byKind = { blob: { candidates: 0, bytes: 0 }, loose: { candidates: 0, bytes: 0 }, retained: { candidates: 0, bytes: 0 } };
  for (const item of candidates) {
    const bucket = byKind[item.loose ? 'loose' : item.row?.kind === 'retained' ? 'retained' : 'blob'];
    bucket.candidates++;
    bucket.bytes += item.size;
  }
  return { byKind, bytes: byKind.blob.bytes + byKind.loose.bytes + byKind.retained.bytes };
}

function pageSweep(db: Database) {
  db.exec('CREATE TEMP TABLE retained_merkle_pages(digest TEXT PRIMARY KEY) WITHOUT ROWID');
  const mark = db.query('INSERT OR IGNORE INTO temp.retained_merkle_pages VALUES (?)');
  const exists = !!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(merklePageTable);
  const unmarked = `NOT EXISTS (SELECT 1 FROM temp.retained_merkle_pages AS kept WHERE kept.digest=${merklePageTable}.digest)`;
  const contents = exists ? db.query<{ body: Uint8Array }, [string]>(
    `SELECT body FROM ${merklePageTable} WHERE digest=? AND ${unmarked}`) : undefined;
  function verify(page: PageCandidate): void {
    const row = sha256.test(page.digest) && contents?.get(page.digest);
    if (!row || !(row.body instanceof Uint8Array) || row.body.byteLength !== page.size || pageDigest(row.body) !== page.digest) {
      throw new Error('An unreferenced Merkle page changed or is damaged; refusing collection.');
    }
  }
  return {
    mark: (id: string) => mark.run(id).changes === 1,
    candidates: () => exists ? db.query<PageCandidate, [number]>(
      `SELECT digest,length(body) AS size FROM ${merklePageTable} WHERE ${unmarked} ORDER BY digest LIMIT ?`).all(maxBatch) : [],
    verify,
    retire: (pages: readonly PageCandidate[]) => {
      if (!pages.length) return;
      const remove = db.query(`DELETE FROM ${merklePageTable} WHERE digest=? AND ${unmarked}`);
      for (const page of pages) {
        verify(page);
        if (remove.run(page.digest).changes !== 1) throw new Error('An unreferenced Merkle page changed before retirement.');
      }
    },
  };
}

/** Conservative sweep: every archived checkpoint, notice, draft, journal and receipt is a root. */
export function collectWorkspaceObjects(store: WorkspaceStore): CollectionPreview;
export function collectWorkspaceObjects(store: WorkspaceStore, approval: string): CollectionResult;
export function collectWorkspaceObjects(store: WorkspaceStore, approval?: string): CollectionPreview | CollectionResult {
  const baseline = store.baseline();
  const { root, file, directory } = controlLocation(baseline.root);
  const objectDir = join(directory, 'objects');
  const checkpoints = join(directory, 'checkpoints');
  const current = store.view().workspace!;
  // The store connection observes short-lived external reader/producer admissions even after their rows settle.
  const controlVersion = store.readRecovery((_board, control) =>
    control.query<{ data_version: number }, []>('PRAGMA data_version').get()!.data_version);
  const worktree = process.platform === 'win32' ? undefined : new PosixWorktree(baseline.repository.worktree);
  try {
    // Keep the same lock order as publication: real worktree, then the archive transaction.
    worktree?.serialize();
    if (worktree && directoryIdentity(worktree.root) !== baseline.repository.worktreeIdentity) {
      throw new Error('Git worktree identity changed.');
    }
    const controlInfo = stat(file);
    if (!controlInfo?.isFile() || !controlInfo.ino) throw new Error('The archive database identity cannot be verified.');
    const archiveIdentity = identity(controlInfo);
    using db = new Database(file, { readwrite: true, strict: true });
    db.exec('PRAGMA busy_timeout=5000');
    const dataVersion = db.query<{ data_version: number }, []>('PRAGMA data_version');
    const hasTable = db.query('SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=?');
    const eligibility = () => {
      const row = latestControlGoal(db).get();
      if (!row || !isWorkspaceFormat(row.format)) throw new Error('Collection requires a closed workspace.');
      const board = readControlBoard(row);
      const ws = board.workspace;
      if (!ws || !board.closed || board.delivery?.state === 'pending' || ws.coordinator || ws.provider || ws.recovery ||
          board.publicationPending || (row.format < firstExecutionFormat ? board.tickets as Ticket[] : executions(board)).some(attempt => attempt.active) ||
          ws.goalId !== current.goalId || ws.runEpoch !== current.runEpoch ||
          ws.rootIdentity !== directoryIdentity(root) || db.query(`SELECT 1 FROM goals WHERE
            (format <> 1 AND format NOT BETWEEN ${firstWorkspaceFormat} AND ${currentGoalFormat}) OR
            json_extract(snapshot, '$.board.closed') IS NOT 1 OR
            json_type(snapshot, '$.board.workspace.coordinator')='object' OR
            json_type(snapshot, '$.board.workspace.provider')='object' OR
            json_type(snapshot, '$.board.workspace.recovery')='object' OR
            json_type(snapshot, '$.board.publicationPending')='object' OR
            json_extract(snapshot, '$.board.delivery.state')='pending' OR EXISTS (
              SELECT 1 FROM json_each(snapshot, CASE WHEN format < ${firstExecutionFormat} THEN '$.board.tickets' ELSE '$.board.executions' END)
              WHERE json_type(value, '$.active')='object'
            ) LIMIT 1`).get() ||
          db.query(`SELECT 1 FROM workspace_receipts WHERE
            COALESCE(json_extract(payload, '$.state'),'') NOT IN ('succeeded','aborted') LIMIT 1`).get()) {
        throw new Error('Collection requires all writers, pending intents and mounts to have been settled.');
      }
      if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_publication_plans'").get() &&
          db.query(`SELECT 1 FROM workspace_publication_plans WHERE
            COALESCE(json_extract(payload, '$.state'),'') NOT IN ('published','aborted','aborted_partial') LIMIT 1`).get()) {
        throw new Error('Collection requires all publication journals to have been settled.');
      }
      if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_draft_cancellations'").get() &&
          db.query(`SELECT 1 FROM workspace_draft_cancellations
            WHERE COALESCE(json_extract(payload, '$.outcome.state'),'') NOT IN ('cancelled','retired','blocked') LIMIT 1`).get()) {
        throw new Error('Collection requires all historical draft repairs to have been settled.');
      }
      if ((hasTable.get('workspace_operation_queue') && db.query(`SELECT 1 FROM workspace_operation_queue
            WHERE COALESCE(state,'') NOT IN ('released','cancelled','expired') LIMIT 1`).get()) ||
          (hasTable.get('workspace_proof_calls') && db.query(`SELECT 1 FROM workspace_proof_calls
            WHERE COALESCE(phase,'') NOT IN ('settled','abandoned') LIMIT 1`).get()) ||
          (hasTable.get('workspace_proof_state') && db.query(`SELECT 1 FROM workspace_proof_state
            WHERE json_type(payload,'$.fence')='object' OR json_type(payload,'$.restoreIntent')='object' LIMIT 1`).get())) {
        throw new Error('Collection requires all workspace operations to have been settled.');
      }
      if (hasTable.get('workspace_version_snapshots')) for (const owner of db.query<{ owner_pid: number; owner_identity: string }, []>(`
        SELECT owner_pid,owner_identity FROM workspace_version_snapshots WHERE state=0`).iterate()) {
        if (processOwnerState(owner.owner_pid, owner.owner_identity) !== 'stopped') {
          throw new Error('Collection requires all snapshot writers to have stopped.');
        }
      }
      if (hasTable.get('workspace_input_upgrades')) for (const owner of db.query<{ owner_pid: number; owner_identity: string; target_format: number }, []>(`
        SELECT owner_pid,owner_identity,target_format FROM workspace_input_upgrades WHERE state='preparing'`).iterate()) {
        if (processOwnerState(owner.owner_pid, owner.owner_identity) !== 'stopped') {
          throw new Error(owner.target_format >= firstMerkleFormat ? 'Collection requires the interrupted Merkle migration to settle.'
            : 'Collection requires all input-history upgrade writers to have stopped.');
        }
      }
      assertObjectWritersStopped(db);
      if (versionPins(db).some(pin => processOwnerState(pin.owner_pid, pin.owner_identity) !== 'stopped')) {
        throw new Error('Collection requires all version readers to have stopped.');
      }
      if (row.format < firstContentObjectsFormat) {
        throw new Error('The object catalogue is not active for this archive; start or resume a goal before collecting.');
      }
      assertWorktreePublicationClear(baseline);
      return ws;
    };
    const version = dataVersion.get()!.data_version;
    const { ws, maintenance } = db.transaction(() => ({ ws: eligibility(), maintenance: readObjectMaintenance(db) })).deferred();
    if (maintenance && (maintenance.kind !== 'collection' || !maintenanceStopped(maintenance))) {
      throw new Error('Collection requires the prior object maintenance writer to have stopped.');
    }
    const nt = worktree ? undefined : new NtfsHandles();
      let control: NtfsObject | undefined, objects: NtfsObject | undefined;
      let posixObjects: PosixWorktree | undefined, posixCheckpoints: PosixWorktree | undefined;
      const verifyPosix = () => { worktree?.verify(); posixObjects?.verify(); posixCheckpoints?.verify(); };
      try {
        if (nt) {
          const drive = parse(root).root;
          let parent = nt.drive(drive);
          for (const part of root.slice(drive.length).split('\\').filter(Boolean)) parent = nt.child(parent, part, part, true, 'read', false);
          if (parent.identity !== ws.rootIdentity) throw new Error('Workspace root identity changed.');
          const omp = nt.child(parent, '.omp', '.omp', true, 'content-directory');
          control = nt.child(omp, 'conductor', directory, true, 'content-directory');
          objects = nt.child(control, 'objects', objectDir, true, 'content-directory');
        } else posixObjects = new PosixWorktree(objectDir);
        const objectIdentity = objects?.identity ?? directoryIdentity(objectDir);
        const cataloguePath = join(directory, 'objects.db');
        const catalogue = stat(cataloguePath);
        if (!catalogue?.isFile()) throw new Error('The object catalogue is not initialized; resume or start a goal before collecting.');
        const catalogueIdentity = identity(catalogue);
        if (nt && control && nt.child(control, 'objects.db', cataloguePath, false, 'catalog').identity !== catalogueIdentity) {
          throw new Error('The object catalogue identity changed.');
        }
        const locations = new Map(listContentObjects(root).map(row => [row.digest, row]));
        const requiredRoots = new Map<string, ContentMetadata>();
        const legacyRoots = new Set<string>();
        const archiveHash = createHash('sha256');
        const bind = (value: unknown) => archiveHash.update(JSON.stringify(value)).update('\n');
        bind(archiveIdentity);
        const markInputObject: MarkObject = (object, size) => {
          const row = sha256.test(object) ? locations.get(object) : undefined;
          if (!row || (size !== undefined && size !== row.size)) throw new Error(`Unverified input history object ${object}; refusing collection.`);
          requiredRoots.set(object, row);
        };
        const markLegacy = (value: string) => {
          for (const match of value.matchAll(/[a-f0-9]{64}/g)) {
            legacyRoots.add(match[0]);
            if (locations.has(match[0])) markInputObject(match[0]);
          }
        };
        const artifacts = new Map<string, string | null>();
        const stamp = (info: BigIntStats) => `${identity(info)}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
        const track = (path: string) => {
          const info = stat(path);
          const expected = info ? stamp(info) : null;
          if (artifacts.has(path) && artifacts.get(path) !== expected) throw new Error('The archive artifact changed during collection.');
          artifacts.set(path, expected);
          return info;
        };
        const readArtifact = (path: string, limit = maxManifest) => {
          const info = track(path);
          if (!info?.isFile() || !info.ino || info.size > limit) throw new Error(`Unverified archive artifact ${path}; refusing collection.`);
          return readStable(path, info);
        };
        const verifyArtifacts = () => {
          const actual = stat(file);
          if (!actual?.isFile() || identity(actual) !== archiveIdentity) throw new Error('The archive database identity changed.');
          for (const path of artifacts.keys()) track(path);
        };
        const backupParent = join(directory, 'input-history-backups');
        const backupFolder = track(backupParent);
        if (backupFolder && !backupFolder.isDirectory()) throw new Error('Unverified input history backup directory; refusing collection.');
        const backupNames = new Set(backupFolder ? readdirSync(backupParent) : []);
        const backupCheckpoints = new Set<string>();
        const backupTails: { name: string; id: string; seq: bigint; generation: bigint }[] = [];
        const boards = new Map<string, Board>();
        const baselines = new Set<string>();
        const nativePoints: { baseline: string; group: string; id: string; seq?: number; generation?: number; receipt: boolean }[] = [];
        const ownerStopped = (owner: { pid?: number; identity?: string } | undefined) => !owner ||
          typeof owner.pid === 'number' && processOwnerState(owner.pid, owner.identity) === 'stopped';
        const sweep = pageSweep(db);
        const { pages, cutovers } = db.transaction(() => {
          eligibility();
          const cutovers = archivedMerkleCutovers(db);
          for (const archived of db.query<ControlGoal, []>('SELECT id,format,snapshot FROM goals ORDER BY id').iterate()) {
            const board = readControlBoard(archived);
            bind(archived);
            if (archived.format < firstInputHistoryFormat) markLegacy(archived.snapshot);
            visitFileImages(board, markInputObject);
            const ws = board.workspace;
            if (!ws) continue;
            if (boards.has(ws.goalId) || ws.coordinator || ws.provider || ws.recovery || board.publicationPending ||
                board.preparations?.some(item => item.phase !== 'settled' || item.outstanding?.length) ||
                ws.recoveries?.some(run => !ownerStopped(run.coordinator) || !ownerStopped(run.provider)) ||
                (board.tickets as Ticket[]).some(ticket => ticket.pendingCancellation)) {
              throw new Error('Collection requires all archived owners and operations to have been settled.');
            }
            boards.set(ws.goalId, board);
            if (ws.baselineId) {
              baselines.add(ws.baselineId);
              for (const group of board.groups ?? []) {
                if (group.checkpointId) nativePoints.push({ baseline: ws.baselineId, group: group.groupId,
                  id: group.checkpointId, generation: group.mountGeneration, receipt: true });
              }
            }
            if (archived.format >= firstInputHistoryFormat) visitInputHistoryObjects(db, board, markInputObject);
            if (archived.format >= firstVersionGraphFormat && ws.baselineId) {
              const refs = readVersionRefs(db, board);
              assertVersionExists(db, refs, refs.shared.revision);
              assertVersionExists(db, refs, realVersionId(refs.baselineTree, refs.real.revision));
            }
          }
          visitVersionObjects(db, markInputObject, sweep.mark, cutovers);
          for (const { name } of db.query<{ name: string }, []>(`SELECT name FROM sqlite_schema
            WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).iterate()) {
            if (name === 'goals' || name === 'workspace_object_maintenance') continue;
            const column = Object.hasOwn(imageColumns, name) ? imageColumns[name] : undefined;
            if (!column && !indexedTables.has(name) && !legacyTables.has(name)) throw new Error(`Unknown control table ${name}; refusing collection.`);
            if (derivedTables.has(name)) continue;
            bind(name);
            for (const row of db.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).iterate()) {
              bind(row);
              if (legacyTables.has(name)) {
                if (row.format !== undefined && row.format !== 1 && (typeof row.format !== 'number' || !isWorkspaceFormat(row.format))) {
                  throw new Error('Unknown archived control format; refusing collection.');
                }
                for (const value of Object.values(row)) if (typeof value === 'string') markLegacy(value);
              } else if (name === 'workspace_baselines') {
                const reference = String(row.payload);
                const record = readBaselineRecord(db, String(row.goal_id), { payload: reference })!;
                if (record.payload !== reference) bind(record.payload);
                const source = JSON.parse(record.payload) as typeof baseline;
                for (const entries of [source.entries, source.index.entries, source.headTree.entries]) visitFileImages(entries, markInputObject);
              } else if (name === 'workspace_main_revisions') {
                visitFileImages(readRevisionPayload(db, String(row.revision), String(row.payload)).overlay, markInputObject);
              } else if (name === 'workspace_real_index_paths' && row.object != null) {
                if (typeof row.object !== 'string' || typeof row.size !== 'number') throw new Error('Invalid real index object reference.');
                markInputObject(row.object, row.size);
              } else if (column && row[column] != null) {
                const payload: unknown = JSON.parse(String(row[column]));
                visitFileImages(payload, markInputObject);
                if (name === 'workspace_proof_checkpoints' || name === 'workspace_proof_restore_stages' || name === 'workspace_proof_state') {
                  const base = boards.get(String(row.goal_id))?.workspace?.baselineId;
                  const group = String(row.group_id);
                  const point = payload as { id?: string; seq?: number; generation?: number; checkpointId?: string; restoreCheckpointId?: string };
                  if (name !== 'workspace_proof_state') {
                    if (!base || typeof point.id !== 'string' ||
                        point.id !== (name === 'workspace_proof_checkpoints' ? row.checkpoint_id : row.id) ||
                        !Number.isSafeInteger(point.seq) || !Number.isSafeInteger(point.generation)) {
                      throw new Error('Unverified retained native checkpoint; refusing collection.');
                    }
                    nativePoints.push({ baseline: base, group, id: point.id, seq: point.seq, generation: point.generation, receipt: true });
                  } else for (const id of [point.checkpointId, point.restoreCheckpointId]) {
                    if (id !== undefined) {
                      if (!base) throw new Error('Unbound retained native checkpoint; refusing collection.');
                      nativePoints.push({ baseline: base, group, id, receipt: true });
                    }
                  }
                }
              }
            }
          }
          if (hasTable.get('workspace_input_history')) {
            // Include linked unpublished sets, not the delta catalogue's own index.
            const scanSets = hasTable.get('workspace_input_scans') ? `
              UNION SELECT real_set FROM workspace_input_scans WHERE state IN (0,1) AND real_set IS NOT NULL
              UNION SELECT external_set FROM workspace_input_scans WHERE state IN (0,1) AND external_set IS NOT NULL` : '';
            const sets = db.query<{ id: string }, []>(`SELECT step.set_id AS id FROM workspace_input_steps step
                LEFT JOIN workspace_input_history history ON history.batch=step.batch WHERE history.staging IS NOT 0
              UNION SELECT source.set_id FROM workspace_input_sources source
                LEFT JOIN workspace_input_history history ON history.batch=source.batch
                WHERE history.staging IS NOT 0 AND source.set_id IS NOT NULL ${scanSets}`);
            for (const { id } of sets.iterate()) visitDeltas(db, id, file => visitFileImages(file, markInputObject));
          }
          if (hasTable.get('workspace_input_upgrades')) for (const {
            backup, batch, goal_row_id, goal_id, source_digest, source_format, target_format, state: upgradeState,
          } of db.query<{
            backup: string; batch: string; goal_row_id: number; goal_id: string; source_digest: string;
            source_format: number; target_format: number; state: string;
          }, []>(`SELECT backup,batch,goal_row_id,goal_id,source_digest,source_format,target_format,state FROM workspace_input_upgrades
            WHERE backup IS NOT NULL`).iterate()) {
            const reference = JSON.parse(backup) as InputBackupReference | PendingInputBackup;
            const invalid = (): never => { throw new Error('Unverified input history backup; refusing collection.'); };
            if (!reference || typeof reference !== 'object' || typeof reference.directory !== 'string') invalid();
            const name = reference.directory;
            const expected = inputBackupDirectory(goal_row_id, source_format, batch);
            if ('pending' in reference) {
              // A stopped attempt reserved this exact name before mkdir. Its partial bytes certify nothing.
              if ((upgradeState !== 'abandoned' && upgradeState !== 'preparing') ||
                  reference.pending !== true || 'auditDigest' in reference || name !== expected) invalid();
              const info = track(join(backupParent, name));
              if (info && (!info.isDirectory() || !backupNames.delete(name))) invalid();
              continue;
            }
            if ((name !== expected && !/^\d+-\d+-[a-z0-9]{6}$/i.test(name)) || !backupNames.delete(name)) invalid();
            const backupDir = join(backupParent, name);
            const { auditDigest } = reference;
            const state = join(backupDir, 'state.db'), objects = join(backupDir, 'objects.db');
            if (!track(backupDir)?.isDirectory() || !track(state)?.isFile()) invalid();
            const raw = readArtifact(join(backupDir, 'audit.json'));
            if (digest(raw) !== auditDigest) invalid();
            const audit = JSON.parse(raw.toString()) as InputBackupAudit;
            if (!isWorkspaceFormat(source_format) || !isWorkspaceFormat(target_format) || audit.goalId !== goal_id ||
                audit.sourceDigest !== source_digest || audit.source !== source_format || audit.target !== target_format ||
                !Array.isArray(audit.objects) || !Array.isArray(audit.checkpoints) ||
                !audit.logs || typeof audit.logs !== 'object' || Array.isArray(audit.logs) ||
                (source_format >= firstContentObjectsFormat
                  ? !audit.objectDatabase || !sha256.test(audit.objectDatabase) || !track(objects)?.isFile()
                  : audit.objectDatabase !== undefined)) invalid();
            verifyInputBackupDatabase(state, audit.database);
            if (audit.objectDatabase) verifyInputBackupDatabase(objects, audit.objectDatabase);
            for (const [log, expected] of Object.entries(audit.logs)) {
              if (!/^(?:initialization\.json|identities\.next|[a-f0-9]{64}\.tail)$/.test(log)) invalid();
              const data = readArtifact(join(backupDir, log));
              if (digest(data) !== expected) invalid();
              if (!log.endsWith('.tail')) continue;
              const end = data.length - 64;
              const id = data.toString('ascii', 30, end - 1);
              if ((data.length !== 95 && data.length !== 159) || data.toString('ascii', 0, 6) !== 'OMPT01' ||
                  data.toString('ascii', end) !== digest(data.subarray(0, end)) ||
                  data.readBigUInt64LE(22) !== BigInt(id.length) || data[end - 1] > 1) invalid();
              const seq = data.readBigUInt64LE(14), generation = data.readBigUInt64LE(6);
              if (!generation || (!id && seq) || (id && (!sha256.test(id) || !audit.checkpoints.includes(id)))) invalid();
              if (id) backupTails.push({ name: log, id, seq, generation });
            }
            for (const id of audit.checkpoints) {
              if (!sha256.test(id)) invalid();
              backupCheckpoints.add(id);
            }
            for (const object of audit.objects) markInputObject(object);
          }
          if (backupNames.size) throw new Error('Unregistered input history backup; refusing collection.');
          return { pages: maintenance ? [] : sweep.candidates(), cutovers };
        }).deferred();
        const initialization = join(directory, 'initialization.json');
        if (track(initialization)) {
          const journal = JSON.parse(readArtifact(initialization).toString()) as InitializationJournal;
          const { digest: expected, ...plan } = journal.plan;
          if (journal.version !== 1 || plan.root !== root || plan.rootIdentity !== ws.rootIdentity ||
              expected !== digest(JSON.stringify(plan)) || journal.receipt?.plan !== expected) {
            throw new Error('Collection requires a settled initialization journal.');
          }
          // Initialization describes proposed real/Git input; only installed catalogue objects can be roots here.
          visitFileImages(plan.include, (object, size) => { if (locations.has(object)) markInputObject(object, size); });
        }
        const manifests = new Map<string, NativeManifest>();
        const receipts = new Set<string>();
        const tailNames = new Set<string>();
        const journalLeases: string[] = [];
        const checkpointFolder = track(checkpoints);
        const verifyNativeStopped = () => {
          for (const name of journalLeases) {
            const path = join(checkpoints, name);
            const lease = track(path);
            if (!lease?.isFile() || !lease.ino || lease.nlink !== 1n || lease.size !== 0n) {
              throw new Error('Invalid native journal lease; refusing collection.');
            }
            try {
              if (posixCheckpoints) {
                const fd = posixCheckpoints.child(posixCheckpoints.rootFd, name, 'update');
                if (fd === undefined) throw new Error('Missing native journal lease.');
                try {
                  if (stamp(fstatSync(fd, { bigint: true })) !== stamp(lease)) throw new Error('Replaced native journal lease.');
                  posixCheckpoints.serialize(fd);
                } finally { closeSync(fd); }
              } else if (control) {
                const probe = new NtfsHandles();
                try {
                  const dir = probe.child(control, 'checkpoints', checkpoints, true, 'content-directory');
                  const handle = probe.child(dir, name, path, false, 'read');
                  if (handle.identity !== identity(lease) || probe.check(handle, false) !== 0n) throw new Error('Replaced native journal lease.');
                } finally { probe.close(); }
              }
            } catch (cause) { throw new Error('Collection cannot prove that the native journal owner stopped.', { cause }); }
          }
        };
        if (checkpointFolder) {
          if (!checkpointFolder.isDirectory()) throw new Error('Unsafe native checkpoint directory; refusing collection.');
          if (nt && control) nt.child(control, 'checkpoints', checkpoints, true, 'content-directory');
          else posixCheckpoints = new PosixWorktree(checkpoints);
          for (const name of readdirSync(checkpoints).sort()) {
            const match = /^([a-f0-9]{64})\.(checkpoint|receipt|tail)$/.exec(name);
            const path = join(checkpoints, name);
            if (!match) {
              if (name === 'identities.next') {
                const data = readArtifact(path, 78n);
                if (data.length !== 78 || data.toString('ascii', 0, 6) !== 'OMPI01' ||
                    digest(data.subarray(0, 14)) !== data.toString('ascii', 14) ||
                    data.readBigUInt64LE(6) < (1n << 32n) || data.readBigUInt64LE(6) > identityLimit) {
                  throw new Error('Unverified native identity reservation; refusing collection.');
                }
              } else if (/^(?:identities|[a-f0-9]{64})\.lease$/.test(name)) journalLeases.push(name);
              else throw new Error(`Unrecognized native checkpoint artifact ${name}; refusing collection.`);
              continue;
            }
            const [, id, kind] = match;
            if (kind === 'tail') tailNames.add(name);
            else if (kind === 'receipt') {
              if (!readArtifact(path, 64n).equals(Buffer.from(id))) throw new Error('Invalid native checkpoint receipt; refusing collection.');
              receipts.add(id);
            } else {
              const manifest = manifestObjects(readArtifact(path), id, markInputObject);
              if (!baselines.has(manifest.baseline)) throw new Error('Unbound native checkpoint; refusing collection.');
              manifests.set(id, manifest);
            }
          }
        }
        for (const id of [...backupCheckpoints, ...receipts]) {
          if (!manifests.has(id)) throw new Error('Missing retained native manifest; refusing collection.');
        }
        for (const { name, id, seq, generation } of backupTails) {
          const manifest = manifests.get(id)!;
          if (name !== `${digest(`${manifest.baseline}\0${manifest.group}`)}.tail` || seq !== manifest.seq || generation < manifest.generation) {
            throw new Error('Unverified native backup tail; refusing collection.');
          }
        }
        const tailScopes = new Map<string, { baseline: string; group: string; required: boolean }>();
        for (const { baseline, group } of manifests.values()) {
          if (tailNames.has(`${digest(`${baseline}\0${group}`)}.tail`)) {
            tailScopes.set(`${baseline}\0${group}`, { baseline, group, required: false });
          }
        }
        for (const board of boards.values()) {
          const baseline = board.workspace?.baselineId;
          if (!baseline) continue;
          for (const group of board.groups ?? []) {
            const key = `${baseline}\0${group.groupId}`;
            const required = !!((group.view || group.checkpointId) && group.state !== 'discarded') || !!tailScopes.get(key)?.required;
            tailScopes.set(key, { baseline, group: group.groupId, required });
          }
        }
        for (const [key, { baseline, group, required }] of tailScopes) {
          const name = `${digest(key)}.tail`;
          tailNames.delete(name);
          track(join(checkpoints, name));
          const tail = stoppedWorkspaceTail(root, baseline, group);
          if ((!tail && required) || (tail?.dirty && !tail.id)) {
            throw new Error(`Unverified native tail for ${group}; refusing collection.`);
          }
          if (tail?.id) nativePoints.push({ ...tail, baseline, group, receipt: false });
        }
        if (tailNames.size) throw new Error('Unbound native tail; refusing collection.');
        for (const point of nativePoints) {
          const manifest = manifests.get(point.id);
          if (!manifest || manifest.baseline !== point.baseline || manifest.group !== point.group ||
              point.generation !== undefined && manifest.generation > BigInt(point.generation) ||
              point.seq !== undefined && manifest.seq !== BigInt(point.seq) || point.receipt && !receipts.has(point.id)) {
            throw new Error(`Unverified native manifest ${point.id}; refusing collection.`);
          }
        }
        verifyNativeStopped();
        withContentReader(root, content => {
          for (const row of requiredRoots.values()) {
            bind(row);
            if (row.kind === 'loose') track(join(objectDir, row.digest));
            content.verify(row.digest, row.size);
          }
        });
        const looseNames = readdirSync(objectDir).sort();
        for (const name of looseNames) if (!locations.has(name) && legacyRoots.has(name)) {
          track(join(objectDir, name));
          verifyLegacyContent(root, name);
        }
        verifyArtifacts();
        for (const artifact of artifacts) bind(artifact);
        const archive = archiveHash.digest('hex');
        const cutoverIds = [...cutovers].sort();
        let position = 0;
        let plan: CollectionPlan;
        if (maintenance) {
          plan = JSON.parse(maintenance.payload) as CollectionPlan;
          const { approval: saved, ...key } = plan;
          if (digest(JSON.stringify(key)) !== saved) throw new Error('The protected collection inventory is damaged.');
          position = maintenance.position;
          if (plan.goalId !== ws.goalId || plan.runEpoch !== ws.runEpoch || plan.goalRev !== ws.goalRev ||
              plan.rootIdentity !== ws.rootIdentity || plan.objectIdentity !== objectIdentity ||
              plan.catalogueIdentity !== catalogueIdentity || !Array.isArray(plan.candidates) ||
              (plan.archive !== undefined && plan.archive !== archive) || plan.candidates.length > maxBatch ||
              (plan.pages !== undefined && (!Array.isArray(plan.pages) || plan.pages.length > maxBatch)) ||
              JSON.stringify(plan.cutovers ?? []) !== JSON.stringify(cutoverIds) ||
              !Number.isSafeInteger(position) || position < 0 || position > plan.candidates.length ||
              plan.candidates.slice(position).some(item => !sha256.test(item.digest) || requiredRoots.has(item.digest) || legacyRoots.has(item.digest) ||
                !Number.isSafeInteger(item.size) || item.size < 0)) {
            throw new Error('The interrupted collection no longer matches the protected archive.');
          }
        } else {
          const candidates: Candidate[] = [];
          withContentReader(root, content => {
            for (const row of locations.values()) {
              if (requiredRoots.has(row.digest) || row.kind === 'loose') continue;
              content.verify(row.digest, row.size);
              candidates.push({ digest: row.digest, size: row.size, row });
              if (candidates.length === maxBatch) break;
            }
          });
          if (candidates.length < maxBatch) for (const name of looseNames) {
            if (requiredRoots.has(name) || legacyRoots.has(name) || !sha256.test(name)) continue;
            const path = join(objectDir, name);
            const info = stat(path);
            if (!info?.isFile() || !info.ino || info.nlink !== 1n || info.size > BigInt(Number.MAX_SAFE_INTEGER)) continue;
            const row = locations.get(name);
            if (row && row.kind !== 'loose') continue; // Catalogue authority is not an unindexed replica.
            const size = Number(info.size);
            if (row && row.size !== size) throw new Error(`The catalogue size of ${name} changed.`);
            verifyLegacyContent(root, name, size);
            candidates.push({ digest: name, row: row ?? null, size,
              loose: { identity: identity(info), mtime: info.mtimeNs.toString(), ctime: info.ctimeNs.toString() } });
            if (candidates.length === maxBatch) break;
          }
          const key = { goalId: ws.goalId, runEpoch: ws.runEpoch, goalRev: ws.goalRev, rootIdentity: ws.rootIdentity,
            objectIdentity, catalogueIdentity, archive, candidates, ...(pages.length ? { pages } : {}),
            ...(cutoverIds.length ? { cutovers: cutoverIds } : {}) };
          plan = { ...key, approval: digest(JSON.stringify(key)) };
        }
        const pageCandidates = plan.pages ?? [];
        for (const page of pageCandidates) sweep.verify(page);
        const merklePages = { candidates: pageCandidates.length, bytes: pageCandidates.reduce((total, page) => total + page.size, 0) };
        const merkleStats = { merklePages, abandonedMerkleCutovers: cutoverIds.length };
        const remaining = plan.candidates.slice(position);
        const stats = storageStats(remaining);
        function inventory(rows: ReadonlyMap<string, ContentMetadata>) {
          return remaining.map(item => {
            const info = item.loose && stat(join(objectDir, item.digest));
            return [rows.get(item.digest) ?? null, info ? stamp(info) : null];
          });
        }
        const observed = JSON.stringify(inventory(locations));
        // A replay has a new confirmation even when the original sweep already took effect.
        const receipt = digest(JSON.stringify([plan.approval, archive, controlVersion, position, observed]));
        verifyPosix();
        if (dataVersion.get()!.data_version !== version) throw new Error('The archive changed; request a fresh collection.');
        if (approval === undefined) return { candidates: remaining.length, ...stats, ...merkleStats, approval: receipt, recovering: !!maintenance };
        if (approval !== receipt) throw new Error('The archive or unreferenced objects changed; request a fresh collection.');
        const before = objectCollectionSpace(root);
        if (!remaining.length && !merklePages.candidates && !cutoverIds.length && !maintenance) return {
          collected: 0, ...stats, ...merkleStats, reusablePages: before.reusablePages,
          reusableBytes: before.reusablePages * before.pageSize, releasedFileBytes: { database: 0, wal: 0, loose: 0, total: 0 } };
        const token = maintenance?.token ?? crypto.randomUUID();
        const owner = processIdentity(process.pid);
        const payload = JSON.stringify(plan);
        function assertOwner(expected: number) {
          const pending = readObjectMaintenance(db);
          if (!ownsObjectMaintenance(pending, 'collection', token) || pending.position !== expected || pending.payload !== payload) {
            throw new Error('The object collection reservation changed.');
          }
        }
        db.transaction(() => {
          eligibility();
          if (dataVersion.get()!.data_version !== version) throw new Error('The archive changed; request a fresh collection.');
          const pending = readObjectMaintenance(db);
          if (maintenance ? !pending || pending.kind !== 'collection' || pending.token !== maintenance.token ||
              pending.payload !== maintenance.payload || pending.position !== position || !maintenanceStopped(pending) : pending) {
            throw new Error('The object collection reservation changed.');
          }
          if (maintenance) db.run('UPDATE workspace_object_maintenance SET owner_pid=?,owner_identity=? WHERE token=?',
            [process.pid, owner, token]);
          else reserveObjectMaintenance(db, 'collection', token, payload);
        }).immediate();
        const retired: Candidate[] = [];
        let looseBytes = 0, settled = false;
        const checkArchive = () => {
          assertOwner(position);
          if (dataVersion.get()!.data_version !== version) throw new Error('The protected archive changed during collection.');
          const physicalCatalogue = stat(cataloguePath);
          if (!physicalCatalogue?.isFile() || identity(physicalCatalogue) !== catalogueIdentity) {
            throw new Error('The object catalogue identity changed during collection.');
          }
          verifyPosix();
        };
        // Keep other SQLite writers out between the root/reader recheck and retirement, including
        // while retiring from the separate object database. No full remark is needed on an unchanged archive.
        function retire(next: number, action: () => void) {
          db.transaction(() => {
            checkArchive();
            action();
            db.run('UPDATE workspace_object_maintenance SET position=? WHERE token=?', [next, token]);
          }).immediate();
          position = next;
        }
        try {
          checkArchive();
          verifyArtifacts();
          verifyNativeStopped();
          const actual = new Map(listContentObjects(root).map(row => [row.digest, row]));
          if (JSON.stringify(inventory(actual)) !== observed) throw new Error('The unreferenced objects changed; request a fresh collection.');
          const catalogueRows: Candidate[] = [];
          while (position + catalogueRows.length < plan.candidates.length) {
            const item = plan.candidates[position + catalogueRows.length];
            if (item.loose) break;
            catalogueRows.push(item);
          }
          if (catalogueRows.length) {
            const expected: ContentMetadata[] = [];
            for (const item of catalogueRows) {
              if (item.row?.kind !== 'blob' && item.row?.kind !== 'retained') throw new Error('Invalid protected object catalogue inventory.');
              if (sameRow(actual.get(item.digest), item.row)) expected.push(item.row);
              else if (!maintenance) throw new Error(`The unreferenced catalogue object ${item.digest} changed before collection.`);
            }
            // The object database records the idempotency key inside the same transaction as the deletes.
            retire(position + catalogueRows.length, () => {
              if (removeContentObjectRows(root, `${token}:${position}`, expected)) {
                for (const item of catalogueRows) if (sameRow(actual.get(item.digest), item.row)) retired.push(item);
              }
            });
          }
          for (; position < plan.candidates.length;) retire(position + 1, () => {
            const item = plan.candidates[position];
            const row = actual.get(item.digest);
            const path = join(objectDir, item.digest);
            const found = stat(path);
            const changed = !item.loose || (row && !sameRow(row, item.row)) ||
              (found && (!matchesLoose(found, item) || (!!item.row && !row)));
            if (!maintenance && (changed || !found)) throw new Error(`The unreferenced object ${item.digest} changed before collection.`);
            // A replacement isn't the object this reservation authorized, even at an identical name.
            if (!changed) {
              if (found) {
                if (nt && objects) {
                  const retirement = new NtfsHandles();
                  try {
                    const handle = retirement.child(objects, item.digest, path, false, 'retire');
                    if (handle.identity !== item.loose!.identity || retirement.check(handle, false, true) !== BigInt(item.size) ||
                        retirement.hash(handle, item.size) !== item.digest) throw new Error(`The unreferenced object ${item.digest} changed before collection.`);
                    retirement.retireObject(handle);
                  } finally { retirement.close(); }
                  nt.assertAbsent(objects, item.digest, path);
                } else {
                  verifyLegacyContent(root, item.digest, item.size);
                  verifyPosix();
                  const now = stat(path);
                  if (!now || !matchesLoose(now, item)) throw new Error(`The unreferenced object ${item.digest} changed before collection.`);
                  unlinkSync(path);
                }
                looseBytes += item.size;
              }
              if (posixObjects) fsyncSync(posixObjects.rootFd);
              if (row && !removeContentObjectRow(root, row)) throw new Error(`The unreferenced object ${item.digest} changed before catalogue retirement.`);
              retired.push(item);
            }
          });
          const after = objectCollectionSpace(root);
          db.transaction(() => {
            checkArchive();
            retireArchivedMerkleCutovers(db, cutovers);
            sweep.retire(pageCandidates);
            db.run('DELETE FROM workspace_object_maintenance WHERE token=?', [token]);
          }).immediate();
          settled = true;
          const database = before.databaseBytes - after.databaseBytes;
          const wal = before.walBytes - after.walBytes;
          return { collected: retired.length, ...storageStats(retired), ...merkleStats, reusablePages: after.reusablePages,
            reusableBytes: after.reusablePages * after.pageSize,
            releasedFileBytes: { database, wal, loose: looseBytes, total: database + wal + looseBytes } };
        } finally {
          if (!settled) db.run(`UPDATE workspace_object_maintenance SET owner_pid=NULL,owner_identity=NULL
            WHERE token=? AND owner_pid=? AND owner_identity=?`, [token, process.pid, owner]);
        }
      } finally {
        try { posixCheckpoints?.close(); }
        finally {
          try { posixObjects?.close(); }
          finally { nt?.close(); }
        }
      }
  } finally { worktree?.close(); }
}
