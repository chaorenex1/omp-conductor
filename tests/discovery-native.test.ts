import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { closeSync, fchmodSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync,
  writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providerPath } from '../bin/workspace-component.mjs';
import { directoryIdentity, identity } from '../src/baseline/baseline-git.ts';
import { DiscoveryFlag, startDiscovery, type DiscoveryCandidate } from '../src/host/discovery-wire.ts';
import { pauseLinuxProvider, within } from './discovery-fixture.ts';

function scratch() {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-native-discovery-')));
  const root = join(folder, 'root');
  mkdirSync(root);
  return { folder, root, [Symbol.dispose]: () => rmSync(folder, { recursive: true, force: true }) };
}

function openWire(root: string, pauseOnReady = false) {
  const fields = ['native-fixture', root, directoryIdentity(root), '', '', ''];
  const child = spawn(providerPath(), ['--discover'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const ready = Promise.withResolvers<void>();
  const loss = Promise.withResolvers<string>();
  const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  let buffer = '', stderr = '';
  child.stdin.on('error', () => {});
  child.stderr.on('data', (data: Buffer) => { stderr = (stderr + data.toString()).slice(-4096); });
  child.once('error', exited.reject);
  child.once('exit', (code, signal) => exited.resolve({ code, signal }));
  child.stdout.on('data', (data: Buffer) => {
    buffer += data.toString('ascii');
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
      const [kind, , , , , , reason] = buffer.slice(0, end).split('\t');
      buffer = buffer.slice(end + 1);
      if (kind === 'ready') {
        if (pauseOnReady) child.stdout.pause();
        ready.resolve();
      } else if (kind === 'loss') {
        loss.resolve(Buffer.from(reason ?? '', 'hex').toString('utf8'));
      }
    }
  });
  child.stdin.write(`OMP-DISCOVERY\t1\t${fields.map(field => Buffer.from(field).toString('hex')).join('\t')}\n`);
  return { child, loss: loss.promise,
    ready: within(Promise.race([ready.promise, exited.promise.then(status => {
      throw new Error(`Discovery exited before ready: ${JSON.stringify(status)} ${stderr}`);
    })]), 'native ready'),
    exited: exited.promise,
    async close() {
      child.stdout.resume();
      child.stdin.end();
      try { await within(exited.promise, 'provider cleanup', 2000); }
      catch (error) { child.kill('SIGKILL'); await within(exited.promise, 'forced provider cleanup'); throw error; }
    },
  };
}

for (const mode of ['idle', 'with unread event output'] as const) {
  test(`native discovery exits with status zero on stdin EOF ${mode}`, async () => {
    using work = scratch();
    const paths = mode === 'idle' ? [] : Array.from({ length: 640 }, (_, index) => join(work.root, `p-${index}-${'x'.repeat(146)}`));
    for (const path of paths) writeFileSync(path, 'a');
    const wire = openWire(work.root, mode !== 'idle');
    try {
      await wire.ready;
      // Never drain stdout in this phase. Distinct, long names exceed a pipe's capacity.
      // Pace the real OS watcher so overflow doesn't terminate it before the pipe fills.
      for (let begin = 0; begin < paths.length; begin += 32) {
        for (const path of paths.slice(begin, begin + 32)) writeFileSync(path, 'b');
        await Bun.sleep(25);
      }
      if (process.platform === 'linux' && mode !== 'idle') {
        const deadline = performance.now() + 2000;
        const waitChannel = `/proc/${wire.child.pid}/wchan`;
        // Child stdio can be a UNIX socketpair instead of a kernel pipe.
        const blockedWrite = /(?:pipe_write|sock_alloc_send_pskb|unix_stream_sendmsg)$/;
        let channel = readFileSync(waitChannel, 'utf8').trim();
        // A masked wchan only permits the portable assertion of EOF with unread output.
        if (channel !== '0') {
          while (!blockedWrite.test(channel) && performance.now() < deadline) {
            await Bun.sleep(10);
            channel = readFileSync(waitChannel, 'utf8').trim();
          }
          expect(channel).toMatch(blockedWrite);
          console.log(`native discovery output pressure: ${channel}`);
        }
      }
      expect(wire.child.exitCode).toBeNull();
      wire.child.stdin.end();
      const status = await within(wire.exited, 'stdin EOF with stdout undrained');
      console.log(`native discovery EOF (${mode}): ${JSON.stringify(status)}`);
      expect(status).toEqual({ code: 0, signal: null });
    } finally { await wire.close(); }
  }, 10_000);
}

test('the real provider reports root replacement and refuses the old identity', async () => {
  using work = scratch();
  const rootIdentity = directoryIdentity(work.root);
  const lost = Promise.withResolvers<string>();
  const watch = startDiscovery({ root: work.root, rootIdentity }, message => {
    if (message.type === 'loss') lost.resolve(message.reason);
  });
  try {
    await within(watch.ready, 'root replacement subscription');
    renameSync(work.root, join(work.folder, 'old-root'));
    mkdirSync(work.root);
    writeFileSync(join(work.root, 'replacement.txt'), 'not part of the old root');
    expect(await within(lost.promise, 'root replacement loss')).toMatch(/root|invalidat|replaced/);
  } finally { await watch.close(); }
  const stale = startDiscovery({ root: work.root, rootIdentity }, () => {});
  try { await expect(within(stale.ready, 'old root identity')).rejects.toThrow(/root/i); }
  finally { await stale.close(); }
}, 10_000);

test('native discovery fences deliver covered writes before resolving and reject an in-flight fence on close', async () => {
  using work = scratch();
  const names = ['first.txt', 'second.txt'];
  for (const name of names) writeFileSync(join(work.root, name), 'old');
  const candidates: DiscoveryCandidate[] = [];
  const losses: string[] = [];
  const watch = startDiscovery({ root: work.root, rootIdentity: directoryIdentity(work.root) }, message => {
    if (message.type === 'events') for (const candidate of message.candidates) candidates.push(candidate);
    else losses.push(message.reason);
  });
  try {
    const ready = await within(watch.ready, 'native fence readiness');
    for (const name of names) {
      const path = join(work.root, name), fileId = identity(lstatSync(path, { bigint: true }));
      expect(candidates.some(candidate => candidate.path === name || candidate.fileId === fileId)).toBeFalse();
      writeFileSync(path, `changed ${name}`);
      const fence = await within(watch.fence(), `native fence after ${name}`);
      expect(fence.source).toEqual(ready.source);
      if (process.platform === 'darwin') expect(fence.gap).toBe('fsevents-write-coverage-unavailable');
      else if (process.platform === 'win32' && (fence.gap || !ready.cursor)) expect(fence.gap).toMatch(/^windows-/);
      else if (ready.gap.startsWith('inotify-degraded:')) expect(fence.gap).toBe(ready.gap);
      else {
        expect(fence.gap).toBe('');
        expect(candidates.some(candidate => candidate.path === name || candidate.fileId === fileId)).toBeTrue();
      }
    }
    const pending = watch.fence().catch(error => error);
    if (process.platform !== 'darwin') await Promise.resolve(); // Submit the native request before closing its pipe.
    await within(watch.close(), 'close with pending native fence');
    expect(await within(pending, 'reject pending native fence')).toMatchObject({ message: expect.stringMatching(/closed/i) });
    expect(losses).toEqual([]);
  } finally { await watch.close(); }
}, 10_000);

test.skipIf(process.platform !== 'win32')('NTFS replays a bounded offline change and rejects a mismatched journal', async () => {
  using work = scratch();
  const file = join(work.root, 'offline.txt');
  writeFileSync(file, 'first\n');
  const stamp = 1_700_000_000;
  utimesSync(file, stamp, stamp);
  const observation = lstatSync(file, { bigint: true });
  const rootIdentity = directoryIdentity(work.root);
  const first = startDiscovery({ root: work.root, rootIdentity }, () => {});
  try {
    const ready = await within(first.ready, 'initial NTFS observer');
    expect(ready.gap).not.toBe('');
    if (!ready.cursor) {
      // Restricted/non-NTFS installations exercise only the explicit fallback, not USN replay.
      console.log(`NTFS replay unavailable: ${ready.gap}`);
      expect(ready.source.journal === '' || ready.gap.startsWith('windows-journal-')).toBeTrue();
      return;
    }
    await first.close();
    writeFileSync(file, 'other\n');
    utimesSync(file, stamp, stamp);
    expect(lstatSync(file, { bigint: true }).mtimeNs).toBe(observation.mtimeNs);
    const previous = { root: work.root, rootIdentity, volume: ready.source.volume, journal: ready.source.journal, cursor: ready.cursor };
    const actual = startDiscovery(previous, () => {});
    try {
      const resumed = await within(actual.ready, 'bounded native NTFS replay');
      expect(resumed.gap).toBe('');
      expect(resumed.from).toBe(ready.cursor);
      expect(BigInt(resumed.cursor)).toBeGreaterThan(BigInt(ready.cursor));
      const hit = resumed.candidates.find(candidate => candidate.fileId === identity(observation));
      expect(hit).toMatchObject({ path: '', parentId: rootIdentity });
      expect(hit!.flags & DiscoveryFlag.unclosed).toBe(0);
    } finally { await actual.close(); }
    const wrongJournal = ready.source.journal === '1' ? '2' : '1';
    const second = startDiscovery({ ...previous, journal: wrongJournal }, () => {});
    try {
      const resumed = await within(second.ready, 'mismatched NTFS journal');
      expect(resumed.gap).toBe('windows-journal-discontinuous');
      expect(resumed.from).toBe('');
      expect(resumed.source.journal).toBe(ready.source.journal);
      expect(BigInt(resumed.cursor)).toBeGreaterThanOrEqual(BigInt(ready.cursor));
    } finally { await second.close(); }
  } finally { await first.close(); }
}, 10_000);

test.skipIf(process.platform !== 'linux')('a real inotify queue overflow sends explicit terminal loss', async () => {
  using work = scratch();
  const path = join(work.root, 'watched.txt');
  writeFileSync(path, 'a');
  const wire = openWire(work.root);
  try {
    await wire.ready;
    await pauseLinuxProvider(wire.child.pid!);
    try {
      const capacity = Number(readFileSync('/proc/sys/fs/inotify/max_queued_events', 'utf8'));
      expect(capacity).toBeGreaterThan(0);
      expect(capacity).toBeLessThanOrEqual(65_536);
      const fd = openSync(path, 'r+');
      try {
        // Alternate distinct kernel masks so the queue cannot coalesce them.
        // The provider still sees just one candidate path and identity.
        const byte = Buffer.from('b');
        for (let index = 0; index <= Math.floor(capacity / 2); index++) {
          writeSync(fd, byte, 0, 1, 0);
          fchmodSync(fd, index % 2 ? 0o640 : 0o600);
        }
      } finally { closeSync(fd); }
    } finally { wire.child.kill('SIGCONT'); }
    const reason = await within(wire.loss, 'inotify kernel queue overflow');
    console.log(`native discovery kernel loss: ${reason}`);
    expect(reason).toBe('inotify-queue-overflow');
    expect((await within(wire.exited, 'terminal inotify loss')).signal).toBeNull();
  } finally { await wire.close(); }
}, 10_000);
