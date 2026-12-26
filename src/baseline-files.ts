import { closeSync, constants, fsyncSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkPath, controlPath, decode, digest, fold, git, identity, isControl, nul, order,
  records, stat, type GitEntry } from './baseline-git.ts';

export type BaseEntry = { path: string; object: string | null; size: number; mode: number };
export type Exclusion = { path: string; reason: string; review?: true };
type Scan = { entries: BaseEntry[]; exclusions: Exclusion[]; ignore: string[] };

export function redactedPath(path: string, kind: 'review' | 'private') {
  return `${kind}-path:${digest(fold(path))}`;
}

export function isRedactedExclusion(exclusion: Exclusion) {
  return /^(?:review|private)-path:[0-9a-f]{64}$/.test(exclusion.path);
}

export function findBaselineExclusion(exclusions: readonly Exclusion[], path: string): Exclusion | undefined {
  const key = fold(path);
  let raw: Exclusion | undefined;
  let hasRedacted = false;
  for (const exclusion of exclusions) {
    if (isRedactedExclusion(exclusion)) {
      hasRedacted = true;
    } else if (!raw) {
      const scope = fold(exclusion.path);
      if (key === scope || key.startsWith(`${scope}/`)) raw = exclusion;
    }
  }
  if (hasRedacted) {
    let scope = key;
    while (scope) {
      const suffix = digest(scope);
      const match = exclusions.find(exclusion => exclusion.path === `private-path:${suffix}` || exclusion.path === `review-path:${suffix}`);
      if (match) return match;
      scope = scope.slice(0, Math.max(scope.lastIndexOf('/'), 0));
    }
  }
  return raw;
}

export const directoryMode = 0o040000;
export const fileMode = 0o100644;
export const executableMode = 0o100755;
const maxFile = 64 * 1024 * 1024;
const windows = process.platform === 'win32';
const generated = new Set(['node_modules', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.next', '.nuxt', '.turbo', '.cache', 'coverage', 'dist', 'build']);

export function privatePath(path: string) {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  if (/(?:\.|[-_])(?:example|sample|template|dist)(?:\.|$)/.test(name)) return false;
  return /^(?:\.env(?:\.|$)|\.netrc$|\.pypirc$|id_(?:rsa|dsa|ecdsa|ed25519)$|(?:credentials|secrets)\.(?:json|ya?ml|toml|env)$)/.test(name) ||
    /(?:^|[-_])private[-_]?key(?:\.|$)|\.(?:p12|pfx)$/.test(name);
}

export function possibleSecret(bytes: Buffer) {
  // This is a conservative admission check, not a general secret detector.
  const prefix = bytes.subarray(0, Math.min(bytes.length, 8192));
  const candidate = Boolean(bytes.includes('PRIVATE KEY-----') || bytes.includes('AKIA') || bytes.includes('ASIA') ||
    bytes.includes('github_pat_') || bytes.includes('ghp_') || bytes.includes('xoxb-') ||
    bytes.includes('_TOKEN') || bytes.includes('API_KEY') || bytes.includes('PASSWORD') || bytes.includes('_authToken'));
  if (!candidate || prefix.includes(0)) return false;
  return /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:ghp_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{30,}|xoxb-[a-zA-Z0-9-]{16,})\b|\b(?:[A-Z0-9_]*(?:_TOKEN|API_KEY|PASSWORD)|_authToken)\s*=\s*['"]?[a-zA-Z0-9+/_-]{24,}/.test(bytes.toString());
}

export function safeControl(root: string, create: boolean) {
  for (const path of [join(root, '.omp'), controlPath(root)]) {
    if (!stat(path) && create) mkdirSync(path, { mode: 0o700 });
    const info = stat(path);
    if (!info) break;
    if (!info.isDirectory()) throw new Error(`Cannot use linked or non-directory Conductor data at ${path}`);
  }
  return controlPath(root);
}

export function writeAtomic(path: string, data: string | Buffer, replace: boolean) {
  const temp = join(dirname(path), `.tmp-${crypto.randomUUID()}`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, data); fsyncSync(fd); }
    finally { closeSync(fd); }
    if (replace) renameSync(temp, path);
    else linkSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export type WriteObject = (bytes: Buffer, oid?: string) => string;

export function objectWriter(root: string): WriteObject {
  const control = safeControl(root, true);
  const dir = join(control, 'objects');
  if (!stat(dir)) mkdirSync(dir, { mode: 0o700 });
  if (!stat(dir)?.isDirectory()) throw new Error('The Conductor object store must be a regular directory');
  const seen = new Set<string>();
  return (bytes: Buffer, oid = digest(bytes)) => {
    if (!seen.has(oid)) {
      const path = join(dir, oid);
      const existing = stat(path);
      if (existing) {
        if (!existing.isFile() || existing.size !== BigInt(bytes.length) || digest(readFileSync(path)) !== oid) {
          throw new Error(`Corrupted Conductor object: ${oid}`);
        }
      } else {
        try { writeAtomic(path, bytes, false); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !stat(path)?.isFile() || digest(readFileSync(path)) !== oid) throw error;
        }
      }
      seen.add(oid);
    }
    return oid;
  };
}

function unchanged(before: BigIntStats, after: BigIntStats) {
  return identity(before) === identity(after) && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

export function readStable(path: string, info: BigIntStats) {
  const flags = constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW);
  const fd = openSync(path, flags);
  try {
    const current = fstatSync(fd, { bigint: true });
    if (!current.isFile() || !unchanged(info, current)) throw new Error(`Working file replaced while collecting the baseline: ${path}`);
    const bytes = readFileSync(fd);
    if (BigInt(bytes.length) !== info.size || !unchanged(info, fstatSync(fd, { bigint: true }))) {
      throw new Error(`Working file changed while collecting the baseline: ${path}`);
    }
    return bytes;
  } finally { closeSync(fd); }
}

function ignoreMap(root: string, paths: string[], dir?: string) {
  const results = new Map<string, boolean>();
  if (!paths.length) return results;
  const result = git(root, ['check-ignore', '--no-index', '--non-matching', '-v', '-z', '--stdin'], { dir, input: nul(paths) });
  if (result.code !== 0 && result.code !== 1) result.check();
  const fields = records(result.out);
  if (fields.length !== paths.length * 4) throw new Error('Git returned an incomplete ignore evaluation');
  for (let i = 0; i < fields.length; i += 4) {
    const pattern = fields[i + 2];
    if (pattern) results.set(fields[i + 3], !pattern.startsWith('!'));
  }
  return results;
}

function generatedExceptions(root: string, path: string, dir?: string) {
  const candidates = records(git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', path], { dir, literal: true }).check());
  const queries = new Set(candidates);
  for (const candidate of candidates) {
    for (let end = candidate.lastIndexOf('/'); end > path.length; end = candidate.lastIndexOf('/', end - 1)) {
      queries.add(candidate.slice(0, end + 1));
    }
  }
  const rules = ignoreMap(root, [...queries], dir);
  const allowed = new Set<string>();
  for (const candidate of candidates) {
    const leaf = candidate.endsWith('/') ? candidate.slice(0, -1) : candidate;
    const parents: string[] = [];
    for (let end = leaf.lastIndexOf('/'); end > path.length; end = leaf.lastIndexOf('/', end - 1)) parents.push(leaf.slice(0, end));
    if (rules.get(candidate) === false || parents.some(parent => rules.get(`${parent}/`) === false)) {
      allowed.add(fold(leaf));
      for (const parent of parents) allowed.add(fold(parent));
    }
  }
  return allowed;
}

export function scanWorkingTree(root: string, tracked: GitEntry[], options: {
  gitDir?: string; initial?: boolean; write?: WriteObject; identities?: Map<string, string>;
} = {}): Scan {
  const entries: BaseEntry[] = [];
  const exclusions: Exclusion[] = [];
  const ignore: string[] = [];
  const files = new Map<string, GitEntry>();
  const prefixes = new Set<string>();
  for (const entry of tracked) {
    checkPath(entry.path);
    if (entry.flag?.toUpperCase() === 'S') throw new Error(`Sparse checkout input is not available: ${entry.path}`);
    if (entry.mode !== fileMode && entry.mode !== executableMode) throw new Error(`Unsupported Git input (symlink, submodule or special mode): ${entry.path}`);
    files.set(fold(entry.path), entry);
    const parts = entry.path.split('/');
    for (let i = 1; i < parts.length; ++i) prefixes.add(fold(parts.slice(0, i).join('/')));
  }
  const initialRules = options.initial ? ignoreMap(root, ['.omp/conductor/', '.gitignore'], options.gitDir) : undefined;
  if (initialRules && initialRules.get('.omp/conductor/') === undefined) ignore.push('.omp/conductor/');
  const nested = new Set<string>();
  let dirs: { path: string; allowed?: Set<string> }[] = [{ path: '' }];
  while (dirs.length) {
    const batch = dirs.flatMap(({ path: dir, allowed }) => {
      const names = readdirSync(join(root, dir), { withFileTypes: true });
      if (dir && names.some(name => /^\.git$/i.test(name.name))) {
        if (prefixes.has(fold(dir))) throw new Error(`Tracked content is covered by a nested repository: ${dir}`);
        nested.add(dir);
        exclusions.push({ path: redactedPath(dir, 'review'), reason: 'Nested Git repository', review: true });
        return [];
      }
      return names.filter(name => !/^\.git$/i.test(name.name)).map(name => ({
        path: dir ? `${dir}/${name.name}` : name.name, dir: name.isDirectory(), allowed,
      }));
    });
    const ignores = ignoreMap(root, batch.filter(({ path }) => !isControl(path) && !files.has(fold(path)) && !prefixes.has(fold(path)))
      .map(({ path, dir }) => dir ? `${path}/` : path), options.gitDir);
    const next: typeof dirs = [];
    const seen = new Map<string, string>();
    for (const item of batch) {
      const { path } = item;
      if (isControl(path)) { exclusions.push({ path, reason: 'Conductor control data' }); continue; }
      const key = fold(path);
      const tracked = files.get(key);
      const parentsTracked = prefixes.has(key);
      const lookup = item.dir ? `${path}/` : path;
      const rule = ignores.get(lookup);
      if (privatePath(path)) {
        exclusions.push({ path: redactedPath(path, 'private'), reason: 'Local environment or credential file' });
        if (options.initial && rule === undefined && /^(\.env(?:\.(?:local|development|production|test))?|\.netrc|\.pypirc)$/.test(path)) {
          ignore.push(lookup);
        }
        continue;
      }
      if (rule) { exclusions.push({ path, reason: 'Git ignore rule' }); continue; }
      let allowed = item.allowed;
      if (allowed && !tracked && !parentsTracked && !allowed.has(key)) {
        exclusions.push({ path, reason: 'Generated output outside an explicit Git exception' });
        continue;
      }
      const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
      if (item.dir && !allowed && rule !== false && generated.has(name)) {
        allowed = generatedExceptions(root, path, options.gitDir);
        if (!allowed.size && !parentsTracked && !tracked) {
          // A new blanket rule could disable a negation for a file not on disk yet.
          exclusions.push({ path, reason: 'Generated, dependency or cache directory' });
          continue;
        }
      }
      const info = stat(join(root, path));
      if (!info) throw new Error(`Working path vanished while collecting the baseline: ${path}`);
      if (!info.isDirectory() && !info.isFile()) {
        if (tracked || parentsTracked || path === '.gitignore') throw new Error(`Git input is a symlink, junction or special file: ${path}`);
        exclusions.push({ path: redactedPath(path, 'review'), reason: 'Symlink, junction or special file', review: true });
        continue;
      }
      checkPath(path);
      const previous = seen.get(key);
      if (previous && previous !== path) throw new Error(`Ambiguous path casing: ${previous}, ${path}`);
      seen.set(key, path);
      if (info.isDirectory()) {
        next.push({ path, allowed });
        entries.push({ path, mode: directoryMode, size: 0, object: null });
        options.identities?.set(path, identity(info));
        continue;
      }
      if (info.size > BigInt(maxFile)) {
        if (tracked) throw new Error(`Tracked working file is too large for this baseline: ${path}`);
        exclusions.push({ path: redactedPath(path, 'review'), reason: 'Unclassified large file', review: true });
        continue;
      }
      const bytes = readStable(join(root, path), info);
      if (possibleSecret(bytes)) {
        exclusions.push({ path: redactedPath(path, 'review'), reason: 'Possible credential in file contents', review: true });
        continue;
      }
      const object = digest(bytes);
      const mode = windows ? tracked?.mode ?? fileMode : (info.mode & 0o100n ? executableMode : fileMode);
      options.write?.(bytes, object);
      entries.push({ path, mode, size: bytes.length, object });
      options.identities?.set(path, identity(info));
    }
    dirs = next;
  }
  const hasOmpInput = entries.some(entry => /^\.omp\//i.test(entry.path));
  return { entries: entries.filter(entry => !nested.has(entry.path) && (hasOmpInput || !/^\.omp$/i.test(entry.path))).sort(order),
    exclusions: exclusions.sort(order), ignore: initialRules?.get('.gitignore') === true ? [] : ignore.sort() };
}

export function readGitObjects(worktree: string, requested: GitEntry[], format: string, write: WriteObject) {
  const oids = [...new Set(requested.map(entry => entry.oid))];
  const objects = new Map<string, { object: string; size: number }>();
  visitGitBlobs(worktree, oids, format, (oid, data) => {
    if (!possibleSecret(data)) objects.set(oid, { object: write(data), size: data.length });
  });
  return objects;
}

export function visitGitBlobs(worktree: string, oids: string[], format: string, visit: (oid: string, bytes: Buffer) => void) {
  if (!oids.length) return;
  const info = git(worktree, ['cat-file', '--batch-check'], { input: `${oids.join('\n')}\n` }).text().split('\n');
  let batch: string[] = [];
  let total = 0;
  function flush() {
    if (!batch.length) return;
    const bytes = git(worktree, ['cat-file', '--batch'], { input: `${batch.join('\n')}\n` }).check();
    let offset = 0;
    for (const desired of batch) {
      const end = bytes.indexOf(10, offset);
      const [oid, type, sizeText] = bytes.toString('ascii', offset, end).split(' ');
      const size = Number(sizeText);
      const start = end + 1;
      if (oid !== desired || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || bytes[start + size] !== 10) {
        throw new Error(`Cannot read Git baseline blob ${desired}`);
      }
      visit(oid, bytes.subarray(start, start + size));
      offset = start + size + 1;
    }
    batch = [];
    total = 0;
  }
  for (const [i, oid] of oids.entries()) {
    const [name, type, sizeText] = info[i]?.split(' ') ?? [];
    const size = Number(sizeText);
    if (name !== oid || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || size > maxFile ||
      oid.length !== (format === 'sha1' ? 40 : 64)) throw new Error(`Unsupported or unavailable Git baseline blob: ${oid}`);
    if (total + size > maxFile || batch.length >= 4096) flush();
    batch.push(oid);
    total += size;
  }
  flush();
}

export function ignoreAfter(before: Buffer | undefined, paths: string[]) {
  if (!paths.length) return before;
  const eol = before?.includes('\r\n') ? '\r\n' : '\n';
  const rules = paths.map(path => `/${path.replace(/[!#*?\[\]\\]/g, '\\$&')}`);
  const add = Buffer.from(`${before?.length && before.at(-1) !== 10 ? eol : ''}${rules.join(eol)}${eol}`);
  return before ? Buffer.concat([before, add]) : add;
}

export function checkedIgnoreText(before: Buffer | undefined) {
  if (before?.includes(0)) throw new Error('Cannot safely supplement a binary .gitignore');
  if (before) decode(before);
  return before;
}
