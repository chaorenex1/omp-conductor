import { expect, test } from 'bun:test';
import { chmodSync, closeSync, fstatSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { command, errno, withUnixWorkspace } from './p3-unix-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || process.platform !== 'linux' ||
  (process.arch !== 'x64' && process.arch !== 'arm64'));
const original = 'timed.txt';
const incoming = 'replacement.txt';
const access = 1_300_000_000_123_456_789n;
const modify = 1_400_000_000_987_654_321n;

live('Linux keeps explicit file times through a checkpoint and rename, but not on a replacement inode', async () => {
  await withUnixWorkspace(root => {
    writeFileSync(join(root, original), 'original bytes');
    writeFileSync(join(root, incoming), 'replacement bytes');
  }, async ({ workspace }) => {
    const { cwd } = await workspace.openView('clock', 1);
    const name = join(cwd, original);
    const prior = await workspace.inspect('clock', [original]);
    const seq = (await workspace.status()).views.clock.seq;
    const originalInode = statSync(name, { bigint: true }).ino;

    command(['python3', '-I', '-c', `
import ctypes, os, sys, time
class Timespec(ctypes.Structure):
    _fields_ = [('sec', ctypes.c_long), ('ns', ctypes.c_long)]
with open(sys.argv[1], 'rb') as handle:
    fd = handle.fileno()
    times = (int(sys.argv[2]), int(sys.argv[3]))
    os.utime(fd, ns=times)
    assert (os.fstat(fd).st_atime_ns, os.fstat(fd).st_mtime_ns) == times
    libc = ctypes.CDLL(None, use_errno=True)
    libc.futimens.argtypes = [ctypes.c_int, ctypes.POINTER(Timespec)]
    now = time.time_ns()
    # Linux UTIME_OMIT for atime, UTIME_NOW for mtime.
    if libc.futimens(fd, (Timespec * 2)(Timespec(0, (1 << 30) - 2), Timespec(0, (1 << 30) - 1))) != 0:
        raise OSError(ctypes.get_errno(), 'futimens')
    observed = os.fstat(fd)
    assert observed.st_atime_ns == times[0]
    assert now <= observed.st_mtime_ns <= time.time_ns()
    os.utime(fd, ns=times)
`, name, String(access), String(modify)], cwd);

    const point = await workspace.checkpoint('clock');
    expect(point.seq).toBe(seq);
    expect(point.changes).toEqual([]);
    expect(await workspace.inspect('clock', [original])).toEqual(prior);
    errno(() => chmodSync(name, 0o600), 'ENOTSUP', 'EOPNOTSUPP');
    const renamed = join(cwd, 'renamed.txt');
    renameSync(name, renamed);
    const old = openSync(renamed, 'r');
    try {
      const metadata = fstatSync(old, { bigint: true });
      expect(metadata.ino).toBe(originalInode);
      expect(metadata.atimeNs).toBe(access);
      expect(metadata.mtimeNs).toBe(modify);
      expect(metadata.mode & 0o777n).toBe(0o644n);
      const replacement = join(cwd, incoming);
      const fresh = statSync(replacement, { bigint: true });
      renameSync(replacement, renamed);
      const current = statSync(renamed, { bigint: true });
      expect(current.ino).toBe(fresh.ino);
      expect(current.atimeNs).toBe(fresh.atimeNs);
      expect(current.mtimeNs).not.toBe(modify);
      expect(readFileSync(renamed, 'utf8')).toBe('replacement bytes');
      const detached = fstatSync(old, { bigint: true });
      expect(detached.ino).toBe(originalInode);
      expect(detached.mtimeNs).toBe(modify);
    } finally { closeSync(old); }
  });
}, 30_000);

live('Node can copy a regular file from an ordinary volume into the Linux mount', async () => {
  await withUnixWorkspace(root => writeFileSync(join(root, '.gitignore'), '/copied-file\n'), async ({ folder, workspace }) => {
    const { cwd } = await workspace.openView('copy', 1);
    const source = join(folder, 'store-file');
    const destination = join(cwd, 'copied-file');
    const bytes = Buffer.alloc(97 * 1024 + 3, 0x52);
    writeFileSync(source, bytes);
    chmodSync(source, 0o644);
    expect(statSync(source).dev).not.toBe(statSync(cwd).dev);
    command(['node', '-e', 'require("node:fs").copyFileSync(process.argv[1], process.argv[2])', source, destination], cwd);
    expect(readFileSync(destination)).toEqual(bytes);
    expect(statSync(destination).mode & 0o777).toBe(0o644);
  });
}, 30_000);
