// OMP_CONDUCTOR_LIVE=1 bun tests/branch-propagation-benchmark.ts [1,10,100] [8,16,32] [1,2] [workloads] [rounds=1]
// OMP_CONDUCTOR_LIVE=1 bun tests/branch-propagation-benchmark.ts --smoke [workloads] [rounds=1]
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { mainBranchId } from '../src/planning/names.ts';
import { beginNativeAttempt, bindAttempt, closeAttempt, createPlanGroup, ensureMainBranch, logicalGroup, reserveNativeBranch, startAttempt,
  type SharedAssignment } from '../src/planning/plan.ts';
import { deliverTeam } from '../src/publication/team-delivery.ts';
import { withContentReader } from '../src/storage/content-objects.ts';
import { readVersionRefs } from '../src/storage/version-refs.ts';
import { openNamedTeam, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { prepareStartupBaseline } from '../src/tools/project.ts';
import { pushBranch, revisionTree, saveBranch, type BranchPushResult, type BranchSaveResult } from '../src/workspace/branch-state.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { assertWorkspaceAvailable, type Workspace } from '../src/workspace/workspace.ts';
import { countDelta, durableCounts, mountedReaders, observeNative } from './branch-propagation-observations.ts';
import { contentChanges, enumerate, pathIndexRepository } from './path-index-fixture.ts';
import { waitForReleasedWriters } from './p2-recovery-fixture.ts';

const workloads = ['empty-branch', 'different-files', 'same-line', 'contention', 'directory-replace', 'dependency-reinstall', 'user-during-landing'] as const;
type Workload = typeof workloads[number];
type Sample = { branches: number; active: number; teams: number; workload: Workload; round: number };
type Image = { paths: ReadonlyMap<string, { bytes?: Buffer }> };
type Changes = Map<string, Buffer | null>;
type View = { cwd: string; rootIdentity: string };
type Actor = { name: string; attempt: SharedAssignment; view: View; changes: Changes; head: string };
type Team = {
  team: number; member: string; store: WorkspaceStore; lease: WorkspaceLease; owner: WorkspaceOwner;
  provider: Workspace; main: View; initial: string; actors: Actor[]; cold: Array<{ id: string; view: View }>;
  claim(store: WorkspaceStore, phase: string): WorkspaceLease;
  input(name: string, callId: string, parentSid?: string): {
    name: string; role: string; parentSid: string; parentMember: string; callId: string; spawnKey: string;
  };
};
const emit = (record: unknown) => console.log(JSON.stringify(record));
const probe = 'reader.txt', probeText = 'Independent mounted-read probe\n';
const draft = 'draft.txt', originalDraft = 'base draft bytes\n', savedDraft = 'saved privately\n', workingDraft = 'unsaved after private commit\n';
const mainDraft = 'coordinator draft not selected or committed\n';
const user = 'user.txt', oldUser = 'user before\n', changedUser = 'user wrote during landing\n';
const startLine = 'first=0; second=0; third=0\n';
const dependency = 'node_modules/matrix-package';
const text = (cwd: string, path: string) => readFileSync(join(cwd, path), 'utf8');
const change = (changes: Changes, path: string, value: string) => changes.set(path, Buffer.from(value));
const scoped = (team: number, path: string) => `${team}-${path}`;

function expected(base: Image, changes: Changes) {
  const paths = new Map([...base.paths].map(([path, image]) => [path, image.bytes ?? null]));
  for (const [path, bytes] of changes) {
    if (bytes === null) paths.delete(path);
    else {
      paths.set(path, bytes);
      for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
        const parent = path.slice(0, slash);
        if (!paths.has(parent)) paths.set(parent, null);
      }
    }
  }
  return paths;
}

function verifyMounted(cwd: string, base: Image, changes: Changes) {
  const disk = enumerate(cwd, { bytes: true });
  assert.deepEqual(new Map([...disk.paths].map(([path, image]) => [path, image.bytes ?? null])), expected(base, changes), cwd);
  for (const [path, image] of disk.paths) assert.equal(image.entry.mode, image.bytes ? 0o100644 : 0o040000, path);
}

function verifyRevision(store: WorkspaceStore, revision: string, base: Image, changes: Changes) {
  const baseline = store.baseline();
  const tree = store.read((board, db) => revisionTree(db, baseline, revision, board.workspace!.goalId));
  assert.deepEqual(withContentReader(baseline.root, reader => new Map([...tree].map(([path, entry]) => {
    assert.equal(entry.mode, entry.object ? 0o100644 : 0o040000, path);
    return [path, entry.object ? reader.read(entry.object, entry.size) : null];
  }))), expected(base, changes), revision);
}

// Inject an unrelated filesystem write only after a real effect has a durable receipt.
function lateUserEdit(store: WorkspaceStore, teamId: string, root: string, accepted: string) {
  const mutate = store.mutate;
  let observed: { at: number; stamp: bigint } | undefined;
  store.mutate = <T>(...args: Parameters<typeof mutate<T>>): T => {
    const result = mutate<T>(...args);
    if (!observed && store.view().teamDeliveryPending && store.read((_board, db) => db.query<{ receipt: string }, [string]>(
      'SELECT receipt FROM workspace_team_delivery_steps WHERE goal_id=? AND receipt IS NOT NULL').all(teamId)
      .some(({ receipt }) => JSON.parse(receipt).path === accepted))) {
      observed = { at: performance.now(), stamp: statSync(join(root, accepted), { bigint: true }).mtimeNs };
      writeFileSync(join(root, user), changedUser);
    }
    return result;
  };
  return { observed: () => observed, [Symbol.dispose]() { store.mutate = mutate; } };
}

async function run(sample: Sample) {
  await assertWorkspaceAvailable();
  const files: Record<string, string> = { [probe]: probeText, [draft]: originalDraft, [user]: oldUser };
  const mainline = (team: number) => scoped(team, 'line.txt');
  const target = (team: number, expert: number) => scoped(team, `expert-${expert}.txt`);
  const directory = (team: number) => scoped(team, 'tree');
  for (let team = 0; team < sample.teams; team++) {
    files[mainline(team)] = startLine;
    files[`${directory(team)}/old.txt`] = 'old subtree\n';
    files[scoped(team, 'landing-a.txt')] = 'old first\n';
    files[scoped(team, 'landing-b.txt')] = 'old second\n';
    for (let i = 0; i < sample.active / sample.teams; i++) files[target(team, i)] = 'workspace before\n';
  }
  using repo = pathIndexRepository(files);
  const { root } = repo;
  repo.write(`${dependency}/index.js`, 'exports.value = 1;\n');
  repo.write(`${dependency}/old.js`, 'exports.retired = 1;\n');
  const base = enumerate(root, { bytes: true });
  const timings: Array<{ phase: string; team: number; key: string; startedAt: number; returnedAt: number }> = [];
  async function measure<T>(phase: string, team: number, key: string, run: () => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    try { return await run(); }
    finally { timings.push({ phase, team, key, startedAt, returnedAt: performance.now() }); }
  }
  const stores = new Set<WorkspaceStore>();
  const providers = new Set<Workspace>();
  const mountedRoots = new Set<string>();
  const diskChanges: Changes = new Map();
  const participants = (team: number) => Math.floor((sample.active + sample.teams - 1 - team) / sample.teams);
  const receipts: Array<Record<string, unknown>> = [];

  async function start(team: number): Promise<Team> {
    const member = `Team${team + 1}`;
    const store = openNamedTeam(root, member, `Independent branch workload for ${member}`);
    stores.add(store);
    const claim = (store: WorkspaceStore, phase: string) => store.claimCoordinator(`${member}-${phase}`, board => {
      board.workspace!.coordinatorMember = member;
    });
    const lease = claim(store, 'initial');
    await measure('capture', team, member, () => prepareStartupBaseline({ root, store, lease }));
    store.mutate(ensureMainBranch, lease);
    const initial = store.view().workspace!.head!;
    const owner = new WorkspaceOwner(store, root, lease, member, 'Main');
    const provider = await measure('provider_start', team, member, () => owner.ensureProvider());
    providers.add(provider);
    const main = await measure('main_mount', team, member, () => owner.prepareCoordinator());
    mountedRoots.add((await provider.status()).mountRoot);
    const seed = durableCounts(root);
    const input = (name: string, callId: string, parentSid = lease.session) =>
      ({ name, role: 'developer', parentSid, parentMember: member, callId, spawnKey: name });
    const reserve = (name: string, tag: string) => measure('fork', team, name, async () =>
      store.mutate(board => {
        createPlanGroup(board, `${name}Branch`, { memberNames: [name] });
        return reserveNativeBranch(board, input(name, tag));
      }, lease));
    const cold: Array<{ id: string; view: View }> = [];
    for (let i = 0; i < sample.branches; i++) {
      const { group: id } = await reserve(`Reader${i + 1}`, 'logical-only');
      cold.push({ id, view: await measure('fork_mount', team, id, () => recoverGroup(store, provider, id)) });
    }
    const actors: Actor[] = [];
    for (let i = 0; i < participants(team); i++) {
      const name = `Expert${i + 1}`;
      const reserved = await reserve(name, 'active');
      const view = await measure('fork_mount', team, name, () => recoverGroup(store, provider, reserved.group));
      const attempt = store.mutate(board => bindAttempt(board, startAttempt(board,
        beginNativeAttempt(board, input(name, 'active'), { ...reserved, generation: logicalGroup(board, reserved.group).mountGeneration }),
      view.cwd, view.rootIdentity),
      `${member}-active-${name}`), lease);
      actors.push({ name, attempt, view, changes: new Map(), head: initial });
    }
    assert.equal(new Set([main, ...actors.map(actor => actor.view), ...cold.map(({ view }) => view)].map(view => view.rootIdentity)).size,
      1 + sample.branches + participants(team));
    assert.equal(store.view().executions?.length, participants(team));
    assert.deepEqual(countDelta(seed, durableCounts(root)), { newCatalogObjects: 0, newImmutablePages: 0 });
    assert(store.view().groups!.filter(group => group.kind === 'branch').every(group => group.head === initial && group.fork === initial));
    return { team, member, store, lease, claim, owner, provider, main, initial, input, actors, cold };
  }

  async function exercise(state: Team) {
    const { team, member, store, lease, provider, main, initial, actors, cold } = state;
    const mainId = mainBranchId(store.view());
    const first = actors[0]!;
    const second = actors[1];
    const path = mainline(team);
    const installed: Changes = new Map();
    const merged = () => store.view().workspace!.head!;
    const forkHeads = () => store.view().groups!.filter(group => group.kind === 'branch').map(({ groupId, head }) => [groupId, head]);
    const save = (actor: Actor, key: string) => measure('virtual_commit', team, actor.name, () =>
      saveBranch(store, provider, lease, actor.attempt.group, actor.name, undefined, key));
    const verifySave = async (actor: Actor, key: string, result: BranchSaveResult) => {
      assert.equal(result.state, actor.changes.size ? 'saved' : 'no_change');
      actor.head = result.head;
      verifyRevision(store, result.head, base, actor.changes);
      assert.deepEqual(await saveBranch(store, provider, lease, actor.attempt.group, actor.name, undefined, key), result);
    };
    const edit = async (actor: Actor, file: string, value: string) => {
      await writeFile(join(actor.view.cwd, file), value);
      change(actor.changes, file, value);
    };
    const push = (actor: Actor, key: string) => measure('push', team, `${actor.name}/${key}`, () =>
      pushBranch(store, provider, lease, actor.attempt.group, key));
    using native = observeNative(provider);

    switch (sample.workload) {
      case 'different-files':
        await Promise.all(actors.map((actor, i) => edit(actor, target(team, i), `${member}/${actor.name}\n`)));
        break;
      case 'same-line':
      case 'contention':
        await edit(first, path, startLine.replace('first=0', 'first=1'));
        await edit(second!, path, sample.workload === 'contention' ? startLine.replace('first=0', 'first=2') : startLine.replace('third=0', 'third=9'));
        break;
      case 'directory-replace': {
        const tree = directory(team);
        // Native rename must preserve the subtree, then allow reusing the old pathname.
        renameSync(join(first.view.cwd, tree), join(first.view.cwd, `${tree}-moved`));
        await edit(first, tree, 'regular file now\n');
        first.changes.set(`${tree}/old.txt`, null);
        change(first.changes, `${tree}-moved/old.txt`, 'old subtree\n');
        break;
      }
      case 'user-during-landing':
        await edit(first, scoped(team, 'landing-a.txt'), 'landed first\n');
        await edit(first, scoped(team, 'landing-b.txt'), 'landed second\n');
        break;
      case 'dependency-reinstall':
        await edit(first, target(team, 0), 'uses original dependency bytes\n');
        break;
    }
    const saved = await Promise.all(actors.map(actor => save(actor, 'save')));
    for (const [i, actor] of actors.entries()) await verifySave(actor, 'save', saved[i]!);
    assert.equal(merged(), initial, 'Private commits reached the mainline without push');
    await writeFile(join(main.cwd, draft), mainDraft);
    const beforePush = forkHeads();
    const born = new Set(actors.filter(actor => actor.changes.size).map(actor => actor.head));
    assert.equal(born.size, actors.filter(actor => actor.changes.size).length);

    if (sample.workload === 'contention') {
      const heldAt = performance.now();
      const fd = await open(join(main.cwd, path), 'r+');
      try {
        assert((await provider.status()).views[mainId]!.writableHandles > 0);
        await assert.rejects(push(first, 'held-writer'), { code: 'WRITERS_PENDING' });
        assert.equal(merged(), initial);
        assert.equal(text(main.cwd, path), startLine);
      } finally { await fd.close(); }
      await waitForReleasedWriters(provider, mainId);
      receipts.push({ team, kind: 'last_writer_released', elapsedMs: performance.now() - heldAt });
    }

    const readers = await mountedReaders(actors.map(actor => ({ id: actor.attempt.attemptId, cwd: actor.view.cwd })), probe, probeText);
    let pushes: BranchPushResult[];
    try {
      [pushes] = await Promise.all([Promise.all(actors.map(actor => push(actor, 'push'))), readers.read()]);
    } finally { await readers.close(); }
    const overlap = readers.evidence();
    const called = timings.filter(timing => timing.team === team && timing.phase === 'push' && timing.key.endsWith('/push'));
    assert.equal(called.length, actors.length);
    assert(Math.max(...called.map(timing => timing.startedAt)) <= Math.min(...called.map(timing => timing.returnedAt)),
      'Independent push requests did not overlap at the caller boundary');
    assert.equal(overlap.peakOpenReadHandles, actors.length);
    if (actors.length > 1) assert(overlap.peakOutstandingReadRequests > 1);
    assert.deepEqual(forkHeads(), beforePush, 'Push advanced an independent expert commit');
    for (const [i, actor] of actors.entries()) {
      assert.deepEqual(await pushBranch(store, provider, lease, actor.attempt.group, 'push'), pushes[i]);
      if (!actor.changes.size) assert.equal(pushes[i]!.state, 'no_change');
    }
    if (sample.workload === 'contention') {
      const lost = pushes.findIndex(result => result.state === 'conflict');
      assert(lost === 0 || lost === 1);
      assert.equal(pushes[1 - lost]!.state, 'merged');
      assert(pushes[lost]!.conflicts?.some(conflict => conflict.path === path && conflict.scope === 'main' && conflict.kind === 'overlap'));
      assert.deepEqual(pushes[lost]!.paths, [path]);
      assert.equal(text(main.cwd, path), actors[1 - lost]!.changes.get(path)!.toString());
      const resolution = startLine.replace('first=0', 'first=3');
      await edit(actors[lost]!, path, resolution);
      await verifySave(actors[lost]!, 'resolution', await save(actors[lost]!, 'resolution'));
      const result = await measure('conflict_resolution', team, actors[lost]!.name, () => push(actors[lost]!, 'retry'));
      assert.equal(result.state, 'merged');
      change(installed, path, resolution);
    } else if (sample.workload === 'same-line') {
      assert(pushes.slice(0, 2).every(result => result.state === 'merged'));
      change(installed, path, startLine.replace('first=0', 'first=1').replace('third=0', 'third=9'));
    } else for (const [i, actor] of actors.entries()) if (actor.changes.size) {
      assert.equal(pushes[i]!.state, 'merged', JSON.stringify(pushes[i]));
      for (const entry of actor.changes) installed.set(...entry);
    }
    const nativeEvidence = native.evidence();
    assert(nativeEvidence.attempts.every(event => event.group === mainId), 'Push broadcast a view installation to group branches');
    assert.equal(nativeEvidence.attempts.filter(event => event.returnedAt !== undefined).length,
      pushes.filter(result => result.state === 'merged').length + Number(sample.workload === 'contention'));
    verifyRevision(store, merged(), base, installed);
    verifyMounted(main.cwd, base, change(new Map(installed), draft, mainDraft));
    for (const actor of actors) verifyMounted(actor.view.cwd, base, actor.changes);
    for (const { view } of cold) verifyMounted(view.cwd, base, new Map());
    assert.deepEqual(contentChanges(base, enumerate(root)), [], 'A branch push changed the real tree');
    const refs = store.read((board, db) => readVersionRefs(db, board));
    assert.equal(refs.shared.revision, merged());
    assert.equal(refs.real.seq, 0);
    receipts.push({ team, kind: 'push', overlap, native: nativeEvidence, merged: merged(), states: pushes.map(result => result.state) });
    return installed;
  }

  try {
    // Capture the same preimage for every team before any timed actor workload changes it.
    const teams: Team[] = [];
    for (let team = 0; team < sample.teams; team++) teams.push(await start(team));
    assert.equal(mountedRoots.size, sample.teams);
    const installs = await Promise.all(teams.map(exercise));
    if (sample.workload === 'dependency-reinstall') {
      rmSync(join(root, dependency), { recursive: true });
      repo.write(`${dependency}/index.js`, 'exports.value = 2;\n');
      repo.write(`${dependency}/new.js`, 'exports.current = 2;\n');
      change(diskChanges, `${dependency}/index.js`, 'exports.value = 2;\n');
      diskChanges.set(`${dependency}/old.js`, null);
      change(diskChanges, `${dependency}/new.js`, 'exports.current = 2;\n');
    }
    const deliveries = await Promise.all(teams.map(async ({ team, store, lease }) => {
      const firstPath = scoped(team, 'landing-a.txt');
      using injected = sample.workload === 'user-during-landing' && team === 0 ? lateUserEdit(store, lease.goalId, root, firstPath) : undefined;
      const selection = [...installs[team]!.keys()].sort();
      const result = await measure('real_delivery', team, lease.goalId, () => deliverTeam(store, lease, selection, 'delivery'));
      return { result, selection, firstPath, injected: !!injected, observed: injected?.observed() };
    }));
    for (const { team, store, lease, main } of teams) {
      const changes = installs[team]!;
      const { result, selection, firstPath, injected, observed } = deliveries[team]!;
      assert.equal(result.revision, store.view().workspace!.head);
      assert.deepEqual(result.written, result.accepted);
      if (sample.workload === 'directory-replace') {
        // The protected physical writer must refuse a directory/file substitution atomically.
        const tree = directory(team);
        assert.equal(result.state, 'conflict', JSON.stringify(result));
        assert.deepEqual(result.written, []);
        assert.deepEqual(result.remaining, [tree, `${tree}-moved`, `${tree}-moved/old.txt`, `${tree}/old.txt`]);
        assert(result.conflicts.some(conflict => conflict.kind === 'structure' && conflict.path === tree));
      } else {
        assert.equal(result.state, selection.length ? 'delivered' : 'no_change', JSON.stringify(result));
        assert.deepEqual(result.written, selection);
        assert.deepEqual(result.remaining, []);
        assert.deepEqual(result.conflicts, []);
        for (const entry of changes) diskChanges.set(...entry);
      }
      const stamps = result.written.map(path => statSync(join(root, path), { bigint: true }).mtimeNs);
      assert.deepEqual(await deliverTeam(store, lease, selection, 'delivery'), result);
      assert.deepEqual(result.written.map(path => statSync(join(root, path), { bigint: true }).mtimeNs), stamps);
      verifyMounted(main.cwd, base, change(new Map(changes), draft, mainDraft));
      if (injected) {
        assert(observed, 'The user edit did not overlap a witnessed writeback');
        assert.equal(statSync(join(root, firstPath), { bigint: true }).mtimeNs, observed.stamp);
        change(diskChanges, user, changedUser);
      }
      receipts.push({ team, kind: 'delivery', result });
    }
    verifyMounted(root, base, diskChanges);

    for (const { team, member, store, lease, owner, provider, claim, input, actors, cold, main } of teams) {
      const chosen = actors[0]!;
      const commit = new Map(chosen.changes);
      writeFileSync(join(chosen.view.cwd, draft), savedDraft);
      change(commit, draft, savedDraft);
      const saved = await saveBranch(store, provider, lease, chosen.attempt.group, chosen.name, [draft], 'private-save');
      assert.equal(saved.state, 'saved');
      writeFileSync(join(chosen.view.cwd, draft), workingDraft);
      const working = new Map(commit);
      change(working, draft, workingDraft);
      store.mutate(board => { for (const actor of actors) closeAttempt(board, actor.attempt, 'interrupt'); }, lease);
      await measure('provider_release', team, member, () => owner.drain());
      providers.delete(provider);
      assert.equal(store.view().workspace!.provider, undefined);
      assert.equal(store.view().workspace!.coordinator, undefined);
      assert(!existsSync(join(main.cwd, probe)), 'The old mainline was not unmounted');
      for (const { view } of cold) assert(!existsSync(join(view.cwd, probe)), 'A read-only branch was not unmounted');
      const successorStore = openNamedTeam(root, member, `Independent branch workload for ${member}`);
      stores.add(successorStore);
      const next = claim(successorStore, 'resumed');
      assert.equal(next.goalId, lease.goalId);
      const successor = new WorkspaceOwner(successorStore, root, next, member, 'Main');
      const resumed = await measure('recovery', team, chosen.name, async () => {
        const reopened = await successor.ensureProvider();
        providers.add(reopened);
        const request = input(chosen.name, 'resume', next.session);
        const attempt = successorStore.mutate(board => reserveNativeBranch(board, request), next);
        assert.equal(attempt.group, chosen.attempt.group);
        assert.equal(attempt.id, chosen.attempt.id);
        const [view, main] = await Promise.all([
          recoverGroup(successorStore, reopened, attempt.group), successor.prepareCoordinator(),
        ]);
        assert.notEqual(view.rootIdentity, chosen.view.rootIdentity);
        return { reopened, view, main };
      });
      verifyMounted(resumed.view.cwd, base, working);
      verifyMounted(resumed.main.cwd, base, change(new Map(installs[team]!), draft, mainDraft));
      verifyRevision(successorStore, saved.head, base, commit);
      assert.equal(logicalGroup(successorStore.view(), chosen.attempt.group).head, saved.head);
      assert.equal((await resumed.reopened.status()).views[chosen.attempt.group]!.writableHandles, 0);
      await measure('provider_release', team, 'reopened', () => successor.drain());
      providers.delete(resumed.reopened);
      assert.equal(successorStore.view().workspace!.provider, undefined);
      assert.equal(successorStore.view().workspace!.coordinator, undefined);
      assert(!existsSync(join(resumed.view.cwd, probe)), 'The recovered branch was not unmounted');
      receipts.push({ team, kind: 'recovery', originalEpoch: lease.runEpoch, recoveredEpoch: next.runEpoch, committed: saved.head });
    }
    verifyMounted(root, base, diskChanges);
    repo.checkGit();
    emit({ type: 'sample', sample, valid: true, platform: process.platform, timings, receipts,
      validation: { readOnlyForksReused: true, independentCommits: true, completeImages: true, gitUnchanged: true,
        recoveredCommittedAndDraft: true, unmounted: true },
      scope: 'Actual mounted branches and bound fixture attempts. Timings are caller windows, not provider parallelism or model scheduling.' });
  } finally {
    try { await Promise.all([...providers].map(provider => provider.close())); }
    finally { for (const store of stores) store.close(); }
  }
}

function selection<T extends string>(argument: string, available: readonly T[]): T[] {
  const requested = argument.split(',') as T[];
  assert(requested.every(item => available.includes(item)) && new Set(requested).size === requested.length, `Choose from ${available.join(',')}: ${argument}`);
  return requested;
}

assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Set OMP_CONDUCTOR_LIVE=1 for real mounted propagation');
if (process.argv[2] === '--case') await run(JSON.parse(process.argv[3]!) as Sample);
else {
  const [, , logical = '1,10,100', active = '8,16,32', teamCounts = '1,2', work = workloads.join(','), repetitions = '1'] = process.argv;
  const smoke = logical === '--smoke';
  const chosen = smoke ? selection(process.argv[3] ?? 'contention', workloads) : selection(work, workloads);
  const rounds = Number(smoke ? process.argv[4] ?? '1' : repetitions);
  assert(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 15, 'Choose 1–15 rounds');
  const samples: Sample[] = [];
  for (let round = 1; round <= rounds; round++) for (const workload of chosen) {
    if (smoke) samples.push({ branches: 1, active: workload === 'different-files' ? 4 : 2,
      teams: workload === 'different-files' ? 2 : 1, workload, round });
    else for (const branches of selection(logical, ['1', '10', '100'])) for (const experts of selection(active, ['8', '16', '32'])) {
      for (const teams of selection(teamCounts, ['1', '2'])) samples.push({ branches: +branches, active: +experts, teams: +teams, workload, round });
    }
  }
  emit({ type: 'matrix', smoke, cases: samples.length, logicalBranchesPerTeam: [...new Set(samples.map(sample => sample.branches))],
    activeExpertsAcrossTeams: [...new Set(samples.map(sample => sample.active))],
    scope: 'No OMP models; logical and active branches are separate dimensions.' });
  for (const sample of samples) {
    const child = Bun.spawn([process.execPath, fileURLToPath(import.meta.url), '--case', JSON.stringify(sample)],
      { stdout: 'pipe', stderr: 'inherit', windowsHide: true });
    const [output, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    assert.equal(exit, 0, `Invalid propagation sample: ${JSON.stringify(sample)}`);
    const records = output.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(records.length, 1);
    assert.equal(records[0].type, 'sample');
    assert.equal(records[0].valid, true);
    assert.deepEqual(records[0].sample, sample);
    process.stdout.write(output);
  }
}
