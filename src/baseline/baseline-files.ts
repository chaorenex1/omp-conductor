import { closeSync, constants, fsyncSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkPath, controlPath, decode, digest, fold, git, gitBufferLimit, identity, isWorktreeInternal, order,
  relativePosix, stat, type GitEntry } from './baseline-git.ts';

export type BaseEntry = { path: string; object: string | null; size: number; mode: number };
export type Exclusion = { path: string; reason: string; review?: true; directory?: true };
type Scan = { entries: BaseEntry[]; exclusions: Exclusion[] };

export function findBaselineExclusion(exclusions: readonly Exclusion[], path: string): Exclusion | undefined {
  const key = fold(path);
  return exclusions.find(exclusion => {
    const scope = fold(exclusion.path);
    return key === scope || key.startsWith(`${scope}/`);
  });
}

export const directoryMode = 0o040000;
export const fileMode = 0o100644;
export const executableMode = 0o100755;
const windows = process.platform === 'win32';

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
  return identity(before) === identity(after) && before.mode === after.mode && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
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

export function scanWorkingTree(root: string, tracked: readonly GitEntry[], options: {
  write?: WriteObject; identities?: Map<string, string>; versions?: Map<string, string>; internal?: (path: string) => boolean;
} = {}): Scan {
  const entries: BaseEntry[] = [], exclusions: Exclusion[] = [];
  const files = new Map<string, GitEntry>();
  const internal = options.internal ?? isWorktreeInternal;
  for (const entry of tracked) {
    if (internal(entry.path)) continue;
    checkPath(entry.path);
    if (entry.flag?.toUpperCase() === 'S') throw new Error(`Sparse checkout input is not available: ${entry.path}`);
    if (entry.mode !== fileMode && entry.mode !== executableMode) throw new Error(`Unsupported Git input (symlink, submodule or special mode): ${entry.path}`);
    files.set(fold(entry.path), entry);
  }
  const stack: { path: string; info?: BigIntStats }[] = [{ path: '' }];
  while (stack.length) {
    const { path: dir, info: queued } = stack.pop()!;
    const fullDir = join(root, dir);
    const original = stat(fullDir);
    if (!original?.isDirectory() || (queued && identity(queued) !== identity(original)) ||
      fold(relativePosix(root, realpathSync.native(fullDir))) !== fold(dir)) {
      throw new Error(`Working directory changed while collecting: ${dir || root}`);
    }
    if (dir && stat(join(fullDir, '.git'))) {
      exclusions.push({ path: dir, reason: 'Nested Git repository', review: true, directory: true });
      continue;
    }
    const children = readdirSync(fullDir, { encoding: 'buffer' });
    if (dir) {
      entries.push({ path: dir, mode: directoryMode, size: 0, object: null });
      options.identities?.set(dir, identity(original));
    }
    const seen = new Set<string>();
    for (const name of children) {
      let leaf: string;
      try { leaf = decode(name); }
      catch {
        throw new Error(`Unsupported non-UTF-8 workspace name in ${dir || '.'}: ${name.toString('hex')}`);
      }
      const path = dir ? `${dir}/${leaf}` : leaf;
      if (internal(path)) continue;
      try { checkPath(path); }
      catch (error) {
        exclusions.push({ path, reason: (error as Error).message, review: true });
        continue;
      }
      const key = fold(path);
      if (seen.has(key)) throw new Error(`Ambiguous path casing: ${path}`);
      seen.add(key);
      const absolute = join(root, path);
      const info = stat(absolute);
      if (!info) throw new Error(`Working path vanished while collecting: ${path}`);
      if (info.isDirectory()) {
        stack.push({ path, info });
      } else if (info.isFile()) {
        const bytes = readStable(absolute, info);
        const object = digest(bytes);
        options.write?.(bytes, object);
        const mode = windows ? files.get(key)?.mode ?? fileMode : (info.mode & 0o100n ? executableMode : fileMode);
        entries.push({ path, mode, size: bytes.length, object });
        options.identities?.set(path, identity(info));
        options.versions?.set(path, `${info.mtimeNs}:${info.ctimeNs}`);
      } else {
        exclusions.push({ path, reason: 'Symlink, junction or special file', review: true });
      }
    }
    const after = stat(fullDir);
    if (!after?.isDirectory() || !unchanged(original, after)) throw new Error(`Working directory changed while collecting: ${dir || root}`);
  }
  // A container created solely for control data is not a workspace input.
  const omp = entries.findIndex(entry => /^\.omp$/i.test(entry.path) && entry.mode === directoryMode);
  if (omp >= 0 && !entries.some(entry => /^\.omp\//i.test(entry.path))) {
    options.identities?.delete(entries[omp]!.path);
    entries.splice(omp, 1);
  }
  return { entries: entries.sort(order), exclusions: exclusions.sort(order) };
}

export function readGitObjects(worktree: string, requested: GitEntry[], format: string, write: WriteObject) {
  const oids = [...new Set(requested.map(entry => entry.oid))];
  const objects = new Map<string, { object: string; size: number }>();
  visitGitBlobs(worktree, oids, format, (oid, data) => {
    objects.set(oid, { object: write(data), size: data.length });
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
    if (name !== oid || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 ||
      oid.length !== (format === 'sha1' ? 40 : 64)) throw new Error(`Unsupported or unavailable Git baseline blob: ${oid}`);
    const packetSize = size + 128; // Batch header and trailing newline.
    if (total + packetSize > gitBufferLimit || batch.length >= 4096) flush();
    if (packetSize > gitBufferLimit) {
      const bytes = git(worktree, ['cat-file', 'blob', oid], { maxBuffer: size + 1 }).check();
      if (bytes.length !== size) throw new Error(`Cannot read Git baseline blob ${oid}`);
      visit(oid, bytes);
      continue;
    }
    batch.push(oid);
    total += packetSize;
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
