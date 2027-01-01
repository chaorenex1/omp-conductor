import { expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { collectionProtocol, discoveryFenceProtocol, filename, providerPath } from '../bin/workspace-component.mjs';
import { currentRealTree, reconcileRealInputs } from '../src/publication/external-input.ts';
import { initializeContentObjects, readContent, writeContent } from '../src/storage/content-objects.ts';
import { contentSpoolTable, contentWriterTable } from '../src/storage/workspace-object-maintenance.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { prepareStartupBaseline, type ProjectAuthority } from '../src/tools/project.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { contentBoundary, contentCatalog, contentRow, looseContentPath } from './content-interoperability-fixture.ts';
import { rejectedOperation } from './p2-recovery-fixture.ts';
import { assertImages, assertPhysicalImages, confirmed, countRows, generated, hashFile, inspectSqlite, largePath, MiB,
  scanFixture, type Files } from './scan-background-fixture.ts';

const runtime = resolve(import.meta.dir, '..');
const marker = join(runtime, 'native', 'workspace', 'build', '.limit-native-stream');
const fault = process.env.OMP_CAPTURE_STORAGE_FIXTURE;
const retained = Buffer.from('Object committed by an earlier catalog transaction.');

async function exercise(largeBytes: number,
  run: (owner: ProjectAuthority, fixture: { initial: Files; checkGit(): void }, assertUnpublished: () => void) => Promise<void>) {
  using fixture = scanFixture(1, largeBytes);
  const { root } = fixture;
  initializeContentObjects(root);
  const retainedId = writeContent(root, retained);
  const store = openWorkspaceStore(root);
  try {
    store.start('Capture user inputs without publishing failed native objects');
    const lease = store.claimCoordinator('capture-fault');
    const owner = { root, store, lease };
    await prepareStartupBaseline(owner);
    const baseline = store.baseline();
    expect(baseline.entries.map(entry => entry.path)).toEqual(['.gitignore']);
    const before = confirmed(root);
    await run(owner, fixture, () => {
      expect(confirmed(root)).toEqual(before);
      expect(inspectSqlite(root, db => ({ spools: countRows(db, contentSpoolTable), owners: countRows(db, contentWriterTable) })))
        .toEqual({ spools: 0, owners: 0 });
      expect(readdirSync(dirname(looseContentPath(root, '_')))).toEqual([]);
      using db = contentCatalog(root);
      expect(db.query('PRAGMA integrity_check').values()).toEqual([['ok']]);
      expect(readContent(root, retainedId, retained.length)).toEqual(retained);
      fixture.checkGit();
    });
    await reconcileRealInputs(store, { lease, paths: [generated] });
    expect(readContent(root, retainedId, retained.length)).toEqual(retained);
    store.read((board, db) => {
      assertImages(currentRealTree(db, board, baseline), fixture.initial);
      assertImages(revisionTree(db, baseline, board.workspace!.head!, board.workspace!.goalId), fixture.initial);
    });
    for (const [path, image] of fixture.initial) {
      if (image.size > contentBoundary) expect(await hashFile(looseContentPath(root, image.object))).toBe(image.object);
      else expect(readContent(root, image.object, image.size)).toEqual(readFileSync(join(root, path)));
    }
    expect(confirmed(root)).toMatchObject({ baseline: before.baseline, realSteps: 1, externalSteps: 1, scans: 0, chunks: 0 });
    fixture.checkGit();
    await assertPhysicalImages(root, fixture.initial);
    store.releaseCoordinator(lease);
  } finally { store.close(); }
}

async function storageFailure() {
  await exercise(2 * MiB + 13, async (owner, fixture, assertUnpublished) => {
    const { root, store, lease } = owner;
    const objectDirectory = dirname(looseContentPath(root, '_'));
    const limitedMount = fault === 'enospc';
    const stream = fixture.initial.get(largePath)!;
    if (limitedMount) {
      const parentNamespace = process.env.OMP_CAPTURE_PARENT_MOUNT_NAMESPACE;
      if (!parentNamespace || parentNamespace === readlinkSync('/proc/self/ns/mnt')) {
        throw new Error('Refusing to mount the fault fixture outside its private Linux mount namespace.');
      }
      const mounted = Bun.spawnSync(['mount', '-t', 'tmpfs', '-o', 'size=1m', 'tmpfs', objectDirectory]);
      if (mounted.exitCode !== 0) throw new Error(mounted.stderr.toString());
    } else {
      expect(fault).toBe('efbig');
      expect(existsSync(marker)).toBeTrue();
    }
    try {
      const failure = await rejectedOperation(reconcileRealInputs(store, { lease, paths: [largePath] }));
      expect(failure.message).toContain('Could not stage real input objects');
      expect(failure.message).toMatch(limitedMount ? /writing workspace data.*no space left/i : /writing workspace data.*file too large/i);
      assertUnpublished();
      using db = contentCatalog(root);
      expect(contentRow(db, stream.object)).toBeNull();
    } finally {
      if (limitedMount) {
        const unmounted = Bun.spawnSync(['umount', objectDirectory]);
        if (unmounted.exitCode !== 0) throw new Error(unmounted.stderr.toString());
      } else unlinkSync(marker);
    }
  });
}

// Linux x86-64 syscall ABI only. This launcher needs neither libc nor development headers.
// In the disposable runtime, keep production provider validation and exec the real provider
// with its original argv/env. The marker applies a one-MiB per-file limit to this process only.
function limitedLauncher(actual: string, toggle: string) {
  const capability = `content-objects+collect-v${collectionProtocol}+discovery-fence-v${discoveryFenceProtocol}+mapping-attestation-v2+retained-sources-v1+directory-mount-v1+writer-release-v1+mount-idle-v1+git-baseline-v1+ephemeral-ignore-v1+temporary-pool-v1+unified-budget-v1+live-checkpoint-status-v1+temporary-sharing-v1+content-delta-v1`;
  return `
.section .rodata
provider: .asciz ${JSON.stringify(actual)}
toggle: .asciz ${JSON.stringify(toggle)}
.asciz ${JSON.stringify(capability)}
.p2align 3
ignore_xfsz: .quad 1, 0, 0, 0
file_limit: .quad 1048576, 1048576
.section .text
.globl _start
_start:
  mov (%rsp), %rax
  lea 8(%rsp), %r12
  lea 8(%r12,%rax,8), %r13
  mov $21, %eax
  lea toggle(%rip), %rdi
  xor %esi, %esi
  syscall
  cmp $-2, %rax
  je run
  test %rax, %rax
  jne fail
  # rt_sigaction(SIGXFSZ, SIG_IGN, NULL, sizeof(kernel_sigset_t))
  mov $13, %eax
  mov $25, %edi
  lea ignore_xfsz(%rip), %rsi
  xor %edx, %edx
  mov $8, %r10d
  syscall
  test %rax, %rax
  jne fail
  # setrlimit(RLIMIT_FSIZE, &file_limit)
  mov $160, %eax
  mov $1, %edi
  lea file_limit(%rip), %rsi
  syscall
  test %rax, %rax
  jne fail
run:
  mov $59, %eax
  lea provider(%rip), %rdi
  mov %rdi, (%r12)
  mov %r12, %rsi
  mov %r13, %rdx
  syscall
fail:
  mov $60, %eax
  mov $127, %edi
  syscall
.section .note.GNU-stack,"",@progbits
`;
}

async function runStorageFixture() {
  const sandbox = mkdtempSync(join(tmpdir(), 'omp-native-capture-fault-'));
  try {
    const unshare = Bun.which('unshare'), mount = Bun.which('mount');
    const namespace = unshare && mount && Bun.which('umount')
      ? [unshare, '--user', '--map-root-user', '--mount', '--propagation', 'private', '--'] : [];
    // Namespace teardown discards the probe mount even if the child dies.
    const genuine = namespace.length > 0 && Bun.spawnSync([...namespace, mount!, '-t', 'tmpfs', '-o', 'size=1m', 'tmpfs', sandbox]).exitCode === 0;
    let entry = import.meta.path;
    if (!genuine) {
      for (const dir of ['src', 'bin', 'prompts']) cpSync(join(runtime, dir), join(sandbox, dir), { recursive: true });
      cpSync(join(runtime, 'package.json'), join(sandbox, 'package.json'));
      symlinkSync(join(runtime, 'node_modules'), join(sandbox, 'node_modules'), 'dir');
      mkdirSync(join(sandbox, 'tests'));
      for (const name of ['native-capture-fault.test.ts', 'content-interoperability-fixture.ts', 'p2-recovery-fixture.ts', 'scan-background-fixture.ts']) {
        cpSync(join(runtime, 'tests', name), join(sandbox, 'tests', name));
      }
      const localMarker = join(sandbox, 'native', 'workspace', 'build', '.limit-native-stream');
      mkdirSync(dirname(localMarker), { recursive: true });
      writeFileSync(join(sandbox, 'native', 'workspace', 'core.hpp'), '');
      writeFileSync(localMarker, '');
      const compiler = Bun.which('cc') ?? Bun.which('g++');
      if (!compiler) throw new Error('Linux native fault testing requires user mount namespaces or an assembler and linker via cc/g++.');
      const built = Bun.spawnSync([compiler, '-nostdlib', '-static', '-no-pie', '-x', 'assembler', '-o', join(dirname(localMarker), filename), '-'],
        { stdin: Buffer.from(limitedLauncher(providerPath(), localMarker)) });
      if (built.exitCode !== 0) throw new Error(built.stderr.toString());
      entry = join(sandbox, 'tests', 'native-capture-fault.test.ts');
    }
    const child = Bun.spawn([...(genuine ? namespace : []), process.execPath, 'test', entry], {
      cwd: genuine ? runtime : sandbox, stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(20_000),
      env: { ...process.env, OMP_CAPTURE_STORAGE_FIXTURE: genuine ? 'enospc' : 'efbig',
        OMP_CAPTURE_PARENT_MOUNT_NAMESPACE: readlinkSync('/proc/self/ns/mnt') },
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (exit !== 0) throw new Error(`${genuine ? 'ENOSPC' : 'EFBIG'} real scan fixture failed (${exit})\n${stdout}${stderr}`);
    expect(stdout + stderr).toContain(genuine ? 'ENOSPC' : 'EFBIG');
  } finally { rmSync(sandbox, { recursive: true, force: true }); }
}

if (fault === 'enospc' || fault === 'efbig') {
  test(`native real scan fails with ${fault.toUpperCase()} and can retry`, storageFailure, 15_000);
} else {
  test('native real scan rejects an active-catalog winner with the right length but wrong bytes, then retries', () => exercise(257, async (owner, fixture, assertUnpublished) => {
    const { root, store, lease } = owner;
    const [path, image] = fixture.initial.entries().next().value!;
    const original = readFileSync(join(root, path));
    const corrupt = Buffer.alloc(image.size, original[0]! ^ 255);
    expect(writeContent(root, original)).toBe(image.object);
    {
      using db = contentCatalog(root);
      expect(db.run('UPDATE content_objects SET body=? WHERE digest=?', [corrupt, image.object]).changes).toBe(1);
    }
    const failure = await rejectedOperation(reconcileRealInputs(store, { lease, paths: [path] }));
    expect(failure.message).toContain(`winner has incorrect digest: ${image.object}`);
    assertUnpublished();
    {
      using db = contentCatalog(root);
      const badWinner = db.query<{ body: Uint8Array }, [string]>('SELECT body FROM content_objects WHERE digest=?').get(image.object);
      expect(badWinner?.body).toEqual(new Uint8Array(corrupt));
      expect(db.run('UPDATE content_objects SET body=? WHERE digest=?', [original, image.object]).changes).toBe(1);
    }
  }), 10_000);

  test.skipIf(process.platform !== 'linux' || process.arch !== 'x64')(
    'native real scan storage exhaustion leaves refs and prior commits intact', runStorageFixture, 30_000);
}
