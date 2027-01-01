import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { git } from '../src/baseline/baseline-git.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { beginNativeAttempt, bindAttempt, closeAttempt, currentGoalContext, effectiveGoal, planExecution, requireActiveAttempt,
  startAttempt } from '../src/planning/plan.ts';
import { publicPlans, todoOwner } from '../src/planning/team-todo.ts';
import { readContent } from '../src/storage/content-objects.ts';
import { controlLocation } from '../src/storage/control-db.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';
import { prepareStartupBaseline, registerProjectTool, type ProjectAuthority } from '../src/tools/project.ts';
import { recordedBranchDraft } from '../src/workspace/branch-engine.ts';
import { branchFixture } from './branch-fixture.ts';

type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
const original = '  Fix "pagination".\nDo not commit or change public names.  ';
const projectGoal = '  Improve search and pagination.  ';

function projectTool(authority: Parameters<typeof registerProjectTool>[1], role?: Parameters<typeof registerProjectTool>[2]) {
  let tool: Tool;
  registerProjectTool({ zod, registerTool(definition: Tool) { tool = definition; } } as unknown as ExtensionAPI, authority, role);
  return {
    schema: () => tool.parameters.toJsonSchema(),
    async call(call: string, args: unknown) {
      return tool.execute(call, tool.parameters.parse(args), undefined, undefined, {} as ExtensionContext);
    },
  };
}

async function fixture(run: (owner: ProjectAuthority) => Promise<void>, initialized = true) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-project-'));
  try {
    const file = join(root, 'source.txt');
    git(root, ['init', '--initial-branch=fixture']).check();
    git(root, ['config', 'user.name', 'Project Fixture']).check();
    git(root, ['config', 'user.email', 'fixture@example.invalid']).check();
    git(root, ['config', 'core.autocrlf', 'false']).check();
    git(root, ['config', 'commit.gpgSign', 'false']).check();
    writeFileSync(file, 'original\n');
    if (initialized) {
      git(root, ['add', 'source.txt']).check();
      git(root, ['commit', '-qm', 'Initial']).check();
      writeFileSync(file, 'staged\n');
      git(root, ['add', 'source.txt']).check();
      writeFileSync(file, 'startup\n');
    }
    const store = openWorkspaceStore(root);
    try {
      store.start(original, projectGoal);
      const lease = store.claimCoordinator('coordinator');
      store.mutate(board => {
        board.hostMainSid = 'main';
        board.workspace!.coordinatorMember = 'Lead';
      }, lease);
      await run({ root, store, lease });
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('project keeps HEAD contents and the startup .gitignore overlay across index and worktree changes and reopen', () => fixture(async owner => {
  const { root, store, lease } = owner;
  const file = join(root, 'source.txt');
  const ignore = join(root, '.gitignore');
  const rules = 'source.txt\ncache/\n';
  writeFileSync(ignore, rules);
  const initialIndex = readFileSync(join(root, '.git', 'index'));
  await prepareStartupBaseline(owner);
  const tool = projectTool(() => owner);
  const startup = store.baseline();
  const startupEntry = startup.entries.find(row => row.path === 'source.txt')!;
  expect(readContent(root, startupEntry.object!, startupEntry.size)).toEqual(git(root, ['show', 'HEAD:source.txt']).check());
  const overlay = startup.entries.find(row => row.path === '.gitignore')!;
  expect(readContent(root, overlay.object!, overlay.size).toString()).toBe(rules);
  expect(git(root, ['show', ':source.txt']).text()).toBe('staged');
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(initialIndex);
  expect(readFileSync(file, 'utf8')).toBe('startup\n');
  writeFileSync(ignore, 'later/\n');
  writeFileSync(file, 'later\n');
  git(root, ['add', 'source.txt']).check();
  const index = readFileSync(join(root, '.git', 'index'));
  const first = await tool.call('baseline-one', { action: 'baseline' });
  expect(first.details).toMatchObject({ state: 'prepared', scope: '', targetRef: 'refs/heads/fixture', head: startup.head,
    index: startup.index.fingerprint, tree: startup.workingTree.tree, headTree: startup.headTree.tree });
  expect(git(root, ['show', ':source.txt']).text()).toBe('later');
  store.releaseCoordinator(lease);
  const reopened = { ...owner, lease: store.claimCoordinator('next-coordinator') };
  await prepareStartupBaseline(reopened);
  const second = await projectTool(() => reopened).call('baseline-two', { action: 'baseline' });
  expect(second.details).toEqual(first.details);
  expect(store.baseline().entries).toEqual(startup.entries);
  expect(readFileSync(ignore, 'utf8')).toBe('later/\n');
  expect(readFileSync(file, 'utf8')).toBe('later\n');
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
  expect(startup.head).toBe(git(root, ['rev-parse', 'HEAD']).text());
}));

test('cancelling a staged startup capture leaves Git untouched and permits a fresh .gitignore overlay', () => fixture(async owner => {
  const { root, store } = owner;
  const ignore = join(root, '.gitignore');
  writeFileSync(ignore, 'cancelled/\n');
  const head = git(root, ['rev-parse', 'HEAD']).text();
  const index = readFileSync(join(root, '.git', 'index'));
  const cancel = new AbortController();
  const reason = new Error('fixture cancelled after staging');
  let failure: unknown;
  try {
    await prepareStartupBaseline(owner, { signal: cancel.signal, onProgress(progress) {
      if (progress.stage === 'baseline-staged') cancel.abort(reason);
    } });
  } catch (error) { failure = error; }
  expect(failure).toBe(reason);
  expect((await projectTool(() => owner).call('not-bound', { action: 'baseline' })).details).toMatchObject({ state: 'baseline_unavailable' });
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
  expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('startup\n');

  expect(readFileSync(ignore, 'utf8')).toBe('cancelled/\n');
  writeFileSync(ignore, 'fresh/\n');
  writeFileSync(join(root, 'source.txt'), 'next capture\n');
  await prepareStartupBaseline(owner);
  const baseline = store.baseline();
  expect(baseline.head).toBe(head);
  const entry = baseline.entries.find(item => item.path === 'source.txt')!;
  expect(readContent(root, entry.object!, entry.size)).toEqual(git(root, ['show', 'HEAD:source.txt']).check());
  const overlay = baseline.entries.find(item => item.path === '.gitignore')!;
  expect(readContent(root, overlay.object!, overlay.size).toString()).toBe('fresh/\n');
  expect(readFileSync(ignore, 'utf8')).toBe('fresh/\n');
  expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('next capture\n');
  expect(git(root, ['show', ':source.txt']).text()).toBe('staged');
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
}, true), 15_000);

test('startup confirmation refuses changed authority and a changed index after staging', () => fixture(async owner => {
  const { root, store, lease } = owner;
  const file = join(root, 'source.txt');
  const originalIndex = readFileSync(join(root, '.git', 'index'));
  let failure: unknown;
  try {
    await prepareStartupBaseline(owner, { onProgress(progress) {
      if (progress.stage === 'baseline-staged') store.mutate(board => { board.paused = true; }, lease);
    } });
  } catch (error) { failure = error; }
  expect(failure).toMatchObject({ message: expect.stringMatching(/authorization or reservation changed/i) });
  expect(store.view()).toMatchObject({ paused: true });
  expect(store.view().workspace?.baselineId).toBeUndefined();
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(originalIndex);
  store.mutate(board => { board.paused = false; }, lease);

  failure = undefined;
  try {
    await prepareStartupBaseline(owner, { onProgress(progress) {
      if (progress.stage !== 'baseline-staged') return;
      writeFileSync(file, 'new staged input\n');
      git(root, ['add', 'source.txt']).check();
    } });
  } catch (error) { failure = error; }
  expect(failure).toMatchObject({ message: expect.stringMatching(/index or reference changed before baseline confirmation/i) });
  expect(store.view().workspace?.baselineId).toBeUndefined();
  expect(git(root, ['show', ':source.txt']).text()).toBe('new staged input');
}, true), 15_000);

test('an unborn baseline stays fixed across a user-created first commit and resume', () => fixture(async owner => {
  const { root, store, lease } = owner;
  await prepareStartupBaseline(owner);
  store.assertTarget(lease);
  const baseline = store.baseline();
  expect((await projectTool(() => owner).call('baseline', { action: 'baseline' })).details)
    .toMatchObject({ state: 'prepared', head: null, headTree: null, index: null, targetRef: 'refs/heads/fixture' });
  expect(git(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
  expect(existsSync(join(root, '.git', 'index'))).toBeFalse();
  expect(existsSync(join(root, '.gitignore'))).toBeFalse();
  expect(store.view().workspace?.baselineId).toBe(baseline.tree);

  store.releaseCoordinator(lease);
  git(root, ['add', '--', 'source.txt']).check();
  git(root, ['commit', '-qm', 'User baseline']).check();
  const next = store.claimCoordinator('retry');
  await prepareStartupBaseline({ root, store, lease: next });
  store.assertTarget(next);
  expect(store.baseline()).toEqual(baseline);
  expect(git(root, ['rev-list', '--count', 'HEAD']).text()).toBe('1');
}, false), 15_000);

test('project uses authenticated user sources and retains live restrictions and per-version completion', () => fixture(async owner => {
  const { root, store, lease } = owner;
  await prepareStartupBaseline(owner);
  const tool = projectTool(() => owner);
  const index = readFileSync(join(root, '.git', 'index'));
  const head = git(root, ['rev-parse', 'HEAD']).text();
  const create = { action: 'create', source: 'startup', text: 'Fix pagination', constraints: ['Do not commit', 'Keep public names'], exclusions: ['vendor'] };
  expect((await tool.call('startup-intent', { action: 'view' })).details).toMatchObject({
    state: 'uncreated', teamTask: original, projectGoal,
  });
  expect((await tool.call('create', create)).details).toMatchObject({ source: { kind: 'startup', text: original },
    teamTask: original, projectGoal, goalPlan: { text: create.text, revision: 1 } });
  const complete = { action: 'complete', revision: 1 };
  const firstComplete = (await tool.call('complete-one', complete)).details;
  expect(firstComplete).toMatchObject({ state: 'completed', completion: { revision: 1, completedAt: expect.any(Number) } });
  expect((await tool.call('complete-again', complete)).details).toEqual(firstComplete);
  const feedbackText = '  You may commit now; preserve the other restrictions.  ';
  expect(() => submitUserFeedback(store, 'pretender', feedbackText)).toThrow(/current Main/);
  const update = { action: 'update', revision: 1, text: 'Fix and test pagination', source: 'feedback:1',
    constraints: ['Test boundaries'], removeConstraints: ['Do not commit'] };
  expect(await tool.call('unknown-feedback', update)).toMatchObject({ isError: true });
  const feedback = submitUserFeedback(store, 'main', feedbackText);
  expect(feedback.feedbackId).toBe(1);
  const accepted = await tool.call('update', update);
  expect(accepted.details).toMatchObject({ source: { kind: 'feedback', feedbackId: 1, text: feedbackText },
    goalPlan: { revision: 2, constraints: ['Keep public names', 'Test boundaries'], exclusions: ['vendor'] } });
  expect((await tool.call('update', update)).details).toEqual(accepted.details);
  expect(await tool.call('stale', update)).toMatchObject({ isError: true, details: { message: expect.stringMatching(/Stale/) } });
  expect(await tool.call('stale-completion', complete)).toMatchObject({ isError: true });
  expect(await tool.call('reuse-feedback', { ...update, revision: 2, text: 'Remove remaining user restrictions' })).toMatchObject({ isError: true });
  const claim = store.mutate(board => {
    const attempt = beginNativeAttempt(board, { name: 'Reader', parentMember: 'Lead', parentSid: lease.session,
      role: 'task', callId: 'native-call', spawnKey: 'native-spawn' });
    return bindAttempt(board, startAttempt(board, attempt, 'draft-view', 'root-id'), 'reader');
  }, lease);
  const expert = projectTool(() => ({ store, attempt: claim, sid: 'reader' }), 'expert');
  expect(expert.schema()).toMatchObject({ properties: { action: { enum: ['view', 'history'] } } });
  await expect(expert.call('expert-write', { action: 'complete', revision: 2 })).rejects.toThrow();
  const current = (await expert.call('expert-view', { action: 'view' })).details;
  expect(current).toMatchObject({ goal: 'Fix and test pagination', teamTask: original, projectGoal, goalPlan: { revision: 2 } });
  expect(current).not.toMatchObject({ completion: { revision: 1 } });
  expect((await expert.call('expert-history', { action: 'history' })).details).toMatchObject({ teamTask: original, projectGoal, history: [
    { goalPlan: { revision: 1, constraints: ['Do not commit', 'Keep public names'] }, source: { text: original }, completion: { revision: 1 } },
    { goalPlan: { revision: 2 }, source: { text: feedbackText } },
  ] });
  store.mutate(board => { closeAttempt(board, claim, 'interrupt', 'Native session exited.'); }, lease);
  expect(await expert.call('stale-view', { action: 'view' })).toMatchObject({ isError: true });
  await expect(tool.call('retired', { action: 'finish' })).rejects.toThrow();
  await expect(tool.call('extra-field', { action: 'view', revision: 1 })).rejects.toThrow();
  expect(store.view().closed).toBeFalse();
  store.releaseCoordinator(lease);
  expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('startup\n');
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
}));

test('a sourced implementation goal replaces a zero-write proposal, not explicit user conditions or ticketless history', () => fixture(async owner => {
  const { root, store, lease } = owner;
  await prepareStartupBaseline(owner);
  const tool = projectTool(() => owner);
  const proposal = 'Research only; propose zero writes for this investigation.';
  const api = { id: 'api', text: 'Keep public names', memberNames: ['Paginate'] };
  const constraint = 'Do not commit';
  const plan = store.applyTodo({ ...lease, actorSid: lease.session }, 'research-proposal',
    { op: 'init', list: [{ phase: 'Investigation', items: [proposal] }] },
    board => todoOwner(board, { actorSid: lease.session }));
  expect((await tool.call('startup', { action: 'create', text: original, source: 'startup', constraints: [constraint],
    conditions: [api] })).details).toMatchObject({ state: 'accepted', goalPlan: { revision: 1 } });

  const roleSource = { kind: 'agent' as const, name: 'PaginationReviewer', source: 'project', digest: 'a'.repeat(64) };
  const request = { name: 'Paginate', parentMember: 'Lead', parentSid: lease.session, role: roleSource.name, roleSource,
    callId: 'research', spawnKey: 'research' };
  const research = store.mutate(board =>
    bindAttempt(board, startAttempt(board, beginNativeAttempt(board, request), 'research-view', 'research-root'), 'research-sid'), lease);
  submitUserFeedback(store, 'main', 'Hold the current assignment.', 'pause');
  expect(() => store.read(board => requireActiveAttempt(board, research, research.sid!, true))).toThrow(/not open/);
  const resume = submitUserFeedback(store, 'main', 'Resume the investigation; the proposal is not a requirement.', 'resume');
  expect(await tool.call('not-direction', { action: 'update', revision: 1, text: 'Implement next', source: `feedback:${resume.feedbackId}`,
    removeConstraints: [constraint] })).toMatchObject({ isError: true, details: { message: expect.stringMatching(/control instruction/) } });
  expect(store.read(board => requireActiveAttempt(board, research, research.sid!, true)).attemptId).toBe(research.attemptId);

  const text = '  Implement the pagination fix now. The earlier zero-write proposal no longer fits.  ';
  const { feedbackId } = submitUserFeedback(store, 'main', text);
  const goal = 'Implement and test pagination';
  const result = await tool.call('apply-direction', { action: 'update', revision: 1, text: goal, source: `feedback:${feedbackId}` });
  expect(result.details).toMatchObject({ state: 'accepted', goal, source: { kind: 'feedback', feedbackId, text },
    goalPlan: { revision: 2, constraints: [constraint], conditions: [{ ...api, revision: 1 }] } });
  expect(() => store.read(board => requireActiveAttempt(board, research, research.sid!, true))).toThrow(/inputs or authority changed/);
  store.mutate(board => closeAttempt(board, research, 'interrupt'), lease);
  store.releaseCoordinator(lease);

  const resumed = openWorkspaceStore(root, lease.goalId);
  try {
    const next = resumed.claimCoordinator('next-coordinator', board => { board.workspace!.coordinatorMember = 'Next'; });
    const nextTool = projectTool(() => ({ root, store: resumed, lease: next }));
    expect((await nextTool.call('history', { action: 'history' })).details).toMatchObject({ history: [
      { source: { kind: 'startup', text: original }, goalPlan: { revision: 1, constraints: [constraint] } },
      { source: { kind: 'feedback', feedbackId, text }, goalPlan: { revision: 2, constraints: [constraint] } },
    ] });
    const current = resumed.view();
    expect(current.workspace).toMatchObject({ goalId: lease.goalId, runEpoch: lease.runEpoch + 1 });
    expect(current.tickets).toEqual([]);
    expect(publicPlans(current)).toMatchObject([{ ...plan, historical: true }]);
    expect(planExecution(current, research.id).history).toMatchObject([{ attemptId: research.attemptId, state: 'interrupted',
      goalRevision: 1, revokedByGoalRevision: 2, roleSource, conditionRevisions: { api: 1 } }]);
    expect(effectiveGoal(current)).toEqual({ text: goal, revision: 2, source: { kind: 'feedback', feedbackId, text },
      userConditions: { constraints: [constraint], conditions: [{ ...api, revision: 1 }], exclusions: undefined } });
    const context = currentGoalContext(current);
    expect(context).toContain(`Goal revision source: user feedback #${feedbackId}.`);
    expect(context).toContain(`User constraint: ${constraint}`);
    expect(context).not.toContain(proposal);
    const implementation = resumed.mutate(board => {
      const attempt = beginNativeAttempt(board, { ...request, parentMember: 'Next', parentSid: next.session, callId: 'implement', spawnKey: 'implement' });
      return bindAttempt(board, startAttempt(board, attempt, 'implementation-view', 'implementation-root'), 'implementation-sid');
    }, next);
    expect(resumed.read(board => requireActiveAttempt(board, implementation, implementation.sid!, true))).toMatchObject({
      goalRevision: 2, conditionRevisions: { api: 1 }, roleSource,
    });
    resumed.mutate(board => closeAttempt(board, implementation, 'interrupt'), next);
    resumed.releaseCoordinator(next);
  } finally {
    resumed.close();
  }
}));

test('project requires explicit scoped condition changes and preserves sourced replacement history', () => fixture(async owner => {
  const { store, lease } = owner;
  await prepareStartupBaseline(owner);
  const tool = projectTool(() => owner);
  const first = { id: 'cases', text: 'Verify cached pages', memberNames: ['Reader', 'Writer'] };
  const stable = { id: 'schema', text: 'Do not change the API' };
  await tool.call('create', { action: 'create', source: 'startup', text: original, conditions: [first, stable] });
  const [reader, writer, observer] = store.mutate(board => {
    const admit = (name: string) => {
      const claim = beginNativeAttempt(board, { name, parentSid: lease.session, parentMember: 'Lead',
        role: 'task', callId: name, spawnKey: name });
      return bindAttempt(board, startAttempt(board, claim, 'scope-view', 'scope-root'), name);
    };
    return [admit('Reader'), admit('Writer'), admit('Observer')] as const;
  }, lease);
  const { feedbackId } = submitUserFeedback(store, 'main', 'Only the reader should verify fresh pages instead.');
  const update = { action: 'update', revision: 1, text: original, source: `feedback:${feedbackId}` };
  const next = { ...first, text: 'Verify fresh pages', memberNames: ['Reader'] };
  expect(await tool.call('ambiguous', { ...update, conditions: [next], removeConditions: [first.id] })).toMatchObject({ isError: true });
  expect(await tool.call('unknown', { ...update, removeConditions: ['typo'] })).toMatchObject({ isError: true });
  expect((await tool.call('valid', { ...update, conditions: [next, stable] })).details).toMatchObject({ goalPlan: {
    revision: 2, conditions: [{ ...next, revision: 2 }, { ...stable, revision: 1 }],
  } });
  store.read(board => {
    for (const revoked of [reader, writer]) {
      expect(planExecution(board, revoked.id).active?.revokedByGoalRevision).toBe(2);
      expect(() => requireActiveAttempt(board, revoked, revoked.sid!, true)).toThrow(/inputs or authority changed/);
    }
    expect(requireActiveAttempt(board, observer, observer.sid!, true)).toMatchObject({ goalRevision: 1, conditionRevisions: { schema: 1 } });
  });
  const removal = submitUserFeedback(store, 'main', 'The page check is no longer required.');
  expect((await tool.call('remove', { ...update, revision: 2, source: `feedback:${removal.feedbackId}`, removeConditions: [first.id] })).details)
    .toMatchObject({ goalPlan: { revision: 3, conditions: [{ ...stable, revision: 1 }] } });
  expect((await tool.call('history', { action: 'history' })).details).toMatchObject({ history: [
    { goalPlan: { conditions: [{ ...first, revision: 1 }, { ...stable, revision: 1 }] } },
    { conditionChanges: [{ id: 'cases', previousRevision: 1, revision: 2 }], source: { feedbackId } },
    { conditionChanges: [{ id: 'cases', previousRevision: 2 }], source: { feedbackId: removal.feedbackId } },
  ] });
}));

test('separate Main directions cannot bypass earlier requirements or strand a completed goal', () => fixture(async owner => {
  const { store, lease } = owner;
  await prepareStartupBaseline(owner);
  const tool = projectTool(() => owner);
  await tool.call('create', { action: 'create', source: 'startup', text: original,
    constraints: ['Keep public names', 'Do not commit'], exclusions: ['vendor', 'fixtures'] });
  const earlier = submitUserFeedback(store, 'main', 'Test with synthetic inputs.');
  const later = submitUserFeedback(store, 'main', 'You may commit and update fixtures now.');
  const second = { action: 'update', revision: 1, text: 'Implement pagination', source: `feedback:${later.feedbackId}`,
    removeConstraints: ['Do not commit'], removeExclusions: ['fixtures'] };
  const premature = await tool.call('premature', second);
  expect(premature).toMatchObject({ isError: true, details: { message: expect.stringMatching(/earlier user direction #1/) } });
  expect((await tool.call('unchanged', { action: 'view' })).details).toMatchObject({
    goalPlan: { revision: 1, constraints: ['Keep public names', 'Do not commit'], exclusions: ['vendor', 'fixtures'] },
  });
  const first = await tool.call('first', { action: 'update', revision: 1, text: 'Test pagination using synthetic inputs',
    source: `feedback:${earlier.feedbackId}`, constraints: ['Use synthetic inputs'] });
  expect(first.details).toMatchObject({ goalPlan: { revision: 2, constraints: ['Keep public names', 'Do not commit', 'Use synthetic inputs'] } });
  const applied = await tool.call('second', { ...second, revision: 2, text: 'Implement and test pagination with synthetic inputs' });
  expect(applied.details).toMatchObject({ goalPlan: { revision: 3, constraints: ['Keep public names', 'Use synthetic inputs'],
    exclusions: ['vendor'] } });
  const completed = await tool.call('complete', { action: 'complete', revision: 3 });
  expect(completed.details).toMatchObject({ state: 'completed', completion: { revision: 3 } });
  store.releaseCoordinator(lease);
  expect(store.view()).toMatchObject({ closed: true, goalPlan: { revision: 3 } });
}));

test('project saves the selected mainline change, then writes it only on explicit delivery', async () => {
  const fixture = branchFixture();
  const { root, store, lease, workspace, initial } = fixture;
  try {
    store.mutate(board => { board.workspace!.coordinatorMember = 'Coordinator'; }, lease);
    const owner = new WorkspaceOwner(store, root, lease, 'Coordinator', 'Main');
    const tool = projectTool(() => ({ root, store, lease, workspace, runTool: owner.runTool.bind(owner) }));
    const head = git(root, ['rev-parse', 'HEAD']).text();
    const index = readFileSync(join(root, '.git', 'index'));
    const saved = 'left=1; center=0; right=0\n';
    fixture.edit('main', 'src/x.txt', saved);
    fixture.edit('main', 'notes.txt', 'unselected workspace draft\n');
    const request = { action: 'save', paths: ['src/x.txt'], opKey: 'save-main' };
    const receipt = (await tool.call('save', request)).details;
    expect(receipt).toMatchObject({ teamId: lease.goalId, opKey: 'save-main', state: 'saved', paths: ['src/x.txt'] });
    expect((await tool.call('save-retry', request)).details).toEqual(receipt);
    expect(store.read((board, db) => recordedBranchDraft(board, db, 'main'))?.paths).toEqual(['notes.txt']);
    expect((await tool.call('create-goal', { action: 'create', text: 'Update src/x.txt', source: 'startup' })).details)
      .toMatchObject({ state: 'accepted' });
    await tool.call('complete-first', { action: 'complete', revision: 1 });
    expect(store.view().teamDelivery).toBeUndefined();
    expect(readFileSync(join(root, 'src', 'x.txt'), 'utf8')).toBe(initial);

    const delivery = { action: 'deliver', paths: ['src/x.txt'], opKey: 'writeback' };
    const delivered = (await tool.call('deliver', delivery)).details;
    expect(delivered).toMatchObject({ teamId: lease.goalId, state: 'delivered', written: ['src/x.txt'], remaining: [], conflicts: [] });
    expect((await tool.call('deliver-retry', delivery)).details).toEqual(delivered);
    expect(readFileSync(join(root, 'src', 'x.txt'), 'utf8')).toBe(saved);
    expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe(initial);
    expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
  } finally { fixture.close(); }
});

test('a historical team cannot reconstruct missing startup evidence from later input', () => fixture(async owner => {
  const { root, store, lease } = owner;
  store.releaseCoordinator(lease);
  using archived = new Database(controlLocation(root).file);
  archived.run(`UPDATE goals SET snapshot=json_remove(snapshot,'$.board.workspace.nativeScope')
    WHERE json_extract(snapshot,'$.board.workspace.goalId')=?`, [lease.goalId]);
  const reopened = { ...owner, lease: store.claimCoordinator('later') };
  writeFileSync(join(root, 'source.txt'), 'later\n');
  await expect(prepareStartupBaseline(reopened)).rejects.toThrow(/No Git baseline was captured at startup/);
  const tool = projectTool(() => reopened);
  expect((await tool.call('late-view', { action: 'view' })).details).toMatchObject({ teamTask: original, projectGoal,
    baselineIssue: { state: 'baseline_unavailable', message: expect.stringMatching(/startup/) } });
  expect(store.view().workspace?.baselineId).toBeUndefined();
}));
