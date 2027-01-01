import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const utf8 = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
export const directoryMode = 0o040000;
export const decode = (bytes: Buffer) => utf8.decode(bytes);
export const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
export const nul = (paths: string[]) => paths.length ? `${paths.join('\0')}\0` : '';
export const records = (bytes: Buffer) => bytes.length ? decode(bytes).slice(0, -1).split('\0') : [];
export const fold = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
export const order = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
export const relativePosix = (root: string, path: string) => relative(root, path).split(sep).join('/');
export const controlPath = (root: string) => join(root, '.omp', 'conductor');

export function stat(path: string) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export function identity(info: BigIntStats) {
  // A Windows file's creation time can be changed through an attributes-only
  // handle even while the file itself is protected from writes and deletion.
  return process.platform === 'win32' ? `${info.dev}:${info.ino}` : `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

export function directoryIdentity(path: string) {
  const info = stat(path);
  if (!info?.isDirectory() || info.ino === 0n) throw new Error(`Cannot establish directory identity: ${path}`);
  return identity(info);
}

export function optionalFile(path: string) {
  const info = stat(path);
  if (!info) return;
  if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
  return readFileSync(path);
}

export function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  return { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}

export const gitBufferLimit = 96 * 1024 * 1024;

export function git(cwd: string, args: string[], options: {
  input?: string | Buffer; literal?: boolean; maxBuffer?: number; output?: number;
} = {}) {
  const result = spawnSync('git', [
    '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false',
    ...(options.literal ? ['--literal-pathspecs'] : []), ...args,
  ], {
    cwd, env: gitEnv(), input: options.input,
    ...(options.output === undefined ? {} : { stdio: ['pipe' as const, options.output, 'pipe' as const] }),
    windowsHide: true, maxBuffer: options.maxBuffer ?? gitBufferLimit,
  });
  if (result.error) throw new Error(`Cannot run Git (${args[0]}): ${result.error.message}`);
  const out = result.stdout ?? Buffer.alloc(0);
  const detail = result.stderr.toString().trim();
  return { code: result.status, detail, out, check() {
    if (result.status !== 0) throw new Error(`Git ${args[0]} failed (${result.status ?? result.signal}): ${detail || 'no diagnostic'}`);
    return out;
  }, text() { return decode(this.check()).trimEnd(); } };
}

export type GitRepository = {
  worktree: string;
  gitDir: string;
  commonDir: string;
  scope: string;
  objectFormat: 'sha1' | 'sha256';
  worktreeIdentity: string;
  gitIdentity: string;
  commonIdentity: string;
  indexPath: string;
};

export type RepositoryState = { root: string; rootIdentity: string } & (
  { kind: 'existing'; targetRef: string; head: string; repository: GitRepository } |
  { kind: 'unborn'; targetRef: string; head: null; repository: GitRepository } |
  { kind: 'unmanaged'; targetRef?: undefined; head: null; repository?: undefined }
);

export function inspectRepository(path: string): RepositoryState {
  const root = realpathSync(path);
  const rootIdentity = directoryIdentity(root);
  const probe = git(root, ['rev-parse', '--absolute-git-dir']);
  if (probe.code !== 0) {
    // Git distinguishes reaching / from stopping at a mount boundary (e.g.
    // tmpfs). Only its two C-locale absence diagnostics permit the marker scan.
    const absent = probe.detail === 'fatal: not a git repository (or any of the parent directories): .git' ||
      /^fatal: not a git repository \(or any parent up to mount point \/[^\r\n]*\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/.test(probe.detail);
    if (probe.code !== 128 || !absent) probe.check();
    // Git can silently climb past an invalid .git, including one in an ancestor.
    for (let dir = root;; dir = dirname(dir)) {
      if (stat(join(dir, '.git')) || (stat(join(dir, 'HEAD')) && stat(join(dir, 'objects')) && stat(join(dir, 'refs')))) {
        throw new Error(`Unrecognized or damaged Git repository at ${dir}`);
      }
      if (dirname(dir) === dir) break;
    }
    return { kind: 'unmanaged', root, rootIdentity, head: null };
  }
  if (git(root, ['rev-parse', '--is-inside-work-tree']).text() !== 'true') throw new Error('A non-bare Git working tree is required');
  const worktree = realpathSync(git(root, ['rev-parse', '--show-toplevel']).text());
  const scope = relativePosix(worktree, root);
  if (scope === '..' || scope.startsWith('../') || isAbsolute(scope)) throw new Error('The project is outside the Git working tree');
  if (scope && isWorktreeInternal(scope)) throw new Error('The project root is inside Git metadata or Conductor control data');
  for (let dir = root; fold(dir) !== fold(worktree); dir = dirname(dir)) {
    if (stat(join(dir, '.git'))) throw new Error(`Invalid nested Git metadata at ${dir}`);
  }
  const gitDir = realpathSync(probe.text());
  const commonDir = realpathSync(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).text());
  const objectFormat = git(root, ['rev-parse', '--show-object-format']).text();
  if (objectFormat !== 'sha1' && objectFormat !== 'sha256') throw new Error(`Unsupported Git object format: ${objectFormat}`);
  const indexPath = resolve(git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).text());
  const repository: GitRepository = { worktree, scope, gitDir, commonDir, objectFormat, indexPath,
    worktreeIdentity: directoryIdentity(worktree), gitIdentity: directoryIdentity(gitDir), commonIdentity: directoryIdentity(commonDir) };
  const symbol = git(root, ['symbolic-ref', '--quiet', 'HEAD']);
  if (symbol.code === 1) throw new Error('No Git baseline: HEAD is detached. Check out a local branch before starting a team.');
  const targetRef = symbol.text();
  const headSymbol = git(root, ['symbolic-ref', '--quiet', '--no-recurse', 'HEAD']).text();
  if (!targetRef.startsWith('refs/heads/') || targetRef !== headSymbol) throw new Error('Git HEAD does not directly name a local branch');
  const state = { root, rootIdentity, targetRef, repository };
  for (const name of ['MERGE_HEAD', 'AUTO_MERGE', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START']) {
    if (stat(join(gitDir, name))) throw new Error(`Git operation in progress (${name}); resolve it before preparing a baseline`);
  }
  if (git(worktree, ['ls-files', '--unmerged', '-z']).check().length) throw new Error('Git index contains unresolved conflicts');
  const ref = git(root, ['show-ref', '--exists', targetRef]);
  if (ref.code === 2) return { ...state, kind: 'unborn', head: null };
  ref.check();
  const head = git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).text();
  if (head !== git(root, ['rev-parse', '--verify', targetRef]).text()) throw new Error('Git HEAD does not directly reference a commit');
  return { ...state, kind: 'existing', head };
}

export function projectPath(scope: string, path: string) {
  if (!scope) return path;
  return fold(path).startsWith(`${fold(scope)}/`) ? path.slice(scope.length + 1) : undefined;
}

export function checkPath(path: string) {
  if (path.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part) ||
    /[\\<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error(`Unsupported portable workspace path: ${JSON.stringify(path)}`);
  }
}

export const isControl = (path: string) => /(?:^|\/)\.omp\/conductor(?:\/|$)/i.test(path);
export const isWorktreeInternal = (path: string) => isControl(path) || /(?:^|\/)\.git(?:\/|$)/i.test(path);

export function worktreeBoundary(root: string, ...locations: (string | undefined)[]): (path: string) => boolean {
  const hidden = locations.flatMap(location => {
    if (!location) return [];
    const path = relativePosix(root, location);
    return path && path !== '..' && !path.startsWith('../') && !isAbsolute(path) ? [fold(path)] : [];
  });
  return path => {
    if (isWorktreeInternal(path)) return true;
    const key = fold(path);
    return hidden.some(dir => key === dir || key.startsWith(`${dir}/`));
  };
}

/** Git supplies the effective rule, including negations and rules outside the project scope. */
function gitIgnorePatterns(worktree: string, paths: string[]): Map<string, string> {
  const patterns = new Map<string, string>();
  if (!paths.length) return patterns;
  const result = git(worktree, ['check-ignore', '--no-index', '--non-matching', '-v', '-z', '--stdin'], { input: nul(paths) });
  if (result.code !== 0 && result.code !== 1) result.check();
  if (result.detail) throw new Error(`Cannot verify Git ignore rules: ${result.detail}`);
  // Git patterns are bytes; only the leading negation and the echoed path are used.
  const fields = result.out.toString('utf8').slice(0, -1).split('\0');
  if (fields.length !== paths.length * 4) throw new Error('Git returned an incomplete ignore evaluation');
  for (let i = 0; i < fields.length; i += 4) {
    if (fields[i + 3] !== paths[i / 4]) throw new Error('Git returned an unexpected path in its ignore evaluation');
    if (fields[i + 2]) patterns.set(fields[i + 3], fields[i + 2]);
  }
  return patterns;
}

/** Inputs are project-relative. Deletions and both ends of renames are evaluated independently. */
export function selectGitPaths(worktree: string, scope: string, paths: Iterable<string>, tracked: Iterable<GitEntry>): Set<string> {
  const known = new Set(Array.from(tracked, entry => fold(entry.path)));
  const prefix = scope ? `${scope}/` : '';
  const selected = new Set<string>(), unknown = new Set<string>();
  for (const path of paths) {
    if (isWorktreeInternal(path)) continue;
    if (known.has(fold(path))) selected.add(path);
    else unknown.add(path);
  }
  const patterns = gitIgnorePatterns(worktree, Array.from(unknown, path => `${prefix}${path}`));
  for (const path of unknown) {
    const pattern = patterns.get(`${prefix}${path}`);
    if (!pattern || pattern.startsWith('!')) selected.add(path);
  }
  return selected;
}

export type GitEntry = { path: string; oid: string; mode: number; flag?: string; stage?: number };

export function indexEntries(cwd: string, scope: string): GitEntry[] {
  const constrained = !!scope && process.platform !== 'win32';
  const entries = records(git(cwd, ['ls-files', '-v', '--stage', '-z', ...(constrained ? ['--', scope] : [])],
    { literal: constrained }).check());
  return entries.flatMap(line => {
    const tab = line.indexOf('\t');
    const [flag, mode, oid, stage] = line.slice(0, tab).split(' ');
    const path = projectPath(scope, line.slice(tab + 1));
    return path === undefined || isWorktreeInternal(path) ? [] : [{ path, oid, mode: parseInt(mode, 8), flag, stage: Number(stage) }];
  }).sort(order);
}

function checkedOid(repository: GitRepository, oid: string) {
  const length = repository.objectFormat === 'sha1' ? 40 : 64;
  if (oid.length !== length || !/^[0-9a-f]+$/.test(oid)) throw new Error(`Invalid Git object ID: ${JSON.stringify(oid)}`);
  return oid;
}

function repositoryArgs(repository: GitRepository) {
  return [`--git-dir=${repository.gitDir}`, `--work-tree=${repository.worktree}`];
}

export function commitTree(repository: GitRepository, head: string | null) {
  return head === null ? null : checkedOid(repository, git(repository.worktree, [
    ...repositoryArgs(repository), 'rev-parse', '--verify', '--end-of-options', `${checkedOid(repository, head)}^{tree}`,
  ]).text());
}

export function headEntries(repository: GitRepository, tree: string | null): GitEntry[] {
  if (tree === null) return [];
  const { worktree, scope } = repository;
  const constrained = !!scope && process.platform !== 'win32';
  const result = git(worktree, [...repositoryArgs(repository), 'ls-tree', '-r', '-z', '--full-tree',
    checkedOid(repository, tree), ...(constrained ? ['--', scope] : [])], { literal: constrained });
  let matchedScope: string | undefined;
  return records(result.check()).flatMap(line => {
    const tab = line.indexOf('\t');
    const [mode, , oid] = line.slice(0, tab).split(' ');
    const name = line.slice(tab + 1);
    const path = projectPath(scope, name);
    if (path === undefined || isWorktreeInternal(path)) return [];
    if (scope && !constrained) {
      const prefix = name.slice(0, scope.length);
      if (matchedScope !== undefined && prefix !== matchedScope) throw new Error(`Ambiguous Git project scope casing: ${scope}`);
      matchedScope = prefix;
    }
    return [{ path, oid: checkedOid(repository, oid), mode: parseInt(mode, 8) }];
  }).sort(order);
}
