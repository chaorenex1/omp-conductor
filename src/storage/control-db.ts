import { Database } from 'bun:sqlite';
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { Board } from '../planning/model.ts';

interface Snapshot {
  board: Board;
}

export interface ControlGoal {
  id: number;
  format: number;
  snapshot: string;
}

export const firstWorkspaceFormat = 2;
export const firstFullWorkspaceFormat = 5;
export const firstExecutionFormat = 6;
export const firstGoalIntentFormat = 7;
export const firstInputHistoryFormat = 8;
export const firstContentObjectsFormat = 9;
export const firstVersionGraphFormat = 10;
export const firstMerkleFormat = 11;
export const currentGoalFormat = firstMerkleFormat;

export function isWorkspaceFormat(format: number): boolean {
  return Number.isInteger(format) && format >= firstWorkspaceFormat && format <= currentGoalFormat;
}

export function readControlBoard(row: ControlGoal): Board {
  const snapshot = JSON.parse(row.snapshot) as Partial<Snapshot> | null;
  const board = snapshot?.board;
  if (!board || typeof board.goal !== 'string' || typeof board.closed !== 'boolean'
    || typeof board.paused !== 'boolean' || !Array.isArray(board.decisions) || !Array.isArray(board.tickets)) {
    throw new Error('Invalid conductor goal snapshot.');
  }
  if (board.workspaceRemoved !== undefined && (board.workspace !== undefined || !board.closed ||
      !board.workspaceRemoved || typeof board.workspaceRemoved.goalId !== 'string' || !board.workspaceRemoved.goalId ||
      !Number.isSafeInteger(board.workspaceRemoved.at) || board.workspaceRemoved.at < 0)) {
    throw new Error('Invalid removed workspace archive.');
  }
  return board;
}

const STATE_DIR = '.omp/conductor';
function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function overlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

// Resolve aliases of existing ancestors even when the deliverable does not exist yet.
function canonicalRelative(root: string, path: string): string {
  let ancestor = path;
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
  const canonical = join(realpathSync.native(ancestor), relative(ancestor, path));
  const reldir = relative(root, canonical);
  if (!reldir || isAbsolute(reldir) || reldir === '..' || reldir.startsWith(`..${sep}`)) {
    throw new Error('资源必须位于工作区内，不能使用工作区根目录。');
  }
  return reldir.split(sep).join('/');
}

export function relativeResource(path: string): string {
  const parts = path.split(/[\\/]+/).filter(part => part && part !== '.');
  if (!parts.length || path.trim() !== path || /^[\\/]/.test(path) || parts.some(part =>
    part === '..' || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error(`资源必须是无歧义的工作区相对路径：${path}`);
  }
  const relativePath = parts.join('/');
  if (overlaps(pathKey(relativePath), STATE_DIR)) throw new Error(`不可占用协调器目录：${path}`);
  return relativePath;
}

export function controlLocation(cwd: string) {
  const root = realpathSync.native(cwd);
  const directory = join(root, '.omp', 'conductor');
  if (pathKey(canonicalRelative(root, directory)) !== STATE_DIR) {
    throw new Error('协调器状态目录不能指向其他位置。');
  }
  const file = join(directory, 'state.db');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('协调器状态文件必须是普通文件。');
  }
  return { root, directory, file };
}

export function latestControlGoal(db: Database) {
  return db.query<ControlGoal, []>(`SELECT id, format, snapshot FROM goals WHERE NOT (
    json_extract(snapshot,'$.board.closed') IS 1
    AND json_type(snapshot,'$.board.workspace') IS NULL
    AND json_type(snapshot,'$.board.workspaceRemoved.goalId') IS 'text'
    AND json_extract(snapshot,'$.board.workspaceRemoved.goalId') <> ''
    AND json_type(snapshot,'$.board.workspaceRemoved.at') IS 'integer'
    AND json_extract(snapshot,'$.board.workspaceRemoved.at') BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
  ) ORDER BY id DESC LIMIT 1`);
}

const teamKey = "json_extract(snapshot, '$.board.workspace.goalId')";

export function controlGoal(db: Database, goalId: string): ControlGoal | null {
  return db.query<ControlGoal, [string]>(`SELECT id, format, snapshot FROM goals WHERE json_valid(snapshot) AND ${teamKey} = ?`).get(goalId);
}

type Selection = { teamId?: string; all?: true };

function inspectControl(db: Database, check: (row: ControlGoal) => void, { teamId, all }: Selection): void {
  const schema = db.query<{ goals: number; nonempty: number }, []>(`
    SELECT count(*) FILTER (WHERE type = 'table' AND name = 'goals') AS goals, count(*) AS nonempty
    FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'
  `).get()!;
  if (!schema.goals) {
    if (schema.nonempty) throw new Error('Unknown conductor control database schema.');
    if (teamId !== undefined) throw new Error(`Workspace team not found: ${teamId}`);
    return;
  }
  if (all) {
    for (const row of db.query<ControlGoal, []>('SELECT id, format, snapshot FROM goals ORDER BY id DESC').iterate()) check(row);
    return;
  }
  const row = teamId === undefined ? latestControlGoal(db).get() : controlGoal(db, teamId);
  if (row) check(row);
  else if (teamId !== undefined) throw new Error(`Workspace team not found: ${teamId}`);
}

export function inspectControlFile(file: string, check: (row: ControlGoal) => void, selection: Selection = {}): void {
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    if (selection.teamId !== undefined) throw new Error(`Workspace team not found: ${selection.teamId}`);
    return;
  }
  const db = new Database(file, { readonly: true, strict: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    inspectControl(db, check, selection);
  } finally {
    db.close();
  }
}

export function openControlDb(cwd: string, check: (row: ControlGoal) => void, selection: Selection = {}) {
  const { root, directory, file } = controlLocation(cwd);
  inspectControlFile(file, check, selection);
  if (mkdirSync(directory, { recursive: true })) {
    writeFileSync(join(directory, '.gitignore'), '*\n', { flag: 'wx' });
  }
  const db = new Database(file, { create: selection.teamId === undefined, strict: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.transaction(() => {
      inspectControl(db, check, selection);
      db.exec(`CREATE TABLE IF NOT EXISTS goals (
        id INTEGER PRIMARY KEY,
        format INTEGER NOT NULL,
        snapshot TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS goals_team ON goals (${teamKey}) WHERE json_valid(snapshot);`);
    }).immediate();
    db.exec('PRAGMA journal_mode = WAL');
    return { root, file, db };
  } catch (error) {
    db.close();
    throw error;
  }
}
