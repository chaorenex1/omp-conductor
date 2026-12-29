import type { Database } from 'bun:sqlite';
import { checkPath, digest, isControl } from '../baseline/baseline-git.ts';
import { fragmentHistory, getCall, ledgerTransaction, workspaceSaves } from '../workspace/checkpoints.ts';
import { pathKey, type FileDelta, type Fragment, type Span, type TreeEntry } from './contribution-replay.ts';
import type { MergeConflict, MergeContributor } from './merge.ts';
import type { Assignment, Board } from '../planning/model.ts';
import { requireActiveAttempt, teamMemberName, type SharedAssignment } from '../planning/plan.ts';
import type { Publication } from '../publication/publication-state.ts';
import { externalInputAt, externalInputsForFragment } from '../storage/input-history.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

type Kind = 'saved' | 'reverted' | 'published' | 'external' | 'pending' | 'synced' | 'conflict' | 'stale-write' |
  'ready' | 'outdated' | 'blocked';
type Side = MergeContributor['side'];
type Reference = Pick<TreeEntry, 'object' | 'path' | 'mode' | 'size' | 'fileId' | 'revision'>;

type Source = {
  groupId: string; executionId: string; attemptId: string; member: string;
  revision: string; origin: 'draft' | 'published' | 'recovered'; changeId: string; side?: Side;
  fragmentRevision: number; seq: number; paths?: string[];
};
export type FileConflict = SyncInput & {
  operation: 'save' | 'publication' | 'sync'; kind: MergeConflict['kind']; paths: string[];
  fileId?: string; spans?: Span[]; coordinates?: MergeConflict['coordinates']; realInput?: MergeConflict['realInput'];
  baseRef?: Reference | null; oursRef?: Reference | null; theirsRef?: Reference | null;
  contributors: Source[]; relation?: 'within-group' | 'cross-group'; external?: true; externalRevisions?: string[]; reason: string;
};
export type ChangeNotice = {
  seq: number; eventId: string; kind: Kind; groupId: string; sourceGroup?: string; paths: string[];
  summary: string; baseRev?: string; targetRev?: string; workRev?: number; callId?: string; batchId?: string;
  contributors?: Source[]; diff?: FileDelta[]; conflict?: FileConflict;
  earlier?: string[]; wakeOn?: string | number;
  ranges?: { path: string; spans?: Span[] }[];
};
type Notice = Omit<ChangeNotice, 'seq' | 'eventId'>;
type Draft = { groupId: string; baseRev: string; workRev: number; paths: string[]; fragment: Fragment; save: string };
type EventRow = { seq: number; event_id: string; payload: string; call_id: string | null };

const distinct = <T>(items: Iterable<T>) => [...new Set(items)];
const eventId = (...items: unknown[]) => digest(JSON.stringify(items));

function safePath(path: string): boolean {
  if (isControl(path)) return false;
  try { checkPath(path); return true; } catch { return false; }
}
const publicPaths = (paths: readonly string[]) => distinct(paths.filter(safePath)).sort();
const filePaths = (files: readonly FileDelta[]) => publicPaths(files.flatMap(({ path, before, after }) =>
  [path, ...(before ? [before.path] : []), ...(after ? [after.path] : [])]));
const fileIds = (files: readonly FileDelta[]) => distinct(files.flatMap(file =>
  [file.before?.fileId, file.after?.fileId].filter((id): id is string => Boolean(id))));
const matchPath = (a: string, b: string) => pathKey(a) === pathKey(b);
const hasPath = (paths: readonly string[], path: string) => paths.some(proven => matchPath(path, proven));

function schema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_collab_events (
    seq INTEGER PRIMARY KEY, goal_id TEXT NOT NULL, event_id TEXT NOT NULL, group_id TEXT NOT NULL,
    ticket_id TEXT NOT NULL, origin INTEGER NOT NULL, kind TEXT NOT NULL, dispute_id TEXT,
    actor_id TEXT, call_id TEXT, payload TEXT NOT NULL,
    UNIQUE(goal_id,event_id,group_id,ticket_id)
  );
  CREATE INDEX IF NOT EXISTS workspace_collab_origin ON workspace_collab_events(goal_id,origin,seq);
  CREATE INDEX IF NOT EXISTS workspace_collab_calls ON workspace_collab_events(goal_id,actor_id,call_id,seq);
  CREATE INDEX IF NOT EXISTS workspace_collab_event_kind ON workspace_collab_events(goal_id,group_id,kind,seq);
  CREATE TABLE IF NOT EXISTS workspace_collab_save_cursor (goal_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS workspace_collab_drafts (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, change_id TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,group_id,change_id)
  );
  CREATE TABLE IF NOT EXISTS workspace_collab_draft_keys (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, change_id TEXT NOT NULL, path_key TEXT NOT NULL, file_id TEXT NOT NULL,
    PRIMARY KEY(goal_id,group_id,change_id,path_key,file_id),
    FOREIGN KEY(goal_id,group_id,change_id) REFERENCES workspace_collab_drafts ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS workspace_collab_draft_path ON workspace_collab_draft_keys(goal_id,path_key);
  CREATE INDEX IF NOT EXISTS workspace_collab_draft_file ON workspace_collab_draft_keys(goal_id,file_id);`);
}

function exists(db: Database) {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_collab_events'").get() !== null;
}

function notice(row: EventRow, localCall = false): ChangeNotice {
  const result = JSON.parse(row.payload) as Notice;
  return { ...result, seq: row.seq, eventId: row.event_id, ...(localCall && row.call_id ? { callId: row.call_id } : {}) };
}

function displayNotice(row: EventRow, localCall = false): ChangeNotice {
  const result = notice(row, localCall);
  const display = (source: Source) => { source.member = teamMemberName(source.member); };
  result.contributors?.forEach(display);
  result.conflict?.contributors.forEach(display);
  return result;
}

function foldNotices(rows: ChangeNotice[]): ChangeNotice[] {
  const items: ChangeNotice[] = [];
  const positions = new Map<string, number>();
  for (const item of rows) {
    // Keep actual comparisons and reversions independently visible.
    if (item.kind !== 'saved') {
      items.push(item);
      positions.clear();
      continue;
    }
    const author = item.contributors?.[0];
    if (!author || !item.paths.length) { items.push(item); continue; }
    const key = JSON.stringify([item.groupId, author.attemptId, item.paths]);
    const previous = positions.get(key);
    if (previous !== undefined) {
      const earlier = items[previous]!;
      item.earlier = [...(earlier.earlier ?? []), earlier.eventId];
      items[previous] = item;
    } else {
      positions.set(key, items.length);
      items.push(item);
    }
  }
  return items.sort((a, b) => a.seq - b.seq);
}

function emit(db: Database, goal: string, id: string, payload: Notice, options: { actor?: string | null; call?: string } = {}): void {
  db.run(`INSERT INTO workspace_collab_events(goal_id,event_id,group_id,ticket_id,origin,kind,actor_id,call_id,payload)
    VALUES (?,?,?,'',1,?,?,?,?) ON CONFLICT(goal_id,event_id,group_id,ticket_id) DO NOTHING`,
  [goal, id, payload.groupId, payload.kind, options.actor ?? null, options.call ?? null, JSON.stringify(payload)]);
}

function author(value: Pick<Fragment, 'id' | 'ticketId' | 'attemptId' | 'member' | 'revision' | 'seq'>,
  groupId: string, revision: string, origin: Source['origin'], side?: Side): Source | undefined {
  if (!value.ticketId || !value.attemptId || !value.member) return;
  return { groupId, executionId: value.ticketId, attemptId: value.attemptId, member: value.member,
    revision, origin, changeId: value.id, fragmentRevision: value.revision, seq: value.seq, side };
}

function drafts(db: Database, goal: string, group: string, paths: string[], ids: string[]): Draft[] {
  const hits = new Map<string, Draft>();
  const inspect = (column: 'path_key' | 'file_id', keys: string[]) => {
    if (!keys.length) return;
    const matcher = db.query<{ payload: string; group_id: string; change_id: string }, [string, string, string]>(`
      SELECT d.payload,d.group_id,d.change_id FROM workspace_collab_drafts d JOIN workspace_collab_draft_keys k
        USING(goal_id,group_id,change_id)
      WHERE k.goal_id=? AND k.group_id=? AND k.${column}=?`);
    for (const value of keys) for (const row of matcher.all(goal, group, value)) {
      const key = `${row.group_id}/${row.change_id}`;
      if (!hits.has(key)) hits.set(key, JSON.parse(row.payload) as Draft);
    }
  };
  inspect('path_key', paths.map(pathKey));
  inspect('file_id', ids);
  return [...hits.values()];
}

function removeDraft(db: Database, goal: string, group: string, id: string) {
  db.run('DELETE FROM workspace_collab_draft_keys WHERE goal_id=? AND group_id=? AND change_id=?', [goal, group, id]);
  db.run('DELETE FROM workspace_collab_drafts WHERE goal_id=? AND group_id=? AND change_id=?', [goal, group, id]);
}

function indexDraft(db: Database, goal: string, draft: Draft) {
  if (!draft.paths.length || draft.fragment.status === 'unauthorized' || draft.fragment.status === 'unknown') return;
  const { groupId, fragment } = draft;
  db.run('INSERT INTO workspace_collab_drafts VALUES (?,?,?,?)', [goal, groupId, fragment.id, JSON.stringify(draft)]);
  const insert = db.query('INSERT OR IGNORE INTO workspace_collab_draft_keys VALUES (?,?,?,?,?)');
  for (const path of draft.paths) insert.run(goal, groupId, fragment.id, pathKey(path), '');
  for (const file of fragment.files) if (filePaths([file]).length) {
    for (const id of fileIds([file])) insert.run(goal, groupId, fragment.id, '', id);
  }
}

function refreshDrafts(board: Board, db: Database, groupId: string) {
  const goal = board.workspace!.goalId;
  const previous = new Map(db.query<{ change_id: string; payload: string }, [string, string]>(`SELECT change_id,payload
    FROM workspace_collab_drafts WHERE goal_id=? AND group_id=?`).all(goal, groupId)
    .map(row => [row.change_id, (JSON.parse(row.payload) as Draft).save]));
  db.run('DELETE FROM workspace_collab_draft_keys WHERE goal_id=? AND group_id=?', [goal, groupId]);
  db.run('DELETE FROM workspace_collab_drafts WHERE goal_id=? AND group_id=?', [goal, groupId]);
  const tx = ledgerTransaction(board, db, groupId);
  for (const fragment of fragmentHistory(tx)) {
    const draft = { groupId, baseRev: tx.group.head, workRev: tx.group.workRev, fragment,
      paths: filePaths(fragment.files), save: previous.get(fragment.id) ?? eventId('draft', groupId, fragment.id) };
    if (!revertDraft(db, goal, draft).length) indexDraft(db, goal, draft);
  }
}

function equality(a: TreeEntry | null, b: TreeEntry | null) {
  return a === null || b === null ? a === b : a.fileId === b.fileId && a.object === b.object && a.mode === b.mode && matchPath(a.path, b.path);
}

function revertDraft(db: Database, goal: string, draft: Draft): string[] {
  const { fragment, paths, groupId } = draft;
  if (fragment.files.length !== 1 || paths.length !== 1) return [];
  const current = fragment.files[0]!;
  const id = current.before?.fileId ?? current.after?.fileId;
  if (!id || (current.before && current.after && current.before.fileId !== current.after.fileId)) return [];
  const previous = drafts(db, goal, groupId, paths, [id])
    .filter(prior => prior.fragment.files.some(file => matchPath(file.path, current.path)))
    .sort((a, b) => b.fragment.seq - a.fragment.seq);
  let expected = current.before;
  const chain: Draft[] = [];
  // Follow only consecutive verified objects of the same generation. A move or multi-file
  // change must keep its full provenance and cannot be retired by a single matching value.
  for (const prior of previous) {
    const file = prior.fragment.files[0];
    if (prior.fragment.files.length !== 1 || !file || !equality(file.after, expected) ||
      (file.before && file.before.fileId !== id) || (file.after && file.after.fileId !== id)) break;
    chain.push(prior);
    if (equality(current.after, file.before)) {
      for (const step of chain) removeDraft(db, goal, groupId, step.fragment.id);
      return chain.map(step => step.save);
    }
    expected = file.before;
  }
  return [];
}

function recordSave(board: Board, db: Database, draft: Draft) {
  const goal = board.workspace!.goalId;
  const { fragment, paths, groupId, baseRev, workRev } = draft;
  const reverted = revertDraft(db, goal, draft);
  const source = author(fragment, groupId, String(workRev), 'draft');
  const kind = reverted.length ? 'reverted' : 'saved';
  emit(db, goal, draft.save, { kind, groupId, sourceGroup: groupId, paths, baseRev, workRev,
    summary: reverted.length ? 'Saved changes restore the prior file version.' :
      fragment.status === 'unknown' ? 'A mounted change has no verified author.' : 'A shared branch change was saved.',
    contributors: source ? [source] : [], diff: fragment.files.filter(file => filePaths([file]).length &&
      [file.path, file.before?.path, file.after?.path].every(path => path === undefined || safePath(path))),
    ...(reverted.length ? { earlier: reverted } : {}) }, { actor: fragment.attemptId, call: fragment.callId });
  if (reverted.length) return;
  indexDraft(db, goal, draft);
}

/** Called after the verified cancellation switch and draft-ledger update, in the same transaction. */
export function retireCollaborationDrafts(board: Board, db: Database, input: {
  groupId: string; changeIds: readonly string[]; key: string; targetRev: string; summary: string;
}): void {
  if (!board.workspace || !input.changeIds.length) return;
  recordSaves(board, db);
  const { groupId, key, targetRev, summary } = input;
  refreshDrafts(board, db, groupId);
  recordCollaborationInput(board, db, { kind: 'outdated', groupId, key, targetRev, summary });
}

/** Flush the ledger's authoritative save outbox within the checkpoint transaction. */
export function recordSaves(board: Board, db: Database): void {
  if (!board.workspace) return;
  schema(db);
  const goal = board.workspace!.goalId;
  let cursor = db.query<{ seq: number }, [string]>('SELECT seq FROM workspace_collab_save_cursor WHERE goal_id=?').get(goal)?.seq ?? 0;
  for (;;) {
    const page = workspaceSaves(db, goal, cursor);
    if (!page.length) return;
    for (const { seq, groupId, head, workRev, fragments } of page) for (const fragment of fragments) {
      recordSave(board, db, { groupId, baseRev: head, workRev, fragment, paths: filePaths(fragment.files),
        save: eventId('saved', seq, fragment.id) });
    }
    cursor = page.at(-1)!.seq;
    db.run(`INSERT INTO workspace_collab_save_cursor VALUES (?,?) ON CONFLICT(goal_id) DO UPDATE SET seq=excluded.seq`, [goal, cursor]);
    if (page.length < 128) return;
  }
}

export function recordPublication(board: Board, db: Database, publication: Publication): void {
  if (!board.workspace) return;
  const { sourceGroup, previousRev, publishedRev, batchId, fragments, files } = publication;
  recordSaves(board, db);
  if (fragments.length || files.length) refreshDrafts(board, db, sourceGroup);
  if (!files.length) return;
  const paths = publicPaths(publication.paths);
  const visible = files.filter(file => [file.path, file.before?.path, file.after?.path].every(path => path === undefined || safePath(path)));
  const ids = new Set(fileIds(visible));
  const contributors = fragments.flatMap(fragment => {
    if (!filePaths(fragment.files).some(path => hasPath(paths, path)) && !fileIds(fragment.files).some(id => ids.has(id))) return [];
    const source = author(fragment, sourceGroup, publishedRev, 'published');
    return source ? [source] : [];
  });
  emit(db, board.workspace.goalId, eventId('published', batchId), { kind: 'published', sourceGroup, groupId: sourceGroup,
    summary: 'A verified change batch was published.', paths, baseRev: previousRev, targetRev: publishedRev, batchId, contributors,
    ranges: visible.map(({ path, spans }) => ({ path, spans })), diff: visible });
}

export type SyncInput = { groupId: string; baseRev: string; targetRev: string; workRev: number };
type ConflictInput = SyncInput & { operation: FileConflict['operation']; conflicts: readonly MergeConflict[];
  attempt?: Assignment; callId?: string; external?: boolean };

function comparison(board: Board, db: Database, input: ConflictInput, conflict: MergeConflict): FileConflict {
  const { groupId, baseRev, targetRev, workRev, operation } = input;
  const contributors: Source[] = [];
  const externalRevisions = new Set<string>();
  let unidentifiedIncoming = false;
  for (const row of conflict.contributors) {
    let source: Source | undefined;
    // A merge trace identifies an operation, not proof that it was shared.
    const matches = (fragment: Fragment) => fragment.id === row.changeId && fragment.attemptId === row.attemptId &&
      fragment.ticketId === row.ticketId && fragment.member === row.member && fragment.specRev === row.specRev &&
      fragment.seq === row.seq && fragment.callId === row.callId;
    const exact = (fragment: Fragment) => matches(fragment) && fragment.revision === row.revision;
    if (row.side === 'ours') {
      source = author(row, groupId, String(workRev), 'draft', row.side);
    } else {
      const published = board.publications?.find(batch => batch.fragments.some(exact));
      if (published) {
        source = author(published.fragments.find(exact)!, published.sourceGroup, published.publishedRev, 'published', row.side);
      } else {
        const step = board.workspace && externalInputsForFragment(db, board, row.changeId)
          .find(entry => entry.writeback?.fragments.some(exact) || entry.recovery?.fragments.some(exact));
        if (step?.writeback) {
          const receipt = board.worktreeWritebacks?.find(batch => batch.id === step.writeback!.id && batch.realRev === step.realRevision);
          const batch = board.sealedBatches?.find(batch => receipt?.batchIds.includes(batch.batchId) && batch.fragments.some(matches));
          if (batch) source = author(step.writeback.fragments.find(exact)!, batch.sourceGroup, step.revision, 'published', row.side);
        } else if (step?.recovery && step.observedByGroup) {
          source = author(step.recovery.fragments.find(exact)!, step.observedByGroup, step.revision, 'recovered', row.side);
        } else {
          const external = !row.attemptId && board.workspace && externalInputAt(db, board, row.changeId);
          if (external && !external.cutover) externalRevisions.add(row.changeId);
          else if (operation === 'save' && row.attemptId && board.groups?.some(group => group.groupId === groupId)) {
            const call = getCall(ledgerTransaction(board, db, groupId), row.attemptId, row.callId);
            if (call?.phase === 'settled' && call.result?.changes.some(matches)) source = author(row, groupId, String(workRev), 'draft', row.side);
          }
        }
      }
    }
    if (source) {
      source.paths = publicPaths(row.paths);
      contributors.push(source);
    } else if (row.side === 'theirs' && !externalRevisions.has(row.changeId)) unidentifiedIncoming = true;
  }
  // Validate both path spellings before sharing byte ranges or object references.
  const names = new Set([...conflict.paths, conflict.path, conflict.base?.path, conflict.ours?.path, conflict.theirs?.path]
    .filter((path): path is string => !!path));
  const paths = publicPaths([...names]);
  if (paths.length !== names.size) return { operation, kind: conflict.kind, groupId, baseRev, targetRev, workRev, paths,
    contributors: [], reason: 'A change affecting a restricted path could not be merged.' };
  const incoming = contributors.filter(source => source.side === 'theirs');
  const relation = incoming.some(source => source.groupId !== groupId) ? 'cross-group' :
    incoming.length && !unidentifiedIncoming ? 'within-group' : undefined;
  return { operation, kind: conflict.kind, groupId, baseRev, targetRev, workRev, paths, fileId: conflict.fileId,
    spans: conflict.spans, coordinates: conflict.coordinates, realInput: conflict.realInput,
    baseRef: conflict.base, oursRef: conflict.ours, theirsRef: conflict.theirs,
    contributors, ...(relation && { relation }),
    ...(input.external || externalRevisions.size ? { external: true as const } : {}),
    ...(externalRevisions.size ? { externalRevisions: [...externalRevisions] } : {}), reason: conflict.reason };
}

/** Record an immutable comparison of actual inputs, not a workflow state. */
export function recordConflicts(board: Board, db: Database, input: ConflictInput): FileConflict[] {
  const { groupId, baseRev, targetRev, workRev, operation, attempt, callId } = input;
  const conflicts = input.conflicts.map(conflict => comparison(board, db, input, conflict));
  if (!board.workspace || !conflicts.length) return conflicts;
  schema(db);
  for (const conflict of conflicts) {
    emit(db, board.workspace.goalId, eventId('comparison', conflict, callId), { kind: operation === 'save' ? 'stale-write' : 'conflict',
      groupId, sourceGroup: groupId, paths: conflict.paths, baseRev, targetRev, workRev, summary: conflict.reason,
      contributors: conflict.contributors, conflict }, { actor: attempt?.attemptId, call: callId });
  }
  return conflicts;
}
export function recordSyncPending(board: Board, db: Database, input: SyncInput & { reason: string; wakeOn?: string | number }): void {
  if (!board.workspace) return;
  schema(db);
  const { groupId, baseRev, targetRev, workRev, reason, wakeOn } = input;
  emit(db, board.workspace!.goalId, eventId('pending', groupId, baseRev, targetRev, workRev, reason, wakeOn),
    { kind: 'pending', groupId, sourceGroup: groupId, paths: [], baseRev, targetRev, workRev, summary: reason, wakeOn });
}

export function recordSync(board: Board, db: Database, input: SyncInput & { partial?: boolean }): void {
  if (!board.workspace) return;
  schema(db);
  const { groupId, baseRev, targetRev, workRev } = input;
  const goal = board.workspace.goalId;
  refreshDrafts(board, db, groupId);
  if (!input.partial && db.query(`SELECT 1 FROM workspace_collab_events WHERE goal_id=? AND group_id=? AND origin=1
    AND kind IN ('pending','conflict') AND json_extract(payload,'$.targetRev')=? LIMIT 1`).get(goal, groupId, targetRev)) {
    emit(db, goal, eventId('synced', groupId, baseRev, targetRev, workRev), { kind: 'synced', groupId, sourceGroup: groupId,
      paths: [], baseRev, targetRev, workRev, summary: 'This branch caught up to the verified mainline target.' });
  }
}

export function recordCollaborationInput(board: Board, db: Database, input: {
  kind: 'ready' | 'outdated' | 'blocked'; groupId: string; key: string; summary: string; sourceGroup?: string; targetRev?: string; paths?: string[];
}): void {
  if (!board.workspace) return;
  schema(db);
  const { kind, groupId, key, summary, sourceGroup = groupId, targetRev, paths = [] } = input;
  emit(db, board.workspace!.goalId, eventId(kind, groupId, key, targetRev),
    { kind, groupId, sourceGroup, paths: publicPaths(paths), targetRev, summary });
}

const selectEvents = `SELECT e.seq,e.event_id,e.payload,e.call_id FROM workspace_collab_events e`;
const currentEvents = `e.dispute_id IS NULL AND e.kind NOT IN ('risk','reported','decided','resolved')`;

/** Authorized native call boundary; failed stale guards provide typed immutable evidence. */
export function saveCollaboration(store: WorkspaceStore, claim: SharedAssignment, callId: string, error?: unknown): ChangeNotice[] {
  const evidence = (error as { evidence?: { conflicts?: MergeConflict[]; observed?: { head?: string } } } | undefined)?.evidence;
  const conflicts = evidence?.conflicts;
  return (conflicts?.length ? store.mutate.bind(store) : store.read.bind(store))((board: Board, db: Database) => {
    const attempt = requireActiveAttempt(board, claim, claim.sid ?? '');
    const goal = board.workspace!.goalId;
    if (conflicts?.length) {
      const group = board.groups!.find(group => group.groupId === attempt.group)!;
      recordConflicts(board, db, { operation: 'save', groupId: attempt.group, baseRev: evidence?.observed?.head ?? group.head,
        targetRev: group.head, workRev: group.workRev, conflicts, attempt, callId });
    }
    if (!exists(db)) return [];
    return db.query<EventRow, [string, string, string, string]>(`${selectEvents} WHERE e.goal_id=? AND e.actor_id=? AND e.call_id=?
      AND e.group_id=? AND ${currentEvents} ORDER BY e.seq`).all(goal, attempt.attemptId, callId, attempt.group).map(row => displayNotice(row, true));
  });
}

export type CollaborationQuery = { attempt?: SharedAssignment; groupId?: string; view?: 'changes' | 'diff' | 'inputs' | 'conflicts'; cursor?: number; limit?: number };

/** Advisory coordinator notices; the caller owns an in-memory position, not a delivery receipt. */
export function coordinatorNotices(store: WorkspaceStore, after?: number) {
  return store.read((board, db) => {
    const goal = board.workspace?.goalId;
    if (!goal || !exists(db)) return { items: [] as ChangeNotice[], nextCursor: after ?? 0 };
    if (after === undefined) {
      const tail = db.query<{ seq: number }, [string]>(`SELECT seq FROM workspace_collab_events
        WHERE goal_id=? AND origin=1 ORDER BY seq DESC LIMIT 1`).get(goal);
      return { items: [] as ChangeNotice[], nextCursor: tail?.seq ?? 0 };
    }
    // External changes have their own verified, path-only notification.
    const rows = db.query<EventRow, [string, number]>(`${selectEvents} WHERE e.goal_id=? AND e.origin=1 AND e.seq>?
      AND ${currentEvents} AND e.kind IN ('pending','conflict','ready','outdated','blocked') ORDER BY e.seq LIMIT 50`).all(goal, after);
    return { items: rows.map(row => displayNotice(row)), nextCursor: rows.at(-1)?.seq ?? after };
  });
}

export function collaborationBoard(store: WorkspaceStore, query: CollaborationQuery = {}) {
  const board = store.view();
  if (!board.workspace) return collaborationPage(board, undefined, query);
  return store.read((board, db) => collaborationPage(board, db, query));
}

/** Query durable evidence without recording delivery or readership. */
export function collaborationPage(board: Board, db: Database | undefined, query: CollaborationQuery = {}) {
  const limit = Math.min(query.limit ?? 50, 50);
  if (!Number.isSafeInteger(limit) || limit < 1 || (query.cursor !== undefined && (!Number.isSafeInteger(query.cursor) || query.cursor < 0))) {
    throw new Error('Invalid collaboration page cursor or size.');
  }
  const after = query.cursor ?? 0;
  const empty = { items: [] as ChangeNotice[], nextCursor: after };
  if (!board.workspace || !db) return empty;
  const attempt = query.attempt && requireActiveAttempt(board, query.attempt, query.attempt.sid ?? '');
  if (attempt && query.groupId && query.groupId !== attempt.group) throw new Error('Collaboration evidence belongs to another branch.');
  if (!exists(db)) return empty;
  const groupId = attempt?.group ?? query.groupId;
  const values: (string | number)[] = [board.workspace.goalId];
  let scope = `e.goal_id=? AND e.origin=1 AND ${currentEvents}`;
  if (groupId) { scope += ' AND e.group_id=?'; values.push(groupId); }
  const filter = query.view === 'diff' ? " AND e.kind IN ('saved','reverted','published')" : query.view === 'inputs' ?
    " AND e.kind IN ('ready','outdated','blocked','pending','synced')" : query.view === 'conflicts' ? " AND e.kind IN ('conflict','stale-write')" : '';
  const rows = db.query<EventRow, (string | number)[]>(`${selectEvents} WHERE ${scope}${filter} AND e.seq>? ORDER BY e.seq LIMIT ?`)
    .all(...values, after, limit);
  const items = rows.map(row => displayNotice(row));
  return { items: query.view || query.cursor !== undefined ? items : foldNotices(items), nextCursor: rows.at(-1)?.seq ?? after };
}

