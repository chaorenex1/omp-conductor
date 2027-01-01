import assert from 'node:assert/strict';
import { closeSync, fstatSync, ftruncateSync, openSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { createInterface } from 'node:readline';

const [, , cwd, path, witness] = process.argv;
assert(cwd && path && witness && relative(cwd, process.cwd()) === '', 'Writer did not start in the authorized mounted view');
assert(/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) && !path.split('/').some(part => part === '.' || part === '..'));
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const commands = lines[Symbol.asyncIterator]();
const command = await commands.next();
assert(!command.done && command.value.length <= 384 * 1024);
const { bytes, hold } = JSON.parse(command.value);
assert(typeof hold === 'boolean');
assert(bytes === undefined || (typeof bytes === 'string' && bytes.length > 0 && Buffer.byteLength(bytes) <= 64 * 1024));
const fd = openSync(join(cwd, path), 'r+');
let releasedAfterCut = false;
let closeError = null;
try {
  const before = fstatSync(fd);
  assert(before.isFile() && before.size <= 64 * 1024, 'Expected a bounded existing fixture file');
  if (bytes !== undefined) {
    ftruncateSync(fd, 0);
    writeFileSync(fd, bytes);
  }
  // Opening a second descriptor for readback would invoke FUSE FLUSH on
  // close. Read from the exact writable handle that remains held.
  const content = Buffer.alloc(fstatSync(fd).size);
  for (let at = 0; at < content.length;) {
    const count = readSync(fd, content, at, content.length - at, at);
    assert(count > 0, 'Incomplete mounted readback from the held descriptor');
    at += count;
  }
  const stat = statSync('.', { bigint: true });
  const mountedCwd = process.cwd();
  // Keep the descriptor, not a working-directory pin, across provider exit.
  if (hold) process.chdir(dirname(witness));
  const temporary = `${witness}.pending`;
  writeFileSync(temporary, JSON.stringify({
    cwd: mountedCwd, pid: process.pid, dev: String(stat.dev), ino: String(stat.ino), body: content.toString('utf8'),
  }), { flag: 'wx' });
  renameSync(temporary, witness);
  if (hold) {
    const release = (await commands.next()).value;
    assert(release === 'release' || release === 'release-after-cut', 'Active writer was not explicitly released');
    releasedAfterCut = release === 'release-after-cut';
  }
} finally {
  lines.close();
  try { closeSync(fd); } catch (error) {
    const fuseAborted = process.platform === 'linux' && error.code === 'ECONNABORTED';
    if (!releasedAfterCut || (!fuseAborted && !['EIO', 'ENOTCONN', 'ENXIO', 'ENODEV'].includes(error.code))) throw error;
    // Close on the intentionally disconnected filesystem can return a transport error.
    // Do not retry close: the OS may already have freed and recycled the descriptor.
    closeError = error.code;
  }
}
if (releasedAfterCut) writeFileSync(`${witness}.closed`, JSON.stringify({ closeError }), { flag: 'wx' });
