import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, fsyncSync, futimesSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync,
  rmSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providerPath } from '../bin/workspace-component.mjs';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { identity } from '../src/baseline/baseline-git.ts';
import { DiscoveryFlag } from '../src/host/discovery-wire.ts';
import { readRealDiscoveryCursor } from '../src/storage/real-discovery-cursor.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { pauseLinuxProvider, productionObservation, within } from './discovery-fixture.ts';
import { assertProjection, contentChanges, enumerate, pathIndexRepository } from './path-index-fixture.ts';
import { confirmed } from './scan-background-fixture.ts';

const stamp = 1_700_000_000;
const bytes = { bytes: true } as const;

function readProc(path: string) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    // The previous sample's worker thread may have exited after task enumeration.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

test('the real provider follows hard links, a first user .omp path, and a directory moving in and out', async () => {
  using repo = pathIndexRepository({ 'src/shared.txt': 'old body\n', 'src/untouched.txt': 'steady\n' });
  using outside = pathIndexRepository({ 'tree/nested/edit.txt': 'incoming\n' });
  const { root, write } = repo;
  const dep = 'node_modules/ignored/index.js';
  const alias = 'src/alias.txt', file = 'src/shared.txt', config = '.omp/config.json', moved = 'landed/nested/edit.txt';
  write(dep, 'module.exports = 1;\n');
  linkSync(join(root, file), join(root, alias));
  utimesSync(join(root, file), stamp, stamp);
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Verify real observer changes against a full disk walk');
    const lease = store.claimCoordinator('native-online');
    store.setBaseline(prepareBaseline(root), lease);
    const { watcher, reports } = productionObservation(store, lease);
    try {
      await watcher.flush();
      let previous = enumerate(root, bytes);
      assertProjection(root, store, previous, { reverseIdentities: true });
      const verify = (expected: string[]) => {
        const actual = enumerate(root, bytes);
        expect(contentChanges(previous, actual)).toEqual(expected.sort());
        assertProjection(root, store, actual, { reverseIdentities: true });
        previous = actual;
      };

      await reports([file, alias], () => {
        write(file, 'new body\n');
        utimesSync(join(root, file), stamp, stamp);
      });
      expect(String(lstatSync(join(root, file), { bigint: true }).mtimeNs)).toBe(previous.paths.get(file)!.mtimeNs);
      verify([file, alias]);

      await reports([config, dep], () => {
        write(config, '{"active":true}\n');
        write(dep, 'module.exports = 2;\n');
      });
      verify(['.omp', config, dep]);

      await reports([moved], () => renameSync(join(outside.root, 'tree'), join(root, 'landed')));
      verify(['landed', 'landed/nested', moved]);
      await reports([moved], () => write(moved, 'newly enrolled subtree\n'));
      verify([moved]);
      await reports([moved], () => renameSync(join(root, 'landed'), join(outside.root, 'departed')));
      verify(['landed', 'landed/nested', moved]);
      expect(readFileSync(join(outside.root, 'departed/nested/edit.txt'), 'utf8')).toBe('newly enrolled subtree\n');
    } finally { await watcher.close(); }
    repo.checkGit();
  } finally { store.close(); }
}, 15_000);

test.skipIf(process.platform === 'win32' || process.geteuid?.() === 0)(
  'an actual online read permission failure preserves the confirmed file until access is restored', async () => {
    const file = 'src/permission.txt';
    using repo = pathIndexRepository({ [file]: 'original\n' });
    const { root, write } = repo;
    const target = join(root, file);
    const store = openWorkspaceStore(root, 'local');
    try {
      store.start('Preserve input on actual filesystem access loss');
      const lease = store.claimCoordinator('native-permissions');
      store.setBaseline(prepareBaseline(root), lease);
      const denied = Promise.withResolvers<string>();
      const { watcher, reports } = productionObservation(store, lease, {
        notice(message) { if (message.includes(file) && message.includes('EACCES')) denied.resolve(message); },
      });
      try {
        await watcher.flush();
        const previous = enumerate(root, bytes);
        const before = confirmed(root);
        write(file, 'verified after chmod restores reading\n');
        chmodSync(target, 0);
        expect(() => readFileSync(target)).toThrow('EACCES');
        expect(await within(denied.promise, 'permission failure notice')).toContain(file);
        const blocked = confirmed(root);
        expect([blocked.real, blocked.head]).toEqual([before.real, before.head]);
        assertProjection(root, store, previous, { issues: [file] });
        await reports([file], () => chmodSync(target, 0o644));
        assertProjection(root, store, enumerate(root, bytes));
        expect(confirmed(root).realSteps).toBe(before.realSteps + 1);
      } finally { chmodSync(target, 0o644); await watcher.close(); }
      repo.checkGit();
    } finally { store.close(); }
  }, 15_000,
);

test.skipIf(process.platform !== 'linux')('Linux flush finds writes through a hard-link name after its directory leaves the worktree', async () => {
  const file = 'src/indexed.txt', alias = 'moving/same.txt';
  using repo = pathIndexRepository({ [file]: 'before\n' });
  using outside = pathIndexRepository({});
  const { root } = repo;
  mkdirSync(join(root, 'moving'));
  linkSync(join(root, file), join(root, alias));
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Verify links whose other name moved outside the worktree');
    const lease = store.claimCoordinator('external-alias');
    store.setBaseline(prepareBaseline(root), lease);
    const fileId = identity(lstatSync(join(root, file), { bigint: true }));
    const projected = Promise.withResolvers<void>();
    let wroteOutside = false;
    const observed = productionObservation(store, lease, {
      wire(message) {
        if (wroteOutside && message.type === 'events' &&
            message.candidates.some(candidate => candidate.path === file && candidate.fileId === fileId)) projected.resolve();
      },
    });
    try {
      await observed.watcher.flush();
      await observed.reports([alias], () => renameSync(join(root, 'moving'), join(outside.root, 'moved')));
      assertProjection(root, store, enumerate(root, bytes), { reverseIdentities: true });
      wroteOutside = true;
      writeFileSync(join(outside.root, 'moved/same.txt'), 'written through an unwatched directory\n');
      await within(projected.promise, 'inotify events from the externally written hard link');
      await observed.watcher.flush();
      assertProjection(root, store, enumerate(root, bytes), { reverseIdentities: true });
      expect(confirmed(root).realSteps).toBe(2);
    } finally { await observed.watcher.close(); }
    repo.checkGit();
  } finally { store.close(); }
}, 10_000);

test.skipIf(process.platform !== 'linux')('Linux queued name reuse cannot associate a prior write with the replacement inode', async () => {
  const file = 'src/indexed.txt', temporary = 'temporary.txt';
  using repo = pathIndexRepository({ [file]: 'before\n' });
  const { root } = repo;
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Verify both inodes when a queued path is reused');
    const lease = store.claimCoordinator('queued-name-reuse');
    store.setBaseline(prepareBaseline(root), lease);
    const observed = productionObservation(store, lease);
    try {
      await observed.watcher.flush();
      // Find only direct children of this Bun process, and only the production
      // discovery executable. No product test knob or artificial wire event.
      const tasks = `/proc/${process.pid}/task`;
      const pids = new Set(readdirSync(tasks).flatMap(tid => readProc(`${tasks}/${tid}/children`).trim().split(' ')).filter(Boolean));
      const exe = providerPath();
      const observers = [...pids].filter(pid => {
        const argv = readProc(`/proc/${pid}/cmdline`).split('\0');
        return argv[0] === exe && argv[1] === '--discover';
      });
      expect(observers).toHaveLength(1);
      const pid = Number(observers[0]);
      await pauseLinuxProvider(pid);
      await observed.reports([file, temporary], () => {
        const temp = join(root, temporary);
        try {
          linkSync(join(root, file), temp);
          writeFileSync(temp, 'new original inode bytes\n');
          unlinkSync(temp);
          writeFileSync(temp, 'different replacement inode bytes\n');
        } finally { process.kill(pid, 'SIGCONT'); }
      });
      assertProjection(root, store, enumerate(root, bytes), { reverseIdentities: true });
      expect(confirmed(root).realSteps).toBe(1);
    } finally { await observed.watcher.close(); }
    repo.checkGit();
  } finally { store.close(); }
}, 10_000);

test.skipIf(process.platform !== 'linux' || process.geteuid?.() === 0)(
  'a readable Linux worktree below an execute-only ancestor can still be verified on demand', async () => {
    const file = 'src/file.txt';
    using repo = pathIndexRepository({ [file]: 'before\n' });
    const scratch = mkdtempSync(join(tmpdir(), 'conductor-discovery-ancestor-'));
    const ancestor = join(scratch, 'unlistable'), root = join(ancestor, 'repo');
    mkdirSync(ancestor);
    renameSync(repo.root, root);
    const store = openWorkspaceStore(root, 'local');
    try {
      store.start('Verify readable inputs when recursive watcher registration is denied');
      const lease = store.claimCoordinator('execute-only-ancestor');
      store.setBaseline(prepareBaseline(root), lease);
      chmodSync(ancestor, 0o111);
      expect(() => readdirSync(ancestor)).toThrow('EACCES');
      const observed = productionObservation(store, lease);
      try {
        const ready = await within(observed.ready, 'degraded Linux watcher readiness');
        expect(ready.gap).toMatch(/^inotify-degraded:/);
        expect({ from: ready.from, cursor: ready.cursor }).toEqual({ from: '', cursor: '' });
        await observed.watcher.flush(AbortSignal.timeout(5000));
        assertProjection(root, store, enumerate(root, bytes));
        writeFileSync(join(root, file), 'verified without complete watches\n');
        await observed.watcher.flush(AbortSignal.timeout(5000));
        assertProjection(root, store, enumerate(root, bytes));
        expect(confirmed(root).realSteps).toBe(1);
      } finally { await observed.watcher.close(); }
    } finally {
      chmodSync(ancestor, 0o700);
      store.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 12_000,
);

test.skipIf(process.platform !== 'win32')('a writable handle predating subscription prevents a resumable NTFS anchor', async () => {
  const file = 'src/held-open.txt';
  using repo = pathIndexRepository({ [file]: 'first\n' });
  const { root } = repo;
  const target = join(root, file);
  utimesSync(target, stamp, stamp);
  const original = lstatSync(target, { bigint: true });
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Do not certify a cursor across a pre-existing write handle');
    const lease = store.claimCoordinator('ntfs-existing-writer');
    store.setBaseline(prepareBaseline(root), lease);
    const fd = openSync(target, 'r+');
    let bound = '';
    try {
      writeSync(fd, Buffer.from('other\n'), 0, 6, 0);
      futimesSync(fd, stamp, stamp);
      fsyncSync(fd);
      const observed = productionObservation(store, lease);
      try {
        const ready = await within(observed.ready, 'NTFS observer with a pre-existing writer');
        bound = ready.cursor;
        await observed.watcher.flush();
        expect(lstatSync(target, { bigint: true }).mtimeNs).toBe(original.mtimeNs);
        expect(readRealDiscoveryCursor(store.view())).toBeUndefined();
        assertProjection(root, store, enumerate(root, bytes), { reverseIdentities: true });
        expect(confirmed(root).realSteps).toBe(1);
      } finally { await observed.watcher.close(); }
    } finally { closeSync(fd); }

    const restarted = productionObservation(store, lease);
    try {
      const ready = await within(restarted.ready, 'NTFS observer after writer close');
      await restarted.watcher.flush();
      if (bound) {
        expect(ready.cursor).not.toBe('');
        expect(BigInt(readRealDiscoveryCursor(store.view())!.cursor)).toBeGreaterThanOrEqual(BigInt(bound));
      } else {
        console.log(`NTFS startup cursor guard not exercised: ${ready.gap}`);
      }
      assertProjection(root, store, enumerate(root, bytes), { reverseIdentities: true });
      expect(confirmed(root).realSteps).toBe(1);
    } finally { await restarted.watcher.close(); }
    repo.checkGit();
  } finally { store.close(); }
}, 15_000);

test.skipIf(process.platform !== 'win32')('NTFS flush verifies repeated writes through the same unclosed handle', async () => {
  const file = 'src/held-open.txt';
  using repo = pathIndexRepository({ [file]: 'first\n' });
  const { root } = repo;
  const target = join(root, file);
  const fileId = identity(lstatSync(target, { bigint: true }));
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Verify held-open NTFS writes before certifying a journal prefix');
    const lease = store.claimCoordinator('ntfs-held-writer');
    store.setBaseline(prepareBaseline(root), lease);
    const unclosed = Promise.withResolvers<string>();
    const observed = productionObservation(store, lease, {
      wire(message) {
        if (message.type === 'events' && message.cursor &&
            message.candidates.some(candidate => candidate.fileId === fileId && candidate.flags & DiscoveryFlag.unclosed)) {
          unclosed.resolve(message.cursor);
        }
      },
    });
    try {
      const ready = await within(observed.ready, 'NTFS subscription');
      await observed.watcher.flush();
      if (!ready.cursor) {
        console.log(`NTFS held-writer replay not exercised: ${ready.gap}`);
        expect(ready.gap).not.toBe('');
        return;
      }
      const fd = openSync(target, 'r+');
      try {
        writeSync(fd, Buffer.from('other\n'), 0, 6, 0);
        fsyncSync(fd);
        const openEndpoint = await within(unclosed.promise, 'NTFS writer USN interval');
        await observed.watcher.flush();
        expect(BigInt(readRealDiscoveryCursor(store.view())?.cursor ?? '0')).toBeLessThan(BigInt(openEndpoint));
        assertProjection(root, store, enumerate(root, bytes), { reverseIdentities: true });

        writeSync(fd, Buffer.from('third\n'), 0, 6, 0);
        fsyncSync(fd);
        await observed.watcher.flush(); // No wait for another native notification from the same open handle.
        expect(BigInt(readRealDiscoveryCursor(store.view())?.cursor ?? '0')).toBeLessThan(BigInt(openEndpoint));
        assertProjection(root, store, enumerate(root, bytes), { reverseIdentities: true });
        expect(confirmed(root).realSteps).toBe(2);
      } finally { closeSync(fd); }
    } finally { await observed.watcher.close(); }
    repo.checkGit();
  } finally { store.close(); }
}, 15_000);

test.skipIf(process.platform !== 'darwin')('APFS restart catches a completed write whose descriptor is still open', async () => {
  const file = 'src/held-open.txt';
  using repo = pathIndexRepository({ [file]: 'first\n' });
  const { root } = repo;
  const device = execFileSync('/bin/df', ['-P', root], { encoding: 'utf8' }).trim().split('\n').at(-1)!.split(/\s+/)[0]!;
  const filesystem = execFileSync('/usr/sbin/diskutil', ['info', '-plist', device], { encoding: 'utf8' });
  expect(filesystem).toMatch(/<key>FilesystemType<\/key>\s*<string>apfs<\/string>/i);
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Do not infer APFS continuity across a still-open write');
    const lease = store.claimCoordinator('apfs-held-writer');
    store.setBaseline(prepareBaseline(root), lease);
    const first = productionObservation(store, lease);
    const target = join(root, file);
    const fd = openSync(target, 'r+');
    try {
      try {
        await first.watcher.flush();
        writeSync(fd, Buffer.from('other\n'), 0, 6, 0);
        fsyncSync(fd);
        await first.watcher.flush(); // FSEvents need not publish a hint while the handle is open.
        assertProjection(root, store, enumerate(root, bytes), { reverseIdentities: true });
      } finally { await first.watcher.close(); }
      writeSync(fd, Buffer.from('third\n'), 0, 6, 0);
      fsyncSync(fd);
      const restarted = productionObservation(store, lease);
      try {
        const ready = await within(restarted.ready, 'APFS restart readiness');
        expect(ready.gap).not.toBe('');
        await restarted.watcher.flush();
        assertProjection(root, store, enumerate(root, bytes), { reverseIdentities: true });
        expect(confirmed(root).realSteps).toBe(2);
        expect(readRealDiscoveryCursor(store.view())?.cursor ?? '').toBe(ready.cursor);
      } finally { await restarted.watcher.close(); }
    } finally { closeSync(fd); }
    repo.checkGit();
  } finally { store.close(); }
}, 15_000);
