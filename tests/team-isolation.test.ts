import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { digest, git } from '../src/baseline/baseline-git.ts';
import { bindPreparedExpert, WorkspaceOwner } from '../src/host/dispatch.ts';
import { mainBranchId } from '../src/planning/names.ts';
import { createPlanGroup, logicalGroup, type SharedAssignment } from '../src/planning/plan.ts';
import { withContentReader } from '../src/storage/content-objects.ts';
import { reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { listTeams, openNamedTeam, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { prepareStartupBaseline } from '../src/tools/project.ts';
import { revisionTree, saveBranch } from '../src/workspace/branch-state.ts';
import { readLedger } from '../src/workspace/checkpoints.ts';
import { connectProvider } from '../src/workspace/provider.ts';
import { nativeWorkspaceGroup, stoppedWorkspaceTail } from '../src/workspace/workspace.ts';
import { posixP2 } from './p2-recovery-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || !(posixP2 || process.platform === 'win32' && process.arch === 'x64'));
const path = 'tracked.bin';
const untracked = 'user.bin';
const image = (text: string) => Buffer.concat([Buffer.from([0, 0xff]), Buffer.from(text)]);
const headBytes = image('HEAD\n');
const stagedBytes = image('staged\n');
const diskBytes = image('disk\r\n');
const userBytes = image('untracked\n');
const projectGoal = 'Improve lookup and navigation without changing the user worktree';
const search = { name: 'Search', assignment: 'Improve lookup' };
const navigation = { name: 'Navigation', assignment: 'Improve navigation' };
const stopped = { name: 'Catalog', assignment: 'Recover an interrupted catalog edit' };
const opKey = 'save-index';

type Grant = Awaited<ReturnType<WorkspaceOwner['prepareExpert']>>;
type Mount = Awaited<ReturnType<WorkspaceOwner['prepareCoordinator']>>;
type Run = { owner: WorkspaceOwner; grants: Grant[]; closed?: true };
type Expert = { name: string; grant: Grant; attempt: SharedAssignment; cwd: string; rootIdentity: string };

function checkFiles(cwd: string, expected: Buffer) {
  expect(readdirSync(cwd), cwd).toEqual([path]);
  expect<Buffer>(readFileSync(join(cwd, path)), cwd).toEqual(expected);
}

function snapshotGit(root: string) {
  return {
    head: git(root, ['rev-parse', 'HEAD']).text(),
    ref: git(root, ['symbolic-ref', 'HEAD']).text(),
    refs: git(root, ['for-each-ref', '--format=%(refname) %(objectname)']).text().split('\n').sort(),
    index: readFileSync(join(root, '.git', 'index')),
  };
}

async function stop(run: Run) {
  for (const grant of run.grants) grant.terminal(undefined, true);
  await run.owner.drain();
  run.closed = true;
}

function fixture() {
  const temp = mkdtempSync(join(tmpdir(), 'conductor-team-isolation-'));
  try {
    const root = realpathSync.native(temp);
    git(root, ['init', '-q', '--initial-branch=fixture', '--template=']).check();
    git(root, ['config', 'core.autocrlf', 'false']).check();
    writeFileSync(join(root, path), headBytes);
    git(root, ['add', '--', path]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=.git/no-hooks', 'commit', '-qm', 'initial']).check();
    writeFileSync(join(root, path), stagedBytes);
    git(root, ['add', '--', path]).check();
    writeFileSync(join(root, path), diskBytes);
    writeFileSync(join(root, untracked), userBytes);
    expect(git(root, ['show', `HEAD:${path}`]).check()).toEqual(headBytes);
    expect(git(root, ['show', `:${path}`]).check()).toEqual(stagedBytes);
    const original = snapshotGit(root);
    const pins = new Map<string, string>();
    const stores = new Set<WorkspaceStore>();
    const runs: Run[] = [];

    function open(team: { name: string; assignment: string }) {
      const store = openNamedTeam(root, team.name, team.assignment, projectGoal);
      stores.add(store);
      return store;
    }

    async function mount(store: WorkspaceStore, name: string, instance: string) {
      const member = `Main.${name}-${instance}`;
      const lease = store.claimCoordinator(`${member}-session`, board => {
        board.hostMainSid = 'fixture-main';
        board.workspace!.coordinatorMember = member;
      });
      const owner = new WorkspaceOwner(store, root, lease, member, 'Main');
      const run: Run = { owner, grants: [] };
      runs.push(run);
      await prepareStartupBaseline(owner);
      const { rootIdentity, repository, gitProtection } = store.view().workspace!;
      const project = digest(JSON.stringify([rootIdentity, repository!.commonIdentity, lease.goalId]));
      const pin = `refs/omp-conductor/baselines/${project}/${gitProtection} ${original.head}`;
      if (pins.has(lease.goalId)) expect(pin).toBe(pins.get(lease.goalId)!);
      pins.set(lease.goalId, pin);
      const main = await owner.prepareCoordinator();
      const { mountRoot } = await owner.provider!.status();
      expect(dirname(mountRoot)).not.toBe(mountRoot);
      expect(dirname(main.cwd)).toBe(mountRoot);
      return Object.assign(run, { main });
    }

    return { root, original, open, mount,
      close(store: WorkspaceStore) { store.close(); stores.delete(store); },
      unchanged() {
        expect(readdirSync(root).filter(name => name !== '.git' && name !== '.omp').sort()).toEqual([path, untracked]);
        if (existsSync(join(root, '.omp'))) expect(readdirSync(join(root, '.omp'))).toEqual(['conductor']);
        expect(readFileSync(join(root, path))).toEqual(diskBytes);
        expect(readFileSync(join(root, untracked))).toEqual(userBytes);
        expect(snapshotGit(root)).toEqual({ ...original, refs: [...original.refs, ...pins.values()].sort() });
      },
      async [Symbol.asyncDispose]() {
        try {
          const results = await Promise.allSettled(runs.filter(run => !run.closed).map(async run => {
            try { await stop(run); }
            finally { if (!run.closed) await run.owner.provider?.close(); }
          }));
          const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
          if (errors.length) throw new AggregateError(errors, 'Fixture mount cleanup failed');
        } finally {
          for (const store of stores) store.close();
          rmSync(root, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

async function admit(run: Run & { main: Mount }, name: string, itemIndex: number): Promise<Expert> {
  const { owner } = run;
  // The supplied short task name, not the runtime member suffix, selects the branch.
  const member = `${owner.member}.child-${itemIndex}`;
  const grant = await owner.prepareExpert({ name, member, role: 'task', assignment: `Work as ${name}`,
    callId: 'review-input', itemIndex });
  run.grants.push(grant);
  grant.revalidate();
  const attempt = owner.store.mutate(board => bindPreparedExpert(board, grant.route, `${member}-session`), owner.lease);
  expect(grant.route).toMatchObject({ parentCwd: run.main.cwd, teamId: owner.lease.goalId });
  return { name, grant, attempt, cwd: grant.route.cwd, rootIdentity: attempt.rootIdentity! };
}

function checkMounts(root: string, ...mounts: Array<{ cwd: string; rootIdentity?: string }>) {
  expect(new Set(mounts.map(view => view.cwd)).size).toBe(mounts.length);
  expect(new Set(mounts.map(view => view.rootIdentity)).size).toBe(mounts.length);
  expect(mounts.every(view => view.rootIdentity && isAbsolute(view.cwd) && view.cwd !== root)).toBe(true);
}

function checkCommitted(store: WorkspaceStore, revision: string, expected: Buffer) {
  const baseline = store.baseline();
  const tree = store.read((board, db) => revisionTree(db, baseline, revision, board.workspace!.goalId));
  expect([...tree.keys()]).toEqual([path]);
  withContentReader(baseline.root, reader => {
    const file = tree.get(path)!;
    expect(reader.read(file.object!, file.size)).toEqual(expected);
  });
}

live('two named teams remount independent mainlines, private saves and drafts without changing real Git', async () => {
  await using repo = fixture();
  const aStore = repo.open(search);
  const bStore = repo.open(navigation);
  const [a, b] = await Promise.all([repo.mount(aStore, search.name, 'first'), repo.mount(bStore, navigation.name, 'first')]);
  const teams = [a, b];
  const mainDrafts = [image('search main draft\n'), image('navigation main draft\n')];
  const teamIds = [a.owner.lease.goalId, b.owner.lease.goalId];
  expect(new Set(teamIds).size).toBe(2);
  const listed = listTeams(repo.root);
  expect(listed).toHaveLength(2);
  for (const [i, task] of [search, navigation].entries()) {
    expect(listed.find(board => board.workspace?.goalId === teamIds[i])).toMatchObject({
      projectGoal, goal: task.assignment, workspace: { root: repo.root, teamName: task.name },
    });
  }
  const startingHeads = await Promise.all(teams.map(async ({ owner, main }, i) => {
    expect(owner.store.baseline()).toMatchObject({ head: repo.original.head, targetRef: repo.original.ref, root: repo.root });
    checkFiles(main.cwd, headBytes);
    const head = owner.store.view().workspace!.head!;
    expect(await saveBranch(owner.store, owner.provider!, owner.lease, mainBranchId(owner.store.view()), owner.member, undefined, 'initial-net-diff'))
      .toEqual({ state: 'no_change', head, paths: [] });
    await writeFile(join(main.cwd, path), mainDrafts[i]!);
    return head;
  }));
  const names = ['Indexer', 'Verifier'];
  for (const { owner } of teams) owner.store.mutate(board => {
    createPlanGroup(board, 'IndexBranch', { memberNames: ['Indexer'] });
    createPlanGroup(board, 'ReviewBranch', { memberNames: ['Verifier'] });
  }, owner.lease);
  const [aExperts, bExperts] = await Promise.all([
    Promise.all(names.map((name, i) => admit(a, name, i))),
    Promise.all(names.map((name, i) => admit(b, name, i))),
  ]);
  const experts = [...aExperts, ...bExperts];
  checkMounts(repo.root, a.main, b.main, ...experts);
  const draft = (i: number) => image(`expert ${i} private branch\n`);
  await Promise.all(experts.map(async (expert, i) => {
    checkFiles(expert.cwd, headBytes);
    const { store } = teams[Math.floor(i / 2)]!.owner;
    expect(logicalGroup(store.view(), expert.attempt.group).fork).toBe(startingHeads[Math.floor(i / 2)]!);
    await writeFile(join(expert.cwd, path), draft(i));
  }));
  const [aSaved, bSaved] = await Promise.all(teams.map(async ({ owner }, i) => {
    const expert = experts[i * 2]!;
    const saved = await saveBranch(owner.store, owner.provider!, owner.lease, expert.attempt.group, expert.name, [path], opKey);
    expect(saved).toMatchObject({ state: 'saved', paths: [path] });
    expect(saved.head).not.toBe(startingHeads[i]!);
    checkCommitted(owner.store, saved.head, draft(i * 2));
    return saved;
  }));
  const aAfterSave = image('search indexer unfinished after saving\n');
  await writeFile(join(experts[0]!.cwd, path), aAfterSave);
  for (const [i, expert] of experts.entries()) checkFiles(expert.cwd, i === 0 ? aAfterSave : draft(i));
  for (const [i, team] of teams.entries()) checkFiles(team.main.cwd, mainDrafts[i]!);
  repo.unchanged();

  await stop(a);
  expect(aStore.view().workspace!.provider).toBeUndefined();
  expect(aStore.view().workspace!.coordinator).toBeUndefined();
  for (const { cwd } of [a.main, ...aExperts]) expect(existsSync(join(cwd, path))).toBe(false);
  repo.close(aStore);
  const reopenedA = await repo.mount(repo.open(search), search.name, 'reopened');
  expect(reopenedA.owner.lease.goalId).toBe(teamIds[0]!);
  expect(reopenedA.owner.lease.runEpoch).toBeGreaterThan(a.owner.lease.runEpoch);
  checkFiles(reopenedA.main.cwd, mainDrafts[0]!);

  // B uses its existing route and writes while A remounts experts by name in a new order.
  const continuingB = image('navigation verifier continued during search recovery\n');
  const bVerifier = experts[3]!;
  const peer = connectProvider(bVerifier.grant.route.provider, bVerifier.attempt.group);
  try {
    const recovery = Promise.all(names.map((name, i) => admit(reopenedA, name, 1 - i)));
    const [recoveredA] = await Promise.all([recovery, (async () => {
      const status = await peer.status();
      expect(status.epoch).toBe(b.owner.lease.runEpoch);
      expect(Object.keys(status.views)).toEqual([bVerifier.attempt.group]);
      expect(status.views[bVerifier.attempt.group]?.cwd).toBe(bVerifier.cwd);
      await writeFile(join(bVerifier.cwd, path), continuingB);
      checkFiles(bVerifier.cwd, continuingB);
    })()]);
    expect(() => reopenedA.owner.store.mutate(board => bindPreparedExpert(board, experts[0]!.grant.route, 'late-old-expert'),
      reopenedA.owner.lease)).toThrow(/no current matching preparation/);
    experts[0]!.grant.terminal(undefined, true);
    checkRecovered(a, reopenedA, aExperts, recoveredA);
    checkFiles(recoveredA[0]!.cwd, aAfterSave);
    checkFiles(recoveredA[1]!.cwd, draft(1));
    checkFiles(experts[2]!.cwd, draft(2));
    checkFiles(b.main.cwd, mainDrafts[1]!);
    expect(await saveBranch(reopenedA.owner.store, reopenedA.owner.provider!, reopenedA.owner.lease,
      recoveredA[0]!.attempt.group, recoveredA[0]!.name, [path], opKey)).toEqual(aSaved!);
    checkCommitted(reopenedA.owner.store, aSaved!.head, draft(0));
    repo.unchanged();

    await stop(b);
    for (const { cwd } of [b.main, ...bExperts]) expect(existsSync(join(cwd, path))).toBe(false);
    repo.close(bStore);
    const reopenedB = await repo.mount(repo.open(navigation), navigation.name, 'reopened');
    const recoveredB = await Promise.all(names.map((name, i) => admit(reopenedB, name, 1 - i)));
    checkRecovered(b, reopenedB, bExperts, recoveredB);
    checkFiles(reopenedB.main.cwd, mainDrafts[1]!);
    checkFiles(recoveredB[0]!.cwd, draft(2));
    checkFiles(recoveredB[1]!.cwd, continuingB);
    checkFiles(recoveredA[0]!.cwd, aAfterSave);
    expect(await saveBranch(reopenedB.owner.store, reopenedB.owner.provider!, reopenedB.owner.lease,
      recoveredB[0]!.attempt.group, recoveredB[0]!.name, [path], opKey)).toEqual(bSaved!);
    checkCommitted(reopenedB.owner.store, bSaved!.head, draft(2));
    checkMounts(repo.root, reopenedA.main, reopenedB.main, ...recoveredA, ...recoveredB);
    await Promise.all([stop(reopenedA), stop(reopenedB)]);
    repo.unchanged();
  } finally { await peer.close(); }
}, 30_000);

function checkRecovered(before: Run, after: Run, previous: Expert[], current: Expert[]) {
  expect(after.owner.lease.goalId).toBe(before.owner.lease.goalId);
  expect(after.owner.lease.runEpoch).toBeGreaterThan(before.owner.lease.runEpoch);
  for (const [i, expert] of current.entries()) {
    const old = previous[i]!;
    expect(expert.attempt).toMatchObject({ id: old.attempt.id, group: old.attempt.group, runEpoch: after.owner.lease.runEpoch });
    expect(expert.attempt.attemptId).not.toBe(old.attempt.attemptId);
    expect(expert.attempt.generation).toBeGreaterThan(old.attempt.generation!);
  }
}

live('named recovery imports a stopped native tail newer than the host checkpoint', async () => {
  await using repo = fixture();
  const draft = image('catalog draft written just before owner exit\n');
  const child = Bun.spawn([process.execPath, '-e', `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { WorkspaceOwner, bindPreparedExpert } from ${JSON.stringify(import.meta.resolve('../src/host/dispatch.ts'))};
    import { openNamedTeam } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
    import { prepareStartupBaseline } from ${JSON.stringify(import.meta.resolve('../src/tools/project.ts'))};
    import { waitForReleasedWriters } from ${JSON.stringify(import.meta.resolve('./p2-recovery-fixture.ts'))};
    const root = ${JSON.stringify(repo.root)};
    const store = openNamedTeam(root, ${JSON.stringify(stopped.name)}, ${JSON.stringify(stopped.assignment)}, ${JSON.stringify(projectGoal)});
    const member = 'Main.Catalog-old';
    const lease = store.claimCoordinator('catalog-first-session', board => { board.workspace.coordinatorMember = member; });
    const owner = new WorkspaceOwner(store, root, lease, member, 'Main');
    try {
      await prepareStartupBaseline(owner);
      await owner.prepareCoordinator();
      const grant = await owner.prepareExpert({ name: 'Indexer', member: member + '.child-0', role: 'task',
        assignment: 'Keep the private catalog draft', callId: 'interrupted-input', itemIndex: 0 });
      grant.revalidate();
      const attempt = store.mutate(board => bindPreparedExpert(board, grant.route, 'catalog-first-expert'), lease);
      writeFileSync(join(grant.route.cwd, ${JSON.stringify(path)}), Buffer.from(${JSON.stringify(draft.toString('base64'))}, 'base64'));
      await waitForReleasedWriters(owner.provider, attempt.group);
    } finally { await owner.provider?.close(); }
    // The native component has stopped, but no host cleanup recorded the last checkpoint or released the lease.
    process.exit(91);
  `], { stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000), windowsHide: true });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, `${stdout}\n${stderr}`).toBe(91);

  const store = repo.open(stopped);
  const board = store.view();
  const ws = board.workspace!;
  const execution = board.executions!.find(item => item.name === 'Indexer')!;
  expect(execution.active?.sid).toBe('catalog-first-expert');
  expect(ws.coordinator?.session).toBe('catalog-first-session');
  const point = store.read((snapshot, db) => readLedger(snapshot, db, execution.groupId)?.state.checkpoint)!;
  const tail = stoppedWorkspaceTail(repo.root, ws.baselineId!, nativeWorkspaceGroup(execution.groupId, ws.nativeScope));
  expect(tail?.seq).toBeGreaterThan(point.seq);
  expect(tail?.id).not.toBe(point.id);
  expect(await reconcileEpoch(store, async () => null)).toMatchObject({ state: 'rotated', runEpoch: ws.runEpoch + 1 });
  const resumed = await repo.mount(store, stopped.name, 'resumed');
  const resumedExpert = await admit(resumed, 'Indexer', 1);
  expect(resumed.owner.lease.goalId).toBe(ws.goalId);
  expect(resumedExpert.attempt).toMatchObject({ id: execution.id, group: execution.groupId });
  expect(resumedExpert.attempt.attemptId).not.toBe(execution.active!.attemptId);
  checkFiles(resumed.main.cwd, headBytes);
  checkFiles(resumedExpert.cwd, draft);
  await stop(resumed);
  repo.unchanged();
}, 30_000);
