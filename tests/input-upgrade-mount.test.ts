// OMP_CONDUCTOR_LIVE=1 OMP_CONDUCTOR_FORMAT7_LAUNCHER=<installed-format-7> OMP_CONDUCTOR_FORMAT9_LAUNCHER=<installed-format-9> OMP_CONDUCTOR_FORMAT10_LAUNCHER=<installed-format-10>
// bun test tests/input-upgrade-mount.test.ts
// Each scenario uses the specified installed package, not a fixture downgrade.
import { strict as assert } from 'node:assert';
import type { NonSharedBuffer } from 'node:buffer';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { currentGoalFormat, latestControlGoal } from '../src/storage/control-db.ts';
import { listContentObjects } from '../src/storage/content-objects.ts';
import { processStopped } from '../src/storage/process-identity.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { fragmentHistory, readLedger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { assertStoppedWorkspaceCheckpoint, stoppedWorkspaceTail, type Workspace } from '../src/workspace/workspace.ts';
import { posixP2, rejectedOperation, waitForReleasedWriters } from './p2-recovery-fixture.ts';
import { branch, earlierTailPath, initialize, originalText, tailPath, tracked } from './p2-restore-fixture.ts';
import { installedPriorPackage, temporaryInputProject } from './input-upgrade-fixture.ts';

const nativeAvailable = process.env.OMP_CONDUCTOR_LIVE === '1' &&
  (posixP2 || (process.platform === 'win32' && process.arch === 'x64'));
const launchers = { 7: process.env.OMP_CONDUCTOR_FORMAT7_LAUNCHER, 9: process.env.OMP_CONDUCTOR_FORMAT9_LAUNCHER,
  10: process.env.OMP_CONDUCTOR_FORMAT10_LAUNCHER };
const live = test.skipIf(!nativeAvailable || !launchers[7]);
type PriorFormat = keyof typeof launchers;
type Mode = 'local' | 'isolated';
const modes: Mode[] = ['local', 'isolated'];
const lead = 'RecoveryLead';
const writer = 'LegacyWriter';
const firstDraft = 'first-dynamic.txt';
const secondDraft = 'second-dynamic.txt';
const journal = (root: string) => join(root, '.omp', 'conductor', 'checkpoints', 'identities.next');

async function fixture(mode: Mode, run: (root: string, mode: Mode, legacy: LegacyPackage) => Promise<void>, format: PriorFormat = 7) {
  const legacy = await loadLegacy(format);
  using project = temporaryInputProject();
  const { root } = project;
  initialize(root);
  const gitBefore = repository(root);
  await run(root, mode, legacy);
  expect(repository(root)).toEqual(gitBefore);
  expect(readFileSync(join(root, tracked), 'utf8')).toBe(originalText);
  expect(existsSync(join(root, firstDraft))).toBe(false);
  expect(existsSync(join(root, secondDraft))).toBe(false);
}

type LegacyLease = { goalId: string; session: string; runEpoch: number };
type LegacyAttempt = { attemptId: string };
type LegacyGroup = { head: string; syncedRev: string; workRev: number; checkpointId?: string; state: string };
type LegacyWorkspaceState = {
  goalId: string; runEpoch: number; baselineId?: string; epochReady?: boolean; inputHistory?: unknown;
  coordinator?: unknown; coordinatorMember?: string; provider?: unknown; recovery?: unknown;
  epochDiscards?: Record<string, { tail: string; generation: number }>;
};
type LegacyBoard = { workspace?: LegacyWorkspaceState; groups?: LegacyGroup[]; executions?: unknown };
type LegacyTail = { id: string; fingerprint: string; seq: number; generation: number };
type LegacyCheckpoint = {
  id: string; operationRefs?: string[]; changes: { path: string; fileId: string; object: string | null }[];
};
type LegacyLedger = { group: LegacyGroup; state: { checkpoint?: LegacyCheckpoint } };
type LegacyFragment = { attemptId: string; files: { after?: { fileId?: string } | null }[] };

interface LegacyProvider {
  status(): Promise<{ instance: string; epoch: number; views: Record<string, { rootIdentity: string; writableHandles: number }> }>;
  inspect(group: string, paths: readonly string[]): Promise<({ fileId: string } | null)[]>;
  close(): Promise<void>;
}

interface LegacyStore {
  start(goal: string): void;
  claimCoordinator(session: string, configure: (board: LegacyBoard) => void): LegacyLease;
  releaseCoordinator(lease: LegacyLease): void;
  clearProvider(lease: LegacyLease, instance: string): void;
  setBaseline(baseline: unknown, lease: LegacyLease): void;
  mutate<T>(fn: (board: LegacyBoard) => T, lease: LegacyLease): T;
  read<T>(fn: (board: LegacyBoard, db: Database) => T): T;
  view(): LegacyBoard;
  close(): void;
}

interface LegacyContributions {
  beginOperation(store: LegacyStore, provider: LegacyProvider, attempt: LegacyAttempt, callId: string,
    paths: string[]): Promise<unknown>;
  endOperation(store: LegacyStore, provider: LegacyProvider, attempt: LegacyAttempt, callId: string,
    success: boolean): Promise<{ status: string }>;
}

interface LegacyPackage {
  source(path: string): string;
  baseline: { prepareBaseline(root: string): unknown };
  contributions: LegacyContributions;
  dispatch: { WorkspaceOwner: new (store: LegacyStore, root: string, lease: LegacyLease, member: string, parent: string) =>
    { ensureProvider(): Promise<LegacyProvider> } };
  plan: {
    createPlanGroup(board: LegacyBoard, group: string, options: { memberNames: string[] }): LegacyGroup;
    beginNativeAttempt(board: LegacyBoard, options: {
      name: string; parentSid: string; parentMember: string; role: string; callId: string; spawnKey: string;
    }): LegacyAttempt;
    startAttempt(board: LegacyBoard, claim: LegacyAttempt, cwd: string, rootIdentity: string): LegacyAttempt;
    bindAttempt(board: LegacyBoard, claim: LegacyAttempt, session: string): LegacyAttempt;
    closeAttempt(board: LegacyBoard, claim: LegacyAttempt, outcome: 'missing-handoff'): unknown;
  };
  epoch: { epochRecoveryStatus(store: LegacyStore): {
    coordinator?: { pid: number; identity?: string }; provider?: { pid?: number; identity?: string };
    discardApproval?: string; branches: { groupId: string; tail?: LegacyTail | null }[];
  } | null };
  store: { openWorkspaceStore(root: string, mode: Mode): LegacyStore };
  recovery: { reconcileWorkspace(store: LegacyStore, request: { kind: 'discard'; digest: string }): Promise<unknown> };
  checkpoints: {
    recoverGroup(store: LegacyStore, provider: LegacyProvider, group: string): Promise<{ cwd: string }>;
    readLedger(board: LegacyBoard, db: Database, group: string): LegacyLedger | undefined;
    fragmentHistory(ledger: LegacyLedger): LegacyFragment[];
  };
}

async function loadLegacy(format: PriorFormat): Promise<LegacyPackage> {
  // Modules must come from the operator-selected installed old package, not this checkout.
  const input = launchers[format];
  assert(input, `Supply OMP_CONDUCTOR_FORMAT${format}_LAUNCHER pointing to the installed format-${format} package.`);
  const source = installedPriorPackage(input, format);
  const control: { currentGoalFormat: number } = await import(source('src/storage/control-db.ts'));
  assert.equal(control.currentGoalFormat, format);
  return {
    source,
    baseline: await import(source('src/baseline/baseline.ts')),
    contributions: await import(source('src/collaboration/contributions.ts')),
    dispatch: await import(source('src/host/dispatch.ts')),
    plan: await import(source('src/planning/plan.ts')),
    epoch: await import(source('src/storage/epoch-recovery.ts')),
    store: await import(source('src/storage/workspace-store.ts')),
    recovery: await import(source('src/tools/recovery.ts')),
    checkpoints: await import(source('src/workspace/checkpoints.ts')),
  };
}

function repository(root: string) {
  return {
    head: git(root, ['rev-parse', 'HEAD']).text(),
    index: readFileSync(join(root, '.git', 'index')),
  };
}

function sourceRow(root: string) {
  using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
  const row = latestControlGoal(db).get();
  assert(row);
  return row;
}

function oldWorkspace(root: string, format: PriorFormat = 7) {
  const source = sourceRow(root);
  assert.equal(source.format, format);
  const { board } = JSON.parse(source.snapshot) as { board: LegacyBoard };
  assert(board.workspace);
  assert.equal(!!board.workspace.inputHistory, format >= 9);
  return { source, board, workspace: board.workspace };
}

async function stopMount(store: Pick<LegacyStore, 'clearProvider' | 'releaseCoordinator'>,
  lease: LegacyLease, provider: Pick<LegacyProvider, 'status' | 'close'>) {
  const { instance } = await provider.status();
  await provider.close();
  store.clearProvider(lease, instance);
  store.releaseCoordinator(lease);
}

function claimOld(store: LegacyStore, sid: string) {
  return store.claimCoordinator(sid, board => { board.workspace!.coordinatorMember = lead; });
}

async function withOldMount<T>(root: string, store: LegacyStore, legacy: LegacyPackage, sid: string,
  run: (lease: LegacyLease, provider: LegacyProvider, cwd: string) => Promise<T>) {
  const lease = claimOld(store, sid);
  const owner = new legacy.dispatch.WorkspaceOwner(store, root, lease, lead, 'Main');
  const provider = await owner.ensureProvider();
  try {
    const view = await legacy.checkpoints.recoverGroup(store, provider, branch);
    return await run(lease, provider, view.cwd);
  } finally { await stopMount(store, lease, provider); }
}

function setupGroup(store: LegacyStore, legacy: LegacyPackage, root: string) {
  store.start('Preserve a stopped native group before migrating its input history.');
  const lease = claimOld(store, 'legacy-group-setup');
  store.setBaseline(legacy.baseline.prepareBaseline(root), lease);
  store.mutate(board => { legacy.plan.createPlanGroup(board, branch, { memberNames: [writer] }).state = 'active'; }, lease);
  store.releaseCoordinator(lease);
}

async function refuseUpgrade(root: string, reason: RegExp) {
  const before = oldWorkspace(root);
  const store = openWorkspaceStore(root);
  try {
    const rejected = await rejectedOperation(Promise.resolve().then(() => store.claimCoordinator('rejected-format-eight-owner')));
    expect(rejected.message).toMatch(reason);
    const after = oldWorkspace(root);
    expect(after.source).toEqual(before.source);
    expect(after.workspace.runEpoch).toBe(before.workspace.runEpoch);
    expect(after.workspace.coordinator).toEqual(before.workspace.coordinator);
    expect(after.workspace.provider).toEqual(before.workspace.provider);
    expect(after.workspace.recovery).toEqual(before.workspace.recovery);
  } finally { store.close(); }
}

async function upgradeAndOpen(root: string, verify: (provider: Workspace, cwd: string, store: WorkspaceStore) => Promise<void>,
  priorFormat: PriorFormat = 7) {
  const before = oldWorkspace(root, priorFormat);
  const store = openWorkspaceStore(root, before.workspace.goalId);
  try {
    const lease = store.claimCoordinator('verified-upgrade-owner', board => { board.workspace!.coordinatorMember = lead; });
    const after = sourceRow(root);
    expect(after.format).toBe(currentGoalFormat);
    expect(after.id).toBe(before.source.id);
    expect(lease).toEqual({ session: 'verified-upgrade-owner', goalId: before.workspace.goalId,
      runEpoch: before.workspace.runEpoch + (before.workspace.epochReady ? 0 : 1) });
    expect(store.view().workspace?.coordinator?.session).toBe(lease.session);
    expect(store.view().workspace?.nativeScope).toBeUndefined();
    const owner = new WorkspaceOwner(store, root, lease, lead, 'Main');
    const provider = await owner.ensureProvider();
    try {
      const view = await recoverGroup(store, provider, branch);
      const status = await provider.status();
      expect(dirname(view.cwd)).toBe(status.mountRoot);
      expect(dirname(status.mountRoot)).not.toBe(status.mountRoot);
      expect(readFileSync(join(view.cwd, tracked), 'utf8')).toBe(originalText);
      await verify(provider, view.cwd, store);
    } finally { await stopMount(store, lease, provider); }
    expect(sourceRow(root).format).toBe(currentGoalFormat);
    expect(store.view().workspace?.coordinator).toBeUndefined();
    expect(store.view().workspace?.provider).toBeUndefined();
  } finally { store.close(); }
}

live.each(modes)('%s format-7 mounted upgrade rejects a missing confirmed native tail and accepts the original', mode =>
  fixture(mode, async (root, mode, legacy) => {
    const old = legacy.store.openWorkspaceStore(root, mode);
    try {
      setupGroup(old, legacy, root);
      await withOldMount(root, old, legacy, 'old-confirmed-view', async (lease, provider, cwd) => {
        expect((await provider.status()).epoch).toBe(lease.runEpoch);
        expect(readFileSync(join(cwd, tracked), 'utf8')).toBe(originalText);
      });
    } finally { old.close(); }
    const { workspace, board } = oldWorkspace(root);
    const tail = stoppedWorkspaceTail(root, workspace.baselineId!, branch)!;
    expect(tail).toMatchObject({ id: board.groups?.[0]?.checkpointId, dirty: false });
    assertStoppedWorkspaceCheckpoint(root, workspace.baselineId!, branch, tail);
    const path = tailPath(root);
    const original = readFileSync(path);
    rmSync(path);
    try {
      await refuseUpgrade(root, /tail.*(missing|checkpoint|confirmed)|(?:missing|confirmed|checkpoint).*tail/i);
      expect(existsSync(path)).toBe(false);
    } finally { writeFileSync(path, original); }
    await upgradeAndOpen(root, async provider => {
      const point = await provider.capture(branch);
      expect(point.seq).toBe(tail.seq);
      expect(point.changes).toEqual([]);
    });
  }), 45_000);

live.each(modes)('%s format-7 mounted upgrade refuses a different valid tail after exact discard approval', mode =>
  fixture(mode, async (root, mode, legacy) => {
    // A separate old process leaves its genuine owner/provider registration behind after native exit.
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { openWorkspaceStore } from ${JSON.stringify(legacy.source('src/storage/workspace-store.ts'))};
      import { prepareBaseline } from ${JSON.stringify(legacy.source('src/baseline/baseline.ts'))};
      import { WorkspaceOwner } from ${JSON.stringify(legacy.source('src/host/dispatch.ts'))};
      import { recoverGroup } from ${JSON.stringify(legacy.source('src/workspace/checkpoints.ts'))};
      import { createPlanGroup } from ${JSON.stringify(legacy.source('src/planning/plan.ts'))};
      import { earlierTailPath, tailPath } from ${JSON.stringify(import.meta.resolve('./p2-restore-fixture.ts'))};
      import { waitForReleasedWriters } from ${JSON.stringify(import.meta.resolve('./p2-recovery-fixture.ts'))};
      const root = ${JSON.stringify(root)}, mode = ${JSON.stringify(mode)}, branch = ${JSON.stringify(branch)};
      const lead = ${JSON.stringify(lead)}, tracked = ${JSON.stringify(tracked)};
      const store = openWorkspaceStore(root, mode);
      try {
        store.start('Keep an exact reconciled discard approval across upgrade.');
        const lease = store.claimCoordinator('stopped-seven-owner', board => { board.workspace.coordinatorMember = lead; });
        store.setBaseline(prepareBaseline(root), lease);
        store.mutate(board => { createPlanGroup(board, branch).state = 'active'; }, lease);
        const provider = await new WorkspaceOwner(store, root, lease, lead, 'Main').ensureProvider();
        try {
          const mounted = await recoverGroup(store, provider, branch);
          writeFileSync(join(mounted.cwd, tracked), 'earlier real native draft\\n');
          await waitForReleasedWriters(provider, branch);
          await provider.checkpoint(branch);
          writeFileSync(earlierTailPath(root), readFileSync(tailPath(root)));
          writeFileSync(join(mounted.cwd, tracked), 'later real native draft\\n');
          await waitForReleasedWriters(provider, branch);
          await provider.checkpoint(branch);
        } finally { await provider.close(); }
      } finally { store.close(); }
    `], { stdout: 'ignore', stderr: 'pipe', signal: AbortSignal.timeout(12_000), windowsHide: true });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    assert.equal(code, 0, stderr);
    const old = legacy.store.openWorkspaceStore(root, mode);
    const path = tailPath(root);
    const approved = readFileSync(path);
    const replacement = readFileSync(earlierTailPath(root));
    let approvedTail: { id: string; fingerprint: string };
    try {
      const status = legacy.epoch.epochRecoveryStatus(old)!;
      // The released format-7 diagnostics expose retained identities rather than the newer state labels.
      const { coordinator, provider } = status;
      assert(coordinator?.identity && provider?.pid !== undefined && provider.identity);
      expect(processStopped(coordinator.pid, coordinator.identity)).toBe(true);
      expect(processStopped(provider.pid, provider.identity)).toBe(true);
      const approval = status.discardApproval;
      assert(approval);
      const tail = status.branches.find(item => item.groupId === branch)?.tail;
      assert(tail);
      approvedTail = tail;
      const { workspace } = oldWorkspace(root);
      assertStoppedWorkspaceCheckpoint(root, workspace.baselineId!, branch, tail);
      expect(await legacy.recovery.reconcileWorkspace(old, { kind: 'discard', digest: approval })).toMatchObject({ state: 'rotated' });
      expect(oldWorkspace(root).workspace.epochDiscards?.[branch]?.tail).toBe(approvedTail.fingerprint);
    } finally { old.close(); }
    writeFileSync(path, replacement);
    try {
      const { workspace } = oldWorkspace(root);
      const substitute = stoppedWorkspaceTail(root, workspace.baselineId!, branch);
      const discard = workspace.epochDiscards?.[branch];
      assert(substitute && discard);
      assertStoppedWorkspaceCheckpoint(root, workspace.baselineId!, branch, substitute);
      expect(substitute.id).not.toBe(approvedTail.id);
      expect(substitute.generation).toBe(discard.generation);
      expect(substitute.fingerprint).not.toBe(approvedTail.fingerprint);
      await refuseUpgrade(root, /(?:approved|discard|approval).*tail|tail.*(?:approved|discard|approval)/i);
      expect(readFileSync(path)).toEqual(replacement);
    } finally { writeFileSync(path, approved); }
    await upgradeAndOpen(root, async provider => {
      expect((await provider.capture(branch)).changes).toEqual([]);
    });
  }), 45_000);

async function createDraft(store: LegacyStore, legacy: LegacyPackage, lease: LegacyLease, provider: LegacyProvider, cwd: string, path: string) {
  const { rootIdentity } = (await provider.status()).views[branch]!;
  const attempt = store.mutate(board => {
    const claim = legacy.plan.beginNativeAttempt(board, { name: writer, parentSid: lease.session, parentMember: lead,
      role: 'task', callId: lease.session, spawnKey: '0' });
    return legacy.plan.bindAttempt(board, legacy.plan.startAttempt(board, claim, cwd, rootIdentity), `${lease.session}-writer`);
  }, lease);
  try {
    await legacy.contributions.beginOperation(store, provider, attempt, path, [path]);
    writeFileSync(join(cwd, path), `${path}\n`);
    await waitForReleasedWriters(provider, branch);
    const settled = await legacy.contributions.endOperation(store, provider, attempt, path, true);
    expect(settled.status).toBe('succeeded');
    const point = store.read((board, db) => legacy.checkpoints.readLedger(board, db, branch)?.state.checkpoint);
    const file = point?.changes.find(file => file.path === path);
    assert(file, 'A confirmed native checkpoint must retain the dynamically created file');
    expect((await provider.inspect(branch, [path]))[0]?.fileId).toBe(file.fileId);
    expect(BigInt(file.fileId)).toBeGreaterThanOrEqual(1n << 32n);
    return file.fileId;
  } finally {
    store.mutate(board => { legacy.plan.closeAttempt(board, attempt, 'missing-handoff'); }, lease);
  }
}

for (const prior of [9, 10] as const) test.skipIf(!nativeAvailable || !launchers[prior]).each(modes)(
  `%s installed format ${prior} retains a private native draft and its operation provenance`, mode =>
  fixture(mode, async (root, mode, legacy) => {
    const old = legacy.store.openWorkspaceStore(root, mode);
    try {
      setupGroup(old, legacy, root);
      const fileId = await withOldMount(root, old, legacy, `format-${prior}-native-owner`, (lease, provider, cwd) =>
        createDraft(old, legacy, lease, provider, cwd, firstDraft));
      const before = old.read((board, db) => {
        const ledger = legacy.checkpoints.readLedger(board, db, branch)!;
        return { group: ledger.group, point: ledger.state.checkpoint, drafts: legacy.checkpoints.fragmentHistory(ledger),
          executions: board.executions };
      });
      assert(before.point, 'The old native save must have a durable checkpoint.');
      expect(before.drafts).toHaveLength(1);
      const draft = before.drafts[0]!;
      expect(draft).toMatchObject({ callId: firstDraft, member: `${lead}.${writer}`, status: 'eligible' });
      expect(draft.files[0]?.after?.fileId).toBe(fileId);
      expect(before.point.operationRefs).toEqual([`${draft.attemptId}/${firstDraft}`]);
      const object = before.point.changes.find(entry => entry.path === firstDraft)?.object;
      expect(listContentObjects(root).find(entry => entry.digest === object)?.kind).toBe('blob');

      await upgradeAndOpen(root, async (provider, cwd, store) => {
        expect(readFileSync(join(cwd, firstDraft), 'utf8')).toBe(`${firstDraft}\n`);
        expect((await provider.inspect(branch, [firstDraft]))[0]?.fileId).toBe(fileId);
        store.read((board, db) => {
          const ledger = readLedger(board, db, branch)!;
          expect(ledger.group).toMatchObject({ head: before.group.head, syncedRev: before.group.syncedRev, workRev: before.group.workRev });
          expect(ledger.state.checkpoint?.operationRefs).toEqual(before.point?.operationRefs);
          assert.deepStrictEqual(fragmentHistory(ledger), before.drafts);
          assert.deepStrictEqual(board.executions, before.executions);
        });
      }, prior);
      expect(readFileSync(join(root, '.omp', 'conductor', 'checkpoints', `${before.point.id}.receipt`), 'ascii')).toBe(before.point.id);
      expect(() => old.view()).toThrow(`Unsupported conductor state format: ${currentGoalFormat}`);
    } finally { old.close(); }
  }, prior), 45_000);

live.each(modes)('%s format-7 mounted upgrade refuses a missing or rolled-back native identity watermark', mode =>
  fixture(mode, async (root, mode, legacy) => {
    const old = legacy.store.openWorkspaceStore(root, mode);
    const path = journal(root);
    let first: string;
    let second: string;
    let earlier: NonSharedBuffer;
    try {
      setupGroup(old, legacy, root);
      first = await withOldMount(root, old, legacy, 'native-first-allocator', (lease, provider, cwd) =>
        createDraft(old, legacy, lease, provider, cwd, firstDraft));
      earlier = readFileSync(path);
      // A new real provider reserves a new range without allocating thousands of fixture files.
      second = await withOldMount(root, old, legacy, 'native-second-allocator', (lease, provider, cwd) =>
        createDraft(old, legacy, lease, provider, cwd, secondDraft));
    } finally { old.close(); }
    const reserved = readFileSync(path);
    expect(earlier.toString('ascii', 0, 6)).toBe('OMPI01');
    expect(reserved.toString('ascii', 0, 6)).toBe('OMPI01');
    expect(BigInt(first)).toBeLessThan(earlier.readBigUInt64LE(6));
    expect(BigInt(second)).toBeGreaterThanOrEqual(earlier.readBigUInt64LE(6));
    expect(BigInt(second)).toBeLessThan(reserved.readBigUInt64LE(6));
    rmSync(path);
    try {
      await refuseUpgrade(root, /identity.*(?:reservation|watermark)|(?:reservation|watermark).*identity/i);
      expect(existsSync(path)).toBe(false);
      writeFileSync(path, earlier);
      await refuseUpgrade(root, /identity.*(?:reservation|watermark)|(?:reservation|watermark).*identity/i);
      expect(readFileSync(path)).toEqual(earlier);
    } finally { writeFileSync(path, reserved); }
    await upgradeAndOpen(root, async (provider, cwd) => {
      expect((await provider.inspect(branch, [firstDraft, secondDraft])).map(file => file?.fileId)).toEqual([first, second]);
      expect(readFileSync(join(cwd, firstDraft), 'utf8')).toBe(`${firstDraft}\n`);
      expect(readFileSync(join(cwd, secondDraft), 'utf8')).toBe(`${secondDraft}\n`);
    });
  }), 45_000);
