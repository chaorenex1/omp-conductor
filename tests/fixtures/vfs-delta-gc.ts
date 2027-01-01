import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statfsSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { digest } from '../../src/baseline/baseline-git.ts';
import { mainBranchId } from '../../src/planning/names.ts';
import { readTeamDelivery } from '../../src/publication/team-delivery.ts';
import { contentRetirementBatch, listContentObjects, withContentReader, type ContentDependency } from '../../src/storage/content-objects.ts';
import { acquireVersionPin, releaseVersionPin, revisionEntry, versionPins } from '../../src/storage/version-store.ts';
import { collectWorkspaceObjects, reclaimWorkspaceCheckpoints } from '../../src/storage/workspace-collection.ts';
import { previewWorkspaceCleanup, removeWorkspaces } from '../../src/storage/workspace-management.ts';
import { protectContentWriter, readObjectMaintenance } from '../../src/storage/workspace-object-maintenance.ts';
import type { WorkspaceStatus } from '../../src/workspace/workspace.ts';
import { commit, control, dispatch, git, gitStatus, gitText, indexImage, item, privateRefs, readBaseline,
  repository, sandbox, stopped, team, withMain, type Host } from './git-baseline.ts';
import { stateDb } from './git-baseline-storage.ts';
import { evidenceError, type VfsCaseContext } from './vfs-evidence.ts';
import { digestFile, writePatternFile } from './vfs-storage.ts';

const MiB = 1024 * 1024;
const size = 8 * MiB + 19;
const chunk = 256 * 1024;
const sharedOffset = 2 * MiB;
const forkOffset = 5 * MiB;
const crashOffset = 3 * MiB; // Kept in sync with the native fault fixture.
const gitPath = 'git.bin';
const loosePath = 'loose.bin';
const orphanPath = 'orphan-loose.bin';
const first = 'DeltaAtlasTeam';
const second = 'DeltaBirchTeam';
const deliverKey = 'repacked-delta-delivery';

type Image = { bytes: number; digest: string; oracle: string };
type Delta = ReturnType<typeof delta>;

async function image(oracle: string): Promise<Image> {
  return { oracle, ...await digestFile(oracle) };
}

async function patch(file: string, offset: number, value: number) {
  const writer = await open(file, 'r+');
  try {
    const body = Buffer.alloc(4096, value);
    assert.equal((await writer.write(body, 0, body.length, offset)).bytesWritten, body.length);
  } finally { await writer.close(); }
}

async function patched(source: Image, oracle: string, offset: number, value: number) {
  copyFileSync(source.oracle, oracle);
  await patch(oracle, offset, value);
  const next = await image(oracle);
  assert.notEqual(next.digest, source.digest);
  assert.equal(next.bytes, source.bytes);
  return next;
}

async function install(source: Image, path: string, create: boolean) {
  const input = await open(source.oracle, 'r');
  try {
    const output = await open(path, create ? 'wx' : 'r+', 0o644);
    try {
      const body = Buffer.allocUnsafe(chunk);
      for (let at = 0; at < source.bytes;) {
        const bytes = Math.min(body.length, source.bytes - at);
        assert.equal((await input.read(body, 0, bytes, at)).bytesRead, bytes);
        assert.equal((await output.write(body, 0, bytes, at)).bytesWritten, bytes);
        at += bytes;
      }
    } finally { await output.close(); }
  } finally { await input.close(); }
}

async function checkFile(path: string, expected: Image) {
  assert.deepEqual(await digestFile(path), { bytes: expected.bytes, digest: expected.digest }, path);
}

function rows(root: string) {
  return new Map(listContentObjects(root).map(row => [row.digest, row]));
}

function full(root: string, expected: Image) {
  const row = rows(root).get(expected.digest);
  assert(row?.kind === 'loose' && row.size === expected.bytes, `Expected large full CAS source ${expected.digest}`);
  assert.equal(lstatSync(join(control(root), 'objects', expected.digest)).size, expected.bytes);
  return row;
}

function delta(root: string, expected: Image, base: Image, kind: 'loose' | 'git') {
  return withContentReader(root, content => {
    const row = rows(root).get(expected.digest);
    assert(row?.kind === 'delta' && row.size === expected.bytes, `Native save did not produce D1 ${expected.digest}`);
    assert.equal(row.base.kind, kind);
    assert.equal(row.base.digest, base.digest);
    assert.equal(row.base.size, base.bytes);
    assert(row.descriptorBytes > 0 && row.descriptorBytes < expected.bytes);
    assert(!existsSync(join(control(root), 'objects', expected.digest)), 'D1 target was also expanded into loose storage');
    const dependencies: ContentDependency[] = [];
    content.visitDependencies(expected.digest, expected.bytes, row.seal, entry => dependencies.push(entry));
    assert.equal(dependencies.filter(entry => entry.kind === kind).length, 1, 'The descriptor must have one complete base');
    const fragments = dependencies.filter(entry => entry.kind === 'fragment');
    assert(fragments.length > 0, 'Sparse test input did not produce a persistent fragment');
    assert(content.verifyDelta(expected.digest, expected.bytes, row.seal));
    return { row, dependencies, fragments };
  });
}

function checkRange(root: string, expected: Image, at: number, value: number) {
  const bytes = withContentReader(root, content => content.readRange(expected.digest, expected.bytes, at, 4096));
  assert.deepEqual(bytes, Buffer.alloc(4096, value));
}

function sameFragment(left: Delta, right: Delta, value: number) {
  const wanted = digest(Buffer.alloc(4096, value));
  assert(left.fragments.some(fragment => fragment.digest === wanted && fragment.size === 4096));
  assert(right.fragments.some(fragment => fragment.digest === wanted && fragment.size === 4096));
  return wanted;
}

async function mount(root: string, name: string, host: Host) {
  const provider = host.observeWorkspace?.();
  assert(provider, `No native provider for ${name}`);
  const board = team(root, name);
  const status = await provider.status();
  const view = status.views[mainBranchId(board)];
  assert.equal(view?.cwd, host.ctx.cwd);
  assert.notEqual(host.ctx.cwd, root);
  assert.equal(status.instance, board.workspace!.provider?.instance);
  assert.equal(status.pid, board.workspace!.provider?.pid);
  return { goal: board.workspace!.goalId, status };
}

async function save(root: string, name: string, host: Host, key: string, expected: Record<string, Image>) {
  const provider = host.observeWorkspace?.();
  assert(provider);
  const group = mainBranchId(team(root, name));
  const deadline = performance.now() + 15_000;
  for (;;) {
    const status: WorkspaceStatus = await provider.status();
    const view = status.views[group];
    assert(view && !view.ioFault, `No healthy native writer for ${key}`);
    if (!view.writableHandles) break;
    assert(performance.now() < deadline, `Native writers did not drain before ${key}`);
    await Bun.sleep(15);
  }
  const paths = Object.keys(expected).sort();
  const receipt = await host.execute('project', { action: 'save', opKey: key, paths }) as {
    state: string; head: string; paths: string[]; opKey: string;
  };
  assert.equal(receipt.state, 'saved', JSON.stringify(receipt));
  assert.equal(receipt.opKey, key);
  assert.deepEqual([...receipt.paths].sort(), paths);
  assert.equal(team(root, name).workspace!.head, receipt.head);
  const { goalId } = team(root, name).workspace!;
  const baseline = readBaseline(root, name);
  using db = stateDb(root);
  for (const path of paths) {
    const entry = revisionEntry(db, baseline, receipt.head, path, goalId);
    assert.equal(entry?.object, expected[path]!.digest, path);
    assert.equal(entry?.size, expected[path]!.bytes, path);
  }
  return receipt;
}

function cleanTeam(root: string, name: string, id: string) {
  const preview = previewWorkspaceCleanup(root, { id });
  const [workspace] = preview.workspaces;
  assert.equal(preview.workspaces.length, 1);
  assert(workspace && workspace.name === name && workspace.id === id && preview.approvals.has(id),
    `Cannot clean ${name}: ${JSON.stringify(workspace)}`);
  const scope = new Set([id]);
  const result = removeWorkspaces(preview, scope, workspace.losses.length ? scope : new Set());
  assert.equal(result[0]?.state, 'removed', JSON.stringify(result));
  using db = stateDb(root);
  const archive = db.query<{ id: string; at: number }, [string]>(`SELECT json_extract(snapshot,'$.board.workspaceRemoved.goalId') AS id,
    json_extract(snapshot,'$.board.workspaceRemoved.at') AS at FROM goals
    WHERE json_extract(snapshot,'$.board.workspaceRemoved.goalId')=?
    AND json_extract(snapshot,'$.board.closed')=1 AND json_type(snapshot,'$.board.workspace') IS NULL`).get(id);
  assert(archive && archive.id === id && archive.at > 0, `Cleanup did not archive ${id}`);
  return { workspace, result, archive };
}

function protection(root: string, pin: string) {
  using db = stateDb(root);
  return db.query<{ phase: string; oid: string }, [string]>('SELECT phase,oid FROM workspace_git_protections WHERE id=?').get(pin);
}

function recordedRef(root: string, pin: string, oid: string) {
  const ref = [...privateRefs(root)].find(([name]) => name.endsWith(`/${pin}`));
  assert(ref && ref[1] === oid, `Missing private Git ref for ${pin} at ${oid}`);
  return ref[0];
}

async function compileFaultProbe(ctx: VfsCaseContext, directory: string) {
  const source = resolve(import.meta.dir, '../..');
  const fixture = join(source, 'tests', 'vfs-delta-gc.cpp');
  const core = join(source, 'native', 'workspace', 'core.cpp');
  const output = join(directory, process.platform === 'win32' ? 'delta-gc-fault.exe' : 'delta-gc-fault');
  let command: string[];
  if (process.platform === 'win32') {
    let setup = '';
    if (process.env.VSCMD_ARG_TGT_ARCH?.toLowerCase() !== 'x64' || !Bun.which('cl.exe')) {
      const vswhere = join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
      const result = await ctx.run('native-compiler-discovery', [vswhere, '-latest', '-products', '*', '-requires',
        'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-find', 'VC\\Auxiliary\\Build\\vcvars64.bat'], { timeoutMs: 10_000 });
      const vcvars = result.stdout.toString().trim();
      assert(result.exitCode === 0 && existsSync(vcvars), 'The native fault probe requires MSVC x64 build tools.');
      setup = `call "${vcvars}" >nul || exit /b 1\r\n`;
    }
    const script = join(directory, 'compile.cmd');
    writeFileSync(script, `@echo off\r\nsetlocal\r\nset "VSCMD_SKIP_SENDTELEMETRY=1"\r\n${setup}` +
      `cl /nologo /std:c++17 /EHsc /O2 /utf-8 /DNOMINMAX /DOMP_WORKSPACE_CLONE_TEST "${fixture}" "${core}" /Fe:"${output}" /link advapi32.lib bcrypt.lib\r\n`);
    command = [process.env.ComSpec ?? 'cmd.exe', '/d', '/c', 'compile.cmd'];
  } else {
    const libraries = process.platform === 'darwin' ? ['-framework', 'CoreFoundation', '-framework', 'CoreServices'] : ['-lcrypto'];
    command = [process.env.CXX ?? 'c++', '-std=c++17', '-O2', '-pthread', '-D_FILE_OFFSET_BITS=64', '-DOMP_WORKSPACE_CLONE_TEST',
      fixture, core, '-o', output, '-lsqlite3', ...libraries];
  }
  const built = await ctx.run('d1-fault-probe-compile', command, { cwd: directory, timeoutMs: 120_000 });
  assert.equal(built.exitCode, 0, `${built.stdout}${built.stderr}`);
  ctx.record('fault-component', { ...(await digestFile(output)), variant: 'compile-only native core checkpoint writer' });
  return output;
}

function nativeReceipts(directory: string) {
  return readdirSync(directory).filter(name => /\.(checkpoint|receipt)$/.test(name)).sort();
}

async function nativeFaults(ctx: VfsCaseContext, root: string, directory: string, base: Image) {
  const binary = await compileFaultProbe(ctx, directory);
  const invocations = [['after-fragment', 41, 0x91], ['before-registration', 42, 0x92], ['after-registration', 43, 0x93]] as const;
  let orphan: { target: Image; fragments: string[] } | undefined;
  for (const [phase, code, value] of invocations) {
    const target = await patched(base, join(directory, `${phase}.bin`), crashOffset, value);
    const journal = join(directory, phase);
    mkdirSync(journal);
    const run = (step: string, checkpoint: string) => ctx.run(`${phase}-${step}`,
      [binary, step === 'kill' ? phase : step, join(control(root), 'objects'), journal, base.digest, String(base.bytes), checkpoint],
      { cwd: directory, timeoutMs: 45_000 });
    const seeded = await run('seed', '-');
    const confirmed = /^CONFIRMED ([0-9a-f]{64}) ([1-9][0-9]*)\s*$/.exec(seeded.stdout.toString());
    assert(seeded.exitCode === 0 && confirmed, `${seeded.stdout}${seeded.stderr}`);
    const prior = confirmed[1]!;
    const receipts = nativeReceipts(journal);
    assert(receipts.includes(`${prior}.checkpoint`) && receipts.includes(`${prior}.receipt`));
    assert.equal(readFileSync(join(journal, `${prior}.receipt`), 'ascii'), prior);
    const fragment = digest(Buffer.alloc(4096, value));
    const before = rows(root);
    assert(!before.has(target.digest) && !before.has(fragment));
    const interrupted = await run('kill', prior);
    assert.equal(interrupted.exitCode, code, `${interrupted.stdout}${interrupted.stderr}`);
    assert.equal(interrupted.stderr.toString().trim(), `D1 CRASH ${phase}`);
    assert.deepEqual(nativeReceipts(journal), receipts, 'A fault before receipt publication changed the committed native history');
    const after = rows(root);
    let committed: Delta | undefined;
    if (phase === 'after-registration') {
      committed = delta(root, target, base, 'loose');
      assert(committed.fragments.some(item => item.digest === fragment));
      assert.equal(after.get(fragment)?.kind, 'blob');
      orphan = { target, fragments: committed.fragments.map(item => item.digest) };
    } else {
      assert.deepEqual(after, before, 'Uncommitted descriptor or fragment leaked across the process crash');
    }
    const recovery = await run('recover', prior);
    assert.equal(recovery.exitCode, 0, `${recovery.stdout}${recovery.stderr}`);
    assert.equal(recovery.stdout.toString().trim(), `RECOVERED ${prior} ${base.digest}`);
    ctx.record(`native-crash-${phase}`, { target, fragment, prior, receipts, exit: interrupted.exitCode,
      error: interrupted.stderr.toString().trim(), committed, recovery: recovery.stdout.toString().trim() });
  }
  assert(orphan, 'Committed-but-unpublished D1 is required for reclamation');
  return orphan;
}

function refusal(action: () => unknown, reason: RegExp) {
  try { action(); }
  catch (error) {
    assert.match(String(error), reason);
    return String(error);
  }
  throw new Error(`Expected a refusal matching ${reason}`);
}

function onlyOtherPayload(root: string, retained: ReadonlySet<string>) {
  return [...rows(root).values()].filter(row => retained.has(row.digest));
}

function descriptorRetirement(ctx: VfsCaseContext, root: string, orphan: Image, protectedIds: ReadonlySet<string>) {
  using state = stateDb(root, false);
  using objects = new Database(join(control(root), 'objects.db'), { create: false, strict: true });
  const preserved = onlyOtherPayload(root, protectedIds);
  assert.equal(preserved.length, protectedIds.size);
  const preview = collectWorkspaceObjects(root);
  assert(preview.byKind.delta.candidates > 0);
  assert(preview.byKind.delta.bytes > 0 && preview.byKind.delta.bytes < preview.byKind.delta.targetBytes);
  const before = rows(root);
  assert.equal(before.get(orphan.digest)?.kind, 'delta');

  // Both cut points use real SQLite constraints against the exact retirement
  // and control position writes, with all payloads produced by native saves.
  objects.exec(`CREATE TRIGGER vfs_d1_refuse_retire BEFORE DELETE ON content_deltas WHEN OLD.digest='${orphan.digest}'
    BEGIN SELECT RAISE(ABORT, 'T-A15 before descriptor retirement'); END`);
  let precommit: string;
  try {
    precommit = refusal(() => collectWorkspaceObjects(root, preview.approval), /T-A15 before descriptor retirement/);
    assert.deepEqual(rows(root), before);
    const pending = readObjectMaintenance(state);
    assert(pending?.kind === 'collection' && pending.position === 0 && pending.owner_pid === null);
  } finally { objects.exec('DROP TRIGGER vfs_d1_refuse_retire'); }

  state.exec(`CREATE TRIGGER vfs_d1_refuse_progress BEFORE UPDATE OF position ON workspace_object_maintenance
    BEGIN SELECT RAISE(ABORT, 'T-A15 after descriptor retirement'); END`);
  let postcommit: string;
  let interrupted: ReturnType<typeof readObjectMaintenance>;
  let receipt: string | undefined;
  try {
    const retry = collectWorkspaceObjects(root);
    assert(retry.recovering && retry.byKind.delta.candidates > 0);
    postcommit = refusal(() => collectWorkspaceObjects(root, retry.approval), /T-A15 after descriptor retirement/);
    assert(!rows(root).has(orphan.digest), 'The object retirement transaction did not commit before the control fault');
    interrupted = readObjectMaintenance(state);
    assert(interrupted?.kind === 'collection' && interrupted.position === 0 && interrupted.owner_pid === null);
    receipt = contentRetirementBatch(root);
    assert.equal(receipt, `${interrupted.token}:0`);
    assert.deepEqual(onlyOtherPayload(root, protectedIds), preserved);
  } finally { state.exec('DROP TRIGGER vfs_d1_refuse_progress'); }

  // The replay reopens the catalogs, confirms the original journal and skips
  // the committed rows. The next sweep, not this replay, may free D1 children.
  const replay = collectWorkspaceObjects(root);
  assert(replay.recovering && replay.byKind.delta.candidates === 0);
  const recovered = collectWorkspaceObjects(root, replay.approval);
  assert.equal(recovered.byKind.delta.candidates, 0);
  assert.equal(readObjectMaintenance(state), null);
  assert.deepEqual(onlyOtherPayload(root, protectedIds), preserved);
  assert.equal(recovered.bytes, replay.bytes);
  assert.deepEqual(recovered.byKind, replay.byKind);
  ctx.record('retirement-and-replay', { precommit, postcommit, preview, interrupted, receipt, replay, recovered, preserved });
}

export async function case15(ctx: VfsCaseContext): Promise<void> {
  const scratch = sandbox();
  const root = scratch.folder('project');
  const data = scratch.folder('oracles');
  try {
    const volume = statfsSync(scratch.dir, { bigint: true });
    const free = volume.bavail * volume.bsize;
    assert(free >= 512n * BigInt(MiB), 'T-A15 needs 512 MiB free for real bodies, Git repack, temporary storage and the crash probe');
    ctx.record('capacity', { directory: scratch.dir, availableBytes: free.toString(), inputBytes: size });
    repository(root);
    const seed = async (name: string, nonce: number): Promise<Image> => {
      const oracle = join(data, name);
      return { oracle, ...await writePatternFile(oracle, size, nonce) };
    };
    const gitBase = await seed('git-base', 0x6a58a15), looseBase = await seed('loose-base', 0xda15005);
    const orphanBase = await seed('orphan-base', 0x4b11715), dense = await seed('dense', 0x6f50a15);
    copyFileSync(gitBase.oracle, join(root, gitPath));
    git(root, 'add', '--', gitPath);
    const headA = commit(root);
    const blob = gitText(root, 'rev-parse', `HEAD:${gitPath}`);
    const gitShared = await patched(gitBase, join(data, 'git-shared'), sharedOffset, 0x71);
    const looseShared = await patched(looseBase, join(data, 'loose-shared'), sharedOffset, 0x74);
    const gitA = await patched(gitShared, join(data, 'git-atlas'), forkOffset, 0x72);
    const gitB = await patched(gitShared, join(data, 'git-birch'), forkOffset, 0x73);
    const looseA = await patched(looseShared, join(data, 'loose-atlas'), forkOffset, 0x75);
    const looseB = await patched(looseShared, join(data, 'loose-birch'), forkOffset, 0x76);

    await withMain(root, async main => {
      await dispatch(main, [item(first)], async host => {
        ctx.record('atlas-mount', await mount(root, first, host));
        await checkFile(join(host.ctx.cwd, gitPath), gitBase);
        await install(looseBase, join(host.ctx.cwd, loosePath), true);
        await install(orphanBase, join(host.ctx.cwd, orphanPath), true);
        const base = await save(root, first, host, 'atlas-full', { [loosePath]: looseBase, [orphanPath]: orphanBase });
        full(root, looseBase);
        full(root, orphanBase);
        await patch(join(host.ctx.cwd, gitPath), sharedOffset, 0x71);
        await patch(join(host.ctx.cwd, loosePath), sharedOffset, 0x74);
        const shared = await save(root, first, host, 'atlas-shared', { [gitPath]: gitShared, [loosePath]: looseShared });
        await patch(join(host.ctx.cwd, gitPath), forkOffset, 0x72);
        await patch(join(host.ctx.cwd, loosePath), forkOffset, 0x75);
        const fork = await save(root, first, host, 'atlas-fork', { [gitPath]: gitA, [loosePath]: looseA });
        assert.notEqual(fork.head, shared.head);
        ctx.record('atlas-versions', { base, shared, fork });
      })[0]!;
      await stopped(root, first);
    });
    const a = team(root, first).workspace!;
    assert(a.gitProtection);
    const ref = recordedRef(root, a.gitProtection, headA);
    const sharedGit = delta(root, gitShared, gitBase, 'git');
    assert.deepEqual(sharedGit.dependencies.find(item => item.kind === 'git'),
      { kind: 'git', digest: gitBase.digest, size: size, pin: a.gitProtection, commit: headA, oid: blob });
    const firstGit = delta(root, gitA, gitBase, 'git');
    const firstLoose = delta(root, looseA, looseBase, 'loose');

    // Change HEAD to a disjoint root with the same large blob. A's commit will
    // be reachable only through its original private ref, not B's new HEAD.
    writeFileSync(join(root, 'different-root.txt'), 'separate Git snapshot for the second team\n');
    git(root, 'add', '--', 'different-root.txt');
    const tree = gitText(root, 'write-tree');
    const headB = gitText(root, '-c', 'user.name=Delta Fixture', '-c', 'user.email=delta@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'second fixture root');
    git(root, 'update-ref', 'refs/heads/fixture', headB, headA);
    assert.equal(gitStatus(root, 'merge-base', '--is-ancestor', headA, headB), 1);
    assert.equal(gitText(root, 'rev-parse', `HEAD:${gitPath}`), blob);
    const index = indexImage(root);
    assert(index, 'The real fixture index must exist before team delivery');

    let birchInstance: string | undefined;
    await withMain(root, async main => {
      await dispatch(main, [item(second)], async host => {
        const mounted = await mount(root, second, host);
        birchInstance = mounted.status.instance;
        ctx.record('birch-mount-before-repack', mounted);
        assert.equal(readBaseline(root, second).head, headB);
        await install(looseBase, join(host.ctx.cwd, loosePath), true);
        await save(root, second, host, 'birch-full', { [loosePath]: looseBase });
        await patch(join(host.ctx.cwd, gitPath), sharedOffset, 0x71);
        await patch(join(host.ctx.cwd, loosePath), sharedOffset, 0x74);
        const shared = await save(root, second, host, 'birch-existing-winner', { [gitPath]: gitShared, [loosePath]: looseShared });
        assert.deepEqual(delta(root, gitShared, gitBase, 'git'), sharedGit);
        await patch(join(host.ctx.cwd, gitPath), forkOffset, 0x73);
        await patch(join(host.ctx.cwd, loosePath), forkOffset, 0x76);
        const fork = await save(root, second, host, 'birch-fork', { [gitPath]: gitB, [loosePath]: looseB });
        ctx.record('birch-versions', { shared, fork });
      })[0]!;
      await stopped(root, second);
    });
    const b = team(root, second).workspace!;
    const baselineB = readBaseline(root, second);
    assert(b.head && b.gitProtection && b.gitProtection !== a.gitProtection);
    const secondRef = recordedRef(root, b.gitProtection, headB);
    const secondGit = delta(root, gitB, gitBase, 'git');
    const secondLoose = delta(root, looseB, looseBase, 'loose');
    assert.deepEqual(secondGit.dependencies.find(item => item.kind === 'git'), sharedGit.dependencies.find(item => item.kind === 'git'),
      'The second team must inherit the exact original Git grant, not substitute its own');
    const gitFragment = sameFragment(firstGit, secondGit, 0x71);
    const looseFragment = sameFragment(firstLoose, secondLoose, 0x74);
    const shared = new Set([gitShared.digest, gitB.digest, gitFragment, looseB.digest, looseFragment, looseBase.digest]);
    ctx.record('shared-dependencies', { headA, headB, ref, secondRef, sharedGit, firstGit, secondGit, firstLoose, secondLoose, gitFragment, looseFragment });

    const atlasPreview = previewWorkspaceCleanup(root, { id: a.goalId });
    const [atlas] = atlasPreview.workspaces;
    assert(atlas && atlas.id === a.goalId && atlas.sharedBytes >= looseBase.bytes && atlas.deltaTargetBytes > atlas.descriptorBytes);
    const beforeAtlasCleanup = onlyOtherPayload(root, shared);
    assert(atlas.losses.length > 0, 'Atlas has undelivered saved versions');
    assert.deepEqual(removeWorkspaces(atlasPreview, new Set(), new Set()), []);
    const decline = removeWorkspaces(atlasPreview, new Set([a.goalId]), new Set());
    assert.equal(decline[0]?.state, 'skipped');
    assert.match(decline[0]?.reason ?? '', /discard.*not confirmed/i);
    assert.equal(protection(root, a.gitProtection)?.phase, 'accepted');
    assert.equal(team(root, first).workspace!.goalId, a.goalId);
    assert.deepEqual(onlyOtherPayload(root, shared), beforeAtlasCleanup);
    const removedA = cleanTeam(root, first, a.goalId);
    const reclaimA = reclaimWorkspaceCheckpoints(root);
    assert.deepEqual(reclaimA.pending, []);
    assert.deepEqual(protection(root, a.gitProtection), { phase: 'removed', oid: headA });
    assert.equal(privateRefs(root).get(ref), headA);
    const secondBlocksCollection = refusal(() => collectWorkspaceObjects(root), /all writers.*mounts.*settled/i);
    assert.deepEqual(onlyOtherPayload(root, shared), beforeAtlasCleanup);
    ctx.record('approved-atlas-cleanup', { decline, removedA, reclaimA, secondBlocksCollection, protected: beforeAtlasCleanup });

    git(root, 'reflog', 'expire', '--expire=now', '--all');
    git(root, 'pack-refs', '--all');
    git(root, 'gc', '--prune=now');
    assert(gitText(root, 'for-each-ref', '--format=%(refname)', `--contains=${headA}`) === ref, 'Exactly the removed team ref must own the old Git commit');
    assert(!existsSync(join(root, '.git', ...ref.split('/'))), 'Private ref was not packed');
    assert.equal(gitText(root, 'rev-parse', ref), headA);
    assert.equal(gitText(root, 'rev-parse', `${ref}:${gitPath}`), blob);
    const packs = readdirSync(join(root, '.git', 'objects', 'pack')).filter(name => name.endsWith('.pack'));
    assert(packs.length > 0, 'Git did not actually repack its retained objects');
    ctx.record('git-repack', { headA, headB, ref, packed: packs });

    using readerDb = stateDb(root, false);
    const pin = acquireVersionPin(readerDb, baselineB, b.goalId, b.head, { purpose: 'T-A15 historical reader', range: [gitPath, loosePath] });
    try {
      await withMain(root, async main => {
        await dispatch(main, [item(second)], async host => {
          const reopened = await mount(root, second, host);
          assert(birchInstance && reopened.status.instance !== birchInstance);
          assert(reopened.status.epoch > b.runEpoch);
          await checkFile(join(host.ctx.cwd, gitPath), gitB);
          await checkFile(join(host.ctx.cwd, loosePath), looseB);
          checkRange(root, gitB, sharedOffset, 0x71);
          checkRange(root, gitB, forkOffset, 0x73);
          await install(dense, join(host.ctx.cwd, gitPath), false);
          const compacted = await save(root, second, host, 'birch-dense', { [gitPath]: dense });
          const representation = full(root, dense);
          assert.notEqual(compacted.head, b.head);
          const old = revisionEntry(readerDb, baselineB, b.head!, gitPath, b.goalId);
          assert.equal(old?.object, gitB.digest);
          checkRange(root, gitB, forkOffset, 0x73);
          const delivery = await host.execute('project', { action: 'deliver', opKey: deliverKey, paths: [gitPath, loosePath] });
          const receipt = readTeamDelivery(readerDb, b.goalId, deliverKey);
          assert(receipt?.state === 'delivered', JSON.stringify({ delivery, receipt }));
          assert.equal(receipt.revision, compacted.head);
          assert.deepEqual(receipt.written, [gitPath, loosePath]);
          assert.deepEqual(receipt.remaining, []);
          await checkFile(join(root, gitPath), dense);
          await checkFile(join(root, loosePath), looseB);
          assert.deepEqual(indexImage(root), index);
          ctx.record('reopen-compact-deliver', { reopened, compacted, representation, prior: old, receipt });
        })[0]!;
        await stopped(root, second);
      });
      const preview = previewWorkspaceCleanup(root, { id: b.goalId });
      const [pinnedCleanup] = preview.workspaces;
      assert(!preview.approvals.has(b.goalId));
      assert(pinnedCleanup?.blockers.some(reason => /version writer or reader is active/i.test(reason)), JSON.stringify(pinnedCleanup));
      assert(versionPins(readerDb).some(row => row.token === pin && row.revision === b.head));
      assert.equal(privateRefs(root).get(ref), headA);
      checkRange(root, gitB, forkOffset, 0x73);
      ctx.record('historical-reader-blocker', { revision: b.head, pin, pinnedCleanup });
    } finally { releaseVersionPin(readerDb, pin); }

    // The standalone native checkpoint operation holds real writer authority
    // even after the last team is removed. Its catalog must not be swept.
    const finishOperation = protectContentWriter(root);
    let orphan: Awaited<ReturnType<typeof nativeFaults>>;
    try {
      const removedB = cleanTeam(root, second, b.goalId);
      const writerBlocksCollection = refusal(() => collectWorkspaceObjects(root), /object writer has not stopped/i);
      assert.equal(privateRefs(root).get(ref), headA);
      assert.equal(rows(root).get(gitB.digest)?.kind, 'delta');
      ctx.record('approved-birch-cleanup-operation-lease', { removedB, writerBlocksCollection });
      orphan = await nativeFaults(ctx, root, scratch.folder('native-d1'), orphanBase);
    } finally { finishOperation(); }

    const reclaimB = reclaimWorkspaceCheckpoints(root);
    assert.deepEqual(reclaimB.pending, []);
    assert.equal(privateRefs(root).get(ref), headA);
    ctx.record('approved-checkpoint-removal', reclaimB);
    const deliveryJournal = readTeamDelivery(readerDb, b.goalId, deliverKey);
    assert.equal(deliveryJournal?.state, 'delivered');
    const deliveryRoots = new Set([dense.digest, looseB.digest, ...secondLoose.dependencies.map(item => item.digest)]);
    const dependencyGrace = new Set([...deliveryRoots, orphanBase.digest, ...orphan.fragments, gitFragment]);
    descriptorRetirement(ctx, root, orphan.target, dependencyGrace);
    const retired = rows(root);
    for (const image of [gitA, gitB, gitShared, looseA, looseShared]) {
      assert(!retired.has(image.digest), `Unreferenced descriptor was not retired: ${image.digest}`);
    }
    assert.equal(privateRefs(root).get(ref), headA, 'Descriptor collection does not authorize removing a Git ref');
    assert.deepEqual(protection(root, a.gitProtection), { phase: 'removed', oid: headA });
    checkRange(root, looseB, forkOffset, 0x76);

    const reclaim = reclaimWorkspaceCheckpoints(root);
    assert.deepEqual(reclaim.pending, []);
    assert(!privateRefs(root).has(ref), 'The removed team pin outlived its final D1 dependence');
    assert.equal(protection(root, a.gitProtection), null);
    const next = collectWorkspaceObjects(root);
    assert(next.byKind.blob.candidates >= orphan.fragments.length && next.byKind.loose.candidates > 0);
    assert(next.byKind.delta.candidates === 0, 'The follow-up should collect newly unreferenced children, not the archived delivery D1');
    const collected = collectWorkspaceObjects(root, next.approval);
    const final = rows(root);
    for (const object of [orphanBase.digest, ...orphan.fragments, gitFragment]) assert(!final.has(object), `Unreachable dependency survived fresh approval: ${object}`);
    assert(!existsSync(join(control(root), 'objects', orphanBase.digest)));
    for (const object of deliveryRoots) assert(final.has(object), `Archived delivery lost ${object}`);
    assert.equal(collected.bytes, next.bytes);
    assert.deepEqual(collected.byKind, next.byKind);
    checkRange(root, looseB, sharedOffset, 0x74);
    assert.deepEqual(readTeamDelivery(readerDb, b.goalId, deliverKey), deliveryJournal);
    await checkFile(join(root, gitPath), dense);
    await checkFile(join(root, loosePath), looseB);
    assert.equal(gitText(root, 'rev-parse', 'HEAD'), headB);
    assert.deepEqual(indexImage(root), index);
    ctx.record('last-dependency-released', { reclaim, next, collected, formerGitRef: ref, refs: [...privateRefs(root)],
      archivedDelivery: deliveryJournal, preserved: onlyOtherPayload(root, deliveryRoots), head: headB, indexDigest: digest(index) });
  } catch (error) {
    ctx.record('retained-fixture', { directory: scratch.dir, root, error: evidenceError(error) });
    throw error;
  }
  scratch[Symbol.dispose]();
}
