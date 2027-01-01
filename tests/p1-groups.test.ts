import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { bindPreparedExpert, WorkspaceOwner } from '../src/host/dispatch.ts';
import { createPlanGroup, logicalGroup } from '../src/planning/plan.ts';
import { reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { saveBranch } from '../src/workspace/branch-state.ts';
import { connectCoordinatorProvider, connectProvider, serveCoordinatorProvider, serveProvider } from '../src/workspace/provider.ts';
import { workspaceBackend, type Workspace } from '../src/workspace/workspace.ts';
import { posixP2 } from './p2-recovery-fixture.ts';
import { initialize, originalText, tracked } from './p2-restore-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || !(posixP2 || process.platform === 'win32' && process.arch === 'x64'));
const liveWindows = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || process.platform !== 'win32' || process.arch !== 'x64');

function claimOwner(store: WorkspaceStore, root: string, session: string, member: string) {
  const lease = store.claimCoordinator(session, board => { board.workspace!.coordinatorMember = member; });
  if (!store.view().workspace!.baselineId) store.setBaseline(prepareBaseline(root), lease);
  return new WorkspaceOwner(store, root, lease, member, 'Main');
}

async function admit(owner: WorkspaceOwner, name: string, itemIndex: number) {
  const grant = await owner.prepareExpert({ name, member: `${owner.member}.${name}`, role: 'task', assignment: `Work on ${name}`,
    callId: 'parallel-forks', itemIndex });
  grant.revalidate();
  const attempt = owner.store.mutate(board => bindPreparedExpert(board, grant.route, `${owner.lease.session}/${name}`), owner.lease);
  return { grant, attempt, file: join(grant.route.cwd, tracked) };
}

live('group peers share a single mount and recover its draft, isolated from other groups and teams', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-branch-admission-'));
  initialize(root);
  const firstStore = openWorkspaceStore(root);
  const secondStore = openWorkspaceStore(root);
  const owners = new Set<WorkspaceOwner>();
  try {
    firstStore.start('First team');
    secondStore.start('Second team');
    const first = claimOwner(firstStore, root, 'first-coordinator', 'First');
    const second = claimOwner(secondStore, root, 'second-coordinator', 'Second');
    owners.add(first).add(second);
    const [main, other] = await Promise.all([first.prepareCoordinator(), second.prepareCoordinator()]);
    expect(main.cwd).not.toBe(root);
    expect(main.rootIdentity).not.toBe(other.rootIdentity);
    expect(readFileSync(join(main.cwd, tracked), 'utf8')).toBe(originalText);
    expect(readFileSync(join(other.cwd, tracked), 'utf8')).toBe(originalText);
    firstStore.mutate(board => { createPlanGroup(board, 'BackendBranch', { memberNames: ['Writer', 'Reader'] }); }, first.lease);

    writeFileSync(join(main.cwd, tracked), 'coordinator draft\n');
    const [writer, reader] = await Promise.all([admit(first, 'Writer', 0), admit(first, 'Reader', 1)]);
    expect(writer.grant.route.parentCwd).toBe(main.cwd);
    expect(writer.attempt.group).toBe('BackendBranch');
    expect(writer.attempt.group).toBe(reader.attempt.group);
    expect(writer.file).toBe(reader.file);
    expect(writer.attempt.rootIdentity).toBe(reader.attempt.rootIdentity);
    expect(readFileSync(writer.file, 'utf8')).toBe(originalText);
    expect(readFileSync(reader.file, 'utf8')).toBe(originalText);
    writeFileSync(writer.file, 'writer draft\n');
    expect(readFileSync(reader.file, 'utf8')).toBe('writer draft\n');
    writeFileSync(reader.file, 'reader draft\n');
    expect(readFileSync(writer.file, 'utf8')).toBe('reader draft\n');
    const before = firstStore.view().workspace!.head;
    await saveBranch(firstStore, first.provider!, first.lease, 'main', first.member, undefined, 'main-save');
    const saved = firstStore.view().workspace!.head;
    expect(saved).not.toBe(before);
    const late = await admit(first, 'Later', 2);
    expect(late.attempt.group).toBe('DefaultBranch');
    expect(late.file).not.toBe(writer.file);
    expect(readFileSync(late.file, 'utf8')).toBe('coordinator draft\n');
    expect(readFileSync(writer.file, 'utf8')).toBe('reader draft\n');
    expect(readFileSync(reader.file, 'utf8')).toBe('reader draft\n');
    writeFileSync(join(other.cwd, tracked), 'another team\n');
    for (const child of [writer, reader, late]) child.grant.terminal(undefined, true);
    await first.drain();
    owners.delete(first);
    expect(readFileSync(join(other.cwd, tracked), 'utf8')).toBe('another team\n');

    const resumed = claimOwner(firstStore, root, 'first-resumed', 'First');
    owners.add(resumed);
    const recovered = await resumed.prepareCoordinator();
    expect(readFileSync(join(recovered.cwd, tracked), 'utf8')).toBe('coordinator draft\n');
    const [retry, peer] = await Promise.all([admit(resumed, 'Writer', 0), admit(resumed, 'Reader', 1)]);
    expect(retry.file).toBe(peer.file);
    expect(peer.attempt.id).toBe(reader.attempt.id);
    peer.grant.terminal(undefined, true);
    expect(retry.attempt.id).toBe(writer.attempt.id);
    expect(retry.attempt.group).toBe(writer.attempt.group);
    expect(retry.attempt.attemptId).not.toBe(writer.attempt.attemptId);
    expect(retry.attempt.generation).toBeGreaterThan(writer.attempt.generation!);
    expect(readFileSync(retry.file, 'utf8')).toBe('reader draft\n');
    expect(logicalGroup(firstStore.view(), retry.attempt.group).fork).toBe(before);
    expect(readFileSync(join(root, tracked), 'utf8')).toBe(originalText);
    retry.grant.terminal(undefined, true);
  } finally {
    try { await Promise.all([...owners].map(owner => owner.drain())); }
    finally { firstStore.close(); secondStore.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 12_000);

live('a stopped coordinator can recover a native checkpoint that was never confirmed by the host', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-stopped-private-branch-'));
  const draft = 'last native writer released before the coordinator was lost\n';
  let store: WorkspaceStore | undefined;
  let owner: WorkspaceOwner | undefined;
  try {
    initialize(root);
    const child = Bun.spawn([process.execPath, '-e', `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { prepareBaseline } from ${JSON.stringify(import.meta.resolve('../src/baseline/baseline.ts'))};
      import { WorkspaceOwner, bindPreparedExpert } from ${JSON.stringify(import.meta.resolve('../src/host/dispatch.ts'))};
      import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
      const root = ${JSON.stringify(root)};
      const store = openWorkspaceStore(root);
      store.start('Preserve a private draft across an abruptly stopped coordinator');
      const lease = store.claimCoordinator('stopped-coordinator', b => { b.workspace.coordinatorMember = 'Lead'; });
      store.setBaseline(prepareBaseline(root), lease);
      const owner = new WorkspaceOwner(store, root, lease, 'Lead', 'Main');
      await owner.prepareCoordinator();
      const grant = await owner.prepareExpert({ name: 'Writer', member: 'Lead.Writer', role: 'task',
        callId: 'stopped-task', itemIndex: 0, assignment: 'Keep the private draft' });
      const attempt = store.mutate(b => bindPreparedExpert(b, grant.route, 'stopped-expert'), lease);
      const released = Promise.withResolvers();
      const detach = owner.provider.onWritersReleased(event => {
        if (event.groupId === attempt.group && event.generation === attempt.generation) released.resolve();
      });
      writeFileSync(join(grant.route.cwd, ${JSON.stringify(tracked)}), ${JSON.stringify(draft)});
      await released.promise;
      detach();
      await owner.provider.close();
      // The coordinator exits without confirming the new native point or releasing either lease.
      console.log(JSON.stringify({ teamId: lease.goalId, executionId: attempt.id, groupId: attempt.group }));
      process.exit(91);
    `], { stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(7_000), windowsHide: true });
    const [code, output, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, stderr).toBe(91);
    const { teamId, executionId, groupId } = JSON.parse(output) as { teamId: string; executionId: string; groupId: string };
    store = openWorkspaceStore(root, teamId);
    expect(await reconcileEpoch(store, async () => null)).toMatchObject({ state: 'rotated' });
    owner = claimOwner(store, root, 'recovery-coordinator', 'Lead');
    await owner.prepareCoordinator();
    const { attempt, file, grant } = await admit(owner, 'Writer', 0);
    expect(attempt.id).toBe(executionId);
    expect(attempt.group).toBe(groupId);
    expect(readFileSync(file, 'utf8')).toBe(draft);
    expect(readFileSync(join(root, tracked), 'utf8')).toBe(originalText);
    grant.terminal(undefined, true);
  } finally {
    try { await owner?.drain(); }
    finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 12_000);

liveWindows('coordinator drain releases the native session cwd before closing its provider', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-drain-native-session-'));
  initialize(root);
  const store = openWorkspaceStore(root);
  let owner: WorkspaceOwner | undefined;
  let release: (() => Promise<number>) | undefined;
  try {
    store.start('Dispose the native runtime before closing its current working directory');
    owner = claimOwner(store, root, 'cwd-coordinator', 'Lead');
    const mount = await owner.prepareCoordinator();
    const provider = owner.provider!;
    const child = Bun.spawn([process.execPath, '-e', 'console.log(process.cwd()); await new Response(Bun.stdin.stream()).text();'],
      { cwd: mount.cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', signal: AbortSignal.timeout(8_000), windowsHide: true });
    let released: Promise<number> | undefined;
    release = () => released ??= (async () => { child.stdin.end(); return child.exited; })();
    const out = child.stdout.getReader();
    const { value } = await out.read();
    out.releaseLock();
    expect(new TextDecoder().decode(value).trim()).toBe(mount.cwd);
    expect((await provider.status()).views.main?.writableHandles).toBe(0);
    await owner.drain(undefined, async () => { expect(await release!()).toBe(0); });
    expect(store.view().workspace?.provider).toBeUndefined();
    expect(store.view().workspace?.coordinator).toBeUndefined();
    owner = undefined;
  } finally {
    try { await release?.(); await owner?.drain(); }
    finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 12_000);

test('private provider capabilities forward selected paths and cannot operate on another mounted branch', async () => {
  const captures: [string, readonly string[] | undefined][] = [];
  let writerRelease: (event: { groupId: string; generation: number }) => void = () => {};
  let closed = false;
  const view = { cwd: 'mounted', rootIdentity: 'file-id', generation: 1, seq: 5, writableHandles: 0,
    checkpoint: { seq: 4, checkpointId: 'e'.repeat(64), dirty: true, uncertain: false } };
  const workspace: Workspace = {
    async openView(group) { return { cwd: group, rootIdentity: group }; },
    async status() { return { instance: 'test', backend: workspaceBackend!, epoch: 1, pid: process.pid, mountRoot: 'root', rootIdentity: 'root',
      views: { main: view, author: view } }; },
    async capture(group, paths) { captures.push([group, paths]); return { id: 'checkpoint', seq: 5, changes: [], revisions: [] }; },
    checkpoint(group, paths) { return this.capture(group, paths); },
    async inspect() { return []; },
    async snapshot() { return 'snapshot'; },
    onWritersReleased(listener) { writerRelease = listener; return () => {}; },
    async close() { closed = true; },
  };
  const relay = serveCoordinatorProvider(workspace, () => {});
  const coordinator = connectCoordinatorProvider(relay.capability);
  const expertRelay = serveProvider(coordinator, 'author', () => {});
  const expert = connectProvider(expertRelay.capability, 'author');
  try {
    expect(await coordinator.openView('main', 1)).toEqual({ cwd: 'main', rootIdentity: 'main' });
    const { views } = await expert.status();
    expect(Object.keys(views)).toEqual(['author']);
    expect(views.author?.checkpoint).toEqual(view.checkpoint);
    expect(() => expert.checkpoint('main', ['test.txt'])).toThrow(/not authorized/);
    await expert.checkpoint('author', ['test.txt']);
    expect(captures).toEqual([['author', ['test.txt']]]);
    const observed: string[] = [];
    const released = Promise.withResolvers<void>();
    expert.onWritersReleased!(({ groupId }) => { observed.push(groupId); released.resolve(); });
    writerRelease({ groupId: 'main', generation: 1 });
    writerRelease({ groupId: 'author', generation: 1 });
    await released.promise;
    expect(observed).toEqual(['author']);
    await expert.close();
    expect(closed).toBe(false);
    await coordinator.close();
    expect(closed).toBe(true);
  } finally {
    await expert.close();
    expertRelay.close();
    coordinator.disconnect();
    relay.close();
  }
}, 3_000);
