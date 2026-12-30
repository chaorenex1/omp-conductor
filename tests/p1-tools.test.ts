import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import { AsyncJobManager } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { IrcBus } from '@oh-my-pi/pi-coding-agent/irc/bus';
import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import { ReadTool } from '@oh-my-pi/pi-coding-agent/tools/read';
import * as zod from '@oh-my-pi/omptype/zod';
import { directoryIdentity, git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import type { Board } from '../src/planning/model.ts';
import { bindAttempt, closeAttempt, ensureMainBranch, executions, logicalGroup, planExecution, requireActiveAttempt, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { issueReport } from '../src/supervision/reports.ts';
import { registerHandoff, SharedExpert } from '../src/tools/expert.ts';
import { deliverFeedbackProgress, submitUserFeedback } from '../src/tools/feedback.ts';
import { registerPlanTools } from '../src/tools/plan-tools.ts';
import { registerProjectTool } from '../src/tools/project.ts';
import { registerRecoveryCommands } from '../src/tools/recovery.ts';
import { ledgerTransaction, recoverGroup, writeState } from '../src/workspace/checkpoints.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import { beginExecution } from './execution-fixture.ts';

const lead = 'tools-coordinator';
const main = 'tools-main';
const member = 'Main.PlanLead';
const goal = '  Verify tool authority and receipts. Do not commit.  ';
const projectGoal = 'Integrate feedback and submissions from all teams.';
const fixturePaths = ['first.txt', 'second.txt', 'carry.txt'];
const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1');
type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
type Expert = SharedAssignment & { sid: string };
const recordResult = zod.object({ id: zod.string(), ticket: zod.object({ recordRev: zod.number() }) });
const planResult = zod.object({ plan: zod.object({ revision: zod.number(), list: zod.array(zod.object({ items: zod.array(zod.object({
  itemId: zod.string(), status: zod.string(),
})) })) }) });
const planInit = { op: 'init', list: [{ phase: 'Work', items: ['Verify inputs', 'Report outcome'] }] };

async function fixture(run: (input: ReturnType<typeof registerFixture>) => Promise<void>, mounted = false) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-workspace-tools-'));
  let store: WorkspaceStore | undefined;
  let workspace: Workspace | undefined;
  let failure: unknown;
  try {
    git(root, ['init', '-b', 'fixture']).check();
    git(root, ['config', 'core.autocrlf', 'false']).check();
    for (const path of fixturePaths) writeFileSync(join(root, path), `${path}\n`);
    git(root, ['add', '--', ...fixturePaths]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Initial']).check();
    store = openWorkspaceStore(root);
    store.start(goal, projectGoal);
    const lease = store.claimCoordinator(lead);
    store.mutate(board => { board.hostMainSid = main; board.workspace!.coordinatorMember = member; }, lease);
    store.setBaseline(prepareBaseline(root), lease);
    if (mounted) {
      store.mutate(ensureMainBranch, lease);
      workspace = await new WorkspaceOwner(store, root, lease, member, 'Main').ensureProvider();
      await recoverGroup(store, workspace, 'main');
    }
    await run(registerFixture(root, store, lease, workspace));
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      try { await workspace?.close(); }
      finally { store?.close(); }
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
    } catch (error) {
      if (failure === undefined) throw error;
      console.warn('Tool fixture cleanup failed after the test failed:', error);
    }
  }
}

function registry() {
  const tools = new Map<string, Tool>();
  return { tools, pi: { zod, getActiveTools: () => [...tools.keys()], registerTool(tool: Tool) { tools.set(tool.name, tool); } } as unknown as ExtensionAPI };
}

function registerFixture(root: string, store: WorkspaceStore, lease: WorkspaceLease, workspace?: Workspace) {
  const { tools, pi } = registry();
  const actors = new Map<string, { attempt: Expert; tools: Map<string, Tool>; session?: SharedExpert }>();
  let onRead: (() => void) | undefined;
  let jobs: AsyncJobManager | undefined;
  function authorize(ctx: ExtensionContext, access: 'read' | 'write', board: Board) {
    const actorSid = ctx.sessionManager.getSessionId();
    if (actorSid === lead) store.assertLease(lease);
    if (access === 'read' && onRead) {
      const callback = onRead;
      onRead = undefined;
      callback();
    }
    if (access === 'read' && actorSid !== lead && actorSid !== main && !actors.has(actorSid)) throw new Error('A bound expert is required.');
    const actor = actors.get(actorSid);
    return actor?.session?.identity(ctx, board) ?? { actorSid, attempt: actor?.attempt };
  }
  registerPlanTools(pi, {
    store: () => store, authorize,
    authorizeTodo(ctx, board) {
      if (ctx.agent.kind === 'main') throw new Error('Main reads team plans through the board.');
      return authorize(ctx, 'read', board);
    },
    nativeTasks: () => jobs?.getAllJobs({ ownerId: member }),
    async discoverRoles() {
      return [{ name: 'native-reader', source: 'user', digest: 'a'.repeat(64), tools: ['read'] },
        { name: 'native-default', source: 'project', digest: 'b'.repeat(64) }];
    },
  })();
  registerProjectTool(pi, () => ({ root, store, lease, workspace }));
  function context(actor: string, attempt = actors.get(actor)?.attempt): ExtensionContext {
    return { cwd: attempt?.cwd ?? root, agent: { id: attempt?.member ?? actor, name: attempt?.role,
      parentId: attempt ? member : undefined, kind: actor === main ? 'main' : 'sub', depth: actor === main ? 0 : actor === lead ? 1 : 2 },
      sessionManager: { getSessionId: () => actor }, setInterval, clearTimer: clearInterval } as unknown as ExtensionContext;
  }
  async function run(name: string, call: string, input: unknown, actor = lead) {
    const registered = actors.get(actor);
    const tool = registered?.tools.get(name) ?? tools.get(name);
    if (!tool) throw new Error(`No registered tool: ${name}`);
    const parsed = tool.parameters.parse(input);
    const ctx = context(actor);
    return tool.execute(call, parsed, undefined, undefined, ctx);
  }
  async function execute(name: string, call: string, input: unknown, actor = lead) {
    return (await run(name, call, input, actor)).details;
  }
  async function group(groupId: string, memberNames: string[] = []) {
    const result = await execute('group', `group-${groupId}`, { action: 'create', name: groupId, memberNames });
    expect(result).toMatchObject({ state: 'accepted', group: { groupId, memberNames } });
  }
  async function ticket(name: string, fields: object = {}) {
    const spec = { name, title: name, brief: `Record for ${name}`, ...fields };
    return recordResult.parse(await execute('ticket', `ticket-${name}`, { action: 'create', spec })).id;
  }
  function reserve(name: string) {
    return store.mutate(board => beginExecution(board, { name, parentSid: lease.session }), lease);
  }
  function bind(claim: SharedAssignment, view: { cwd: string; rootIdentity: string }, job?: { id: string; generation: number }) {
    const attempt = store.mutate(board => {
      const started = startAttempt(board, claim, view.cwd, view.rootIdentity);
      if (job) planExecution(board, started.id).active!.nativeJob = job;
      return bindAttempt(board, started, `session-${started.attemptId}`) as Expert;
    }, lease);
    const expert = registry();
    const session = workspace && new SharedExpert(store, workspace, attempt, context(attempt.sid, attempt), directoryIdentity(attempt.cwd!));
    registerProjectTool(expert.pi, () => ({ store, attempt, sid: attempt.sid }), 'expert');
    if (session) registerHandoff(expert.pi, () => session);
    actors.set(attempt.sid, { attempt, tools: expert.tools, session });
    return attempt;
  }
  function start(name: string, job?: { id: string; generation: number }) {
    return bind(reserve(name), { cwd: root, rootIdentity: directoryIdentity(root) }, job);
  }
  async function startMounted(name: string) {
    const claim = reserve(name);
    return bind(claim, await recoverGroup(store, workspace!, claim.group));
  }
  function read(attempt: Expert, path: string) {
    const cwd = attempt.cwd!;
    const tool = new ReadTool({ cwd, settings: Settings.isolated(), hasUI: false, getSessionFile: () => null, getSessionSpawns: () => '*' });
    return tool.execute('verify-mounted-input', { path });
  }
  return { run, execute, group, ticket, start, startMounted, read, store, root, lease, workspace,
    onNextRead(callback: () => void) { onRead = callback; },
    observeJobs(manager: AsyncJobManager) { jobs = manager; } };
}

function gitSnapshot(root: string, store: WorkspaceStore) {
  const { targetRef, repository: { indexPath } } = store.baseline();
  return { head: git(root, ['rev-parse', 'HEAD']).text(), ref: git(root, ['rev-parse', targetRef]).text(), index: readFileSync(indexPath) };
}


const detailVersion = zod.object({ continuation: zod.object({ next: zod.object({ detailVersion: zod.string() }) }) });
const detailChunk = zod.object({ chunk: zod.string(), next: zod.object({ detailOffset: zod.number() }).nullable() });

async function readLongDetail(query: (input: object) => Promise<unknown>, path: (string | number)[], version: string) {
  const chunks: string[] = [];
  let detailOffset = 0;
  for (;;) {
    const result = detailChunk.parse(await query({ detailPath: path, detailVersion: version, detailOffset }));
    chunks.push(result.chunk);
    if (!result.next) break;
    expect(result.next.detailOffset).toBeGreaterThan(detailOffset);
    detailOffset = result.next.detailOffset;
  }
  return JSON.parse(chunks.join('')) as unknown;
}

test('retired actions and fields cannot write through a surviving tool', () => fixture(async ({ execute, store }) => {
  const before = store.view();
  const actions = {
    group: ['submit', 'review', 'consume', 'transfer', 'ack', 'propose', 'confirm', 'reassign', 'discuss', 'reportConflict', 'resolve', 'confirmChanges', 'withdraw'],
    project: ['analyze', 'prepare', 'finish', 'candidate', 'writeback', 'decide', 'alternatives', 'choose', 'reconcile', 'diagnose', 'escalate', 'rework', 'retireFailedDrafts'],
    ticket: ['ready', 'diagnose', 'retireDrafts'],
    board_query: ['diff', 'git', 'commit', 'disputes'],
  };
  for (const [tool, names] of Object.entries(actions)) {
    for (const action of names) await expect(execute(tool, `removed-${tool}-${action}`, { action })).rejects.toThrow();
  }
  for (const [field, value] of Object.entries({ access: 'inspect', role: 'task', resources: [], criteria: ['Passed'],
    inputs: [], edges: [], outputs: [], submissionCheck: 'required', successorOf: 'prior', awaitSnapshot: true })) {
    await expect(execute('ticket', `removed-${field}`, { action: 'create', spec: { name: 'Read', title: 'Read', brief: 'Read input', [field]: value } }))
      .rejects.toThrow();
  }
  await expect(execute('group', 'communication-field', { action: 'create', name: 'workers', to: 'agent://peer' })).rejects.toThrow();
  await expect(execute('project', 'commit-field', { action: 'complete', revision: 1, commit: true })).rejects.toThrow();
  await expect(execute('board_query', 'delivery-field', { action: 'view', commit: 'HEAD' })).rejects.toThrow();
  expect(store.view()).toEqual(before);
}));

test('blocked and late records do not control bound native work or personal plans (T-A85)', () => fixture(async ({
  execute, group, ticket, start, observeJobs, store,
}) => {
  await group('workers', ['Author', 'Reader']);
  const dependency = await ticket('Unfinished');
  const { id } = recordResult.parse(await execute('ticket', 'blocked-record', { action: 'create', status: 'blocked', spec: {
    name: 'Author', title: 'Update an input', brief: 'Assignee must wait on a separate business record', groupId: 'workers', depends: [dependency],
  } }));
  const jobs = new AsyncJobManager({});
  const active = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  observeJobs(jobs);
  try {
    const agentId = `${member}.Author`;
    const jobId = jobs.register('task', 'Native author job', async ({ reportProgress }) => {
      await reportProgress('Reading input', { progress: [{ id: agentId, currentTool: 'read', toolCount: 2 }] });
      active.resolve();
      return finish.promise;
    }, { ownerId: member, agentId });
    const job = jobs.getJob(jobId)!;
    const author = start('Author', { id: job.id, generation: job.generation });
    const reader = start('Reader');
    await Promise.race([active.promise, job.promise]);
    await execute('team_todo', 'author-plan', planInit, author.sid);
    const prior = store.view();
    const late = await ticket('Read after dispatch', { executionIds: [reader.id], attemptIds: [reader.attemptId] });
    const edit = { action: 'revise', id, expectedRecordRev: 1, spec: {
      assignee: 'Reader', progress: 'Assignment corrected on the board', executionIds: [author.id],
    } };
    for (const actor of [author.sid, main]) {
      await expect(execute('ticket', 'imposter-edit', edit, actor)).rejects.toThrow(/coordinator/);
    }
    const edited = await execute('ticket', 'edit', edit);
    expect(edited).toMatchObject({ ticket: { recordRev: 2, assignee: 'Reader', recordStatus: 'blocked' } });
    expect(await execute('ticket', 'edit', edit)).toEqual(edited);
    expect(await execute('ticket', 'changed-edit', edit)).toMatchObject({ state: 'blocked', message: expect.stringMatching(/Stale ticket/) });
    expect(await execute('ticket', 'mislabel', { action: 'status', id, expectedRecordRev: 2, status: 'completed' }))
      .toMatchObject({ ticket: { recordStatus: 'completed', recordRev: 3 } });
    expect(await execute('board', 'completed-label', { id })).toMatchObject({ tickets: [{ id, recordStatus: 'completed' }],
      executions: [{ executionId: author.id, active: { member: 'Author', attemptId: author.attemptId } }],
      ompTasks: [{ executionId: author.id, attemptId: author.attemptId, status: 'running', currentTool: 'read', toolCount: 2 }],
      plans: [{ executionId: author.id, attemptId: author.attemptId, revision: 1 }] });
    expect(await execute('ticket', 'cancel-record', { action: 'cancel', id, expectedRecordRev: 3, reason: 'Wrong business record' }))
      .toMatchObject({ ticket: { recordStatus: 'cancelled', recordRev: 4 } });
    expect(await execute('board', 'late-record', { id: late })).toMatchObject({ tickets: [{ id: late, recordStatus: 'pending' }],
      executions: [{ executionId: reader.id, active: { attemptId: reader.attemptId } }], ompTasks: [] });
    const after = store.view();
    const { updatedAt: _afterActivity, ...afterWorkspace } = after.workspace!;
    const { updatedAt: _priorActivity, ...priorWorkspace } = prior.workspace!;
    expect(afterWorkspace).toEqual(priorWorkspace);
    expect(after.groups).toEqual(prior.groups);
    expect(executions(after)).toEqual(executions(prior));
    expect(requireActiveAttempt(after, author, author.sid, true)).toMatchObject({ cwd: author.cwd, rootIdentity: author.rootIdentity });
    expect(await execute('team_todo', 'author-continues', { op: 'append', revision: 1, phase: 'Work', items: ['Check final bytes'] }, author.sid))
      .toMatchObject({ plan: { executionId: author.id, attemptId: author.attemptId, revision: 2 } });
    expect(jobs.getRunningJobs({ ownerId: member }).map(row => row.id)).toEqual([jobId]);
    finish.resolve('Done');
    await job.promise;
  } finally {
    finish.resolve('Done');
    await jobs.dispose();
  }
}));

test('planning group edits do not pause, reassign, or retire independent execution branches', () => fixture(async ({
  execute, group, start, store, lease,
}) => {
  await group('workers', ['Author']);
  await group('empty');
  const author = start('Author');
  const revise = { action: 'revise', groupId: 'workers', planRev: 1, purpose: 'Build the API', memberNames: ['Editor'] };
  await expect(execute('group', 'expert-revise', revise, author.sid)).rejects.toThrow(/coordinator/);
  expect(await execute('group', 'revise', revise)).toMatchObject({ group: { memberNames: ['Editor'], purpose: 'Build the API', planRev: 2 } });
  expect(await execute('group', 'stale-revise', revise)).toMatchObject({ state: 'blocked', message: expect.stringMatching(/Stale group/) });
  const pause = { action: 'pause', groupId: 'workers', planRev: 2 };
  const paused = await execute('group', 'pause', pause);
  expect(paused).toMatchObject({ group: { state: 'paused', planRev: 3 } });
  expect(await execute('group', 'pause', pause)).toEqual(paused);
  await expect(execute('group', 'pause', { ...pause, action: 'resume' })).rejects.toThrow(/KEY_REUSED/);
  const receipt = { action: 'receipt', attemptId: 'coordinator', key: 'pause' };
  expect(await execute('board_query', 'group-receipt', receipt)).toMatchObject({ receipt: { state: 'succeeded', result: paused } });
  await expect(execute('board_query', 'foreign-group-receipt', receipt, author.sid)).rejects.toThrow(/denied/i);
  const duringPause = start('Editor');
  expect(duringPause.group).not.toBe(author.group);
  expect(requireActiveAttempt(store.view(), author, author.sid, true)).toMatchObject({ group: author.group, rootIdentity: author.rootIdentity });
  expect(await execute('group', 'resume', { action: 'resume', groupId: 'workers', planRev: 3 }))
    .toMatchObject({ group: { state: 'planning', planRev: 4 } });
  expect(executions(store.view()).map(row => row.id)).toEqual([author.id, duringPause.id]);
  expect(planExecution(store.view(), duringPause.id).planningGroupId).toBe('workers');
  const unassigned = start('Unassigned');
  expect(planExecution(store.view(), unassigned.id).planningGroupId).toBeUndefined();
  await group('overlapping', ['Peer']);
  await group('another', ['Peer']);
  const unambiguousBranch = start('Peer');
  expect(unambiguousBranch.group).toMatch(/^x-/);
  expect(planExecution(store.view(), unambiguousBranch.id).planningGroupId).toBeUndefined();
  const discard = { action: 'discard', groupId: 'empty', planRev: 1, reason: 'No work was started here.' };
  expect(await execute('group', 'discard-empty', discard)).toMatchObject({ group: { state: 'discarded', planRev: 2 } });
  expect(await execute('group', 'discard-planning', { ...discard, groupId: 'workers', planRev: 4 }))
    .toMatchObject({ group: { state: 'discarded', planRev: 5 } });
  expect(logicalGroup(store.view(), author.group).view?.cwd).toBe(author.cwd);
  expect(requireActiveAttempt(store.view(), author, author.sid, true).attemptId).toBe(author.attemptId);
  expect(store.view().tickets).toEqual([]);
  expect(() => store.mutate(board => beginExecution(board, { name: 'Intruder', parentSid: 'wrong-parent' }), lease))
    .toThrow(/not the current coordinator/);
}));

test('board preserves attempt identity while a sourced goal update revokes stale work without touching Git (T-A87)', () => fixture(async ({
  execute, start, store, root, lease,
}) => {
  const startup = await execute('project', 'baseline-start', { action: 'baseline' });
  writeFileSync(join(root, 'first.txt'), 'later user work\n');
  const gitBefore = gitSnapshot(root, store);
  expect(await execute('project', 'baseline-after-edit', { action: 'baseline' })).toEqual(startup);
  expect(await execute('project', 'create-goal', { action: 'create', source: 'startup', text: goal,
    constraints: ['Do not commit'], exclusions: ['vendor'] }))
    .toMatchObject({ teamId: lease.goalId, teamTask: goal, projectGoal, source: { kind: 'startup', text: goal }, goalPlan: { revision: 1 } });
  const author = start('Author');
  await execute('team_todo', 'author-plan', planInit, author.sid);
  const complete = { action: 'complete', revision: 1 };
  await expect(execute('project', 'expert-complete', complete, author.sid)).rejects.toThrow();
  const first = await execute('project', 'complete', complete);
  expect(first).toMatchObject({ state: 'completed', completion: { revision: 1 } });
  expect(await execute('project', 'complete-again', complete)).toEqual(first);
  expect(await execute('board', 'completed-board', {})).toMatchObject({ closed: false, completion: { revision: 1 },
    executions: [{ executionId: author.id, active: { attemptId: author.attemptId } }] });
  const direction = '  Also verify the absent-input case.  ';
  const { feedbackId } = submitUserFeedback(store, main, direction);
  const registry = new AgentRegistry();
  const recipient = 'FeedbackMain';
  registry.register({ id: recipient, displayName: recipient, kind: 'main', session: null });
  const bus = new IrcBus(registry);
  const received: string[] = [];
  bus.attachReceiver(recipient, message => { received.push(message.body); });
  async function reply(text: string) {
    const body = `Feedback progress #${feedbackId}: ${text}`;
    await deliverFeedbackProgress(store, lease, store.view(), recipient, { feedbackIds: [feedbackId], text }, async () => {
      const receipt = await bus.send({ from: member, to: recipient, body, progress: true, localOnly: true });
      return { content: [], details: { message: { op: 'send', receipts: [receipt] } } };
    });
    expect(received.at(-1)).toBe(body);
  }
  const early = 'The added requirement is pending.';
  await reply(early);
  expect(await execute('board', 'early-feedback', {})).toMatchObject({ feedback: [{
    feedbackId, executed: false, replied: false, replies: [{ text: early, executed: false }],
  }] });
  const update = { action: 'update', revision: 1, source: `feedback:${feedbackId}`, text: 'Verify present and absent inputs', constraints: ['Verify absent input'] };
  await expect(execute('project', 'expert-update', update, author.sid)).rejects.toThrow();
  expect(await execute('project', 'update', update)).toMatchObject({ goalPlan: { revision: 2,
    constraints: ['Do not commit', 'Verify absent input'], exclusions: ['vendor'] }, source: { kind: 'feedback', feedbackId, text: direction } });
  expect(await execute('project', 'stale-update', update)).toMatchObject({ state: 'blocked', message: expect.stringMatching(/Stale goal/) });
  expect(await execute('project', 'stale-complete', complete)).toMatchObject({ state: 'blocked' });
  expect(await execute('project', 'expert-history', { action: 'history' }, author.sid)).toMatchObject({ teamTask: goal, projectGoal, history: [
    { goalPlan: { revision: 1 }, source: { text: goal }, completion: { revision: 1 } }, { goalPlan: { revision: 2 }, source: { text: direction } },
  ] });
  expect(await execute('project', 'expert-view', { action: 'view' }, author.sid)).toMatchObject({ goalPlan: { revision: 2 } });
  const board = await execute('board', 'current-board', {});
  expect(board).toMatchObject({ closed: false, goal: update.text, teamTask: goal, projectGoal, goalPlan: { revision: 2 },
    goalSource: { kind: 'feedback', feedbackId }, userConditions: { constraints: ['Do not commit', 'Verify absent input'], exclusions: ['vendor'] },
    executions: [{ status: 'stale', active: { attemptId: author.attemptId, state: 'active', goalRevision: 1, stale: true } }],
    members: { experts: [] }, plans: [{ executionId: author.id, revision: 1 }],
    feedback: [{ feedbackId, executed: true, replied: false }] });
  expect(board).not.toMatchObject({ completion: { revision: 1 } });
  const applied = 'The goal now includes the absent-input requirement.';
  await reply(applied);
  expect(await execute('board', 'applied-feedback', {})).toMatchObject({ feedback: [{ feedbackId, executed: true, replied: true,
    replies: [{ text: early, executed: false }, { text: applied, executed: true }] }] });
  expect(() => requireActiveAttempt(store.view(), author, author.sid, true)).toThrow(/stale/i);
  expect(requireActiveAttempt(store.view(), author, author.sid).cwd).toBe(author.cwd);
  expect(store.view().goalCompletions).toHaveLength(1);
  expect(readFileSync(join(root, 'first.txt'), 'utf8')).toBe('later user work\n');
  expect(gitSnapshot(root, store)).toEqual(gitBefore);
}));

test('board lists peer addresses without disclosing another branch root', () => fixture(async ({ execute, group, start }) => {
  await group('alpha', ['AlphaRead']);
  await group('beta', ['BetaRead']);
  const reader = start('AlphaRead');
  const peer = start('BetaRead');
  const view = await execute('board', 'view', {}, reader.sid);
  expect(view).toMatchObject({ tickets: [], members: { experts: [
    { address: `agent://${reader.member}`, cwd: reader.cwd }, { address: `agent://${peer.member}`, attemptId: peer.attemptId },
  ] } });
  const other = await execute('board', 'other', { groupId: peer.group, executionId: peer.id }, reader.sid);
  expect(other).toMatchObject({ groups: [{ groupId: peer.group }], executions: [{ executionId: peer.id, active: { member: 'BetaRead' } }] });
  expect(other).not.toMatchObject({ executions: [{ active: { cwd: peer.cwd } }] });
}));

test('local diagnostics reports recorded restore progress without disclosing a different group or sending a report', () => fixture(async ({
  execute, group, start, store, lease, root,
}) => {
  await group('alpha', ['AlphaRead']);
  await group('beta', ['BetaRead']);
  const author = start('AlphaRead');
  const peer = start('BetaRead');
  const progressAt = Date.now() - 1000;
  const secret = 'private-reservation-token';
  store.mutate((board, db) => {
    for (const groupId of [author.group, peer.group]) {
      const tx = ledgerTransaction(board, db, groupId);
      tx.state.fence = { kind: 'restore', token: secret, generation: 3, epoch: lease.runEpoch };
      tx.state.restoreProgress = { phase: 'verifying_content', epoch: lease.runEpoch, generation: 3,
        providerInstance: 'private-provider-instance', head: tx.group.head, workRev: tx.group.workRev,
        verifiedPaths: 7, verifiedPathBytes: 873, lastProgressAt: progressAt,
        failure: { code: 'RESTORE_PROOF_LOST', effect: 'unknown', message: 'Private native failure' } };
      writeState(tx);
    }
  }, lease);
  const before = store.view();
  const scoped = await execute('board_query', 'scoped-diagnostics', { action: 'diagnostics' }, author.sid);
  expect(scoped).toMatchObject({ state: 'local_diagnostics', scope: 'attempt', stage: 'verifying_content', runEpoch: lease.runEpoch,
    lastProgressAt: progressAt, blocker: { category: 'RESTORE_PROOF_LOST' },
    groups: [{ groupId: author.group, progress: { generation: 3, verifiedPaths: 7, verifiedPathBytes: 873 } }],
    nextStep: expect.stringContaining('Ask Main'), evidence: { path: '.omp/conductor/state.db', goalId: lease.goalId },
    reportIssue: { sent: false, available: false, message: expect.stringContaining('No report was sent') } });
  expect(JSON.stringify(scoped)).not.toMatch(/beta|private-reservation-token|private-provider-instance|Private native failure/);
  expect(readFileSync(join(root, '.omp', 'conductor', 'state.db')).subarray(0, 15).toString()).toBe('SQLite format 3');
  await expect(execute('board_query', 'foreign-diagnostics', { action: 'diagnostics', groupId: peer.group }, author.sid))
    .rejects.toThrow(/another branch/);
  const bound = await execute('board_query', 'main-diagnostics', { action: 'diagnostics' }, main);
  expect(bound).toMatchObject({ scope: 'goal', groups: expect.arrayContaining([
    expect.objectContaining({ groupId: author.group }), expect.objectContaining({ groupId: peer.group }),
  ]) });
  expect(store.view()).toEqual(before);
}));

test('bound Main reads a pending handoff receipt without mistaking saved changes for a merge', () => fixture(async ({
  store, lease, root,
}) => {
  const reader = openWorkspaceStore(root, lease.goalId);
  try {
    const attempt = store.mutate(board => {
      const claim = beginExecution(board, { name: 'PrepareReceipt', parentSid: lease.session });
      return bindAttempt(board, startAttempt(board, claim, root, directoryIdentity(root)), 'receipt-author');
    }, lease);
    const workspace = store.view().workspace!;
    const intent: WorkspaceIntent = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: attempt.sid!, kind: 'handoff',
      attemptId: attempt.attemptId, opKey: 'waiting-merge', expectedRevision: workspace.goalRev, authRev: attempt.authRev,
      mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity };
    const payload = { outcome: 'submit', kind: 'files', summary: 'Submit selected code', evidence: [] };
    store.beginIntent(intent, payload);

    const { pi, tools } = registry();
    const authorize = (ctx: ExtensionContext) => ({ actorSid: ctx.sessionManager.getSessionId() });
    registerPlanTools(pi, { store: () => reader, authorize, authorizeTodo: authorize }, 'main');
    const tool = tools.get('board_query')!;
    const query = tool.parameters.parse({ action: 'receipt', attemptId: intent.attemptId, key: intent.opKey });
    const read = (sid: string) => tool.execute('receipt-query', query, undefined, undefined, {
      agent: { kind: 'main', depth: 0 }, sessionManager: { getSessionId: () => sid },
    } as ExtensionContext);
    expect((await read(main)).details).toMatchObject({ receipt: { state: 'pending', result: {
      kind: 'files', disposition: 'pending', summary: payload.summary, paths: [],
    } } });
    store.updateHandoff(intent, payload, () => ({ result: { kind: 'files', disposition: 'pending',
      save: { state: 'saved', head: workspace.head, paths: ['first.txt'] } } }));
    const saved = (await read(main)).details;
    expect(saved).toMatchObject({ receipt: { state: 'pending', result: { save: { state: 'saved', paths: ['first.txt'] } } } });
    expect(saved).not.toHaveProperty('receipt.result.push');
    expect((await read('foreign-main')).details).toMatchObject({ state: 'main_unbound' });
  } finally { reader.close(); }
}));

test('tool descriptions follow native capabilities after registration without changing authority', () => {
  const { tools, pi } = registry();
  const active = new Set<string>();
  pi.getActiveTools = () => [...active];
  const noAuthority = (): never => { throw new Error('Prompt rendering must not access a workspace.'); };
  registerPlanTools(pi, { store: noAuthority, authorize: noAuthority, authorizeTodo: noAuthority }, 'coordinator', true);
  registerProjectTool(pi, noAuthority, 'coordinator', true);
  const project = tools.get('project')!;
  const board = tools.get('board')!;
  expect(project.description).not.toMatch(/commit\.draft|\?progress/);
  active.add('eval');
  expect(project.description).toContain('commit.draft');
  expect(board.description).toContain('tool.board(');
  expect(board.description).not.toContain('`write`');
  active.delete('eval');
  active.add('write');
  expect(board.description).toContain('`write`');
  expect(board.description).not.toContain('tool.board(');
  expect(project.description).toContain('?progress');
  expect(project.description).not.toContain('commit.draft');
  registerProjectTool(pi, noAuthority, 'coordinator', false);
  expect(tools.get('project')!.description).not.toContain('?progress');
});

test('coordinator and expert board_query schemas reject the Main-only recovery action', () => {
  for (const role of ['coordinator', 'expert'] as const) {
    const { tools, pi } = registry();
    const noAuthority = (): never => { throw new Error('Schema admission must not reach workspace authority.'); };
    registerPlanTools(pi, { store: noAuthority, authorize: noAuthority, authorizeTodo: noAuthority }, role);
    const query = tools.get('board_query')!.parameters;
    expect(query.parse({ action: 'view' })).toEqual({ action: 'view' });
    expect(() => query.parse({ action: 'recovery' })).toThrow(/action.*was "recovery"/);
  }
});

test('board and recovery command read archived commitments without writing live business state', () => fixture(async ({
  execute, start, store, lease, root,
}) => {
  const expert = start('ConsultHistory');
  const acceptance = `${'旧契约'.repeat(3000)} complete historic text`;
  const promises = Array.from({ length: 14 }, (_, i) => ({ promiseId: `archived-${i + 1}`, output: `document-${i + 1}`,
    consumerGroupIds: ['reader'], contactDuty: 'Former author', neededAt: 'Before integration',
    acceptance: i === 12 ? acceptance : 'Review the original conditions', internal: 'private historical session data' }));
  const archiveId = store.mutate((board, db) => {
    const { id } = db.query<{ id: number }, []>('SELECT max(id) AS id FROM goals').get()!;
    db.exec('CREATE TABLE IF NOT EXISTS workspace_goal_migrations (goal_row_id INTEGER PRIMARY KEY, format INTEGER NOT NULL, snapshot TEXT NOT NULL)');
    db.run('INSERT INTO workspace_goal_migrations VALUES (?, ?, ?)', [id, 4, JSON.stringify({ board: { ...board, groups: [{ groupId: 'authors', promises }] } })]);
    db.run('INSERT INTO workspace_goal_migrations VALUES (?, ?, ?)', [id + 1, 4, JSON.stringify({ board: {
      ...board, workspace: { ...board.workspace, goalId: 'different-goal' }, groups: [{ groupId: 'outsiders', promises }],
    } })]);
    return id;
  }, lease);
  const before = store.view();
  const first = await execute('board_query', 'history-first', { action: 'history' }, expert.sid);
  expect(first).toMatchObject({ archiveId, format: 4, total: 14, nextCursor: 12 });
  expect(JSON.stringify(first)).not.toMatch(/private historical session data|different-goal|archived-13/);
  expect(await execute('board_query', 'main-history', { action: 'history' }, main)).toEqual(first);
  const query = { action: 'history', cursor: 12, limit: 2 };
  const second = await execute('board_query', 'history-next', query, expert.sid);
  expect(second).toMatchObject({ nextCursor: null, commitments: [{ promiseId: 'archived-13' }, { promiseId: 'archived-14' }],
    continuation: { next: { cursor: 12, limit: 2 } } });
  expect(await readLongDetail(input => execute('board_query', 'history-text', { ...query, ...input }, expert.sid),
    ['commitments', 0, 'acceptance'], detailVersion.parse(second).continuation.next.detailVersion)).toBe(acceptance);
  await expect(execute('board_query', 'foreign-archive', { ...query, id: String(archiveId + 1) }, expert.sid)).rejects.toThrow();
  await expect(execute('board_query', 'unbound-expert', { action: 'history' }, 'unbound')).rejects.toThrow(/bound expert/);
  type CommandHandler = Parameters<ExtensionAPI['registerCommand']>[1]['handler'];
  const commands = new Map<string, CommandHandler>();
  registerRecoveryCommands({ registerCommand(name, command) {
    commands.set(name, command.handler);
  } } as Pick<ExtensionAPI, 'registerCommand'> as ExtensionAPI, () => store);
  let notice = '';
  const ctx = { cwd: root, ui: { notify: (text: string) => { notice = text; } } } as unknown as Parameters<CommandHandler>[1];
  const history = commands.get('team-history')!;
  await history(`legacy ${archiveId}`, ctx);
  expect(notice).toContain('archived-12');
  expect(notice).toContain(`/team-history legacy ${archiveId} 12`);
  let next = `legacy ${archiveId} 12`;
  const archivePages = [];
  for (let i = 0; i < 8 && next; i++) {
    await history(next, ctx);
    archivePages.push(notice);
    next = notice.match(/More commitments: \/team-history (legacy [^\n]+)/)?.[1] ?? '';
  }
  expect(next).toBe('');
  expect(archivePages.join('\n')).toContain('complete historic text');
  expect(archivePages.join('\n')).toContain('archived-14');
  expect(store.view()).toEqual(before);
}));

test('board reads its summary and records from the same snapshot during another connection update', () => fixture(async ({
  execute, ticket, store, lease, root, onNextRead,
}) => {
  const id = await ticket('Original title');
  const previous = store.view().workspace!.head!;
  const next = 'new-main-revision';
  const writer = openWorkspaceStore(root, lease.goalId);
  try {
    onNextRead(() => writer.mutate(board => {
      board.workspace!.head = next;
      board.tickets.find(record => record.id === id)!.title = 'Updated title';
    }, lease));
    expect(await execute('board', 'racing-read', { id })).toMatchObject({
      workspace: { head: previous }, tickets: [{ id, title: 'Original title' }],
    });
    expect(await execute('board', 'later-read', { id })).toMatchObject({
      workspace: { head: next }, tickets: [{ id, title: 'Updated title' }],
    });
  } finally { writer.close(); }
}));

test('host role discovery is coordinator-only and keeps omitted tool declarations distinct', () => fixture(async ({ execute, start }) => {
  const expert = start('Reader');
  const query = { action: 'roles' };
  const roles = await execute('board_query', 'discover', query);
  expect(roles).toEqual({ roles: [{ name: 'native-reader', source: 'user', digest: 'a'.repeat(64), tools: ['read'] },
    { name: 'native-default', source: 'project', digest: 'b'.repeat(64) }] });
  expect(await execute('board_query', 'role-details', { ...query, detailPath: ['roles', 0, 'tools'] })).toMatchObject({ value: ['read'] });
  for (const actor of [main, expert.sid]) {
    expect(await execute('board_query', 'forbidden-discovery', query, actor)).toMatchObject({ state: 'blocked' });
  }
}));

function boardWire(result: Awaited<ReturnType<Tool['execute']>>) {
  const content = result.content[0];
  if (content?.type !== 'text') throw new Error('Missing board wire text.');
  expect(Buffer.byteLength(content.text)).toBeLessThanOrEqual(24 * 1024);
  const parsed = JSON.parse(content.text) as unknown;
  expect(parsed).toEqual(JSON.parse(JSON.stringify(result.details)));
  return parsed;
}

test('oversized board and scoped continuations preserve exact evidence and reject stale versions', () => fixture(async ({
  execute, run, group, start, ticket, store, lease,
}) => {
  await group('source', ['SourceReader']);
  await group('consumer', ['ConsumerRead']);
  const source = start('SourceReader');
  const consumer = start('ConsumerRead');
  const id = await ticket('Consumer record', { groupId: 'consumer', executionIds: [consumer.id] });
  const migrationWarning = `Clarify missing historical dependencies for ${id}: archived-input.`;
  store.mutate(board => { board.tickets.find(ticket => ticket.id === id)!.migrationWarning = migrationWarning; }, lease);
  const report = { summary: 'Checked consumer evidence', evidence: ['consumer evidence receipt'], next: 'Review the report' };
  const { id: reportId } = store.mutate(board => issueReport(board, 'manual', report), lease);
  const expectedReport = { id: reportId, reason: 'manual', ...report };
  expect(await execute('board', 'first-board', { id })).toMatchObject({ tickets: [{ id, migrationWarning }], supervision: { current: expectedReport } });
  expect(await execute('ticket', 'cancel-consumer', { action: 'cancel', id, expectedRecordRev: 1, reason: 'Reassigned' }))
    .toMatchObject({ ticket: { recordStatus: 'cancelled', reason: 'Reassigned', migrationWarning } });
  const reopened = await execute('ticket', 'reopen-consumer', { action: 'status', id, expectedRecordRev: 2, status: 'pending' });
  expect(reopened).toMatchObject({ ticket: { recordStatus: 'pending', migrationWarning } });
  expect(reopened).not.toHaveProperty('ticket.reason', 'Reassigned');
  expect(await execute('board', 'main-board', {}, main)).toMatchObject({ supervision: { current: expectedReport } });
  await expect(execute('board_query', 'private-supervision', { detailPath: ['supervision'] }, consumer.sid)).rejects.toThrow(/No public board detail/);
  await expect(execute('board_query', 'private-root', { executionId: source.id, detailPath: ['executions', 0, 'active', 'cwd'] }, consumer.sid))
    .rejects.toThrow(/No public board detail/);
  const summary = '证据"\\\n😀'.repeat(5000);
  const head = store.view().workspace!.head!;
  store.mutate(board => { board.tickets.find(ticket => ticket.id === id)!.progress = summary; }, lease);
  submitUserFeedback(store, main, 'Verify the branch input.');
  const compact = boardWire(await run('board', 'large-board', {}));
  const version = detailVersion.parse(compact).continuation.next.detailVersion;
  expect(compact).toMatchObject({ workspace: { head }, tickets: [{ id, migrationWarning }], supervision: { current: { id: reportId } },
    executions: [{ executionId: source.id }, { executionId: consumer.id }] });
  const read = async (input: object) => boardWire(await run('board_query', 'large-detail', input));
  expect(await read({ detailPath: ['tickets', 0, 'migrationWarning'], detailVersion: version })).toMatchObject({ value: migrationWarning, next: null });
  expect(await read({ detailPath: ['supervision', 'current'], detailVersion: version })).toMatchObject({ value: expectedReport, next: null });
  const path = ['tickets', 0, 'progress'];
  await expect(read({ detailPath: path, detailVersion: '' })).rejects.toThrow();
  await expect(read({ detailPath: path, detailVersion: '0'.repeat(64) })).rejects.toThrow(/Board detail changed/);
  await expect(read({ detailPath: path, detailOffset: 1 })).rejects.toThrow(/requires its returned version/);
  expect(await readLongDetail(read, path, version)).toBe(summary);
  store.mutate(board => { board.tickets.find(ticket => ticket.id === id)!.progress = 'Changed progress'; }, lease);
  await expect(read({ detailPath: path, detailVersion: version })).rejects.toThrow(/Board detail changed/);
}));

const reportRef = zod.object({
  action: zod.literal('report'), executionId: zod.string(), attemptId: zod.string(),
  detailPath: zod.array(zod.literal('report')).min(1).max(1), detailOffset: zod.number(), detailVersion: zod.string(),
}).strict();
const reportPreview = zod.object({ executions: zod.array(zod.object({ history: zod.array(zod.object({
  attemptId: zod.string(), reportDetail: reportRef.optional(),
})) })) });
const reportPage = zod.object({ version: zod.string(), format: zod.literal('json'), offset: zod.number(), chunk: zod.string(),
  next: reportRef.nullable() });

test('historical report pages survive heartbeat changes and reconstruct an oversized authorized original byte for byte', () => fixture(async ({
  group, start, run, store, lease,
}) => {
  await group('source', ['Author', 'Peer', 'Verifier']);
  await group('elsewhere', ['Outsider']);
  const author = start('Author');
  const peer = start('Peer');
  const outsider = start('Outsider');
  const original = { outcome: 'blocked' as const, summary: `Private finding 证据😀"\\\n\t\u0000${'隐私😀"\\\n'.repeat(25_000)}`,
    evidence: ['证据𠮷', '\\u0000', 'Exact terminal text\n'] };
  const exact = JSON.stringify(original);
  expect(Buffer.byteLength(exact)).toBeGreaterThan(256 * 1024);
  const ws = store.view().workspace!;
  store.applyHandoff({ goalId: ws.goalId, runEpoch: ws.runEpoch, actorSid: author.sid, attemptId: author.attemptId, kind: 'handoff',
    opKey: 'large-report', expectedRevision: ws.goalRev, authRev: author.authRev, mountGeneration: author.generation, rootIdentity: author.rootIdentity },
  original, board => {
    closeAttempt(board, author, 'blocked', original.summary, original.evidence);
    return { state: 'recorded' };
  });
  const snapshot = store.read((_board, db) => db.query<{ size: number }, []>(
    'SELECT length(CAST(snapshot AS BLOB)) AS size FROM goals ORDER BY id DESC LIMIT 1').get()!);
  expect(snapshot.size).toBeLessThan(256 * 1024);
  const selection = { executionId: author.id };
  const selector = { action: 'report' as const, executionId: author.id, attemptId: author.attemptId };
  const read = async (args: object, actor = lead) => boardWire(await run('board_query', 'execution-report', args, actor));
  const boardPayload = boardWire(await run('board', 'initial-report-board', selection, lead));
  expect(boardPayload).toMatchObject({ executions: [{ history: [{ report: { outcome: 'blocked', detail: { digest: expect.any(String) } } }] }] });
  const firstLink = reportPreview.parse(boardPayload).executions[0]!.history[0]!.reportDetail!;
  const { detailVersion, ...reportSelector } = firstLink;
  expect(detailVersion).toMatch(/^[a-f0-9]{64}$/);
  expect(reportSelector).toEqual({ ...selector, detailPath: ['report'], detailOffset: 0 });
  expect(await read(selector)).toEqual({ reportDetail: firstLink });
  expect(await read(selector, outsider.sid)).toEqual({ reportAvailable: false });
  expect(await read({ ...selector, executionId: outsider.id, attemptId: outsider.attemptId })).toEqual({ reportAvailable: false });
  expect(await read({ ...selector, executionId: outsider.id })).toEqual({ reportAvailable: false });
  for (const detailPath of [[], ['report', 'report'], ['executions', 0, 'history']]) {
    await expect(read({ ...firstLink, detailPath })).rejects.toThrow();
  }
  const first = reportPage.parse(await read(firstLink));
  expect(first.offset).toBe(0);
  expect(first.chunk.isWellFormed()).toBe(true);
  const next = first.next!;
  await expect(read(next, outsider.sid)).rejects.toThrow(/No public board detail/);
  // This reader is authorized for a fresh report read, but not another role/attempt's in-progress page.
  const replay = await run('board_query', 'foreign-report-page', next, main);
  expect(replay.isError).toBe(true);
  expect(boardWire(replay)).toMatchObject({ code: 'BOARD_DETAIL_CHANGED', restart: { ...selector, detailPath: ['report'], detailOffset: 0 } });
  expect(replay.details).not.toHaveProperty('chunk');
  expect(await read(selector, main)).toHaveProperty('reportDetail');
  expect(await read(selector, peer.sid)).toEqual({ reportAvailable: false });
  store.mutate(board => { closeAttempt(board, peer, 'interrupt'); }, lease);
  await expect(read(selector, peer.sid)).rejects.toThrow(/active|attempt/i);
  const { detailVersion: _version, ...unguarded } = next;
  await expect(read(unguarded)).rejects.toThrow(/requires its returned version/);
  const pair = exact.indexOf('😀');
  await expect(read({ ...next, detailOffset: pair + 1 })).rejects.toThrow(/splits a UTF-16 surrogate pair/);
  store.mutate(board => {
    issueReport(board, 'interval', { summary: 'Unrelated progress heartbeat '.repeat(1000), evidence: [], next: 'Wait' });
  }, lease);
  const outline = boardWire(await run('board', 'compact-report-board', selection, lead));
  expect(outline).toHaveProperty('continuation');
  expect(reportPreview.parse(outline).executions[0]!.history[0]!.reportDetail).toEqual(firstLink);
  const scoped = boardWire(await run('board_query', 'scoped-report-board', { action: 'view', ...selection }, lead));
  expect(reportPreview.parse(scoped).executions[0]!.history[0]!.reportDetail).toEqual(firstLink);
  const chunks = [first.chunk];
  let offset = first.chunk.length;
  let cursor = first.next;
  while (cursor) {
    expect(cursor).toEqual({ ...firstLink, detailOffset: offset });
    const page = reportPage.parse(await read(cursor));
    expect(page.version).toBe(first.version);
    expect(page.offset).toBe(offset);
    expect(page.chunk.isWellFormed()).toBe(true);
    expect(page.chunk.length).toBeGreaterThan(0);
    chunks.push(page.chunk);
    offset += page.chunk.length;
    cursor = page.next;
  }
  expect(chunks.length).toBeGreaterThan(2);
  expect(Buffer.from(chunks.join(''))).toEqual(Buffer.from(exact));
  // Simulate restoring a control snapshot with different visible report content for the same selector.
  const replacement = { outcome: 'blocked' as const, summary: 'Restored report', evidence: ['Original to this snapshot'] };
  store.mutate(board => { planExecution(board, author.id).history[0]!.report = replacement; }, lease);
  const stale = await run('board_query', 'stale-report-page', next, lead);
  expect(stale.isError).toBe(true);
  const restart = { ...selector, detailPath: ['report'], detailOffset: 0 };
  expect(boardWire(stale)).toMatchObject({ code: 'BOARD_DETAIL_CHANGED', restart });
  expect(stale.details).not.toHaveProperty('chunk');
  expect(await read(restart)).toMatchObject({ value: replacement, next: null });
}));

test('plan ownership and read selectors resolve explicit record references, not labels', () => fixture(async ({
  execute, group, start, ticket, store,
}) => {
  await group('alpha', ['FirstReader']);
  await group('beta', ['OtherReader']);
  const a = start('FirstReader');
  const b = start('OtherReader');
  const linked = await ticket('Reader assignment', { attemptIds: [b.attemptId] });
  const labelOnly = await ticket('OtherReader', { assignee: 'OtherReader' });
  const before = store.view().workspace!.goalRev;
  await Promise.all([execute('team_todo', 'plan-a', planInit, a.sid), execute('team_todo', 'plan-b', planInit, b.sid), execute('team_todo', 'plan-lead', planInit)]);
  expect(await execute('team_todo', 'own', {}, a.sid)).toMatchObject({ plans: [{ executionId: a.id, attemptId: a.attemptId }] });
  const row = { executionId: b.id, group: b.group, revision: 1, attemptId: b.attemptId, historical: false };
  for (const selectors of [{ member: 'OtherReader' }, { groupId: b.group }, { id: linked }, { executionId: b.id },
    { member: 'OtherReader', groupId: b.group, id: linked, executionId: b.id }]) {
    const view = await execute('team_todo', 'peer-plan', selectors, a.sid);
    expect(view).toMatchObject({ plans: [row] });
    expect(JSON.stringify(view)).not.toContain(b.sid);
  }
  for (const selectors of [{ id: labelOnly }, { id: linked, groupId: 'alpha' }, { executionId: b.id, member: 'FirstReader' }]) {
    expect(await execute('team_todo', 'no-match', selectors, a.sid)).toEqual({ plans: [] });
  }
  for (const actor of [a.sid, lead]) {
    await expect(execute('team_todo', 'write-peer', { ...planInit, executionId: b.id }, actor)).rejects.toThrow();
  }
  await expect(execute('team_todo', 'main-plan', planInit, main)).rejects.toThrow(/Main reads/);
  expect(await execute('board', 'main-plans', {}, main)).toMatchObject({ plans: expect.arrayContaining([expect.objectContaining(row)]) });
  expect(await execute('team_todo', 'stale-plan', { op: 'append', revision: 2, phase: 'Work', items: ['Stale'] }, b.sid))
    .toMatchObject({ code: 'PLAN_REVISION_CHANGED', revision: 1 });
  expect(store.view().workspace!.goalRev).toBe(before);
  submitUserFeedback(store, main, 'Hold further work.', 'pause');
  expect(await execute('team_todo', 'paused-plan', {}, b.sid)).toMatchObject({ plans: [row] });
  expect(await execute('team_todo', 'paused-plan-write', { op: 'append', revision: 1, phase: 'Work', items: ['Paused'] }, b.sid))
    .toMatchObject({ state: 'blocked' });
  expect(() => start('NotStarted')).toThrow(/not accepting native tasks/);
}));

test('logical group views show steps completed in a later phase while the first phase is pending', () => fixture(async ({
  execute, group, start,
}) => {
  await group('Backend', ['Author']);
  const author = start('Author');
  const peer = start('Peer');
  await execute('team_todo', 'lead-plan', planInit);
  const result = await execute('team_todo', 'author-plan', { op: 'init', list: [
    { phase: 'Fix', items: ['Handle ties'] }, { phase: 'Test', items: ['Reproduce duplicate results'] },
  ] }, author.sid);
  const itemId = planResult.parse(result).plan.list[1]!.items[0]!.itemId;
  const row = { planningGroupId: 'Backend', group: author.group, executionId: author.id, revision: 2, list: [
    { phase: 'Fix', items: [{ task: 'Handle ties', status: 'pending' }] },
    { phase: 'Test', items: [{ itemId, task: 'Reproduce duplicate results', status: 'completed' }] },
  ] };
  expect(await execute('team_todo', 'finish-test', { op: 'done', itemId, revision: 1 }, author.sid)).toMatchObject({ plan: row });
  for (const tool of ['team_todo', 'board', 'board_query']) {
    const input = tool === 'board_query' ? { action: 'plans', groupId: 'Backend' } : { groupId: 'Backend' };
    expect(await execute(tool, 'group-plans', input, tool === 'team_todo' ? peer.sid : main)).toMatchObject({ plans: [row] });
  }
  expect(await execute('team_todo', 'all-plans', { all: true }, peer.sid)).toMatchObject({ plans: [
    { revision: 1, list: [{ phase: 'Work', items: [{ status: 'pending' }, { status: 'pending' }] }] }, row,
  ] });
}));

test('long plan writes and reads have scoped continuations that expire after a plan edit', () => fixture(async ({ run, execute }) => {
  const summary = '证据"\\\n😀'.repeat(2500);
  const long = { op: 'init', list: [{ phase: 'Long investigation', items: [summary, 'Final item'] }] };
  const continuation = zod.object({ continuation: zod.object({ next: zod.object({ action: zod.enum(['plan', 'plans']),
    member: zod.string().optional(), detailPath: zod.array(zod.string()), detailVersion: zod.string(), detailOffset: zod.number(),
  }) }) });
  const written = boardWire(await run('team_todo', 'long-init', long));
  const nextWrite = continuation.parse(written).continuation.next;
  expect(nextWrite.action).toBe('plan');
  const read = async (input: object) => boardWire(await run('board_query', 'plan-detail', input));
  expect(await readLongDetail(input => read({ action: 'plan', ...input }), ['plan', 'list', 0, 'items', 0, 'task'], nextWrite.detailVersion)).toBe(summary);
  const view = boardWire(await run('team_todo', 'long-view', { member: 'PlanLead' }));
  const nextView = continuation.parse(view).continuation.next;
  expect(nextView).toMatchObject({ action: 'plans', member: 'PlanLead' });
  expect(await read({ ...nextView, detailPath: ['plans', 0, 'list', 0, 'items', 1, 'task'] })).toMatchObject({ value: 'Final item', next: null });
  await execute('team_todo', 'append', { op: 'append', revision: 1, phase: 'Long investigation', items: ['New final item'] });
  await expect(read(nextWrite)).rejects.toThrow(/Board detail changed/);
  await expect(read(nextView)).rejects.toThrow(/Board detail changed/);
  expect(boardWire(await run('team_todo', 'long-init', long))).toEqual(written);
}));

live('report-only handoff is independent of personal plans and only the bound attempt can replay it', () => fixture(async ({
  execute, group, startMounted, read, store, root,
}) => {
  const names = ['NoPlan', 'PartialPlan', 'EmptyPlan', 'AbandonedPlan', 'CompletedPlan'];
  await group('readers', names);
  const attempts = [];
  for (const name of names) attempts.push(await startMounted(name));
  const report = { outcome: 'submit', kind: 'report', summary: 'Read the fixture input.', evidence: ['Observed first.txt'] };
  const before = gitSnapshot(root, store);
  for (const [i, attempt] of attempts.entries()) {
    if (i > 0) {
      let plan = planResult.parse(await execute('team_todo', 'init', planInit, attempt.sid)).plan;
      for (const [step, item] of plan.list[0]!.items.entries()) {
        const ops = i === 1 ? (step === 0 ? ['start'] : []) : i === 2 ? ['rm'] : i === 3 ? ['abandon'] : ['start', 'done'];
        for (const op of ops) plan = planResult.parse(await execute('team_todo', `${op}-${item.itemId}`,
          { op, revision: plan.revision, itemId: item.itemId }, attempt.sid)).plan;
      }
    }
    const verified = await read(attempt, 'first.txt');
    expect(verified.isError).not.toBe(true);
    expect(verified.content).toMatchObject([{ type: 'text', text: expect.stringContaining('first.txt') }]);
    const result = await execute('handoff', 'submit', report, attempt.sid);
    expect(result).toMatchObject({ state: 'succeeded', disposition: 'report', attemptId: attempt.attemptId, paths: [] });
    expect(await execute('handoff', 'submit', report, attempt.sid)).toEqual(result);
    await expect(execute('handoff', 'submit', { ...report, summary: 'Different evidence' }, attempt.sid)).rejects.toThrow(/KEY_REUSED/);
    await expect(execute('handoff', 'submit-new', report, attempt.sid)).rejects.toThrow(/only an existing receipt/);
    expect(await execute('board_query', 'own-receipt', { action: 'receipt', attemptId: attempt.attemptId, key: 'submit' }, attempt.sid))
      .toMatchObject({ receipt: { state: 'succeeded', attemptId: attempt.attemptId } });
  }
  await expect(execute('board_query', 'other-receipt', { action: 'receipt', attemptId: attempts[0]!.attemptId, key: 'submit' }, attempts[1]!.sid))
    .rejects.toThrow(/denied/i);
  expect(await execute('board', 'sealed', {})).toMatchObject({ tickets: [], executions: attempts.map(attempt => ({
    executionId: attempt.id, status: 'done', history: [{ state: 'sealed', attemptId: attempt.attemptId, report: { outcome: 'submit', evidence: report.evidence } }],
  })), plans: attempts.slice(1).map(attempt => ({ executionId: attempt.id, attemptId: attempt.attemptId, historical: true })) });
  expect(store.view().publications ?? []).toEqual([]);
  expect(readFileSync(join(root, 'first.txt'), 'utf8')).toBe('first.txt\n');
  expect(gitSnapshot(root, store)).toEqual(before);
}, true), 15_000);

live('ticket edits and planning pause do not control an expert file submit or transfer a draft', () => fixture(async ({
  execute, group, ticket, startMounted, store, root, workspace,
}) => {
  await group('workers', ['Author', 'Peer']);
  const record = await ticket('Author', { assignee: 'Author', groupId: 'workers' });
  const author = await startMounted('Author');
  const peer = await startMounted('Peer');
  const plan = planResult.parse(await execute('team_todo', 'author-plan', planInit, author.sid)).plan;
  const before = gitSnapshot(root, store);
  writeFileSync(join(author.cwd!, 'first.txt'), 'Author saved text\n');
  writeFileSync(join(author.cwd!, 'carry.txt'), 'Author draft\n');
  writeFileSync(join(peer.cwd!, 'second.txt'), 'Peer saved text\n');
  const incompleteTicket = await ticket('Peer record', { executionIds: [peer.id] });
  expect(await execute('ticket', 'cancel-label', { action: 'cancel', id: record, expectedRecordRev: 1 }))
    .toMatchObject({ ticket: { recordStatus: 'cancelled' } });
  expect(await execute('group', 'pause-label', { action: 'pause', groupId: 'workers', planRev: 1 }))
    .toMatchObject({ group: { state: 'paused' } });
  const selection = { outcome: 'ready', paths: ['first.txt'], summary: 'Save selected text' };
  expect(await execute('handoff', 'ready', selection, author.sid)).toMatchObject({ state: 'succeeded', disposition: 'saved' });
  const main = (await workspace!.status()).views.main!.cwd;
  expect(readFileSync(join(main, 'first.txt'), 'utf8')).toBe('first.txt\n');
  expect(await execute('team_todo', 'still-owned', { op: 'append', revision: plan.revision, phase: 'Work', items: ['Verify selected work'] }, author.sid))
    .toMatchObject({ plan: { executionId: author.id, attemptId: author.attemptId, revision: plan.revision + 1 } });
  const submit = { outcome: 'submit', kind: 'files', summary: 'Submit file changes' };
  expect(await execute('handoff', 'peer-submit', submit, peer.sid)).toMatchObject({
    state: 'succeeded', disposition: 'merged', paths: ['second.txt'], attemptId: peer.attemptId,
  });
  expect(await execute('handoff', 'author-submit', { ...submit, paths: [] }, author.sid)).toMatchObject({
    state: 'succeeded', disposition: 'merged', paths: ['first.txt'], attemptId: author.attemptId,
  });
  expect(await execute('board', 'unfinished-record', { id: incompleteTicket })).toMatchObject({
    tickets: [{ id: incompleteTicket, recordStatus: 'pending' }], executions: [{ executionId: peer.id, status: 'done' }],
  });
  expect(readFileSync(join(main, 'first.txt'), 'utf8')).toBe('Author saved text\n');
  expect(readFileSync(join(main, 'second.txt'), 'utf8')).toBe('Peer saved text\n');
  expect(readFileSync(join(main, 'carry.txt'), 'utf8')).toBe('carry.txt\n');
  expect(readFileSync(join(author.cwd!, 'carry.txt'), 'utf8')).toBe('Author draft\n');
  expect(readFileSync(join(root, 'first.txt'), 'utf8')).toBe('first.txt\n');
  expect(gitSnapshot(root, store)).toEqual(before);
}, true), 15_000);
