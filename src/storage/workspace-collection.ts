import { Database } from 'bun:sqlite';
import { readdirSync, unlinkSync } from 'node:fs';
import { join, parse } from 'node:path';
import { digest, directoryIdentity, identity, optionalFile, stat } from '../baseline/baseline-git.ts';
import { readStable } from '../baseline/baseline-files.ts';
import type { Ticket } from '../planning/model.ts';
import { executions } from '../planning/plan.ts';
import { PosixWorktree } from '../publication/posix-worktree.ts';
import { NtfsHandles, type NtfsObject } from '../publication/protected-ntfs.ts';
import { assertWorktreePublicationClear } from '../publication/publication-input.ts';
import { controlLocation, currentGoalFormat, firstExecutionFormat, firstWorkspaceFormat,
  isWorkspaceFormat, latestControlGoal, readControlBoard } from './control-db.ts';
import type { WorkspaceStore } from './workspace-store.ts';

/** Conservative sweep: every archived checkpoint, notice, draft, journal and receipt is a root. */
export function collectWorkspaceObjects(store: WorkspaceStore, approval?: string) {
  const baseline = store.baseline();
  const { root, file, directory } = controlLocation(baseline.root);
  const objectDir = join(directory, 'objects');
  const checkpoints = join(directory, 'checkpoints');
  const current = store.view().workspace!;
  const worktree = process.platform === 'win32' ? undefined : new PosixWorktree(baseline.repository.worktree);
  try {
    // Keep the same lock order as publication: real worktree, then the archive transaction.
    worktree?.serialize();
    if (worktree && directoryIdentity(worktree.root) !== baseline.repository.worktreeIdentity) {
      throw new Error('Git worktree identity changed.');
    }
    using db = new Database(file, { readwrite: true, strict: true });
    // No provider can start while this transaction owns the latest, already drained archive.
    return db.transaction(() => {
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
          db.query(`SELECT 1 FROM workspace_receipts WHERE json_extract(payload, '$.state')='pending' LIMIT 1`).get()) {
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
      assertWorktreePublicationClear(baseline);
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
        const marked = new Set<string>();
        const mark = (value: string) => {
          for (const match of value.matchAll(/[a-f0-9]{64}/g)) marked.add(match[0]);
        };
        // Control payloads only contain hex object references, never the referenced file bodies.
        for (const { name } of db.query<{ name: string }, []>(`SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all()) {
          if (!/^(?:goals|member_counts|workspace_[a-z_]+)$/.test(name)) throw new Error('Unknown control table; refusing collection.');
          for (const record of db.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).iterate()) {
            for (const value of Object.values(record)) if (typeof value === 'string') mark(value);
          }
        }
        mark(optionalFile(join(directory, 'initialization.json'))?.toString() ?? '');
        if (stat(checkpoints)) {
          if (nt && control) nt.child(control, 'checkpoints', checkpoints, true, 'content-directory');
          else posixCheckpoints = new PosixWorktree(checkpoints);
          for (const name of readdirSync(checkpoints)) {
            if (!name.endsWith('.checkpoint')) continue;
            const path = join(checkpoints, name);
            const data = readStable(path, stat(path)!);
            if (data.toString('ascii', 0, 6) !== 'OMPC02' || name !== `${digest(data)}.checkpoint`) {
              throw new Error('Unverified native manifest; refusing collection.');
            }
            // OMPC02 stores each object ID as a length-prefixed ASCII string.
            mark(data.toString('latin1'));
          }
        }
        const candidates: { name: string; identity: string; size: number }[] = [];
        for (const name of readdirSync(objectDir).sort()) {
          if (marked.has(name) || !/^[a-f0-9]{64}$/.test(name)) continue;
          const path = join(objectDir, name);
          const info = stat(path);
          if (!info?.isFile() || !info.ino || info.nlink !== 1n || info.size > 64n * 1024n * 1024n || digest(readStable(path, info)) !== name) continue;
          candidates.push({ name, identity: identity(info), size: Number(info.size) });
          if (candidates.length === 128) break;
        }
        verifyPosix();
        const token = digest(JSON.stringify([ws.goalId, ws.runEpoch, ws.goalRev, objectIdentity, candidates]));
        if (!approval) return { candidates: candidates.length, bytes: candidates.reduce((n, item) => n + item.size, 0), approval: token };
        if (approval !== token) throw new Error('The archive or unreferenced objects changed; request a fresh collection.');
        if (nt && objects) {
          const objectDirectory = objects;
          const retired = candidates.map(item => {
            const handle = nt.child(objectDirectory, item.name, item.name, false, 'retire');
            if (handle.identity !== item.identity || nt.check(handle, false, true) !== BigInt(item.size) || nt.hash(handle, item.size) !== item.name) {
              throw new Error('An unreferenced object changed before collection.');
            }
            return handle;
          });
          for (const handle of retired) nt.retireObject(handle);
        } else {
          const checked = candidates.map(item => {
            const path = join(objectDir, item.name), info = stat(path);
            if (!info?.isFile() || info.nlink !== 1n || identity(info) !== item.identity || info.size !== BigInt(item.size) ||
                digest(readStable(path, info)) !== item.name) throw new Error('An unreferenced object changed before collection.');
            return { path, info, identity: item.identity };
          });
          // POSIX rechecks the observed names under the cooperative worktree lock.
          verifyPosix();
          for (const item of checked) {
            const current = stat(item.path);
            if (!current?.isFile() || current.nlink !== 1n || identity(current) !== item.identity || current.size !== item.info.size ||
                current.ctimeNs !== item.info.ctimeNs || current.mtimeNs !== item.info.mtimeNs) {
              throw new Error('An unreferenced object changed before collection.');
            }
            unlinkSync(item.path);
          }
        }
        return { collected: candidates.length };
      } finally {
        try { posixCheckpoints?.close(); }
        finally {
          try { posixObjects?.close(); }
          finally { nt?.close(); }
        }
      }
    }).immediate();
  } finally { worktree?.close(); }
}
