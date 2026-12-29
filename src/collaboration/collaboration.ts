import type { Database } from 'bun:sqlite';
import type { Board } from '../planning/model.ts';
import { requireActiveAttempt, teamMemberName, type SharedAssignment } from '../planning/plan.ts';
import type { FileDelta, Span, TreeEntry } from './contribution-replay.ts';
import type { MergeConflict, MergeContributor } from './merge.ts';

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
type SyncInput = { groupId: string; baseRev: string; targetRev: string; workRev: number };
type Notice = Omit<ChangeNotice, 'seq' | 'eventId'>;
type EventRow = { seq: number; event_id: string; payload: string };

function exists(db: Database) {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_collab_events'").get() !== null;
}

function displayNotice(row: EventRow): ChangeNotice {
  const result: ChangeNotice = { ...JSON.parse(row.payload) as Notice, seq: row.seq, eventId: row.event_id };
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

const selectEvents = `SELECT e.seq,e.event_id,e.payload FROM workspace_collab_events e`;
const currentEvents = `e.dispute_id IS NULL AND e.kind NOT IN ('risk','reported','decided','resolved')`;

export type CollaborationQuery = { attempt?: SharedAssignment; groupId?: string; view?: 'changes' | 'diff' | 'inputs' | 'conflicts'; cursor?: number; limit?: number };

/** Read retained events from legacy teams without opening a production event stream. */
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

