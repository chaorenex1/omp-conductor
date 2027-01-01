import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { directoryMode, fileMode } from '../src/baseline/baseline-files.ts';
import { digest, git, inspectRepository } from '../src/baseline/baseline-git.ts';
import type { FileDelta } from '../src/collaboration/contribution-replay.ts';
import { inspectDisk, protectDisk } from '../src/publication/protected-disk.ts';
import { readContent, writeContent } from '../src/storage/content-objects.ts';
import { posixP2 } from './p2-recovery-fixture.ts';

const windows = test.skipIf(process.platform !== 'win32' || process.arch !== 'x64');

async function fixture(run: (baseline: Baseline) => Promise<void>) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'conductor-ntfs-'));
  try {
    mkdirSync(join(root, 'parent'));
    mkdirSync(join(root, 'empty'));
    for (const path of ['a.txt', 'parent/b.txt', 'empty/.keep']) writeFileSync(join(root, path), 'before');
    git(root, ['init', '--initial-branch=main']).check();
    git(root, ['add', '.']).check();
    git(root, ['-c', 'user.name=Conductor Test', '-c', 'user.email=author@example.com', 'commit', '-m', 'base']).check();
    rmSync(join(root, 'empty/.keep'));
    await run(prepareBaseline(root, { legacyCapture: true }));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function delta(baseline: Baseline, path: string, content: string | null): FileDelta {
  const before = baseline.entries.find(row => row.path === path) ?? null;
  return { path, before, after: content === null ? null :
    { path, object: writeContent(baseline.root, Buffer.from(content)), mode: fileMode, size: Buffer.byteLength(content) } };
}

function outside(root: string, body: string) {
  const result = Bun.spawnSync([process.execPath, '-e', `
    import { linkSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
    ${body}
  `], { cwd: root });
  expect(result.stderr.toString()).toBe('');
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout.toString());
}

windows('holds existing, created and delete-pending names through verification on the original NTFS volume', () => fixture(async baseline => {
  const { root } = baseline;
  const index = readFileSync(baseline.repository.indexPath);
  const replacement = 'r'.repeat(256 * 1024 + 1);
  const changes = [delta(baseline, '新/nested/c.txt', 'created'), delta(baseline, 'a.txt', replacement), delta(baseline, 'parent/b.txt', null),
    { path: '新', before: null, after: { path: '新', size: 0, mode: directoryMode, object: null } },
    { path: '新/nested', before: null, after: { path: '新/nested', size: 0, mode: directoryMode, object: null } }];
  using state = new Database(join(root, '.omp/conductor/test-settlement.sqlite'));
  state.exec('CREATE TABLE publication (revision INTEGER PRIMARY KEY)');
  const disk = await protectDisk(baseline, changes);
  try {
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('before');
    // NTFS permits independently shared alternate streams despite a DELETE
    // lease over the unnamed stream. Quarantine must preserve this third value.
    expect(outside(root, `writeFileSync('parent/b.txt:label', 'outside'); console.log('true');`)).toBeTrue();
    for (const { index } of disk.items) await disk.apply(index);
    disk.verify();
    state.transaction(() => {
      state.run('INSERT INTO publication VALUES (1)');
      expect(outside(root, `
      const actions = [
        () => writeFileSync('a.txt', 'external'),
        () => renameSync('a.txt', 'old.txt'),
        () => linkSync('a.txt', 'aliased.txt'),
        () => renameSync('parent', 'old-parent'),
        () => writeFileSync('新/nested/c.txt', 'external'),
        () => renameSync('新', 'replaced'),
        () => writeFileSync('parent/b.txt', 'race', { flag: 'wx' }),
        () => writeFileSync('parent/b.txt:label', 'race'),
      ];
      console.log(JSON.stringify(actions.map(action => { try { action(); return true; } catch { return false; } })));
      `)).toEqual(Array(8).fill(false));
    }).immediate();
  } finally { await disk.close(); }
  expect(state.query('SELECT revision FROM publication').get()).toEqual({ revision: 1 });
  expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe(replacement);
  expect(readFileSync(join(root, '新/nested/c.txt'), 'utf8')).toBe('created');
  expect(() => readFileSync(join(root, 'parent/b.txt'))).toThrow(/ENOENT/);
  const retired = disk.items.find(item => item.path === 'parent/b.txt')!.temporary!;
  expect(readFileSync(join(root, retired), 'utf8')).toBe('before');
  expect(readFileSync(join(root, `${retired}:label`), 'utf8')).toBe('outside');
  expect(baseline.head).toBe(git(root, ['rev-parse', 'HEAD']).text());
  expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
}));

windows('revalidates the catalog BLOB before creating a protected worktree path', () => fixture(async baseline => {
  const { root } = baseline;
  const path = join(root, 'new.txt');
  const change = delta(baseline, 'new.txt', 'planned');
  const disk = await protectDisk(baseline, [change]);
  try {
    using catalog = new Database(join(root, '.omp/conductor/objects.db'), { readwrite: true, strict: true });
    const { object, size } = change.after!;
    expect(catalog.run('UPDATE content_objects SET body=? WHERE digest=? AND full_kind=1', [Buffer.alloc(size, 0x78), object]).changes).toBe(1);
    await expect(disk.apply(0, undefined, () => { throw new Error('Unexpected permission to start the disk write'); }))
      .rejects.toMatchObject({ code: 'PROTECTION_LOST', message: expect.stringContaining(object!) });
    expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
  } finally { await disk.close(); }
}));

test.skipIf(!posixP2 && !(process.platform === 'win32' && process.arch === 'x64'))(
  'publication cannot use a BLOB corrupted or removed as writer confirmation completes', () => fixture(async baseline => {
    const { root } = baseline;
    const index = readFileSync(baseline.repository.indexPath);
    using catalog = new Database(join(root, '.omp', 'conductor', 'objects.db'), { readwrite: true, strict: true });
    for (const [path, damage] of [['new.txt', 'corrupt'], ['a.txt', 'delete']] as const) {
      const change = delta(baseline, path, `planned ${damage}`);
      const { object, size } = change.after!;
      const disk = await protectDisk(baseline, [change]);
      const entered = Promise.withResolvers<void>(), confirmed = Promise.withResolvers<void>();
      let receipts = 0, writeStarts = 0;
      const apply = disk.apply(0, () => { receipts++; }, () => { writeStarts++; }, {
        confirmWriters() {
          entered.resolve();
          return confirmed.promise;
        },
      });
      try {
        await Promise.race([entered.promise, apply]);
        confirmed.resolve();
        // Confirmation has succeeded, but apply cannot resume before this external SQL commit.
        const changed = damage === 'corrupt'
          ? catalog.run('UPDATE content_objects SET body=? WHERE digest=? AND full_kind=1', [Buffer.alloc(size, 0x78), object]).changes
          : catalog.run('DELETE FROM content_objects WHERE digest=? AND full_kind=1', [object]).changes;
        expect(changed).toBe(1);
        await expect(apply).rejects.toMatchObject({ code: 'PROTECTION_LOST', message: expect.stringContaining(object!) });
        expect(writeStarts).toBe(0);
        expect(receipts).toBe(0);
      } finally {
        confirmed.resolve();
        await Promise.allSettled([apply]);
        await disk.close();
      }
      expect(lstatSync(join(root, 'new.txt'), { throwIfNoEntry: false })).toBeUndefined();
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('before');
    }
    expect(baseline.head).toBe(git(root, ['rev-parse', 'HEAD']).text());
    expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
  }));

windows('refuses same-byte object and parent substitution before any planned write', () => fixture(async baseline => {
  const { root } = baseline;
  const changes = [delta(baseline, 'a.txt', 'planned'), delta(baseline, 'parent/b.txt', 'planned')];
  outside(root, `
    renameSync('parent/b.txt', 'parent/old');
    writeFileSync('parent/b.txt', 'before');
    console.log('true');
  `);
  await expect(protectDisk(baseline, changes)).rejects.toThrow(/Original object identity changed/);
  outside(root, `
    rmSync('parent/b.txt');
    renameSync('parent/old', 'parent/b.txt');
    renameSync('parent', 'old-parent');
    mkdirSync('parent');
    writeFileSync('parent/b.txt', 'before');
    console.log('true');
  `);
  await expect(protectDisk(baseline, changes)).rejects.toThrow(/Original parent identity changed/);
  expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('before');
  expect(readFileSync(join(root, 'parent/b.txt'), 'utf8')).toBe('before');
}));

windows('a competing create is never clobbered and stops every later operation', () => fixture(async baseline => {
  const { root } = baseline;
  const disk = await protectDisk(baseline, [delta(baseline, 'a.txt', 'installed'), delta(baseline, 'new.txt', 'planned'),
    delta(baseline, 'parent/b.txt', 'untouched')]);
  try {
    const receipt = await disk.apply(0);
    expect(receipt.afterIdentity).toBe(baseline.diskIdentities!['a.txt']);
    await expect(disk.apply(1, undefined, () => {
      outside(root, `writeFileSync('new.txt', 'third value', { flag: 'wx' }); console.log('true');`);
    })).rejects.toThrow(/Exclusive NTFS create/);
    await expect(disk.apply(2)).rejects.toThrow(/no longer active/);
    expect(() => disk.verify()).toThrow(/no longer active/);
  } finally { await disk.close(); }
  expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('installed');
  expect(readFileSync(join(root, 'new.txt'), 'utf8')).toBe('third value');
  expect(readFileSync(join(root, 'parent/b.txt'), 'utf8')).toBe('before');
}));

windows('requires durable physical identities for objects created by earlier batches', () => fixture(async baseline => {
  const created = delta(baseline, 'new.txt', 'one');
  const first = await protectDisk(baseline, [created]);
  let identity: string | null;
  try { identity = (await first.apply(0)).afterIdentity; first.verify(); }
  finally { await first.close(); }
  const newer = { ...delta(baseline, 'new.txt', 'two'), before: created.after };
  await expect(protectDisk(baseline, [newer])).rejects.toThrow(/Missing trusted original object identity/);
  const next = await protectDisk(baseline, [newer], { identities: { 'new.txt': identity } });
  try { await next.apply(0); next.verify(); }
  finally { await next.close(); }
  expect(readFileSync(join(baseline.root, 'new.txt'), 'utf8')).toBe('two');
  expect(outside(baseline.root, `
    renameSync('new.txt', 'old');
    writeFileSync('new.txt', 'two');
    console.log('true');
  `)).toBeTrue();
  await expect(protectDisk(baseline, [{ ...newer, before: newer.after }], { identities: { 'new.txt': identity } }))
    .rejects.toThrow(/Original object identity changed/);
}));

windows('denies the whole batch when a later destination directory disallows creating files', () => fixture(async baseline => {
  const parent = join(baseline.root, 'parent');
  // Deny Everyone FILE_ADD_FILE, not directory listing or READ_CONTROL.
  const deny = Bun.spawnSync(['icacls', parent, '/deny', '*S-1-1-0:(WD)']);
  expect(deny.exitCode).toBe(0);
  try {
    await expect(protectDisk(baseline, [delta(baseline, 'a.txt', 'planned'), delta(baseline, 'parent/denied.txt', 'planned')]))
      .rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('Insufficient original directory permissions') });
    expect(readFileSync(join(baseline.root, 'a.txt'), 'utf8')).toBe('before');
    expect(() => readFileSync(join(parent, 'denied.txt'))).toThrow(/ENOENT/);
  } finally {
    expect(Bun.spawnSync(['icacls', parent, '/remove:d', '*S-1-1-0']).exitCode).toBe(0);
  }
}));

windows('creation-time edits after verification do not invalidate original file, parent, or Git identities', () => fixture(async baseline => {
  const first = delta(baseline, 'a.txt', 'written');
  const disk = await protectDisk(baseline, [first]);
  const paths = ['a.txt', 'parent', '.', '.git'].map(path => join(baseline.root, path));
  const birth = paths.map(path => lstatSync(path, { bigint: true }).birthtimeNs);
  let afterIdentity: string | null;
  try {
    afterIdentity = (await disk.apply(0)).afterIdentity;
    disk.verify();
    expect(outside(baseline.root, `
      import { dlopen } from 'bun:ffi';
      const { symbols: api } = dlopen('kernel32.dll', {
        CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
        SetFileTime: { args: ['u64', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
        CloseHandle: { args: ['u64'], returns: 'i32' },
      });
      const time = Buffer.alloc(8);
      time.writeBigUInt64LE(125000000000000000n);
      const changed = ${JSON.stringify(paths)}.map(path => {
        const file = api.CreateFileW(Buffer.from(path + '\\0', 'utf16le'), 0x100, 7, null, 3, 0x02000000, null);
        if (file === 0xffffffffffffffffn) throw new Error('Cannot acquire attribute-only handle');
        try { return Boolean(api.SetFileTime(file, time, null, null)); }
        finally { api.CloseHandle(file); }
      });
      console.log(JSON.stringify(changed));
    `)).toEqual(paths.map(() => true));
    expect(paths.map(path => lstatSync(path, { bigint: true }).birthtimeNs)).not.toEqual(birth);
    disk.verify();
  } finally { await disk.close(); }
  const repo = inspectRepository(baseline.root);
  expect(repo.rootIdentity).toBe(baseline.rootIdentity);
  expect(repo.repository).toEqual(baseline.repository);
  const second = await protectDisk(baseline, [
    { ...delta(baseline, 'a.txt', 'next'), before: first.after }, delta(baseline, 'parent/b.txt', 'next'),
  ], { identities: { 'a.txt': afterIdentity } });
  try {
    for (const { index } of second.items) await second.apply(index);
    second.verify();
  } finally { await second.close(); }
  expect(readFileSync(join(baseline.root, 'a.txt'), 'utf8')).toBe('next');
  expect(readFileSync(join(baseline.root, 'parent/b.txt'), 'utf8')).toBe('next');
}));

windows('an inherit-only deny on a new nested directory blocks the whole batch before any writes', () => fixture(async baseline => {
  const parent = join(baseline.root, 'parent');
  // Current parent allows subdirectory creation. Its descendant directories
  // inherit an effective deny of FILE_ADD_FILE.
  expect(Bun.spawnSync(['icacls', parent, '/deny', '*S-1-1-0:(CI)(IO)(WD)']).exitCode).toBe(0);
  try {
    const changes = [delta(baseline, 'a.txt', 'planned'), delta(baseline, 'parent/new/nested/denied.txt', 'planned')];
    for (const path of ['parent/new', 'parent/new/nested']) {
      changes.push({ path, before: null, after: { path, size: 0, mode: directoryMode, object: null } });
    }
    await expect(protectDisk(baseline, changes)).rejects.toMatchObject({
      code: 'UNSUPPORTED', message: 'Insufficient original directory permissions: parent/new/nested',
    });
    expect(readFileSync(join(baseline.root, 'a.txt'), 'utf8')).toBe('before');
    expect(() => lstatSync(join(parent, 'new'))).toThrow(/ENOENT/);
    // Exercise NTFS's actual inherited policy as a separate physical control.
    const native = join(parent, 'native-control/nested');
    mkdirSync(native, { recursive: true });
    expect(() => writeFileSync(join(native, 'denied.txt'), 'native control')).toThrow(/EACCES|EPERM/);
  } finally { expect(Bun.spawnSync(['icacls', parent, '/remove:d', '*S-1-1-0']).exitCode).toBe(0); }
}));

windows('refuses unsupported directory operations before touching other files', () => fixture(async baseline => {
  const a = delta(baseline, 'a.txt', 'planned');
  const dir = delta(baseline, 'parent', null);
  const move = [a, { ...dir, before: { ...dir.before!, fileId: '7' } },
    { path: 'moved', before: null, after: { ...dir.before!, path: 'moved', fileId: '7' } }];
  await expect(protectDisk(baseline, move)).rejects.toThrow(/Unsupported original worktree move/);
  await expect(protectDisk(baseline, [a, delta(baseline, 'empty', null)])).rejects.toThrow(/Unsupported original directory deletion/);
  expect(readFileSync(join(baseline.root, 'a.txt'), 'utf8')).toBe('before');
  expect(readFileSync(join(baseline.root, 'parent/b.txt'), 'utf8')).toBe('before');
}));

windows('regular-file move keeps its physical identity and protects both names through settlement', () => fixture(async baseline => {
  const { root } = baseline;
  const before = { ...delta(baseline, 'parent/b.txt', null).before!, fileId: '17' };
  const after = { ...delta(baseline, 'destination.txt', 'moved with new content').after!, fileId: '17' };
  const disk = await protectDisk(baseline, [{ path: after.path, before: null, after }, { path: before.path, before, after: null }]);
  try {
    expect((await disk.apply(0)).path).toBe(before.path);
    const moved = await disk.apply(1);
    expect(moved.afterIdentity).toBe(baseline.diskIdentities!['parent/b.txt']);
    disk.verify();
    expect(outside(root, `
      const actions = [
        () => writeFileSync('parent/b.txt', 'external', {flag:'wx'}),
        () => writeFileSync('destination.txt', 'external'),
        () => renameSync('destination.txt', 'other.txt'),
      ];
      console.log(JSON.stringify(actions.map(action => { try { action(); return true; } catch { return false; } })));
    `)).toEqual([false, false, false]);
  } finally { await disk.close(); }
  expect(readFileSync(join(root, after.path), 'utf8')).toBe('moved with new content');
  expect(() => readFileSync(join(root, before.path))).toThrow(/ENOENT/);
}));

windows('competing destination aborts a move without clobbering the target or losing the source', () => fixture(async baseline => {
  const { root } = baseline;
  const before = { ...delta(baseline, 'parent/b.txt', null).before!, fileId: '17' };
  const after = { ...before, path: 'destination.txt' };
  const disk = await protectDisk(baseline, [{ path: before.path, before, after: null }, { path: after.path, before: null, after }]);
  try {
    await disk.apply(0);
    await expect(disk.apply(1, undefined, () => {
      outside(root, `writeFileSync('destination.txt', 'third', { flag: 'wx' }); console.log('true');`);
    })).rejects.toThrow(/Rename protected original/);
    expect(() => disk.verify()).toThrow(/no longer active/);
  } finally { await disk.close(); }
  expect(readFileSync(join(root, after.path), 'utf8')).toBe('third');
  expect(readFileSync(join(root, disk.items[0].temporary!), 'utf8')).toBe('before');
}));

test.skipIf(!posixP2 && !(process.platform === 'win32' && process.arch === 'x64'))(
  'a materialized move does not retire the source when the destination is occupied before issuance',
  () => fixture(async baseline => {
    const { root } = baseline;
    const source = 'parent/b.txt';
    const destination = 'destination.txt';
    const disk = await protectDisk(baseline, [delta(baseline, source, null), delta(baseline, destination, 'merged')],
      { createBeforeDelete: true });
    try {
      writeFileSync(join(root, destination), 'external', { flag: 'wx' });
      let issued = false;
      await expect(disk.apply(0, undefined, () => { issued = true; })).rejects.toMatchObject({ code: 'PROTECTION_LOST' });
      expect(issued).toBeFalse();
    } finally { await disk.close(); }
    expect(readFileSync(join(root, source), 'utf8')).toBe('before');
    expect(readFileSync(join(root, destination), 'utf8')).toBe('external');
  }));

windows('serializes disjoint goals with different project roots on the same real worktree', () => fixture(async baseline => {
  const nested = prepareBaseline(join(baseline.root, 'parent'), { legacyCapture: true });
  const first = delta(baseline, 'a.txt', '');
  const other = delta(nested, 'b.txt', 'second');
  const disk = await protectDisk(baseline, [first]);
  try {
    await expect(protectDisk(nested, [other])).rejects.toMatchObject({ code: 'BUSY' });
    // A separate process and a nested goal must still contend on a single real worktree.
    const modulePath = new URL('../src/publication/protected-disk.ts', import.meta.url).href;
    expect(outside(baseline.root, `
      import { protectDisk } from ${JSON.stringify(modulePath)};
      try {
        const disk = await protectDisk(${JSON.stringify(nested)}, [${JSON.stringify(other)}]);
        await disk.close();
        console.log('null');
      } catch (error) { console.log(JSON.stringify(error.message)); }
    `)).toMatch(/Original worktree is busy/);
    await disk.apply(0);
    disk.verify();
  } finally { await disk.close(); }
  expect(readFileSync(join(baseline.root, 'a.txt'), 'utf8')).toBe('');
  const next = await protectDisk(nested, [other]);
  try { await next.apply(0); next.verify(); }
  finally { await next.close(); }
  expect(readFileSync(join(nested.root, 'b.txt'), 'utf8')).toBe('second');
}));

async function withMapping(path: string, writable: boolean, run: () => Promise<void>) {
  const child = Bun.spawn([process.execPath, '-e', `
    import { dlopen } from 'bun:ffi';
    const { symbols: api } = dlopen('kernel32.dll', {
      CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
      CreateFileMappingW: { args: ['u64', 'ptr', 'u32', 'u32', 'u32', 'ptr'], returns: 'u64' },
      MapViewOfFile: { args: ['u64', 'u32', 'u32', 'u32', 'u64'], returns: 'ptr' },
      CloseHandle: { args: ['u64'], returns: 'i32' },
    });
    const file = api.CreateFileW(Buffer.from(${JSON.stringify(`${path}\0`)}, 'utf16le'), ${writable ? 0xc0000000 : 0x80000000}, 7, null, 3, 0, null);
    if (file === 0xffffffffffffffffn) throw new Error('Could not open race target');
    const mapping = api.CreateFileMappingW(file, null, ${writable ? 4 : 2}, 0, 0, null);
    if (!mapping || !api.MapViewOfFile(mapping, ${writable ? 2 : 4}, 0, 0, 0n)) throw new Error('Could not create race mapping');
    api.CloseHandle(file);
    api.CloseHandle(mapping);
    console.log('ready');
    await Bun.stdin.stream().getReader().read();
  `], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
  try {
    const reader = child.stdout.getReader();
    try { expect(Buffer.from((await reader.read()).value ?? []).toString().trim()).toBe('ready'); }
    finally { reader.releaseLock(); }
    await run();
  } finally {
    child.stdin.end();
    await child.exited;
  }
}

windows('an outstanding external writable mapping blocks acquisition even after its file handle closes', () => fixture(async baseline => {
  await withMapping(join(baseline.root, 'parent/b.txt'), true, async () => {
    const changes = [delta(baseline, 'a.txt', 'planned'), delta(baseline, 'parent/b.txt', 'planned')];
    await expect(protectDisk(baseline, changes)).rejects.toThrow(/Open protected NTFS object .*0xc0000043/);
    await expect(inspectDisk(baseline, changes)).rejects.toMatchObject({ code: 'BUSY' });
    expect(readFileSync(join(baseline.root, 'a.txt'), 'utf8')).toBe('before');
  });
}));

windows('protected inspection stores same-object external content and excludes external writes through verification', () => fixture(async baseline => {
  const { root } = baseline;
  const actual = 'updated by user';
  const path = 'parent/b.txt';
  const before = { ...delta(baseline, path, 'team').before!, fileId: '42', revision: '8' };
  const changed = delta(baseline, path, 'team');
  const untracked = 'proposed.txt';
  const changes = [{ ...changed, before }, delta(baseline, untracked, 'new')];
  writeFileSync(join(root, path), actual);
  writeFileSync(join(root, 'a.txt'), 'unselected user bytes');
  const inspection = await inspectDisk(baseline, changes);
  const object = digest(actual);
  const catalogPath = join(root, '.omp/conductor/objects.db');
  try {
    expect([...inspection.entries.keys()]).toEqual([path, untracked]);
    expect(inspection.entries.get(path)).toEqual({
      identity: baseline.diskIdentities![path], entry: { ...before, size: Buffer.byteLength(actual), object },
    });
    expect(inspection.entries.get(untracked)).toEqual({ identity: null, entry: null });
    expect(readContent(root, object, Buffer.byteLength(actual)).toString('utf8')).toBe(actual);
    using catalog = new Database(catalogPath, { readonly: true, strict: true });
    expect(catalog.query('SELECT full_kind AS kind FROM content_objects WHERE digest=?').get(object)).toEqual({ kind: 1 });
    expect(catalog.query('SELECT full_kind AS kind FROM content_objects WHERE digest=?').get(digest('unselected user bytes'))).toBeNull();
    expect(outside(root, `
      const actions = [
        () => writeFileSync('parent/b.txt', 'cannot race'),
        () => renameSync('parent', 'old-parent'),
        () => renameSync(${JSON.stringify(catalogPath)}, 'replacement-catalog'),
      ];
      console.log(JSON.stringify(actions.map(action => { try { action(); return true; } catch { return false; } })));
    `)).toEqual([false, false, false]);
    await expect(protectDisk(baseline, [delta(baseline, 'a.txt', 'team edit')])).rejects.toMatchObject({ code: 'BUSY' });
    inspection.verify();
  } finally { await inspection.close(); }
  expect(() => inspection.verify()).toThrow(/no longer active/);
  expect(readFileSync(join(root, path), 'utf8')).toBe(actual);
  await expect(protectDisk(baseline, [changed])).rejects.toMatchObject({ code: 'STALE' });
}));

windows('protected inspection rejects occupied targets and later arrivals at an absent ancestor', () => fixture(async baseline => {
  const { root } = baseline;
  const path = 'a-missing';
  const changes = [delta(baseline, `${path}/nested/new.txt`, 'planned'),
    ...[path, `${path}/nested`].map(path => ({ path, before: null, after: { path, mode: directoryMode, size: 0, object: null } }))];
  const inspection = await inspectDisk(baseline, changes);
  try {
    inspection.verify();
    outside(root, `mkdirSync('a-missing'); writeFileSync('a-missing/external.txt', 'third'); console.log('true');`);
    expect(() => inspection.verify()).toThrow(/Expected absent original path/);
  } finally { await inspection.close(); }
  expect(readFileSync(join(root, path, 'external.txt'), 'utf8')).toBe('third');
  await expect(inspectDisk(baseline, changes)).rejects.toMatchObject({ code: 'STALE' });
}));

windows('protected inspection fails closed on file replacement, missing targets and substituted parents', () => fixture(async baseline => {
  const { root } = baseline;
  const changes = [delta(baseline, 'parent/b.txt', 'team')];
  outside(root, `renameSync('parent/b.txt', 'parent/saved'); console.log('true');`);
  await expect(inspectDisk(baseline, changes)).rejects.toMatchObject({ code: 'STALE' });
  outside(root, `writeFileSync('parent/b.txt', 'before'); console.log('true');`);
  await expect(inspectDisk(baseline, changes)).rejects.toThrow(/Original object identity changed/);
  outside(root, `renameSync('parent', 'old-parent'); mkdirSync('parent'); writeFileSync('parent/b.txt', 'before'); console.log('true');`);
  await expect(inspectDisk(baseline, changes)).rejects.toThrow(/Original parent identity changed/);
}));

windows('protected inspection captures actual bytes, not control paths or junction targets', () => fixture(async baseline => {
  const { root } = baseline;
  const path = 'parent/b.txt';
  const changes = [delta(baseline, path, 'team')];
  const secret = `API_KEY=${'x'.repeat(32)}\n`;
  writeFileSync(join(root, path), secret);
  const inspection = await inspectDisk(baseline, changes);
  try {
    expect(inspection.entries.get(path)?.entry?.object).toBe(digest(secret));
    expect(readContent(root, digest(secret), Buffer.byteLength(secret)).toString('utf8')).toBe(secret);
  } finally { await inspection.close(); }
  const local = await inspectDisk(baseline, [delta(baseline, '.env', 'fixture')]);
  try { expect(local.entries.get('.env')).toEqual({ entry: null, identity: null }); }
  finally { await local.close(); }
  await expect(inspectDisk(baseline, [delta(baseline, '.omp/conductor/private', 'fixture')])).rejects.toThrow(/Excluded original worktree path/);
  rmSync(join(root, 'parent'), { recursive: true });
  symlinkSync(join(root, 'empty'), join(root, 'parent'), 'junction');
  await expect(inspectDisk(baseline, changes)).rejects.toThrow(/Reparse point in protected path/);
}));

windows('a read-only mapping blocks shrink without modifying the prefix and permits equal-size writes', () => fixture(async baseline => {
  const path = join(baseline.root, 'parent/b.txt');
  await withMapping(path, false, async () => {
    const shrinking = await protectDisk(baseline, [delta(baseline, 'parent/b.txt', 'cut')]);
    try {
      await expect(shrinking.apply(0)).rejects.toMatchObject({
        code: 'PROTECTION_LOST', message: expect.stringContaining('Truncate protected file'),
      });
    } finally { await shrinking.close(); }
    expect(readFileSync(path, 'utf8')).toBe('before');
    const equal = await protectDisk(baseline, [delta(baseline, 'parent/b.txt', 'edited')]);
    try { await equal.apply(0); equal.verify(); }
    finally { await equal.close(); }
    expect(readFileSync(path, 'utf8')).toBe('edited');
  });
}));
