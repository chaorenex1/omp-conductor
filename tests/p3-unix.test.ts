import { expect } from 'bun:test';
import { closeSync, fsyncSync, openSync, readFileSync, readSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from '../src/baseline/baseline-git.ts';
import { nativeWorkspaceGroup, stoppedWorkspaceTail, type WorkspaceWritersReleased } from '../src/workspace/workspace.ts';
import { errno, live, refusal, withUnixWorkspace } from './p3-unix-fixture.ts';

const block = 4096;
const initial = Buffer.alloc(1024 * 1024, 0x61);
const diskName = 'blocks.bin';

function positionalRead(fd: number, bytes: number) {
  const output = Buffer.alloc(bytes);
  expect(readSync(fd, output, 0, bytes, 0)).toBe(bytes);
  return output;
}

async function startLateWriter(cwd: string, mapped = false) {
  const program = mapped ? `
    const { dlopen, ptr } = require('bun:ffi');
    const file = Bun.mmap(${JSON.stringify(diskName)}, { shared: true });
    const os = process.platform === 'linux' ? 'libc.so.6' : '/usr/lib/libSystem.B.dylib';
    const libc = dlopen(os, { msync: { args: ['ptr', 'u64', 'i32'], returns: 'i32' } });
    process.stdin.resume();
    process.stdin.on('end', () => {
      file.set(Buffer.from('mapped-late'), ${block - 3});
      const MS_SYNC = process.platform === 'linux' ? 4 : 16;
      if (libc.symbols.msync(ptr(file), BigInt(file.byteLength), MS_SYNC) !== 0) throw new Error('msync failed');
    });
    console.log('ready');
  ` : `
    const fs = require('node:fs');
    const file = fs.openSync(${JSON.stringify(diskName)}, 'r+');
    process.stdin.resume();
    process.stdin.on('end', () => {
      try {
        if (fs.writeSync(file, Buffer.from('XYZ'), 0, 3, ${block - 1}) !== 3) throw new Error('short write');
        fs.ftruncateSync(file, ${block + 2});
        fs.ftruncateSync(file, ${2 * block + 19});
        fs.fsyncSync(file);
      } finally { fs.closeSync(file); }
    });
    process.stdout.write('ready\\n');
  `;
  const child = Bun.spawn([process.execPath, '-e', program], {
    cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
  });
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  try {
    let message = '';
    while (!message.includes('\n')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`Retained writer never opened the mounted file: ${await stderr}`);
      message += Buffer.from(chunk.value).toString('utf8');
    }
    expect(message).toBe('ready\n');
  } catch (error) {
    child.kill();
    await child.exited;
    throw error;
  } finally { reader.releaseLock(); }
  return {
    async writeAndExit() {
      child.stdin.end();
      const [exit, detail] = await Promise.all([child.exited, stderr]);
      if (exit !== 0) throw new Error(`Retained writer failed (${exit}): ${detail}`);
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await child.exited;
    },
  };
}

live('retained subprocess writer fences proofs, flushes cross-block bytes and preserves old readers through a view switch', async () => {
  await withUnixWorkspace(root => {
    writeFileSync(join(root, diskName), initial);
  }, async ({ baseline, workspace }) => {
    const [a, b] = await Promise.all([workspace.openView('writer', 1), workspace.openView('other', 1)]);
    const aFile = join(a.cwd, diskName);
    const bFile = join(b.cwd, diskName);
    const oldMetadata = (await workspace.inspect('writer', [diskName]))[0]!;
    const rootInode = statSync(a.cwd, { bigint: true }).ino;
    const peerEdit = openSync(bFile, 'r+');
    const peerBytes = Buffer.from('other branch');
    try {
      expect(writeSync(peerEdit, peerBytes, 0, peerBytes.length, 17)).toBe(peerBytes.length);
      fsyncSync(peerEdit);
    } finally { closeSync(peerEdit); }
    const peer = await workspace.checkpoint('other');

    const writer = await startLateWriter(a.cwd);
    const idle = Promise.withResolvers<void>();
    const detachIdle = workspace.onHandlesReleased!(idle.resolve);
    const released = Promise.withResolvers<WorkspaceWritersReleased>();
    const unsubscribe = workspace.onWritersReleased!(event => {
      if (event.groupId === 'writer') released.resolve(event);
    });
    try {
      expect((await workspace.status()).views.writer.writableHandles).toBeGreaterThan(0);
      await refusal(workspace.checkpoint('writer'), 'WRITERS_PENDING');
      await refusal(workspace.capture('writer'), 'WRITERS_PENDING');
      await refusal(workspace.checkpoint('writer', [diskName]), 'WRITERS_PENDING');
      const selected = await workspace.checkpoint('writer', ['unrelated.txt']);
      expect(selected.changes).toEqual([]);
      await refusal(workspace.switchView!('writer', 1, 0, peer.changes), 'WRITERS_PENDING');
      await refusal(workspace.close(), 'VIEWS_BUSY');
      expect(readFileSync(aFile).equals(initial)).toBe(true);
      await writer.writeAndExit();
      expect(await released.promise).toEqual({ groupId: 'writer', generation: 1 });
      await idle.promise;
    } finally {
      detachIdle();
      unsubscribe();
      await writer.stop();
    }

    const expected = Buffer.alloc(2 * block + 19);
    initial.copy(expected, 0, 0, block - 1);
    expected.write('XYZ', block - 1);
    const independent = Buffer.from(initial);
    peerBytes.copy(independent, 17);
    expect(readFileSync(aFile).equals(expected)).toBe(true);
    expect(readFileSync(bFile).equals(independent)).toBe(true);
    expect(readFileSync(join(baseline.root, diskName)).equals(initial)).toBe(true);
    const point = await workspace.checkpoint('writer');
    expect(point.changes).toEqual([expect.objectContaining({ path: diskName, object: digest(expected), size: expected.length,
      fileId: oldMetadata.fileId })]);
    expect((await workspace.status()).views.writer.writableHandles).toBe(0);

    const old = openSync(aFile, 'r');
    try {
      expect(positionalRead(old, expected.length).equals(expected)).toBe(true);
      await refusal(workspace.switchView!('writer', 1, 0, peer.changes), 'STALE');
      const switched = await workspace.switchView!('writer', 1, point.seq, peer.changes);
      expect(switched.seq).toBeGreaterThan(point.seq);
      expect(statSync(a.cwd, { bigint: true }).ino).toBe(rootInode);
      expect((await workspace.status()).views.writer).toMatchObject({ ...a, seq: switched.seq });
      expect(readFileSync(aFile).equals(independent)).toBe(true);
      expect(positionalRead(old, expected.length).equals(expected)).toBe(true);
      expect((await workspace.inspect('writer', [diskName]))[0]?.fileId).toBe(oldMetadata.fileId);
    } finally { closeSync(old); }
  });
}, 45_000);

live('a shared mapping retains its writer through late dirty pages and msync', async () => {
  await withUnixWorkspace(root => writeFileSync(join(root, diskName), initial), async ({ baseline, workspace }) => {
    const a = await workspace.openView('mapping', 1);
    const writer = await startLateWriter(a.cwd, true);
    try {
      expect((await workspace.status()).views.mapping.writableHandles).toBeGreaterThan(0);
      await refusal(workspace.capture('mapping'), 'WRITERS_PENDING');
      await refusal(workspace.checkpoint('mapping'), 'WRITERS_PENDING');
      await refusal(workspace.switchView!('mapping', 1, 0, []), 'WRITERS_PENDING');
      await writer.writeAndExit();
    } finally { await writer.stop(); }
    const expected = Buffer.from(initial);
    expected.write('mapped-late', block - 3);
    const point = await workspace.checkpoint('mapping');
    expect(point.changes).toEqual([expect.objectContaining({ path: diskName, object: digest(expected) })]);
    expect(readFileSync(join(a.cwd, diskName)).equals(expected)).toBe(true);
    expect(readFileSync(join(baseline.root, diskName)).equals(initial)).toBe(true);
  });
}, 45_000);

live('SIGKILL separates dirty, fsync-durable and confirmed checkpoint recovery', async () => {
  const retained = 'unchanged.txt';
  await withUnixWorkspace(root => {
    writeFileSync(join(root, 'file.txt'), 'initial\n');
    writeFileSync(join(root, retained), 'committed baseline\n');
  }, async ({ baseline, workspace, teamId, mount, crash }) => {
    const [dirty, flushed, fixed] = await Promise.all([
      workspace.openView('dirty', 1), workspace.openView('flushed', 1), workspace.openView('fixed', 1),
    ]);
    const file = (view: { cwd: string }) => join(view.cwd, 'file.txt');
    const tail = (group: string) => stoppedWorkspaceTail(baseline.root, baseline.tree, nativeWorkspaceGroup(group, teamId));
    writeFileSync(file(dirty), 'previously confirmed\n');
    const prior = await workspace.checkpoint('dirty');
    writeFileSync(file(fixed), 'confirmed elsewhere\n');
    const point = await workspace.checkpoint('fixed');
    let killed = false;
    const release = (fd: number) => {
      try { closeSync(fd); }
      catch (error) {
        if (!killed) throw error;
        expect(['ENOTCONN', 'EIO', 'ENODEV', 'ENXIO', 'ESTALE']).toContain((error as NodeJS.ErrnoException).code ?? '');
      }
    };
    const dirtyWriter = openSync(file(dirty), 'r+');
    try {
      const flushWriter = openSync(file(flushed), 'r+');
      try {
        writeFileSync(dirtyWriter, 'UNFLUSHED');
        writeFileSync(flushWriter, 'flushed\n');
        fsyncSync(flushWriter);
        expect(tail('dirty')).toMatchObject({ id: prior.id, seq: prior.seq, dirty: true, generation: 1 });
        expect(tail('fixed')).toMatchObject({ id: point.id, seq: point.seq, dirty: false, generation: 1 });
        expect(tail('flushed')).toMatchObject({ id: expect.stringMatching(/^[0-9a-f]{64}$/), dirty: false, generation: 1 });
        expect(tail('flushed')!.seq).toBeGreaterThan(0);
        await refusal(workspace.checkpoint('flushed'), 'WRITERS_PENDING');
        await crash(workspace, await workspace.status());
        killed = true;
      } finally { release(flushWriter); }
    } finally { release(dirtyWriter); }
    await refusal(workspace.openView('fixed', 1), 'PROVIDER_LOST');
    errno(() => readFileSync(file(fixed)), 'ENOTCONN', 'EIO', 'ENOENT', 'ENODEV', 'ENXIO', 'ESTALE');

    const durable = tail('flushed')!;
    writeFileSync(join(baseline.root, retained), 'new user edit\n');
    const replacement = await mount(2);
    await refusal(replacement.openView('fixed', 1, point.id), 'STALE_GENERATION');
    await refusal(replacement.openView('dirty', 2, prior.id), 'UNCONFIRMED');
    await refusal(replacement.openView('flushed', 2), 'UNCONFIRMED');
    const [againDirty, againFlushed, againFixed] = await Promise.all([
      replacement.openView('dirty', 2, prior.id, true),
      replacement.openView('flushed', 2, durable.id),
      replacement.openView('fixed', 2, point.id),
    ]);
    expect(againFixed.rootIdentity).not.toBe(fixed.rootIdentity);
    expect(againFixed.cwd).not.toBe(fixed.cwd);
    expect(readFileSync(file(againFixed), 'utf8')).toBe('confirmed elsewhere\n');
    expect(readFileSync(join(againFixed.cwd, retained), 'utf8')).toBe('committed baseline\n');
    expect(readFileSync(join(baseline.root, retained), 'utf8')).toBe('new user edit\n');
    expect(await replacement.capture('fixed')).toEqual(point);
    expect(readFileSync(file(againFlushed), 'utf8')).toBe('flushed\n');
    expect((await replacement.capture('flushed')).id).toBe(durable.id);
    expect(readFileSync(file(againDirty), 'utf8')).toBe('previously confirmed\n');
    expect(await replacement.capture('dirty')).toEqual(prior);
    expect(readFileSync(join(baseline.root, 'file.txt'), 'utf8')).toBe('initial\n');

    writeFileSync(file(againDirty), 'new confirmed write\n');
    const next = await replacement.checkpoint('dirty');
    expect(next.seq).toBeGreaterThan(prior.seq);
    expect(next.changes[0]?.object).toBe(digest('new confirmed write\n'));
  });
}, 45_000);
