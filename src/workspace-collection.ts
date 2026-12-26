import { Database } from 'bun:sqlite';
import { readdirSync } from 'node:fs';
import { join, parse } from 'node:path';
import { digest, directoryIdentity, identity, optionalFile, stat } from './baseline-git.ts';
import { readStable } from './baseline-files.ts';
import { NtfsHandles } from './protected-ntfs.ts';
import { assertWorktreePublicationClear } from './publication-input.ts';
import { controlLocation, latestControlGoal, readControlBoard } from './store.ts';
import type { WorkspaceStore } from './workspace-store.ts';

/** Conservative sweep: every archived checkpoint, notice, draft, journal and receipt is a root. */
export function collectWorkspaceObjects(store: WorkspaceStore, approval?: string) {
  const baseline = store.baseline();
  const { root, file, directory } = controlLocation(baseline.root);
  const objectDir = join(directory, 'objects');
  const checkpoints = join(directory, 'checkpoints');
  const current = store.view().workspace!;
  const db = new Database(file, { readwrite: true, strict: true });
  try {
    // No provider can start while this transaction owns the latest, already drained archive.
    return db.transaction(() => {
      const row = latestControlGoal(db).get();
      if (row?.format !== 2) throw new Error('Collection requires a closed P2 archive.');
      const board = readControlBoard(row);
      const ws = board.workspace;
      if (!ws?.p2 || !board.closed || !board.delivery || board.delivery.state === 'pending' || ws.coordinator || ws.provider || ws.recovery ||
          board.publicationPending || board.tickets.some(ticket => ticket.active) || ws.goalId !== current.goalId || ws.runEpoch !== current.runEpoch ||
          ws.rootIdentity !== directoryIdentity(root) || db.query(`SELECT 1 FROM goals WHERE format NOT IN (1,2) OR
            json_extract(snapshot, '$.board.closed') IS NOT 1 LIMIT 1`).get() ||
          db.query(`SELECT 1 FROM workspace_receipts WHERE json_extract(payload, '$.state')='pending' LIMIT 1`).get()) {
        throw new Error('Collection requires all writers, pending intents and mounts to have been settled.');
      }
      assertWorktreePublicationClear(baseline);
      const nt = new NtfsHandles();
      try {
        const drive = parse(root).root;
        let parent = nt.drive(drive);
        for (const part of root.slice(drive.length).split('\\').filter(Boolean)) parent = nt.child(parent, part, part, true, 'read', false);
        if (parent.identity !== ws.rootIdentity) throw new Error('Workspace root identity changed.');
        const omp = nt.child(parent, '.omp', '.omp', true, 'content-directory');
        const control = nt.child(omp, 'conductor', directory, true, 'content-directory');
        const objects = nt.child(control, 'objects', objectDir, true, 'content-directory');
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
          nt.child(control, 'checkpoints', checkpoints, true, 'content-directory');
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
          if (!info?.isFile() || info.nlink !== 1n || info.size > 64n * 1024n * 1024n || digest(readStable(path, info)) !== name) continue;
          candidates.push({ name, identity: identity(info), size: Number(info.size) });
          if (candidates.length === 128) break;
        }
        const token = digest(JSON.stringify([ws.goalId, ws.runEpoch, ws.goalRev, objects.identity, candidates]));
        if (!approval) return { candidates: candidates.length, bytes: candidates.reduce((n, item) => n + item.size, 0), approval: token };
        if (approval !== token) throw new Error('The archive or unreferenced objects changed; request a fresh collection.');
        const retired = candidates.map(item => {
          const handle = nt.child(objects, item.name, item.name, false, 'retire');
          if (handle.identity !== item.identity || nt.check(handle, false, true) !== BigInt(item.size) || nt.hash(handle, item.size) !== item.name) {
            throw new Error('An unreferenced object changed before collection.');
          }
          return handle;
        });
        for (const handle of retired) nt.retireObject(handle);
        return { collected: retired.length };
      } finally { nt.close(); }
    }).immediate();
  } finally { db.close(); }
}
