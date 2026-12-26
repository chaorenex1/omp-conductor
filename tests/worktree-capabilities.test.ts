import { expect, test } from 'bun:test';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { worktreeCapabilities } from '../src/publication/worktree-capabilities.ts';

async function fixture(run: (scratch: string) => void | Promise<void>) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'conductor-worktree-'));
  try { await run(scratch); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}

const windows = test.skipIf(process.platform !== 'win32');
const posix = test.skipIf(!['linux', 'darwin'].includes(process.platform));

test('registration never treats a read-only probe as a write lease', () => fixture(root => {
  const original = join(root, 'original.txt');
  writeFileSync(original, 'original\n');
  const result = worktreeCapabilities(root);
  expect(result.operations.map(({ operation, supported, coveredWriters }) => [operation, supported, coveredWriters])).toEqual([
    ['create', false, []], ['replace', false, []], ['move', false, []], ['delete', false, []],
  ]);
  expect(readdirSync(root)).toEqual(['original.txt']);
  expect(readFileSync(original, 'utf8')).toBe('original\n');
}));

posix('observes directory IDs and actual kernel lookups without declaring a lease', () => fixture(scratch => {
  const root = join(scratch, 'Caf\u00e9');
  mkdirSync(root);
  const result = worktreeCapabilities(root);
  const stat = lstatSync(root, { bigint: true });
  const entry = result.parentChain.at(-1);
  expect(result.issue).toBeNull();
  expect(result.volume?.fileSystem).toBeTruthy();
  expect(result.volume?.serial).toMatch(new RegExp(`^${stat.dev.toString(16)}:[a-f0-9]{16}$`));
  expect(entry).toMatchObject({ path: root, fileId: stat.ino.toString(16), volumeSerial: result.volume?.serial });
  expect(entry?.mountIdentity).toBeTruthy();
  for (const operation of result.operations) {
    expect(operation.parentIdentity).toBe(`${entry?.mountIdentity}:${entry?.fileId}`);
    expect(operation.gap).toBeTruthy();
    expect(operation.validUntil).toBeNull();
    expect(operation.lossSignal).toContain('mount-changed');
  }

  const aliases = ['Cafe\u0301', 'caf\u00e9'];
  expect(result.posixNames?.samples).toEqual(aliases.map(name => {
    const alias = lstatSync(join(scratch, name), { bigint: true, throwIfNoEntry: false });
    return { name, result: !alias ? 'absent' : alias.ino === stat.ino ? 'same-directory' : 'different-directory' };
  }));
  expect(readdirSync(scratch)).toHaveLength(1);
}));

posix('does not follow symlinked ancestors or treat non-directories as observed parents', () => fixture(scratch => {
  const parent = join(scratch, 'parent');
  const alias = join(scratch, 'alias');
  mkdirSync(join(parent, 'project'), { recursive: true });
  symlinkSync(parent, alias);
  writeFileSync(join(scratch, 'file'), 'not a directory');
  for (const path of [alias, join(scratch, 'file'), join(scratch, 'missing')]) {
    const result = worktreeCapabilities(join(path, 'project'));
    expect(result.issue).toMatchObject({ path, signal: 'path-lookup' });
    expect([constants.errno.ENOENT, constants.errno.ELOOP, constants.errno.ENOTDIR]).toContain(result.issue?.errno ?? -1);
    expect(result.volume).toBeNull();
    expect(result.parentChain.at(-1)?.path).toBe(scratch);
    expect(result.operations.every(op => op.parentIdentity === null && !op.supported)).toBeTrue();
  }
}));

test.skipIf(process.platform !== 'linux')('records a stable crossing onto a different Linux mount', () => {
  const result = worktreeCapabilities('/proc');
  expect(result.issue).toBeNull();
  expect(result.volume?.fileSystem).toBe('proc');
  expect(result.parentChain).toHaveLength(2);
  expect(result.parentChain[0].mountIdentity).not.toBe(result.parentChain[1].mountIdentity);
});

windows('does not create a missing worktree or report a parent identity for it', () => fixture(scratch => {
  const root = join(scratch, 'missing');
  const result = worktreeCapabilities(root);
  expect(result.issue).toMatchObject({ path: root, win32: 2 }); // ERROR_FILE_NOT_FOUND
  expect(result.operations.every(op => !op.supported && op.parentIdentity === null)).toBeTrue();
  expect(readdirSync(scratch)).toEqual([]);
}));

windows('records the actual volume and detects a substituted parent after releasing the probe', () => fixture(scratch => {
  const parent = join(scratch, '父');
  const root = join(parent, 'project');
  mkdirSync(root, { recursive: true });
  const before = worktreeCapabilities(root);
  expect(before.issue).toBeNull();
  expect(before.volume?.fileSystem).toBeTruthy();
  expect(before.volume?.serial).toMatch(/^[a-f\d]{16}$/);
  expect(before.parentChain.slice(-2).map(({ path }) => path)).toEqual([parent, root]);
  expect(before.parentChain.every(dir => /^[a-f\d]{32}$/.test(dir.fileId) && dir.volumeSerial === before.volume?.serial)).toBeTrue();

  renameSync(parent, join(scratch, 'old'));
  mkdirSync(root, { recursive: true });
  const after = worktreeCapabilities(root);
  expect(after.issue).toBeNull();
  expect(after.volume).toEqual(before.volume);
  expect(after.parentChain.at(-2)?.fileId).not.toBe(before.parentChain.at(-2)?.fileId);
  expect(after.operations[0].parentIdentity).not.toBe(before.operations[0].parentIdentity);
}));

windows('reports an external DELETE holder on an ancestor, then reacquires after it exits', () => fixture(async scratch => {
  const parent = join(scratch, 'parent');
  const root = join(parent, 'project');
  mkdirSync(root, { recursive: true });
  const child = Bun.spawn([process.execPath, '-e', `
    import { dlopen } from 'bun:ffi';
    const kernel = dlopen('kernel32.dll', {
      CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
      CloseHandle: { args: ['u64'], returns: 'i32' },
    });
    const handle = kernel.symbols.CreateFileW(Buffer.from(${JSON.stringify(`${parent}\0`)}, 'utf16le'),
      0x10000, 7, null, 3, 0x02000000, null); // DELETE; share all; open existing directory
    if (handle === 0xffffffffffffffffn) throw new Error('Cannot acquire competing DELETE access');
    console.log('ready');
    await Bun.stdin.stream().getReader().read();
    kernel.symbols.CloseHandle(handle);
  `], { stdout: 'pipe', stdin: 'pipe', stderr: 'inherit' });
  try {
    const reader = child.stdout.getReader();
    try { expect(Buffer.from((await reader.read()).value ?? []).toString().trim()).toBe('ready'); }
    finally { reader.releaseLock(); }
    const denied = worktreeCapabilities(root);
    expect(denied.issue).toMatchObject({ path: parent, win32: 32 }); // ERROR_SHARING_VIOLATION
    expect(denied.operations.every(op => !op.supported && op.parentIdentity === null)).toBeTrue();
  } finally {
    child.stdin.end();
    await child.exited;
  }
  expect(await child.exited).toBe(0);
  expect(worktreeCapabilities(root).issue).toBeNull();
}));

windows('rejects a junction in the parent chain instead of probing its target as the original path', () => fixture(scratch => {
  const target = join(scratch, 'target');
  const alias = join(scratch, 'alias');
  mkdirSync(join(target, 'project'), { recursive: true });
  symlinkSync(target, alias, 'junction');
  const observed = worktreeCapabilities(join(alias, 'project'));
  expect(observed.issue).toMatchObject({ path: alias, reparseTag: 0xa0000003 }); // IO_REPARSE_TAG_MOUNT_POINT
  expect(observed.volume).toBeNull();
  expect(observed.parentChain.at(-1)?.path).toBe(scratch);
}));
