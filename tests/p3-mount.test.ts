import { expect, test } from 'bun:test';
import { chmodSync, closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, readSync,
  renameSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { mountWorkspace } from '../src/workspace/workspace.ts';
import { backend, command, errno, live, mountedType, refusal, volumeType, withUnixWorkspace } from './p3-unix-fixture.ts';

live('real POSIX directory mount isolates branches and preserves open inodes across rename, replace and unlink', async () => {
  const dirs = ['cold', 'read', 'edited'];
  await withUnixWorkspace(root => {
    for (const dir of dirs) {
      mkdirSync(join(root, dir));
      writeFileSync(join(root, dir, 'input.txt'), `fixed ${dir}\n`);
    }
    writeFileSync(join(root, 'source.txt'), 'source inode\n');
    writeFileSync(join(root, 'destination.txt'), 'destination inode\n');
  }, async ({ workspace, baseline, mount }) => {
    const [a, same, b] = await Promise.all([
      workspace.openView('group-a', 1), workspace.openView('group-a', 1), workspace.openView('group-b', 1),
    ]);
    const status = await workspace.status();
    expect(status.backend).toBe(backend);
    expect(isAbsolute(status.mountRoot)).toBe(true);
    expect(mountedType(status.mountRoot)).toBe(volumeType);
    expect(readdirSync(status.mountRoot)).toEqual([]);
    expect(a).toEqual(same);
    expect(new Set([status.rootIdentity, a.rootIdentity, b.rootIdentity]).size).toBe(3);
    const fs = statSync(status.mountRoot, { bigint: true });
    expect(fs.dev).not.toBe(statSync(baseline.root, { bigint: true }).dev);
    for (const [id, view] of [['group-a', a], ['group-b', b]] as const) {
      expect(dirname(view.cwd)).toBe(status.mountRoot);
      expect(basename(view.cwd)).toMatch(/^view-[0-9a-f]{32}$/);
      expect(view.rootIdentity.startsWith(`${status.instance}:`)).toBe(true);
      expect(status.views[id]).toMatchObject({ ...view, generation: 1 });
      expect(statSync(view.cwd, { bigint: true }).dev).toBe(fs.dev);
    }
    expect(status.rootIdentity.startsWith(`${status.instance}:`)).toBe(true);
    expect(readdirSync(a.cwd).sort()).toEqual(['cold', 'destination.txt', 'edited', 'read', 'source.txt']);
    await refusal(workspace.openView('group-a', 2), 'STALE_GENERATION');
    await refusal(mount(2), 'WORKSPACE_ALREADY_MOUNTED');
    await refusal(workspace.inspect('group-a', ['../outside.txt']), 'INVALID_PATH');

    const pathA = (name: string) => join(a.cwd, name);
    const pathB = (name: string) => join(b.cwd, name);
    const read = (path: string) => readFileSync(path, 'utf8');
    expect(read(pathA('read/input.txt'))).toBe('fixed read\n');
    writeFileSync(pathA('edited/input.txt'), 'draft edit\n');
    expect(read(join(same.cwd, 'edited/input.txt'))).toBe('draft edit\n');
    writeFileSync(join(baseline.root, 'cold/input.txt'), 'external edit\n');
    mkdirSync(pathA('created'));
    writeFileSync(pathA('created/input.txt'), 'view only\n');
    for (const [name, contents] of [
      ['cold', 'fixed cold\n'], ['read', 'fixed read\n'], ['edited', 'draft edit\n'], ['created', 'view only\n'],
    ] as const) {
      renameSync(pathA(name), pathA(`${name}-moved`));
      errno(() => statSync(pathA(name)), 'ENOENT');
      expect(read(pathA(`${name}-moved/input.txt`))).toBe(contents);
    }
    errno(() => renameSync(pathA('cold-moved'), pathA('cold-moved/inside')), 'EINVAL');
    errno(() => renameSync(pathA('read-moved'), pathA('cold-moved')), 'ENOTEMPTY', 'EEXIST');
    expect(read(pathA('cold-moved/input.txt'))).toBe('fixed cold\n');
    expect(read(pathA('read-moved/input.txt'))).toBe('fixed read\n');
    errno(() => renameSync(pathA('read-moved'), pathB('other')), 'EXDEV');
    errno(() => linkSync(pathA('source.txt'), pathB('other')), 'EXDEV');
    errno(() => symlinkSync(baseline.root, pathA('escape')), 'EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP');
    errno(() => statSync(pathB('other')), 'ENOENT');
    expect(read(pathB('cold/input.txt'))).toBe('fixed cold\n');
    expect(read(pathB('edited/input.txt'))).toBe('fixed edited\n');
    expect(read(join(baseline.root, 'cold/input.txt'))).toBe('external edit\n');

    const [before] = await workspace.inspect('group-a', ['source.txt']);
    const oldSource = openSync(pathA('source.txt'), 'r+');
    try {
      const oldDestination = openSync(pathA('destination.txt'), 'r');
      try {
        const inode = fstatSync(oldSource, { bigint: true }).ino;
        renameSync(pathA('source.txt'), pathA('destination.txt'));
        expect(statSync(pathA('destination.txt'), { bigint: true }).ino).toBe(inode);
        expect(readFileSync(oldDestination, 'utf8')).toBe('destination inode\n');
        unlinkSync(pathA('destination.txt'));
        errno(() => statSync(pathA('destination.txt')), 'ENOENT');
        writeFileSync(pathA('source.txt'), 'replacement inode\n', { flag: 'wx' });
        const bytes = Buffer.alloc(32);
        const count = readSync(oldSource, bytes, 0, bytes.length, 0);
        expect(bytes.toString('utf8', 0, count)).toBe('source inode\n');
        errno(() => writeSync(oldSource, Buffer.from('late write'), 0, 10, 0), 'ESTALE');
        expect(statSync(pathA('source.txt'), { bigint: true }).ino).not.toBe(inode);
        expect(read(pathA('source.txt'))).toBe('replacement inode\n');
      } finally { closeSync(oldDestination); }
    } finally { closeSync(oldSource); }
    const [recreated, removed] = await workspace.inspect('group-a', ['source.txt', 'destination.txt']);
    expect(recreated?.fileId).not.toBe(before?.fileId);
    expect(removed).toBeNull();
    expect(read(pathB('source.txt'))).toBe('source inode\n');
    expect(read(pathB('destination.txt'))).toBe('destination inode\n');
    await workspace.close();
    expect(mountedType(status.mountRoot)).toBeUndefined();
    errno(() => statSync(a.cwd), 'ENOENT');
  });
}, 45_000);

const namespace = ['unshare', '--user', '--map-root-user', '--mount', '--propagation', 'private', '--'];
const namespaceLive = test.skipIf(process.platform !== 'linux' || process.env.OMP_CONDUCTOR_LIVE !== '1' ||
  (process.arch !== 'x64' && process.arch !== 'arm64') || !Bun.which('unshare') || !Bun.which('bash') ||
  Bun.spawnSync([...namespace, 'true'], { timeout: 2_000 }).exitCode !== 0);

namespaceLive('FUSE closes after local unmount while an idle child retains a copy of the mount namespace', async () => {
  await withUnixWorkspace(root => writeFileSync(join(root, 'seed'), 'original'), async ({ workspace }) => {
    const { cwd } = await workspace.openView('main', 1);
    const { mountRoot } = await workspace.status();
    const file = join(cwd, 'seed');
    const reader = openSync(file, 'r');
    try {
      const busy = await workspace.close().catch((error: unknown) => error);
      expect(busy).toMatchObject({ code: 'VIEWS_BUSY' });
      expect(readFileSync(file, 'utf8')).toBe('original');
    } finally { closeSync(reader); }

    // The child holds no workspace fd or cwd. Its watchdog breaks the old circular wait
    // by exiting unsuccessfully if close waits for the last namespace to disappear.
    const child = Bun.spawn([...namespace, 'bash', '-c', 'printf R; read -r -t 3 reply && test "$reply" = closed'], {
      stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
    });
    try {
      const ready = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(ready.value)).toBe('R');
      expect(readlinkSync(`/proc/${child.pid}/ns/mnt`)).not.toBe(readlinkSync('/proc/self/ns/mnt'));
      expect(mountedType(mountRoot, child.pid)).toBe(volumeType);
      await workspace.close();
      expect(mountedType(mountRoot)).toBeUndefined();
      errno(() => statSync(mountRoot), 'ENOENT');
      child.stdin.write('closed\n');
    } finally {
      child.stdin.end();
      await child.exited;
    }
    expect(child.exitCode).toBe(0);
  });
}, 10_000);

live('two POSIX directory mounts of the same baseline own independent mainlines', async () => {
  await withUnixWorkspace(root => writeFileSync(join(root, 'tracked.txt'), 'actual input'), async ({ baseline, workspace }) => {
    const other = await mountWorkspace(baseline, 1, {
      instance: crypto.randomUUID(), teamId: crypto.randomUUID(), onSpawn: ({ pid }) => expect(pid).toBeGreaterThan(0),
    });
    try {
      const [a, b] = await Promise.all([workspace.openView('main', 1), other.openView('main', 1)]);
      const parentA = dirname(a.cwd), parentB = dirname(b.cwd);
      expect(parentA).not.toBe(parentB);
      expect(mountedType(parentA)).toBe(volumeType);
      expect(mountedType(parentB)).toBe(volumeType);
      writeFileSync(join(a.cwd, 'tracked.txt'), 'private work');
      expect((await workspace.checkpoint('main')).changes).toEqual([expect.objectContaining({ path: 'tracked.txt' })]);
      expect((await other.checkpoint('main')).changes).toEqual([]);
      await workspace.close();
      expect(mountedType(parentA)).toBeUndefined();
      expect(readFileSync(join(b.cwd, 'tracked.txt'), 'utf8')).toBe('actual input');
    } finally { await other.close(); }
  });
}, 15_000);

live('source-volume case and Unicode rules, executable bits and immutable mounted snapshots', async () => {
  const pairs = [['MixedCase.txt', 'MIXEDCASE.txt'], ['Caf\u00e9.txt', 'Cafe\u0301.txt']] as const;
  const script = '#!/bin/sh\nprintf "mounted executable\\n"\n';
  await withUnixWorkspace(root => {
    for (const [name] of pairs) writeFileSync(join(root, name), 'original spelling\n');
    writeFileSync(join(root, '文字.txt'), 'branch text\n');
    writeFileSync(join(root, 'tool.sh'), script);
    chmodSync(join(root, 'tool.sh'), 0o755);
    writeFileSync(join(root, 'draft.sh'), script);
  }, async ({ workspace, baseline }) => {
    const [a, b] = await Promise.all([workspace.openView('group-a', 1), workspace.openView('group-b', 1)]);
    const physicalNames = readdirSync(baseline.root);
    for (const [name, alias] of pairs) {
      const actual = physicalNames.find(entry => entry.normalize('NFC') === name);
      expect(actual).toBeDefined();
      expect(readdirSync(a.cwd)).toContain(actual!);
      const [original, other] = await workspace.inspect('group-a', [name, alias]);
      expect(original?.basename).toBe(actual!);
      const equivalent = existsSync(join(baseline.root, alias));
      if (process.platform === 'linux') expect(equivalent).toBe(false);
      if (process.platform === 'darwin' && name.normalize('NFD') === alias) expect(equivalent).toBe(true);
      if (equivalent) {
        expect(other).toEqual(original);
        errno(() => writeFileSync(join(a.cwd, alias), 'collision', { flag: 'wx' }), 'EEXIST');
        expect(readFileSync(join(a.cwd, alias), 'utf8')).toBe('original spelling\n');
      } else {
        expect(other).toBeNull();
        errno(() => statSync(join(a.cwd, alias)), 'ENOENT');
        writeFileSync(join(a.cwd, alias), 'distinct spelling\n', { flag: 'wx' });
        const [left, right] = await workspace.inspect('group-a', [name, alias]);
        expect(left?.fileId).not.toBe(right?.fileId);
        expect(readFileSync(join(a.cwd, name), 'utf8')).toBe('original spelling\n');
        expect(readFileSync(join(a.cwd, alias), 'utf8')).toBe('distinct spelling\n');
        errno(() => statSync(join(b.cwd, alias)), 'ENOENT');
      }
    }
    expect(statSync(a.cwd).mode & 0o077).toBe(0);
    expect(readFileSync(join(a.cwd, '文字.txt'), 'utf8')).toBe('branch text\n');
    expect(command([join(a.cwd, 'tool.sh')], a.cwd)).toBe('mounted executable\n');
    expect(statSync(join(b.cwd, 'draft.sh')).mode & 0o111).toBe(0);
    chmodSync(join(a.cwd, 'draft.sh'), 0o755);
    expect(command([join(a.cwd, 'draft.sh')], a.cwd)).toBe('mounted executable\n');
    expect((await workspace.inspect('group-a', ['draft.sh']))[0]?.mode).toBe(0o100755);
    expect((await workspace.inspect('group-b', ['draft.sh']))[0]?.mode).toBe(0o100644);

    const point = await workspace.checkpoint('group-a');
    const fixed = await workspace.snapshotRoot!('candidate', point.changes);
    expect(await workspace.snapshotStatus!('candidate')).toEqual(fixed);
    expect(await workspace.snapshotRoot!('candidate', point.changes)).toEqual(fixed);
    await refusal(workspace.snapshotRoot!('candidate', []), 'SNAPSHOT_ID_REUSED');
    expect(fixed.cwd).not.toBe(a.cwd);
    expect(fixed.rootIdentity).not.toBe(a.rootIdentity);
    const snapshotText = join(fixed.cwd, '文字.txt');
    const snapshotScript = join(fixed.cwd, 'draft.sh');
    const denied = ['EROFS', 'EACCES', 'EPERM'];
    errno(() => writeFileSync(snapshotText, 'unwanted'), ...denied);
    errno(() => chmodSync(snapshotScript, 0o644), ...denied);
    errno(() => unlinkSync(snapshotText), ...denied);
    errno(() => renameSync(snapshotText, join(fixed.cwd, 'new.txt')), ...denied);
    errno(() => mkdirSync(join(fixed.cwd, 'out')), ...denied);
    writeFileSync(join(a.cwd, '文字.txt'), 'later draft\n');
    chmodSync(join(a.cwd, 'draft.sh'), 0o644);
    expect(readFileSync(snapshotText, 'utf8')).toBe('branch text\n');
    expect(command([snapshotScript], fixed.cwd)).toBe('mounted executable\n');
    expect((await workspace.inspectSnapshot!('candidate', ['draft.sh']))[0]?.mode).toBe(0o100755);
    expect(statSync(join(baseline.root, 'draft.sh')).mode & 0o111).toBe(0);
  });
}, 45_000);
