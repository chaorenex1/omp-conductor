import { expect, test } from 'bun:test';
import { dlopen, ptr } from 'bun:ffi';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { connectProvider, serveProvider, serveReviewProvider } from '../src/workspace/provider.ts';
import { assertWorkspaceAvailable, mountWorkspace, WorkspaceError, type Workspace, type WorkspaceCheckpoint } from '../src/workspace/workspace.ts';

const live = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-mount-'));
  try {
    for (const dir of ['src', 'dst', 'untouched']) mkdirSync(join(root, dir));
    writeFileSync(join(root, 'dst', 'keep.txt'), 'destination baseline');
    writeFileSync(join(root, 'untouched', 'keep.txt'), 'unrelated baseline');
    writeFileSync(join(root, 'src', 'shared.txt'), 'old content');
    writeFileSync(join(root, 'src', 'moved.txt'), 'kept on rename');
    writeFileSync(join(root, 'src', 'reset.txt'), 'base');
    git(root, ['init', '-q']).check();
    git(root, ['add', '.']).check();
    git(root, ['-c', 'user.name=Workspace Test', '-c', 'user.email=workspace@example.test', 'commit', '-qm', 'baseline']).check();
    return prepareBaseline(root);
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

async function expectRefusal(promise: Promise<unknown>, code: string) {
  const error = await promise.then(() => { throw new Error(`Expected ${code}, but the operation succeeded.`); }, (reason: unknown) => reason);
  expect(error).toMatchObject({ code });
}

function readFrom(fd: number, length: number) {
  const bytes = Buffer.alloc(length);
  return bytes.toString('utf8', 0, readSync(fd, bytes, 0, bytes.length, 0));
}

live('WinFsp switches a complete overlay by sequence without changing the root, IDs or historical handles', async () => {
  await assertWorkspaceAvailable();
  const baseline = fixture();
  let workspace: Workspace | undefined;
  try {
    workspace = await mountWorkspace(baseline, 1);
    const [source, consumer, independent] = await Promise.all([
      workspace.openView('source', 1), workspace.openView('consumer', 1), workspace.openView('independent', 1),
    ]);
    const local = (path: string) => join(consumer.cwd, path);
    const shared = 'src/shared.txt', moved = 'src/moved.txt', movedTo = 'src/renamed.txt';
    const added = 'src/added.txt', draft = 'src/draft.txt', reset = 'src/reset.txt';
    const movedId = (await workspace.inspect('consumer', [moved]))[0]!.fileId;
    const fileInode = statSync(local(shared), { bigint: true }).ino;
    const rootInode = statSync(consumer.cwd, { bigint: true }).ino;
    writeFileSync(join(source.cwd, shared), 'published content is longer');
    renameSync(join(source.cwd, moved), join(source.cwd, movedTo));
    writeFileSync(join(source.cwd, added), 'published creation');
    writeFileSync(join(independent.cwd, added), 'independent creation');
    const imported = await workspace.checkpoint('source');
    writeFileSync(local(draft), 'unpublished consumer draft');
    writeFileSync(local(reset), 'consumer overlay to undo');
    const original = await workspace.checkpoint('consumer');
    const draftEntry = original.changes.find(entry => entry.path === draft)!;
    const addedId = imported.changes.find(entry => entry.path === added)!.fileId;
    expect(addedId).not.toBe((await workspace.inspect('independent', [added]))[0]!.fileId);
    expect(addedId).not.toBe(draftEntry.fileId);
    const overlay = [...imported.changes, draftEntry];

    const old = openSync(local(shared), 'r');
    let receipt: WorkspaceCheckpoint;
    try {
      expect(readFrom(old, 64)).toBe('old content');
      await expectRefusal(workspace.switchView!('consumer', 2, original.seq, overlay), 'STALE_GENERATION');
      await expectRefusal(workspace.switchView!('consumer', 1, original.seq, [
        ...overlay, { ...overlay.find(entry => entry.path === added)!, path: 'src/duplicate.txt' },
      ]), 'CHECKPOINT_CORRUPT');
      expect(readFileSync(local(shared), 'utf8')).toBe('old content');
      expect((await workspace.status()).views.consumer.seq).toBe(original.seq);
      const kernel = dlopen('kernel32.dll', {
        CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
        CreateFileMappingW: { args: ['u64', 'ptr', 'u32', 'u32', 'u32', 'ptr'], returns: 'u64' },
        MapViewOfFile: { args: ['u64', 'u32', 'u32', 'u32', 'u64'], returns: 'ptr' },
        UnmapViewOfFile: { args: ['ptr'], returns: 'bool' },
        CloseHandle: { args: ['u64'], returns: 'bool' },
      });
      try {
        const file = kernel.symbols.CreateFileW(ptr(Buffer.from(`${local(reset)}\0`, 'utf16le')),
          0xc0000000, 7, null, 3, 0, null); // GENERIC_READ | GENERIC_WRITE, OPEN_EXISTING
        if (file === 0xffffffffffffffffn) throw new Error('Cannot acquire the Win32 writer for the mapping.');
        const mapping = kernel.symbols.CreateFileMappingW(file, null, 4, 0, 0, null); // PAGE_READWRITE
        kernel.symbols.CloseHandle(file);
        if (!mapping) throw new Error('Cannot create a writable Win32 mapping.');
        try {
          const mapped = kernel.symbols.MapViewOfFile(mapping, 2, 0, 0, 0n); // FILE_MAP_WRITE
          if (!mapped) throw new Error('Cannot retain the writable Win32 mapping.');
          try {
            await expectRefusal(workspace.switchView!('consumer', 1, original.seq, overlay), 'WRITERS_PENDING');
          } finally { kernel.symbols.UnmapViewOfFile(mapped); }
        } finally { kernel.symbols.CloseHandle(mapping); }
      } finally { kernel.close(); }
      receipt = await workspace.switchView!('consumer', 1, original.seq, overlay);
      expect(receipt.seq).toBe(original.seq + 1);
      expect(await workspace.openView('consumer', 1, receipt.id)).toEqual(consumer);
      expect((await workspace.status()).views.consumer).toMatchObject({ ...consumer, generation: 1, seq: receipt.seq });
      expect(statSync(consumer.cwd, { bigint: true }).ino).toBe(rootInode);
      expect(statSync(local(shared), { bigint: true }).ino).toBe(fileInode);
      expect(readFileSync(local(shared), 'utf8')).toBe('published content is longer');
      expect(readFrom(old, 64)).toBe('old content');
      expect(() => writeSync(old, 'forbidden')).toThrow();
      expect(readFileSync(local(draft), 'utf8')).toBe('unpublished consumer draft');
      expect(readFileSync(local(reset), 'utf8')).toBe('base');
      expect(readFileSync(local(added), 'utf8')).toBe('published creation');
      expect(readFileSync(local(movedTo), 'utf8')).toBe('kept on rename');
      expect(existsSync(local(moved))).toBe(false);
      expect(readFileSync(join(baseline.root, shared), 'utf8')).toBe('old content');
      const [movedMeta, addedMeta, draftMeta, resetMeta] = await workspace.inspect('consumer', [movedTo, added, draft, reset]);
      expect(movedMeta?.fileId).toBe(movedId);
      expect(addedMeta?.fileId).toBe(addedId);
      expect(draftMeta?.revision).toBe(draftEntry.revision);
      expect(resetMeta?.revision).toBe(String(receipt.seq));
      await expectRefusal(workspace.switchView!('consumer', 1, original.seq, []), 'STALE');
    } finally { closeSync(old); }

    await workspace.close();
    workspace = await mountWorkspace(baseline, 2);
    const resumed = await workspace.openView('consumer', 2, receipt.id);
    expect((await workspace.status()).views.consumer.seq).toBe(receipt.seq);
    expect(readFileSync(join(resumed.cwd, shared), 'utf8')).toBe('published content is longer');
    expect((await workspace.inspect('consumer', [added]))[0]?.fileId).toBe(addedId);
    writeFileSync(join(resumed.cwd, 'src/after-restart.txt'), 'new creation after restart');
    expect(BigInt((await workspace.inspect('consumer', ['src/after-restart.txt']))[0]!.fileId)).toBeGreaterThan(BigInt(addedId));
  } finally {
    await workspace?.close();
    rmSync(baseline.root, { recursive: true, force: true });
  }
}, 10_000);

live('remount preserves the exact tombstone revision after a case-only rename and an edit', async () => {
  const baseline = fixture();
  let workspace: Workspace | undefined;
  try {
    workspace = await mountWorkspace(baseline, 1);
    const { cwd } = await workspace.openView('group', 1);
    const original = 'src/shared.txt', recased = 'src/SHARED.txt';
    renameSync(join(cwd, original), join(cwd, recased));
    const rename = await workspace.checkpoint('group');
    writeFileSync(join(cwd, recased), 'edited after recasing');
    const saved = await workspace.checkpoint('group');
    expect(saved.changes.find(entry => entry.path === original)).toMatchObject({ mode: 0, revision: String(rename.seq) });
    expect(saved.changes.find(entry => entry.path === recased)?.revision).toBe(String(saved.seq));
    await workspace.close();

    workspace = await mountWorkspace(baseline, 2);
    const resumed = await workspace.openView('group', 2, saved.id);
    expect(await workspace.capture('group')).toEqual(saved);
    expect(readFileSync(join(resumed.cwd, recased), 'utf8')).toBe('edited after recasing');
  } finally {
    await workspace?.close();
    rmSync(baseline.root, { recursive: true, force: true });
  }
}, 10_000);

live('switch advances both affected directory revisions and preserves unrelated metadata', async () => {
  const baseline = fixture();
  let workspace: Workspace | undefined;
  try {
    workspace = await mountWorkspace(baseline, 1);
    const [source, target] = await Promise.all([workspace.openView('source', 1), workspace.openView('target', 1)]);
    const directories = ['', 'src', 'dst', 'untouched'];
    const before = await workspace.inspect('target', directories);
    const times = directories.map(path => statSync(join(target.cwd, path)).mtimeMs);
    renameSync(join(source.cwd, 'src/moved.txt'), join(source.cwd, 'dst/moved.txt'));
    unlinkSync(join(source.cwd, 'src/reset.txt'));
    writeFileSync(join(source.cwd, 'published.txt'), 'root addition');
    const point = await workspace.checkpoint('source');
    const switched = await workspace.switchView!('target', 1, 0, point.changes);
    const after = await workspace.inspect('target', directories);
    for (const [i, path] of directories.slice(0, 3).entries()) {
      expect(after[i]).toMatchObject({ revision: String(switched.seq), fileId: before[i]?.fileId });
      expect(statSync(join(target.cwd, path)).mtimeMs).toBeGreaterThan(times[i]);
    }
    expect(after[3]).toEqual(before[3]);
    expect(statSync(join(target.cwd, 'untouched')).mtimeMs).toBe(times[3]);
    await workspace.close();

    workspace = await mountWorkspace(baseline, 2);
    await workspace.openView('target', 2, switched.id);
    expect(await workspace.inspect('target', directories)).toEqual(after);
    expect(await workspace.capture('target')).toEqual(switched);
  } finally {
    await workspace?.close();
    rmSync(baseline.root, { recursive: true, force: true });
  }
}, 10_000);

live('review relay resolves an immutable root and producer relay scopes switching and publication', async () => {
  const baseline = fixture();
  let workspace: Workspace | undefined;
  try {
    workspace = await mountWorkspace(baseline, 1);
    const [producer, other] = await Promise.all([workspace.openView('producer', 1), workspace.openView('other', 1)]);
    const shared = 'src/shared.txt';
    writeFileSync(join(producer.cwd, shared), 'review bytes');
    const pinned = await workspace.checkpoint('producer');
    const review = await serveReviewProvider(workspace, 'producer', 'candidate', pinned.changes, () => {});
    const notified = Promise.withResolvers<void>();
    let active = true, terminalAuthorized = true, departures = 0, publications = 0;
    const owner = serveProvider(workspace, 'producer', () => {
      if (!active) throw new WorkspaceError('ATTEMPT_SEALED', 'The producer attempt is sealed.');
    }, () => { departures++; }, () => { publications++; notified.resolve(); }, id => {
      if (id !== 'producer-check') throw new WorkspaceError('WORKSPACE_RELAY', 'Unbound producer snapshot.');
    }, () => {
      if (!terminalAuthorized) throw new WorkspaceError('ATTEMPT_REVOKED', 'Terminal notification identity changed.');
    });
    const reader = connectProvider(review.capability, 'producer');
    const worker = connectProvider(owner.capability, 'producer');
    const wrongGroup = connectProvider(owner.capability, 'other');
    try {
      await expectRefusal(wrongGroup.switchView!('producer', 1, pinned.seq, []), 'WORKSPACE_RELAY');
      await expectRefusal(wrongGroup.switchView!('other', 1, 0, []), 'STALE');
      await expectRefusal(reader.switchView!('producer', 1, pinned.seq, []), 'WORKSPACE_RELAY');
      await expectRefusal(reader.checkpoint('producer'), 'WORKSPACE_RELAY');
      await expectRefusal(reader.notifyPublished!(), 'WORKSPACE_RELAY');
      await expectRefusal(worker.snapshot('unbound', pinned.changes), 'WORKSPACE_RELAY');
      const switched = await worker.switchView!('producer', 1, pinned.seq, []);
      expect(switched.seq).toBe(pinned.seq + 1);
      expect(readFileSync(join(producer.cwd, shared), 'utf8')).toBe('old content');
      expect(readFileSync(join(other.cwd, shared), 'utf8')).toBe('old content');
      expect((await reader.status()).views).toEqual({
        producer: { ...review.root, generation: 0, seq: 0, writableHandles: 0 },
      });
      expect(await reader.inspect('producer', [shared])).toMatchObject([{ size: 'review bytes'.length }]);
      expect(readFileSync(join(review.root.cwd, shared), 'utf8')).toBe('review bytes');
      expect(() => writeFileSync(join(review.root.cwd, shared), 'attempted mutation')).toThrow();
      expect(readFileSync(join(review.root.cwd, shared), 'utf8')).toBe('review bytes');
      active = false;
      await expectRefusal(worker.status(), 'ATTEMPT_SEALED');
      await expectRefusal(worker.switchView!('producer', 1, switched.seq, pinned.changes), 'ATTEMPT_SEALED');
      terminalAuthorized = false;
      await expectRefusal(worker.notifyPublished!(), 'ATTEMPT_REVOKED');
      await expectRefusal(worker.departed(), 'ATTEMPT_REVOKED');
      terminalAuthorized = true;
      await worker.notifyPublished!();
      await notified.promise;
      await worker.departed();
      expect({ publications, departures }).toEqual({ publications: 1, departures: 1 });
    } finally {
      await Promise.all([reader.close(), worker.close(), wrongGroup.close()]);
      review.close();
      owner.close();
    }
  } finally {
    await workspace?.close();
    rmSync(baseline.root, { recursive: true, force: true });
  }
}, 10_000);
