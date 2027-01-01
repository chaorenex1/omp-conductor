import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { baselinePayloadPrefix } from '../baseline/baseline-capture.ts';
import { directoryMode } from '../baseline/baseline-files.ts';
import { eligibleChanges } from '../baseline/git-ignore.ts';
import { pathKey, relatedPaths, type FileDelta } from '../collaboration/contribution-replay.ts';
import type { MergeConflict } from '../collaboration/merge.ts';
import type { Board } from '../planning/model.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import { readVersionRefs } from '../storage/version-refs.ts';
import { ContributionError, normalizedPaths } from '../workspace/checkpoints.ts';
import { publicationIdentities } from './external-input.ts';
import { assertWorktreePublicationClear } from './publication-input.ts';
import { assertNoPendingPublication } from './publication-state.ts';
import { DiskProtectionError, inspectDisk, inspectPublicationDisk, protectDisk, type DiskItem, type DiskPrecondition,
  type DiskReceipt, type DiskWindow, type ProtectedWorktree, type PublicationDiskInspection } from './protected-disk.ts';
import { checkDeliveryDeltaProofs, conflictAt, deliveryBase, deliveryIdentityMatches, deliveryInspection, eligibleDeliverySelection, independentDeliveryPaths,
  initializeDeliveryImages, planDiskDelivery, readDeliveryCandidates, recordDeliveryImage, sameDiskImage, selectDelivery,
  type AcceptedImage, type DiskSelection, type PendingDeliveryFile } from './team-delivery-plan.ts';

export type TeamDeliveryResult = {
  id: string; opKey: string; teamId: string; revision: string;
  state: 'delivered' | 'no_change' | 'conflict' | 'partial' | 'recovery_required';
  written: string[]; accepted: string[]; remaining: string[]; conflicts: MergeConflict[]; reason?: string;
};
type TeamDeliverySummary = Omit<TeamDeliveryResult, 'written' | 'accepted' | 'remaining' | 'conflicts'> &
  Record<'written' | 'accepted' | 'remaining' | 'conflicts', number>;
type Pending = { id: string; runEpoch: number; state: 'applying' | 'recovery_required' | 'resume' };
declare module '../planning/model.ts' {
  interface Board {
    teamDelivery?: TeamDeliverySummary;
    teamDeliveryPending?: Pending;
  }
}

type DeliveryBaseline = ProtectedWorktree & { tree: string; origin: string; commitBased: boolean; localOverlay?: string };
type Window = Pick<DiskSelection, 'files' | 'accepted' | 'identities' | 'dependencies'> & { items: readonly DiskItem[] };
type Step = { position: number; precondition: DiskPrecondition; receipt: DiskReceipt | null };
type Journal = {
  id: string; opKey: string; teamId: string; revision: string; input: string; runEpoch: number;
  pending: PendingDeliveryFile[]; landed: AcceptedImage[]; written: string[]; conflicts: MergeConflict[];
  state: Pending['state'] | 'done'; reason?: string; window?: Window; deltaSeals?: Record<string, string>;
};
const journalTable = 'workspace_team_deliveries';
const stepTable = 'workspace_team_delivery_steps';
const baselineSource = `SELECT coalesce(p.payload,b.payload) AS payload
  FROM workspace_baselines b LEFT JOIN workspace_baseline_payloads p ON p.goal_id=b.goal_id
    AND b.payload='${baselinePayloadPrefix}' || p.id WHERE b.goal_id=?1`;

function initialize(db: Database): void {
  initializeDeliveryImages(db);
  db.exec(`CREATE TABLE IF NOT EXISTS ${journalTable} (
    goal_id TEXT NOT NULL, op_key TEXT NOT NULL, id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,op_key)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS team_deliveries_pending ON ${journalTable}(state) WHERE state<>'done';
  CREATE TABLE IF NOT EXISTS ${stepTable} (
    goal_id TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, precondition TEXT NOT NULL, receipt TEXT,
    PRIMARY KEY(goal_id,id,position)
  ) WITHOUT ROWID`);
}

function readJournal(db: Database, teamId: string, opKey: string): Journal | undefined {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_team_deliveries'").get()) return;
  const row = db.query<{ payload: string }, [string, string]>(`SELECT payload FROM ${journalTable} WHERE goal_id=? AND op_key=?`).get(teamId, opKey);
  return row ? JSON.parse(row.payload) as Journal : undefined;
}

function project(journal: Journal): TeamDeliveryResult {
  const { id, opKey, teamId, revision, state, written, landed, pending, conflicts, reason } = journal;
  const remaining = [...new Set([...pending.map(file => file.path), ...conflicts.flatMap(conflict => conflict.paths)])].sort();
  return { id, opKey, teamId, revision,
    state: state === 'recovery_required' || state === 'applying' ? 'recovery_required' : state === 'resume' ? 'partial' :
      conflicts.length ? landed.length ? 'partial' : 'conflict' : landed.length ? 'delivered' : 'no_change',
    written: [...written].sort(), accepted: landed.map(image => image.path).sort(), remaining, conflicts,
    ...(reason ? { reason } : state === 'applying' ? { reason: 'The original delivery is still applying or awaits stopped-epoch recovery.' } : {}) };
}

function save(board: Board, db: Database, journal: Journal): TeamDeliveryResult {
  db.run(`INSERT INTO ${journalTable} VALUES (?,?,?,?,?) ON CONFLICT(goal_id,op_key)
    DO UPDATE SET state=excluded.state,payload=excluded.payload`, [journal.teamId, journal.opKey, journal.id, journal.state, JSON.stringify(journal)]);
  const result = project(journal);
  const { written, accepted, remaining, conflicts, ...rest } = result;
  board.teamDelivery = { ...rest, written: written.length, accepted: accepted.length, remaining: remaining.length, conflicts: conflicts.length };
  if (journal.state === 'done') delete board.teamDeliveryPending;
  else board.teamDeliveryPending = { id: journal.id, runEpoch: journal.runEpoch, state: journal.state };
  return result;
}

export function readTeamDelivery(db: Database, teamId: string, opKey?: string): TeamDeliveryResult | undefined {
  if (opKey === undefined) {
    const latest = db.query<{ key: string | null }, [string]>(`SELECT json_extract(snapshot,'$.board.teamDelivery.opKey') AS key
      FROM goals WHERE json_extract(snapshot,'$.board.workspace.goalId')=?`).get(teamId);
    opKey = latest?.key ?? undefined;
  }
  const journal = opKey === undefined ? undefined : readJournal(db, teamId, opKey);
  return journal && project(journal);
}

export function teamDeliveryOutstanding(board: Board, db: Database): boolean {
  const ws = board.workspace;
  if (!ws?.baselineId || !ws.head) return false;
  // Ignore rules exclude a write, not the saved work from cleanup protection.
  return selectDelivery(db, { rootIdentity: ws.rootIdentity, tree: ws.baselineId }, ws.goalId,
    ws.legacyMainline ?? ws.baselineId, ws.head).entries.length > 0;
}

function deliveryBaseline(board: Board, db: Database): DeliveryBaseline {
  const ws = board.workspace;
  if (!ws?.baselineId || !ws.repository) throw new ContributionError('STALE_WORKSPACE', 'The worktree baseline is not fixed.');
  // Select only platform binding metadata; the original tree and physical
  // identities are fetched through their scoped indexes.
  const row = db.query<{ capability: string | null; version: number | null; overlay: string | null }, [string]>(`
    SELECT json_extract(payload,'$.worktreeCapabilities') AS capability,
      json_extract(payload,'$.gitBaseline.version') AS version,
      json_extract(payload,'$.gitBaseline.overlay.path') AS overlay FROM (${baselineSource})`).get(ws.goalId);
  const worktreeCapabilities = row?.capability ? JSON.parse(row.capability) as ProtectedWorktree['worktreeCapabilities'] : undefined;
  return { root: ws.root, rootIdentity: ws.rootIdentity, repository: ws.repository, tree: ws.baselineId,
    origin: ws.legacyMainline ?? ws.baselineId, commitBased: row?.version === 1, localOverlay: row?.overlay ?? undefined,
    diskIdentities: Object.create(null), worktreeCapabilities };
}

function steps(db: Database, journal: Journal): Step[] {
  return db.query<{ position: number; precondition: string; receipt: string | null }, [string, string]>(
    `SELECT position,precondition,receipt FROM ${stepTable} WHERE goal_id=? AND id=? ORDER BY position`)
    .all(journal.teamId, journal.id).map(({ position, precondition, receipt }) => ({
      position, precondition: JSON.parse(precondition) as DiskPrecondition, receipt: receipt ? JSON.parse(receipt) as DiskReceipt : null,
    }));
}

function requirePlan(board: Board, db: Database, lease: WorkspaceLease, key: string, id: string): Journal {
  const journal = readJournal(db, lease.goalId, key);
  if (!journal || journal.id !== id || board.teamDeliveryPending?.id !== id || journal.runEpoch !== lease.runEpoch) {
    throw new ContributionError('STALE_WORKSPACE', 'The admitted team delivery or its original epoch changed.');
  }
  return journal;
}

function recordImage(db: Database, teamId: string, image: AcceptedImage, disk?: DiskReceipt, original?: FileDelta) {
  const verified = disk ? { ...image, identity: disk.afterIdentity } : image;
  const prior = original?.before;
  const sameIdentity = !prior?.fileId || !image.team?.fileId || prior.fileId === image.team.fileId;
  recordDeliveryImage(db, teamId, verified, sameIdentity && disk?.operation === 'replace' ? disk.beforeIdentity : undefined);
  return verified;
}

function accept(db: Database, journal: Journal, images: readonly AcceptedImage[], receipts?: ReadonlyMap<string, DiskReceipt>) {
  const pending = new Map(journal.pending.map(file => [file.path, file]));
  for (const image of images) {
    const file = pending.get(image.path);
    if (!file) continue; // Read-only recovery can report a prefix again while the next item stays unclassified.
    const disk = receipts?.get(image.path);
    journal.landed.push(recordImage(db, journal.teamId, image, disk, file));
    if (disk) journal.written.push(image.path);
    pending.delete(image.path);
  }
  journal.pending = [...pending.values()];
}

function verifySteps(journal: Journal, records: readonly Step[]) {
  const receipts: DiskReceipt[] = [];
  let issued: Step | undefined;
  const created = new Map<string, string>();
  for (const [i, record] of records.entries()) {
    const item = journal.window?.items[i];
    if (!item || item.index !== i || record.position !== i || issued) {
      throw new ContributionError('RECOVERY_REQUIRED', 'Delivery issuance records do not match their protected write window.');
    }
    const receipt = record.receipt;
    if (!receipt) { issued = record; continue; }
    const parentIdentity = item.parentIdentity ?? created.get(item.parentPath);
    const { afterIdentity } = receipt;
    if (!parentIdentity || (afterIdentity === null) !== (item.operation === 'delete') ||
      !isDeepStrictEqual({ ...item, parentIdentity, afterIdentity }, receipt)) {
      throw new ContributionError('RECOVERY_REQUIRED', `The durable effect does not match the issued item at ${item.path}.`);
    }
    if (afterIdentity && item.operation === 'create') created.set(item.path, afterIdentity);
    receipts.push(receipt);
  }
  return { receipts, issued };
}

function acceptWindow(db: Database, journal: Journal, receipts: readonly DiskReceipt[]) {
  if (!journal.window || !receipts.length) return;
  const byPath = new Map(receipts.map(receipt => [receipt.path, receipt]));
  accept(db, journal, journal.window.accepted.filter(image => byPath.has(image.path)), byPath);
}

function finishWindow(db: Database, journal: Journal, receipts: readonly DiskReceipt[]) {
  const window = journal.window;
  if (!window) return;
  acceptWindow(db, journal, receipts);
  // A verified destination can already contain bytes carried from a move's source.
  // Its unissued source retirement must match both the captured bytes and the
  // captured physical identity, not the original team image or a replacement.
  const pending = new Map(journal.pending.map(file => [file.path, file]));
  const net = new Map(window.files.map(file => [file.path, file]));
  const items = new Map(window.items.map(item => [item.path, item]));
  const destinations = new Map(window.accepted.map(image => [image.path, image.team]));
  for (const receipt of receipts) {
    if (receipt.operation !== 'create') continue;
    const movedId = destinations.get(receipt.path)?.fileId;
    if (!movedId) continue;
    for (const path of window.dependencies[receipt.path] ?? []) {
      const file = pending.get(path);
      const physical = net.get(path);
      const item = items.get(path);
      if (file?.before?.fileId === movedId && !file.after && physical?.before && !physical.after &&
          item?.beforeIdentity && item.beforeFingerprint) {
        recordDeliveryImage(db, journal.teamId, {
          path, team: file.before, disk: physical.before, identity: item.beforeIdentity, retirement: true,
        });
      }
    }
  }
  db.run(`DELETE FROM ${stepTable} WHERE goal_id=? AND id=?`, [journal.teamId, journal.id]);
  delete journal.window;
}

function applyConflicts(journal: Journal, conflicts: readonly MergeConflict[]) {
  journal.conflicts.push(...conflicts);
  journal.pending = journal.pending.filter(file => !conflicts.some(conflict => conflict.paths.some(path => relatedPaths(path, file.path))));
}

function unresolvedEffects(db: Database, teamId: string) {
  const unresolved: { id: string; paths: string[] }[] = [];
  for (const { payload } of db.query<{ payload: string }, [string]>(`SELECT payload FROM ${journalTable}
    WHERE state<>'done' AND state<>'resume' AND goal_id<>?`).iterate(teamId)) {
    const other = JSON.parse(payload) as Journal;
    const issued = db.query<{ position: number }, [string, string]>(
      `SELECT position FROM ${stepTable} WHERE goal_id=? AND id=? AND receipt IS NULL`).get(other.teamId, other.id);
    const item = issued && other.window?.items[issued.position];
    if (item) unresolved.push({ id: other.id, paths: other.window?.dependencies[item.path] ?? [item.path] });
  }
  return unresolved;
}

async function executeDelivery(store: WorkspaceStore, lease: WorkspaceLease, baseline: DeliveryBaseline, journal: Journal,
  signal?: AbortSignal): Promise<TeamDeliveryResult> {
  const update = <T>(change: (board: Board, db: Database, current: Journal) => T) => store.mutate((board, db) =>
    change(board, db, requirePlan(board, db, lease, journal.opKey, journal.id)), lease);
  const activity = () => { signal?.throwIfAborted(); store.assertProduction(lease); };
  const retryDeadline = Date.now() + 2_000;
  let staleAttempts = 0;
  for (;;) {
    let disk: DiskWindow | undefined;
    try {
      activity();
      // Do not mistake a cooperating writer's exclusive handles or temporary
      // namespace for real inputs. Release this mutex before acquiring the
      // write window, which checks the now-sampled identities and contents.
      const sampleWindow = inspectPublicationDisk(baseline, [], []);
      let sampled: DiskSelection;
      let freshRules: Map<string, FileDelta> | undefined;
      let blocked: string | undefined;
      try {
        assertWorktreePublicationClear(baseline);
        const { eligible, raw, prior, identities } = store.read((board, db) => {
          const unresolved = unresolvedEffects(db, lease.goalId);
          const eligible = !unresolved.length ? journal.pending : independentDeliveryPaths(journal.pending, file => {
            const overlap = unresolved.find(operation => operation.paths.some(path => relatedPaths(path, file.path)));
            if (overlap) blocked = `Reconcile overlapping delivery ${overlap.id} before continuing the remaining paths.`;
            return !!overlap;
          });
          const { raw, prior, scope } = deliveryBase(db, baseline, lease.goalId, baseline.origin, eligible.map(file => file.path));
          const identities: Record<string, string | null> = Object.create(null);
          if (!baseline.commitBased && scope.size) {
            const rows = db.query<{ path: string; identity: string | null }, [string, string]>(`
              SELECT path.value AS path,json_extract(b.payload,'$.diskIdentities.' || json_quote(path.value)) AS identity
              FROM (${baselineSource}) b,json_each(?2) path`);
            for (const { path, identity } of rows.iterate(lease.goalId, JSON.stringify([...scope]))) identities[path] = identity;
            if (board.workspace!.legacyMainline) Object.assign(identities, publicationIdentities(db, board, eligible));
          }
          return { eligible, raw, prior, identities };
        }, lease);
        // Resuming an original key does not grant permission to write a path
        // newly excluded by the live rules. Filter linked changes together.
        const live = eligibleChanges(eligible, () => undefined, baseline.repository, new Set(prior.keys()));
        if (live.length !== eligible.length) {
          const allowed = new Set(live);
          const excluded = new Set(eligible.filter(file => !allowed.has(file)).map(file => file.path));
          update((board, db, current) => {
            current.pending = current.pending.filter(file => !excluded.has(file.path));
            save(board, db, current);
          });
        }
        for (const file of live) {
          if (!file.before && file.after && !prior.has(pathKey(file.path))) {
            (freshRules ??= new Map()).set(file.path, file);
          }
        }
        sampled = await planDiskDelivery(baseline, live, raw, prior, identities,
          (path, previous, actual) => store.read((_board, db) => deliveryIdentityMatches(db, path, previous, actual), lease), {
            seals: journal.deltaSeals,
            assertAuthority: activity,
            record(proofs) {
              update((board, db, current) => {
                const seals = current.deltaSeals ??= {};
                for (const { digest, seal } of proofs) {
                  if (seals[digest] !== undefined && seals[digest] !== seal) throw new Error(`Delivery content delta changed: ${digest}`);
                  seals[digest] = seal;
                }
                save(board, db, current);
              });
            },
          }, signal);
      } finally { sampleWindow.close(); }
      const assertLiveRules = (path: string) => {
        const addition = freshRules?.get(path);
        if (!addition) return;
        const paths = [addition];
        if (addition.after!.mode === directoryMode) {
          for (const child of sampled.dependencies[path] ?? []) {
            const file = freshRules!.get(child);
            if (file && pathKey(child).startsWith(`${pathKey(path)}/`)) paths.push(file);
          }
        }
        if (!eligibleChanges(paths, () => undefined, baseline.repository).includes(addition)) {
          throw new DiskProtectionError('STALE', `The original worktree rules now exclude ${path}.`);
        }
      };
      update((board, db, current) => {
        applyConflicts(current, sampled.conflicts);
        save(board, db, current);
      });
      if (sampled.identical.length) {
        const accepted = new Map(sampled.accepted.map(image => [image.path, image]));
        const inspection = await inspectDisk(baseline, deliveryInspection(sampled.identical, sampled.identities), { identities: sampled.identities });
        try {
          activity();
          assertWorktreePublicationClear(baseline);
          inspection.verify();
          checkDeliveryDeltaProofs(baseline.root, sampled.deltaProofs, signal);
          const matches = sampled.identical.map(file => {
            assertLiveRules(file.path);
            const expected = accepted.get(file.path)!;
            const seen = inspection.entries.get(file.path);
            if (!seen || seen.identity !== expected.identity || !sameDiskImage(seen.entry, expected.disk)) {
              throw new DiskProtectionError('STALE', `The already-present result changed: ${file.path}`);
            }
            return expected;
          });
          update((board, db, current) => {
            assertDeliveryOpen(board);
            for (const other of unresolvedEffects(db, current.teamId)) if (matches.some(image =>
              other.paths.some(path => relatedPaths(path, image.path)))) {
              throw new DiskProtectionError('STALE', `Overlapping delivery ${other.id} changed before acceptance.`);
            }
            accept(db, current, matches);
            save(board, db, current);
          });
        } finally { await inspection.close(); }
      }
      if (sampled.files.length) {
        disk = await protectDisk(baseline, sampled.files, { identities: sampled.identities, createBeforeDelete: true,
          deltaProofs: sampled.deltaProofs });
        activity();
        assertWorktreePublicationClear(baseline);
        const written = new Set(sampled.files.map(file => file.path));
        update((board, db, current) => {
          for (const other of unresolvedEffects(db, current.teamId)) if (sampled.files.some(file =>
            other.paths.some(path => relatedPaths(path, file.path)))) {
            throw new DiskProtectionError('STALE', `Overlapping delivery ${other.id} changed before writing.`);
          }
          current.window = { files: sampled.files, items: disk!.items, accepted: sampled.accepted.filter(image => written.has(image.path)),
            identities: sampled.identities, dependencies: sampled.dependencies };
          save(board, db, current);
        });
        const planned = new Map(journal.pending.map(file => [file.path, file]));
        const images = new Map(sampled.accepted.map(image => [image.path, image]));
        const effect = (write: (board: Board, db: Database) => void) => store.mutate((board, db) => {
          const reservation = board.teamDeliveryPending;
          if (reservation?.id !== journal.id || reservation.runEpoch !== lease.runEpoch || reservation.state !== 'applying') {
            throw new ContributionError('STALE_WORKSPACE', 'The protected team delivery reservation changed.');
          }
          write(board, db);
        }, lease);
        for (const item of disk.items) {
          await disk.apply(item.index,
            receipt => effect((_board, db) => {
              if (db.run(`UPDATE ${stepTable} SET receipt=? WHERE goal_id=? AND id=? AND position=? AND receipt IS NULL`,
                [JSON.stringify(receipt), journal.teamId, journal.id, item.index]).changes !== 1) {
                throw new ContributionError('RECOVERY_REQUIRED', 'The durable delivery issuance record disappeared.');
              }
              // Publish physical continuity together with the witness so a
              // second team can still recognize this identity after a crash.
              recordImage(db, journal.teamId, images.get(item.path)!, receipt, planned.get(item.path));
            }),
            precondition => {
              // Source validation and staging have completed. The saved rule
              // result belongs to this revision; real ignore rules may have changed.
              activity();
              assertWorktreePublicationClear(baseline);
              assertLiveRules(item.path);
              effect((board, db) => {
                assertDeliveryOpen(board);
                db.run(`INSERT INTO ${stepTable} VALUES (?,?,?,?,NULL)`, [journal.teamId, journal.id, item.index, JSON.stringify(precondition)]);
              });
            }, { signal, confirmWriters: async () => activity() });
        }
        disk.verify();
      }
      return update((board, db, current) => {
        finishWindow(db, current, verifySteps(current, steps(db, current)).receipts);
        current.state = current.pending.length ? 'resume' : 'done';
        if (current.pending.length && blocked) current.reason = blocked;
        return save(board, db, current);
      });
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error);
      const uncertain = update((board, db, current) => {
        const { receipts, issued } = verifySteps(current, steps(db, current));
        if (issued) {
          acceptWindow(db, current, receipts);
          current.state = 'recovery_required';
          current.reason = failure;
          return save(board, db, current);
        }
        finishWindow(db, current, receipts);
        return undefined;
      });
      if (uncertain) return uncertain;
      if (disk) { await disk.close(); disk = undefined; }
      const stale = error instanceof DiskProtectionError && (error.code === 'STALE' || error.code === 'PROTECTION_LOST' &&
        error.cause instanceof DiskProtectionError && error.cause.code === 'STALE');
      const busy = error instanceof DiskProtectionError && error.code === 'BUSY';
      if (!signal?.aborted && (stale && ++staleAttempts <= 3 || busy && Date.now() < retryDeadline)) {
        if (busy) await Bun.sleep(20);
        journal = store.read((board, db) => requirePlan(board, db, lease, journal.opKey, journal.id), lease);
        continue;
      }
      return update((board, db, current) => {
        current.reason = failure;
        if (error instanceof DiskProtectionError && error.code === 'UNSUPPORTED') {
          applyConflicts(current, current.pending.map(file => conflictAt(file, failure)));
        }
        current.state = current.pending.length ? 'resume' : 'done';
        return save(board, db, current);
      });
    } finally { await disk?.close(); }
  }
}

function assertDeliveryOpen(board: Board) {
  if (board.paused || board.control && board.control.mode !== 'running') {
    throw new ContributionError('WORK_CANCELLED', 'This team is paused or stopped.');
  }
}

function deliveryRequest(board: Board, db: Database, teamId: string, opKey: string, input: string): Journal | undefined {
  const prior = readJournal(db, teamId, opKey);
  if (prior && prior.input !== input) throw new ContributionError('KEY_REUSED', 'The delivery key has a different path selection.');
  if (!prior || prior.state === 'resume') {
    assertNoPendingPublication(board);
    if (board.teamDeliveryPending && board.teamDeliveryPending.id !== prior?.id) {
      throw new ContributionError('RECOVERY_REQUIRED', 'Finish or reconcile the original team delivery before starting another.');
    }
    assertDeliveryOpen(board);
  }
  return prior;
}

/** Only an explicit coordinator request can start or continue a physical write. */
export async function deliverTeam(store: WorkspaceStore, lease: WorkspaceLease, paths: string[] | undefined, opKey: string,
  signal?: AbortSignal): Promise<TeamDeliveryResult> {
  signal?.throwIfAborted();
  if (!opKey.trim()) throw new ContributionError('INVALID_OPERATION', 'A team delivery requires a nonempty operation key.');
  const selection = paths?.length ? normalizedPaths(paths) : paths;
  const input = JSON.stringify(selection ?? null);
  store.assertProduction(lease);
  const { baseline, replay, prepared } = store.read((board, db) => {
    const baseline = deliveryBaseline(board, db);
    const prior = deliveryRequest(board, db, lease.goalId, opKey, input);
    if (prior) return { baseline, replay: prior.state === 'resume' ? undefined : project(prior) };
    const revision = readVersionRefs(db, board).shared.revision;
    const candidates = readDeliveryCandidates(db, baseline, lease.goalId, baseline.origin, revision, selection);
    return { baseline, prepared: { revision, candidates, deliveryId: board.teamDelivery?.id } };
  }, lease);
  if (replay) return replay;
  // Resolve immutable rule objects and query the real worktree outside the
  // control transaction. Resumes use the original pending set and receipts.
  const scoped = prepared && eligibleDeliverySelection(baseline, prepared.candidates, selection);
  signal?.throwIfAborted();
  const admission = store.mutate((board, db) => {
    let journal = deliveryRequest(board, db, lease.goalId, opKey, input);
    if (journal && journal.state !== 'resume') return { replay: project(journal) };
    if (!journal) {
      if (!prepared || !scoped || prepared.revision !== readVersionRefs(db, board).shared.revision ||
          prepared.deliveryId !== board.teamDelivery?.id) {
        throw new ContributionError('STALE_WORKSPACE', 'The saved revision or accepted delivery images changed before admission.');
      }
      journal = { id: crypto.randomUUID(), opKey, teamId: lease.goalId, revision: prepared.revision, input, runEpoch: lease.runEpoch,
        pending: scoped.entries, landed: [], written: [], conflicts: [], state: 'applying' };
      applyConflicts(journal, scoped.conflicts);
    }
    initialize(db);
    journal.state = journal.pending.length ? 'applying' : 'done';
    journal.runEpoch = lease.runEpoch;
    delete journal.reason;
    const result = save(board, db, journal);
    return journal.state === 'done' ? { replay: result } : { journal };
  }, lease);
  return 'replay' in admission ? admission.replay! : executeDelivery(store, lease, baseline, admission.journal, signal);
}

/** Stopped-epoch recovery only classifies the already issued effects. It never writes project files. */
export async function reconcileTeamDelivery(store: WorkspaceStore, lease: WorkspaceLease): Promise<TeamDeliveryResult | undefined> {
  store.assertRecoveryLease(lease);
  const saved = store.read((board, db) => {
    const key = board.teamDelivery?.opKey;
    const pending = board.teamDeliveryPending;
    if (!pending || pending.state === 'resume' || key === undefined) return;
    const journal = requirePlan(board, db, lease, key, pending.id);
    return { journal, records: steps(db, journal) };
  }, lease);
  if (!saved) return;
  const { journal, records } = saved;
  const { receipts: known, issued: uncertain } = verifySteps(journal, records);
  const window = journal.window;
  const update = (reason?: string) => store.mutate((board, db) => {
    store.assertRecoveryLease(lease);
    const current = requirePlan(board, db, lease, journal.opKey, journal.id);
    if (reason) {
      acceptWindow(db, current, known);
      current.state = 'recovery_required';
      current.reason = reason;
    } else {
      finishWindow(db, current, known);
      current.state = current.pending.length ? 'resume' : 'done';
      if (current.state === 'resume') current.reason = 'Retry this same delivery key explicitly to continue the remaining paths.';
      else delete current.reason;
    }
    return save(board, db, current);
  }, lease, { publicationRecovery: true });
  if (!uncertain) return update();
  const item = window?.items[uncertain.position];
  if (!window || !item) return update('An issued delivery path has no matching durable window.');
  const baseline = store.read(deliveryBaseline, lease);
  const identities = { ...window.identities };
  for (const receipt of known) identities[receipt.path] = receipt.afterIdentity;
  let disk: PublicationDiskInspection | undefined;
  try {
    disk = inspectPublicationDisk(baseline, window.files, window.items, { identities });
    const row = disk.observations[item.index];
    if (!row || row.issue) return update(row?.issue ?? `Missing disk observation for ${item.path}.`);
    const createdParent = known.find(receipt => receipt.path === item.parentPath);
    const parentIdentity = item.parentIdentity ?? createdParent?.afterIdentity ?? null;
    if (!row.parentIdentity || row.parentIdentity !== parentIdentity) return update(`The original parent is not proven for ${item.path}.`);
    const retired = item.operation === 'delete' && !row.live && row.temporary?.identity === item.beforeIdentity &&
      row.temporary?.fingerprint === item.beforeFingerprint;
    const notStarted = !row.temporary && (row.live?.stamp ?? null) === uncertain.precondition.beforeStamp &&
      (row.live?.fingerprint ?? null) === item.beforeFingerprint && (row.live?.identity ?? null) === item.beforeIdentity &&
      row.parentStamp === uncertain.precondition.parentStamp;
    if (!retired && !notStarted) return update(`The issued effect for ${item.path} cannot be proven. No pending paths were written during recovery.`);
    disk.verify();
    if (retired) known.push({ ...item, parentIdentity, afterIdentity: null });
    return update();
  } catch (error) {
    if (!(error instanceof DiskProtectionError)) throw error;
    return update(error.message);
  } finally { disk?.close(); }
}
