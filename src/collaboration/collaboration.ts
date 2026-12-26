import actions from '../../prompts/actions.json';
import type { Database } from 'bun:sqlite';
import { privatePath } from '../baseline/baseline-files.ts';
import { checkPath, digest, isControl } from '../baseline/baseline-git.ts';
import { ContributionError, fragmentHistory, ledgerTransaction, workspaceSaves } from '../workspace/checkpoints.ts';
import { coversPath, describeDelta, pathKey, type ContributionObjects, type FileDelta, type Fragment, type Span, type TreeEntry } from './contribution-replay.ts';
import { mainlineSteps, type ExternalInput } from '../publication/external-input.ts';
import type { MergeConflict } from './merge.ts';
import type { Assignment, Board } from '../planning/model.ts';
import { requireActiveAttempt, teamMemberName, type SharedAssignment } from '../planning/plan.ts';
import type { Publication } from '../publication/publication-state.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

type Kind = 'saved' | 'reverted' | 'risk' | 'published' | 'external' | 'pending' | 'synced' | 'conflict' | 'resolved' | 'ready' | 'outdated' | 'blocked';
type Scope = 'same-group-draft' | 'same-group-mainline' | 'cross-group-mainline' | 'external' | 'unknown';
type Side = 'ours' | 'theirs';
type Interval = Pick<Span, 'start' | 'end'>;
type Reference = Pick<TreeEntry, 'object' | 'path' | 'mode' | 'size' | 'fileId' | 'revision'>;
type Status = 'open' | 'resolved' | 'superseded';

type Source = {
  groupId: string; ticketId: string; attemptId: string; member: string; contact?: string;
  revision: string; origin: 'draft' | 'published' | 'recovered'; changeId?: string; side?: Side; fragmentRevision: number; seq: number;
};
export type Dispute = {
  conflictId: string; correlation?: string; operation: 'save' | 'publication' | 'sync'; kind: MergeConflict['kind'];
  scope: Scope; sources: Scope[]; groupId: string; baseRev: string; targetRev: string; workRev: number;
  paths: string[]; fileId?: string; spans?: Span[]; coordinates?: MergeConflict['coordinates'];
  baseRef?: Reference | null; oursRef?: Reference | null; theirsRef?: Reference | null;
  contributors: Source[]; externalRevisions?: string[]; owner?: string; status: Status; reason: string; nextAction: string;
};
export type ChangeNotice = {
  seq: number; eventId: string; kind: Kind; groupId: string; sourceGroup?: string; paths: string[];
  summary: string; baseRev?: string; targetRev?: string; workRev?: number; callId?: string; batchId?: string;
  contributors?: Source[]; diff?: FileDelta[]; dispute?: Dispute; earlier?: string[]; wakeOn?: string | number;
  ranges?: { path: string; spans?: Span[] }[];
  risk?: 'overlap' | 'comparison-needed' | 'compatible';
};
export type CollaborationResult = {
  state: 'published' | 'conflict' | 'no_change'; mainRev: string; batchId?: string;
  conflicts: Dispute[]; warnings: ChangeNotice[]; nextActions: string[];
};
type Notice = Omit<ChangeNotice, 'seq' | 'eventId'>;
type Delivery = { groupId: string; ticketId: string; paths: string[] };
type Draft = { groupId: string; baseRev: string; workRev: number; paths: string[]; fragment: Fragment; save: string };
type EventRow = { seq: number; event_id: string; payload: string; status: Status | null; call_id: string | null; actor_id: string | null };
type Cursor = { read_seq: number; delivered_seq: number };

const distinct = <T>(items: Iterable<T>) => [...new Set(items)];
const eventId = (...items: unknown[]) => digest(JSON.stringify(items));
const due = actions.compareConflict;

function safePath(path: string): boolean {
  if (isControl(path) || path.split('/').some(privatePath)) return false;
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
  CREATE INDEX IF NOT EXISTS workspace_collab_inbox ON workspace_collab_events(goal_id,group_id,ticket_id,seq);
  CREATE INDEX IF NOT EXISTS workspace_collab_origin ON workspace_collab_events(goal_id,origin,seq);
  CREATE INDEX IF NOT EXISTS workspace_collab_calls ON workspace_collab_events(goal_id,actor_id,call_id,seq);
  CREATE INDEX IF NOT EXISTS workspace_collab_event_kind ON workspace_collab_events(goal_id,group_id,kind,seq);
  CREATE TABLE IF NOT EXISTS workspace_collab_disputes (
    goal_id TEXT NOT NULL, dispute_id TEXT NOT NULL, group_id TEXT NOT NULL, operation TEXT NOT NULL,
    comparison_key TEXT NOT NULL, correlation TEXT, status TEXT NOT NULL,
    PRIMARY KEY(goal_id,dispute_id)
  );
  CREATE INDEX IF NOT EXISTS workspace_collab_scope ON workspace_collab_disputes(goal_id,group_id,operation,status);
  CREATE TABLE IF NOT EXISTS workspace_collab_publication_retries (
    goal_id TEXT NOT NULL, dispute_id TEXT NOT NULL, delta TEXT NOT NULL,
    PRIMARY KEY(goal_id,dispute_id),
    FOREIGN KEY(goal_id,dispute_id) REFERENCES workspace_collab_disputes ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS workspace_collab_save_rechecks (
    goal_id TEXT NOT NULL, dispute_id TEXT NOT NULL, proof TEXT NOT NULL,
    PRIMARY KEY(goal_id,dispute_id),
    FOREIGN KEY(goal_id,dispute_id) REFERENCES workspace_collab_disputes ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS workspace_collab_cursors (
    goal_id TEXT NOT NULL, attempt_id TEXT NOT NULL, read_seq INTEGER NOT NULL, delivered_seq INTEGER NOT NULL,
    PRIMARY KEY(goal_id,attempt_id)
  );
  CREATE TABLE IF NOT EXISTS workspace_collab_save_cursor (goal_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS workspace_collab_reads (
    goal_id TEXT NOT NULL, path_key TEXT NOT NULL, file_id TEXT, ticket_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    PRIMARY KEY(goal_id,path_key,attempt_id)
  );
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
  CREATE INDEX IF NOT EXISTS workspace_collab_draft_file ON workspace_collab_draft_keys(goal_id,file_id);
  CREATE TABLE IF NOT EXISTS workspace_collab_draft_notices (
    goal_id TEXT NOT NULL, save_id TEXT NOT NULL, event_id TEXT NOT NULL,
    PRIMARY KEY(goal_id,save_id,event_id)
  );`);
}

function exists(db: Database) {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_collab_events'").get() !== null;
}

function notice(row: EventRow, localCall = false): ChangeNotice {
  const result = JSON.parse(row.payload) as Notice;
  if (result.dispute && row.status) result.dispute.status = row.status;
  return { ...result, seq: row.seq, eventId: row.event_id, ...(localCall && row.call_id ? { callId: row.call_id } : {}) };
}

function displayNotice(row: EventRow, localCall = false): ChangeNotice {
  const result = notice(row, localCall);
  const display = (source: Source) => {
    source.member = teamMemberName(source.member);
    if (source.contact) source.contact = teamMemberName(source.contact);
  };
  result.contributors?.forEach(display);
  if (result.dispute) {
    result.dispute.contributors.forEach(display);
    if (result.dispute.owner) result.dispute.owner = teamMemberName(result.dispute.owner);
  }
  return result;
}

function foldNotices(rows: ChangeNotice[]): ChangeNotice[] {
  const items: ChangeNotice[] = [];
  const positions = new Map<string, number>();
  for (const item of rows) {
    // Keep durable dispute/reversion/authorization state independently visible.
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

function emit(db: Database, goal: string, id: string, payload: Notice, options: {
  ticket?: string; actor?: string | null; call?: string; origin?: boolean; sourceSaves?: readonly string[];
} = {}): ChangeNotice {
  const ticket = options.ticket ?? '';
  db.run(`INSERT INTO workspace_collab_events(goal_id,event_id,group_id,ticket_id,origin,kind,dispute_id,actor_id,call_id,payload)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(goal_id,event_id,group_id,ticket_id) DO NOTHING`,
  [goal, id, payload.groupId, ticket, options.origin ? 1 : 0, payload.kind,
    payload.dispute?.conflictId ?? null, options.actor ?? null, options.call ?? null, JSON.stringify(payload)]);
  for (const save of options.sourceSaves ?? []) {
    db.run('INSERT OR IGNORE INTO workspace_collab_draft_notices VALUES (?,?,?)', [goal, save, id]);
  }
  const row = db.query<EventRow, [string, string, string, string]>(`SELECT e.seq,e.event_id,e.payload,e.call_id,e.actor_id,d.status
    FROM workspace_collab_events e LEFT JOIN workspace_collab_disputes d ON d.goal_id=e.goal_id AND d.dispute_id=e.dispute_id
    WHERE e.goal_id=? AND e.event_id=? AND e.group_id=? AND e.ticket_id=?`).get(goal, id, payload.groupId, ticket)!;
  return notice(row, Boolean(options.actor && options.call));
}

function groupAvailable(board: Board, groupId: string) {
  return board.groups?.some(group => group.groupId === groupId && group.state !== 'discarded');
}

function author(board: Board, value: Pick<Fragment, 'id' | 'ticketId' | 'attemptId' | 'member' | 'revision' | 'seq'>,
  groupId: string, revision: string, origin: Source['origin'], side?: Side): Source | undefined {
  if (!value.ticketId || !value.attemptId || !value.member) return;
  const ticket = board.tickets.find(ticket => ticket.id === value.ticketId);
  const duty = board.groups?.find(group => group.groupId === groupId)?.members.find(duty => duty.attemptId === value.attemptId);
  let contact = ticket?.active?.sid && ticket.active.state === 'active' && ticket.active.runEpoch === board.workspace?.runEpoch
    && ticket.active.group === groupId ? ticket.active.member : undefined;
  if (!contact) for (const successor of duty?.successors ?? []) {
    const active = board.tickets.find(ticket => ticket.id === successor.ticketId)?.active;
    if (active?.sid && active.state === 'active' && active.runEpoch === board.workspace?.runEpoch && active.member === successor.member) {
      contact = active.member;
      break;
    }
  }
  return { groupId, ticketId: value.ticketId, attemptId: value.attemptId, member: value.member, contact,
    revision, origin, changeId: value.id, fragmentRevision: value.revision, seq: value.seq, ...(side ? { side } : {}) };
}

function crossSources(sources: readonly Source[], groupId: string) {
  return sources.map(source => source.groupId === groupId || source.origin !== 'draft' ? source :
    { ...source, changeId: undefined });
}

function relevant(board: Board, db: Database, sourceGroup: string | undefined, paths: string[]): Delivery[] {
  const readers = new Map<string, Set<string>>();
  const goal = board.workspace!.goalId;
  const byTicket = new Map(board.tickets.map(ticket => [ticket.id, ticket]));
  const read = db.query<{ ticket_id: string; attempt_id: string }, [string, string]>(`SELECT ticket_id,attempt_id
    FROM workspace_collab_reads WHERE goal_id=? AND path_key=?`);
  for (const path of paths) for (const { ticket_id, attempt_id } of read.all(goal, pathKey(path))) {
    if (byTicket.get(ticket_id)?.active?.attemptId !== attempt_id) continue;
    const hits = readers.get(ticket_id) ?? new Set<string>();
    hits.add(path);
    readers.set(ticket_id, hits);
  }
  const sourceTickets = new Map(board.tickets.filter(ticket => ticket.groupId === sourceGroup).map(ticket => [ticket.id, ticket]));
  const charter = board.groups?.find(group => group.groupId === sourceGroup);
  const groupHits = new Map<string, string[]>();
  for (const promise of charter?.promises ?? []) {
    for (const group of promise.consumerGroupIds) {
      if (group === sourceGroup || !groupAvailable(board, group)) continue;
      const outputPaths = [...sourceTickets.values()].flatMap(ticket => ticket.outputs?.filter(output => output.name === promise.output
        && (!output.allowedGroups || output.allowedGroups.includes(group))).flatMap(output => output.paths) ?? []);
      const hits = paths.filter(path => outputPaths.some(scope => coversPath(scope, path)));
      if (hits.length) groupHits.set(group, distinct([...(groupHits.get(group) ?? []), ...hits]));
    }
  }
  const targets: Delivery[] = [...groupHits].map(([groupId, paths]) => ({ groupId, paths, ticketId: '' }));
  for (const ticket of board.tickets) {
    const groupId = ticket.groupId;
    if (!groupId || groupId === sourceGroup || ticket.status === 'cancelled' || !groupAvailable(board, groupId)) continue;
    const outputPaths = [...(ticket.inputs ?? []), ...(ticket.edges ?? []).flatMap(edge => edge.kind === 'exclusive' ? [] : [edge])]
      .flatMap(ref => sourceTickets.get(ref.ticketId)?.outputs?.filter(output => (!ref.output || output.name === ref.output) &&
        (!output.allowedGroups || output.allowedGroups.includes(groupId))).flatMap(output => output.paths) ?? []);
    const scopes = [...ticket.resources, ...outputPaths];
    const hits = paths.filter(path => !groupHits.get(groupId)?.includes(path) &&
      (readers.get(ticket.id)?.has(path) || scopes.some(scope => coversPath(scope, path))));
    if (hits.length) targets.push({ groupId, paths: hits, ticketId: ticket.id });
  }
  return targets;
}

function drafts(db: Database, goal: string, group: string, paths: string[], ids: string[], own = false): Draft[] {
  const hits = new Map<string, Draft>();
  const inspect = (column: 'path_key' | 'file_id', keys: string[]) => {
    if (!keys.length) return;
    const matcher = db.query<{ payload: string; group_id: string; change_id: string }, [string, string, string]>(`
      SELECT d.payload,d.group_id,d.change_id FROM workspace_collab_drafts d JOIN workspace_collab_draft_keys k
        USING(goal_id,group_id,change_id)
      WHERE k.goal_id=? AND k.group_id${own ? '=' : '<>'}? AND k.${column}=?`);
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

function overlaps(a: Interval, b: Interval) {
  if (a.start === a.end || b.start === b.end) return a.start <= b.end && b.start <= a.end;
  return a.start < b.end && b.start < a.end;
}

function compare(a: Draft, b: Draft): NonNullable<Notice['risk']> {
  if (a.baseRev !== b.baseRev) return 'comparison-needed';
  let aligned = false;
  let uncertain = false;
  for (const left of a.fragment.files) for (const right of b.fragment.files) {
    const ids = fileIds([left]);
    if (!ids.some(id => fileIds([right]).includes(id)) && !matchPath(left.path, right.path)) continue;
    if (!left.before || !right.before) {
      if (!left.before && !right.before && matchPath(left.path, right.path)) return 'overlap';
      uncertain = true;
      continue;
    }
    if (left.before.fileId && equality(left.before, right.before) && equality(left.after, right.after)) {
      aligned = true;
      continue;
    }
    if (!left.before.fileId || !equality(left.before, right.before) || !left.spans?.length || !right.spans?.length) {
      uncertain = true;
      continue;
    }
    if (left.spans.some(l => right.spans!.some(r => overlaps(l, r)))) return 'overlap';
    aligned = true;
  }
  return uncertain || !aligned ? 'comparison-needed' : 'compatible';
}

function peers(board: Board, db: Database, fresh: Draft, publication?: Publication): ChangeNotice[] {
  const goal = board.workspace!.goalId;
  const ids = fileIds(fresh.fragment.files);
  const from = author(board, fresh.fragment, fresh.groupId, publication?.publishedRev ?? fresh.baseRev, publication ? 'published' : 'draft');
  const warnings: ChangeNotice[] = [];
  const recipients = publication ? [] : relevant(board, db, fresh.groupId, fresh.paths);
  const groupsWithOverlap = new Map<string, Set<string>>();
  for (const other of drafts(db, goal, fresh.groupId, fresh.paths, ids)) {
    if (!groupAvailable(board, other.groupId)) continue;
    const paths = fresh.paths.filter(path => hasPath(other.paths, path));
    if (!paths.length) {
      // Both moved the same identity but neither scope grants the other end.
      if (!ids.some(id => fileIds(other.fragment.files).includes(id))) continue;
    }
    const otherAuthor = author(board, other.fragment, other.groupId, other.baseRev, 'draft');
    const classification = compare(fresh, other);
    const id = eventId(publication ? 'published-risk' : 'draft-pair', ...[fresh.save, other.save].sort());
    const contributors = [from, otherAuthor].filter((source): source is Source => Boolean(source));
    const summary = publication ? 'The verified batch touches a file with a related draft in another branch.' :
      classification === 'compatible' ? 'Another branch has a compatible change in the shared file.' :
        classification === 'overlap' ? 'Another branch has a possibly overlapping draft; this does not block submission.' :
          'Another branch has a related draft; a shared coordinate comparison is not yet proved.';
    const base = { kind: 'risk' as const, sourceGroup: fresh.groupId, paths, summary, baseRev: fresh.baseRev,
      workRev: fresh.workRev, risk: classification, batchId: publication?.batchId, targetRev: publication?.publishedRev };
    const sourceSaves = publication ? [other.save] : [fresh.save, other.save];
    warnings.push(emit(db, goal, id, { ...base, groupId: fresh.groupId, contributors: crossSources(contributors, fresh.groupId) },
      { actor: publication ? null : fresh.fragment.attemptId, call: publication ? undefined : fresh.fragment.callId, origin: true, sourceSaves }));
    emit(db, goal, id, { ...base, groupId: other.groupId, contributors: crossSources(contributors, other.groupId) }, { sourceSaves });
    const paired = groupsWithOverlap.get(other.groupId) ?? new Set<string>();
    paths.forEach(path => paired.add(path));
    groupsWithOverlap.set(other.groupId, paired);
  }
  for (const recipient of recipients) {
    const paths = recipient.paths.filter(path => !groupsWithOverlap.get(recipient.groupId)?.has(path));
    if (!paths.length) continue;
    emit(db, goal, eventId('draft-impact', fresh.save), { kind: 'risk', groupId: recipient.groupId, sourceGroup: fresh.groupId,
      paths, baseRev: fresh.baseRev, workRev: fresh.workRev, summary: 'A related draft may affect your work; no unsubmitted content was shared.',
      risk: 'comparison-needed', contributors: from ? crossSources([from], recipient.groupId) : [] }, { ticket: recipient.ticketId, sourceSaves: [fresh.save] });
  }
  return warnings;
}

function revertDraft(db: Database, goal: string, draft: Draft): string[] {
  const { fragment, paths, groupId } = draft;
  if (fragment.files.length !== 1 || paths.length !== 1) return [];
  const current = fragment.files[0]!;
  const id = current.before?.fileId ?? current.after?.fileId;
  if (!id || (current.before && current.after && current.before.fileId !== current.after.fileId)) return [];
  const previous = drafts(db, goal, groupId, paths, [id], true)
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
  if (fragment.attemptId && fragment.status === 'eligible') {
    closeVerifiedWrites(board, db, groupId, 'save', baseRev, [fragment.attemptId], fragment.files);
  }
  const source = author(board, fragment, groupId, String(workRev), 'draft');
  const kind = reverted.length ? 'reverted' : 'saved';
  emit(db, goal, draft.save, { kind, groupId, sourceGroup: groupId, paths, baseRev, workRev,
    summary: reverted.length ? 'Saved changes restore the prior file version.' : 'A shared branch change was saved.',
    contributors: source ? [source] : [], diff: fragment.files.filter(file => filePaths([file]).length &&
      [file.path, file.before?.path, file.after?.path].every(path => path === undefined || safePath(path))),
    ...(reverted.length ? { earlier: reverted } : {}) }, { origin: true, actor: fragment.attemptId, call: fragment.callId });
  if (!reverted.length) {
    if (fragment.status !== 'unauthorized' && fragment.status !== 'unknown') peers(board, db, draft);
    indexDraft(db, goal, draft);
  } else retractDraftNotices(db, goal, reverted, { kind: 'reverted', sourceGroup: groupId, baseRev, workRev,
    summary: 'A previously reported related draft change was reverted.' }, draft.save);
}

function retractDraftNotices(db: Database, goal: string, saves: readonly string[],
  update: Pick<Notice, 'summary' | 'baseRev' | 'workRev' | 'targetRev'> & { sourceGroup: string; kind: 'reverted' | 'outdated' }, key: string) {
  // Only recipients who received the earlier warning can receive its retraction.
  const watchers = db.query<{ group_id: string; ticket_id: string; payload: string; event_id: string }, [string, string, string]>(`
    SELECT e.group_id,e.ticket_id,e.payload,e.event_id FROM workspace_collab_events e
    JOIN workspace_collab_draft_notices n USING(goal_id,event_id)
    WHERE n.goal_id=? AND n.save_id=? AND e.group_id<>?`);
  for (const save of saves) for (const watcher of watchers.all(goal, save, update.sourceGroup)) {
    emit(db, goal, eventId(key, watcher.event_id), { ...update, groupId: watcher.group_id,
      paths: (JSON.parse(watcher.payload) as Notice).paths, earlier: [watcher.event_id] }, { ticket: watcher.ticket_id });
  }
}

/** Called after the verified cancellation switch and draft-ledger update, in the same transaction. */
export function retireCollaborationDrafts(board: Board, db: Database, input: {
  groupId: string; changeIds: readonly string[]; key: string; targetRev: string; summary: string;
}): void {
  if (!board.workspace || !input.changeIds.length) return;
  recordSaves(board, db);
  const { changeIds, groupId, key, targetRev, summary } = input;
  const goal = board.workspace!.goalId;
  const before = db.query<{ payload: string }, [string, string, string]>(`
    SELECT payload FROM workspace_collab_drafts WHERE goal_id=? AND group_id=? AND change_id=?`);
  const saves = changeIds.flatMap(id => {
    const row = before.get(goal, groupId, id);
    return row ? [(JSON.parse(row.payload) as Draft).save] : [];
  });
  refreshDrafts(board, db, groupId);
  retractDraftNotices(db, goal, saves, { kind: 'outdated', sourceGroup: groupId, targetRev,
    summary: 'The draft behind an earlier warning was retired.' }, eventId('retired', groupId, key));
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

export function recordCollaborationReads(board: Board, db: Database, claim: Assignment,
  paths: readonly { path: string; fileId?: string }[]): void {
  if (!board.workspace || !paths.length) return;
  const attempt = requireActiveAttempt(board, claim, claim.sid ?? '');
  schema(db);
  const goal = board.workspace!.goalId;
  const insert = db.query(`INSERT INTO workspace_collab_reads VALUES (?,?,?,?,?)
    ON CONFLICT(goal_id,path_key,attempt_id) DO UPDATE SET file_id=excluded.file_id`);
  for (const { path, fileId } of paths) {
    if (!safePath(path)) continue;
    insert.run(goal, pathKey(path), fileId ?? null, attempt.id, attempt.attemptId);
    for (const draft of drafts(db, goal, attempt.group, [path], fileId ? [fileId] : [])) {
      if (!groupAvailable(board, draft.groupId)) continue;
      const source = author(board, draft.fragment, draft.groupId, draft.baseRev, 'draft');
      emit(db, goal, eventId('draft-read-impact', draft.save, pathKey(path), attempt.id), { kind: 'risk',
        groupId: attempt.group, sourceGroup: draft.groupId, paths: [path], baseRev: draft.baseRev, workRev: draft.workRev,
        summary: 'Your observed file has a related draft in another branch; compare before relying on it.', risk: 'comparison-needed',
        contributors: source ? crossSources([source], attempt.group) : [] }, { ticket: attempt.id, sourceSaves: [draft.save] });
    }
  }
}

export function recordPublication(board: Board, db: Database, publication: Publication): CollaborationResult {
  const { sourceGroup, previousRev, publishedRev, batchId, fragments, files } = publication;
  const result: CollaborationResult = { state: files.length ? 'published' : 'no_change', mainRev: publishedRev, batchId,
    conflicts: [], warnings: [], nextActions: [] };
  if (!board.workspace) return result;
  recordSaves(board, db);
  if (fragments.length || files.length) refreshDrafts(board, db, sourceGroup);
  if (!files.length) return result;
  closeVerifiedWrites(board, db, sourceGroup, 'publication', previousRev, publication.attemptIds, files);
  closeReverifiedPublications(board, db, publication);
  const goal = board.workspace!.goalId;
  const paths = publicPaths(publication.paths);
  const id = eventId('published', batchId);
  const sourceFor = (visible: string[]) => fragments.flatMap(fragment => {
    if (!filePaths(fragment.files).some(path => hasPath(visible, path)) &&
        !fileIds(fragment.files).some(id => files.some(file => hasPath(visible, file.path) && fileIds([file]).includes(id)))) return [];
    const source = author(board, fragment, sourceGroup, publishedRev, 'published');
    return source ? [source] : [];
  });
  const base = { kind: 'published' as const, sourceGroup, summary: 'A verified change batch was published.',
    baseRev: previousRev, targetRev: publishedRev, batchId };
  const ranges = (visible: string[]) => files.filter(file => hasPath(visible, file.path)).map(({ path, spans }) => ({ path, spans }));
  emit(db, goal, id, { ...base, groupId: sourceGroup, paths, contributors: sourceFor(paths), ranges: ranges(paths),
    diff: files.filter(file => [file.path, file.before?.path, file.after?.path].every(path => path === undefined || safePath(path))) }, { origin: true });
  for (const recipient of relevant(board, db, sourceGroup, paths)) {
    emit(db, goal, id, { ...base, groupId: recipient.groupId, paths: recipient.paths, contributors: sourceFor(recipient.paths),
      ranges: ranges(recipient.paths) },
      { ticket: recipient.ticketId });
  }
  const workRev = board.groups?.find(group => group.groupId === sourceGroup)?.workRev ?? 0;
  for (const fragment of fragments) {
    const originalPaths = filePaths(fragment.files), originalIds = fileIds(fragment.files);
    const actual = files.filter(file => hasPath(originalPaths, file.path) || fileIds([file]).some(id => originalIds.includes(id)));
    if (!actual.length) continue;
    result.warnings.push(...peers(board, db, { groupId: sourceGroup, baseRev: previousRev, workRev, paths: filePaths(actual),
      fragment: { ...fragment, files: actual }, save: eventId('batch-change', batchId, fragment.id) }, publication));
  }
  return result;
}

/** Record an external input once at adoption; notify only affected experts and drafts. */
export function recordExternalInput(board: Board, db: Database, input: ExternalInput): void {
  if (!board.workspace || board.workspace!.head !== input.revision) return;
  recordSaves(board, db);
  const goal = board.workspace!.goalId;
  const paths = filePaths(input.files);
  const ids = fileIds(input.files.filter(file => filePaths([file]).length));
  if (!paths.length) return;
  const id = eventId('external', input.revision);
  const base = { kind: 'external' as const, baseRev: input.previousRev, targetRev: input.revision,
    summary: 'A protected user worktree change was verified. It was not a team publication.' };
  emit(db, goal, id, { ...base, groupId: input.observedByGroup, paths }, { origin: true });
  const groupDrafts = new Map<string, Set<string>>();
  for (const draft of drafts(db, goal, input.observedByGroup, paths, ids)) {
    if (!groupAvailable(board, draft.groupId)) continue;
    const affected = groupDrafts.get(draft.groupId) ?? new Set<string>();
    for (const path of draft.paths) if (hasPath(paths, path)) affected.add(path);
    groupDrafts.set(draft.groupId, affected);
  }
  for (const [groupId, affected] of groupDrafts) {
    emit(db, goal, id, { ...base, groupId, paths: [...affected], risk: 'comparison-needed' });
  }
  for (const recipient of relevant(board, db, undefined, paths)) {
    if (recipient.groupId === input.observedByGroup) continue;
    const affected = recipient.paths.filter(path => !groupDrafts.get(recipient.groupId)?.has(path));
    if (affected.length) emit(db, goal, id, { ...base, groupId: recipient.groupId, paths: affected }, { ticket: recipient.ticketId });
  }
}

export type PublicationRemainderRetry = {
  delta: FileDelta;
  physicalIdentity: string;
  drafts: readonly { id: string; attemptId: string }[];
};

export type DisputeInput = {
  operation: Dispute['operation']; groupId: string; baseRev: string; targetRev: string; workRev: number;
  conflicts: readonly MergeConflict[]; attempt?: Assignment; external?: boolean; key?: string; callId?: string;
  publicationRetries?: readonly FileDelta[]; // Expected protected writes, not the untrusted external images.
  publicationRemainders?: readonly PublicationRemainderRetry[];
  supersededConflictIds?: readonly string[];
};

function conflictsFor(board: Board, input: DisputeInput, conflict: MergeConflict): Dispute {
  const { groupId, baseRev, targetRev, workRev, operation, attempt, callId } = input;
  const contributors: Source[] = [];
  const sources = new Set<Scope>();
  const externalRevisions = new Set<string>();
  for (const row of conflict.contributors) {
    if (row.side === 'theirs') {
      if (!row.attemptId && board.externalInputs?.some(input => input.revision === row.changeId)) {
        sources.add('external');
        externalRevisions.add(row.changeId);
        continue;
      }
      // A merge contributor alone does not prove publication. Match its durable batch by change and attempt.
      const published = board.publications?.find(batch => batch.fragments.some(fragment =>
        fragment.id === row.changeId && fragment.attemptId === row.attemptId));
      if (published) {
        sources.add(published.sourceGroup === groupId ? 'same-group-mainline' : 'cross-group-mainline');
        const verified = published.fragments.find(fragment => fragment.id === row.changeId && fragment.attemptId === row.attemptId)!;
        const source = author(board, verified, published.sourceGroup, published.publishedRev, 'published', row.side);
        if (source) contributors.push(source);
        continue;
      }
      const recovered = board.externalInputs?.find(step => step.recovery?.fragments.some(fragment =>
        fragment.id === row.changeId && fragment.attemptId === row.attemptId));
      if (recovered) {
        sources.add(recovered.observedByGroup === groupId ? 'same-group-mainline' : 'cross-group-mainline');
        const verified = recovered.recovery!.fragments.find(fragment => fragment.id === row.changeId && fragment.attemptId === row.attemptId)!;
        const source = author(board, verified, recovered.observedByGroup, recovered.revision, 'recovered', row.side);
        if (source) contributors.push(source);
        continue;
      }
      if (operation !== 'save') continue;
      sources.add(row.attemptId ? 'same-group-draft' : 'unknown');
    }
    const source = author(board, row, groupId, String(workRev), 'draft', row.side);
    if (source) contributors.push(source);
  }
  if (input.external) sources.add('external');
  else if (!sources.size) sources.add('unknown');
  const scope = (['external', 'cross-group-mainline', 'same-group-mainline', 'same-group-draft', 'unknown'] as const)
    .find(scope => sources.has(scope))!;
  const refs = (ref: TreeEntry | null): Reference | null | undefined => ref === null || safePath(ref.path) ? ref : undefined;
  const paths = publicPaths(conflict.paths.includes(conflict.path) ? conflict.paths : [...conflict.paths, conflict.path]);
  const whollyVisible = paths.length === new Set([...conflict.paths, conflict.path]).size;
  const owner = attempt?.member ?? contributors.find(source => source.side === 'ours')?.contact ??
    contributors.find(source => source.side === 'ours')?.member ?? board.groups?.find(group => group.groupId === groupId)?.integrationOwner;
  return { conflictId: eventId('conflict', operation, groupId, baseRev, targetRev, workRev, callId, input.key, conflict),
    correlation: input.key, operation, kind: conflict.kind, scope, sources: [...sources], groupId, baseRev, targetRev, workRev,
    paths, ...(whollyVisible ? { fileId: conflict.fileId, spans: conflict.spans, coordinates: conflict.coordinates,
      baseRef: refs(conflict.base), oursRef: refs(conflict.ours),
      ...(scope !== 'unknown' && scope !== 'external' ? { theirsRef: refs(conflict.theirs) } : {}) } : {}),
    ...(whollyVisible && externalRevisions.size ? { externalRevisions: [...externalRevisions] } : {}),
    contributors, owner, status: 'open', reason: whollyVisible ? conflict.reason : 'A restricted path requires review.', nextAction: due };
}

function closeDisputes(board: Board, db: Database, ids: readonly string[], targetRev: string, status: Exclude<Status, 'open'>) {
  if (!ids.length) return;
  const goal = board.workspace!.goalId;
  for (const id of ids) {
    const applied = db.run(`UPDATE workspace_collab_disputes SET status=? WHERE goal_id=? AND dispute_id=? AND status='open'`,
      [status, goal, id]);
    if (!applied.changes) continue;
    const rows = db.query<{ group_id: string; ticket_id: string; origin: number; payload: string }, [string, string]>(`SELECT group_id,ticket_id,origin,payload
      FROM workspace_collab_events WHERE goal_id=? AND event_id=?`).all(goal, id);
    for (const row of rows) {
      const previous = JSON.parse(row.payload) as Notice;
      emit(db, goal, eventId(status, id, targetRev), { kind: status === 'resolved' ? 'resolved' : 'outdated',
        groupId: row.group_id, sourceGroup: previous.sourceGroup, paths: previous.paths, targetRev,
        summary: status === 'resolved' ? 'The affected range has a verified disposition.' : 'A new comparison supersedes this dispute.',
        earlier: [id] }, { ticket: row.ticket_id, origin: Boolean(row.origin) });
    }
  }
}

/** Called inside a new, verified publication's receipt transaction. */
export function recordRecoveryRepairEvidence(board: Board, db: Database, publication: Publication, ticketId: string, attemptId: string,
  submit: boolean, permitEvidence: boolean): boolean {
  let open = false;
  for (const repair of board.publicationRepairs ?? []) {
    if (repair.verifiedBy || repair.groupId !== publication.sourceGroup) continue;
    const repaired = new Set(repair.repaired);
    for (const fragment of publication.fragments) if (fragment.ticketId === repair.ticketId && fragment.attemptId !== repair.attemptId) {
      for (const file of fragment.files) if (repair.conflicts.includes(file.path) && publication.paths.includes(file.path)) repaired.add(file.path);
    }
    repair.repaired = [...repaired];
    if (repair.ticketId !== ticketId) continue;
    if (submit && permitEvidence && attemptId !== repair.attemptId && repair.conflicts.every(path => repaired.has(path))) {
      repair.verifiedBy = publication.batchId;
      closeDisputes(board, db, repair.disputeIds, publication.publishedRev, 'resolved');
    } else open = true;
  }
  return open;
}

type SaveRecheck = { targetRev: string; image: TreeEntry; ranges: Interval[] };
type RecheckRow = { payload: string; proof: string | null };

function recheckFrom(row: RecheckRow): SaveRecheck | undefined {
  if (row.proof) return JSON.parse(row.proof) as SaveRecheck;
  const { dispute } = JSON.parse(row.payload) as Notice;
  if (!dispute?.theirsRef?.fileId) return;
  return { targetRev: dispute.targetRev, image: dispute.theirsRef, ranges: dispute.coordinates?.flatMap(({ theirs }) =>
    theirs ? [{ start: theirs.outputStart, end: theirs.outputEnd }] : []) ?? [] };
}

function closeVerifiedWrites(board: Board, db: Database, group: string, operation: 'save' | 'publication', target: string,
  attempts: readonly string[], files: readonly FileDelta[]): void {
  const goal = board.workspace!.goalId;
  const query = db.query<RecheckRow & { dispute_id: string }, [string, string, string, string]>(`SELECT d.dispute_id,e.payload,r.proof
    FROM workspace_collab_events e JOIN workspace_collab_disputes d
      ON d.goal_id=e.goal_id AND d.dispute_id=e.dispute_id
    LEFT JOIN workspace_collab_save_rechecks r ON r.goal_id=d.goal_id AND r.dispute_id=d.dispute_id
    WHERE e.goal_id=? AND e.group_id=? AND e.actor_id=? AND e.origin=1 AND d.operation=? AND d.status='open'`);
  const closed = new Set<string>();
  for (const attempt of attempts) for (const row of query.all(goal, group, attempt, operation)) {
    const recheck = recheckFrom(row);
    if (!recheck || (operation === 'publication' && recheck.targetRev !== target)) continue;
    const { image, ranges: observedRanges } = recheck;
    const verified = files.some(file => {
      const ranges = equality(file.before, image) ? observedRanges :
        operation === 'save' && matchPath(file.path, image.path)
          ? translatePublishedRanges(board, recheck.targetRev, target, image, file.before, observedRanges) : undefined;
      if (!ranges) return false;
      if (!file.after) return true;
      return ranges.length ? provesRanges(file.spans, ranges) : file.before?.object !== file.after.object;
    });
    if (verified) closed.add(row.dispute_id);
  }
  closeDisputes(board, db, [...closed], target, 'resolved');
}

type PublicationRetry = { targetRev: string; delta: FileDelta;
  remainder?: Omit<PublicationRemainderRetry, 'delta'> & { ranges: Interval[] } };

function provesRanges(spans: Span[] | undefined, ranges: Interval[]): boolean {
  return !!spans && ranges.every(range => spans.some(span =>
    range.start === range.end
      ? (span.start === range.start && span.end === range.end) || (span.start < range.start && range.end < span.end)
      : span.start <= range.start && range.end <= span.end));
}

function translateDisjointRanges(ranges: Interval[], spans: Span[]): Interval[] | undefined {
  const translated: Interval[] = [];
  for (const range of ranges) {
    let shift = 0;
    for (const span of spans) {
      if (overlaps(range, span) || (span.ambiguous && (span.end === range.start || span.start === range.end))) return;
      if (span.end <= range.start) shift += (span.outputEnd - span.outputStart) - (span.end - span.start);
      else break;
    }
    translated.push({ start: range.start + shift, end: range.end + shift });
  }
  return translated;
}

function translatePublishedRanges(board: Board, from: string, previousRev: string, original: TreeEntry,
  before: TreeEntry | null, originalRanges: Interval[]): Interval[] | undefined {
  if (!originalRanges.length || !original.fileId || !before || before.fileId !== original.fileId) return;
  let ranges = originalRanges;
  let input = original;
  let steps: ReturnType<typeof mainlineSteps>;
  try { steps = mainlineSteps(board, from, previousRev); }
  catch (error) {
    if (error instanceof ContributionError && error.code === 'SYNC_GAP') return;
    throw error;
  }
  for (const step of steps) {
    const change = step.files.find(file => matchPath(file.path, original.path));
    if (change) {
      if (!equality(input, change.before) || !change.after || change.after.fileId !== before.fileId ||
        change.after.mode !== input.mode || !change.spans?.length) return;
      const translated = translateDisjointRanges(ranges, change.spans);
      if (!translated) return;
      ranges = translated;
      input = change.after;
    }
  }
  if (equality(input, before)) return ranges;
}

function remainderRanges(proof: PublicationRemainderRetry, conflict: MergeConflict): Interval[] | undefined {
  const { delta, drafts, physicalIdentity } = proof;
  const { fileId } = conflict;
  if (conflict.kind !== 'overlap' || !physicalIdentity || !fileId || !drafts.length ||
    delta.before?.fileId !== fileId || delta.after?.fileId !== fileId ||
    !equality(delta.before, conflict.base) || !equality(delta.after, conflict.ours) || !conflict.coordinates?.length) return;
  const contributors = conflict.contributors.filter(author => author.side === 'ours');
  if (contributors.length !== drafts.length || !contributors.every(author => author.attemptId &&
    drafts.some(draft => draft.id === author.id && draft.attemptId === author.attemptId))) return;
  const ranges: Interval[] = [];
  for (const { ours, theirs } of conflict.coordinates) {
    if (!ours || !theirs) return;
    ranges.push({ start: Math.min(ours.start, theirs.start), end: Math.max(ours.end, theirs.end) });
  }
  return ranges;
}

function closeReverifiedPublications(board: Board, db: Database, publication: Publication) {
  if (!publication.diskReceipts.length) return;
  const goal = board.workspace!.goalId;
  if (db.query(`SELECT 1 FROM workspace_collab_events WHERE goal_id=? AND event_id=? AND origin=1`)
    .get(goal, eventId('published', publication.batchId))) return;
  const query = db.query<{ dispute_id: string; delta: string; actor: string | null }, [string, string]>(`
    SELECT r.dispute_id,r.delta,e.actor_id AS actor
    FROM workspace_collab_publication_retries r JOIN workspace_collab_disputes d USING(goal_id,dispute_id)
    JOIN workspace_collab_events e ON e.goal_id=r.goal_id AND e.event_id=r.dispute_id AND e.origin=1
    WHERE r.goal_id=? AND d.group_id=? AND d.status='open'`);
  const resolved: string[] = [];
  let writes: Map<string, FileDelta> | undefined;
  let receipts: Map<string, Publication['diskReceipts'][number]> | undefined;
  let settledDrafts: Map<string, Fragment> | undefined;
  for (const row of query.all(goal, publication.sourceGroup)) {
    const { targetRev, delta: expected, remainder } = JSON.parse(row.delta) as PublicationRetry;
    if (!remainder && (!row.actor || !publication.attemptIds.includes(row.actor))) continue;
    writes ??= new Map(publication.files.map(file => [pathKey(file.path), file]));
    receipts ??= new Map(publication.diskReceipts.map(receipt => [pathKey(receipt.path), receipt]));
    const path = pathKey(expected.path);
    const actual = writes.get(path), receipt = receipts.get(path);
    if (!actual || !receipt) continue;
    const samePreimage = equality(actual.before, expected.before);
    if (remainder) {
      const { before, after } = actual;
      const original = expected.before;
      const fileId = original?.fileId;
      if (!fileId || !before?.object || !after?.object || before.fileId !== fileId || after.fileId !== fileId ||
        before.mode !== original.mode || after.mode !== before.mode || receipt.operation !== 'replace' ||
        receipt.beforeIdentity !== remainder.physicalIdentity || !receipt.afterIdentity ||
        (process.platform === 'win32' && receipt.afterIdentity !== remainder.physicalIdentity) ||
        receipt.beforeFingerprint !== `${before.mode}:${before.size}:${before.object}` ||
        receipt.afterFingerprint !== `${after.mode}:${after.size}:${after.object}`) continue;
      if (!samePreimage && !translatePublishedRanges(board, targetRev, publication.previousRev, original, before, remainder.ranges)) continue;
      // Settlement proved the complete selected/remainder partition against the
      // checkpoint. A protected write at this file reverified its disk input,
      // even when the conflicting range belongs to a still-unselected author.
      settledDrafts ??= new Map([...fragmentHistory(ledgerTransaction(board, db, publication.sourceGroup)), ...publication.fragments]
        .map(fragment => [fragment.id, fragment]));
      if (remainder.drafts.every(({ id, attemptId }) => {
        const fragment = settledDrafts!.get(id);
        return fragment?.attemptId === attemptId && fragment.status === 'eligible' && fragment.files.some(file =>
          matchPath(file.path, path) && file.before?.fileId === fileId && file.after?.fileId === fileId);
      })) resolved.push(row.dispute_id);
      continue;
    }
    const exclusiveCreate = expected.before === null && actual.before === null &&
      receipt.operation === 'create' && receipt.beforeIdentity === null && !!receipt.afterIdentity &&
      !!expected.after?.fileId && actual.after?.fileId === expected.after.fileId && actual.after.mode === expected.after.mode;
    if (exclusiveCreate || (samePreimage && equality(actual.after, expected.after))) {
      resolved.push(row.dispute_id);
      continue;
    }
    if (!expected.before || !expected.after || !actual.after || actual.after.fileId !== expected.after.fileId ||
      actual.after.mode !== expected.after.mode || !actual.spans?.length) continue;
    const ranges = samePreimage ? expected.spans :
      translatePublishedRanges(board, targetRev, publication.previousRev, expected.before, actual.before, expected.spans ?? []);
    if (ranges?.length && provesRanges(actual.spans, ranges)) resolved.push(row.dispute_id);
  }
  closeDisputes(board, db, resolved, publication.publishedRev, 'resolved');
}

/** Reuse durable, origin-scoped disputes in an authenticated handoff blocked by synchronization. */
export function collaborationDisputes(board: Board, db: Database, groupId: string, conflictIds: readonly string[]): Dispute[] {
  if (!board.workspace || !conflictIds.length || !exists(db)) return [];
  const query = db.query<EventRow, [string, string, string]>(`${selectEvents}
    WHERE e.goal_id=? AND e.group_id=? AND e.origin=1 AND e.event_id=? AND e.kind='conflict'`);
  return distinct(conflictIds).flatMap(id => {
    const row = query.get(board.workspace!.goalId, groupId, id);
    return row ? [notice(row).dispute!] : [];
  });
}

export function recordDisputes(board: Board, db: Database, input: DisputeInput): CollaborationResult {
  const { groupId, baseRev, targetRev, workRev, operation, attempt, callId, key } = input;
  const result: CollaborationResult = { state: 'conflict', mainRev: board.workspace?.head ?? targetRev,
    conflicts: [], warnings: [], nextActions: [due] };
  if (!board.workspace || !input.conflicts.length) return result;
  schema(db);
  const goal = board.workspace!.goalId;
  const comparison = eventId(baseRev, targetRev, workRev);
  const retries = input.publicationRetries && new Map(input.publicationRetries.map(file => [pathKey(file.path), file]));
  const remainders = input.publicationRemainders && new Map(input.publicationRemainders.map(proof => [pathKey(proof.delta.path), proof]));
  if (operation === 'sync') {
    const previous = db.query<{ dispute_id: string }, [string, string, string]>(`SELECT dispute_id
      FROM workspace_collab_disputes WHERE goal_id=? AND group_id=? AND operation='sync' AND status='open' AND comparison_key<>?`)
      .all(goal, groupId, comparison);
    closeDisputes(board, db, distinct([...previous.map(row => row.dispute_id), ...(input.supersededConflictIds ?? [])]), targetRev, 'superseded');
  }
  for (const conflict of input.conflicts) {
    const dispute = conflictsFor(board, input, conflict);
    const { conflictId, paths, contributors } = dispute;
    const inserted = db.run(`INSERT INTO workspace_collab_disputes VALUES (?,?,?,?,?,?,'open') ON CONFLICT(goal_id,dispute_id) DO NOTHING`,
      [goal, conflictId, groupId, operation, comparison, key ?? null]);
    // A verified external preimage can support a later same-group stale-save repair,
    // but its object reference is not part of the public dispute.
    if (inserted.changes && operation === 'save' && dispute.externalRevisions?.length && conflict.theirs?.fileId) {
      const ranges = conflict.coordinates?.flatMap(({ theirs }) =>
        theirs ? [{ start: theirs.outputStart, end: theirs.outputEnd }] : []) ?? [];
      const proof: SaveRecheck = { targetRev, image: conflict.theirs, ranges };
      db.run('INSERT INTO workspace_collab_save_rechecks VALUES (?,?,?)', [goal, conflictId, JSON.stringify(proof)]);
    }
    if (inserted.changes && operation === 'publication' && (dispute.scope === 'external' || dispute.scope === 'unknown')) {
      const path = pathKey(conflict.path);
      const retry = retries?.get(path);
      const remainder = remainders?.get(path);
      const ranges = remainder && dispute.scope === 'external' && remainderRanges(remainder, conflict);
      let proof: PublicationRetry | undefined;
      if (ranges && remainder) {
        const { delta, drafts, physicalIdentity } = remainder;
        proof = { targetRev, delta, remainder: { drafts, physicalIdentity, ranges } };
      } else if (retry && equality(retry.before, conflict.base) && equality(retry.after, conflict.ours)) {
        proof = { delta: retry, targetRev };
      }
      if (proof) db.run('INSERT INTO workspace_collab_publication_retries VALUES (?,?,?)', [goal, conflictId, JSON.stringify(proof)]);
    }
    const base = { kind: 'conflict' as const, sourceGroup: groupId, paths, baseRev, targetRev, workRev, summary: dispute.reason };
    const own = emit(db, goal, conflictId, { ...base, groupId, dispute }, { origin: true, actor: attempt?.attemptId, call: callId });
    result.conflicts.push(own.dispute!);
    for (const other of distinct(contributors.map(source => source.groupId)).filter(group => group !== groupId && groupAvailable(board, group))) {
      // Published authors need the dispute and contact, not the consumer's raw draft or relocation destination.
      const published = board.publications?.filter(batch => batch.sourceGroup === other && contributors.some(source =>
        source.groupId === other && source.revision === batch.publishedRev)) ?? [];
      const recovered = board.externalInputs?.filter(step => step.recovery && step.observedByGroup === other &&
        contributors.some(source => source.groupId === other && source.revision === step.revision)) ?? [];
      const visible = paths.filter(path => published.some(batch => hasPath(batch.paths, path)) ||
        recovered.some(step => step.recovery!.files.some(file => matchPath(file.path, path))));
      const { fileId: _fileId, baseRef: _base, oursRef: _ours, theirsRef: _theirs, spans: _spans,
        coordinates: _coordinates, ...metadata } = dispute;
      const summary = 'A change conflicts with one of your branch’s published contributions.';
      emit(db, goal, conflictId, { ...base, groupId: other, paths: visible, summary,
        dispute: { ...metadata, reason: summary, paths: visible, contributors: crossSources(contributors, other) } });
    }
  }
  return result;
}

export type SyncInput = { groupId: string; baseRev: string; targetRev: string; workRev: number };
export function recordSyncPending(board: Board, db: Database, input: SyncInput & { reason: string; wakeOn?: string | number }): void {
  if (!board.workspace) return;
  schema(db);
  const { groupId, baseRev, targetRev, workRev, reason, wakeOn } = input;
  emit(db, board.workspace!.goalId, eventId('pending', groupId, baseRev, targetRev, workRev, reason, wakeOn),
    { kind: 'pending', groupId, sourceGroup: groupId, paths: [], baseRev, targetRev, workRev, summary: reason, wakeOn }, { origin: true });
}

type SyncWorkingImages = {
  before: ReadonlyMap<string, TreeEntry>; after: ReadonlyMap<string, TreeEntry>; objects: ContributionObjects;
};

function rebaseSaveRechecks(db: Database, goal: string, group: string, targetRev: string, { before, after, objects }: SyncWorkingImages) {
  const open = db.query<RecheckRow & { dispute_id: string }, [string, string]>(`SELECT d.dispute_id,e.payload,r.proof
    FROM workspace_collab_disputes d JOIN workspace_collab_events e
      ON e.goal_id=d.goal_id AND e.event_id=d.dispute_id AND e.origin=1
    LEFT JOIN workspace_collab_save_rechecks r ON r.goal_id=d.goal_id AND r.dispute_id=d.dispute_id
    WHERE d.goal_id=? AND d.group_id=? AND d.operation='save' AND d.status='open'`).all(goal, group);
  if (!open.length) return;
  const changes = new Map<string, Span[] | undefined>();
  const record = db.query(`INSERT INTO workspace_collab_save_rechecks VALUES (?,?,?)
    ON CONFLICT(goal_id,dispute_id) DO UPDATE SET proof=excluded.proof`);
  for (const row of open) {
    const previous = recheckFrom(row);
    if (!previous?.ranges.length) continue;
    const { path, fileId } = previous.image;
    const prior = before.get(path), current = after.get(path);
    // Only the verified consumer preimage can carry the dispute's working
    // coordinates forward. Mainline's preimage may not contain local drafts.
    if (!prior || !current || !equality(prior, previous.image) || current.fileId !== fileId || equality(prior, current)) continue;
    if (!changes.has(path)) changes.set(path, describeDelta({ path, before: prior, after: current }, objects).spans);
    const spans = changes.get(path);
    if (!spans?.length) continue;
    const ranges = translateDisjointRanges(previous.ranges, spans);
    if (!ranges) continue;
    const proof: SaveRecheck = { targetRev, image: current, ranges };
    record.run(goal, row.dispute_id, JSON.stringify(proof));
  }
}

export function recordSync(board: Board, db: Database, input: SyncInput & {
  conflictIds?: readonly string[]; working?: SyncWorkingImages; externalRevisions?: readonly string[];
}): void {
  if (!board.workspace) return;
  schema(db);
  const { groupId, baseRev, targetRev, workRev } = input;
  const goal = board.workspace!.goalId;
  if (input.working) rebaseSaveRechecks(db, goal, groupId, targetRev, input.working);
  refreshDrafts(board, db, groupId);
  const select = db.query<{ dispute_id: string }, [string, string, string, string]>(`SELECT dispute_id FROM workspace_collab_disputes
    WHERE goal_id=? AND group_id=? AND operation='sync' AND status='open' AND (dispute_id=? OR correlation=?)`);
  const ids = (input.conflictIds ?? []).flatMap(id => select.all(goal, groupId, id, id).map(row => row.dispute_id));
  closeDisputes(board, db, distinct(ids), targetRev, 'resolved');
  const superseded = db.query<{ dispute_id: string }, [string, string]>(`SELECT dispute_id FROM workspace_collab_disputes
    WHERE goal_id=? AND group_id=? AND operation='sync' AND status='open'`).all(goal, groupId);
  closeDisputes(board, db, superseded.map(row => row.dispute_id), targetRev, 'superseded');
  const reached = [targetRev, ...(input.externalRevisions ?? [])];
  if (ids.length || superseded.length || db.query(`SELECT 1 FROM workspace_collab_events
    WHERE goal_id=? AND group_id=? AND kind IN ('published','external','pending','conflict','risk')
      AND json_extract(payload,'$.targetRev') IN (SELECT value FROM json_each(?)) LIMIT 1`).get(goal, groupId, JSON.stringify(reached))) {
    emit(db, goal, eventId('synced', groupId, baseRev, targetRev, workRev), { kind: 'synced', groupId, sourceGroup: groupId,
      paths: [], baseRev, targetRev, workRev, summary: 'This branch caught up to the verified mainline target.' }, { origin: true });
  }
}

export function recordCollaborationInput(board: Board, db: Database, input: {
  kind: 'ready' | 'outdated' | 'blocked'; groupId: string; key: string; summary: string; sourceGroup?: string; targetRev?: string; paths?: string[];
}): void {
  if (!board.workspace) return;
  schema(db);
  const { kind, groupId, key, summary, sourceGroup = groupId, targetRev, paths = [] } = input;
  emit(db, board.workspace!.goalId, eventId(kind, groupId, key, targetRev),
    { kind, groupId, sourceGroup, paths: publicPaths(paths), targetRev, summary }, { origin: true });
}

const selectEvents = `SELECT e.seq,e.event_id,e.payload,e.call_id,e.actor_id,d.status FROM workspace_collab_events e
  LEFT JOIN workspace_collab_disputes d ON d.goal_id=e.goal_id AND d.dispute_id=e.dispute_id`;
const personal = "e.group_id=? AND (e.ticket_id='' OR e.ticket_id=?)";

/** Authorized native call boundary; failed stale guards provide typed immutable evidence. */
export function saveCollaboration(store: WorkspaceStore, claim: SharedAssignment, callId: string, error?: unknown): ChangeNotice[] {
  const conflicts = (error as { evidence?: { conflicts?: MergeConflict[] } } | undefined)?.evidence?.conflicts;
  return (conflicts?.length ? store.mutate.bind(store) : store.read.bind(store))((board: Board, db: Database) => {
    const attempt = requireActiveAttempt(board, claim, claim.sid ?? '');
    const goal = board.workspace!.goalId;
    if (conflicts?.length) {
      const group = board.groups!.find(group => group.groupId === attempt.group)!;
      recordDisputes(board, db, { operation: 'save', groupId: attempt.group, baseRev: group.head, targetRev: group.head,
        workRev: group.workRev, conflicts, attempt, callId });
    }
    if (!exists(db)) return [];
    return db.query<EventRow, [string, string, string, string]>(`${selectEvents} WHERE e.goal_id=? AND e.actor_id=? AND e.call_id=?
      AND e.group_id=? ORDER BY e.seq`).all(goal, attempt.attemptId, callId, attempt.group).map(row => displayNotice(row, true));
  });
}

function cursor(db: Database, goal: string, attemptId: string): Cursor {
  return db.query<Cursor, [string, string]>('SELECT read_seq,delivered_seq FROM workspace_collab_cursors WHERE goal_id=? AND attempt_id=?')
    .get(goal, attemptId) ?? { read_seq: 0, delivered_seq: 0 };
}

export type CollaborationQuery = { attempt?: SharedAssignment; groupId?: string; view?: 'changes' | 'diff' | 'inputs' | 'disputes'; cursor?: number; limit?: number };

export function collaborationBoard(store: WorkspaceStore, query: CollaborationQuery = {}) {
  const board = store.view();
  if (!board.workspace) return collaborationPage(board, undefined, query);
  return store.read((board, db) => collaborationPage(board, db, query));
}

/** Read the authorized projection in the caller's existing snapshot, without advancing any cursor. */
export function collaborationPage(board: Board, db: Database | undefined, query: CollaborationQuery = {}) {
  const limit = Math.min(query.limit ?? 50, 50);
  if (!Number.isSafeInteger(limit) || limit < 1 || (query.cursor !== undefined && (!Number.isSafeInteger(query.cursor) || query.cursor < 0))) {
    throw new Error('Invalid collaboration page cursor or size.');
  }
  const empty = { items: [] as ChangeNotice[], nextCursor: query.cursor ?? 0, readCursor: 0, unread: 0 };
  if (!board.workspace || !db) return empty;
  const attempt = query.attempt && requireActiveAttempt(board, query.attempt, query.attempt.sid ?? '');
  if (attempt && query.groupId && query.groupId !== attempt.group) throw new Error('Collaboration inbox belongs to another branch.');
  if (!exists(db)) return empty;
  const goal = board.workspace!.goalId;
  const position = attempt ? cursor(db, goal, attempt.attemptId).read_seq : 0;
  const after = query.cursor ?? (query.view ? 0 : position);
  const values: (string | number)[] = [goal];
  let scope = 'e.goal_id=?';
  if (attempt) { scope += ` AND ${personal}`; values.push(attempt.group, attempt.id); }
  else if (query.groupId) { scope += ' AND e.group_id=?'; values.push(query.groupId); }
  else scope += ' AND e.origin=1';
  const filter = query.view === 'diff' ? " AND e.kind IN ('saved','reverted','published')" : query.view === 'inputs' ?
    " AND e.kind IN ('ready','outdated','blocked','pending','synced')" : query.view === 'disputes' ? " AND e.kind='conflict'" : '';
  const rows = db.query<EventRow, (string | number)[]>(`${selectEvents} WHERE ${scope}${filter} AND e.seq>? ORDER BY e.seq LIMIT ?`)
    .all(...values, after, limit);
  const unread = attempt ? db.query<{ count: number }, (string | number)[]>(`SELECT COUNT(*) AS count FROM workspace_collab_events e
    WHERE ${scope} AND e.seq>?`).get(...values, position)!.count : 0;
  const items = rows.map(row => displayNotice(row));
  return { items: query.view || query.cursor !== undefined ? items : foldNotices(items),
    nextCursor: rows.at(-1)?.seq ?? after, readCursor: position, unread };
}

/** Coordinator/Main projection: only persisted readership, not implicit acknowledgement. */
export function collaborationUnread(board: Board, db: Database) {
  const counts = new Map<string, { readCursor: number; unread: number }>();
  if (!board.workspace) return counts;
  const available = exists(db);
  const goal = board.workspace!.goalId;
  for (const ticket of board.tickets) {
    const attempt = ticket.active;
    if (!attempt?.attemptId || !ticket.groupId) continue;
    const readCursor = available ? cursor(db, goal, attempt.attemptId).read_seq : 0;
    const unread = available ? db.query<{ count: number }, [string, string, string, number]>(`SELECT COUNT(*) AS count
      FROM workspace_collab_events e WHERE e.goal_id=? AND ${personal} AND e.seq>?`)
      .get(goal, ticket.groupId, ticket.id, readCursor)!.count : 0;
    counts.set(attempt.attemptId, { readCursor, unread });
  }
  return counts;
}

export function ackCollaboration(store: WorkspaceStore, claim: SharedAssignment, after: number) {
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid collaboration acknowledgement.');
  return store.mutate((board, db) => {
    const attempt = requireActiveAttempt(board, claim, claim.sid ?? '');
    if (!board.workspace || !exists(db)) {
      if (after) throw new Error('No collaboration notices to acknowledge.');
      return { readCursor: 0 };
    }
    const goal = board.workspace!.goalId;
    const current = cursor(db, goal, attempt.attemptId);
    if (after <= current.read_seq) return { readCursor: current.read_seq };
    const next = db.query<{ seq: number }, [string, string, string, number]>(`SELECT e.seq FROM workspace_collab_events e
      WHERE e.goal_id=? AND ${personal} AND e.seq>? ORDER BY e.seq LIMIT 50`).all(goal, attempt.group, attempt.id, current.read_seq);
    if (!next.some(row => row.seq === after)) throw new Error('Acknowledge a notice from the next contiguous inbox page.');
    db.run(`INSERT INTO workspace_collab_cursors VALUES (?,?,?,?) ON CONFLICT(goal_id,attempt_id)
      DO UPDATE SET read_seq=excluded.read_seq`, [goal, attempt.attemptId, after, current.delivered_seq]);
    return { readCursor: after };
  });
}

/** Ordinary delivery is separate from explicit read acknowledgement. */
export function toolInbox(store: WorkspaceStore, claim: SharedAssignment, callId?: string): ChangeNotice[] {
  return store.mutate((board, db) => {
    const attempt = requireActiveAttempt(board, claim, claim.sid ?? '');
    if (!exists(db)) return [];
    const goal = board.workspace!.goalId;
    const current = cursor(db, goal, attempt.attemptId);
    const page = db.query<EventRow, [string, string, string, number]>(`${selectEvents} WHERE e.goal_id=? AND ${personal}
      AND e.seq>? ORDER BY e.seq LIMIT 20`).all(goal, attempt.group, attempt.id, Math.max(current.read_seq, current.delivered_seq));
    if (!page.length) return [];
    db.run(`INSERT INTO workspace_collab_cursors VALUES (?,?,?,?) ON CONFLICT(goal_id,attempt_id)
      DO UPDATE SET delivered_seq=excluded.delivered_seq`, [goal, attempt.attemptId, current.read_seq, page.at(-1)!.seq]);
    return foldNotices(page.filter(row => row.actor_id !== attempt.attemptId || callId === undefined || row.call_id !== callId)
      .map(row => displayNotice(row)));
  });
}
