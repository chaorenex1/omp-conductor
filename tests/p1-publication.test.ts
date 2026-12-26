import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { ContributionError, fragmentHistory, ledger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { contributionObjects } from '../src/collaboration/contribution-replay.ts';
import { acquireBranchFence, beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { mainlineSteps } from '../src/publication/external-input.ts';
import { branchWakeVersion } from '../src/workspace/operation-queue.ts';
import { bindAttempt, createPlanGroup, createPlanTicket, reservePlan, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { assertWorktreePublicationClear, publishContribution, type PublicationPayload } from '../src/publication/publication.ts';
import { assertNoPendingPublication, publicationPlan } from '../src/publication/publication-state.ts';
import { mountWorkspace, WorkspaceError, type Workspace } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceStore } from '../src/storage/workspace-store.ts';

const live = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');
const timeout = 20_000;
const tracked = ['first.txt', 'second.txt', 'other.txt'];
const bytes = (root: string, path: string) => readFileSync(join(root, path), 'utf8');
const before = { 'first.txt': 'one=0\nseparator: north\nthree=0\n', 'second.txt': 'second=0\n', 'other.txt': 'other=0\n' };
const payload: PublicationPayload = { outcome: 'ready', summary: 'Verified fixture change', evidence: ['fixture verification'] };

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-publication-'));
  try {
    git(root, ['init', '-b', 'fixture']).check();
    for (const [path, value] of Object.entries(before)) writeFileSync(join(root, path), value);
    git(root, ['add', '--', ...tracked]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    return prepareBaseline(root);
  } catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
}

interface Fixture { baseline: Baseline; store: WorkspaceStore; workspace: Workspace; a: SharedAssignment; b: SharedAssignment }
async function mounted(groups: readonly [string, string], run: (fixture: Fixture) => Promise<void>, submissionCheck?: string) {
  const baseline = repository();
  const store = openWorkspaceStore(baseline.root, 'isolated');
  let workspace: Workspace | undefined;
  try {
    store.start('Protected publication fixture');
    const lease = store.claimCoordinator('fixture');
    store.setBaseline(baseline, lease);
    const roles = { writer: 'Fixture writer' };
    const ids = store.mutate(board => {
      for (const group of new Set(groups)) createPlanGroup(board, group);
      return groups.map((group, i) => createPlanTicket(board, {
        group, title: `Fixture ${i}`, taskSummary: `Work${i}`, reviewSummary: `Review${i}`, brief: 'Edit within the fixture scope.',
        reviewer: '', role: 'writer', access: 'produce', criteria: ['Keep unrelated edits.'], resources: tracked, depends: [],
        ...(i === 0 && submissionCheck ? { submissionCheck } : {}),
      }, roles).id);
    }, lease);
    workspace = await mountWorkspace(baseline, lease.runEpoch);
    const roots = new Map<string, { cwd: string; rootIdentity: string }>();
    for (const group of new Set(groups)) roots.set(group, await recoverGroup(store, workspace, group));
    const [a, b] = store.mutate((board, db) => reservePlan(board, db, ids, lease.session, roles).map(attempt => {
      const root = roots.get(attempt.group)!;
      return bindAttempt(board, startAttempt(board, attempt, root.cwd, root.rootIdentity), `fixture-${attempt.id}`);
    }), lease);
    await run({ baseline, store, workspace, a: a!, b: b! });
  } finally {
    try { await workspace?.close(); }
    finally { store.close(); rmSync(baseline.root, { recursive: true, force: true }); }
  }
}

async function save(fixture: Fixture, attempt: SharedAssignment, path: string, value: string) {
  const key = crypto.randomUUID();
  await beginOperation(fixture.store, fixture.workspace, attempt, key, [path]);
  writeFileSync(join(attempt.cwd!, path), value);
  const result = await endOperation(fixture.store, fixture.workspace, attempt, key, true);
  expect(result.status).toBe('succeeded');
  return result.changes[0]!;
}

function contributionIntent(store: WorkspaceStore, attempt: SharedAssignment): WorkspaceIntent {
  const workspace = store.view().workspace!;
  return { goalId: workspace.goalId, runEpoch: workspace.runEpoch, actorSid: attempt.sid!,
    kind: 'contribution', expectedRevision: workspace.goalRev, attemptId: attempt.attemptId, opKey: crypto.randomUUID(),
    authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity };
}

live('automatically lands an entire batch while preserving unselected drafts, HEAD and the index', async () => {
  await mounted(['team', 'team'], async fixture => {
    const { baseline, store, workspace, a, b } = fixture;
    const index = readFileSync(baseline.repository.indexPath);
    const retained = await save(fixture, b, 'other.txt', 'unselected teammate\n');
    await save(fixture, a, 'first.txt', 'first landed\n');
    await save(fixture, a, 'second.txt', 'second landed\n');
    const intent = contributionIntent(store, a);
    expect(bytes(baseline.root, 'first.txt')).toBe(before['first.txt']);
    expect(bytes(baseline.root, 'second.txt')).toBe(before['second.txt']);
    const response = await publishContribution(store, workspace, a, intent, payload);
    expect(response).toMatchObject({ state: 'succeeded', result: { disposition: 'published', paths: ['first.txt', 'second.txt'], sealed: false } });
    expect(bytes(baseline.root, 'first.txt')).toBe('first landed\n');
    expect(bytes(baseline.root, 'second.txt')).toBe('second landed\n');
    expect(bytes(baseline.root, 'other.txt')).toBe(before['other.txt']);
    expect(bytes(a.cwd!, 'other.txt')).toBe('unselected teammate\n');
    expect(ledger(store, a.group, tx => fragmentHistory(tx)).map(({ id, attemptId }) => ({ id, attemptId })))
      .toEqual([{ id: retained.id, attemptId: b.attemptId }]);
    expect(git(baseline.root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
    const [batch] = store.view().publications!;
    expect(batch!.diskReceipts.map(receipt => receipt.path)).toEqual(['first.txt', 'second.txt']);
    expect(store.view().workspace!.head).toBe(batch!.publishedRev);
    expect(store.view().tickets.find(ticket => ticket.id === a.id)?.active?.attemptId).toBe(a.attemptId);
    expect(store.beginIntent(intent, payload)).toEqual({ created: false, receipt: response });
    assertWorktreePublicationClear(baseline);
  });
}, timeout);

live('adopts disjoint post-baseline Git layers before the real submission check, then publishes only team bytes', async () => {
  const key = 'OMP_CONDUCTOR_P0_CHECKS', registry = process.env[key];
  process.env[key] = JSON.stringify({ 'requires-current-user-layers': [process.execPath, '--no-env-file', '--eval',
    `const fs = require('node:fs'); const text = fs.readFileSync('first.txt','utf8');
     if (!text.includes('one=1') || !text.includes('separator: user-unstaged') || !text.includes('three=2')) process.exit(9);`] });
  try {
    await mounted(['team', 'team'], async fixture => {
      const { baseline, store, workspace, a, b } = fixture;
      const original = before['first.txt'];
      const staged = original.replace('one=0', 'one=1');
      const user = staged.replace('separator: north', 'separator: user-unstaged');
      const combined = user.replace('three=0', 'three=2');
      const privateDraft = await save(fixture, b, 'second.txt', 'teammate private draft\n');
      const selected = await save(fixture, a, 'first.txt', original.replace('three=0', 'three=2'));
      writeFileSync(join(baseline.root, 'first.txt'), staged);
      git(baseline.root, ['add', '--', 'first.txt']).check();
      writeFileSync(join(baseline.root, 'first.txt'), user);
      const index = readFileSync(baseline.repository.indexPath);

      const receipt = await publishContribution(store, workspace, a, contributionIntent(store, a), payload);
      expect(receipt).toMatchObject({ state: 'succeeded', result: { disposition: 'published', selectedIds: [selected.id],
        checks: [{ name: 'requires-current-user-layers', outcome: 'passed' }] } });
      const board = store.view();
      const [external, land] = mainlineSteps(board, baseline.tree, board.workspace!.head!);
      if (!external || 'batchId' in external || !land || !('batchId' in land)) throw new Error('Missing split external/team lineage.');
      const objects = contributionObjects(baseline.root);
      const text = (entry: NonNullable<typeof land.files[number]['after']>) => objects.read(entry).toString();
      expect(external.files.map(file => [file.path, text(file.before!), text(file.after!)]))
        .toEqual([['first.txt', original, user]]);
      expect(land.files.map(file => [file.path, text(file.before!), text(file.after!)]))
        .toEqual([['first.txt', user, combined]]);
      expect(land.fragments.map(fragment => [fragment.id, fragment.attemptId])).toEqual([[selected.id, a.attemptId]]);
      expect(bytes(baseline.root, 'first.txt')).toBe(combined);
      expect(bytes(a.cwd!, 'first.txt')).toBe(combined);
      expect(bytes(a.cwd!, 'second.txt')).toBe('teammate private draft\n');
      expect(bytes(baseline.root, 'second.txt')).toBe(before['second.txt']);
      expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
      expect(git(baseline.root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
      expect(ledger(store, a.group, tx => fragmentHistory(tx)).map(fragment => fragment.id)).toEqual([privateDraft.id]);
      const final = store.view().workspace!.head;
      await save(fixture, a, 'first.txt', combined.replace('separator: user-unstaged', 'separator: north'));
      await save(fixture, a, 'other.txt', 'other team work must not land\n');
      const snapshot = workspace.snapshot.bind(workspace);
      let previews = 0;
      workspace.snapshot = (id, changes) => { previews++; return snapshot(id, changes); };
      const undo = await publishContribution(store, workspace, a, contributionIntent(store, a), payload);
      expect(undo).toMatchObject({ state: 'aborted', result: { code: 'USER_LAYER_OVERLAP',
        conflicts: [expect.objectContaining({ paths: ['first.txt'], scope: 'external' })] } });
      expect(previews).toBe(0);
      expect(bytes(baseline.root, 'first.txt')).toBe(combined);
      expect(bytes(baseline.root, 'other.txt')).toBe(before['other.txt']);
      expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
      expect(store.view().workspace!.head).toBe(final);
      expect(store.view().publications).toHaveLength(1);
    }, 'requires-current-user-layers');
  } finally {
    if (registry === undefined) delete process.env[key];
    else process.env[key] = registry;
  }
}, timeout);

live('known overlapping edits and unknown untracked occupants block the entire batch before any check', async () => {
  await mounted(['team', 'team'], async fixture => {
    const { baseline, store, workspace, a } = fixture;
    const files = ['first.txt', 'other.txt'];
    await save(fixture, a, 'first.txt', before['first.txt'].replace('one=0', 'one=2'));
    await save(fixture, a, 'other.txt', 'team other edit\n');
    const user = before['first.txt'].replace('one=0', 'one=7');
    writeFileSync(join(baseline.root, 'first.txt'), user);
    const snapshot = workspace.snapshot.bind(workspace);
    let checks = 0;
    workspace.snapshot = (id, changes) => { checks++; return snapshot(id, changes); };
    const blocked = await publishContribution(store, workspace, a, contributionIntent(store, a), { ...payload, paths: files });
    expect(blocked).toMatchObject({ state: 'aborted', result: { code: 'EXTERNAL_CONFLICT',
      conflicts: [expect.objectContaining({ paths: ['first.txt'], scope: 'external' })] } });
    expect(bytes(baseline.root, 'first.txt')).toBe(user);
    expect(bytes(baseline.root, 'other.txt')).toBe(before['other.txt']);
    expect(store.view().workspace!.head).toBe(baseline.tree);
    expect(checks).toBe(0);

    writeFileSync(join(baseline.root, 'first.txt'), before['first.txt']);
    const path = 'own-new.txt', call = crypto.randomUUID();
    store.mutate(board => { board.tickets.find(ticket => ticket.id === a.id)!.resources = [...tracked, path]; });
    await beginOperation(store, workspace, a, call, [path]);
    writeFileSync(join(a.cwd!, path), 'planned team creation\n');
    expect((await endOperation(store, workspace, a, call, true)).status).toBe('succeeded');
    writeFileSync(join(baseline.root, path), 'untracked user occupant\n');
    const occupied = await publishContribution(store, workspace, a, contributionIntent(store, a), { ...payload, paths: [path, 'other.txt'] });
    expect(occupied).toMatchObject({ state: 'aborted', result: { code: 'STALE' } });
    expect(bytes(baseline.root, path)).toBe('untracked user occupant\n');
    expect(bytes(baseline.root, 'other.txt')).toBe(before['other.txt']);
    expect(store.view().publications).toBeUndefined();
    expect(store.view().externalInputs).toBeUndefined();
    expect(checks).toBe(0);
  });
}, timeout);

live('a failed real check does not charge the producer when the protected original input changed during the check', async () => {
  const key = 'OMP_CONDUCTOR_P0_CHECKS', registry = process.env[key];
  const checked = Promise.withResolvers<void>(), corrected = Promise.withResolvers<void>();
  using barrier = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch() { checked.resolve(); await corrected.promise; return new Response(null, { status: 204 }); },
  });
  process.env[key] = JSON.stringify({ 'physical-input-check': [process.execPath, '--no-env-file', '--eval',
    `const fs = require('node:fs');
    const text = fs.readFileSync('first.txt','utf8');
    if (text.includes('one=1')) {
      await fetch(${JSON.stringify(barrier.url.href)});
      process.exit(9);
    }
    if (!text.includes('one=7') || !text.includes('three=2')) process.exit(8);`] });
  try {
    await mounted(['team', 'team'], async fixture => {
      const { baseline, store, workspace, a } = fixture;
      const original = before['first.txt'];
      const selected = await save(fixture, a, 'first.txt', original.replace('three=0', 'three=2'));
      writeFileSync(join(baseline.root, 'first.txt'), original.replace('one=0', 'one=1'));
      const attempt = publishContribution(store, workspace, a, contributionIntent(store, a), payload);
      try {
        await Promise.race([checked.promise, attempt.then(receipt => {
          throw new Error(`Configured check did not reach its barrier: ${JSON.stringify(receipt.result)}`);
        })]);
        // The configured check is running on the old immutable snapshot. The original is not fenced.
        writeFileSync(join(baseline.root, 'first.txt'), original.replace('one=0', 'one=7'));
      } finally { corrected.resolve(); }
      const bounded = await attempt;
      expect(bounded).toMatchObject({ state: 'aborted', result: { code: 'BUSY' } });
      const board = store.view();
      expect(board.externalInputs).toHaveLength(1);
      expect(board.control?.failures ?? []).toEqual([]);
      expect(board.tickets.find(ticket => ticket.id === a.id)?.active?.attemptId).toBe(a.attemptId);
      expect(bytes(baseline.root, 'first.txt')).toBe(original.replace('one=0', 'one=7'));
      const receipt = await publishContribution(store, workspace, a, contributionIntent(store, a), payload);
      expect(receipt).toMatchObject({ state: 'succeeded', result: { disposition: 'published', selectedIds: [selected.id],
        checks: [{ name: 'physical-input-check', outcome: 'passed' }] } });
      expect(store.view().externalInputs).toHaveLength(2);
      expect(bytes(baseline.root, 'first.txt')).toBe(original.replace('one=0', 'one=7').replace('three=0', 'three=2'));
    }, 'physical-input-check');
  } finally {
    if (registry === undefined) delete process.env[key];
    else process.env[key] = registry;
  }
}, timeout);

live('screening rejects staged cancellation and overwrite of an older publication before any submission check', async () => {
  await mounted(['team', 'team'], async fixture => {
    const { baseline, store, workspace, a } = fixture;
    const original = before['first.txt'];
    const staged = original.replace('one=0', 'one=1');
    const team = original.replace('one=0', 'one=2');
    writeFileSync(join(baseline.root, 'first.txt'), staged);
    git(baseline.root, ['add', '--', 'first.txt']).check();
    writeFileSync(join(baseline.root, 'first.txt'), original);
    await save(fixture, a, 'first.txt', team);
    const snapshot = workspace.snapshot.bind(workspace);
    let previews = 0;
    workspace.snapshot = (id, changes) => { previews++; return snapshot(id, changes); };
    const blocked = await publishContribution(store, workspace, a, contributionIntent(store, a), payload);
    expect(blocked).toMatchObject({ state: 'aborted', result: { code: 'USER_LAYER_OVERLAP',
      conflicts: [expect.objectContaining({ paths: ['first.txt'], scope: 'external' })] } });
    expect(previews).toBe(0);
    expect(bytes(baseline.root, 'first.txt')).toBe(original);
    expect(store.view().externalInputs).toBeUndefined();

    git(baseline.root, ['add', '--', 'first.txt']).check();
    expect(await publishContribution(store, workspace, a, contributionIntent(store, a), payload)).toMatchObject({ state: 'succeeded' });
    const published = store.view().workspace!.head;
    const publishedPreviews = previews;
    await save(fixture, a, 'first.txt', team.replace('three=0', 'three=6'));
    const unauthorized = team.replace('one=2', 'one=9');
    writeFileSync(join(baseline.root, 'first.txt'), unauthorized);
    const lost = await publishContribution(store, workspace, a, contributionIntent(store, a), payload);
    expect(lost).toMatchObject({ state: 'aborted', result: { code: 'EXTERNAL_CONFLICT',
      conflicts: [expect.objectContaining({ paths: ['first.txt'], scope: 'external' })] } });
    expect(previews).toBe(publishedPreviews);
    expect(bytes(baseline.root, 'first.txt')).toBe(unauthorized);
    expect(store.view().workspace!.head).toBe(published);
    expect(store.view().externalInputs).toBeUndefined();
  });
}, timeout);

live('a same-key retry before preparation cannot start a second selection or abort the original', async () => {
  await mounted(['team', 'team'], async fixture => {
    const { baseline, store, workspace, a } = fixture;
    await save(fixture, a, 'first.txt', 'published by one executor\n');
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const snapshot = workspace.snapshot.bind(workspace);
    let arrivals = 0;
    workspace.snapshot = async (id, changes) => {
      if (++arrivals === 1) {
        entered.resolve();
        await resume.promise;
      }
      return snapshot(id, changes);
    };
    const intent = contributionIntent(store, a);
    const original = publishContribution(store, workspace, a, intent, payload);
    try {
      await Promise.race([entered.promise, original.then(receipt => {
        throw new Error(`Selection did not reach its snapshot barrier: ${JSON.stringify(receipt.result)}`);
      })]);
      const duplicate = await publishContribution(store, workspace, a, intent, payload);
      expect(duplicate.state).toBe('pending');
      expect(duplicate.result).toBeUndefined();
      expect(arrivals).toBe(1);
      expect(bytes(baseline.root, 'first.txt')).toBe(before['first.txt']);
      await expect(publishContribution(store, workspace, a, intent, { ...payload, summary: 'different' })).rejects.toThrow('KEY_REUSED');
      resume.resolve();
      const settled = await original;
      expect(settled.state).toBe('succeeded');
      expect(await publishContribution(store, workspace, a, intent, payload)).toEqual(settled);
      expect(store.view().publications).toHaveLength(1);
      expect(bytes(baseline.root, 'first.txt')).toBe('published by one executor\n');
    } finally { resume.resolve(); await original; }
  });
}, timeout);

live('initial publication contention waits once for a source fence and returns a real wake if it cannot drain', async () => {
  await mounted(['team', 'team'], async fixture => {
    const { baseline, store, workspace, a } = fixture;
    await save(fixture, a, 'first.txt', 'ready after source sync\n');
    const hold = await acquireBranchFence(store, workspace, a.group);
    try {
      const blocked = await publishContribution(store, workspace, a, contributionIntent(store, a), payload);
      const cursor = store.read((board, db) => branchWakeVersion(board, db, a.group));
      expect(blocked).toMatchObject({ state: 'aborted', result: { code: 'BUSY', evidence: {
        fence: 'advance', wakeOn: { type: 'branch-available', groupId: a.group, after: cursor },
      } } });
      expect(bytes(baseline.root, 'first.txt')).toBe(before['first.txt']);

      const queued = Promise.withResolvers<void>();
      const mutate = store.mutate.bind(store);
      store.mutate = (change, lease) => mutate((board, db) => {
        const result = change(board, db);
        if (db.query('SELECT 1 FROM workspace_operation_queue WHERE group_id=? AND state=\'waiting\'').get(a.group)) queued.resolve();
        return result;
      }, lease);
      const retry = publishContribution(store, workspace, a, contributionIntent(store, a), payload);
      try {
        await Promise.race([queued.promise, retry.then(receipt => {
          throw new Error(`Publication did not wait for the source fence: ${JSON.stringify(receipt.result)}`);
        })]);
        hold.release();
        expect(store.read((board, db) => branchWakeVersion(board, db, a.group))).toBeGreaterThan(cursor);
        expect(await retry).toMatchObject({ state: 'succeeded', result: { disposition: 'published' } });
        expect(bytes(baseline.root, 'first.txt')).toBe('ready after source sync\n');
      } finally {
        hold.release();
        await retry;
        store.mutate = mutate;
      }
    } finally { hold.release(); }
  });
}, timeout);

live('exhausted publication retries reuse a finalized preview or return BUSY without a fourth preview', async () => {
  await mounted(['team', 'team'], async fixture => {
    const { baseline, store, workspace, a } = fixture;
    await save(fixture, a, 'first.txt', 'bounded publication preview\n');
    const snapshot = workspace.snapshot.bind(workspace), capture = workspace.capture.bind(workspace);
    let previews = 0;
    let captures = 0;
    let beforeFinalize = true;
    workspace.snapshot = async (id, changes) => {
      const cwd = await snapshot(id, changes);
      previews++;
      captures = 0;
      if (beforeFinalize && previews <= 3) throw new ContributionError('STALE_SELECTION', 'Fixture superseded the candidate during selection.');
      return cwd;
    };
    workspace.capture = async group => {
      const point = await capture(group);
      // A preview's first capture finalizes selection; reject its first publication fence.
      if (!beforeFinalize && ++captures === 2) throw new ContributionError('STALE_SELECTION', 'Fixture superseded the first publication safe point.');
      return point;
    };
    const blocked = await publishContribution(store, workspace, a, contributionIntent(store, a), payload);
    expect(blocked).toMatchObject({ state: 'aborted', result: { code: 'BUSY', evidence: { wakeOn: { type: 'branch-available' } } } });
    expect(previews).toBe(3);
    expect(bytes(baseline.root, 'first.txt')).toBe(before['first.txt']);

    previews = 0;
    beforeFinalize = false;
    const settled = await publishContribution(store, workspace, a, contributionIntent(store, a), payload);
    expect(settled).toMatchObject({ state: 'succeeded', result: { disposition: 'published' } });
    expect(previews).toBe(3);
    expect(bytes(baseline.root, 'first.txt')).toBe('bounded publication preview\n');
  });
}, timeout);

live('the protected batch pins the Git target, loose ref and index through settlement', async () => {
  await mounted(['team', 'team'], async fixture => {
    const { baseline, store, workspace, a } = fixture;
    const { root, repository, targetRef } = baseline;
    const next = git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit-tree',
      baseline.headTree.tree, '-p', baseline.head, '-m', 'Alternate fixture target']).text();
    git(root, ['update-ref', 'refs/heads/alternate', next]).check();
    writeFileSync(join(root, 'other.txt'), 'unrelated user edit\n');
    const index = readFileSync(repository.indexPath);
    await save(fixture, a, 'first.txt', 'team update\n');
    await save(fixture, a, 'second.txt', 'second update\n');
    let attempted = false;
    const update = store.updateContribution.bind(store);
    store.updateContribution = (...args) => {
      const receipt = update(...args);
      const { result } = receipt;
      if (!attempted && result && typeof result === 'object' && 'disposition' in result && result.disposition === 'prepared') {
        attempted = true;
        expect(bytes(root, 'first.txt')).toBe(before['first.txt']);
        expect(git(root, ['symbolic-ref', 'HEAD', 'refs/heads/alternate']).code).not.toBe(0);
        expect(git(root, ['update-ref', targetRef, next, baseline.head]).code).not.toBe(0);
        expect(git(root, ['add', '--', 'other.txt']).code).not.toBe(0);
      }
      return receipt;
    };
    expect(await publishContribution(store, workspace, a, contributionIntent(store, a), payload)).toMatchObject({ state: 'succeeded' });
    expect(attempted).toBe(true);
    expect(git(root, ['symbolic-ref', 'HEAD']).text()).toBe(targetRef);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
    expect(readFileSync(repository.indexPath)).toEqual(index);
    expect(bytes(root, 'other.txt')).toBe('unrelated user edit\n');
    git(root, ['symbolic-ref', 'HEAD', 'refs/heads/alternate']).check();
    git(root, ['add', '--', 'other.txt']).check();
  });
}, timeout);

live('a late sealed receipt stays bound to its original batch after another same-base author publishes', async () => {
  await mounted(['producer', 'consumer'], async fixture => {
    const { baseline, store, workspace, a, b } = fixture;
    await save(fixture, a, 'first.txt', 'first author\n');
    await save(fixture, b, 'second.txt', 'second author\n');
    const received = Promise.withResolvers<void>();
    const allowReply = Promise.withResolvers<void>();
    workspace.notifyPublished = async () => { received.resolve(); await allowReply.promise; };
    const final: PublicationPayload = { ...payload, outcome: 'submit' };
    const firstIntent = contributionIntent(store, a);
    const late = publishContribution(store, workspace, a, firstIntent, final);
    try {
      await Promise.race([received.promise, late.then(receipt => { throw new Error(`No published notification: ${JSON.stringify(receipt.result)}`); })]);
      const firstRev = store.view().workspace!.head!;
      const secondIntent = contributionIntent(store, b);
      // Only A's transport waits; B's actual publish uses the same original disk and consumed source revision.
      workspace.notifyPublished = undefined;
      const second = await publishContribution(store, workspace, b, secondIntent, payload);
      expect(second).toMatchObject({ state: 'succeeded', result: { disposition: 'published', previousRev: firstRev } });
      expect(store.view().workspace!.head).not.toBe(firstRev);
      expect(bytes(baseline.root, 'first.txt')).toBe('first author\n');
      expect(bytes(baseline.root, 'second.txt')).toBe('second author\n');
      const firstTree = store.read((_board, db) => revisionTree(db, baseline, firstRev));
      expect(contributionObjects(baseline.root).read(firstTree.get('second.txt')!).toString()).toBe(before['second.txt']);
      allowReply.resolve();
      const historical = await late;
      expect(historical).toMatchObject({ state: 'succeeded', result: { sealed: true, publishedRev: firstRev, treeRef: firstRev } });
      expect(store.beginIntent(firstIntent, final)).toEqual({ created: false, receipt: historical });
      expect(() => store.beginIntent(firstIntent, { ...final, evidence: ['different payload'] })).toThrow('KEY_REUSED');
      expect(() => store.beginIntent({ ...firstIntent, opKey: 'new-after-seal' }, final)).toThrow('denied');
    } finally { allowReply.resolve(); await late; }
  });
}, timeout);

live('a same-base conflicting author gets a scoped dispute and no partial writes', async () => {
  await mounted(['winner', 'waiting'], async fixture => {
    const { baseline, store, workspace, a, b } = fixture;
    await save(fixture, a, 'first.txt', before['first.txt'].replace('one=0', 'one=1'));
    await save(fixture, b, 'first.txt', before['first.txt'].replace('one=0', 'one=2'));
    await save(fixture, b, 'second.txt', 'draft from losing side\n');
    const winner = await publishContribution(store, workspace, a, contributionIntent(store, a), payload);
    expect(winner.state).toBe('succeeded');
    const waiting = await publishContribution(store, workspace, b, contributionIntent(store, b), payload);
    expect(waiting).toMatchObject({ state: 'aborted', result: { code: 'NEEDS_SYNC',
      conflicts: [expect.objectContaining({ paths: ['first.txt'] })] } });
    expect(bytes(baseline.root, 'first.txt')).toBe(before['first.txt'].replace('one=0', 'one=1'));
    expect(bytes(baseline.root, 'second.txt')).toBe(before['second.txt']);
    expect(bytes(b.cwd!, 'second.txt')).toBe('draft from losing side\n');
    expect(store.view().publications).toHaveLength(1);
    expect(store.view().tickets.find(ticket => ticket.id === b.id)?.active?.attemptId).toBe(b.attemptId);
  });
}, timeout);

live('losing the source provider after real writes retains the plan and does not advance or replay the batch', async () => {
  await mounted(['origin', 'bystander'], async fixture => {
    const { baseline, store, workspace, a, b } = fixture;
    await save(fixture, a, 'first.txt', 'disk write occurred\n');
    await save(fixture, a, 'second.txt', 'second write occurred\n');
    await save(fixture, b, 'other.txt', 'new draft\n');
    const getStatus = workspace.status.bind(workspace);
    workspace.status = async () => {
      if (bytes(baseline.root, 'second.txt') === 'second write occurred\n') {
        throw new WorkspaceError('WORKSPACE_IO_FAULT', 'Source view became unavailable after original worktree writes.');
      }
      return getStatus();
    };
    const intent = contributionIntent(store, a);
    const first = await publishContribution(store, workspace, a, intent, payload);
    workspace.status = getStatus;
    expect(first).toMatchObject({ state: 'pending', result: { disposition: 'recovery_required', code: 'RECOVERY_REQUIRED', items: [
      { path: 'first.txt', state: 'receipted' }, { path: 'second.txt', state: 'receipted' },
    ] } });
    expect(bytes(baseline.root, 'first.txt')).toBe('disk write occurred\n');
    expect(bytes(baseline.root, 'second.txt')).toBe('second write occurred\n');
    expect(store.view().workspace!.head).toBe(baseline.tree);
    expect(store.view().publications).toBeUndefined();
    const pending = store.view().publicationPending!;
    expect(() => assertNoPendingPublication(store.view())).toThrow('RECOVERY_REQUIRED');
    expect(() => assertWorktreePublicationClear(baseline)).toThrow('RECOVERY_REQUIRED');
    const plan = store.read((_board, db) => publicationPlan(db, intent.goalId, pending.batchId));
    expect(plan.receipts.map(receipt => receipt.afterIdentity)).toEqual(plan.items.map(item => item.beforeIdentity));
    expect(existsSync(join(baseline.repository.gitDir, 'omp-conductor-pending-publication'))).toBe(true);
    expect(store.beginIntent(intent, payload)).toEqual({ created: false, receipt: first });
    const next = await publishContribution(store, workspace, b, contributionIntent(store, b), payload);
    expect(next).toMatchObject({ state: 'aborted', result: { code: 'RECOVERY_REQUIRED' } });
    expect(bytes(baseline.root, 'other.txt')).toBe(before['other.txt']);
  });
}, timeout);
