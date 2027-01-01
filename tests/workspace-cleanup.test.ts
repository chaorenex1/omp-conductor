import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { contributionObjects, overlayTree } from '../src/collaboration/contribution-replay.ts';
import { createPlanGroup } from '../src/planning/plan.ts';
import { PosixWorktree } from '../src/publication/posix-worktree.ts';
import { deliverTeam, readTeamDelivery } from '../src/publication/team-delivery.ts';
import { deliveryRepository, gitDeliveryTeam, saveMainline } from './fixtures/team-delivery.ts';
import { listContentObjects, readContent } from '../src/storage/content-objects.ts';
import { processIdentity } from '../src/storage/process-identity.ts';
import { collectWorkspaceObjects, reclaimWorkspaceCheckpoints } from '../src/storage/workspace-collection.ts';
import { previewWorkspaceCleanup, removeWorkspaces } from '../src/storage/workspace-management.ts';
import { insertRevision, prepareVersionStart, revisionEntry } from '../src/storage/version-store.ts';
import { listTeams, openNamedTeam, openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { reconcileWorkspace, registerRecoveryCommands } from '../src/tools/recovery.ts';

const supported = ['linux', 'darwin'].includes(process.platform) || (process.platform === 'win32' && process.arch === 'x64');
type Command = Parameters<ExtensionAPI['registerCommand']>[1];

async function withProject(run: (fixture: { root: string; state: string; named: (name: string) => WorkspaceStore }) => unknown) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-workspace-cleanup-'));
  const stores: WorkspaceStore[] = [];
  try {
    writeFileSync(join(root, 'user.txt'), 'operator data\n');
    git(root, ['init', '-b', 'fixture', '--template=']).check();
    git(root, ['add', 'user.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial']).check();
    const named = (name: string) => {
      const store = openNamedTeam(root, name, `Work by ${name}`);
      stores.push(store);
      return store;
    };
    await run({ root, state: join(root, '.omp', 'conductor', 'state.db'), named });
  } finally {
    for (const store of stores) store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function register(store: WorkspaceStore, find = (_id: string) => store) {
  const commands = new Map<string, Command['handler']>();
  registerRecoveryCommands({ registerCommand(name: string, command: Command) { commands.set(name, command.handler); } } as unknown as ExtensionAPI,
    (_ctx, id) => id === undefined ? store : find(id));
  return commands;
}

function context(root: string, hasUI: boolean, messages: string[], confirm: (title: string) => boolean | Promise<boolean> = () => true) {
  return { cwd: root, hasUI, ui: {
    notify(text: string) { messages.push(text); }, async confirm(title: string) { return confirm(title); },
  } } as unknown as Parameters<Command['handler']>[1];
}

test.skipIf(!supported)('batch cleanup leaves active teams writable and releases only the final shared reference', () =>
  withProject(({ root, state, named }) => {
    const first = named('Atlas'), second = named('Birch');
    const a = first.claimCoordinator('atlas-session'), b = second.claimCoordinator('birch-session');
    const base = prepareBaseline(root);
    first.setBaseline(base, a);
    second.setBaseline(base, b);
    const refs = () => git(root, ['for-each-ref', '--format=%(refname)', 'refs/omp-conductor/baselines']).text().split('\n').filter(Boolean);
    const firstRef = refs().find(name => name.endsWith(`/${first.view().workspace!.gitProtection}`));
    const secondRef = refs().find(name => name.endsWith(`/${second.view().workspace!.gitProtection}`));
    expect(firstRef).toBeDefined();
    expect(secondRef).toBeDefined();
    expect(firstRef).not.toBe(secondRef);
    git(root, ['pack-refs', '--all']).check();
    const bytes = Buffer.from('team content in both private version graphs');
    const object = contributionObjects(root).write(bytes);
    const history = Buffer.from('recorded content with a surviving historical receipt');
    const kept = contributionObjects(root).write(history);
    first.mutate((_board, db) => {
      db.run('INSERT INTO workspace_receipts VALUES (?,?,?,?)', [a.goalId, 'fixture', 'archived-image', JSON.stringify({
        goalId: a.goalId, attemptId: 'fixture', opKey: 'archived-image', runEpoch: a.runEpoch, actorSid: a.session,
        expectedRevision: 0, payload: {}, payloadDigest: digest('{}'), kind: 'handoff', state: 'succeeded',
        result: { path: 'archived.txt', mode: 0o100644, size: history.length, object: kept },
      })]);
    }, a);
    const version = 'shared-fixture-content';
    const entries = overlayTree(base.entries, [{ path: 'result.txt', mode: 0o100644, object, size: bytes.length }]);
    for (const [store, lease] of [[first, a], [second, b]] as const) store.mutate((_board, db) => {
      insertRevision(db, prepareVersionStart(base, version, entries, lease.goalId, { kind: 'fixture', id: version }));
    }, lease);
    first.mutate(board => { board.closed = true; }, a);
    first.releaseCoordinator(a);
    const index = readFileSync(join(root, '.git', 'index'));
    const head = git(root, ['rev-parse', 'HEAD']).text();
    const preview = previewWorkspaceCleanup(root, { before: Date.now() + 60_000 });
    expect(preview.workspaces).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a.goalId, name: 'Atlas', state: 'closed', sharedBytes: expect.any(Number) }),
      expect.objectContaining({ id: b.goalId, name: 'Birch', state: 'active' }),
    ]));
    expect(removeWorkspaces(preview, new Set(preview.approvals.keys()), new Set())).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a.goalId, state: 'removed' }), expect.objectContaining({ id: b.goalId, state: 'skipped' }),
    ]));
    expect(() => openWorkspaceStore(root, a.goalId)).toThrow('not found');
    expect(refs()).toEqual([secondRef!]);
    second.verifyBaselineSources(b);
    expect(() => collectWorkspaceObjects(root)).toThrow('all writers');
    using db = new Database(state, { strict: true });
    expect(revisionEntry(db, base, version, 'result.txt', b.goalId)?.object).toBe(object);
    expect(readContent(root, object)).toEqual(bytes);
    const resumed = named('Birch');
    expect(resumed.view().workspace?.goalId).toBe(b.goalId);
    second.mutate(board => { board.closed = true; }, b);
    second.releaseCoordinator(b);
    const partial = collectWorkspaceObjects(root);
    collectWorkspaceObjects(root, partial.approval);
    expect(readContent(root, digest('operator data\n')).toString()).toBe('operator data\n');
    expect(resumed.baseline().head).toBe(head);
    const last = previewWorkspaceCleanup(root, { id: b.goalId });
    expect(last.estimatedBytes).toBeGreaterThanOrEqual(bytes.length);
    expect(removeWorkspaces(last, new Set([b.goalId]), new Set())[0]?.state).toBe('removed');
    expect(refs()).toEqual([]);
    const collection = collectWorkspaceObjects(root);
    expect(collectWorkspaceObjects(root, collection.approval).collected).toBeGreaterThan(0);
    expect(listContentObjects(root).some(item => item.digest === object)).toBe(false);
    expect(readContent(root, kept)).toEqual(history);
    expect(listTeams(root)).toEqual([]);
    const recreated = named('Birch');
    expect(recreated.view().workspace?.goalId).not.toBe(b.goalId);
    expect(readFileSync(join(root, 'user.txt'), 'utf8')).toBe('operator data\n');
    expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
  }), 15_000);

test.skipIf(!supported)('a retained delivery conflict keeps its Git-only base after cleanup, branch rewrite and Git GC', async () => {
  const root = deliveryRepository({ 'same.txt': 'original line\n' });
  try {
    const team = await gitDeliveryTeam(root, 'Conflicted');
    const { store, lease, baseline } = team;
    const id = lease.goalId;
    const original = baseline.entries.find(entry => entry.path === 'same.txt')!.object!;
    try {
      saveMainline(team, { 'same.txt': 'team edit\n' });
      writeFileSync(join(root, 'same.txt'), 'operator edit\n');
      expect(await deliverTeam(store, lease, undefined, 'overlap')).toMatchObject({
        state: 'conflict', conflicts: [{ base: { path: 'same.txt', object: original } }],
      });
      expect(listContentObjects(root).find(item => item.digest === original)?.kind).toBe('git');
      store.releaseCoordinator(lease);
    } finally { store.close(); }
    const preview = previewWorkspaceCleanup(root, { id });
    expect(removeWorkspaces(preview, new Set([id]), new Set([id]))[0]).toMatchObject({ state: 'removed' });
    expect(reclaimWorkspaceCheckpoints(root).pending).toEqual([]);
    git(root, ['update-ref', '-d', 'refs/heads/fixture', baseline.head!]).check();
    git(root, ['add', '--', 'same.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'rewrite']).check();
    git(root, ['reflog', 'expire', '--expire=now', '--all']).check();
    git(root, ['gc', '--prune=now']).check();
    const sweep = collectWorkspaceObjects(root);
    collectWorkspaceObjects(root, sweep.approval);
    using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
    expect(readTeamDelivery(db, id, 'overlap')?.conflicts[0]?.base?.object).toBe(original);
    expect(readContent(root, original).toString()).toBe('original line\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);

test.skipIf(!supported)('cleanup refuses a substituted symbolic Git pin and retries retirement from the committed archive', () =>
  withProject(({ root, state, named }) => {
    const team = named('Atlas');
    const lease = team.claimCoordinator('atlas');
    const baseline = prepareBaseline(root);
    team.setBaseline(baseline, lease);
    team.releaseCoordinator(lease);
    const ref = git(root, ['for-each-ref', '--format=%(refname)', 'refs/omp-conductor/baselines']).text();
    const preview = previewWorkspaceCleanup(root, { id: lease.goalId });
    git(root, ['symbolic-ref', ref, baseline.targetRef]).check();
    expect(removeWorkspaces(preview, new Set([lease.goalId]), new Set())[0]).toMatchObject({
      state: 'removed', reason: expect.stringContaining('protection retirement pending'),
    });
    expect(git(root, ['symbolic-ref', ref]).text()).toBe(baseline.targetRef);
    expect(reclaimWorkspaceCheckpoints(root).pending[0]?.reason).toContain(ref);
    git(root, ['symbolic-ref', '--delete', ref]).check();
    git(root, ['update-ref', ref, baseline.head!]).check();
    using db = new Database(state, { strict: true });
    db.exec(`CREATE TRIGGER interrupt_git_retirement BEFORE DELETE ON workspace_git_protections
      BEGIN SELECT RAISE(ABORT, 'retirement interrupted'); END`);
    expect(reclaimWorkspaceCheckpoints(root).pending[0]?.reason).toContain('retirement interrupted');
    expect(git(root, ['show-ref', '--exists', ref]).code).toBe(2);
    db.exec('DROP TRIGGER interrupt_git_retirement');
    expect(reclaimWorkspaceCheckpoints(root).pending).toEqual([]);
    expect(db.query('SELECT id FROM workspace_git_protections').all()).toEqual([]);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head!);
  }));

test.skipIf(!supported)('cleanup previews without interaction, pins approvals, and skips unsettled delivery', () =>
  withProject(async ({ root, state, named }) => {
    const store = named('Atlas');
    const id = store.view().workspace!.goalId;
    const handler = register(store).get('workspace')!;
    const messages: string[] = [];
    let confirmations = 0;
    await handler(`clean ${id}`, context(root, true, messages, () => { confirmations++; return true; }));
    expect(messages.at(-1)).toContain('No team named');
    await handler('clean Atlas', context(root, false, messages, () => { confirmations++; return true; }));
    expect(confirmations).toBe(0);
    expect(messages.at(-1)).toContain('team "Atlas"');
    expect(listTeams(root)).toHaveLength(1);
    await handler('clean Atlas', context(root, true, messages, () => false));
    expect(listTeams(root)).toHaveLength(1);
    const stale = previewWorkspaceCleanup(root, { id });
    const lease = store.claimCoordinator('resumed-atlas');
    store.releaseCoordinator(lease);
    expect(removeWorkspaces(stale, new Set([id]), new Set())[0]).toMatchObject({ state: 'skipped', reason: expect.stringContaining('changed') });
    using db = new Database(state, { strict: true });
    db.run(`UPDATE goals SET snapshot=json_set(snapshot,'$.board.teamDeliveryPending',json(?)) WHERE json_extract(snapshot,'$.board.workspace.goalId')=?`,
      [JSON.stringify({ id: 'pending', runEpoch: lease.runEpoch, state: 'applying' }), id]);
    const protectedWorkspace = previewWorkspaceCleanup(root, { id });
    expect(protectedWorkspace.workspaces[0]?.blockers).toContain('An unfinished delivery or operation receipt requires its original recovery.');
    expect(removeWorkspaces(protectedWorkspace, new Set([id]), new Set())[0]?.state).toBe('skipped');
    expect(listTeams(root)).toHaveLength(1);
  }));

test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('cleanup respects the native provider lease even without a recorded provider', () =>
  withProject(({ root, named }) => {
    const team = named('Atlas');
    const id = team.view().workspace!.goalId;
    const initial = previewWorkspaceCleanup(root, { id });
    const directory = join(root, '.omp', 'conductor');
    const name = `workspace-${id}.lock`;
    writeFileSync(join(directory, name), '');
    const control = new PosixWorktree(directory);
    try {
      const handle = control.child(control.rootFd, name, 'update')!;
      try {
        control.serialize(handle);
        expect(removeWorkspaces(initial, new Set([id]), new Set())[0]).toMatchObject({
          state: 'skipped', reason: expect.stringContaining('native provider lease'),
        });
        expect(listTeams(root)).toHaveLength(1);
      } finally { closeSync(handle); }
    } finally { control.close(); }
    const stopped = previewWorkspaceCleanup(root, { id });
    expect(removeWorkspaces(stopped, new Set([id]), new Set())[0]?.state).toBe('removed');
    expect(existsSync(join(directory, name))).toBe(true);
  }));

function nativeDraft(root: string, baseline: string, group: string, size: number, object: string) {
  const number = (n: number) => { const result = Buffer.alloc(8); result.writeBigUInt64LE(BigInt(n)); return result; };
  const text = (s: string) => { const bytes = Buffer.from(s); return Buffer.concat([number(bytes.length), bytes]); };
  const body = Buffer.concat([Buffer.from('OMPC02'), text(baseline), text(group), number(1), number(1), number(5), number(1),
    text('draft.txt'), text(object), number(size), number(0o100644), number(4), number(1), Buffer.of(1), number(0)]);
  const id = digest(body), key = digest(`${baseline}\0${group}`);
  const tail = Buffer.concat([Buffer.from('OMPT01'), number(1), number(1), text(id), Buffer.of(1)]);
  const dir = join(root, '.omp', 'conductor', 'checkpoints');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${key}.lease`), '');
  writeFileSync(join(dir, `${key}.tail`), Buffer.concat([tail, Buffer.from(digest(tail))]));
  writeFileSync(join(dir, `${id}.receipt`), id);
  const checkpoint = join(dir, `${id}.checkpoint`);
  writeFileSync(checkpoint, body);
  return { checkpoint, tail: join(dir, `${key}.tail`) };
}

test.skipIf(!supported)('dirty native drafts require per-team discard and checkpoint cleanup resumes after an interrupted commit', () =>
  withProject(async ({ root, state, named }) => {
    const team = named('Atlas');
    const lease = team.claimCoordinator('atlas'), id = lease.goalId;
    const base = prepareBaseline(root);
    team.setBaseline(base, lease);
    team.mutate(board => { createPlanGroup(board, 'draftgroup'); board.closed = true; }, lease);
    team.releaseCoordinator(lease);
    const stale = previewWorkspaceCleanup(root, { id });
    const bytes = Buffer.from('private native draft data');
    const object = contributionObjects(root).write(bytes);
    const native = nativeDraft(root, base.tree, `${id}:draftgroup`, bytes.length, object);
    expect(removeWorkspaces(stale, new Set([id]), new Set())[0]).toMatchObject({ state: 'skipped', reason: expect.stringContaining('changed') });
    const messages: string[] = [];
    const handler = register(team).get('workspace')!;
    await handler('clean Atlas', context(root, true, messages, title => title !== 'Discard undelivered workspace data?'));
    expect(messages.at(-1)).toContain('Discard of undelivered work was not confirmed');
    expect(messages.at(-1)).toContain('Atlas');
    expect(messages.at(-1)).not.toContain(id);
    expect(existsSync(native.checkpoint)).toBe(true);
    const preview = previewWorkspaceCleanup(root, { id });
    expect(preview.workspaces[0]?.losses.join(' ')).toContain('unconfirmed checkpoint');
    expect(removeWorkspaces(preview, new Set([id]), new Set([id]))[0]?.state).toBe('removed');
    using db = new Database(state, { strict: true });
    db.exec(`CREATE TRIGGER interrupt_checkpoint_retirement BEFORE UPDATE OF snapshot ON goals
      BEGIN SELECT RAISE(ABORT, 'checkpoint retirement interrupted'); END`);
    expect(reclaimWorkspaceCheckpoints(root).pending[0]?.reason).toContain('checkpoint retirement interrupted');
    expect(previewWorkspaceCleanup(root).pendingCheckpoints).toEqual([id]);
    expect(existsSync(native.tail)).toBe(false);
    expect(existsSync(native.checkpoint)).toBe(false);
    db.exec('DROP TRIGGER interrupt_checkpoint_retirement');
    expect(reclaimWorkspaceCheckpoints(root)).toEqual({ released: 0, pending: [] });
    const collect = collectWorkspaceObjects(root);
    collectWorkspaceObjects(root, collect.approval);
    expect(listContentObjects(root).some(item => item.digest === object)).toBe(false);
  }));

test.skipIf(!supported)('recovery status shows coordinator names and an ambiguous mutation never selects latest', () =>
  withProject(async ({ root, named }) => {
    const first = named('Atlas'), second = named('Birch');
    const a = first.view().workspace!.goalId, b = second.view().workspace!.goalId;
    const selected: string[] = [];
    const handler = register(first, id => { selected.push(id); return id === a ? first : second; }).get('reconcile')!;
    const messages: string[] = [];
    const ctx = context(root, false, messages);
    await handler('', ctx);
    expect(selected).toEqual([]);
    expect(messages.at(-1)).toContain('Select a team name');
    await handler(`status ${b}`, ctx);
    expect(messages.at(-1)).toContain('No team named');
    await handler('status Birch', ctx);
    expect(selected).toEqual([b]);
    expect(messages.at(-1)).toContain('coordinator name "Birch"');
    expect(messages.at(-1)).not.toContain('"Atlas"');
    const unavailable = register(first, () => { throw new Error('Cannot open workspace'); }).get('reconcile')!;
    await unavailable('status Birch', ctx);
    expect(messages.at(-1)).toContain('Birch');
    expect(messages.at(-1)).not.toContain(b);
    expect(messages.at(-1)).toContain('Cannot open workspace');
  }));

test.skipIf(!supported)('a team named status can be selected without changing the read-only status command', () =>
  withProject(async ({ root, named }) => {
    const team = named('status');
    const other = named('Other');
    const messages: string[] = [];
    const id = team.view().workspace!.goalId;
    const handler = register(other, key => key === id ? team : other).get('reconcile')!;
    const ctx = context(root, false, messages);
    await handler('status', ctx);
    expect(messages.at(-1)).toContain('Team "Other"');
    await handler('recover status', ctx);
    expect(messages.at(-1)).toContain('Team "status"');
    expect(messages.at(-1)).not.toContain('Team "Other"');
  }));

test.skipIf(!supported)('only a proven stopped launch controller can settle an ownerless current-epoch job record', () =>
  withProject(async ({ root, state, named }) => {
    const store = named('Atlas');
    const lease = store.claimCoordinator('atlas');
    const original = processIdentity(process.pid);
    store.mutate(board => {
      board.hostMainSid = 'original-main';
      board.workspace!.coordinatorLaunch = {
        id: 'launch-atlas', runEpoch: lease.runEpoch, parent: 'original-main', member: 'original-main.Atlas',
        callId: 'dispatch-atlas', itemIndex: 0, phase: 'admitted', controller: { pid: process.pid, identity: original },
      };
    }, lease);
    store.releaseCoordinator(lease);
    const id = lease.goalId;
    await reconcileWorkspace(store);
    expect(store.view().workspace?.coordinatorLaunch?.phase).toBe('admitted');
    expect(previewWorkspaceCleanup(root, { id }).approvals.size).toBe(0);
    // A reused PID with a different creation identity proves the original controller is stopped.
    using db = new Database(state, { strict: true });
    db.run(`UPDATE goals SET snapshot=json_set(snapshot,'$.board.workspace.coordinatorLaunch.controller.identity',?)
      WHERE json_extract(snapshot,'$.board.workspace.goalId')=?`, [original === '1' ? '2' : '1', id]);
    expect(await reconcileWorkspace(store)).toMatchObject({ state: 'launch_settled' });
    expect(store.view().workspace?.coordinatorLaunch?.phase).toBe('settled');
    expect(previewWorkspaceCleanup(root, { id }).approvals.has(id)).toBe(true);
  }));
