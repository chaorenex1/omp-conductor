import guidance from '../../prompts/guidance.json';
import { Database } from 'bun:sqlite';
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkPath, directoryIdentity, fold, git, isControl, records, stat } from '../baseline/baseline-git.ts';
import { visitGitBlobs } from '../baseline/baseline-files.ts';
import { exportNative } from './legacy-export.ts';
import { controlLocation, readControlBoard, type ControlGoal } from '../storage/control-db.ts';

/** Historical boards are decoded only for inspection, never opened as the current protocol. */
export function archivedGoals(cwd: string, before = Number.MAX_SAFE_INTEGER) {
  const { file } = controlLocation(cwd);
  if (!stat(file)) return [];
  const db = new Database(file, { readonly: true, strict: true });
  try {
    return db.query<{ id: number; format: number; goal: string; commitId: string | null }, [number]>(`SELECT id, format,
      substr(json_extract(snapshot, '$.board.goal'),1,160) AS goal,
      CASE format WHEN 1 THEN json_extract(snapshot, '$.board.native.published') ELSE json_extract(snapshot, '$.board.delivery.commit') END AS commitId
      FROM goals WHERE id < ? AND format IN (1,2) AND json_extract(snapshot, '$.board.closed') = 1 ORDER BY id DESC LIMIT 20`).all(before);
  } finally { db.close(); }
}

function intersects(a: string, b: string) {
  const rel = relative(a, b);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

export async function exportDelivery(cwd: string, destination: string, archiveId?: number) {
  const { file, root } = controlLocation(cwd);
  const db = new Database(file, { readonly: true, strict: true });
  let row: ControlGoal | null;
  try {
    row = db.query<ControlGoal, [number | null]>(`SELECT id, format, snapshot FROM goals
      WHERE id = COALESCE(?, (SELECT max(id) FROM goals))`).get(archiveId ?? null);
  } finally { db.close(); }
  if (!row || (row.format !== 1 && row.format !== 2)) throw new Error('No supported archive at that ID.');
  const board = readControlBoard(row);
  if (!board.closed) throw new Error('Only a closed delivery can be exported.');
  if (row.format === 1 && board.native?.published && board.native.root === root) return exportNative(board.native, destination);
  const ws = board.workspace, delivery = board.delivery, repo = ws?.repository, binding = board.freeze?.binding;
  if (row.format !== 2 || !ws || !repo || !delivery || delivery.state === 'pending' || board.freeze?.state !== 'verified' ||
      board.freeze.id !== delivery.freezeId || binding?.tree !== delivery.tree || binding.parent !== delivery.parent ||
      ws.targetRef !== delivery.targetRef || ws.root !== root || ws.rootIdentity !== directoryIdentity(root) ||
      repo.worktreeIdentity !== directoryIdentity(repo.worktree) || repo.gitIdentity !== directoryIdentity(repo.gitDir) ||
      repo.commonIdentity !== directoryIdentity(repo.commonDir)) throw new Error('No verified delivery for this repository.');
  const dir = realpathSync.native(destination);
  if (!isAbsolute(destination) || fold(dir) !== fold(resolve(destination)) || !stat(dir)?.isDirectory() ||
      [repo.worktree, repo.gitDir, repo.commonDir].some(path => intersects(dir, path) || intersects(path, dir)) || readdirSync(dir).length) {
    throw new Error(guidance.exportDirectory);
  }
  const { commit, tree, parent } = delivery;
  if (![commit, tree, parent].every(oid => /^[a-f0-9]+$/.test(oid) && oid.length === (repo.objectFormat === 'sha1' ? 40 : 64)) ||
      git(repo.worktree, ['rev-parse', `${commit}^{tree}`]).text() !== tree || (delivery.state === 'no_change' ? commit !== parent :
        git(repo.worktree, ['rev-list', '--parents', '-1', commit]).text() !== `${commit} ${parent}`)) {
    throw new Error('The archived Git object, parent or tree could not be verified.');
  }
  // Read raw committed blobs. A checkout would also honor filters, which could rewrite the export.
  const names = new Map<string, string>();
  const files = new Map<string, { path: string; mode: string }[]>();
  let count = 0;
  for (const record of records(git(root, ['ls-tree', '-rz', tree, '--', '.']).check())) {
    const tab = record.indexOf('\t');
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    checkPath(path);
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755') || isControl(path)) throw new Error(`Unsupported export entry: ${path}`);
    let prefix = '';
    for (const part of path.split('/')) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const key = fold(prefix);
      if (names.has(key) && names.get(key) !== prefix) throw new Error('Case collision in the committed tree.');
      names.set(key, prefix);
    }
    const copies = files.get(oid);
    if (copies) copies.push({ path, mode });
    else files.set(oid, [{ path, mode }]);
    count++;
  }
  const created = new Set([dir]);
  function makeParent(path: string) {
    if (created.has(path)) return;
    makeParent(dirname(path));
    mkdirSync(path);
    created.add(path);
  }
  visitGitBlobs(repo.worktree, [...files.keys()], repo.objectFormat, (oid, bytes) => {
    for (const { path, mode } of files.get(oid)!) {
      const target = join(dir, path);
      makeParent(dirname(target));
      if (fold(realpathSync.native(dirname(target))) !== fold(dirname(target))) throw new Error('Export directory was redirected.');
      writeFileSync(target, bytes, { flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644 });
    }
  });
  return { file_count: count };
}
