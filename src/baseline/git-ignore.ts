import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathKey, type FileDelta } from '../collaboration/contribution-replay.ts';
import { checkPath, directoryMode, git, isWorktreeInternal, projectPath, records, selectGitPaths } from './baseline-git.ts';

type ReadRule = (path: string) => Buffer | undefined;
type Worktree = { worktree: string; scope: string };

const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const directory = (entry: FileDelta['after']) => entry?.mode === directoryMode;

function frozenSelection(candidates: ReadonlyMap<FileDelta, string>, readRule: ReadRule): Set<string> | undefined {
  let root: string | undefined;
  const read = (dir: string) => {
    const path = dir ? `${dir}/.gitignore` : '.gitignore';
    const rule = readRule(path);
    if (!rule?.length) return;
    if (!root) {
      // Git needs repository metadata, not an index, checkout, or candidate files.
      root = mkdtempSync(join(tmpdir(), 'conductor-ignore-'));
      const metadata = join(root, '.git');
      mkdirSync(join(metadata, 'objects'), { recursive: true });
      mkdirSync(join(metadata, 'refs'));
      writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/ignore\n');
      writeFileSync(join(metadata, 'config'), `[core]\nignoreCase = ${process.platform === 'win32'}\nexcludesFile =\n`);
    }
    if (dir) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, path), rule, { flag: 'wx' });
  };
  try {
    read('');
    const readDirectories = new Set<string>();
    for (const { path } of candidates.keys()) {
      for (let dir = parent(path); dir && !readDirectories.has(pathKey(dir)); dir = parent(dir)) {
        readDirectories.add(pathKey(dir));
        read(dir);
      }
    }
    return root === undefined ? undefined : selectGitPaths(root, '', candidates.values(), []);
  } finally {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
}

function protectIndex({ worktree, scope }: Worktree, dropped: Set<FileDelta>) {
  const byPath = new Map<string, FileDelta>();
  for (const file of dropped) if (!directory(file.after)) byPath.set(pathKey(file.path), file);
  if (!byPath.size) return;
  const indexed = records(git(worktree, ['ls-files', '--cached', '--deduplicate', '-z',
    ...(scope && process.platform !== 'win32' ? ['--', scope] : [])], { literal: true }).check());
  for (const entry of indexed) {
    const path = projectPath(scope, entry);
    if (path === undefined) continue;
    const candidate = byPath.get(pathKey(path));
    if (candidate) dropped.delete(candidate);
  }
}

function moveClosure(files: readonly FileDelta[], dropped: Set<FileDelta>) {
  const byPath = new Map(files.map(file => [file.path, file]));
  const ids = new Map<string, Set<FileDelta>>();
  const parents = new Map<FileDelta, FileDelta>();
  const children = new Map<FileDelta, Set<FileDelta>>();
  for (const file of files) {
    for (const id of [file.before?.fileId, file.after?.fileId]) {
      if (!id) continue;
      const siblings = ids.get(id);
      if (siblings) siblings.add(file); else ids.set(id, new Set([file]));
    }
    for (let dir = parent(file.path); dir; dir = parent(dir)) {
      const ancestor = byPath.get(dir);
      if (!ancestor) continue;
      parents.set(file, ancestor);
      const descendants = children.get(ancestor);
      if (descendants) descendants.add(file); else children.set(ancestor, new Set([file]));
      break;
    }
  }
  const atomicDirectories = new Set<FileDelta>();
  for (const file of children.keys()) {
    const before = file.before?.fileId, after = file.after?.fileId;
    if (directory(file.before) && (!directory(file.after) || before && after && before !== after) ||
        directory(file.after) && after && ids.get(after)!.size > 1) atomicDirectories.add(file);
  }
  // Only an eligible result in this delta can keep an otherwise ignored scaffold.
  for (const file of files) if (file.after && !dropped.has(file)) {
    for (let dir = parents.get(file); dir; dir = parents.get(dir)) if (dropped.has(dir)) {
      if (atomicDirectories.has(dir)) break;
      if (directory(dir.after)) dropped.delete(dir);
    }
  }
  // Expand rejected effects by identity and namespace, but don't bind independent siblings to new scaffolding.
  for (const file of dropped) {
    for (const id of [file.before?.fileId, file.after?.fileId]) if (id) {
      const linked = ids.get(id);
      if (linked) {
        for (const peer of linked) dropped.add(peer);
        ids.delete(id);
      }
    }
    for (const child of children.get(file) ?? []) dropped.add(child);
    const ancestor = parents.get(file);
    if (ancestor) {
      const siblings = children.get(ancestor)!;
      siblings.delete(file);
      if (!siblings.size && !ancestor.before && directory(ancestor.after)) dropped.add(ancestor);
      for (let dir: FileDelta | undefined = ancestor; dir; dir = parents.get(dir)) {
        if (atomicDirectories.has(dir)) dropped.add(dir);
      }
    }
  }
  return files.filter(file => !dropped.has(file));
}

/** Match only new untracked destinations; retain the original delta order and preimages. */
export function eligibleChanges(files: readonly FileDelta[], readRule: ReadRule, worktree?: Worktree,
  knownPaths?: ReadonlySet<string>): FileDelta[] {
  if (!files.some(file => !file.before && file.after)) return files.slice();
  const existing = new Set<string>();
  for (const file of files) if (file.before) existing.add(pathKey(file.path));
  const candidates = new Map<FileDelta, string>();
  for (const file of files) if (!file.before && file.after) {
    checkPath(file.path);
    if (isWorktreeInternal(file.path)) throw new Error(`Unsupported workspace path for Git ignore: ${file.path}`);
    const key = pathKey(file.path);
    if (!existing.has(key) && !knownPaths?.has(key)) candidates.set(file, directory(file.after) ? `${file.path}/` : file.path);
  }
  if (!candidates.size) return files.slice();
  const frozen = frozenSelection(candidates, readRule);
  const live = worktree && selectGitPaths(worktree.worktree, worktree.scope, candidates.values(), []);
  const dropped = new Set<FileDelta>();
  for (const [file, path] of candidates) {
    if (frozen && !frozen.has(path) || live && !live.has(path)) dropped.add(file);
  }
  if (worktree && dropped.size) protectIndex(worktree, dropped);
  return dropped.size ? moveClosure(files, dropped) : files.slice();
}
