import { afterAll, expect, test } from 'bun:test';
import { dlopen, read, type Pointer } from 'bun:ffi';
import { closeSync, constants as fs, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { constants as os, tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { directoryMode, executableMode, fileMode } from '../src/baseline/baseline-files.ts';
import { digest, git } from '../src/baseline/baseline-git.ts';
import type { FileDelta } from '../src/collaboration/contribution-replay.ts';
import { PosixWorktree } from '../src/publication/posix-worktree.ts';
import { writeContent } from '../src/storage/content-objects.ts';
import { processIdentity, processStopped } from '../src/storage/process-identity.ts';
import { inspectDisk, inspectPublicationDisk, protectDisk } from '../src/publication/protected-disk.ts';
import { worktreeCapabilities } from '../src/publication/worktree-capabilities.ts';

const darwin = process.platform === 'darwin';
const unix = darwin || process.platform === 'linux';
const lp64 = process.arch === 'x64' || process.arch === 'arm64';
const posix = test.skipIf(!unix || !lp64);
const trace: object[] = [];
const files: object[] = [];
const gate: object[] = [];
const log = (event: string, details: object = {}) => trace.push({ event, elapsedMs: performance.now(), ...details });

async function fixture(run: (root: string) => void | Promise<void>) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'conductor-p3-protection-'));
  try {
    log('fixture-volume', worktreeCapabilities(root));
    await run(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// This code invokes intentionally insufficient primitives only in disposable fixtures.
// Neither these mutations nor their positive results authorize real worktree publication.
const createSignature = { args: ['i32', 'ptr', 'i32', 'u32'], returns: 'i32' } as const;
const moveSignature = { args: ['i32', 'ptr', 'i32', 'ptr', 'u32'], returns: 'i32' } as const;
const common = {
  mkdirat: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
  flock: { args: ['i32', 'i32'], returns: 'i32' },
} as const;
const errnoSignature = { args: [], returns: 'ptr' } as const;
const cstr = (name: string) => Buffer.from(`${name}\0`);

function nativeResult(result: number, errno: Pointer | bigint | null) {
  return result === -1 ? { errno: errno ? read.i32(errno) : -1 } : { result };
}

function primitives() {
  if (darwin) {
    // The kernel wrapper has fixed arguments; Darwin arm64's variadic openat uses a different ABI.
    const lib = dlopen('/usr/lib/libSystem.B.dylib', { ...common, __openat: createSignature, renameatx_np: moveSignature, __error: errnoSignature });
    const api = lib.symbols, errno = api.__error();
    return {
      create: (fd: number, name: string) => nativeResult(api.__openat(fd, cstr(name), fs.O_CREAT | fs.O_EXCL | fs.O_WRONLY | fs.O_NOFOLLOW | 0x1000000, 0o600), errno),
      lock: (fd: number) => nativeResult(api.flock(fd, 6), errno), // LOCK_EX | LOCK_NB
      mkdir: (fd: number, name: string) => nativeResult(api.mkdirat(fd, cstr(name), 0o700), errno),
      move: (fd: number, from: string, to: string) => nativeResult(api.renameatx_np(fd, cstr(from), fd, cstr(to), 4), errno), // RENAME_EXCL
      close: () => lib.close(),
    };
  }
  const lib = dlopen('libc.so.6', { ...common, openat: createSignature, renameat2: moveSignature, __errno_location: errnoSignature });
  const api = lib.symbols, errno = api.__errno_location();
  return {
    create: (fd: number, name: string) => nativeResult(api.openat(fd, cstr(name), fs.O_CREAT | fs.O_EXCL | fs.O_WRONLY | fs.O_NOFOLLOW | 0x80000, 0o600), errno),
    lock: (fd: number) => nativeResult(api.flock(fd, 6), errno), // LOCK_EX | LOCK_NB
    mkdir: (fd: number, name: string) => nativeResult(api.mkdirat(fd, cstr(name), 0o700), errno),
    move: (fd: number, from: string, to: string) => nativeResult(api.renameat2(fd, cstr(from), fd, cstr(to), 1), errno), // RENAME_NOREPLACE
    close: () => lib.close(),
  };
}

function competitor(root: string, body: string) {
  const result = Bun.spawnSync([process.execPath, '-e', `
    import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
    ${body}
  `], { cwd: root });
  log('external-process', { action: body, exitCode: result.exitCode, stderr: result.stderr.toString() });
  expect(result.stderr.toString()).toBe('');
  expect(result.exitCode).toBe(0);
}

const inode = (root: string, path: string) => lstatSync(join(root, path), { bigint: true }).ino.toString(16);

posix('T-A121: exclusive file and directory creation reject the competing name, but do not protect the created name', () => fixture(root => {
  const probe = new PosixWorktree(root);
  const api = primitives();
  let created: number | undefined;
  try {
    const observation = probe.verify();
    const fresh = api.create(probe.rootFd, 'file');
    log('exclusive-file-created', { fresh, observation });
    if (fresh.result === undefined) throw new Error(`O_EXCL failed in ${probe.volume().fileSystem}: ${fresh.errno}`);
    created = fresh.result;
    expect(api.mkdir(probe.rootFd, 'dir')).toEqual({ result: 0 });
    writeFileSync(created, 'original');
    const initial = inode(root, 'file');
    expect(fstatSync(created, { bigint: true }).ino.toString(16)).toBe(initial);
    for (const name of ['race-file', 'race-dir', 'race-symlink']) expect(readdirSync(root)).not.toContain(name);
    log('compare-absent-before-competitor');
    competitor(root, `writeFileSync('race-file', 'third'); mkdirSync('race-dir');
      symlinkSync('file', 'race-symlink'); renameSync('file', 'retired'); writeFileSync('file', 'new name occupant');`);
    const conflicts = [api.create(probe.rootFd, 'race-file'), api.mkdir(probe.rootFd, 'race-dir'), api.create(probe.rootFd, 'race-symlink')];
    log('exclusive-name-conflicts', { conflicts });
    expect(conflicts).toEqual(Array(3).fill({ errno: os.errno.EEXIST }));
    expect(readFileSync(join(root, 'race-file'), 'utf8')).toBe('third');
    const aliases = lstatSync(join(root, 'RACE-FILE'), { throwIfNoEntry: false }) !== undefined;
    const alias = api.create(probe.rootFd, 'RACE-FILE');
    if (alias.result !== undefined) closeSync(alias.result);
    expect(alias).toEqual(aliases ? { errno: os.errno.EEXIST } : { result: expect.any(Number) });
    log('exclusive-create-kernel-equivalence', { aliases, alias });
    expect(readFileSync(join(root, 'retired'), 'utf8')).toBe('original');
    expect(readFileSync(join(root, 'file'), 'utf8')).toBe('new name occupant');
    expect(inode(root, 'file')).not.toBe(initial);
    expect(fstatSync(created, { bigint: true }).ino.toString(16)).toBe(initial);
    files.push({ scenario: 'create', originalInode: initial, newInode: inode(root, 'file'), competingBytes: readFileSync(join(root, 'race-file'), 'utf8') });
  } finally {
    if (created !== undefined) closeSync(created);
    api.close();
    probe.close();
    log('released-create-observation');
  }
}));

posix('T-A121: a no-replace move preserves an occupied destination but does not compare the source inode', () => fixture(root => {
  writeFileSync(join(root, 'file'), 'original');
  mkdirSync(join(root, 'dir'));
  writeFileSync(join(root, 'dir', 'child'), 'child');
  const api = primitives();
  const probe = new PosixWorktree(root);
  try {
    const fd = probe.rootFd;
    const file = inode(root, 'file'), dir = inode(root, 'dir');
    const movedFile = api.move(fd, 'file', 'moved-file'), movedDir = api.move(fd, 'dir', 'moved-dir');
    log('no-replace-success', { movedFile, movedDir });
    expect(movedFile).toEqual({ result: 0 });
    expect(movedDir).toEqual({ result: 0 });
    expect(inode(root, 'moved-file')).toBe(file);
    expect(inode(root, 'moved-dir')).toBe(dir);
    expect(readFileSync(join(root, 'moved-dir', 'child'), 'utf8')).toBe('child');
    writeFileSync(join(root, 'source'), 'source');
    const source = inode(root, 'source');
    expect(readdirSync(root)).not.toContain('dest-file');
    expect(readdirSync(root)).not.toContain('dest-dir');
    log('compared-move-source', { source });
    competitor(root, `writeFileSync('dest-file', 'third'); mkdirSync('dest-dir');
      renameSync('source', 'source-old'); writeFileSync('source', 'source');`);
    const fileDenied = api.move(fd, 'moved-file', 'dest-file'), dirDenied = api.move(fd, 'moved-dir', 'dest-dir');
    expect(fileDenied).toEqual({ errno: os.errno.EEXIST });
    expect(dirDenied).toEqual({ errno: os.errno.EEXIST });
    expect(readFileSync(join(root, 'dest-file'), 'utf8')).toBe('third');
    expect(inode(root, 'moved-file')).toBe(file);
    expect(inode(root, 'moved-dir')).toBe(dir);
    expect(inode(root, 'source')).not.toBe(source);
    const third = inode(root, 'source');
    const unguarded = api.move(fd, 'source', 'unguarded-dest');
    log('no-replace-scope', { fileDenied, dirDenied, unguarded });
    expect(unguarded).toEqual({ result: 0 });
    expect(inode(root, 'unguarded-dest')).toBe(third);
    expect(inode(root, 'source-old')).toBe(source);
    files.push({ scenario: 'move', comparedSource: source, movedSource: inode(root, 'unguarded-dest'),
      competingBytes: readFileSync(join(root, 'dest-file'), 'utf8') });
  } finally { probe.close(); api.close(); log('released-move-observation'); }
}));

posix('T-A121: pins do not stop content writers, name reoccupation, or parent substitution; observed binding loss stays failed', () => fixture(root => {
  const project = join(root, 'parent', 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'file'), 'before');
  writeFileSync(join(project, 'deleted'), 'gone');
  const fd = openSync(join(project, 'file'), 'r+');
  const probe = new PosixWorktree(project);
  const api = primitives();
  try {
    const original = probe.verify();
    const originalFile = inode(project, 'file');
    expect(api.lock(fd)).toEqual({ result: 0 });
    expect(api.lock(probe.rootFd)).toEqual({ result: 0 });
    log('advisory-locks-held', { path: project });
    rmSync(join(project, 'deleted'));
    expect(readdirSync(project)).not.toContain('deleted');
    log('compared-parent-content-and-absence', { original, originalFile });
    competitor(project, `writeFileSync('file', 'changed by independent writer'); writeFileSync('deleted', 'reoccupied');`);
    expect(readFileSync(fd, 'utf8')).toBe('changed by independent writer');
    expect(readFileSync(join(project, 'deleted'), 'utf8')).toBe('reoccupied');
    expect(probe.verify()).toEqual(original); // The directory alone does not tell us about content or other names.
    competitor(root, `renameSync('parent', 'old'); mkdirSync('parent/project', { recursive: true });`);
    const unguarded = api.mkdir(probe.rootFd, 'stale-parent-only');
    expect(unguarded).toEqual({ result: 0 });
    expect(readdirSync(project)).toEqual([]);
    expect(readdirSync(join(root, 'old', 'project'))).toContain('stale-parent-only');
    const replacement = worktreeCapabilities(project);
    expect(replacement.parentChain.at(-1)?.fileId).not.toBe(original.fileId);
    expect(() => probe.verify()).toThrow(expect.objectContaining({ signal: 'identity-changed' }));
    log('observed-protection-loss', { original, replacement: replacement.parentChain.at(-1), unguarded });
    renameSync(join(root, 'parent'), join(root, 'new'));
    renameSync(join(root, 'old'), join(root, 'parent'));
    expect(() => probe.verify()).toThrow(expect.objectContaining({ signal: 'identity-changed' }));
    files.push({ scenario: 'parent-substitution', original, replacement: replacement.parentChain.at(-1),
      externalContents: readFileSync(join(project, 'file'), 'utf8'), reoccupied: readFileSync(join(project, 'deleted'), 'utf8') });
  } finally { closeSync(fd); probe.close(); api.close(); log('released-binding-observation'); }
  expect(() => probe.verify()).toThrow(expect.objectContaining({ signal: 'handle-loss' }));
}));

posix('publishes a mixed batch under one worktree lock, reopens the journal and leaves HEAD and the index untouched', () => fixture(async root => {
  writeFileSync(join(root, 'replace'), 'old');
  writeFileSync(join(root, 'delete'), 'remove');
  writeFileSync(join(root, 'source'), 'move');
  git(root, ['init', '--initial-branch=main']).check();
  git(root, ['add', '.']).check();
  git(root, ['-c', 'user.name=Conductor Test', '-c', 'user.email=author@example.com', 'commit', '-m', 'base']).check();
  const user = join(root, 'user');
  writeFileSync(user, 'User staged version');
  git(root, ['add', '--', 'user']).check();
  writeFileSync(user, 'User worktree version');
  const baseline = prepareBaseline(root, { legacyCapture: true });
  expect(baseline.worktreeCapabilities?.issue).toBeNull();
  const before = (path: string) => baseline.entries.find(entry => entry.path === path)!;
  const entry = (path: string, bytes: string) => ({ path, mode: fileMode, size: Buffer.byteLength(bytes), object: writeContent(root, Buffer.from(bytes)) });
  const moved = { ...before('source'), fileId: 'fixture-move' };
  const deltas: FileDelta[] = [
    { path: 'create', before: null, after: entry('create', 'create') },
    { path: 'sub', before: null, after: { path: 'sub', mode: directoryMode, object: null, size: 0 } },
    { path: 'sub/执行', before: null, after: { ...entry('sub/执行', 'tool'), mode: executableMode } },
    { path: 'replace', before: before('replace'), after: entry('replace', 'new') },
    { path: 'delete', before: before('delete'), after: null },
    { path: 'source', before: moved, after: null },
    { path: 'target', before: null, after: { ...moved, path: 'target' } },
  ];
  const state = () => ({ project: readdirSync(root).sort(), controls: readdirSync(join(root, '.omp', 'conductor')).sort(),
    contents: ['replace', 'delete', 'source'].map(path => ({ path, inode: inode(root, path), bytes: readFileSync(join(root, path), 'utf8') })),
    head: git(root, ['rev-parse', 'HEAD']).text(), index: digest(readFileSync(baseline.repository.indexPath)) });
  const initial = state();
  const invalid = { path: 'bad', before: null, after: { ...entry('bad', 'bad'), object: '0'.repeat(64) } };
  await expect(protectDisk(baseline, [...deltas, invalid])).rejects.toThrow(/Content object/);
  expect(state()).toEqual(initial);
  const inspection = await inspectDisk(baseline, deltas);
  try {
    expect(inspection.entries.get('replace')?.entry).toEqual(before('replace'));
    expect(inspection.entries.get('sub/执行')?.entry).toBeNull();
    inspection.verify();
    await expect(protectDisk(baseline, [])).rejects.toHaveProperty('code', 'BUSY');
  } finally { await inspection.close(); }
  const source = inode(root, 'source');
  const first = await protectDisk(baseline, deltas);
  const { items } = first;
  const receipts = [];
  try {
    expect(state()).toEqual(initial);
    const cutoff = items.findIndex(item => item.path === 'sub/执行');
    expect(cutoff).toBeGreaterThan(0);
    for (const item of items.slice(0, cutoff)) receipts.push(await first.apply(item.index));
  } finally { await first.close(); }
  const current = inspectPublicationDisk(baseline, deltas, items);
  try {
    for (const receipt of receipts) {
      const actual = current.observations[receipt.index];
      expect(actual.issue).toBeUndefined();
      expect(actual.live?.identity ?? null).toBe(receipt.afterIdentity);
      expect(actual.live?.fingerprint ?? null).toBe(receipt.afterFingerprint);
    }
    current.verify();
  } finally { current.close(); }
  const next = await protectDisk(baseline, deltas, { continuation: { items, receipts } });
  try {
    for (const item of next.items.slice(receipts.length)) receipts.push(await next.apply(item.index));
    next.verify();
  } finally { await next.close(); }
  expect(readFileSync(join(root, 'create'), 'utf8')).toBe('create');
  expect(readFileSync(join(root, 'replace'), 'utf8')).toBe('new');
  expect(readFileSync(join(root, 'sub/执行'), 'utf8')).toBe('tool');
  expect(lstatSync(join(root, 'sub/执行')).mode & 0o100).toBeTruthy();
  expect(readdirSync(root)).not.toContain('delete');
  expect(readdirSync(root)).not.toContain('source');
  expect(inode(root, 'target')).toBe(source);
  expect(readFileSync(join(root, 'target'), 'utf8')).toBe('move');
  const head = git(root, ['rev-parse', 'HEAD']).text(), index = digest(readFileSync(baseline.repository.indexPath));
  expect(head).toBe(initial.head);
  expect(index).toBe(initial.index);
  const identities = Object.fromEntries(receipts.map(row => [row.path, row.afterIdentity]));
  const replacement = await protectDisk(baseline, [
    { path: 'sub/执行', before: deltas[2].after, after: entry('sub/执行', 'non-executable') },
    { path: 'target', before: { ...moved, path: 'target' }, after: null },
    { path: 'edited', before: null, after: { ...entry('edited', 'short'), fileId: moved.fileId } },
  ], { identities });
  try {
    for (const item of replacement.items) await replacement.apply(item.index);
    replacement.verify();
  } finally { await replacement.close(); }
  expect(lstatSync(join(root, 'sub/执行')).mode & 0o100).toBe(0);
  expect(readFileSync(join(root, 'edited'), 'utf8')).toBe('short');
  expect(inode(root, 'edited')).toBe(source);
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(initial.head);
  expect(digest(readFileSync(baseline.repository.indexPath))).toBe(initial.index);
  expect(git(root, ['show', ':user']).check().toString()).toBe('User staged version');
  expect(readFileSync(user, 'utf8')).toBe('User worktree version');
  gate.push({ source: 'protectDisk', production: true, result: 'cooperative worktree writeback', head, index });
  files.push({ scenario: 'mixed-publication', before: initial, receipts });
}));

test.skipIf(!(unix && lp64) && !(process.platform === 'win32' && process.arch === 'x64'))('observes matching live process identity from another process, then exit without signals', async () => {
  const url = new URL('../src/storage/process-identity.ts', import.meta.url).href;
  const child = Bun.spawn([process.execPath, '-e', `
    import { processIdentity } from ${JSON.stringify(url)};
    ${process.platform === 'linux' ? `
      import { dlopen } from 'bun:ffi';
      const libc = dlopen('libc.so.6', { prctl: { args: ['i32', 'ptr', 'u64', 'u64', 'u64'], returns: 'i32' } });
      if (libc.symbols.prctl(15, Buffer.from('a ) S name\\0'), 0n, 0n, 0n) !== 0) throw new Error('Cannot set fixture comm');
      libc.close();
    ` : ''}
    console.log(processIdentity(process.pid));
    await Bun.stdin.stream().getReader().read();
  `], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
  let id = '';
  try {
    const reader = child.stdout.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        id += Buffer.from(chunk.value).toString('ascii');
        if (id.includes('\n')) break;
      }
    } finally { reader.releaseLock(); }
    id = id.trim();
    if (process.platform === 'linux') expect(readFileSync(`/proc/${child.pid}/stat`, 'utf8')).toContain('(a ) S name)');
    expect(id).toMatch(/^[1-9]\d{0,19}$/);
    expect(processIdentity(child.pid)).toBe(id);
    expect(processStopped(child.pid, id)).toBeFalse();
    const own = processIdentity(process.pid);
    expect(own).not.toBe(id);
    expect(processStopped(child.pid, own)).toBeTrue();
    expect(processStopped(child.pid, 'not an identity')).toBeFalse();
  } finally { child.stdin.end(); await child.exited; }
  expect(await child.exited).toBe(0);
  expect(processStopped(child.pid, id)).toBeTrue();
  expect(() => processIdentity(-1)).toThrow(/Cannot establish live/);
});

afterAll(() => {
  if (!unix || !lp64 || process.env.OMP_CONDUCTOR_LIVE !== '1') return;
  const evidence = mkdtempSync(join(realpathSync(tmpdir()), `conductor-${process.platform}-protection-`));
  writeFileSync(join(evidence, 'trace.jsonl'), trace.map(row => JSON.stringify(row)).join('\n') + '\n');
  writeFileSync(join(evidence, 'files.json'), JSON.stringify(files, null, 2) + '\n');
  writeFileSync(join(evidence, 'gate.json'), JSON.stringify(gate, null, 2) + '\n');
  console.log(`POSIX primitive and preflight evidence: ${evidence}`);
});
