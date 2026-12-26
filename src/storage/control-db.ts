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

export function readControlBoard(row: ControlGoal): Board {
  const snapshot = JSON.parse(row.snapshot) as Partial<Snapshot> | null;
  const board = snapshot?.board;
  if (!board || typeof board.goal !== 'string' || typeof board.closed !== 'boolean'
    || typeof board.paused !== 'boolean' || !Array.isArray(board.decisions) || !Array.isArray(board.tickets)) {
    throw new Error('Invalid conductor goal snapshot.');
  }
  return board;
}

const STATE_DIR = '.omp/conductor';
// Hyphenated entries from OMP's RESERVED_AGENT_IDS. The runtime only requires omp on PATH.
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

export function memberBase(role: string, task: string): string {
  const prefix = role.replace(/(?:^|[^A-Za-z0-9]+)([A-Za-z0-9])/g, (_, c: string) => c.toUpperCase())
    .replace(/[^A-Za-z0-9]/g, '');
  const agent = /^[A-Za-z]/.test(prefix) ? prefix : `Agent${prefix}`;
  return `${agent.slice(0, 31 - task.length)}-${task}`;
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
  return db.query<ControlGoal, []>('SELECT id, format, snapshot FROM goals ORDER BY id DESC LIMIT 1');
}

function inspectControl(db: Database, check: (row: ControlGoal) => void): void {
  const schema = db.query<{ goals: number; nonempty: number }, []>(`
    SELECT count(*) FILTER (WHERE type = 'table' AND name = 'goals') AS goals, count(*) AS nonempty
    FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'
  `).get()!;
  if (!schema.goals) {
    if (schema.nonempty) throw new Error('Unknown conductor control database schema.');
    return;
  }
  const row = latestControlGoal(db).get();
  if (row) check(row);
}

export function inspectControlFile(file: string, check: (row: ControlGoal) => void): void {
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  const db = new Database(file, { readonly: true, strict: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    inspectControl(db, check);
  } finally {
    db.close();
  }
}

export function openControlDb(cwd: string, check: (row: ControlGoal) => void) {
  const { root, directory, file } = controlLocation(cwd);
  inspectControlFile(file, check);
  if (mkdirSync(directory, { recursive: true })) {
    writeFileSync(join(directory, '.gitignore'), '*\n', { flag: 'wx' });
  }
  const db = new Database(file, { create: true, strict: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.transaction(() => {
      inspectControl(db, check);
      db.exec(`CREATE TABLE IF NOT EXISTS goals (
        id INTEGER PRIMARY KEY,
        format INTEGER NOT NULL,
        snapshot TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS member_counts (
        base TEXT PRIMARY KEY COLLATE NOCASE,
        count INTEGER NOT NULL
      );`);
    }).immediate();
    db.exec('PRAGMA journal_mode = WAL');
    return { root, file, db };
  } catch (error) {
    db.close();
    throw error;
  }
}
