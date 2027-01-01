import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readdirSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import type { Baseline } from '../baseline/baseline.ts';
import { digest, directoryIdentity, identity, stat } from '../baseline/baseline-git.ts';
import { readStable } from '../baseline/baseline-files.ts';
import type { Board, Ticket } from '../planning/model.ts';
import { mainBranchId } from '../planning/names.ts';
import { executions } from '../planning/plan.ts';
import { teamDeliveryOutstanding } from '../publication/team-delivery.ts';
import { recordedBranchDraft } from '../workspace/branch-engine.ts';
import { readLedger } from '../workspace/checkpoints.ts';
import { nativeWorkspaceGroup, stoppedWorkspaceTail } from '../workspace/workspace.ts';
import { controlGoal, controlLocation, currentGoalFormat, firstContentObjectsFormat, firstExecutionFormat, isWorkspaceFormat, readControlBoard,
  upgradeExistingControl, type ControlGoal } from './control-db.ts';
import { listContentObjects, withContentReader } from './content-objects.ts';
import { markGitProtectionRemoved } from './git-protection.ts';
import { visitInputHistoryObjects } from './input-history.ts';
import { merklePageTable, visitMerklePages } from './merkle-pages.ts';
import { processOwnerState } from './process-identity.ts';
import { realIndexTables } from './real-index.ts';
import { versionTables } from './version-store.ts';
import { announceWorkspaceCommit, initializeWorkspaceSignals, noteWorkspaceSignal } from './workspace-signals.ts';
import { assertBaselineCaptureSettled, assertObjectBootstrapSettled, objectMaintenanceBlocker } from './workspace-object-maintenance.ts';
import { assertWorkspaceJournalStopped, assertWorkspaceProviderStopped, manifestObjects, visitFileImages,
  requireCollectionFormat, retireArchivedGitProtection, visitDeltaStorage, visitRetainedImages } from './workspace-collection.ts';
import { workspaceArtifactStamp } from './workspace-leases.ts';
import { teamNameOf } from './workspace-store.ts';

export type CleanupSelection = { id: string } | { closed: true } | { before: number };
export type CollectionAnchor = Pick<Baseline, 'root' | 'rootIdentity' | 'repository'>;
export type RetiredCheckpoint = { name: string; stamp: string; size: number };
type RemovedNative = { baseline: string; groups: string[]; scope?: string };

declare module '../planning/model.ts' {
  interface Board {
    workspaceRemoved?: { goalId: string; at: number; anchor?: CollectionAnchor; historical?: Board; native?: RemovedNative;
      checkpoints?: RetiredCheckpoint[]; gitProtection?: string };
  }
}

const maxManifest = 64n * 1024n * 1024n;
const privateProofTables = ['workspace_proof_state', 'workspace_proof_checkpoints', 'workspace_proof_restore_stages', 'workspace_proof_bindings',
  'workspace_proof_calls', 'workspace_proof_fragments', 'workspace_proof_pending', 'workspace_proof_fragment_transitions',
  'workspace_proof_recoveries', 'workspace_proof_selections', 'workspace_save_events', 'workspace_branch_operations',
  'workspace_collab_events', 'workspace_collab_drafts', 'workspace_collab_draft_keys', 'workspace_collab_save_cursor',
  'workspace_sync_status', 'workspace_read_observations', 'workspace_operation_queue'];
const privateTables = [
  'workspace_version_stages', ...versionTables.filter(table => table !== merklePageTable && table !== 'workspace_version_stages'),
  'workspace_refs', 'workspace_baselines', 'workspace_baseline_payloads', 'workspace_baseline_reviews',
  'workspace_team_delivery_paths', 'workspace_team_delivery_steps',
  ...privateProofTables, ...realIndexTables,
];
// A historical scope can be shared by old teams and backed up under its original name.
const legacyPrivateTables = privateProofTables;
const inputBatchTables = ['workspace_input_steps', 'workspace_input_paths', 'workspace_input_sources', 'workspace_input_identities',
  'workspace_input_scans', 'workspace_input_scan_identities', 'workspace_input_scan_paths', 'workspace_input_history'];

type NativeInventory = { files: RetiredCheckpoint[]; objects: Map<string, number> };

function has(db: Database, table: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

function scoped(db: Database, table: string, id: string, where = ''): boolean {
  return has(db, table) && !!db.query(`SELECT 1 FROM ${table} WHERE goal_id=? ${where} LIMIT 1`).get(id);
}

function stopped(owner: { pid?: number; identity?: string } | undefined): boolean {
  return !owner || typeof owner.pid === 'number' && processOwnerState(owner.pid, owner.identity) === 'stopped';
}

type Inventory = { objects: Map<string, number>; pages: Map<string, number> };
type WorkspaceEntry = {
  id: string; name?: string; goal: string; updatedAt?: number; state: 'active' | 'protected' | 'closed' | 'stopped';
  blockers: string[]; losses: string[]; branches: { id: string; revision: string; checkpoint?: string }[];
  privateBytes: number; sharedBytes: number; checkpointBytes: number; logicalBytes: number;
  deltaTargetBytes: number; descriptorBytes: number; fragmentBytes: number; gitBytes: number;
};
type Candidate = WorkspaceEntry & { stamp: string; checkpoints: RetiredCheckpoint[]; inventory: Inventory; row: ControlGoal; board: Board };
export type CleanupPreview = { root: string; rootIdentity: string; controlIdentity: string; workspaces: WorkspaceEntry[];
  approvals: ReadonlyMap<string, string>; estimatedBytes: number; pendingCheckpoints: string[] };
export type CleanupResult = { id: string; state: 'removed' | 'skipped' | 'failed'; reason?: string; logicalBytes?: number; pendingBytes?: number };

function emptyInventory(): Inventory { return { objects: new Map(), pages: new Map() }; }

function checkpointInventory(root: string, boards: readonly Board[]) {
  const directory = join(root, '.omp', 'conductor', 'checkpoints');
  const entries = new Map<string, NativeInventory>();
  const scopes = new Map<string, string | null>();
  for (const board of boards) {
    const ws = board.workspace;
    if (!ws?.baselineId) continue;
    for (const group of board.groups ?? []) {
      const scope = `${ws.baselineId}\0${nativeWorkspaceGroup(group.groupId, ws.nativeScope)}`;
      scopes.set(scope, scopes.has(scope) ? null : ws.goalId);
    }
  }
  if (!scopes.size) return entries;
  const folder = stat(directory);
  if (!folder) return entries;
  if (!folder.isDirectory()) throw new Error('The native checkpoint directory is not a regular directory.');
  function observe(id: string, name: string, info: BigIntStats) {
    if (!info.isFile() || !info.ino || info.nlink !== 1n || info.size > maxManifest) {
      throw new Error(`The native artifact ${name} is not an independently owned file.`);
    }
    let list = entries.get(id);
    if (!list) entries.set(id, list = { files: [], objects: new Map() });
    list.files.push({ name, stamp: workspaceArtifactStamp(info), size: Number(info.size) });
    return list;
  }
  for (const name of readdirSync(directory).sort()) {
    if (!/^[a-f0-9]{64}\.checkpoint$/.test(name)) continue;
    const path = join(directory, name), info = stat(path);
    if (!info?.isFile() || info.size > maxManifest) throw new Error(`Cannot verify native checkpoint ${name}.`);
    const body = readStable(path, info), key = name.slice(0, 64);
    const objects = new Map<string, number>();
    const { baseline, group } = manifestObjects(body, key, (object, size) => objects.set(object, size!));
    const id = scopes.get(`${baseline}\0${group}`);
    if (!id) continue;
    const point = observe(id, name, info);
    for (const [object, size] of objects) point.objects.set(object, size);
    const receiptName = `${key}.receipt`, receiptPath = join(directory, receiptName), receipt = stat(receiptPath);
    if (receipt) {
      if (receipt.size !== 64n || readStable(receiptPath, receipt).toString() !== key) throw new Error(`Cannot verify native receipt ${receiptName}.`);
      observe(id, receiptName, receipt);
    }
  }
  for (const [scope, id] of scopes) {
    if (!id) continue;
    const key = digest(scope);
    for (const suffix of ['tail', 'lease']) {
      const name = `${key}.${suffix}`, info = stat(join(directory, name));
      if (info) observe(id, name, info);
    }
  }
  return entries;
}

function rowScope(db: Database, board: Board, visit: (table: string, where: string, id: string) => void) {
  const ws = board.workspace!;
  for (const table of ws.nativeScope ? privateTables : legacyPrivateTables) {
    if (has(db, table)) visit(table, 'goal_id=?', ws.goalId);
  }
  if (ws.nativeScope && has(db, 'workspace_input_history')) {
    for (const table of inputBatchTables) if (has(db, table)) {
      visit(table, table === 'workspace_input_history' ? 'goal_id=?' :
        'batch IN (SELECT batch FROM workspace_input_history WHERE goal_id=?)', ws.goalId);
    }
  }
}

function blockersFor(db: Database, board: Board, format: number): { live: boolean; blockers: string[] } {
  const ws = board.workspace!, id = ws.goalId;
  const blockers: string[] = [];
  const live = [ws.coordinator, ws.provider, ws.recovery?.owner].some(owner =>
    typeof owner?.pid === 'number' && processOwnerState(owner.pid, owner.identity) === 'active');
  if (ws.coordinator) blockers.push('A coordinator session is retained; settle it with /reconcile.');
  if (ws.provider) blockers.push('A native provider or mount is retained; verify and reconcile the original run.');
  if (ws.recovery || ws.recoveries?.some(run => !stopped(run.coordinator) || !stopped(run.provider))) {
    blockers.push('Original recovery ownership has not been settled.');
  }
  const lineage = format < firstExecutionFormat ? board.tickets as Ticket[] : executions(board);
  if (lineage.some(item => item.active) || (board.tickets as Ticket[]).some(ticket => ticket.pendingCancellation) ||
      ws.coordinatorLaunch?.runEpoch === ws.runEpoch && ws.coordinatorLaunch.phase !== 'settled' ||
      board.preparations?.some(row => row.phase !== 'settled' || row.outstanding?.length)) {
    blockers.push('An attempt, job, or preparation remains unsettled.');
  }
  if (board.publicationPending || board.teamDeliveryPending || board.delivery?.state === 'pending' ||
      scoped(db, 'workspace_team_deliveries', id, "AND state<>'done'") ||
      scoped(db, 'workspace_publication_plans', id, "AND COALESCE(json_extract(payload,'$.state'),'') NOT IN ('published','aborted','aborted_partial')") ||
      scoped(db, 'workspace_receipts', id, "AND COALESCE(json_extract(payload,'$.state'),'') NOT IN ('succeeded','aborted')")) {
    blockers.push('An unfinished delivery or operation receipt requires its original recovery.');
  }
  if (scoped(db, 'workspace_proof_state', id, "AND (json_type(payload,'$.fence')='object' OR json_type(payload,'$.restoreIntent')='object' OR json_type(payload,'$.branchInstall')='object')") ||
      scoped(db, 'workspace_proof_calls', id, "AND phase NOT IN ('settled','abandoned')") ||
      scoped(db, 'workspace_proof_restore_stages', id) ||
      scoped(db, 'workspace_operation_queue', id, "AND state NOT IN ('released','cancelled','expired')") ||
      scoped(db, 'workspace_draft_cancellations', id, "AND COALESCE(json_extract(payload,'$.outcome.state'),'') NOT IN ('cancelled','retired','blocked')") ||
      scoped(db, 'workspace_input_upgrades', id, "AND state='preparing'") ||
      scoped(db, 'workspace_real_index_batches', id, 'AND state IN (0,1)') ||
      has(db, 'workspace_input_scans') && has(db, 'workspace_input_history') && db.query(`SELECT 1 FROM workspace_input_scans s
        JOIN workspace_input_history h USING(batch) WHERE h.goal_id=? AND s.state IN (0,1) LIMIT 1`).get(id)) {
    blockers.push('A branch, capture, migration or historical operation is not settled.');
  }
  for (const table of ['workspace_version_stages', 'workspace_version_pins', 'workspace_version_snapshots']) if (has(db, table)) {
    for (const owner of db.query<{ owner_pid: number; owner_identity: string }, [string]>(`SELECT owner_pid,owner_identity FROM ${table}
      WHERE goal_id=? ${table === 'workspace_version_snapshots' ? 'AND state=0' : ''}`).iterate(id)) {
      if (processOwnerState(owner.owner_pid, owner.owner_identity) !== 'stopped') {
        blockers.push('A version writer or reader is active or could not be verified stopped.');
        break;
      }
    }
  }
  try {
    assertObjectBootstrapSettled(db, id);
    assertBaselineCaptureSettled(db, id);
  } catch (error) { blockers.push(String(error)); }
  const maintenance = objectMaintenanceBlocker(db);
  if (maintenance) blockers.push(maintenance);
  return { live, blockers };
}

function inspect(db: Database, root: string, row: ControlGoal, board: Board, native?: NativeInventory): Candidate {
  const ws = board.workspace!, id = ws.goalId;
  const { live, blockers } = blockersFor(db, board, row.format);
  const inventory = emptyInventory();
  const remember = (object: string, size?: number) => {
    if (size === undefined) return;
    if (inventory.objects.has(object) && inventory.objects.get(object) !== size) throw new Error(`Conflicting workspace object size: ${object}`);
    inventory.objects.set(object, size);
  };
  for (const [object, size] of native?.objects ?? []) remember(object, size);
  const hash = createHash('sha256').update(row.snapshot);
  const include = (value: unknown) => hash.update(JSON.stringify(value)).update('\n');
  const losses: string[] = [];
  const legacy = ws.nativeScope === undefined;
  const branches: WorkspaceEntry['branches'] = (board.groups ?? [])
    .filter(group => legacy || group.kind || group.checkpointId || group.view)
    .map(group => ({ id: group.groupId, revision: group.head, checkpoint: group.checkpointId }));
  if (ws.head && !board.groups?.some(group => group.kind === 'main' || group.groupId === 'main')) {
    branches.unshift({ id: mainBranchId(board), revision: ws.head });
  }
  let logicalBytes = Buffer.byteLength(row.snapshot);
  const immutable = native?.files ?? [];
  if (ws.root !== root || directoryIdentity(root) !== ws.rootIdentity) blockers.push('The workspace root identity changed.');
  try {
    const sampleNative = !blockers.length;
    if (sampleNative) assertWorkspaceProviderStopped(root, ws.nativeScope);
    if (ws.baselineId) for (const group of board.groups ?? []) {
      const key = nativeWorkspaceGroup(group.groupId, ws.nativeScope);
      if (sampleNative) assertWorkspaceJournalStopped(root, ws.baselineId, key);
      const tail = sampleNative ? stoppedWorkspaceTail(root, ws.baselineId, key) : null;
      const proof = readLedger(board, db, group.groupId)?.state;
      const confirmed = proof?.checkpoint?.id ?? proof?.restoreCheckpointId ?? group.checkpointId;
      if (sampleNative && group.state !== 'discarded' &&
          ((!tail && (group.view || confirmed)) || tail && (tail.generation > Math.max(group.mountGeneration, proof?.triedGeneration ?? 0) ||
            proof?.checkpoint && tail.seq < proof.checkpoint.seq ||
            tail.id && !stat(join(root, '.omp', 'conductor', 'checkpoints', `${tail.id}.checkpoint`))?.isFile()))) {
        blockers.push(`Cannot verify the stopped checkpoint for ${group.groupId}.`);
      }
      include([group.groupId, tail, proof?.branchConflict]);
      if (group.state === 'discarded') continue;
      const checkpoint = proof?.checkpoint;
      if (legacy && (group.legacyDraft || checkpoint?.changes.length || tail?.dirty)) losses.push(`${group.groupId}: historical shared draft or checkpoint`);
      else {
        const draft = recordedBranchDraft(board, db, group.groupId);
        if (draft?.paths.length) losses.push(`${group.groupId}: saved checkpoint draft (${draft.paths.length} paths)`);
        if (proof?.branchConflict) losses.push(`${group.groupId}: retained conflict inputs (${proof.branchConflict.conflicts.length} conflicts)`);
        if (tail?.dirty || tail && tail.id !== (confirmed ?? '') || proof?.issue) {
          losses.push(`${group.groupId}: unconfirmed checkpoint; complete change scope may be unknown`);
        }
      }
      if (group.fork && (group.pushedHead ?? group.fork) !== group.head) losses.push(`${group.groupId}: saved commits not pushed to team mainline`);
    }
    if (scoped(db, 'workspace_version_stages', id)) losses.push('A stopped staged virtual change that has not been confirmed.');
    if (ws.baselineId && ws.head && (legacy ? ws.head !== ws.baselineId || !!board.teamDelivery?.remaining : teamDeliveryOutstanding(board, db))) {
      losses.push('Mainline: saved changes not delivered to the real project');
    }
    if (has(db, 'workspace_version_roots')) {
      const mappings = db.query<{ mapping: string }, [string]>('SELECT DISTINCT mapping FROM workspace_version_roots WHERE goal_id=?').all(id);
      visitMerklePages(db, mappings.map(item => item.mapping), {
        markPage(page) {
          if (inventory.pages.has(page)) return false;
          const bytes = db.query<{ bytes: number }, [string]>(`SELECT length(body) AS bytes FROM ${merklePageTable} WHERE digest=?`).get(page);
          if (bytes) inventory.pages.set(page, bytes.bytes);
        }, markObject: remember,
      });
    }
    if (ws.baselineId && row.format >= currentGoalFormat) visitInputHistoryObjects(db, board, remember);
    visitFileImages(board, remember);
    visitRetainedImages(db, remember, id);
    rowScope(db, board, (table, where, scope) => {
      include(table);
      for (const data of db.query<Record<string, unknown>, [string]>(`SELECT * FROM ${table} WHERE ${where}`).iterate(scope)) {
        logicalBytes += Buffer.byteLength(JSON.stringify(data));
        include(data);
        if (table === 'workspace_real_index_paths' && typeof data.object === 'string' && typeof data.size === 'number') remember(data.object, data.size);
        for (const key of ['payload', 'changes', 'result']) if (typeof data[key] === 'string' && /^[\[{]/.test(data[key])) {
          visitFileImages(JSON.parse(data[key]), remember);
        }
      }
    });
  } catch (error) { blockers.push(`Cannot verify stored workspace evidence: ${String(error)}`); }
  include(immutable);
  return { id, name: teamNameOf(board), goal: board.goalPlan?.text ?? board.goal, updatedAt: ws.updatedAt,
    state: live ? 'active' : blockers.length ? 'protected' : board.closed ? 'closed' : 'stopped', blockers, losses, branches,
    stamp: hash.digest('hex'), checkpoints: immutable, inventory, row, board, privateBytes: 0, sharedBytes: 0,
    deltaTargetBytes: 0, descriptorBytes: 0, fragmentBytes: 0, gitBytes: 0,
    checkpointBytes: immutable.reduce((bytes, file) => bytes + file.size, 0), logicalBytes };
}

function workspaceRows(db: Database): { row: ControlGoal; board: Board }[] {
  if (!has(db, 'goals')) return [];
  requireCollectionFormat(db);
  return db.query<ControlGoal, []>('SELECT id,goal_format AS format,snapshot FROM goals ORDER BY id DESC').all().flatMap(row => {
    const board = readControlBoard(row);
    if (row.format !== 1 && !isWorkspaceFormat(row.format)) throw new Error(`Unknown workspace format ${row.format}.`);
    return board.workspace ? [{ row, board }] : [];
  });
}

function sharedRoots(db: Database): Set<string> {
  const keep = new Set<string>();
  const remember = (object: string) => keep.add(object);
  visitRetainedImages(db, remember);
  if (has(db, 'goals')) for (const row of db.query<ControlGoal, []>(`SELECT id,goal_format AS format,snapshot FROM goals
    WHERE json_type(snapshot,'$.board.workspaceRemoved')='object'`).iterate()) visitFileImages(readControlBoard(row), remember);
  return keep;
}

/** Expand physical storage, not logical target sizes. Only complete CAS dependencies
 * enter the byte inventory; a Git pin remains necessary even when a CAS copy exists. */
function measureContent(root: string, items: Candidate[], selected: ReadonlySet<string>, external?: Set<string>) {
  const catalogue = stat(join(root, '.omp', 'conductor', 'objects.db'));
  if (!catalogue) {
    if (items.some(item => item.row.format >= firstContentObjectsFormat && item.board.workspace!.baselineId)) {
      throw new Error('Missing workspace object catalogue; cannot verify cleanup.');
    }
    return;
  }
  const catalogueId = identity(catalogue);
  const rows = new Map(listContentObjects(root).map(row => [row.digest, row]));
  if (external && stat(join(root, '.omp', 'conductor', 'input-history-backups'))) {
    for (const key of rows.keys()) external.add(key);
  }
  const owned = new Set<string>();
  const verified = new Set<string>();
  withContentReader(root, content => {
    for (const item of items) {
      const { objects } = item.inventory;
      const fragments = new Set<string>(), git = new Set<string>();
      const includeGit = (key: string, size: number) => {
        if (!git.has(key)) item.gitBytes += size;
        git.add(key);
      };
      for (const [key, size] of objects) {
        const row = rows.get(key);
        if (row?.kind === 'git') {
          includeGit(key, size);
          objects.delete(key);
        } else if (row?.kind === 'delta') {
          if (size !== row.size) throw new Error(`Inconsistent delta size for ${key}.`);
          owned.add(key);
          const verify = selected.has(item.id) && !verified.has(key);
          const proof = visitDeltaStorage(root, content, rows, row, source => {
            if (source.kind === 'git') {
              includeGit(source.digest, source.size);
              // A same-digest full row and its Git proof retire together.
              if (!selected.has(item.id) && rows.get(source.digest)?.kind !== 'delta') external?.add(source.digest);
              return;
            }
            if (source.kind === 'fragment' && !fragments.has(source.digest)) {
              fragments.add(source.digest);
              item.fragmentBytes += source.size;
            }
            objects.set(source.digest, source.size);
          }, verify);
          if (verify) verified.add(key);
          item.stamp = digest(`${item.stamp}\n${catalogueId}\n${proof}`);
          item.deltaTargetBytes += size;
          item.descriptorBytes += row.descriptorBytes;
          objects.set(key, row.descriptorBytes);
        }
      }
    }
    // Archives and orphaned descriptors outlive the selected team. Their sources
    // cannot contribute to this selection's estimated release.
    if (external) for (const row of rows.values()) {
      if (row.kind === 'delta' && (!owned.has(row.digest) || external.has(row.digest))) {
        content.visitDependencies(row.digest, row.size, row.seal, dep => {
          if (dep.kind !== 'git' || rows.get(dep.digest)?.kind !== 'delta') external.add(dep.digest);
        });
      }
    }
  });
}

export function previewWorkspaceCleanup(cwd: string, selection?: CleanupSelection): CleanupPreview {
  const { root, file } = controlLocation(cwd);
  const rootIdentity = directoryIdentity(root), info = stat(file);
  if (!info) return { root, rootIdentity, controlIdentity: '', workspaces: [], approvals: new Map(), estimatedBytes: 0, pendingCheckpoints: [] };
  using db = new Database(file, { readonly: true, strict: true });
  db.exec('PRAGMA busy_timeout=5000');
  const { items, candidates, pendingCheckpoints, external } = db.transaction(() => {
    const rows = workspaceRows(db);
    let native: Map<string, NativeInventory> | undefined, nativeError: string | undefined;
    try { native = checkpointInventory(root, rows.map(item => item.board)); }
    catch (error) { nativeError = `Cannot verify the checkpoint inventory: ${String(error)}`; }
    const items = rows.map(({ row, board }) => {
      const item = inspect(db, root, row, board, native?.get(board.workspace!.goalId));
      if (nativeError && board.workspace?.baselineId) {
        item.blockers.push(nativeError);
        if (item.state !== 'active') item.state = 'protected';
      }
      return item;
    });
    const candidates = items.filter(item => !selection || ('id' in selection ? item.id === selection.id :
      'closed' in selection ? item.board.closed : item.updatedAt !== undefined && item.updatedAt < selection.before));
    const pendingCheckpoints = has(db, 'goals') ? db.query<{ id: string }, []>(`SELECT json_extract(snapshot,'$.board.workspaceRemoved.goalId') AS id
      FROM goals WHERE json_type(snapshot,'$.board.workspaceRemoved.checkpoints')='array'`).all().map(row => row.id) : [];
    return { items, candidates, pendingCheckpoints, external: sharedRoots(db) };
  }).deferred();
  const selected = new Set(candidates.filter(item => !item.blockers.length && item.board.workspace!.nativeScope).map(item => item.id));
  measureContent(root, items, selection ? selected : new Set(), external);
  const retained = new Set(external);
  const keptPages = new Set<string>();
  const count = new Map<string, number>();
  const countPage = new Map<string, number>();
  for (const item of items) {
    for (const key of item.inventory.objects.keys()) {
      count.set(key, (count.get(key) ?? 0) + 1);
      if (!selected.has(item.id)) retained.add(key);
    }
    for (const key of item.inventory.pages.keys()) {
      countPage.set(key, (countPage.get(key) ?? 0) + 1);
      if (!selected.has(item.id)) keptPages.add(key);
    }
  }
  const deduplicate = emptyInventory();
  const approvals = new Map<string, string>();
  let checkpointBytes = 0;
  for (const item of candidates) {
    for (const [key, bytes] of item.inventory.objects) {
      if (external.has(key) || count.get(key)! > 1) item.sharedBytes += bytes;
      else item.privateBytes += bytes;
      if (selected.has(item.id) && !retained.has(key)) deduplicate.objects.set(key, bytes);
    }
    for (const [key, bytes] of item.inventory.pages) {
      if (countPage.get(key)! > 1) item.sharedBytes += bytes;
      else item.privateBytes += bytes;
      if (selected.has(item.id) && !keptPages.has(key)) deduplicate.pages.set(key, bytes);
    }
    if (!item.blockers.length) checkpointBytes += item.checkpointBytes;
    item.privateBytes += item.checkpointBytes;
    if (!item.blockers.length) approvals.set(item.id, item.stamp);
  }
  let estimatedBytes = 0;
  if (selection) {
    estimatedBytes = checkpointBytes;
    for (const size of deduplicate.objects.values()) estimatedBytes += size;
    for (const size of deduplicate.pages.values()) estimatedBytes += size;
  }
  const workspaces = candidates.map(({ stamp: _stamp, checkpoints: _checkpoints, inventory: _inventory, row: _row, board: _board, ...item }) => item);
  return { root, rootIdentity, controlIdentity: identity(info), workspaces, approvals, estimatedBytes, pendingCheckpoints };
}

function archive(board: Board, at: number, checkpoints: RetiredCheckpoint[]): Board {
  const ws = board.workspace!;
  const anchor = ws.repository && { root: ws.root, rootIdentity: ws.rootIdentity, repository: ws.repository };
  const historical = !ws.nativeScope ? {
    ...board, closed: true, workspace: { ...ws, epochDiscards: undefined },
    groups: board.groups?.map(group => ({ ...group, checkpointId: undefined, view: undefined })),
    preparations: undefined,
  } : undefined;
  const native = ws.baselineId ? { baseline: ws.baselineId, scope: ws.nativeScope,
    groups: (board.groups ?? []).map(group => group.groupId) } : undefined;
  return { goal: board.goal, projectGoal: board.projectGoal, closed: true, paused: false, decisions: [], tickets: [],
    supervision: board.supervision, teamDelivery: board.teamDelivery, delivery: board.delivery, freeze: board.freeze,
    workspaceRemoved: { goalId: ws.goalId, at, anchor, historical, native, gitProtection: ws.gitProtection,
      ...(checkpoints.length ? { checkpoints } : {}) } };
}

export function removeWorkspaces(preview: CleanupPreview, confirmed: ReadonlySet<string>, discard: ReadonlySet<string>): CleanupResult[] {
  if (!confirmed.size) return [];
  upgradeExistingControl(preview.root);
  const { root, file } = controlLocation(preview.root);
  using db = new Database(file, { readwrite: true, strict: true });
  db.exec('PRAGMA busy_timeout=5000');
  return preview.workspaces.map(previous => {
    const id = previous.id;
    if (!confirmed.has(id)) return { id, state: 'skipped', reason: previous.blockers.join(' ') || 'Cleanup or discard was not confirmed.' };
    if (previous.losses.length && !discard.has(id)) return { id, state: 'skipped', reason: 'Discard of undelivered work was not confirmed.' };
    try {
      const version = db.query<{ data_version: number }, []>('PRAGMA data_version');
      const observed = version.get()!.data_version;
      const actual = db.transaction(() => {
        const row = controlGoal(db, id);
        if (!row) return;
        const board = readControlBoard(row);
        const native = checkpointInventory(root, workspaceRows(db).map(item => item.board));
        return inspect(db, root, row, board, native.get(id));
      }).deferred();
      if (!actual) return { id, state: 'skipped', reason: 'The original workspace no longer exists.' };
      if (actual.blockers.length) return { id, state: 'skipped', reason: actual.blockers.join(' ') };
      measureContent(root, [actual], confirmed);
      if (actual.stamp !== preview.approvals.get(id)) return { id, state: 'skipped', reason: 'The workspace state or recovery data changed; preview again.' };
      const archived = JSON.stringify({ board: archive(actual.board, Date.now(), actual.checkpoints) });
      const result = db.transaction((): CleanupResult => {
        const database = stat(file);
        if (!database || identity(database) !== preview.controlIdentity || directoryIdentity(root) !== preview.rootIdentity) {
          return { id, state: 'skipped', reason: 'The project or control database identity changed; preview again.' };
        }
        // Hold the writer lock only for final identity checks and private-row retirement. A lease
        // acquired between verification and the lock changes data_version or the selected row.
        if (version.get()!.data_version !== observed || controlGoal(db, id)?.snapshot !== actual.row.snapshot) {
          return { id, state: 'skipped', reason: 'Workspace evidence changed before cleanup could exclude concurrent writers; preview again.' };
        }
        const ws = actual.board.workspace!;
        assertWorkspaceProviderStopped(root, ws.nativeScope);
        if (ws.baselineId) {
          const checkpoints = join(root, '.omp', 'conductor', 'checkpoints');
          for (const group of actual.board.groups ?? []) assertWorkspaceJournalStopped(root, ws.baselineId, nativeWorkspaceGroup(group.groupId, ws.nativeScope));
          for (const artifact of actual.checkpoints) {
            const info = stat(join(checkpoints, artifact.name));
            if (!info || workspaceArtifactStamp(info) !== artifact.stamp) {
              return { id, state: 'skipped', reason: 'A native checkpoint changed; preview again.' };
            }
          }
        }
        markGitProtectionRemoved(db, ws);
        rowScope(db, actual.board, (table, where, scope) => db.run(`DELETE FROM ${table} WHERE ${where}`, [scope]));
        db.run('UPDATE goals SET snapshot=? WHERE id=?', [archived, actual.row.id]);
        initializeWorkspaceSignals(db);
        noteWorkspaceSignal(db, { goalId: 'project-workspace-cleanup', runEpoch: 0 }, 'board');
        db.run('DELETE FROM workspace_signals WHERE goal_id=?', [id]);
        return { id, state: 'removed', logicalBytes: actual.logicalBytes - Buffer.byteLength(archived), pendingBytes: previous.privateBytes };
      }).immediate();
      if (result.state === 'removed') {
        announceWorkspaceCommit(file);
        if (actual.board.workspace!.gitProtection) {
          try { retireArchivedGitProtection(db, root, id); }
          catch (error) { result.reason = `Git baseline protection retirement pending: ${String(error)}`; }
        }
      }
      return result;
    } catch (error) { return { id, state: 'failed', reason: error instanceof Error ? error.message : String(error) }; }
  });
}
