import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collaborationPage, type ChangeNotice } from '../src/collaboration/collaboration.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';

const groupId = 'archived-branch';
const otherGroup = 'another-branch';
const path = 'api.txt';

test('stored collaboration pages retain historical saves, comparisons and cursors without writing new evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-archived-events-'));
  const original = openWorkspaceStore(root);
  let reopened: WorkspaceStore | undefined;
  try {
    original.start('Imported collaboration history');
    const teamId = original.view().workspace!.goalId;
    original.read((board, db) => {
      expect(collaborationPage(board, db)).toEqual({ items: [], nextCursor: 0 });
      expect(db.query("SELECT name FROM sqlite_schema WHERE name='workspace_collab_events'").get()).toBeNull();
    });
    const lease = original.claimCoordinator('Archive');
    original.mutate((_board, db) => {
      db.exec(`CREATE TABLE workspace_collab_events (
        seq INTEGER PRIMARY KEY, goal_id TEXT NOT NULL, event_id TEXT NOT NULL, group_id TEXT NOT NULL,
        ticket_id TEXT NOT NULL, origin INTEGER NOT NULL, kind TEXT NOT NULL, dispute_id TEXT,
        actor_id TEXT, call_id TEXT, payload TEXT NOT NULL,
        UNIQUE(goal_id,event_id,group_id,ticket_id)
      )`);
      const insert = db.query(`INSERT INTO workspace_collab_events(goal_id,event_id,group_id,ticket_id,origin,kind,actor_id,call_id,payload)
        VALUES (?,?,?,'',1,?,'author-1','old-local-call',?)`);
      const add = (id: string, notice: Omit<ChangeNotice, 'seq' | 'eventId'>, goal = teamId) => {
        insert.run(goal, id, notice.groupId, notice.kind, JSON.stringify(notice));
      };
      for (const i of [1, 2]) {
        add(`save-${i}`, { kind: 'saved', groupId, paths: [path], summary: `Saved ${i}`, contributors: [{
          groupId, executionId: 'execution', attemptId: 'author-1', member: 'Alex', origin: 'draft', changeId: `fragment-${i}`,
          revision: String(i), fragmentRevision: 1, seq: i,
        }] });
      }
      for (let i = 0; i < 50; i++) {
        add(`input-${i}`, { kind: 'outdated', groupId, paths: [], summary: `Input ${i}` });
      }
      add('private-elsewhere', { kind: 'saved', groupId: otherGroup, paths: [path], summary: 'Different branch' });
      add('other-team', { kind: 'saved', groupId, paths: [path], summary: 'Different team' }, 'other-goal');
      add('conflict', { kind: 'conflict', groupId, paths: [path], summary: 'Overlapping changes', conflict: {
        operation: 'publication', groupId, baseRev: 'initial', targetRev: 'landed', workRev: 3,
        kind: 'overlap', paths: [path], contributors: [], reason: 'Overlapping changes',
      } });
    }, lease);
    original.releaseCoordinator(lease);
    reopened = openWorkspaceStore(root, teamId);
    reopened.read((board, db) => {
      db.exec('PRAGMA query_only=ON');
      try {
        const folded = collaborationPage(board, db, { groupId });
        expect(folded.items[0]).toMatchObject({ eventId: 'save-2', earlier: ['save-1'], contributors: [{ member: 'Alex' }] });
        const first = collaborationPage(board, db, { groupId, cursor: 0, limit: 100 });
        expect(first.items).toHaveLength(50);
        expect(first.items.slice(0, 2).map(row => row.eventId)).toEqual(['save-1', 'save-2']);
        expect(first.items[0]?.callId).toBeUndefined();
        const rest = collaborationPage(board, db, { groupId, cursor: first.nextCursor });
        expect(rest.items.map(row => row.eventId)).toEqual(['input-48', 'input-49', 'conflict']);
        expect(collaborationPage(board, db, { groupId, cursor: first.nextCursor })).toEqual(rest);
        expect(collaborationPage(board, db, { groupId, view: 'conflicts' }).items).toMatchObject([
          { eventId: 'conflict', conflict: { operation: 'publication', paths: [path], targetRev: 'landed' } },
        ]);
      } finally { db.exec('PRAGMA query_only=OFF'); }
    });
  } finally {
    reopened?.close();
    original.close();
    rmSync(root, { recursive: true, force: true });
  }
});
