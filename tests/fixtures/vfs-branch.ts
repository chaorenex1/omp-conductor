import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, statfsSync,
  watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest } from '../../src/baseline/baseline-git.ts';
import { mainBranchId } from '../../src/planning/names.ts';
import { worktreeCapabilities } from '../../src/publication/worktree-capabilities.ts';
import { processOwnerState } from '../../src/storage/process-identity.ts';
import { listTeams } from '../../src/storage/workspace-store.ts';
import { nativeWorkspaceGroup, stoppedWorkspaceTail, workspaceBackend, type WorkspaceCheckpoint } from '../../src/workspace/workspace.ts';
import { assertMount, bytes, commit, control, dispatch, file, git, gitStatus, gitText, gitTree, indexImage, item,
  readBaseline, repository, sandbox, stopped, team, text, until, withMain, type Host } from './git-baseline.ts';
import { artifacts, objectInventory, stateDb } from './git-baseline-storage.ts';
import { evidenceError, type VfsCaseContext } from './vfs-evidence.ts';
import { digestFile, writePatternFile } from './vfs-storage.ts';

const saveArgs = (opKey: string, paths?: string[]) => ({ action: 'save', opKey, paths });
const readyArgs = (opKey: string, paths?: string[]) => ({ outcome: 'ready', summary: 'Save selected fixture changes', opKey, paths });
const pushArgs = (opKey: string, paths?: string[]) => ({ outcome: 'submit', kind: 'files', summary: 'Merge fixture changes', opKey, paths });

function report(actual: unknown, expected: Record<string, unknown>, message?: string): void {
  assert(actual && typeof actual === 'object', message ?? `Expected a tool result: ${JSON.stringify(actual)}`);
  for (const [key, value] of Object.entries(expected)) {
    const got: unknown = (actual as Record<string, unknown>)[key];
    const field: string = message ? `${message}.${key}` : `Tool result ${key}: ${JSON.stringify(actual)}`;
    if (value && typeof value === 'object' && !Array.isArray(value)) report(got, value as Record<string, unknown>, field);
    else assert.deepEqual(got, value, field);
  }
}

function absent(root: string, ...paths: string[]) {
  for (const path of paths) {
    const full = join(root, path);
    assert.equal(lstatSync(full, { throwIfNoEntry: false }), undefined, `Unexpected mounted or disk path: ${full}`);
  }
}

async function createGroup(coordinator: Host, name: string, ...memberNames: string[]) {
  report(await coordinator.execute('group', { action: 'create', name, memberNames }),
    { state: 'accepted', group: { groupId: name, name, memberNames } });
}

function group(root: string, teamName: string, name: string) {
  const groups = team(root, teamName).groups;
  const branch = groups?.find(candidate => candidate.kind === 'branch' && candidate.groupId === name);
  assert(branch, `No mounted branch ${name} in ${teamName}; known groups: ${groups?.map(value => `${value.groupId} (${value.kind ?? 'planning'})`).join(', ')}`);
  return branch;
}

function branchEvidence(root: string, name: string) {
  const board = team(root, name);
  const { goalId, baselineId, head, runEpoch } = board.workspace!;
  using db = stateDb(root);
  const versions = db.query<{ revision: string }, [string]>(
    'SELECT revision FROM workspace_version_roots WHERE goal_id=? ORDER BY revision').all(goalId).map(row => row.revision);
  const operations = db.query<{ group_id: string; kind: string; op_key: string; result: string; accepted_range: string | null }, [string]>(
    'SELECT group_id,kind,op_key,result,accepted_range FROM workspace_branch_operations WHERE goal_id=? ORDER BY group_id,kind,op_key')
    .all(goalId).map(row => ({ group: row.group_id, kind: row.kind, key: row.op_key, result: JSON.parse(row.result) as unknown,
      range: row.accepted_range === null ? null : JSON.parse(row.accepted_range) as { base: string; head: string } }));
  return { goalId, baselineId, head, runEpoch, versions, operations,
    groups: board.groups?.map(({ groupId, name, kind, fork, head, pushedHead, workRev, checkpointId, view }) =>
      ({ groupId, name, kind, fork, head, pushedHead, workRev, checkpointId, view })) };
}

async function observedMount(ctx: VfsCaseContext, label: string, root: string, name: string, coordinator: Host) {
  const workspace = coordinator.observeWorkspace?.();
  assert(workspace, 'Coordinator admission did not expose the mounted provider observer');
  const board = team(root, name);
  const provider = board.workspace?.provider;
  assert(provider?.state === 'mounted', 'Board does not own a registered mounted provider');
  const status = await workspace.status();
  const groupId = mainBranchId(board);
  const view = status.views[groupId];
  assert(view, 'No native mainline view in the mounted provider');
  assert(status.pid > 0 && status.pid !== process.pid && status.backend === workspaceBackend);
  assert.equal(status.pid, provider.pid);
  assert.equal(status.instance, provider.instance);
  assert.equal(status.rootIdentity, provider.rootIdentity);
  assert.equal(status.mountRoot, provider.mountRoot);
  assert.equal(status.epoch, board.workspace!.runEpoch);
  assert.equal(view.cwd, coordinator.ctx.cwd);
  assert.notEqual(view.cwd, root);
  const physical = worktreeCapabilities(root);
  assert(physical.volume && !physical.issue, `No verified volume for ${root}: ${JSON.stringify(physical.issue)}`);
  const mountedFs = statfsSync(view.cwd);
  ctx.record(label, { project: root, volume: physical.volume, mountedFileSystem: { type: mountedFs.type, bsize: mountedFs.bsize },
    role: 'coordinator', route: coordinator.ctx.agent.id, backend: status.backend, instance: status.instance, pid: status.pid,
    providerIdentity: provider.identity, epoch: status.epoch, mountRoot: status.mountRoot, rootIdentity: status.rootIdentity, views: status.views });
  return { workspace, status, groupId };
}

type VfsFixture = {
  dir: string;
  folder(name?: string): string;
  main<T>(root: string, run: (main: Host) => Promise<T>): Promise<T>;
};

async function withVfsFixture(ctx: VfsCaseContext, run: (context: VfsCaseContext, fixture: VfsFixture) => Promise<void>) {
  const sandboxRoot = sandbox();
  const roots: string[] = [];
  const notices: { root: string; message: string; kind: string }[] = [];
  try {
    await run(ctx, {
      dir: sandboxRoot.dir,
      folder(name) {
        const root = sandboxRoot.folder(name);
        roots.push(root);
        return root;
      },
      main: (root, body) => withMain(root, body, (message, kind) => notices.push({ root, message, kind })),
    });
    sandboxRoot[Symbol.dispose]();
  } catch (error) {
    // Never delete a project on failure: its recorded owners may still be serving a view.
    try {
      ctx.record('retained-projects', { directory: sandboxRoot.dir, notices, projects: roots.map(root => {
        try {
          const teams = listTeams(root).flatMap(({ workspace }) => {
            if (!workspace) return [];
            const { goalId, teamName, runEpoch, coordinator, coordinatorLaunch, provider, cleanupProgress } = workspace;
            return [{ goalId, teamName, runEpoch, coordinator, coordinatorLaunch, provider, cleanupProgress,
              coordinatorProcess: coordinator ? processOwnerState(coordinator.pid, coordinator.identity) : null,
              providerProcess: provider?.pid ? processOwnerState(provider.pid, provider.identity) : null }];
          });
          return { root, teams };
        } catch (diagnosticError) { return { root, diagnosticError: evidenceError(diagnosticError) }; }
      }) });
    } catch (diagnosticError) { console.error(`Could not record retained VFS fixture ${sandboxRoot.dir}`, diagnosticError); }
    throw error;
  }
}

export const case01 = (ctx: VfsCaseContext) => withVfsFixture(ctx, branchCase);
export const case02 = (ctx: VfsCaseContext) => withVfsFixture(ctx, ignoreCase);
export const case03 = (ctx: VfsCaseContext) => withVfsFixture(ctx, rulesCase);

async function branchCase(ctx: VfsCaseContext, fixture: VfsFixture) {
  const root = fixture.folder();
  const rules = '*.tmp\n# fixed disk overlay\n';
  const name = 'VfsBranchTeam';
  const other = 'VfsOtherTeam';
  const alpha = 'AlphaBranch';
  const beta = 'BetaBranch';
  const later = 'LaterBranch';
  repository(root, { '.gitignore': '# committed root rules\n', 'head.txt': 'committed bytes' });
  const oldHead = gitText(root, 'rev-parse', 'HEAD');
  file(root, 'head.txt', 'index bytes');
  file(root, '.gitignore', '# staged root rules\n');
  git(root, 'add', 'head.txt', '.gitignore');
  file(root, 'head.txt', 'unstaged bytes');
  file(root, '.gitignore', rules);
  file(root, 'disk-only.txt', 'untracked input');
  const index = indexImage(root);
  assert(index);
  const expected = new Map([...gitTree(root, oldHead), ['.gitignore', { bytes: Buffer.from(rules), oid: '', mode: 0o100644 }]]);
  ctx.record('real-inputs', { head: oldHead, committed: gitText(root, 'show', 'HEAD:head.txt'), index: gitText(root, 'show', ':head.txt'),
    disk: text(root, 'head.txt'), rules: { committed: gitText(root, 'show', 'HEAD:.gitignore'), index: gitText(root, 'show', ':.gitignore'), disk: rules },
    indexSha256: digest(index) });

  await fixture.main(root, async main => {
    await dispatch(main, [item(other)], async independent => {
      assertMount(independent.ctx.cwd, expected);
      const separate = await observedMount(ctx, 'other-team-mount', root, other, independent);
      await dispatch(main, [item(name)], async coordinator => {
        const cwd = coordinator.ctx.cwd;
        const own = await observedMount(ctx, 'first-team-mount', root, name, coordinator);
        assert.notEqual(own.status.instance, separate.status.instance);
        assertMount(cwd, expected);
        const baseline = await coordinator.execute('project', { action: 'baseline' });
        report(baseline, { state: 'prepared', head: oldHead });
        const m0 = team(root, name).workspace!.head;
        assert(m0);
        file(cwd, 'main-draft.txt', 'coordinator draft');
        file(cwd, 'main-private.tmp', 'coordinator temporary bytes');
        const checkpoint = await coordinator.execute('project', saveArgs('main-checkpoint', []));
        report(checkpoint, { state: 'no_change', head: m0, paths: [] });
        assert(!Object.hasOwn(checkpoint as object, 'commitId'));
        await createGroup(coordinator, alpha, 'WriterExpert', 'PeerExpert', 'NextExpert');
        await createGroup(coordinator, beta, 'OtherExpert');
        await dispatch(coordinator, [item('OtherExpert')], async b => {
          assertMount(b.ctx.cwd, expected);
          await dispatch(coordinator, [item('WriterExpert')], async a => {
            const aCwd = a.ctx.cwd;
            const bCwd = b.ctx.cwd;
            assert.notEqual(aCwd, bCwd);
            assertMount(aCwd, expected);
            assert.equal(group(root, name, alpha).fork, m0);
            assert.equal(group(root, name, beta).fork, m0);
            file(aCwd, 'selected.txt', 'selected first');
            file(aCwd, 'draft.txt', 'unselected expert draft');
            file(aCwd, 'expert.tmp', 'expert temporary data');
            absent(bCwd, 'selected.txt', 'draft.txt', 'expert.tmp', 'main-draft.txt', 'main-private.tmp');
            absent(independent.ctx.cwd, 'selected.txt', 'draft.txt', 'expert.tmp', 'main-draft.txt');
            const first = await a.execute('handoff', readyArgs('ready-selected', ['selected.txt']));
            report(first, { state: 'succeeded', disposition: 'saved', save: { state: 'saved', paths: ['selected.txt'] } });
            const a1 = group(root, name, alpha).head;
            assert.notEqual(a1, m0);
            absent(cwd, 'selected.txt', 'draft.txt', 'expert.tmp');
            await dispatch(coordinator, [item('PeerExpert')], async peer => {
              assert.equal(peer.ctx.cwd, aCwd);
              assert.notEqual(peer.ctx.agent.id, a.ctx.agent.id);
              assert.equal(text(peer.ctx.cwd, 'selected.txt'), 'selected first');
              assert.equal(text(peer.ctx.cwd, 'draft.txt'), 'unselected expert draft');
              assert.equal(text(peer.ctx.cwd, 'expert.tmp'), 'expert temporary data');
              file(peer.ctx.cwd, 'peer.txt', 'peer selected');
              assert.equal(text(aCwd, 'peer.txt'), 'peer selected');
              const receipt = await peer.execute('handoff', readyArgs('peer-save', ['peer.txt']));
              report(receipt, { state: 'succeeded', disposition: 'saved', save: { state: 'saved', paths: ['peer.txt'] } });
              ctx.record('same-group-observation', { writer: a.ctx.agent.id, peer: peer.ctx.agent.id, cwd: peer.ctx.cwd,
                files: { selected: text(aCwd, 'selected.txt'), draft: text(peer.ctx.cwd, 'draft.txt'), peer: text(aCwd, 'peer.txt') }, receipt });
            })[0]!;
            const a2 = group(root, name, alpha).head;
            assert.notEqual(a2, a1);
            const request = pushArgs('first-submit', []);
            const firstPush = await a.execute('handoff', request);
            report(firstPush, { state: 'succeeded', disposition: 'merged', save: { state: 'no_change', head: a2, paths: [] },
              push: { state: 'merged', paths: ['peer.txt', 'selected.txt'] } });
            const afterFirst = branchEvidence(root, name);
            assert.equal(group(root, name, alpha).pushedHead, a2);
            const replayed = await a.execute('handoff', request);
            assert.deepEqual(replayed, firstPush);
            assert.equal(group(root, name, alpha).head, a2);
            const afterReplay = branchEvidence(root, name);
            assert.deepEqual(afterReplay.versions, afterFirst.versions);
            assert.deepEqual(afterReplay.operations, afterFirst.operations);
            assert.equal(afterReplay.head, afterFirst.head);
            assert.equal(text(cwd, 'selected.txt'), 'selected first');
            assert.equal(text(cwd, 'peer.txt'), 'peer selected');
            assert.equal(text(cwd, 'main-draft.txt'), 'coordinator draft');
            assert.equal(text(cwd, 'main-private.tmp'), 'coordinator temporary bytes');
            assert.equal(text(aCwd, 'draft.txt'), 'unselected expert draft');
            absent(cwd, 'draft.txt', 'expert.tmp');
            absent(bCwd, 'selected.txt', 'peer.txt');
            ctx.record('first-merge-and-replay', { initialMain: m0, first, a1, beforeMerge: a2, firstPush, replayed, ledger: afterReplay });

            await createGroup(coordinator, later, 'LaterExpert');
            await dispatch(coordinator, [item('LaterExpert')], async c => {
              assert.equal(group(root, name, later).fork, afterFirst.head);
              assert.equal(text(c.ctx.cwd, 'selected.txt'), 'selected first');
              assert.equal(text(c.ctx.cwd, 'peer.txt'), 'peer selected');
              absent(c.ctx.cwd, 'draft.txt', 'expert.tmp', 'main-draft.txt', 'main-private.tmp', 'next.txt');
              await dispatch(coordinator, [item('NextExpert')], async next => {
                assert.equal(next.ctx.cwd, aCwd);
                assert.equal(text(next.ctx.cwd, 'draft.txt'), 'unselected expert draft');
                file(next.ctx.cwd, 'next.txt', 'increment since first push');
                const second = await next.execute('handoff', pushArgs('second-submit', ['next.txt']));
                report(second, { state: 'succeeded', disposition: 'merged', save: { state: 'saved', paths: ['next.txt'] },
                  push: { state: 'merged', paths: ['next.txt'] } });
                const afterSecond = branchEvidence(root, name);
                const a3 = group(root, name, alpha).head;
                assert.notEqual(a3, a2);
                assert.equal(group(root, name, alpha).pushedHead, a3);
                assert(afterSecond.operations.some(op => op.kind === 'push' && op.range?.base === a2 && op.range.head === a3));
                assert.equal(text(cwd, 'next.txt'), 'increment since first push');
                assert.equal(text(cwd, 'main-draft.txt'), 'coordinator draft');
                assert.equal(text(aCwd, 'draft.txt'), 'unselected expert draft');
                absent(cwd, 'draft.txt', 'expert.tmp');
                absent(c.ctx.cwd, 'next.txt', 'draft.txt', 'main-draft.txt');
                absent(bCwd, 'selected.txt', 'peer.txt', 'next.txt');
                absent(independent.ctx.cwd, 'selected.txt', 'peer.txt', 'next.txt');
                ctx.record('incremental-merge-and-isolation', { second, ledger: afterSecond, views: { a: aCwd, b: bCwd, c: c.ctx.cwd,
                  main: cwd, other: independent.ctx.cwd }, persisted: text(cwd, 'next.txt'), isolatedFork: text(c.ctx.cwd, 'selected.txt') });
              })[0]!;
            })[0]!;
          })[0]!;
        })[0]!;
      })[0]!;
      await stopped(root, name);
    })[0]!;
    await stopped(root, other);
    assert.equal(gitText(root, 'rev-parse', 'HEAD'), oldHead);
    assert.deepEqual(indexImage(root), index);
    assert.equal(text(root, 'head.txt'), 'unstaged bytes');
    absent(root, 'selected.txt', 'peer.txt', 'next.txt', 'main-draft.txt', 'draft.txt');
    const prior = readBaseline(root, name);
    const saved = branchEvidence(root, name);
    file(root, 'head.txt', 'next real commit');
    file(root, '.gitignore', '*.new\n');
    git(root, 'add', 'head.txt', '.gitignore');
    const nextHead = commit(root);
    assert.notEqual(nextHead, oldHead);
    await dispatch(main, [item(name)], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      const resumed = branchEvidence(root, name);
      const baseline = await coordinator.execute('project', { action: 'baseline' });
      report(baseline, { state: 'prepared', head: oldHead });
      assert.deepEqual(resumed.versions, saved.versions);
      assert.deepEqual(resumed.operations, saved.operations);
      assert.equal(resumed.head, saved.head);
      const original = readBaseline(root, name);
      assert.equal(original.tree, prior.tree);
      assert.equal(original.head, prior.head);
      assert.deepEqual(original.gitBaseline, prior.gitBaseline);
      assert.equal(text(cwd, 'head.txt'), 'committed bytes');
      assert.equal(text(cwd, '.gitignore'), rules);
      assert.equal(text(cwd, 'next.txt'), 'increment since first push');
      assert.equal(text(cwd, 'main-draft.txt'), 'coordinator draft');
      absent(cwd, 'main-private.tmp', 'draft.txt', 'disk-only.txt');
      ctx.record('resume-after-real-head-move', { oldHead, nextHead, baseline, ledger: resumed,
        mounted: { head: text(cwd, 'head.txt'), rules: text(cwd, '.gitignore'), next: text(cwd, 'next.txt'), draft: text(cwd, 'main-draft.txt') } });
    })[0]!;
    await stopped(root, name);
    assert.equal(gitText(root, 'rev-parse', 'HEAD'), nextHead);
    absent(root, 'selected.txt', 'peer.txt', 'next.txt', 'main-draft.txt');
  });

  const unborn = fixture.folder('unborn');
  repository(unborn);
  file(unborn, 'staged.txt', 'not in the unborn tree');
  git(unborn, 'add', 'staged.txt');
  file(unborn, '.gitignore', '# root rules in unborn tree\n');
  const unbornIndex = indexImage(unborn);
  assert(unbornIndex);
  await fixture.main(unborn, async main => {
    await dispatch(main, [item('VfsUnbornTeam')], async coordinator => {
      assertMount(coordinator.ctx.cwd, new Map([['.gitignore', { bytes: bytes(unborn, '.gitignore') }]]));
      const baseline = await coordinator.execute('project', { action: 'baseline' });
      report(baseline, { state: 'prepared', head: null, headTree: null, targetRef: 'refs/heads/fixture' });
      const checkpoint = await coordinator.execute('project', saveArgs('empty-save', []));
      report(checkpoint, { state: 'no_change', paths: [] });
      assert(!Object.hasOwn(checkpoint as object, 'commitId'));
      ctx.record('unborn-mounted', { baseline, checkpoint, files: { '.gitignore': text(coordinator.ctx.cwd, '.gitignore') } });
    })[0]!;
    await stopped(unborn, 'VfsUnbornTeam');
  });
  const headStatus = gitStatus(unborn, 'rev-parse', '--verify', 'HEAD');
  const refs = gitText(unborn, 'for-each-ref');
  assert.equal(headStatus, 128);
  assert.equal(refs, '');
  assert.deepEqual(indexImage(unborn), unbornIndex);
  ctx.record('unborn-git-after-close', { headStatus, refs, indexSha256: digest(unbornIndex) });
}

function manifestFiles(root: string) {
  const checkpoints = join(control(root), 'checkpoints');
  return readdirSync(checkpoints).filter(path => path.endsWith('.checkpoint')).sort();
}

function containsCheckpointDigest(root: string, id: string) {
  const dir = join(control(root), 'checkpoints');
  return manifestFiles(root).find(path => bytes(dir, path).includes(id));
}

type Sample = { path: string; size: number; sha256: string; prefix: Buffer };

async function seededFile(root: string, path: string, size: number, seed: number): Promise<Sample> {
  const full = join(root, path);
  const directory = dirname(full);
  if (!lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory, { recursive: true });
  const body = await writePatternFile(full, size, seed);
  const prefix = Buffer.allocUnsafe(32);
  const fd = openSync(full, 'r');
  try { assert.equal(readSync(fd, prefix), prefix.length, path); }
  finally { closeSync(fd); }
  return { path, size: body.bytes, sha256: body.digest, prefix };
}

type ObjectEvent = { type: string; name: string | null };
type StorageAudit = Disposable & {
  events: ObjectEvent[];
  check(phase: string, first?: boolean): void;
  watchError(): Error | undefined;
};

function storageAudit(ctx: VfsCaseContext, root: string, hidden: Sample[], sharedSample: () => Sample, ordinary: string): StorageAudit {
  const dir = control(root);
  const objects = join(dir, 'objects');
  const proof = join(ctx.out, 'storage');
  mkdirSync(proof);
  const events: ObjectEvent[] = [];
  const watcher = watch(objects, (type, name) => events.push({ type, name }));
  let watchError: Error | undefined;
  watcher.on('error', error => { watchError = error; });
  return {
    events, [Symbol.dispose]() { watcher.close(); },
    check(phase: string, first = false) {
      assert(!watchError, watchError?.message);
      const stage = join(proof, phase);
      mkdirSync(stage);
      const shared = sharedSample();
      const unique = hidden.filter(input => input.sha256 !== shared.sha256);
      const signatures = unique.flatMap(({ sha256, prefix }) => [Buffer.from(sha256), Buffer.from(sha256, 'hex'), prefix]);
      const hiddenName = (body: Buffer) => body.includes('omit-vfs-');
      const hiddenContent = (body: Buffer) => signatures.some(signature => body.includes(signature));
      const inventory = objectInventory(root);
      assert(inventory.cas.some(row => row.digest === digest(ordinary)), `${phase}: ordinary positive control missing`);
      assert.equal(inventory.cas.filter(row => row.digest === shared.sha256 && row.size === shared.size).length, 1);
      assert(![...inventory.cas, ...inventory.sources, ...inventory.retained].some(row => unique.some(sample => sample.sha256 === row.digest)),
        `${phase}: ignored content registered`);
      const manifests = manifestFiles(root);
      assert(containsCheckpointDigest(root, digest(ordinary)), `${phase}: ordinary draft missing from native manifests`);
      const files = artifacts(dir).filter(({ path }) => /^(?:objects\/|checkpoints\/[^/]+\.(?:checkpoint|receipt|tail)$|(?:objects|state)\.db(?:-wal)?$)/.test(path));
      const archived = files.map(entry => {
        if (entry.path === `objects/${shared.sha256}`) return entry;
        const body = bytes(dir, entry.path);
        assert(!hiddenContent(body), `${phase}: ignored bytes or digest in ${entry.path}`);
        assert(!entry.path.includes('omit-vfs-'));
        if (!entry.path.startsWith('state.db')) assert(!hiddenName(body), `${phase}: ignored path in ${entry.path}`);
        const dest = join(stage, entry.path);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, body, { flag: 'wx' });
        return { ...entry, observedBytes: body.byteLength, sha256: digest(body) };
      });
      using db = stateDb(root);
      const proofRow = db.query('SELECT 1 FROM workspace_proof_checkpoints WHERE instr(payload, ?) > 0').get(digest(ordinary));
      if (!first) assert(proofRow, `${phase}: confirmed ordinary recovery control missing`);
      const rows = db.query<{ body: string | Uint8Array }, []>(`SELECT payload AS body FROM workspace_proof_checkpoints
        UNION ALL SELECT path || body FROM workspace_version_entries UNION ALL SELECT path || body FROM workspace_version_snapshot_entries
        UNION ALL SELECT body FROM workspace_merkle_pages`).all();
      for (const row of rows) {
        const body = typeof row.body === 'string' ? Buffer.from(row.body) : Buffer.from(row.body.buffer, row.body.byteOffset, row.body.byteLength);
        assert(!hiddenName(body) && !hiddenContent(body), `${phase}: ignored name, namespace revision, or object in durable workspace images`);
      }
      // Object-directory notification proves the observed publication seam is active even if a temporary entry is gone by the next poll.
      assert(events.some(event => event.name === shared.sha256), 'No positive loose-object publication event was observed');
      ctx.record(phase, { inventory, files: archived, archive: `storage/${phase}`, workspaceImageRows: rows.length, manifests,
        confirmedOrdinary: !!proofRow, objectDirectoryEvents: events.slice() });
    },
    watchError: () => watchError,
  };
}

function noIgnoredPoint(point: WorkspaceCheckpoint) {
  for (const entry of [...point.changes, ...point.revisions]) assert(!entry.path.includes('omit-vfs-'), `Checkpoint included ${entry.path}`);
}

async function ignoreCase(ctx: VfsCaseContext, fixture: VfsFixture) {
  const root = fixture.folder();
  const name = 'VfsIgnoreTeam';
  const incomingGroup = 'IncomingBranch';
  const successorExpert = 'IncomingSuccessorExpert';
  const coldReaderExpert = 'IncomingColdReaderExpert';
  const expertPath = 'omit-vfs-expert.tmp';
  const sharedPath = 'omit-vfs-shared.tmp';
  const ordinary = 'ordinary draft survives and is not a saved version';
  repository(root, { '.gitignore': '*.tmp\n*.generated/\n', 'pkg/.gitignore': '!keep.tmp\n*.trace\n', 'tracked.tmp': 'base' });
  await fixture.main(root, async main => {
    const hidden: Sample[] = [];
    let auditor: StorageAudit | undefined;
    let opened: string | undefined;
    let incomingBranch: string | undefined;
    let eventCutoff = 0;
    const audit = () => { assert(auditor); return auditor; };
    try {
      await dispatch(main, [item(name)], async coordinator => {
        const cwd = coordinator.ctx.cwd;
        const { workspace, status, groupId } = await observedMount(ctx, 'ignore-first-mount', root, name, coordinator);
        opened = status.instance;
        const before = await workspace.stats?.();
        assert(before && Number.isSafeInteger(before.privateResidentBudgetBytes) && before.privateResidentBudgetBytes > 0,
          'A measured positive private resident budget is required to size the pressure sample');
        const pressureBytes = before.privateResidentBudgetBytes + 1024 * 1024;
        const temp = statfsSync(fixture.dir);
        assert(temp.bavail * temp.bsize > pressureBytes * 2 + 128 * 1024 * 1024, 'Insufficient disposable filesystem space for pressure case');
        auditor = storageAudit(ctx, root, hidden, () => shared, ordinary);
        const shared = await seededFile(cwd, 'already-stored.bin', 256 * 1024 + 1, 0x4536291);
        report(await coordinator.execute('project', saveArgs('legal-body', ['already-stored.bin'])),
          { state: 'saved', paths: ['already-stored.bin'] });
        await until('Positive loose-object publication was not observed', () => audit().events.find(event => event.name === shared.sha256));
        eventCutoff = audit().events.length;
        // Read transactions pin the oldest WAL snapshot; subsequent published/overwritten SQLite pages remain observable.
        using state = stateDb(root);
        using catalog = new Database(join(control(root), 'objects.db'), { readonly: true, strict: true });
        for (const database of [state, catalog]) {
          assert.deepEqual(database.query('PRAGMA journal_mode').get(), { journal_mode: 'wal' });
          database.exec('BEGIN');
          assert(database.query('SELECT name FROM sqlite_schema LIMIT 1').get());
        }
        hidden.push(
          await seededFile(cwd, 'omit-vfs-1k.tmp', 1024, 0x1237821),
          await seededFile(cwd, 'pkg/omit-vfs-256k.trace', 256 * 1024, 0x6832412),
          await seededFile(cwd, 'omit-vfs-generated.generated/omit-vfs-256k-plus-one', 256 * 1024 + 1, 0x765412f),
          await seededFile(cwd, 'omit-vfs-pressure.tmp', pressureBytes, 0x35ac71a),
          await seededFile(cwd, sharedPath, shared.size, 0x4536291),
        );
        const mainlineSampleCount = hidden.length;
        assert.equal(hidden.at(-1)?.sha256, shared.sha256);
        const assertLive = async () => {
          const observations = [];
          for (let index = 0; index < mainlineSampleCount; index++) {
            const { path, size, sha256 } = hidden[index]!;
            const observed = await digestFile(join(cwd, path));
            assert.deepEqual(observed, { bytes: size, digest: sha256 }, path);
            observations.push({ path, ...observed });
          }
          return observations;
        };
        file(cwd, 'ordinary-draft.txt', ordinary);
        const binding = team(root, name).workspace!;
        assert(binding.baselineId);
        const nativeGroup = nativeWorkspaceGroup(groupId, binding.nativeScope);
        const ordinaryDigest = digest(ordinary);
        const auto = await until('No ordinary published automatic checkpoint before preflight', () => {
          const tail = stoppedWorkspaceTail(root, binding.baselineId!, nativeGroup);
          if (tail?.id && !tail.dirty && bytes(join(control(root), 'checkpoints'), `${tail.id}.checkpoint`).includes(ordinaryDigest)) return tail;
        });
        const filled = await workspace.stats?.();
        assert(filled && filled.temporaryWriteBytes > before.temporaryWriteBytes && filled.temporaryFileHighWaterBytes > 0,
          'The live mounted pressure did not produce measured backing writes');
        const live = await assertLive();
        const reread = await workspace.stats?.();
        assert(reread && reread.temporaryReadBytes > filled.temporaryReadBytes, 'The mounted reread did not fetch any spilled bytes');
        audit().check('first-automatic-refresh', true);
        ctx.record('pressure-and-reread', { inputs: hidden.map(({ path, size, sha256, prefix }) => ({ path, size, sha256, prefix: prefix.toString('hex') })),
          legal: { path: shared.path, size: shared.size, sha256: shared.sha256 }, before, filled, reread, auto, live });
        file(cwd, 'pkg/keep.tmp', 'negated');
        file(cwd, 'tracked.tmp', 'tracked and edited');
        const preflight = await workspace.capture(groupId, []);
        noIgnoredPoint(preflight);
        ctx.record('preflight-result', { id: preflight.id, seq: preflight.seq, changes: preflight.changes, revisions: preflight.revisions });
        audit().check('after-preflight', true);
        const paths = [...hidden.map(sample => sample.path), 'pkg/keep.tmp', 'tracked.tmp'];
        const saved = await coordinator.execute('project', saveArgs('scoped-ignore-save', paths));
        report(saved, { state: 'saved', paths: ['pkg/keep.tmp', 'tracked.tmp'] });
        ctx.record('explicit-save', { request: { paths }, saved });
        audit().check('after-explicit-save');
        await createGroup(coordinator, incomingGroup, 'IncomingExpert', successorExpert, coldReaderExpert);
        let writerCwd: string | undefined;
        await dispatch(coordinator, [item('IncomingExpert')], async expert => {
          writerCwd = expert.ctx.cwd;
          incomingBranch = group(root, name, incomingGroup).groupId;
          assert.notEqual(writerCwd, cwd);
          absent(writerCwd, ...hidden.map(input => input.path), 'ordinary-draft.txt');
          const sample = await seededFile(writerCwd, expertPath, 256 * 1024 + 1, 0xa236bb1);
          hidden.push(sample);
          file(writerCwd, 'incoming.txt', 'unrelated merge');
          const result = await expert.execute('handoff', pushArgs('incoming-push', ['incoming.txt', expertPath]));
          report(result, { state: 'succeeded', disposition: 'merged',
            save: { state: 'saved', paths: ['incoming.txt'] }, push: { paths: ['incoming.txt'] } });
          const live = await digestFile(join(writerCwd, expertPath));
          assert.deepEqual(live, { bytes: sample.size, digest: sample.sha256 });
          ctx.record('unrelated-submit', { cwd: writerCwd, branch: incomingBranch, actor: expert.ctx.agent.id, result,
            incoming: text(writerCwd, 'incoming.txt'), ignored: { path: expertPath, ...live, prefix: sample.prefix.toString('hex') } });
        })[0]!;
        await dispatch(coordinator, [item(successorExpert)], async successor => {
          const sameBranch = group(root, name, incomingGroup).groupId;
          assert.equal(sameBranch, incomingBranch);
          assert.equal(successor.ctx.cwd, writerCwd);
          const sample = hidden.at(-1)!;
          assert.equal(sample.path, expertPath);
          const live = await digestFile(join(successor.ctx.cwd, expertPath));
          assert.deepEqual(live, { bytes: sample.size, digest: sample.sha256 });
          assert.equal(text(successor.ctx.cwd, 'incoming.txt'), 'unrelated merge');
          ctx.record('expert-ephemeral-after-departure', { cwd: successor.ctx.cwd, branch: sameBranch,
            actor: successor.ctx.agent.id, path: expertPath, ...live, committed: text(successor.ctx.cwd, 'incoming.txt') });
        })[0]!;
        absent(cwd, expertPath);
        assert.equal(text(cwd, 'incoming.txt'), 'unrelated merge');
        assert.equal(text(cwd, 'ordinary-draft.txt'), ordinary);
        ctx.record('live-after-expert-exit', { visible: await assertLive(), incoming: text(cwd, 'incoming.txt'), draft: text(cwd, 'ordinary-draft.txt') });
        audit().check('after-expert-exit-and-merge');
        assert.deepEqual(audit().events.slice(eventCutoff).filter(({ name }) => !name || name !== shared.sha256), [],
          'A loose-object temporary or publication event occurred while only inline legal and ignored updates were expected');
      })[0]!;
      await stopped(root, name);
      audit().check('after-unmount');
      await dispatch(main, [item(name)], async coordinator => {
        const { status } = await observedMount(ctx, 'ignore-cold-remount', root, name, coordinator);
        assert.notEqual(status.instance, opened);
        const cwd = coordinator.ctx.cwd;
        absent(cwd, ...hidden.map(input => input.path), 'omit-vfs-generated.generated');
        const restored = Object.fromEntries(['ordinary-draft.txt', 'pkg/keep.tmp', 'tracked.tmp', 'incoming.txt'].map(path => [path, text(cwd, path)]));
        assert.deepEqual(restored, { 'ordinary-draft.txt': ordinary, 'pkg/keep.tmp': 'negated', 'tracked.tmp': 'tracked and edited', 'incoming.txt': 'unrelated merge' });
        const sameBody = hidden.find(input => input.path === sharedPath);
        assert(sameBody);
        assert.deepEqual(await digestFile(join(cwd, 'already-stored.bin')), { bytes: sameBody.size, digest: sameBody.sha256 });
        ctx.record('cold-mount-files', { restored, absent: hidden.map(input => input.path) });
        await dispatch(coordinator, [item(coldReaderExpert)], async reader => {
          const restoredBranch = group(root, name, incomingGroup).groupId;
          assert.equal(restoredBranch, incomingBranch);
          assert.notEqual(reader.ctx.cwd, cwd);
          assert.equal(text(reader.ctx.cwd, 'incoming.txt'), 'unrelated merge');
          absent(reader.ctx.cwd, expertPath);
          ctx.record('cold-expert-branch', { cwd: reader.ctx.cwd, branch: restoredBranch, provider: status.instance,
            actor: reader.ctx.agent.id, committed: text(reader.ctx.cwd, 'incoming.txt'), absent: [expertPath] });
        })[0]!;
        audit().check('after-cold-reopen');
      })[0]!;
      await stopped(root, name);
      const sincePublication = audit().events.slice(eventCutoff);
      const sameBody = hidden.find(input => input.path === sharedPath);
      assert(sameBody);
      assert.deepEqual(sincePublication.filter(({ name }) => !name || name !== sameBody.sha256), [],
        'A loose-object event appeared during cleanup/reopen');
      assert(!audit().watchError());
      ctx.record('loose-object-events', { initial: audit().events.slice(0, eventCutoff), afterPositiveControl: sincePublication });
    } finally { auditor?.[Symbol.dispose](); }
  });
}

async function rulesCase(ctx: VfsCaseContext, fixture: VfsFixture) {
  const root = fixture.folder();
  const name = 'VfsRulesTeam';
  const oldRules = '*.tmp\n';
  const promotedRules = '*.tmp\n!allow.tmp\nlater.txt\n';
  const lastRules = `${promotedRules}*.bin\n`;
  repository(root, { '.gitignore': oldRules, 'source.txt': 'saved source bytes' });
  const head = gitText(root, 'rev-parse', 'HEAD');
  const index = indexImage(root);
  assert(index);
  const seen = new Map<string, string>();
  function manifests(label: string) {
    for (const path of manifestFiles(root)) {
      const checksum = digest(bytes(join(control(root), 'checkpoints'), path));
      assert(!seen.has(path) || seen.get(path) === checksum, `Checkpoint ID ${path} changed its immutable manifest`);
      seen.set(path, checksum);
    }
    ctx.record(label, Object.fromEntries(seen));
  }
  await fixture.main(root, async main => {
    await dispatch(main, [item(name)], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      const { workspace, groupId } = await observedMount(ctx, 'rules-first-mount', root, name, coordinator);
      file(cwd, 'allow.tmp', 'promoted by negation');
      file(cwd, 'rename.tmp', 'promoted by rename');
      file(cwd, 'later.txt', 'ordinary at first');
      const initial = await until('Expected initial ordinary draft to be automatically captured',
        () => containsCheckpointDigest(root, digest('ordinary at first')));
      file(cwd, '.gitignore', promotedRules);
      file(cwd, 'later.txt', 'later ignored edit');
      renameSync(join(cwd, 'rename.tmp'), join(cwd, 'allowed.txt'));
      const promoted = await coordinator.execute('project', saveArgs('promote', ['allow.tmp', 'allowed.txt', 'later.txt']));
      report(promoted, { state: 'saved', paths: ['allow.tmp', 'allowed.txt'] });
      const before = await workspace.inspect(groupId, ['source.txt', 'allow.tmp', 'allowed.txt']);
      assert(before.every(Boolean));
      assert.equal(new Set(before.map(entry => entry?.fileId)).size, before.length);
      const savedHead = team(root, name).workspace!.head;
      renameSync(join(cwd, 'source.txt'), join(cwd, 'target.bin'));
      const checkpoint = await coordinator.execute('project', saveArgs('move-ordinary-draft', []));
      report(checkpoint, { state: 'no_change', head: savedHead, paths: [] });
      assert(!Object.hasOwn(checkpoint as object, 'commitId'));
      const moved = await workspace.inspect(groupId, ['source.txt', 'target.bin']);
      assert.equal(moved[0], null);
      assert.equal(moved[1]?.fileId, before[0]?.fileId);
      assert.equal(text(cwd, 'target.bin'), 'saved source bytes');
      assert.equal(text(cwd, '.gitignore'), promotedRules);
      assert.equal(text(cwd, 'later.txt'), 'later ignored edit');
      const catalog = objectInventory(root);
      assert(catalog.cas.some(row => row.digest === digest('ordinary at first')));
      assert(!catalog.cas.some(row => row.digest === digest('later ignored edit')));
      ctx.record('rule-promotion-and-empty-selection', { initial, promoted, checkpoint, before, moved, catalog });
      manifests('before-first-rules-remount');
    })[0]!;
    await stopped(root, name);
    await dispatch(main, [item(name)], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      const { workspace, groupId } = await observedMount(ctx, 'rules-second-mount', root, name, coordinator);
      absent(cwd, 'source.txt', 'rename.tmp', 'later.txt');
      assert.equal(text(cwd, 'target.bin'), 'saved source bytes');
      assert.equal(text(cwd, 'allow.tmp'), 'promoted by negation');
      assert.equal(text(cwd, 'allowed.txt'), 'promoted by rename');
      assert.equal(text(cwd, '.gitignore'), promotedRules);
      file(cwd, '.gitignore', lastRules);
      const savedHead = team(root, name).workspace!.head;
      const ignored = await coordinator.execute('project', saveArgs('ignore-restored-target', ['source.txt', 'target.bin']));
      report(ignored, { state: 'no_change', head: savedHead, paths: [] });
      assert.equal(text(cwd, 'target.bin'), 'saved source bytes');
      absent(cwd, 'source.txt');
      const preflight = await workspace.capture(groupId, []);
      assert(!preflight.changes.some(change => ['source.txt', 'target.bin'].includes(change.path)));
      assert(!preflight.revisions.some(change => change.path === 'target.bin'));
      ctx.record('restored-target-becomes-ignored', { ignored, preflight, observed: text(cwd, 'target.bin') });
      manifests('after-rule-invalidates-restored-move');
    })[0]!;
    await stopped(root, name);
    await dispatch(main, [item(name)], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      assert.equal(text(cwd, 'source.txt'), 'saved source bytes');
      assert.equal(text(cwd, '.gitignore'), lastRules);
      absent(cwd, 'target.bin', 'later.txt');
      const start = team(root, name).workspace!.head;
      file(cwd, 'collision.bin', 'temporary mainline contents');
      file(cwd, 'side.bin', 'unrelated temporary contents');
      file(cwd, 'main-draft.txt', 'ordinary mainline draft');
      assert.equal(text(root, '.gitignore'), oldRules);
      assert.equal(text(root, 'source.txt'), 'saved source bytes');
      absent(root, 'collision.bin', 'side.bin', 'main-draft.txt');
      await dispatch(coordinator, [item('RuleCollisionExpert')], async expert => {
        assert.equal(text(expert.ctx.cwd, '.gitignore'), oldRules);
        file(expert.ctx.cwd, 'collision.bin', 'source branch contents');
        const request = pushArgs('replay-after-ephemeral-conflict');
        const pending = await expert.execute('handoff', request);
        report(pending, { state: 'pending', disposition: 'pending', code: 'EPHEMERAL_CONFLICT', paths: ['collision.bin'],
          save: { state: 'saved', paths: ['collision.bin'] } });
        assert(!Object.hasOwn(pending as object, 'push'));
        const blocked = branchEvidence(root, name);
        const branch = blocked.groups?.find(group => group.kind === 'branch');
        assert(branch && branch.head !== branch.fork && branch.pushedHead === undefined);
        assert.equal(blocked.head, start);
        assert(!blocked.operations.some(op => op.group === branch.groupId && op.kind === 'push'));
        assert.equal(text(cwd, 'collision.bin'), 'temporary mainline contents');
        assert.equal(text(expert.ctx.cwd, 'collision.bin'), 'source branch contents');
        assert.equal(text(cwd, 'main-draft.txt'), 'ordinary mainline draft');
        renameSync(join(cwd, 'collision.bin'), join(cwd, 'moved-aside.bin'));
        const result = await expert.execute('handoff', request);
        report(result, { state: 'succeeded', disposition: 'merged', save: { head: branch.head }, push: { state: 'merged', paths: ['collision.bin'] } });
        const after = branchEvidence(root, name);
        const replay = await expert.execute('handoff', request);
        assert.deepEqual(replay, result);
        assert.deepEqual(branchEvidence(root, name), after);
        assert.equal(after.groups?.find(group => group.groupId === branch.groupId)?.pushedHead, branch.head);
        assert.equal(after.operations.filter(op => op.group === branch.groupId && op.kind === 'push').length, 1);
        assert.equal(text(cwd, 'collision.bin'), 'source branch contents');
        assert.equal(text(cwd, 'moved-aside.bin'), 'temporary mainline contents');
        assert.equal(text(cwd, 'side.bin'), 'unrelated temporary contents');
        assert.equal(text(cwd, 'main-draft.txt'), 'ordinary mainline draft');
        ctx.record('ephemeral-conflict-retry', { pending, blocked, result, replay, ledger: after, bytes: {
          merged: text(cwd, 'collision.bin'), aside: text(cwd, 'moved-aside.bin'), unrelated: text(cwd, 'side.bin'), draft: text(cwd, 'main-draft.txt') } });
      })[0]!;
      manifests('after-collision-retry');
    })[0]!;
    await stopped(root, name);
    await dispatch(main, [item(name)], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      assert.equal(text(cwd, 'collision.bin'), 'source branch contents');
      assert.equal(text(cwd, 'main-draft.txt'), 'ordinary mainline draft');
      absent(cwd, 'side.bin', 'moved-aside.bin', 'target.bin');
      manifests('after-collision-remount');
      ctx.record('cold-conflict-recovery', { merged: text(cwd, 'collision.bin'), draft: text(cwd, 'main-draft.txt'),
        filesNotRecovered: ['side.bin', 'moved-aside.bin', 'target.bin'] });
    })[0]!;
    await stopped(root, name);
  });
  assert.equal(gitText(root, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(indexImage(root), index);
  absent(root, 'collision.bin', 'main-draft.txt', 'target.bin');

  const cases = [
    'moving a delivered addition into an ignored name cannot delete its saved source or persist further edits',
    'restored draft renames becoming ignored preserve the last saved versions of new and tracked sources',
    'reusing a retired saved name across remount does not commit a move into a temporary file',
    'an ignored move preserves a replacement at the source and never aliases a child moved back out',
    'accepting a deleted temporary name elsewhere does not invalidate the expert checkpoint',
  ];
  const result = await ctx.run('move-and-protection-controls', [process.execPath, 'test', 'tests/git-ignore-storage.test.ts',
    '--test-name-pattern', `^(?:${cases.join('|')})$`], { env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });
  const output = `${result.stdout.toString()}\n${result.stderr.toString()}`;
  assert.equal(result.exitCode, 0, output);
  for (const test of cases) assert(output.includes(`(pass) ${test} `), `Test runner did not confirm the actual case ran: ${test}\n${output}`);
  assert(/^\s*5 pass\s*$/m.test(output) && /^\s*0 fail\s*$/m.test(output), output);
  ctx.record('confirmed-existing-rename-regressions', { command: 'commands/move-and-protection-controls', cases, exitCode: result.exitCode });
}
