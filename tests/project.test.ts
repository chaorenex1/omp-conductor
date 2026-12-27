import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { git } from '../src/baseline/baseline-git.ts';
import { beginNativeAttempt, bindAttempt, closeAttempt, startAttempt } from '../src/planning/plan.ts';
import { initializationIntentKey } from '../src/storage/epoch-recovery.ts';
import { openWorkspaceStore, type WorkspaceReceipt } from '../src/storage/workspace-store.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';
import { prepareStartupBaseline, recoverApprovedStartup, registerProjectTool, type ProjectAuthority } from '../src/tools/project.ts';
import { reconcileWorkspace } from '../src/tools/recovery.ts';

type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
const original = '  Fix "pagination".\nDo not commit or change public names.  ';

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
    const store = openWorkspaceStore(root, 'local');
    try {
      store.start(original);
      const lease = store.claimCoordinator('coordinator');
      store.mutate(board => {
        board.hostMainSid = 'main';
        board.workspace!.coordinatorMember = 'Lead';
      }, lease);
      await run({ root, store, lease });
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('project baseline cites the independent startup HEAD, index and worktree after user changes and reopen', () => fixture(async owner => {
  const { root, store, lease } = owner;
  await prepareStartupBaseline(owner);
  const tool = projectTool(() => owner);
  const startup = store.baseline();
  const file = join(root, 'source.txt');
  writeFileSync(file, 'later\n');
  git(root, ['add', 'source.txt']).check();
  const index = readFileSync(join(root, '.git', 'index'));
  const first = await tool.call('baseline-one', { action: 'baseline' });
  expect(first.details).toMatchObject({ state: 'prepared', scope: '', targetRef: 'refs/heads/fixture', head: startup.head,
    index: startup.index.fingerprint, tree: startup.workingTree.tree, headTree: startup.headTree.tree });
  const startupEntry = startup.entries.find(row => row.path === 'source.txt')!;
  expect(readFileSync(join(root, '.omp', 'conductor', 'objects', startupEntry.object!), 'utf8')).toBe('startup\n');
  expect(git(root, ['show', ':source.txt']).text()).toBe('later');
  store.releaseCoordinator(lease);
  const reopened = { ...owner, lease: store.claimCoordinator('next-coordinator') };
  await prepareStartupBaseline(reopened);
  const second = await projectTool(() => reopened).call('baseline-two', { action: 'baseline' });
  expect(second.details).toEqual(first.details);
  expect(readFileSync(file, 'utf8')).toBe('later\n');
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(startup.head);
}));

test('project uses authenticated user sources and retains live restrictions and per-version completion', () => fixture(async owner => {
  const { root, store, lease } = owner;
  await prepareStartupBaseline(owner);
  const tool = projectTool(() => owner);
  const index = readFileSync(join(root, '.git', 'index'));
  const head = git(root, ['rev-parse', 'HEAD']).text();
  const create = { action: 'create', source: 'startup', text: original, constraints: ['Do not commit', 'Keep public names'], exclusions: ['vendor'] };
  expect(tool.schema()).toMatchObject({ properties: { action: { enum: ['baseline', 'create', 'update', 'view', 'history', 'complete'] } } });
  expect((await tool.call('startup-intent', { action: 'view' })).details).toMatchObject({ state: 'uncreated', original });
  expect(await tool.call('spoof', { ...create, text: original.trim() })).toMatchObject({ isError: true });
  expect((await tool.call('create', create)).details).toMatchObject({ source: { kind: 'startup', text: original }, goalPlan: { revision: 1 } });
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
  expect(current).toMatchObject({ goal: 'Fix and test pagination', historicalOriginal: original, goalPlan: { revision: 2 } });
  expect(current).not.toHaveProperty('original');
  expect(current).not.toMatchObject({ completion: { revision: 1 } });
  expect((await expert.call('expert-history', { action: 'history' })).details).toMatchObject({ historicalOriginal: original, history: [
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

test('project requires explicit scoped condition changes and preserves sourced replacement history', () => fixture(async owner => {
  const { store } = owner;
  await prepareStartupBaseline(owner);
  const tool = projectTool(() => owner);
  const first = { id: 'cases', text: 'Verify cached pages', memberNames: ['Reader', 'Writer'] };
  const stable = { id: 'schema', text: 'Do not change the API' };
  await tool.call('create', { action: 'create', source: 'startup', text: original, conditions: [first, stable] });
  const { feedbackId } = submitUserFeedback(store, 'main', 'Only the reader should verify fresh pages instead.');
  const update = { action: 'update', revision: 1, text: original, source: `feedback:${feedbackId}` };
  const next = { ...first, text: 'Verify fresh pages', memberNames: ['Reader'] };
  expect(await tool.call('ambiguous', { ...update, conditions: [next], removeConditions: [first.id] })).toMatchObject({ isError: true });
  expect(await tool.call('unknown', { ...update, removeConditions: ['typo'] })).toMatchObject({ isError: true });
  expect((await tool.call('valid', { ...update, conditions: [next, stable] })).details).toMatchObject({ goalPlan: {
    revision: 2, conditions: [{ ...next, revision: 2 }, { ...stable, revision: 1 }],
  } });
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

test('an unborn repository is initialized only on startup with the exact launcher approval', () => fixture(async owner => {
  const { root, store, lease } = owner;
  await prepareStartupBaseline(owner);
  const tool = projectTool(() => owner);
  const result = await tool.call('proposal', { action: 'baseline' });
  expect(result.details).toMatchObject({ state: 'initialization_required', initialization: { kind: 'unborn', blockers: [] } });
  const approval = store.view().startupInitialization!.digest;
  await expect(tool.call('tool-approval', { action: 'baseline', approval })).rejects.toThrow();
  expect(git(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
  expect(existsSync(join(root, '.git', 'index'))).toBeFalse();
  store.releaseCoordinator(lease);
  writeFileSync(join(root, 'source.txt'), 'changed before approval\n');
  const restarted = { ...owner, lease: store.claimCoordinator('restarted-coordinator') };
  await expect(prepareStartupBaseline({ ...restarted, approval })).rejects.toThrow(/stale/);
  expect(git(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
  const renewed = store.view().startupInitialization!.digest;
  expect(renewed).not.toBe(approval);
  store.releaseCoordinator(restarted.lease);
  const approved = { ...owner, lease: store.claimCoordinator('approved-coordinator'), approval: renewed };
  await prepareStartupBaseline(approved);
  const captured = store.baseline();
  expect(git(root, ['rev-list', '--parents', 'HEAD']).text()).toBe(captured.head);
  expect(captured.initialization?.plan).toBe(renewed);
}, false), 15_000);

test('an explicitly approved retry gets a fresh receipt after reconciliation aborts a pre-journal initialization', () => fixture(async owner => {
  const { root, store, lease } = owner;
  await prepareStartupBaseline(owner);
  const approval = store.view().startupInitialization!.digest;
  store.releaseCoordinator(lease);
  const project = new URL('../src/tools/project.ts', import.meta.url).href;
  const storage = new URL('../src/storage/workspace-store.ts', import.meta.url).href;
  const interrupted = spawnSync(process.execPath, ['-e', `
    import { writeSync } from 'node:fs';
    import { prepareStartupBaseline } from ${JSON.stringify(project)};
    import { openWorkspaceStore } from ${JSON.stringify(storage)};
    const root = process.cwd();
    const store = openWorkspaceStore(root, 'local');
    const lease = store.claimCoordinator('interrupted-before-journal');
    const begin = store.beginIntent.bind(store);
    store.beginIntent = (...args) => {
      const started = begin(...args);
      writeSync(1, JSON.stringify(started.receipt));
      process.exit(0);
    };
    await prepareStartupBaseline({ root, store, lease, approval: ${JSON.stringify(approval)} });
    throw new Error('The approved startup never issued its intent.');
  `], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (interrupted.status !== 0) throw new Error(interrupted.stderr || String(interrupted.error));
  const previous = JSON.parse(interrupted.stdout) as WorkspaceReceipt;
  expect(previous).toMatchObject({ kind: 'initialization', state: 'pending', payload: { digest: approval } });
  expect(existsSync(join(root, '.omp', 'conductor', 'initialization.json'))).toBeFalse();

  const reopened = openWorkspaceStore(root, 'local');
  try {
    await expect(reconcileWorkspace(reopened)).resolves.toMatchObject({ state: 'rotated', result: { state: 'aborted', initialization: approval } });
    const retryLease = reopened.claimCoordinator('approved-retry');
    const retry = { root, store: reopened, lease: retryLease };
    await prepareStartupBaseline(retry);
    await expect(prepareStartupBaseline({ ...retry, approval: '0'.repeat(64) })).rejects.toThrow(/stale/);
    expect(git(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
    await prepareStartupBaseline({ ...retry, approval });

    const actor = { goalId: retryLease.goalId, runEpoch: retryLease.runEpoch, actorSid: retryLease.session };
    const retryKey = initializationIntentKey(approval, retryLease.runEpoch);
    expect(retryKey).not.toBe(previous.opKey);
    expect(reopened.receipt(actor, 'coordinator', previous.opKey)).toMatchObject({ state: 'aborted', runEpoch: previous.runEpoch });
    expect(reopened.receipt(actor, 'coordinator', retryKey)).toMatchObject({ state: 'succeeded', runEpoch: retryLease.runEpoch,
      result: { plan: approval, head: git(root, ['rev-parse', 'HEAD']).text() } });
    expect(git(root, ['rev-list', '--count', 'HEAD']).text()).toBe('1');
  } finally { reopened.close(); }
}, false), 15_000);

test('exact launcher approval resumes a stopped startup journal without repeating the initial commit', () => fixture(async owner => {
  const { root, store, lease } = owner;
  git(root, ['config', 'core.hooksPath', '.git/hooks']).check();
  const hook = join(root, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho "fixture startup veto" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  await prepareStartupBaseline(owner);
  const approval = store.view().startupInitialization!.digest;
  store.releaseCoordinator(lease);
  const project = new URL('../src/tools/project.ts', import.meta.url).href;
  const storage = new URL('../src/storage/workspace-store.ts', import.meta.url).href;
  const interrupted = spawnSync(process.execPath, ['-e', `
    import { prepareStartupBaseline } from ${JSON.stringify(project)};
    import { openWorkspaceStore } from ${JSON.stringify(storage)};
    const root = process.cwd();
    const store = openWorkspaceStore(root, 'local');
    const lease = store.claimCoordinator('interrupted-startup');
    try { await prepareStartupBaseline({ root, store, lease, approval: ${JSON.stringify(approval)} }); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
    finally { store.close(); }
  `], { cwd: root, encoding: 'utf8', windowsHide: true });
  expect(interrupted.status).toBe(1);
  expect(interrupted.stderr).toContain('fixture startup veto');
  writeFileSync(hook, '#!/bin/sh\nexit 0\n');
  const restarted = openWorkspaceStore(root, 'local');
  try {
    await recoverApprovedStartup(restarted);
    await expect(recoverApprovedStartup(restarted, '0'.repeat(64))).rejects.toThrow(/pending intent/);
    expect(git(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
    await recoverApprovedStartup(restarted, approval);
    const baseline = restarted.baseline();
    expect(baseline.initialization?.plan).toBe(approval);
    expect(git(root, ['rev-list', '--parents', 'HEAD']).text()).toBe(baseline.head);
    expect(restarted.view().workspace?.coordinator).toBeUndefined();
    await recoverApprovedStartup(restarted, approval);
    expect(git(root, ['rev-list', '--parents', 'HEAD']).text()).toBe(baseline.head);
  } finally { restarted.close(); }
}, false), 15_000);

test('a missing startup baseline cannot be reconstructed from later working input on reopen', () => fixture(async owner => {
  const { root, store, lease } = owner;
  store.releaseCoordinator(lease);
  const reopened = { ...owner, lease: store.claimCoordinator('later') };
  writeFileSync(join(root, 'source.txt'), 'later\n');
  await prepareStartupBaseline(reopened);
  const tool = projectTool(() => reopened);
  expect((await tool.call('late-baseline', { action: 'baseline' })).details).toMatchObject({ state: 'baseline_unavailable' });
  expect((await tool.call('late-view', { action: 'view' })).details).toMatchObject({ original,
    baselineIssue: { state: 'baseline_unavailable', message: expect.stringMatching(/startup/) } });
  expect(store.view().workspace?.baselineId).toBeUndefined();
}));
