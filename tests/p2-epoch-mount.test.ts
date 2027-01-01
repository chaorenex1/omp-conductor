import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearInterval, setInterval } from 'node:timers';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { digest, git } from '../src/baseline/baseline-git.ts';
import type { BaseEntry } from '../src/baseline/baseline.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { readContent } from '../src/storage/content-objects.ts';
import { currentGoalFormat, firstVersionGraphFormat, latestControlGoal } from '../src/storage/control-db.ts';
import { epochRecoveryStatus, publicRecoveryStatus, reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { merklePageTable } from '../src/storage/merkle-pages.ts';
import { processStopped } from '../src/storage/process-identity.ts';
import { openNamedTeam, openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { reconcileWorkspace, registerRecoveryCommands } from '../src/tools/recovery.ts';
import { advanceBranch, insertRevision, prepareRevision, revisionTree } from '../src/workspace/branch-state.ts';
import { ledger, readLedger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { WorkspaceTransportError, type WorkspaceMappingProof } from '../src/workspace/workspace.ts';
import { looseDelta } from './fixtures/loose-delta.ts';
import { installedPriorPackage } from './input-upgrade-fixture.ts';
import { posixP2, recoveryCommand, rejectedOperation, waitForReleasedWriters } from './p2-recovery-fixture.ts';
import { branch, earlierTailPath, initialize, originalText, publishedRevision, publishedText, seedPublishedInput,
  startOwner, tailPath, tracked, type Interruption } from './p2-restore-fixture.ts';

const nativeAvailable = process.env.OMP_CONDUCTOR_LIVE === '1' &&
  (posixP2 || (process.platform === 'win32' && process.arch === 'x64'));
const live = test.skipIf(!nativeAvailable);

async function fixture(run: (root: string, store: WorkspaceStore) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'omp-p2-epoch-mount-'));
  try {
    initialize(root);
    const store = openNamedTeam(root, 'RecoveryLead', 'Recover the confirmed branch');
    try { await run(root, store); } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function commitBaselineFiles(root: string, ...paths: string[]) {
  git(root, ['add', '-f', '--', ...paths]).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-m', 'Add restore fixture inputs']).check();
}

async function departed(root: string, scenario: Interruption) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'p2-restore-fixture.ts'), root, scenario], {
    signal: AbortSignal.timeout(8000), stdout: 'pipe', stderr: 'pipe', windowsHide: true,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`Fixture ${scenario} exited ${code}: ${stderr}`);
  return stdout;
}

function stoppedFixture(scenario: Interruption, run: (root: string, recovery: WorkspaceStore, output: string) => Promise<void>) {
  return fixture(async root => {
    const output = await departed(root, scenario);
    const recovery = openWorkspaceStore(root);
    try { await run(root, recovery, output); } finally { recovery.close(); }
  });
}

function state(store: WorkspaceStore) {
  return store.read((board, db) => readLedger(board, db, branch)?.state);
}

function context() {
  return { getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
}

live('stopped directory mount invalidates an exact discard approval when the native tail is replaced', () =>
  stoppedFixture('draft', async (root, recovery) => {
    const before = epochRecoveryStatus(recovery)!;
    const view = before.branches[0]!.view!;
    expect(before.provider).toMatchObject({ state: 'mounted', identity: expect.any(String), rootIdentity: expect.any(String) });
    expect(before.branches[0]!.tail?.generation).toBe(view.generation);
    expect(before.branches[0]!.tail?.id).not.toBe(before.branches[0]!.checkpointId);
    expect(before.discardApproval).toMatch(/^[a-f0-9]{64}$/);
    const row = recovery.read((_board, db) => latestControlGoal(db).get());
    expect(row?.format).toBe(currentGoalFormat);
    expect(epochRecoveryStatus(recovery)?.discardApproval).toBe(before.discardApproval);
    expect(recovery.read((_board, db) => latestControlGoal(db).get())).toEqual(row);

    // Both records came from the native provider for the same group and generation.
    const nativePath = tailPath(root);
    const firstTail = readFileSync(nativePath);
    const otherTail = readFileSync(earlierTailPath(root));
    writeFileSync(nativePath, otherTail);
    const replacement = epochRecoveryStatus(recovery)!;
    expect(replacement.branches[0]!.tail?.fingerprint).not.toBe(before.branches[0]!.tail?.fingerprint);
    expect(replacement.discardApproval).toMatch(/^[a-f0-9]{64}$/);
    expect(replacement.discardApproval).not.toBe(before.discardApproval);
    let resolverCalled = false;
    const rejected = await rejectedOperation(reconcileEpoch(recovery, async () => { resolverCalled = true; }, before.discardApproval));
    expect(rejected.message).toMatch(/exact discard digest/);
    expect(resolverCalled).toBe(false);
    expect(recovery.read((_board, db) => latestControlGoal(db).get())).toEqual(row);
    expect(await reconcileEpoch(recovery, async () => null, replacement.discardApproval)).toMatchObject({ state: 'rotated' });
    const next = recovery.claimCoordinator('successor');
    const owner = new WorkspaceOwner(recovery, root, next, 'RecoveryLead', 'Main');
    const provider = await owner.ensureProvider();
    const openView = provider.openView;
    let openRequests = 0;
    provider.openView = (...args) => {
      openRequests++;
      return openView.apply(provider, args);
    };
    try {
      writeFileSync(nativePath, firstTail);
      const refused = await rejectedOperation(recoverGroup(recovery, provider, branch));
      expect(refused.message).toMatch(/approved native tail changed/i);
      expect(openRequests).toBe(0);
      writeFileSync(nativePath, otherTail);
      const mounted = await recoverGroup(recovery, provider, branch);
      expect(openRequests).toBe(1);
      expect(mounted.rootIdentity).not.toBe(view.rootIdentity);
      expect(recovery.view().groups?.[0]?.mountGeneration).toBe(view.generation + 1);
      expect(readFileSync(join(mounted.cwd, tracked), 'utf8')).toBe(originalText);
      expect(readFileSync(join(root, tracked), 'utf8')).toBe(originalText);
    } finally { await provider.close(); }
  }), 12_000);

live('restore preserves protection only once opening was issued, even if the reply is lost', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'live');
    seedPublishedInput(store, owner.lease);
    const provider = await owner.ensureProvider();
    const install = provider.installRestoreView;
    const legacySwitch = provider.switchView;
    const openView = provider.openView;
    const observed: { opened?: { cwd: string; rootIdentity: string }; requests: number } = { requests: 0 };
    provider.openView = async (...args) => {
      observed.requests++;
      const { cwd, rootIdentity } = await openView.apply(provider, args);
      observed.opened = { cwd, rootIdentity };
      throw new Error('Fixture lost the native open reply');
    };
    try {
      provider.switchView = undefined;
      provider.installRestoreView = undefined;
      expect((await rejectedOperation(recoverGroup(store, provider, branch))).message).toMatch(/cannot install/i);
      expect(observed.requests).toBe(0);
      expect(state(store)?.fence).toBeUndefined();
      expect(state(store)?.restoreProgress).toMatchObject({ phase: 'reserved', failure: { effect: 'not_issued' } });
      expect((await recoveryCommand(store, root)).notices).toEqual([{ kind: 'info',
        text: expect.stringMatching(/team.*reserved[\s\S]*restore stopped before issuing a native effect/i) }]);
      provider.switchView = legacySwitch;
      provider.installRestoreView = install;

      expect((await rejectedOperation(recoverGroup(store, provider, branch))).message).toContain('Fixture lost the native open reply');
      const native = (await provider.status()).views[branch]!;
      expect(native).toMatchObject({ generation: expect.any(Number), ...observed.opened });
      expect(readFileSync(join(native.cwd, tracked), 'utf8')).toBe(originalText);
      expect(store.view().groups?.[0]?.view).toBeUndefined();
      expect(state(store)?.checkpoint).toBeUndefined();
      expect(state(store)?.restoreProgress).toMatchObject({ phase: 'opening', generation: native.generation, failure: { effect: 'unknown' } });
      expect(state(store)?.fence).toMatchObject({ kind: 'restore', epoch: owner.lease.runEpoch });
      expect((await recoveryCommand(store, root)).notices).toEqual([{ kind: 'info',
        text: expect.stringMatching(/team.*opening[\s\S]*native effect.*could not be established/i) }]);
      expect(await rejectedOperation(recoverGroup(store, provider, branch))).toMatchObject({ code: 'UNCONFIRMED_TAIL' });
      expect(observed.requests).toBe(1);
      expect(readFileSync(join(root, tracked), 'utf8')).toBe(originalText);
    } finally {
      provider.openView = openView;
      provider.switchView = legacySwitch;
      provider.installRestoreView = install;
      await provider.close();
    }
  }), 12_000);

live('normal install attests the mapping without consuming published object bytes', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'mapping-without-eager-read');
    seedPublishedInput(store, owner.lease);
    const provider = await owner.ensureProvider();
    const expected = Buffer.from(publishedText);
    const oid = digest(expected);
    using catalog = new Database(join(root, '.omp', 'conductor', 'objects.db'), { readwrite: true, strict: true });
    function replace(bytes: Buffer) {
      expect(catalog.run('UPDATE content_objects SET body=? WHERE digest=? AND full_kind=1', [bytes, oid]).changes).toBe(1);
    }
    const install = provider.installRestoreView!.bind(provider);
    const unexpected = (name: string) => async () => { throw new Error(`Normal restore unexpectedly called ${name}`); };
    provider.capture = unexpected('capture');
    provider.checkpoint = unexpected('checkpoint');
    provider.switchView = unexpected('legacy switch');
    let attested: WorkspaceMappingProof | undefined;
    let installs = 0;
    provider.installRestoreView = async (...args) => {
      installs++;
      attested = await install(...args);
      return attested;
    };
    try {
      const before = await provider.stats!();
      const stages: string[] = [];
      // Preserve metadata but make any attempted content verification fail.
      replace(Buffer.alloc(expected.length, 0x78));
      const mounted = await recoverGroup(store, provider, branch, { progress: stage => stages.push(stage) })
        .finally(() => replace(expected));
      expect(installs).toBe(1);
      expect(stages).toContain('verifying_mapping');
      expect(stages).not.toContain('verifying_objects');
      expect(stages).not.toContain('verifying_content');
      const status = await provider.status();
      const live = status.views[branch]!;
      expect(attested).toMatchObject({ instance: status.instance, epoch: owner.lease.runEpoch,
        mountRoot: status.mountRoot, mountIdentity: status.rootIdentity, group: branch,
        generation: 1, seq: 1, checkpointId: store.view().groups![0]!.checkpointId, rootIdentity: mounted.rootIdentity });
      expect(live.reservation).toEqual({ token: attested!.token, released: { seq: attested!.seq, checkpointId: attested!.checkpointId } });
      expect(live.proof).toBeUndefined();
      expect(live.ioFault).toBeUndefined();
      const after = await provider.stats!();
      expect(after.directReads).toBe(before.directReads);
      expect(after.validatedObjects).toBe(before.validatedObjects);
      expect(after.validatedObjectBytes).toBe(before.validatedObjectBytes);
      expect(state(store)?.restoreProgress).toMatchObject({ phase: 'confirmed' });
      expect(state(store)?.fence).toBeUndefined();
      expect(readFileSync(join(mounted.cwd, tracked))).toEqual(expected);
    } finally { await provider.close(); }
  }), 12_000);

live('seeded restore preserves inherited IDs, proves replacement origins and creates directory ancestors', () =>
  fixture(async (root, store) => {
    const replacement = 'replace.txt';
    const ancestor = 'new-directory';
    const member = `${ancestor}/member.txt`;
    writeFileSync(join(root, replacement), originalText);
    commitBaselineFiles(root, replacement);
    const owner = startOwner(store, root, 'seeded-namespace-identities');
    const provider = await owner.ensureProvider();
    try {
      const allocator = await provider.openView('identity-allocator', 1);
      writeFileSync(join(allocator.cwd, 'allocated.txt'), publishedText);
      await waitForReleasedWriters(provider, 'identity-allocator');
      const [allocated] = await provider.inspect('identity-allocator', ['allocated.txt']);
      const body = Buffer.from(publishedText);
      const file = { mode: 0o100644, size: body.length, object: digest(body) };
      seedPublishedInput(store, owner.lease, body, [
        { ...file, path: replacement, fileId: allocated!.fileId },
        { path: ancestor, mode: 0o040000, size: 0, object: null },
        { ...file, path: member },
      ]);
      const open = provider.openView.bind(provider);
      let baseIds: string[] | undefined;
      provider.openView = async (...args) => {
        const view = await open(...args);
        baseIds = (await provider.inspect(branch, [tracked, replacement])).map(entry => entry!.fileId);
        return view;
      };
      const install = provider.installRestoreView!.bind(provider);
      provider.installRestoreView = async (...args) => {
        const proof = (await install(...args))!;
        expect(proof).toBeDefined();
        expect(await install(...args)).toEqual(proof);
        const [group, generation, seq, , token] = args;
        expect(await rejectedOperation(install(group, generation, seq, [], token))).toMatchObject({ code: 'STALE' });
        const origins = provider.restoreBaseIds!.bind(provider);
        expect(await origins(proof, [replacement, member, tracked])).toEqual([baseIds![1], null, baseIds![0]]);
        const forged = `${proof.mapping[0] === '0' ? '1' : '0'}${proof.mapping.slice(1)}`;
        expect(await rejectedOperation(origins({ ...proof, mapping: forged }, [replacement]))).toMatchObject({ code: 'STALE' });
        expect(await rejectedOperation(origins({ ...proof, seq: proof.seq - 1 }, [replacement]))).toMatchObject({ code: 'STALE' });
        return proof;
      };

      const mounted = await recoverGroup(store, provider, branch);
      const [inherited, replaced, dir, child] = await provider.inspect(branch, [tracked, replacement, ancestor, member]);
      const checkpoint = state(store)?.checkpoint;
      expect(checkpoint?.seq).toBe(1);
      const entries = new Map(checkpoint?.changes.map(entry => [entry.path, entry]));
      expect(inherited?.fileId).toBe(baseIds![0]);
      expect(entries.get(tracked)).toMatchObject({ fileId: baseIds![0], baseFileId: baseIds![0] });
      expect(replaced?.fileId).toBe(allocated!.fileId);
      expect(entries.get(replacement)).toMatchObject({ fileId: allocated!.fileId, baseFileId: baseIds![1] });
      expect(replaced?.fileId).not.toBe(baseIds![1]);
      expect(entries.get(ancestor)).toMatchObject({ fileId: dir!.fileId, mode: 0o040000, object: null });
      expect(BigInt(child!.fileId)).toBeGreaterThan(BigInt(dir!.fileId));
      expect(entries.get(member)?.baseFileId).toBeUndefined();
      expect(lstatSync(join(mounted.cwd, ancestor)).isDirectory()).toBe(true);
      expect(readFileSync(join(mounted.cwd, member))).toEqual(body);
      expect(readFileSync(join(root, replacement), 'utf8')).toBe(originalText);
    } finally { await provider.close(); }
  }), 12_000);

live.each(['wrong object path', 'missing tombstone', 'wrong directory'] as const)('restore refuses an actual native mapping with a %s', scenario =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'wrong-installed-mapping');
    const baseline = store.baseline();
    const published = Buffer.from(publishedText);
    seedPublishedInput(store, owner.lease, scenario === 'missing tombstone' ? null : published);
    const provider = await owner.ensureProvider();
    const install = provider.installRestoreView!.bind(provider);
    let attested: WorkspaceMappingProof | undefined;
    const misplaced: BaseEntry = { path: 'misplaced.txt', mode: 0o100644, size: published.length, object: digest(published) };
    const directory: BaseEntry = { path: 'unexpected-directory', mode: 0o040000, size: 0, object: null };
    const injected = scenario === 'missing tombstone' ? [] : scenario === 'wrong object path'
      ? [misplaced]
      : [{ ...misplaced, path: tracked, mode: baseline.entries.find(entry => entry.path === tracked)!.mode }, directory];
    provider.installRestoreView = async (group, generation, seq, _seed, token) => {
      attested = await install(group, generation, seq, injected, token);
      return attested;
    };
    try {
      const stages: string[] = [];
      const refused = await rejectedOperation(recoverGroup(store, provider, branch, { progress: stage => stages.push(stage) }));
      expect(refused).toMatchObject({ code: 'AUDIT_UNKNOWN' });
      expect(stages).not.toContain('verifying_content');
      const live = (await provider.status()).views[branch]!;
      expect(live.proof).toEqual(attested);
      expect(live.proof).toMatchObject({ seq: 1, mapping: expect.stringMatching(/^[a-f0-9]{64}$/) });
      if (scenario === 'wrong directory') {
        expect(lstatSync(join(live.cwd, directory.path)).isDirectory()).toBe(true);
        expect(readFileSync(join(live.cwd, tracked), 'utf8')).toBe(publishedText);
      } else {
        expect(readFileSync(join(live.cwd, tracked), 'utf8')).toBe(originalText);
        if (scenario === 'wrong object path') expect(readFileSync(join(live.cwd, misplaced.path), 'utf8')).toBe(publishedText);
      }
      expect(state(store)?.restoreIntent?.verified).toBeUndefined();
      expect(state(store)?.checkpoint).toBeUndefined();
      expect(state(store)?.fence).toMatchObject({ kind: 'restore' });
      expect(store.view().groups?.[0]?.view).toBeUndefined();
    } finally { await provider.close(); }
  }), 12_000);

live.each(['inherited baseline', 'fresh generated'] as const)('restore rejects an imported identity reserved to be %s', scenario =>
  fixture(async (root, store) => {
    const other = 'other.txt';
    const created = 'created.txt';
    writeFileSync(join(root, other), originalText);
    commitBaselineFiles(root, other);
    const owner = startOwner(store, root, 'unreserved-identity-import');
    const provider = await owner.ensureProvider();
    try {
      const scratch = await provider.openView('issued-identities', 1);
      const body = Buffer.from(publishedText);
      const file = { mode: 0o100644, size: body.length, object: digest(body) };
      const removed = { path: other, mode: 0, size: 0, object: null };
      const inherited = scenario === 'inherited baseline';
      if (!inherited) {
        writeFileSync(join(scratch.cwd, created), body);
        await waitForReleasedWriters(provider, 'issued-identities');
      }
      const [imported] = await provider.inspect('issued-identities', [inherited ? other : created]);
      const target = inherited ? tracked : created;
      seedPublishedInput(store, owner.lease, body, [inherited ? removed : { ...file, path: created }]);
      const install = provider.installRestoreView!.bind(provider);
      provider.installRestoreView = (group, generation, seq, _seed, token) => install(group, generation, seq,
        inherited ? [{ ...file, path: tracked, fileId: imported!.fileId }, removed] :
          [{ ...file, path: tracked }, { ...file, path: created, fileId: imported!.fileId }], token);

      const error = await rejectedOperation(recoverGroup(store, provider, branch));
      expect(error).toMatchObject({ code: 'AUDIT_UNKNOWN' });
      const live = (await provider.status()).views[branch]!;
      expect(live.proof).toMatchObject({ seq: 1, allocations: expect.stringMatching(/^[a-f0-9]{64}$/) });
      const [actual] = await provider.inspect(branch, [target]);
      expect(actual?.fileId).toBe(imported!.fileId);
      expect(readFileSync(join(live.cwd, target))).toEqual(body);
      expect(state(store)?.checkpoint).toBeUndefined();
      expect(state(store)?.restoreIntent?.verified).toBeUndefined();
      expect(state(store)?.fence).toMatchObject({ kind: 'restore' });
    } finally { await provider.close(); }
  }), 12_000);

live.each(['attested install', 'untrusted install', 'attested reopen', 'missing descriptor'] as const)('%s rejects unavailable D1 content before release', scenario =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'd1-recovery');
    const base = Buffer.alloc(768 * 1024, 0x61);
    const replacement = Buffer.from('durable fragment');
    const delta = looseDelta(root, base, base.length - replacement.length, replacement);
    const path = scenario === 'untrusted install' ? 'allocated.txt' : tracked;
    if (scenario !== 'untrusted install') seedPublishedInput(store, owner.lease, delta.bytes);
    let provider = await owner.ensureProvider();
    if (scenario === 'untrusted install') {
      try {
        // An unattested switch may reuse a reserved identity, but may not prove a
        // fresh allocation or the original identity of an edited baseline path.
        const allocator = await provider.openView('identity-allocator', 1);
        writeFileSync(join(allocator.cwd, path), originalText);
        await waitForReleasedWriters(provider, 'identity-allocator');
        const [allocated] = await provider.inspect('identity-allocator', [path]);
        seedPublishedInput(store, owner.lease, Buffer.from(originalText), [
          { path, object: delta.object, size: delta.bytes.length, mode: 0o100644, fileId: allocated!.fileId },
        ]);
      } catch (error) {
        await provider.close();
        throw error;
      }
    } else if (scenario === 'attested reopen') {
      try {
        const view = await recoverGroup(store, provider, branch);
        expect(readFileSync(join(view.cwd, tracked))).toEqual(delta.bytes);
        await owner.drain(context());
      } catch (error) {
        await provider.close();
        throw error;
      }
      const lease = store.claimCoordinator('d1-reopening');
      provider = await new WorkspaceOwner(store, root, lease, 'RecoveryLead', 'Main').ensureProvider();
    }
    const previous = state(store)?.checkpoint?.id;
    const previousView = store.view().groups?.find(group => group.groupId === branch)?.view;
    const previousReceipt = state(store)?.restoreReceipt;
    writeFileSync(join(root, path), delta.bytes);
    using catalog = new Database(join(root, '.omp', 'conductor', 'objects.db'), { readwrite: true, strict: true });
    let injected = false, released = false;
    function corrupt() {
      if (scenario === 'missing descriptor') {
        expect(catalog.run('DELETE FROM content_deltas WHERE digest=?', [delta.object]).changes).toBe(1);
      } else {
        const altered = Buffer.alloc(replacement.length, 0x78);
        expect(catalog.run('UPDATE content_objects SET body=? WHERE digest=? AND full_kind=1', [altered, delta.fragment]).changes).toBe(1);
      }
      injected = true;
    }
    const release = provider.releaseRestoreView!.bind(provider);
    provider.releaseRestoreView = (...args) => { released = true; return release(...args); };
    if (scenario === 'attested reopen') {
      const open = provider.openView.bind(provider);
      provider.openView = async (...args) => {
        const result = await open(...args);
        expect(result.proof).toBeDefined();
        corrupt();
        return result;
      };
    } else if (scenario === 'attested install' || scenario === 'missing descriptor') {
      const install = provider.installRestoreView!.bind(provider);
      provider.installRestoreView = async (...args) => {
        const proof = await install(...args);
        expect(proof).toBeDefined();
        corrupt();
        return proof;
      };
    } else {
      const install = provider.switchView!.bind(provider);
      provider.installRestoreView = undefined;
      provider.switchView = async (...args) => {
        const point = await install(...args);
        corrupt();
        return point;
      };
    }
    try {
      const refused = await rejectedOperation(recoverGroup(store, provider, branch));
      expect(refused).toMatchObject({ code: 'PREIMAGE_UNAVAILABLE', message: expect.stringContaining(path) });
      expect(injected).toBe(true);
      expect(released).toBe(false);
      expect(state(store)?.checkpoint?.id).toBe(previous);
      expect(state(store)?.restoreReceipt).toEqual(previousReceipt);
      expect(state(store)?.restoreIntent?.verified).toBeUndefined();
      expect(store.view().groups?.find(group => group.groupId === branch)?.view).toEqual(previousView);
    } finally {
      if (injected && scenario !== 'missing descriptor') {
        catalog.run('UPDATE content_objects SET body=? WHERE digest=? AND full_kind=1', [replacement, delta.fragment]);
      }
      await provider.close();
    }
  }), 12_000);

live('reopening refuses a confirmed manifest carrying the wrong nonzero baseline origin', () =>
  fixture(async (root, store) => {
    const other = 'other.txt';
    writeFileSync(join(root, other), originalText);
    commitBaselineFiles(root, other);
    const owner = startOwner(store, root, 'wrong-stored-origin');
    seedPublishedInput(store, owner.lease);
    const provider = await owner.ensureProvider();
    let original: WorkspaceMappingProof | undefined;
    const install = provider.installRestoreView!.bind(provider);
    provider.installRestoreView = async (...args) => (original = await install(...args));
    await recoverGroup(store, provider, branch);
    const [otherFile] = await provider.inspect(branch, [other]);
    const checkpoint = state(store)!.checkpoint!;
    const index = checkpoint.changes.findIndex(entry => entry.path === tracked);
    expect(checkpoint.changes[index]?.baseFileId).toMatch(/^[1-9]\d*$/);
    expect(otherFile?.fileId).toMatch(/^[1-9]\d*$/);
    expect(otherFile?.fileId).not.toBe(checkpoint.changes[index]!.baseFileId);
    await owner.drain(context());

    const lease = store.claimCoordinator('wrong-stored-origin-reopen');
    using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { readwrite: true, strict: true });
    expect(db.run(`UPDATE workspace_proof_checkpoints SET payload=json_set(payload,?,?)
      WHERE goal_id=? AND group_id=? AND checkpoint_id=?`,
      [`$.changes[${index}].baseFileId`, otherFile!.fileId, lease.goalId, branch, checkpoint.id]).changes).toBe(1);
    const reopening = await new WorkspaceOwner(store, root, lease, 'RecoveryLead', 'Main').ensureProvider();
    try {
      const refused = await rejectedOperation(recoverGroup(store, reopening, branch));
      expect(refused).toMatchObject({ code: 'AUDIT_UNKNOWN' });
      expect(refused.message).toMatch(/baseline (file )?identit|origin/i);
      const live = (await reopening.status()).views[branch]!;
      expect(live.proof).toMatchObject({ generation: checkpoint.generation + 1, mapping: original!.mapping });
      expect(store.view().groups?.[0]?.view?.generation).toBe(checkpoint.generation);
      expect(state(store)?.restoreIntent?.verified).toBeUndefined();
      expect(state(store)?.fence).toMatchObject({ kind: 'restore' });
    } finally { await reopening.close(); }
  }), 12_000);

live('restoring two swapped identities to their implicit baseline advances their parent revision', () =>
  fixture(async (root, store) => {
    const directory = 'pair';
    const left = `${directory}/left.txt`, right = `${directory}/right.txt`;
    mkdirSync(join(root, directory));
    for (const path of [left, right]) writeFileSync(join(root, path), originalText);
    commitBaselineFiles(root, left, right);
    const owner = startOwner(store, root, 'swapped-identities');
    const disk = store.baseline();
    const provider = await owner.ensureProvider();
    let ids: { left: string; right: string; directory: string };
    try {
      await provider.openView('baseline-identities', 1);
      const [baseLeft, baseRight, baseDirectory] = await provider.inspect('baseline-identities', [left, right, directory]);
      ids = { left: baseLeft!.fileId, right: baseRight!.fileId, directory: baseDirectory!.fileId };
      expect(ids.left).not.toBe(ids.right);
      seedPublishedInput(store, owner.lease, Buffer.from(originalText), [
        { ...disk.entries.find(entry => entry.path === left)!, fileId: ids.right },
        { ...disk.entries.find(entry => entry.path === right)!, fileId: ids.left },
      ]);
      const { cwd } = await recoverGroup(store, provider, branch);
      const [swappedLeft, swappedRight] = await provider.inspect(branch, [left, right]);
      expect(swappedLeft?.fileId).toBe(ids.right);
      expect(swappedRight?.fileId).toBe(ids.left);
      expect(readFileSync(join(cwd, left), 'utf8')).toBe(originalText);
      expect(readFileSync(join(cwd, right), 'utf8')).toBe(originalText);
      expect(state(store)?.checkpoint?.changes).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: left, fileId: ids.right, baseFileId: ids.left }),
        expect.objectContaining({ path: right, fileId: ids.left, baseFileId: ids.right }),
      ]));
      await owner.drain(context());
    } finally { await provider.close(); }
    const source = state(store)!.checkpoint!;

    const lease = store.claimCoordinator('restore-implicit-baseline-identities');
    const restored = 'restored-baseline-identities';
    ledger(store, branch, tx => {
      const baseline = revisionTree(tx.db, disk, disk.tree, lease.goalId);
      insertRevision(tx.db, prepareRevision(disk, restored, baseline, {
        goalId: lease.goalId, parent: disk.tree, before: baseline, source: { kind: 'fixture', id: restored },
      }));
      advanceBranch(tx, restored, undefined, [], []);
    }, lease);
    expect(state(store)?.restoreCheckpointId).toBe(source.id);
    const reopening = await new WorkspaceOwner(store, root, lease, 'RecoveryLead', 'Main').ensureProvider();
    try {
      const { cwd } = await recoverGroup(store, reopening, branch);
      const [restoredLeft, restoredRight, restoredDirectory] = await reopening.inspect(branch, [left, right, directory]);
      expect(restoredLeft?.fileId).toBe(ids.left);
      expect(restoredRight?.fileId).toBe(ids.right);
      expect(restoredDirectory?.fileId).toBe(ids.directory);
      expect(readFileSync(join(cwd, left), 'utf8')).toBe(originalText);
      expect(readFileSync(join(cwd, right), 'utf8')).toBe(originalText);
      expect(restoredDirectory?.revision).toBe(String(source.seq + 1));
      expect(state(store)?.checkpoint?.revisions).toContainEqual({ path: directory, revision: String(source.seq + 1) });
      expect(state(store)?.checkpoint?.changes).toEqual([]);
    } finally { await reopening.close(); }
  }), 12_000);

live('a sealed restore stage cannot be edited, deleted, or replaced before confirmation', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'sealed-restore-stage');
    seedPublishedInput(store, owner.lease);
    const provider = await owner.ensureProvider();
    using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { readwrite: true, strict: true });
    const stage = db.query<{ id: string; seq: number; payload: string }, [string, string, string]>(
      'SELECT id,seq,payload FROM workspace_proof_restore_stages WHERE goal_id=? AND group_id=? AND token=?');
    const key = [owner.lease.goalId, branch] as const;
    let sealed: { id: string; seq: number; payload: string } | undefined;
    let token: string | undefined;
    try {
      const mounted = await recoverGroup(store, provider, branch, { progress(phase) {
        if (phase !== 'confirming' || sealed) return;
        const intent = state(store)!.restoreIntent!;
        token = intent.token;
        const args: [string, string, string] = [...key, token];
        sealed = stage.get(...args)!;
        expect(sealed).toMatchObject({ id: state(store)?.restoreProgress?.pending?.id, seq: 1 });
        const changed = JSON.stringify({ ...JSON.parse(sealed.payload), changes: [], revisions: [] });
        expect(() => db.run('UPDATE workspace_proof_restore_stages SET payload=? WHERE goal_id=? AND group_id=? AND token=?',
          [changed, ...args])).toThrow(/immutable workspace restore stage/i);
        expect(() => db.run('DELETE FROM workspace_proof_restore_stages WHERE goal_id=? AND group_id=? AND token=?',
          args)).toThrow(/reserved workspace restore stage/i);
        expect(() => db.run(`INSERT OR REPLACE INTO workspace_proof_restore_stages
          SELECT goal_id,group_id,token,id,seq,stamp,manifest,?
          FROM workspace_proof_restore_stages WHERE goal_id=? AND group_id=? AND token=?`,
        [changed, ...args])).toThrow(/invalid or replaced workspace restore stage/i);
        expect(stage.get(...args)).toEqual(sealed);
      } });
      expect(sealed).toBeDefined();
      expect(state(store)?.checkpoint).toEqual(JSON.parse(sealed!.payload));
      expect(stage.get(...key, token!)).toBeNull();
      expect(readFileSync(join(mounted.cwd, tracked), 'utf8')).toBe(publishedText);
    } finally { await provider.close(); }
  }), 12_000);

live.each(['before promotion', 'during native release'] as const)('a manifest tampered %s cannot expose readiness', timing =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'changed-promoted-manifest');
    seedPublishedInput(store, owner.lease);
    const provider = await owner.ensureProvider();
    const release = provider.releaseRestoreView!.bind(provider);
    using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { readwrite: true, strict: true });
    let releases = 0;
    provider.releaseRestoreView = async binding => {
      releases++;
      await release(binding);
      if (timing === 'during native release') {
        expect(db.run(`UPDATE workspace_proof_checkpoints SET payload=json_set(payload,'$.changes',json('[]'))
          WHERE goal_id=? AND group_id=? AND checkpoint_id=?`,
          [owner.lease.goalId, branch, binding.checkpointId]).changes).toBe(1);
      }
    };
    try {
      const error = await rejectedOperation(recoverGroup(store, provider, branch, { progress(phase) {
        if (phase !== 'confirming' || timing !== 'before promotion') return;
        const { token } = state(store)!.restoreIntent!;
        expect(db.run(`INSERT INTO workspace_proof_checkpoints (goal_id,group_id,checkpoint_id,payload)
          SELECT goal_id,group_id,id,json_set(payload,'$.changes',json('[]')) FROM workspace_proof_restore_stages
          WHERE goal_id=? AND group_id=? AND token=?`, [owner.lease.goalId, branch, token]).changes).toBe(1);
      } }));
      expect(error).toMatchObject({ code: 'AUDIT_UNKNOWN' });
      expect(error.message).toBe(timing === 'before promotion'
        ? 'AUDIT_UNKNOWN: The staged restore checkpoint could not be promoted.'
        : 'AUDIT_UNKNOWN: The promoted restore checkpoint does not match its reserved stage.');
      const ledger = state(store)!;
      const { token } = ledger.restoreIntent!;
      const { id: checkpointId, seq } = ledger.restoreProgress!.pending!;
      const live = (await provider.status()).views[branch]!;
      expect(releases).toBe(timing === 'before promotion' ? 0 : 1);
      expect(live.reservation).toEqual(timing === 'before promotion' ? { token } : { token, released: { checkpointId, seq } });
      expect(readFileSync(join(live.cwd, tracked), 'utf8')).toBe(publishedText);
      expect(db.query('SELECT id,seq FROM workspace_proof_restore_stages WHERE goal_id=? AND group_id=? AND token=?')
        .get(owner.lease.goalId, branch, token)).toEqual({ id: checkpointId, seq });
      expect(ledger.fence).toMatchObject({ kind: 'restore', token });
      expect(store.view().groups?.[0]?.view).toBeUndefined();
      expect(store.view().groups?.[0]?.checkpointId).toBeUndefined();
    } finally { await provider.close(); }
  }), 12_000);

live('a healthy native proof cannot authorize a restore against a damaged durable version entry', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'damaged-ledger-after-install');
    seedPublishedInput(store, owner.lease);
    const provider = await owner.ensureProvider();
    const install = provider.installRestoreView!.bind(provider);
    using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { readwrite: true, strict: true });
    provider.installRestoreView = async (...args) => {
      const proof = await install(...args);
      expect(proof).toBeDefined();
      expect(db.run(`UPDATE ${merklePageTable} SET body=? WHERE digest=(
        SELECT mapping FROM workspace_version_roots WHERE goal_id=? AND revision=?
      )`, [Buffer.from('damaged reserved version page'), owner.lease.goalId, publishedRevision]).changes).toBe(1);
      return proof;
    };
    try {
      const refused = await rejectedOperation(recoverGroup(store, provider, branch));
      expect(refused.message).toMatch(/Merkle page digest differs/i);
      const live = (await provider.status()).views[branch]!;
      expect(live.proof).toMatchObject({ seq: 1, checkpointId: state(store)?.restoreProgress?.installed?.id });
      expect(state(store)?.checkpoint).toBeUndefined();
      expect(state(store)?.restoreIntent?.verified).toBeUndefined();
      expect(state(store)?.fence).toMatchObject({ kind: 'restore' });
    } finally { await provider.close(); }
  }), 12_000);

live('restore without open attestation still checks mounted bytes independently', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'mounted-byte-proof');
    seedPublishedInput(store, owner.lease);
    await recoverGroup(store, await owner.ensureProvider(), branch);
    await owner.drain(context());
    const lease = store.claimCoordinator('mounted-byte-proof-successor');
    const before = store.view().groups![0]!;
    const provider = await new WorkspaceOwner(store, root, lease, 'RecoveryLead', 'Main').ensureProvider();
    const expected = Buffer.from(publishedText);
    const object = digest(expected);
    const different = Buffer.alloc(expected.length, 0x78);
    const open = provider.openView.bind(provider);
    provider.openView = async (...args) => {
      const { cwd, rootIdentity, proof } = await open(...args);
      await provider.releaseRestoreView!(proof!);
      return { cwd, rootIdentity };
    };
    let target: string | undefined;
    try {
      const refused = await rejectedOperation(recoverGroup(store, provider, branch, { progress(stage) {
        if (stage !== 'verifying_content' || target) return;
        const native = state(store)?.restoreProgress?.native;
        target = join(native!.cwd, tracked);
        writeFileSync(target, different);
      } }));
      expect(refused.message).toMatch(/mounted view does not expose.*tracked\.txt/);
      expect(readFileSync(target!)).toEqual(different);
      expect(readContent(root, object, expected.length)).toEqual(expected);
      expect(store.view().groups?.[0]).toMatchObject({ checkpointId: before.checkpointId, view: before.view });
      expect(state(store)?.restoreProgress).toMatchObject({ phase: 'verifying_objects', verifiedObjectBytes: expected.length,
        failure: { effect: 'unknown' } });
      expect(state(store)?.restoreIntent?.verified).toBeUndefined();
      expect(state(store)?.fence).toMatchObject({ kind: 'restore' });
      await waitForReleasedWriters(provider, branch);
    } finally { await provider.close(); }
  }), 12_000);

live('restore without install attestation does not reissue or accept a seed with unproved origin', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'missing-seed-identity-proof');
    seedPublishedInput(store, owner.lease);
    const provider = await owner.ensureProvider();
    const install = provider.installRestoreView!.bind(provider);
    let installs = 0;
    provider.installRestoreView = async (...args) => { installs++; await install(...args); return undefined; };
    provider.switchView = async () => { throw new Error('Restore retried installation after the proof was unavailable'); };
    try {
      const refused = await rejectedOperation(recoverGroup(store, provider, branch));
      expect(refused).toMatchObject({ code: 'AUDIT_UNKNOWN' });
      expect(refused.message).toMatch(/identity evidence/i);
      expect(installs).toBe(1);
      const live = (await provider.status()).views[branch]!;
      expect(live.seq).toBe(1);
      expect(readFileSync(join(live.cwd, tracked), 'utf8')).toBe(publishedText);
      expect(state(store)?.checkpoint).toBeUndefined();
      expect(state(store)?.restoreIntent?.verified).toBeUndefined();
      expect(state(store)?.fence).toMatchObject({ kind: 'restore' });
    } finally { await provider.close(); }
  }), 12_000);

live('reopen without attestation refuses a resurrected checkpoint tombstone', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'mounted-tombstone-proof');
    seedPublishedInput(store, owner.lease, null);
    await recoverGroup(store, await owner.ensureProvider(), branch);
    await owner.drain(context());
    const before = state(store)!.checkpoint!;
    const lease = store.claimCoordinator('mounted-tombstone-reopen');
    const provider = await new WorkspaceOwner(store, root, lease, 'RecoveryLead', 'Main').ensureProvider();
    const open = provider.openView.bind(provider);
    provider.openView = async (...args) => {
      const { cwd, rootIdentity, proof } = await open(...args);
      await provider.releaseRestoreView!(proof!);
      return { cwd, rootIdentity };
    };
    let target: string | undefined;
    let removed = false;
    try {
      const refused = await rejectedOperation(recoverGroup(store, provider, branch, { progress(stage) {
        if (stage !== 'verifying_content' || target) return;
        target = join(state(store)!.restoreProgress!.native!.cwd, tracked);
        removed = !lstatSync(target, { throwIfNoEntry: false });
        writeFileSync(target, originalText);
      } }));
      expect(removed).toBe(true);
      expect(refused.message).toMatch(/mounted view contains the unexpected path tracked\.txt/);
      expect(readFileSync(target!, 'utf8')).toBe(originalText);
      expect(state(store)?.restoreProgress).toMatchObject({ phase: 'verifying_content', failure: { effect: 'unknown' } });
      expect(state(store)?.checkpoint).toEqual(before);
      expect(state(store)?.fence).toMatchObject({ kind: 'restore' });
      await waitForReleasedWriters(provider, branch);
    } finally { await provider.close(); }
  }), 12_000);

live('cancellation after native installation leaves the exact effect protected', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'cancel-mount-verification');
    seedPublishedInput(store, owner.lease);
    const provider = await owner.ensureProvider();
    const cancel = new AbortController();
    const reason = new Error('Fixture cancelled after native installation but before candidate verification');
    try {
      const refused = await rejectedOperation(recoverGroup(store, provider, branch, { signal: cancel.signal, progress(stage) {
        if (stage === 'verifying_mapping' && state(store)?.restoreProgress?.installed?.seq === 1) cancel.abort(reason);
      } }));
      expect(refused).toBe(reason);
      const ledger = state(store);
      expect(ledger?.restoreProgress).toMatchObject({ phase: 'verifying_mapping', installed: { seq: 1 }, failure: { effect: 'unknown' } });
      expect(ledger?.restoreIntent?.verified).toBeUndefined();
      expect(ledger?.checkpoint).toBeUndefined();
      expect(ledger?.fence).toMatchObject({ kind: 'restore' });
      expect((await provider.status()).views[branch]).toMatchObject({ seq: 1, proof: { checkpointId: ledger?.restoreProgress?.installed?.id } });
      expect(readFileSync(join(root, tracked), 'utf8')).toBe(originalText);
    } finally { await provider.close(); }
  }), 12_000);

live('cancellation during fallback content streaming retains the issued reopen fence', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'cancel-fallback-byte-verification');
    const large = Buffer.alloc(4 * 1024 * 1024 + 64 * 1024, 0x61);
    seedPublishedInput(store, owner.lease, large);
    await recoverGroup(store, await owner.ensureProvider(), branch);
    await owner.drain(context());
    const before = state(store)!.checkpoint!;
    const lease = store.claimCoordinator('cancel-fallback-byte-reopen');
    const provider = await new WorkspaceOwner(store, root, lease, 'RecoveryLead', 'Main').ensureProvider();
    const open = provider.openView.bind(provider);
    provider.openView = async (...args) => {
      const { cwd, rootIdentity } = await open(...args);
      return { cwd, rootIdentity };
    };
    const cancel = new AbortController();
    const reason = new Error('Fixture cancelled during streamed mounted fallback');
    try {
      const refused = await rejectedOperation(recoverGroup(store, provider, branch, { signal: cancel.signal, progress(stage) {
        if (stage === 'verifying_content' && (state(store)?.restoreProgress?.verifiedPathBytes ?? 0) >= 4 * 1024 * 1024) {
          cancel.abort(reason);
        }
      } }));
      expect(refused).toBe(reason);
      const ledger = state(store);
      expect(ledger?.restoreProgress).toMatchObject({ phase: 'verifying_content', verifiedObjects: 1,
        verifiedObjectBytes: large.length, failure: { effect: 'unknown' } });
      expect(ledger?.restoreProgress?.verifiedPathBytes).toBeGreaterThanOrEqual(4 * 1024 * 1024);
      expect(ledger?.restoreIntent?.verified).toBeUndefined();
      expect(ledger?.checkpoint).toEqual(before);
      expect(ledger?.fence).toMatchObject({ kind: 'restore' });
      expect((await provider.status()).views[branch]).toMatchObject({ seq: before.seq, generation: before.generation + 1 });
      expect(readFileSync(join(root, tracked), 'utf8')).toBe(originalText);
    } finally { await provider.close(); }
  }), 12_000);

live.each(['advanced', 'durable manifest'] as const)('restore does not confirm an attestation superseded by %s', scenario =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'mapping-final-race');
    seedPublishedInput(store, owner.lease);
    const provider = await owner.ensureProvider();
    const status = provider.status.bind(provider);
    const switchView = provider.switchView!.bind(provider);
    let confirming = false;
    let intervened = false;
    let damagedManifest: { path: string; original: Buffer } | undefined;
    provider.status = async () => {
      if (confirming && !intervened) {
        intervened = true;
        const view = (await status()).views[branch]!;
        if (scenario === 'advanced') {
          await provider.releaseRestoreView!(view.proof!);
          await switchView(branch, view.generation, view.seq, []);
        } else {
          const path = join(root, '.omp', 'conductor', 'checkpoints', `${view.proof!.checkpointId}.checkpoint`);
          damagedManifest = { path, original: readFileSync(path) };
          writeFileSync(path, Buffer.concat([damagedManifest.original, Buffer.from([0])]));
        }
      }
      return status();
    };
    try {
      const error = await rejectedOperation(recoverGroup(store, provider, branch, {
        progress(stage) { if (stage === 'confirming') confirming = true; },
      }));
      expect(intervened).toBe(true);
      expect(error).toMatchObject({ code: 'AUDIT_UNKNOWN' });
      const current = (await status()).views[branch]!;
      if (scenario === 'durable manifest') {
        expect(error.message).toMatch(/checkpoint or receipt changed/i);
        expect(current.proof).toMatchObject({ seq: 1, checkpointId: state(store)?.restoreProgress?.pending?.id });
      } else {
        expect(current.proof).toBeUndefined();
        expect(current.seq).toBe(2);
        expect(readFileSync(join(current.cwd, tracked), 'utf8')).toBe(originalText);
      }
      expect(state(store)?.restoreProgress).toMatchObject({ phase: 'confirming', pending: { seq: 1 }, failure: { effect: 'unknown' } });
      expect(state(store)?.checkpoint).toBeUndefined();
      expect(state(store)?.fence).toMatchObject({ kind: 'restore' });
      expect(store.view().groups?.[0]?.view).toBeUndefined();
    } finally {
      if (damagedManifest) writeFileSync(damagedManifest.path, damagedManifest.original);
      await provider.close();
    }
  }), 12_000);

live.each([true, false])('lost release reply (applied=%s) requires a fresh D1 verification before readiness', applied =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'lost-d1-release');
    const replacement = Buffer.from('release fragment');
    const delta = looseDelta(root, Buffer.alloc(384 * 1024, 0x61), 128 * 1024, replacement);
    seedPublishedInput(store, owner.lease, delta.bytes);
    using catalog = new Database(join(root, '.omp', 'conductor', 'objects.db'), { readwrite: true, strict: true });
    const provider = await owner.ensureProvider();
    const status = provider.status.bind(provider);
    const release = provider.releaseRestoreView!.bind(provider);
    const install = provider.installRestoreView!.bind(provider);
    const lostStatus = new WorkspaceTransportError('Fixture lost the release status');
    let releases = 0, installs = 0, hideStatus = false;
    provider.status = () => {
      if (!hideStatus) return status();
      hideStatus = false;
      return Promise.reject(lostStatus);
    };
    provider.installRestoreView = (...args) => { installs++; return install(...args); };
    provider.releaseRestoreView = async binding => {
      if (++releases !== 1) return release(binding);
      if (applied) await release(binding);
      hideStatus = true;
      throw new WorkspaceTransportError('Fixture lost the native release reply');
    };
    const replace = (bytes: Buffer) => {
      expect(catalog.run('UPDATE content_objects SET body=? WHERE digest=? AND full_kind=1', [bytes, delta.fragment]).changes).toBe(1);
    };
    try {
      expect(await rejectedOperation(recoverGroup(store, provider, branch))).toBe(lostStatus);
      const before = state(store)?.restoreProgress?.pending;
      expect(before?.id).toBeDefined();
      expect(Boolean((await status()).views[branch]?.reservation?.released)).toBe(applied);
      replace(Buffer.alloc(replacement.length, 0x78));
      try {
        expect(await rejectedOperation(recoverGroup(store, provider, branch))).toMatchObject({ code: 'PREIMAGE_UNAVAILABLE' });
        expect(store.view().groups?.[0]?.view).toBeUndefined();
        expect(state(store)?.restoreProgress).toMatchObject({ phase: 'releasing', pending: before });
        expect(releases).toBe(1);
        expect(installs).toBe(1);
      } finally { replace(replacement); }

      const cancel = new AbortController();
      const reason = new Error('Fixture cancelled release revalidation');
      expect(await rejectedOperation(recoverGroup(store, provider, branch, {
        signal: cancel.signal, progress(stage) { if (stage === 'verifying_objects') cancel.abort(reason); },
      }))).toBe(reason);
      expect(store.view().groups?.[0]?.view).toBeUndefined();
      expect(state(store)?.restoreProgress).toMatchObject({ phase: 'releasing', pending: before, failure: { transport: true } });
      expect(releases).toBe(1);
      expect(installs).toBe(1);

      const view = await recoverGroup(store, provider, branch);
      expect(readFileSync(join(view.cwd, tracked))).toEqual(delta.bytes);
      expect(state(store)?.checkpoint).toMatchObject(before!);
      expect(releases).toBe(applied ? 1 : 2);
      expect(installs).toBe(1);
    } finally { await provider.close(); }
  }), 12_000);

live('descriptor removal after the verification Worker replies blocks authorization', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'd1-after-worker');
    const delta = looseDelta(root, Buffer.alloc(384 * 1024, 0x61), 128 * 1024, Buffer.from('staged fragment'));
    seedPublishedInput(store, owner.lease, delta.bytes);
    using catalog = new Database(join(root, '.omp', 'conductor', 'objects.db'), { readwrite: true, strict: true });
    const provider = await owner.ensureProvider();
    const status = provider.status.bind(provider);
    const release = provider.releaseRestoreView!.bind(provider);
    let removed = false, released = false;
    provider.status = async () => {
      const live = await status();
      if (!removed && state(store)?.restoreProgress?.phase === 'confirming') {
        expect(catalog.run('DELETE FROM content_deltas WHERE digest=?', [delta.object]).changes).toBe(1);
        removed = true;
      }
      return live;
    };
    provider.releaseRestoreView = (...args) => { released = true; return release(...args); };
    try {
      expect(await rejectedOperation(recoverGroup(store, provider, branch))).toMatchObject({ code: 'PREIMAGE_UNAVAILABLE' });
      expect(removed).toBe(true);
      expect(released).toBe(false);
      expect(state(store)?.restoreIntent?.authorized).toBeUndefined();
      expect(store.view().groups?.[0]?.view).toBeUndefined();
    } finally { await provider.close(); }
  }), 12_000);

live('the native reservation excludes a new writer after final status and through SQLite commit', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'native-confirmation-race');
    seedPublishedInput(store, owner.lease);
    const provider = await owner.ensureProvider();
    const status = provider.status.bind(provider);
    const release = provider.releaseRestoreView!.bind(provider);
    const mutate = store.mutate.bind(store);
    let afterStatus: { cwd: string; proof: WorkspaceMappingProof } | undefined;
    let attempted = false;
    let blocked: unknown;
    let blockedAfterCommit: unknown;
    let releases = 0;
    let hideReleasedStatus = false;
    const lostStatus = new WorkspaceTransportError('Fixture lost the first released status reply');
    function tryWriter(cwd: string) {
      try { closeSync(openSync(join(cwd, tracked), 'r+')); }
      catch (error) { return error; }
    }
    provider.status = async () => {
      if (hideReleasedStatus) {
        hideReleasedStatus = false;
        throw lostStatus;
      }
      const current = await status();
      if (!afterStatus && state(store)?.restoreProgress?.phase === 'confirming') {
        const view = current.views[branch]!;
        expect(view.writableHandles).toBe(0);
        expect(view.reservation).toEqual({ token: view.proof!.token });
        expect(await rejectedOperation(release({ ...view.proof!, token: crypto.randomUUID() })))
          .toMatchObject({ code: 'STALE' });
        expect(await rejectedOperation(provider.switchView!(branch, view.generation, view.seq, [])))
          .toMatchObject({ code: 'STALE_GENERATION' });
        afterStatus = { cwd: view.cwd, proof: view.proof! };
      }
      return current;
    };
    store.mutate = (callback, lease) => mutate((board, db) => {
      if (afterStatus && !attempted && readLedger(board, db, branch)?.state.restoreProgress?.phase === 'confirming') {
        attempted = true;
        blocked = tryWriter(afterStatus.cwd);
      }
      return callback(board, db);
    }, lease);
    provider.releaseRestoreView = async binding => {
      releases++;
      expect(state(store)?.restoreProgress?.phase).toBe('releasing');
      expect(store.view().groups?.[0]?.view).toBeUndefined();
      blockedAfterCommit = tryWriter(afterStatus!.cwd);
      await release(binding);
      hideReleasedStatus = true;
      throw new WorkspaceTransportError('Fixture lost the native release reply');
    };
    try {
      expect(await rejectedOperation(recoverGroup(store, provider, branch))).toBe(lostStatus);
      expect(state(store)?.restoreProgress).toMatchObject({ phase: 'releasing', failure: { effect: 'unknown' } });
      expect(state(store)?.fence).toMatchObject({ kind: 'restore' });
      expect(store.view().groups?.[0]?.view).toBeUndefined();
      const mounted = await recoverGroup(store, provider, branch);
      expect(releases).toBe(1);
      expect(attempted).toBe(true);
      expect(blocked).toBeInstanceOf(Error);
      expect(blockedAfterCommit).toBeInstanceOf(Error);
      const proof = afterStatus!.proof;
      const live = (await status()).views[branch]!;
      expect(live.reservation).toEqual({ token: proof.token, released: { seq: proof.seq, checkpointId: proof.checkpointId } });
      expect(state(store)?.checkpoint).toMatchObject({ id: proof.checkpointId, seq: proof.seq });
      expect(state(store)?.fence).toBeUndefined();
      const path = join(mounted.cwd, tracked);
      writeFileSync(path, 'new writer after confirmation');
      await waitForReleasedWriters(provider, branch);
      expect(readFileSync(path, 'utf8')).toBe('new writer after confirmation');
      expect(readFileSync(join(root, tracked), 'utf8')).toBe(originalText);
    } finally {
      store.mutate = mutate;
      await provider.close();
    }
  }), 12_000);

live('a proof from the previous mounted generation cannot confirm a current reopen', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'old-mapping-proof');
    const previous = await owner.ensureProvider();
    const originalOpen = previous.openView.bind(previous);
    let originalProof: WorkspaceMappingProof | undefined;
    previous.openView = async (...args) => {
      const result = await originalOpen(...args);
      originalProof = result.proof;
      return result;
    };
    await recoverGroup(store, previous, branch);
    const old = originalProof!;
    await owner.drain(context());
    const lease = store.claimCoordinator('new-mapping-proof');
    const provider = await new WorkspaceOwner(store, root, lease, 'RecoveryLead', 'Main').ensureProvider();
    const open = provider.openView.bind(provider);
    provider.openView = async (...args) => ({ ...await open(...args), proof: old });
    try {
      const before = state(store)?.checkpoint;
      const error = await rejectedOperation(recoverGroup(store, provider, branch));
      expect(error).toMatchObject({ code: 'AUDIT_UNKNOWN' });
      const status = (await provider.status()).views[branch]!;
      expect(status.proof).toMatchObject({ generation: old.generation + 1, checkpointId: old.checkpointId });
      expect(status.proof?.instance).not.toBe(old.instance);
      expect(state(store)?.checkpoint).toEqual(before);
      expect(state(store)?.restoreIntent?.verified).toBeUndefined();
      expect(state(store)?.fence).toMatchObject({ kind: 'restore' });
    } finally { await provider.close(); }
  }), 12_000);

live.each(['installed', 'installed-loose'] as const)('%s stopped restore refuses corrupted bytes without retiring the original lease or tail', scenario =>
  stoppedFixture(scenario, async (root, recovery, output) => {
    const { native, bytes } = JSON.parse(output);
    const expected = Buffer.from(bytes, 'utf8');
    const oid = digest(expected);
    const control = join(root, '.omp', 'conductor');
    const path = join(control, 'objects', oid);
    using catalog = new Database(join(control, 'objects.db'), { readwrite: true, strict: true });
    const kind = scenario === 'installed' ? 1 : 0;
    expect(catalog.query('SELECT full_kind AS kind,size FROM content_objects WHERE digest=?').get(oid)).toEqual({ kind, size: expected.length });
    expect(readContent(root, oid, expected.length)).toEqual(expected);
    const before = recovery.view();
    const tail = readFileSync(tailPath(root));
    const fence = state(recovery)?.fence;
    const replace = (body: Buffer) => {
      if (kind === 1) expect(catalog.run('UPDATE content_objects SET body=? WHERE digest=? AND full_kind=1', [body, oid]).changes).toBe(1);
      else writeFileSync(path, body);
    };
    replace(Buffer.alloc(expected.length, 0x78));
    try {
      const refused = await rejectedOperation(reconcileWorkspace(recovery));
      expect(refused.message).toMatch(/Cannot verify the durable preimage for tracked\.txt/);
      expect(recovery.view().workspace).toMatchObject({ runEpoch: before.workspace?.runEpoch, coordinator: before.workspace?.coordinator });
      expect(recovery.view().groups?.[0]?.checkpointId).toBeUndefined();
      expect(state(recovery)?.fence).toEqual(fence);
      expect(readFileSync(tailPath(root))).toEqual(tail);
    } finally { replace(expected); }
    expect(await reconcileWorkspace(recovery)).toMatchObject({ state: 'rotated' });
    expect(recovery.view().groups?.[0]?.checkpointId).toBe(native.id);
  }), 12_000);

live('stopped branch import leaves the original epoch and checkpoint intact on D1 corruption', () =>
  stoppedFixture('delta-draft', async (root, recovery, output) => {
    const { id, object, size, fragment } = JSON.parse(output);
    const original = recovery.view();
    const checkpoint = state(recovery)?.checkpoint?.id;
    const tail = readFileSync(tailPath(root));
    expect(id).not.toBe(checkpoint);
    using catalog = new Database(join(root, '.omp', 'conductor', 'objects.db'), { readwrite: true, strict: true });
    const body = Buffer.from('stopped fragment');
    const replace = (bytes: Buffer) => {
      expect(catalog.run('UPDATE content_objects SET body=? WHERE digest=? AND full_kind=1', [bytes, fragment]).changes).toBe(1);
    };
    replace(Buffer.alloc(body.length, 0x78));
    try {
      expect(await rejectedOperation(reconcileWorkspace(recovery))).toMatchObject({
        code: 'PREIMAGE_UNAVAILABLE', message: expect.stringContaining(tracked),
      });
      expect(recovery.view().workspace).toMatchObject({ runEpoch: original.workspace?.runEpoch, coordinator: original.workspace?.coordinator });
      expect(state(recovery)?.checkpoint?.id).toBe(checkpoint);
      expect(readFileSync(tailPath(root))).toEqual(tail);
    } finally { replace(body); }
    expect(await reconcileWorkspace(recovery)).toMatchObject({ state: 'rotated' });
    expect(state(recovery)?.checkpoint).toMatchObject({ id, changes: [{ path: tracked, object, size }] });
    expect(digest(readContent(root, object, size))).toBe(object);
  }), 12_000);

const formatTenLauncher = process.env.OMP_CONDUCTOR_FORMAT10_LAUNCHER;
test.skipIf(!nativeAvailable || !formatTenLauncher)('stopped format-10 restore retains a recreated directory identity', async () => {
  const installed = installedPriorPackage(formatTenLauncher!, 10);
  const module = (path: string) => JSON.stringify(installed(path));
  const root = mkdtempSync(join(tmpdir(), 'omp-format-ten-restore-'));
  try {
    initialize(root);
    mkdirSync(join(root, 'pkg'));
    writeFileSync(join(root, 'pkg', 'member.txt'), originalText);
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { prepareBaseline } from ${module('src/baseline/baseline.ts')};
      import { WorkspaceOwner } from ${module('src/host/dispatch.ts')};
      import { createPlanGroup } from ${module('src/planning/plan.ts')};
      import { currentGoalFormat } from ${module('src/storage/control-db.ts')};
      import { openWorkspaceStore } from ${module('src/storage/workspace-store.ts')};
      import { advanceBranch, insertRevision, prepareRevision, revisionTree } from ${module('src/workspace/branch-state.ts')};
      import { ledger, recoverGroup } from ${module('src/workspace/checkpoints.ts')};
      import { WorkspaceTransportError } from ${module('src/workspace/workspace.ts')};
      import { waitForReleasedWriters } from ${JSON.stringify(import.meta.resolve('./p2-recovery-fixture.ts'))};
      if (currentGoalFormat !== 10) throw new Error('Use an installed format-10 package.');
      const root = ${JSON.stringify(root)}, branch = ${JSON.stringify(branch)};
      const store = openWorkspaceStore(root, 'local');
      try {
        store.start('Recover a recreated directory in a stopped format-10 installation.');
        const lease = store.claimCoordinator('format-ten-stopped-restore');
        const baseline = prepareBaseline(root);
        store.setBaseline(baseline, lease);
        store.mutate(board => { createPlanGroup(board, branch).state = 'active'; }, lease);
        const provider = await new WorkspaceOwner(store, root, lease, 'RecoveryLead', 'Main').ensureProvider();
        try {
          // Allocate real native identities without changing the branch that will be restored.
          const scratch = await provider.openView('fixture-allocator', 1);
          mkdirSync(join(scratch.cwd, 'allocated'));
          writeFileSync(join(scratch.cwd, 'allocated', 'member.txt'), ${JSON.stringify(originalText)});
          await waitForReleasedWriters(provider, 'fixture-allocator');
          const ids = await provider.inspect('fixture-allocator', ['allocated', 'allocated/member.txt']);
          ledger(store, branch, tx => {
            const base = revisionTree(tx.db, baseline, baseline.tree, lease.goalId);
            const paths = ['pkg', 'pkg/member.txt'];
            if (paths.some(path => !base.has(path) || base.get(path).fileId)) throw new Error('Expected unbound baseline entries.');
            const removed = new Map(base);
            paths.forEach(path => removed.delete(path));
            const write = (revision, tree, parent, before) => insertRevision(tx.db,
              prepareRevision(baseline, revision, tree, { goalId: lease.goalId, parent, before, source: { kind: 'fixture', id: revision } }));
            write('retired-directory', removed, baseline.tree, base);
            const recreated = new Map(removed);
            paths.forEach((path, i) => recreated.set(path, { ...base.get(path), fileId: ids[i].fileId }));
            write('recreated-directory', recreated, 'retired-directory', removed);
            advanceBranch(tx, 'recreated-directory', undefined, [], []);
          }, lease);
          const capture = provider.capture.bind(provider);
          const install = provider.switchView.bind(provider);
          const lost = new WorkspaceTransportError('Fixture lost the final recapture reply');
          let native;
          provider.switchView = async (...args) => {
            native = await install(...args);
            return native;
          };
          provider.capture = group => {
            if (native) throw lost;
            return capture(group);
          };
          try {
            await recoverGroup(store, provider, branch);
            throw new Error('The installed checkpoint was unexpectedly settled.');
          } catch (error) {
            if (error !== lost) throw error;
          }
          console.log(JSON.stringify({ id: native.id, fileId: ids[0].fileId }));
        } finally { await provider.close(); }
      } finally { store.close(); }
    `], { stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(12_000), windowsHide: true });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(`Format-10 restore fixture exited ${code}: ${stderr}`);
    const expected = JSON.parse(stdout);
    const recovery = openWorkspaceStore(root);
    try {
      expect(recovery.read((_board, db) => latestControlGoal(db).get()?.format)).toBe(firstVersionGraphFormat);
      expect(await reconcileWorkspace(recovery)).toMatchObject({ state: 'rotated' });
      const checkpoint = state(recovery)?.checkpoint;
      expect(checkpoint?.id).toBe(expected.id);
      expect(checkpoint?.changes.find(entry => entry.path === 'pkg')?.fileId).toBe(expected.fileId);
    } finally { recovery.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 25_000);

live('recovery settles the exact interrupted directory installation and reopens its checkpoint once', () =>
  stoppedFixture('installed', async (root, recovery, output) => {
      const { native, bytes } = JSON.parse(output);
      const before = recovery.view();
      const baseline = recovery.baseline();
      const index = readFileSync(baseline.repository.indexPath);
      expect(bytes).toBe(publishedText);
      expect(native).toMatchObject({ id: expect.stringMatching(/^[a-f0-9]{64}$/), seq: 1 });
      expect(before.groups?.[0]).toMatchObject({ head: publishedRevision, workRev: 1 });
      expect(before.groups?.[0]?.checkpointId).toBeUndefined();
      expect(state(recovery)?.restoreProgress).toMatchObject({ phase: 'confirming', installed: native });
      expect(epochRecoveryStatus(recovery)?.branches[0]?.tail).toMatchObject({ ...native, dirty: false });

      expect(await reconcileWorkspace(recovery)).toMatchObject({ state: 'rotated' });
      expect(recovery.view().groups?.[0]).toMatchObject({ head: publishedRevision, workRev: 1, checkpointId: native.id });
      expect(await reconcileWorkspace(recovery)).toMatchObject({ state: 'not_needed' });
      const next = recovery.claimCoordinator('successor');
      const owner = new WorkspaceOwner(recovery, root, next, 'RecoveryLead', 'Main');
      const provider = await owner.ensureProvider();
      const mutate = recovery.mutate.bind(recovery);
      let replyLost = false;
      recovery.mutate = (callback, lease) => {
        const result = mutate(callback, lease);
        const progress = state(recovery)?.restoreProgress;
        if (!replyLost && progress?.phase === 'confirmed' && progress.epoch === next.runEpoch) {
          replyLost = true;
          throw new Error('Fixture lost the SQLite confirmation reply');
        }
        return result;
      };
      try {
        const mounted = await recoverGroup(recovery, provider, branch);
        expect(replyLost).toBe(true);
        expect(await recoverGroup(recovery, provider, branch)).toEqual(mounted);
        const confirmed = state(recovery)!;
        expect(confirmed.checkpoint).toMatchObject({ ...native, epoch: next.runEpoch, generation: 2 });
        expect(confirmed.restoreProgress).toMatchObject({ phase: 'confirmed', installed: native });
        expect(confirmed.fence).toBeUndefined();
        expect((await provider.status()).views[branch]).toMatchObject({ seq: native.seq, generation: 2, rootIdentity: mounted.rootIdentity });
        expect(readFileSync(join(mounted.cwd, tracked), 'utf8')).toBe(publishedText);
        expect(readFileSync(join(root, tracked), 'utf8')).toBe(originalText);
        expect(baseline.head).toBe(git(root, ['rev-parse', 'HEAD']).text());
        expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
      } finally {
        recovery.mutate = mutate;
        await provider.close();
      }
    }), 12_000);

live('recovery retains the original lease when native installation no longer matches the reserved work revision', () =>
  stoppedFixture('superseded', async (root, recovery, output) => {
      const { native, bytes } = JSON.parse(output);
      const before = recovery.view();
      expect(bytes).toBe(publishedText);
      expect(before.groups?.[0]).toMatchObject({ head: publishedRevision, workRev: 2 });
      expect(before.groups?.[0]?.checkpointId).toBeUndefined();
      const ledger = state(recovery)!;
      expect(ledger.restoreProgress).toMatchObject({ workRev: 1, installed: native });
      const token = ledger.fence!.token;
      const report = epochRecoveryStatus(recovery)!;
      expect(report.branches[0]?.tail).toMatchObject({ ...native, dirty: false });
      expect(JSON.stringify(report)).not.toContain(token);
      expect(report.discardApproval).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(publicRecoveryStatus(report))).not.toContain(report.discardApproval!);
      const beforeStatus = recovery.read((_board, db) => latestControlGoal(db).get());
      const { notices, confirmations } = await recoveryCommand(recovery, root);
      expect(confirmations).toEqual([]);
      expect(notices).toEqual([{ kind: 'info', text: expect.stringMatching(/team.*confirming/i) }]);
      expect(notices[0]!.text).toContain(native.id);
      expect(notices[0]!.text).toContain(`/reconcile discard ${report.discardApproval}`);
      expect(notices[0]!.text).not.toContain(token);
      const discard = await recoveryCommand(recovery, root, `discard ${report.discardApproval}`);
      expect(discard.confirmations).toEqual([expect.objectContaining({ scope: expect.stringContaining(report.discardApproval!) })]);
      expect(discard.confirmations[0]!.scope).not.toContain(token);
      expect(epochRecoveryStatus(recovery)?.discardApproval).toBe(report.discardApproval);
      expect(recovery.read((_board, db) => latestControlGoal(db).get())).toEqual(beforeStatus);
      expect(state(recovery)?.fence?.token).toBe(token);
      expect((await rejectedOperation(reconcileWorkspace(recovery))).message).toMatch(/UNCONFIRMED_TAIL|RECOVERY_REQUIRED/);
      expect(recovery.view().groups).toEqual(before.groups);
      expect(recovery.view().workspace).toMatchObject({
        runEpoch: before.workspace?.runEpoch, coordinator: before.workspace?.coordinator,
      });
      expect(state(recovery)?.fence).toMatchObject({ kind: 'restore' });
      expect(readFileSync(join(root, tracked), 'utf8')).toBe(originalText);

      type Tool = { execute(...args: unknown[]): Promise<{ details: unknown }> };
      let tool: Tool;
      const registerTool = registerRecoveryCommands({
        zod, registerCommand() {}, registerTool(value: Tool) { tool = value; },
      } as unknown as ExtensionAPI, () => recovery);
      registerTool();
      const confirmationsSeen: string[] = [];
      const run = async (args: object, allow = false) => (await tool.execute('test', { teamName: 'RecoveryLead', ...args }, undefined, undefined, {
        cwd: root, hasUI: true, ui: { confirm(_title: string, scope: string) { confirmationsSeen.push(scope); return allow; } },
      })).details;
      const decision = { action: 'discard', digest: report.discardApproval };
      expect(await run({})).toMatchObject({ state: 'blocked', discardApproval: decision.digest, discardScopes: report.discardScopes });
      expect(await run({ action: 'discard', digest: '0'.repeat(64) }, true)).toMatchObject({ state: 'blocked' });
      expect(confirmationsSeen).toEqual([]);
      expect(await run(decision)).toMatchObject({ state: 'not_confirmed' });
      expect(confirmationsSeen[0]).toContain(decision.digest!);
      expect(confirmationsSeen[0]).not.toContain(token);
      expect(recovery.view().workspace?.runEpoch).toBe(before.workspace!.runEpoch);
      expect(await run(decision, true)).toMatchObject({ state: 'rotated', recovery: { state: 'ready_to_resume' } });
      const rotated = recovery.view().workspace!;
      expect(rotated.coordinator).toBeUndefined();
      expect(rotated.runEpoch).toBe(before.workspace!.runEpoch + 1);
      expect(rotated.epochDiscards?.[branch]).toMatchObject({
        epoch: before.workspace?.runEpoch, tail: report.branches[0]?.tail?.fingerprint,
      });
      const resumed = openWorkspaceStore(root, rotated.goalId);
      try {
        expect(await reconcileWorkspace(resumed)).toMatchObject({ state: 'not_needed' });
        expect(resumed.view().workspace).toEqual(rotated);
        expect(state(resumed)?.fence?.token).toBe(token);
        const nativePath = tailPath(root);
        const installed = readFileSync(nativePath);
        try {
          writeFileSync(nativePath, readFileSync(earlierTailPath(root)));
          expect((await rejectedOperation(reconcileWorkspace(resumed))).message).toMatch(/RECOVERY_REQUIRED/);
          expect(resumed.view().workspace).toEqual(rotated);
          expect(state(resumed)?.fence?.token).toBe(token);
        } finally { writeFileSync(nativePath, installed); }
      } finally { resumed.close(); }
  }), 12_000);

live('a lost install reply never authorizes a repeat switch or stopped confirmation', () =>
  stoppedFixture('installed-unknown', async (root, recovery, output) => {
    const { native, bytes } = JSON.parse(output);
    const before = recovery.view();
    expect(bytes).toBe(publishedText);
    expect(state(recovery)?.restoreProgress).toMatchObject({
      phase: 'installing', failure: { code: 'PROVIDER_LOST', effect: 'unknown', transport: true },
    });
    expect(state(recovery)?.restoreIntent?.verified).toBeUndefined();
    expect(epochRecoveryStatus(recovery)?.branches[0]?.tail).toMatchObject({ ...native, dirty: false });
    const tail = readFileSync(tailPath(root));
    expect((await rejectedOperation(reconcileWorkspace(recovery))).message).toMatch(/UNCONFIRMED_TAIL|RECOVERY_REQUIRED/);
    expect(readFileSync(tailPath(root))).toEqual(tail);
    expect(recovery.view().groups).toEqual(before.groups);
    expect(recovery.view().workspace).toMatchObject({ coordinator: before.workspace?.coordinator, runEpoch: before.workspace?.runEpoch });
    expect(state(recovery)?.fence).toMatchObject({ kind: 'restore' });
  }), 12_000);

live('a contradictory native root error cannot authorize stopped replay of the installed checkpoint', () =>
  stoppedFixture('root-mismatch', async (root, recovery, output) => {
    const { native, bytes } = JSON.parse(output);
    const before = recovery.view();
    expect(bytes).toBe(publishedText);
    expect(before.groups?.[0]?.checkpointId).toBeUndefined();
    const ledger = state(recovery)!;
    expect(ledger.restoreProgress).toMatchObject({
      phase: 'confirming', pending: native, failure: { code: 'PROVIDER_LOST', effect: 'unknown' },
    });
    const report = epochRecoveryStatus(recovery)!;
    expect(report.branches[0]?.tail).toMatchObject({ ...native, dirty: false });
    expect(report.discardApproval).toMatch(/^[a-f0-9]{64}$/);
    expect((await rejectedOperation(reconcileWorkspace(recovery))).message).toMatch(/UNCONFIRMED_TAIL|RECOVERY_REQUIRED/);
    expect(recovery.view().groups).toEqual(before.groups);
    expect(recovery.view().workspace).toMatchObject({
      coordinator: before.workspace?.coordinator, runEpoch: before.workspace?.runEpoch,
    });
    expect(state(recovery)?.fence?.token).toBe(ledger.fence!.token);
    expect(readFileSync(join(root, tracked), 'utf8')).toBe(originalText);
  }), 12_000);

live('reconcile retains protection for a missing restore source even when the native tail never moved', () =>
  stoppedFixture('missing-source', async (root, recovery, output) => {
    const { checkpointId } = JSON.parse(output);
    const before = recovery.view();
    expect(before.groups?.[0]?.checkpointId).toBe(checkpointId);
    expect(state(recovery)?.restoreProgress).toMatchObject({ phase: 'opening', previous: { id: checkpointId } });
    expect(readFileSync(tailPath(root))).toEqual(readFileSync(earlierTailPath(root)));
    const token = state(recovery)?.fence?.token;
    expect(token).toEqual(expect.any(String));

    const missing = /restore source for team.*missing.*manifest/i;
    expect(epochRecoveryStatus(recovery)?.restorationBlockers).toEqual(expect.arrayContaining([expect.stringMatching(missing)]));
    expect((await rejectedOperation(reconcileWorkspace(recovery))).message)
      .toMatch(/RECOVERY_REQUIRED[\s\S]*restore source for team[\s\S]*(missing|manifest)/i);
    expect(recovery.view().groups).toEqual(before.groups);
    expect(recovery.view().workspace).toMatchObject({
      coordinator: before.workspace?.coordinator, runEpoch: before.workspace?.runEpoch,
    });
    expect(state(recovery)?.fence?.token).toBe(token);
  }), 12_000);

live('discard status and confirmation identify known paths and unknown scope without exposing fence tokens', () =>
  stoppedFixture('scoped-discard', async (root, recovery, output) => {
    const { token } = JSON.parse(output);
    const report = epochRecoveryStatus(recovery)!;
    expect(report.discardApproval).toMatch(/^[a-f0-9]{64}$/);
    const { notices } = await recoveryCommand(recovery, root);
    const { confirmations } = await recoveryCommand(recovery, root, `discard ${report.discardApproval}`);
    expect(notices).toHaveLength(1);
    expect(confirmations).toHaveLength(1);
    for (const text of [notices[0]!.text, confirmations[0]!.scope]) {
      for (const fact of ['unattributed-first.txt', 'unattributed-second.txt', 'scoped-writer', 'scoped-operation.txt', 'unknown-writer']) {
        expect(text).toContain(fact);
      }
      expect(text).toMatch(/(?:scope|范围)[^\n]*(?:unknown|未知)|(?:unknown|未知)[^\n]*(?:scope|范围)/i);
      expect(text).toContain(report.branches[0]!.head);
      expect(text).toContain(`工作版本 ${report.branches[0]!.workRev}`);
      expect(text).not.toContain(token);
    }
    expect(JSON.stringify(publicRecoveryStatus(report))).not.toMatch(/unattributed-first\.txt|scoped-operation\.txt/);
    expect(epochRecoveryStatus(recovery)?.discardApproval).toBe(report.discardApproval);

    // Replace only the stopped operation's recorded scope in this disposable fixture.
    using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { strict: true });
    db.run(`UPDATE workspace_proof_calls SET payload=json_set(payload,'$.paths',json(?))
      WHERE goal_id=? AND group_id=? AND call_id=?`, ['["revised-scope.txt"]', report.goalId, branch, 'scoped-writer']);
    const replacement = epochRecoveryStatus(recovery)!;
    expect(replacement.discardApproval).toMatch(/^[a-f0-9]{64}$/);
    expect(replacement.discardApproval).not.toBe(report.discardApproval);
    expect((await recoveryCommand(recovery, root)).notices[0]!.text).toContain('revised-scope.txt');
    expect((await rejectedOperation(reconcileWorkspace(recovery, { kind: 'discard', digest: report.discardApproval! }))).message)
      .toMatch(/exact discard digest/);
    expect(recovery.view().workspace?.runEpoch).toBe(report.runEpoch);
    expect(state(recovery)?.fence?.token).toBe(token);
  }), 12_000);

live('cleanup retains the mounted lease for an open writer, then releases it after verified teardown', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'live');
    const provider = await owner.ensureProvider();
    const mounted = await recoverGroup(store, provider, branch);
    const registration = store.view().workspace!.provider!;
    let fd: number | undefined;
    try {
      fd = openSync(join(mounted.cwd, tracked), 'r+');
      const handles = (await provider.status()).views[branch]!.writableHandles;
      expect(handles).toBeGreaterThan(0);
      const drainError = await rejectedOperation(owner.drain(context()));
      expect(drainError.message).toMatch(/writable handles/i);
      expect(drainError.message).toContain(`${branch}: ${handles}`);
      expect(store.view().workspace).toMatchObject({
        runEpoch: owner.lease.runEpoch, coordinator: { session: owner.lease.session }, provider: registration,
        cleanupProgress: { stage: 'blocked', blockers: expect.arrayContaining([expect.objectContaining({
          resource: 'writable-handles', reason: expect.stringContaining(`${branch}: ${handles}`), next: expect.any(String),
        })]) },
      });
      expect(processStopped(registration.pid!, registration.identity!)).toBe(false);
      closeSync(fd);
      fd = undefined;
      await waitForReleasedWriters(provider, branch);
      await owner.drain(context());
      expect(processStopped(registration.pid!, registration.identity!)).toBe(true);
      const after = store.view().workspace!;
      expect(after.provider).toBeUndefined();
      expect(after.coordinator).toBeUndefined();
      expect(after.cleanupProgress).toMatchObject({ stage: 'released', blockers: [] });
      expect(store.claimCoordinator('next').runEpoch).toBe(owner.lease.runEpoch + 1);
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (!processStopped(registration.pid!, registration.identity!)) {
        await waitForReleasedWriters(provider, branch);
        await provider.close();
      }
    }
  }), 12_000);

live('cleanup still closes and retires its provider after an independent observer teardown error', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'live');
    const provider = await owner.ensureProvider();
    const registration = store.view().workspace!.provider!;
    const watchSignals = store.watchSignals.bind(store);
    store.watchSignals = notify => {
      const unsubscribe = watchSignals(notify);
      return () => {
        unsubscribe();
        throw new Error('Fixture observer cleanup failed');
      };
    };
    try {
      const ctx = context();
      owner.observe(ctx);
      expect((await rejectedOperation(owner.drain(ctx))).message).toMatch(/supervision subscription could not be removed/i);
      expect(processStopped(registration.pid!, registration.identity!)).toBe(true);
      const after = store.view().workspace!;
      expect(after.provider).toBeUndefined();
      expect(after.coordinator).toBeUndefined();
      expect(after.cleanupProgress).toMatchObject({
        stage: 'blocked', completed: expect.arrayContaining(['released']),
        blockers: [expect.objectContaining({
          resource: 'supervision-listeners', reason: expect.stringMatching(/subscription could not be removed/i),
        })],
      });
      expect((await recoveryCommand(store, root)).notices).toEqual([{
        kind: 'info', text: expect.stringMatching(/supervision subscription could not be removed/i),
      }]);
    } finally {
      store.watchSignals = watchSignals;
      if (!processStopped(registration.pid!, registration.identity!)) await provider.close();
    }
  }), 12_000);

live('a provider close that completes after cleanup times out needs an explicit retry to release the lease', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'live');
    const provider = await owner.ensureProvider();
    const registration = store.view().workspace!.provider!;
    const nativeClose = provider.close.bind(provider);
    const release = Promise.withResolvers<void>();
    let lateClose: Promise<void> | undefined;
    provider.close = () => lateClose ??= release.promise.then(nativeClose);
    const ctx = context();
    // Bound fixture teardown if the real shutdown deadline regresses.
    const deadline = AbortSignal.timeout(5000);
    const fixtureTimeout = Promise.withResolvers<never>();
    const expire = () => fixtureTimeout.reject(new Error('Fixture deadline elapsed before cleanup reported the provider timeout'));
    deadline.addEventListener('abort', expire, { once: true });
    try {
      const failedDrain = await rejectedOperation(Promise.race([owner.drain(ctx), fixtureTimeout.promise]));
      expect(failedDrain.message).toMatch(/did not confirm a clean unmount and exit/i);
      expect(lateClose).toBeDefined();
      expect(processStopped(registration.pid!, registration.identity!)).toBe(false);
      const blocked = store.view().workspace!;
      expect(blocked).toMatchObject({
        coordinator: { session: owner.lease.session }, provider: registration,
        cleanupProgress: { stage: 'blocked', blockers: expect.arrayContaining([expect.objectContaining({ resource: 'provider' })]) },
      });

      release.resolve();
      await lateClose;
      expect(processStopped(registration.pid!, registration.identity!)).toBe(true);
      expect(store.view().workspace).toEqual(blocked);
      await owner.drain(ctx);
      expect(store.view().workspace?.provider).toBeUndefined();
      expect(store.view().workspace?.coordinator).toBeUndefined();
    } finally {
      deadline.removeEventListener('abort', expire);
      release.resolve();
      await (lateClose ?? nativeClose());
    }
  }), 12_000);

live('cleanup retains the lease if a close reply does not prove the native provider exited', () =>
  fixture(async (root, store) => {
    const owner = startOwner(store, root, 'live');
    const provider = await owner.ensureProvider();
    const registration = store.view().workspace!.provider!;
    const nativeClose = provider.close.bind(provider);
    let closeAnswered = false;
    // Only the close reply is injected; the native process remains mounted.
    provider.close = async () => { closeAnswered = true; };
    try {
      const failedDrain = await rejectedOperation(owner.drain(context()));
      expect(failedDrain.message).toMatch(/provider.*registration|provider.*exit/i);
      expect(closeAnswered).toBe(true);
      expect(processStopped(registration.pid!, registration.identity!)).toBe(false);
      expect(store.view().workspace).toMatchObject({
        coordinator: { session: owner.lease.session }, provider: registration,
        cleanupProgress: { stage: 'blocked', blockers: expect.arrayContaining([expect.objectContaining({ resource: 'lease' })]) },
      });
    } finally { await nativeClose(); }
  }), 12_000);
