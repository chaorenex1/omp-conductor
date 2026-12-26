import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { recordOutputs, syncOutputs } from '../src/planning/agreements.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { directoryIdentity, git } from '../src/baseline/baseline-git.ts';
import { saveRevision } from '../src/workspace/branch-state.ts';
import { ContributionError, recoverGroup } from '../src/workspace/checkpoints.ts';
import { recordCollaborationInput } from '../src/collaboration/collaboration.ts';
import { contributionObjects, overlayTree, treeDeltas } from '../src/collaboration/contribution-replay.ts';
import { receiveFeedback, recordQualityFailure } from '../src/planning/control.ts';
import { beginOperation, endOperation, selectContribution } from '../src/collaboration/contributions.ts';
import { bindAttempt, closeAttempt, logicalGroup, reservePlan, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { registerPlanTools } from '../src/tools/plan-tools.ts';
import { registerProjectTool } from '../src/tools/project.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { issueReport } from '../src/supervision/reports.ts';

const lead = 'tools-coordinator';
const main = 'tools-main';
const fixturePaths = ['first.txt', 'second.txt', 'carry.txt'];
type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;

function ticketSpec(groupId: string, name: string, access: 'inspect' | 'produce' = 'inspect') {
  return { groupId, name, title: name, brief: `Private duty context: ${name}`, access,
    criteria: ['Evidence exists'], resources: access === 'produce' ? fixturePaths : [] };
}

async function fixture(run: (input: ReturnType<typeof registerFixture>) => Promise<void>, native = false) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-workspace-tools-'));
  let store: WorkspaceStore | undefined;
  let workspace: Workspace | undefined;
  try {
    git(root, ['init', '-b', 'fixture']).check();
    for (const path of fixturePaths) writeFileSync(join(root, path), `${path}\n`);
    git(root, ['add', '--', ...fixturePaths]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Initial']).check();
    store = openWorkspaceStore(root, 'isolated');
    store.start('Verify tool authority and receipts');
    const lease = store.claimCoordinator(lead);
    const baseline = prepareBaseline(root);
    store.setBaseline(baseline, lease);
    store.mutate(board => { board.workspace!.coordinatorMember = 'PlanLead'; }, lease);
    if (native) {
      workspace = await new WorkspaceOwner(store, root, lease, 'PlanLead', 'Main').ensureProvider();
    }
    await run(registerFixture(root, store, lease, workspace));
  } finally {
    try { await workspace?.close(); }
    finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
  }
}

function registerFixture(root: string, store: WorkspaceStore, lease: WorkspaceLease, workspace?: Workspace) {
  const tools = new Map<string, Tool>();
  const pi = { zod, registerTool(tool: Tool) { tools.set(tool.name, tool); } } as unknown as ExtensionAPI;
  const actors = new Map<string, SharedAssignment>();
  let nextRead: (() => void) | undefined;
  registerPlanTools(pi, {
    store: () => store, lease: () => lease, workspace: () => workspace,
    authorize(ctx, access) {
      const actorSid = ctx.agent.id;
      if (access === 'read' && nextRead) {
        const atRead = nextRead;
        nextRead = undefined;
        atRead();
      }
      if (access === 'write' && actorSid !== lead) throw new Error('Only the current coordinator can change the plan.');
      return { actorSid, attempt: actors.get(actorSid) };
    },
  });
  registerProjectTool(pi, () => ({ root, store, lease, provider: workspace }));
  for (const name of ['group', 'project', 'ticket']) {
    const schema = tools.get(name)!.parameters.toJsonSchema();
    expect(schema).toMatchObject({ type: 'object' });
    expect(schema).not.toHaveProperty('anyOf');
    expect(schema).not.toHaveProperty('oneOf');
  }
  function run(name: string, call: string, input: unknown, actor = lead) {
    const tool = tools.get(name)!;
    return tool.execute(call, tool.parameters.parse(input), undefined, undefined, { cwd: root,
      agent: { id: actor, kind: actor === main ? 'main' : 'sub', depth: actor === main ? 0 : actor === lead ? 1 : 2 },
    } as ExtensionContext);
  }
  async function execute(name: string, call: string, input: unknown, actor = lead) {
    return (await run(name, call, input, actor)).details;
  }
  async function create(groupId: string, name: string, access: 'inspect' | 'produce' = 'inspect', awaitSnapshot?: boolean) {
    const result = await execute('ticket', `create-${name}`, {
      action: 'create', spec: { ...ticketSpec(groupId, name, access), awaitSnapshot },
    });
    return zod.object({ id: zod.string() }).parse(result).id;
  }
  function start(ids: string[], cwd = root, rootIdentity = directoryIdentity(root)) {
    return store.mutate((board, db) => reservePlan(board, db, ids, lease.session).map(reservation => {
      const sid = `session-${reservation.attemptId}`;
      const attempt = bindAttempt(board, startAttempt(board, reservation, cwd, rootIdentity), sid);
      actors.set(sid, attempt);
      return attempt;
    }), lease);
  }
  return { run, execute, create, start, store, root, lease, workspace, onNextRead(callback: () => void) { nextRead = callback; } };
}

test('registered board pages only the authenticated inbox and acknowledges it explicitly', () => fixture(async ({ execute, create, start, store }) => {
  await execute('group', 'alpha-group', { action: 'create', name: 'alpha' });
  await execute('group', 'beta-group', { action: 'create', name: 'beta' });
  const alpha = await create('alpha', 'AlphaRead');
  const beta = await create('beta', 'BetaPrivate');
  const [reader, peer] = start([alpha, beta]);
  const view = await execute('board', 'view', {}, reader!.sid);
  expect(view).toMatchObject({
    tickets: [{ id: alpha, name: 'AlphaRead', awaitSnapshot: false, active: { member: 'AlphaRead' } }],
    groups: [{ groupId: 'alpha', members: [{ member: 'AlphaRead', attemptId: reader!.attemptId }] }],
  });
  expect(JSON.stringify(view)).not.toContain('PlanLead.AlphaRead');
  expect(JSON.stringify(view)).not.toContain('BetaPrivate');
  expect(await execute('board', 'filled-view', { action: 'view', id: '', groupId: '' }, reader!.sid)).toEqual(view);
  expect(await execute('board_query', 'own-detail', { groupId: '', detailPath: ['tickets'] }, reader!.sid))
    .toMatchObject({ value: [{ id: alpha }] });
  const team = await execute('team_todo', 'other', { groupId: 'beta', member: 'BetaPrivate' }, reader!.sid);
  expect(team).toMatchObject({ duties: [{ id: beta, member: 'BetaPrivate' }] });
  expect(JSON.stringify(team)).not.toContain('Private duty context: BetaPrivate');
  store.mutate((board, db) => {
    for (const groupId of ['alpha', 'beta']) for (let i = 1; i <= 2; i++) recordCollaborationInput(board, db, {
      kind: 'ready', groupId, key: `input-${i}`, summary: `${groupId} input ${i}`,
    });
  });
  const page = await execute('board_query', 'page', { view: 'inputs', limit: 1 }, reader!.sid) as { nextCursor: number };
  expect(page).toMatchObject({ items: [{ summary: 'alpha input 1' }], readCursor: 0, unread: 2 });
  expect(await execute('board_query', 'next', { view: 'inputs', cursor: page.nextCursor }, reader!.sid))
    .toMatchObject({ items: [{ summary: 'alpha input 2' }], readCursor: 0, unread: 2 });
  await expect(execute('board_query', 'unscoped', { view: 'inputs', groupId: 'beta' }, reader!.sid)).rejects.toThrow(/another branch/);
  await expect(execute('group', 'wrong-actor', { action: 'ack', cursor: page.nextCursor }, peer!.sid)).rejects.toThrow(/contiguous/);
  expect(await execute('group', 'ack', { action: 'ack', cursor: page.nextCursor }, reader!.sid))
    .toMatchObject({ readCursor: page.nextCursor });
  expect(await execute('board_query', 'unread', { limit: 10 }, reader!.sid))
    .toMatchObject({ items: [{ summary: 'alpha input 2' }], readCursor: page.nextCursor, unread: 1 });
}));

test('ticket schema requires a unique dynamic name and rejects retired or unknown fields', () => fixture(async ({ execute, store }) => {
  await execute('group', 'create-alpha', { action: 'create', name: 'alpha' });
  const spec = ticketSpec('alpha', 'ReadContract');
  const legacy = { role: 'task', reviewer: 'task', roleLabel: 'Builder', roleSource: 'temporary',
    taskSummary: 'Read', reviewSummary: 'Review', phase: 'review' };
  for (const [field, value] of Object.entries(legacy)) {
    await expect(execute('ticket', `obsolete-${field}`, { action: 'create', spec: { ...spec, [field]: value } })).rejects.toThrow();
  }
  const invalidSpecs = [
    { name: undefined }, { awaitSnapshot: 'true' }, { inputs: [{ ticketId: 'T1', typoo: true }] },
    { edges: [{ kind: 'start', ticketId: 'T1', typoo: true }] }, { edges: [{ kind: 'exclusive', resource: 'shared', typoo: true }] },
    { outputs: [{ name: 'report', paths: ['first.txt'], typoo: true }] },
    { outputs: [{ name: 'report', paths: ['first.txt'], prerequisites: [{ ticketId: 'T1', typoo: true }] }] },
  ];
  for (const [i, overrides] of invalidSpecs.entries()) {
    await expect(execute('ticket', `invalid-${i}`, { action: 'create', spec: { ...spec, ...overrides } })).rejects.toThrow();
  }
  for (const name of ['Bad-Name', '1Review', 'Main', 'ALPHA', 'A'.repeat(33)]) {
    expect(await execute('ticket', `name-${name}`, { action: 'create', spec: { ...spec, name } }))
      .toMatchObject({ state: 'blocked', message: expect.stringMatching(/name/i) });
  }
  expect(await execute('ticket', 'produce-awaiting', { action: 'create', spec: {
    ...ticketSpec('alpha', 'BuildReport', 'produce'), awaitSnapshot: true,
  } })).toMatchObject({ state: 'blocked', message: expect.stringMatching(/awaitSnapshot/) });
  expect(store.view().tickets).toHaveLength(0);

  const name = 'R'.repeat(32);
  const accepted = await execute('ticket', 'named', { action: 'create', spec: { ...spec, name, awaitSnapshot: false } });
  expect(accepted).toMatchObject({ ticket: { name, awaitSnapshot: false } });
  const ticket = zod.object({ ticket: zod.record(zod.string(), zod.unknown()) }).parse(accepted).ticket;
  for (const field of Object.keys(legacy)) expect(ticket).not.toHaveProperty(field);
  expect(await execute('ticket', 'case-collision', { action: 'create', spec: { ...spec, name: name.toLowerCase() } }))
    .toMatchObject({ state: 'blocked', message: expect.stringMatching(/name/i) });
  expect(await execute('board', 'catalog-free', {})).not.toHaveProperty('roles');
}));

test('ticket membership changes before launch and requires an explicit successor after history', () => fixture(async ({ execute, start, store, lease }) => {
  for (const name of ['alpha', 'beta']) await execute('group', `group-${name}`, { action: 'create', name });
  const spec = ticketSpec('alpha', 'InspectInput');
  const { id } = zod.object({ id: zod.string() }).parse(await execute('ticket', 'create', { action: 'create', spec }));
  const successor = { action: 'create', spec: { ...ticketSpec('alpha', 'ContinueInspection'), successorOf: id } };
  expect(await execute('ticket', 'premature-successor', successor)).toMatchObject({ state: 'blocked' });
  expect(await execute('ticket', 'conflicting-group', { action: 'revise', id, version: 1, spec: { ...spec, group: 'beta' } }))
    .toMatchObject({ state: 'blocked', message: expect.stringMatching(/group and groupId disagree/) });
  expect(await execute('ticket', 'move-before-start', { action: 'revise', id, version: 1, spec: { ...spec, groupId: 'beta' } }))
    .toMatchObject({ ticket: { id, name: 'InspectInput', groupId: 'beta', version: 2, history: [] } });
  const [inspector] = start([id]);
  expect(await execute('ticket', 'active-successor', successor)).toMatchObject({ state: 'blocked' });
  store.mutate(board => closeAttempt(board, inspector!, 'blocked', 'Inspection must move.', ['first.txt:1']), lease);
  expect(await execute('ticket', 'move-after-start', { action: 'revise', id, version: 2, spec }))
    .toMatchObject({ state: 'blocked', message: expect.stringMatching(/successorOf/) });
  expect(await execute('ticket', 'explicit-successor', successor))
    .toMatchObject({ ticket: { name: 'ContinueInspection', groupId: 'alpha', successorOf: id, history: [] } });
  expect(await execute('board', 'retained-history', { id })).toMatchObject({ tickets: [{
    id, groupId: 'beta', version: 2, history: [{ member: 'InspectInput', attemptId: inspector!.attemptId,
      report: { outcome: 'blocked', evidence: ['first.txt:1'] } }],
  }] });
}));

test('registered decisions and cancellation enforce revision, authority, and replay', () => fixture(async ({ execute, create, start, store, lease }) => {
  await execute('group', 'alpha-group', { action: 'create', name: 'alpha', integrationOwner: 'InspectAlpha' });
  await execute('group', 'beta-group', { action: 'create', name: 'beta' });
  const expertId = await create('alpha', 'InspectAlpha');
  const abandoned = await create('beta', 'Abandoned');
  const [expert] = start([expertId]);
  const proposal = { action: 'propose', kind: 'question', groupIds: ['beta'], proposal: 'Should beta handle the missing case?' };
  const opened = await execute('group', 'question', proposal, expert!.sid) as { issue: { issueId: string; version: number } };
  expect(await execute('group', 'question', proposal, expert!.sid)).toEqual(opened);
  const confirm = { action: 'confirm', issueId: opened.issue.issueId, expectedVersion: 1, decision: 'accept', reason: 'Beta owns it.' };
  expect(await execute('group', 'expert-confirms', confirm, expert!.sid)).toMatchObject({ state: 'blocked', message: expect.stringMatching(/coordinator/) });
  expect(await execute('group', 'reassign', { action: 'reassign', issueId: opened.issue.issueId, expectedVersion: 1, ticketId: expertId }))
    .toMatchObject({ issue: { version: 2, contact: 'InspectAlpha', proposals: [{ participant: 'InspectAlpha' }] } });
  expect(await execute('group', 'decide', { ...confirm, expectedVersion: 2 })).toMatchObject({ issue: {
    version: 3, openedBy: 'InspectAlpha', proposals: [{ participant: 'InspectAlpha' }], decision: { verdict: 'accept' },
  } });
  expect(await execute('board_query', 'receipt', { action: 'receipt', attemptId: expert!.attemptId, key: 'question' }, expert!.sid))
    .toMatchObject({ receipt: { state: 'succeeded', result: { issue: { issueId: opened.issue.issueId, version: 1 } } } });
  const local = zod.object({ issue: zod.object({ issueId: zod.string() }) }).parse(await execute('group', 'local-question',
    { action: 'propose', proposal: 'Use the local fixture.' }, expert!.sid));
  expect(await execute('group', 'local-decision', { ...confirm, issueId: local.issue.issueId }, expert!.sid))
    .toMatchObject({ issue: { openedBy: 'InspectAlpha', decision: { verdict: 'accept', by: 'InspectAlpha' } } });
  store.mutate(board => receiveFeedback(board, { text: 'Preserve the current inspection.' }), lease);
  const decision = { action: 'decide', feedbackIds: [1], expectedGoalRev: 0, disposition: 'decline', reason: 'Already in scope.' };
  expect(await execute('project', 'stale-feedback', { ...decision, expectedGoalRev: 1 })).toMatchObject({ state: 'blocked' });
  const recorded = await execute('project', 'feedback', decision);
  expect(recorded).toMatchObject({ state: 'accepted', feedback: [{ feedbackId: 1, text: 'Preserve the current inspection.' }] });
  expect(await execute('project', 'feedback', decision)).toEqual(recorded);
  const cancel = { action: 'cancel', id: abandoned, version: 1, reason: 'Superseded by the existing inspection.' };
  await expect(execute('ticket', 'expert-cancel', cancel, expert!.sid)).rejects.toThrow(/coordinator/);
  const cancelled = await execute('ticket', 'cancel', cancel);
  expect(cancelled).toMatchObject({ state: 'cancelled', ticketId: abandoned, retiredChanges: [] });
  expect(await execute('ticket', 'cancel', cancel)).toEqual(cancelled);
  expect(await execute('project', 'journal', { action: 'reconcile' })).toMatchObject({ state: 'clear', pending: null, journalOnly: true });
}));

test('registered group review pins an immutable root and launcher-configured checks', () => fixture(async ({ execute, create, store }) => {
  const previous = process.env.OMP_CONDUCTOR_P0_CHECKS;
  process.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ candidate: [process.execPath, '--version'] });
  try {
    await execute('group', 'reviewed', { action: 'create', name: 'reviewed', criteria: ['Evidence exists'] });
    await execute('group', 'independent', { action: 'create', name: 'independent' });
    const review = await create('independent', 'IndependentReview', 'inspect', true);
    const beforePin = await execute('board', 'pending-review', { id: review });
    expect(beforePin).toMatchObject({ tickets: [{ id: review, name: 'IndependentReview', awaitSnapshot: true }] });
    expect(beforePin).toMatchObject({ ready: [] });
    const request = { action: 'review', groupId: 'reviewed', planRev: 1, ticketId: review,
      criteria: ['Evidence exists'], producerTicketIds: [], checks: [{ criterion: 'Evidence exists', check: 'candidate' }] };
    await expect(execute('group', 'invalid', { ...request, snapshotId: 'model-selected-tree' })).rejects.toThrow();
    const result = await execute('group', 'pin-review', request);
    const pinned = store.view().tickets.find(ticket => ticket.id === review)?.review;
    expect(result).toMatchObject({ state: 'checking', snapshotId: pinned?.snapshotId, tree: store.view().workspace?.head,
      checks: [{ criterion: 'Evidence exists', check: 'candidate' }] });
    expect(await execute('group', 'pin-review', request)).toEqual(result);
    const revision = store.view().workspace!.goalRev;
    const submit = { action: 'submit', groupId: 'reviewed', planRev: 1 };
    const blocked = await execute('group', 'submit-early', submit);
    expect(blocked).toMatchObject({ state: 'blocked', revision });
    expect(await execute('board_query', 'submit-receipt', { action: 'receipt', attemptId: 'coordinator', key: 'submit-early' }))
      .toMatchObject({ receipt: { publishedRevision: revision, result: blocked } });
    expect(await execute('group', 'submit-early', submit)).toEqual(blocked);
  } finally {
    if (previous === undefined) delete process.env.OMP_CONDUCTOR_P0_CHECKS;
    else process.env.OMP_CONDUCTOR_P0_CHECKS = previous;
  }
}));

test('board and team duty projections agree when a promise moves to a published successor', () => fixture(async ({ execute, start, store, lease }) => {
  for (const name of ['client', 'replacement']) await execute('group', `group-${name}`, { action: 'create', name });
  await execute('group', 'group-backend', { action: 'create', name: 'backend', promises: [{
    promiseId: 'implementation', output: 'I', consumerGroupIds: ['client'], contactDuty: 'T1',
    neededAt: 'Before client wiring', acceptance: 'Implementation published',
  }] });
  const spec = { name: 'Implement', title: 'Implement', brief: 'Publish the promised implementation.',
    access: 'produce', criteria: ['Evidence exists'], resources: ['first.txt'] };
  const original = await execute('ticket', 'create-original', { action: 'create', spec: {
    ...spec, groupId: 'backend', outputs: [{ name: 'I', paths: ['first.txt'], allowedGroups: ['client'] }],
  } });
  const originalId = zod.object({ id: zod.string() }).parse(original).id;
  const [previous] = start([originalId]);
  store.mutate(board => closeAttempt(board, previous!, 'interrupt', 'Reassign the unfinished promise.'), lease);
  const successor = await execute('ticket', 'create-successor', { action: 'create', spec: {
    ...spec, groupId: 'replacement', name: 'Replace', successorOf: originalId,
    outputs: [{ name: 'I2', paths: ['first.txt'], allowedGroups: ['client'] }],
  } });
  const successorId = zod.object({ id: zod.string() }).parse(successor).id;
  const planRev = logicalGroup(store.view(), 'backend').planRev;
  expect(await execute('group', 'transfer', { action: 'transfer', groupId: 'backend', promiseId: 'implementation',
    planRev, successorTicketId: successorId, successorOutput: 'I2', reason: 'New owner' })).toMatchObject({ state: 'accepted' });
  const [author] = start([successorId]);
  const rev = 'replacement-publication';
  const baseline = store.baseline();
  const originalTree = overlayTree(baseline.entries, []);
  const bytes = Buffer.from('New provider content');
  const candidate = overlayTree(baseline.entries, [{ ...originalTree.get('first.txt')!,
    object: contributionObjects(baseline.root).write(bytes), size: bytes.length }]);
  store.mutate((board, db) => {
    saveRevision(db, baseline, rev, candidate);
    const previousRev = board.workspace!.head!;
    board.workspace!.head = rev;
    const replacement = logicalGroup(board, 'replacement');
    replacement.head = replacement.syncedRev = rev;
    board.publications = [{ batchId: 'replacement-batch', publishedRev: rev, previousRev, sourceGroup: 'replacement',
      paths: ['first.txt'], attemptIds: [author!.attemptId], treeRef: rev, files: treeDeltas(originalTree, candidate), fragments: [], diskReceipts: [] }];
    recordOutputs(board, author!, ['I2'], ['first.txt'], ['Fixture proof'], { db, batchId: 'replacement-batch', tree: rev, candidate });
    const client = logicalGroup(board, 'client');
    client.head = client.syncedRev = rev;
    syncOutputs(board, 'client', db);
  }, lease);
  const transferred = { promiseId: 'implementation', providerTicketId: successorId, providerGroupId: 'replacement',
    output: 'I2', outstanding: [], artifact: { generation: 1, sourceHead: rev } };
  for (const tool of ['board', 'team_todo']) {
    expect(await execute(tool, `${tool}-outgoing`, { groupId: 'backend' })).toMatchObject({ groups: [{ promises: [transferred] }] });
    expect(await execute(tool, `${tool}-incoming`, { groupId: 'client' })).toMatchObject({ groups: [{ incoming: [transferred] }] });
  }
}));

test('board keeps its summary and inbox on one snapshot while another connection publishes an input', () => fixture(async ({
  execute, store, lease, root, onNextRead,
}) => {
  await execute('group', 'create-alpha', { action: 'create', name: 'alpha' });
  const previous = store.view().workspace!.head!;
  store.mutate((board, db) => recordCollaborationInput(board, db, {
    kind: 'ready', groupId: 'alpha', key: 'old-input', summary: 'Current in old revision', targetRev: previous,
  }), lease);
  const writer = openWorkspaceStore(root, 'isolated');
  const next = 'new-main-revision';
  try {
    onNextRead(() => writer.mutate((board, db) => {
      board.workspace!.head = next;
      recordCollaborationInput(board, db, { kind: 'ready', groupId: 'alpha', key: 'new-input', summary: 'Published during the read', targetRev: next });
    }, lease));
    expect(await execute('board', 'racing-read', {})).toMatchObject({ workspace: { head: previous },
      collaboration: { items: [{ targetRev: previous }] } });
    expect(await execute('board', 'later-read', {})).toMatchObject({ workspace: { head: next },
      collaboration: { items: [{ targetRev: previous }, { targetRev: next }] } });
  } finally { writer.close(); }
}));

test('oversized board JSON remains parseable while scoped detail pages recover exact evidence', () => fixture(async ({
  run, execute, create, start, store, lease,
}) => {
  for (const name of ['source', 'consumer']) await execute('group', `create-${name}`, { action: 'create', name });
  const ticketId = await create('consumer', 'ConsumerRead');
  const privateId = await create('source', 'PrivateSource');
  const [consumer] = start([ticketId]);
  const statement = { summary: 'Checked consumer evidence', evidence: ['consumer evidence receipt'], next: 'Review the report' };
  const { id: reportId } = store.mutate(board => issueReport(board, 'manual', statement), lease);
  const reportOutline = { id: reportId, status: 'pending' };
  const report = { ...reportOutline, ...statement };
  const small = await execute('board', 'small', { groupId: 'consumer', id: ticketId });
  expect(small).toMatchObject({ tickets: [{ id: ticketId, brief: 'Private duty context: ConsumerRead' }],
    supervision: { current: report } });
  expect(small).not.toHaveProperty('continuation');
  expect(await execute('board', 'main-view', {}, main)).toMatchObject({ supervision: { current: report } });
  expect(await execute('board', 'expert-view', {}, consumer!.sid)).not.toHaveProperty('supervision');
  await expect(execute('board_query', 'private-supervision', { detailPath: ['supervision'] }, consumer!.sid))
    .rejects.toThrow(/No public board detail/);
  const summary = '证据"\\\n😀'.repeat(5000);
  const head = store.view().workspace!.head!;
  store.mutate((board, db) => recordCollaborationInput(board, db, {
    kind: 'ready', groupId: 'consumer', key: 'long-input', summary, targetRev: head,
  }), lease);
  async function boardJson(call: string, input?: unknown) {
    const result = await run(input === undefined ? 'board' : 'board_query', call, input ?? {});
    const content = result.content[0];
    if (content?.type !== 'text') throw new Error('Board did not produce a text result.');
    expect(Buffer.byteLength(content.text)).toBeLessThanOrEqual(24 * 1024);
    const parsed: unknown = JSON.parse(content.text);
    expect(parsed).toEqual(JSON.parse(JSON.stringify(result.details)));
    return parsed;
  }
  const compact = await boardJson('large');
  expect(compact).toMatchObject({ workspace: { head }, groups: [{ groupId: 'source', syncedRev: head }, { groupId: 'consumer', syncedRev: head }],
    tickets: expect.arrayContaining([expect.objectContaining({ id: privateId }),
      expect.objectContaining({ id: ticketId, name: 'ConsumerRead', awaitSnapshot: false })]),
    supervision: { current: reportOutline },
    continuation: { fields: expect.arrayContaining(['collaboration', 'supervision']) } });
  const { continuation: { next: { detailVersion } } } = zod.object({
    continuation: zod.object({ next: zod.object({ detailVersion: zod.string() }) }),
  }).parse(compact);
  expect(await boardJson('structured-detail', { detailPath: ['groups', 1, 'syncedRev'], detailVersion }))
    .toMatchObject({ value: head, next: null });
  expect(await boardJson('supervision-detail', { detailPath: ['supervision', 'current'], detailVersion }))
    .toMatchObject({ value: report, next: null });
  const eventPage = await boardJson('large-event-page', { view: 'inputs', groupId: 'consumer', limit: 5 });
  expect(eventPage).toMatchObject({ items: [{ kind: 'ready', targetRev: head }], nextCursor: expect.any(Number),
    continuation: { fields: expect.arrayContaining(['items']) } });
  const detailPath = ['collaboration', 'items', 0, 'summary'];
  await expect(execute('board_query', 'empty-version', { detailPath, detailVersion: '' })).rejects.toThrow();
  await expect(execute('board_query', 'invented-version', { detailPath: [], detailOffset: 0, detailVersion: '0'.repeat(64) }))
    .rejects.toThrow(/Board detail changed/);
  await expect(execute('board_query', 'missing-detail-version', { detailPath, detailOffset: 1 })).rejects.toThrow(/requires its returned version/);
  const page = zod.object({ format: zod.literal('json'), chunk: zod.string(),
    next: zod.object({ detailVersion: zod.string(), detailOffset: zod.number() }).nullable() });
  const chunks: string[] = [];
  let next = { detailVersion, detailOffset: 0 };
  for (;;) {
    const result = page.parse(await boardJson(`detail-${next.detailOffset}`, { detailPath, ...next }));
    chunks.push(result.chunk);
    if (!result.next) break;
    expect(result.next.detailOffset).toBeGreaterThan(next.detailOffset);
    next = result.next;
  }
  expect(JSON.parse(chunks.join(''))).toBe(summary);
  await expect(execute('board_query', 'private-detail', { groupId: 'source', id: privateId,
    detailPath: ['tickets', 0, 'brief'] }, consumer!.sid)).rejects.toThrow(/No public board detail/);
  store.mutate((board, db) => recordCollaborationInput(board, db, {
    kind: 'blocked', groupId: 'consumer', key: 'new-input', summary: 'New input arrived', targetRev: head,
  }), lease);
  await expect(execute('board_query', 'stale-detail', { detailPath, detailVersion, detailOffset: next.detailOffset }))
    .rejects.toThrow(/Board detail changed/);
}));

test('ticket diagnose creates and pins an inspection atomically under the current production failure', () => fixture(async ({
  execute, create, start, store, lease,
}) => {
  await execute('group', 'create-team', { action: 'create', name: 'team' });
  const ticket = await create('team', 'Produce', 'produce');
  for (let i = 1; i <= 2; i++) {
    const [producer] = start([ticket]);
    store.mutate((board, db) => recordQualityFailure(board, { ticketId: ticket, attemptId: producer!.attemptId,
      receiptId: `verified-failure-${i}`, criterion: 'Evidence exists', evidence: [`factual-check-${i}`],
    }, db), lease);
    if (i === 1) {
      const waiting = await execute('board', 'spent-producer-name', { id: ticket });
      expect(waiting).toMatchObject({ ready: [], blockers: [{ id: ticket, blockers: expect.arrayContaining([
        expect.objectContaining({ reason: expect.stringMatching(/name/i) }),
      ]) }] });
      expect(await execute('ticket', 'rename-producer', { action: 'revise', id: ticket, version: 1,
        spec: ticketSpec('team', 'RepairProduction', 'produce') }))
        .toMatchObject({ ticket: { id: ticket, name: 'RepairProduction', version: 2 } });
    }
  }
  const spec = { groupId: 'team', name: 'Diagnose', title: 'Diagnose failure', brief: 'Investigate the repeated failure independently.',
    access: 'inspect', criteria: ['Identify root cause'], resources: [] };
  const count = store.view().tickets.length;
  expect(await execute('ticket', 'stale-diagnosis', { action: 'diagnose', id: ticket, version: 1, spec }))
    .toMatchObject({ state: 'blocked' });
  expect(await execute('ticket', 'snapshot-diagnosis', { action: 'diagnose', id: ticket, version: 2,
    spec: { ...spec, awaitSnapshot: true } })).toMatchObject({ state: 'blocked', message: expect.stringMatching(/awaitSnapshot/) });
  expect(store.view().tickets).toHaveLength(count);
  const body = { action: 'diagnose', id: ticket, version: 2, spec };
  const created = await execute('ticket', 'diagnosis', body);
  const diagnosticId = zod.object({ id: zod.string() }).parse(created).id;
  expect(created).toMatchObject({ diagnosis: { failure: 'verified-failure-2', diagnosticTicketId: diagnosticId, diagnosticVersion: 1 } });
  expect(await execute('ticket', 'diagnosis', body)).toEqual(created);
  expect(await execute('ticket', 'raise-diagnostic-grant', { action: 'revise', id: diagnosticId, version: 1,
    spec: { ...spec, access: 'produce', resources: ['first.txt'] } })).toMatchObject({ state: 'blocked' });
  const [diagnostic] = start([diagnosticId]);
  store.mutate(board => closeAttempt(board, diagnostic!, 'submit', 'Root cause isolated.', ['independent-fixture-report']), lease);
  expect(await execute('project', 'repair-plan', { action: 'rework', ticketId: ticket, version: 2,
    plan: 'Address the verified cause', changes: 'Remove the invalid path', verification: 'Re-run the configured check' }))
    .toMatchObject({ state: 'accepted', diagnosis: { diagnosticTicketId: diagnosticId, resolution: { attemptId: diagnostic!.attemptId } } });
}));

const native = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');
native('registered confirmation cannot sign an absent author or stale joint selection', () => fixture(async ({ execute, create, start, store, root, workspace }) => {
  await execute('group', 'workers', { action: 'create', name: 'workers' });
  const ids = await Promise.all(['First', 'Second', 'Third'].map(title => create('workers', title, 'produce')));
  const provider = workspace!;
  const { cwd, rootIdentity } = await recoverGroup(store, provider, 'workers');
  const [a, b, c] = start(ids, cwd, rootIdentity) as [SharedAssignment, SharedAssignment, SharedAssignment];
  async function save(attempt: SharedAssignment, path: string, value: string) {
    await beginOperation(store, provider, attempt, path, [path]);
    writeFileSync(join(cwd, path), value);
    return (await endOperation(store, provider, attempt, path, true)).changes[0]!.id;
  }
  const changeIds = [await save(a, 'first.txt', 'First change'), await save(b, 'second.txt', 'Second change')];
  async function joint(): Promise<string> {
    try { await selectContribution(store, provider, a, undefined, { changeIds }); }
    catch (error) {
      if (error instanceof ContributionError && error.code === 'NEEDS_CONFIRMATION') return zod.object({ id: zod.string() }).parse(error.evidence).id;
      throw error;
    }
    throw new Error('A joint proposal must wait for the other author.');
  }
  const selectionId = await joint();
  const confirm = { action: 'confirmChanges', selectionId, changeIds };
  expect(await execute('group', 'not-author', confirm, c.sid)).toMatchObject({ state: 'blocked', code: 'INVALID_SELECTION' });
  expect(await execute('group', 'bad-list', { ...confirm, changeIds: [changeIds[1]] }, b.sid))
    .toMatchObject({ state: 'blocked', code: 'INVALID_SELECTION' });
  await save(a, 'carry.txt', 'Later unrelated draft');
  expect(await execute('group', 'stale', confirm, b.sid)).toMatchObject({ state: 'blocked', code: 'STALE_SELECTION' });
  const fresh = await joint();
  expect(fresh).not.toBe(selectionId);
  const exact = { ...confirm, selectionId: fresh };
  const confirmation = await execute('group', 'joint-sign', exact, b.sid);
  expect(confirmation).toMatchObject({ state: 'accepted', confirmation: { selectionId: fresh, missing: [] } });
  expect(await execute('group', 'joint-sign', exact, b.sid)).toEqual(confirmation);
  expect(readFileSync(join(root, 'first.txt'), 'utf8')).toBe('first.txt\n');
  const selected = await selectContribution(store, provider, a, undefined, { changeIds });
  expect(readFileSync(join(selected.cwd, 'first.txt'), 'utf8')).toBe('First change');
  expect(readFileSync(join(selected.cwd, 'second.txt'), 'utf8')).toBe('Second change');
  expect(readFileSync(join(selected.cwd, 'carry.txt'), 'utf8')).toBe('carry.txt\n');
}, true), 10_000);

native('registered project finish closes a verified unchanged goal without changing Git', () => fixture(async ({ execute, store, root }) => {
  const parent = git(root, ['rev-parse', 'HEAD']).text();
  const tree = git(root, ['rev-parse', 'HEAD^{tree}']).text();
  const indexPath = store.baseline().repository.indexPath;
  const index = readFileSync(indexPath);
  await execute('project', 'plan', { action: 'revise', revision: 0, goal: { text: 'Verify the clean input', conditions: [] } });
  const finish = await execute('project', 'freeze', { action: 'finish', message: 'Verify clean input' });
  const archived = { state: 'no_change', closed: true, commit: parent, parent, tree, pushed: false };
  const freeze = { state: 'verified', disposition: 'no_change', delivered: true, binding: { parent, tree } };
  expect(finish).toMatchObject({ ...archived, freeze });
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(parent);
  expect(readFileSync(indexPath)).toEqual(index);
  expect(store.view().closed).toBe(true);
  expect(await execute('board', 'archived-board', {})).toMatchObject({ closed: true, delivery: archived, freeze });
  expect(await execute('project', 'archived-status', { action: 'status' })).toMatchObject({ delivery: archived, freeze });
  expect(await execute('project', 'freeze', { action: 'finish', message: 'Verify clean input' })).toEqual(finish);
  await expect(execute('project', 'freeze', { action: 'finish', message: 'Different input' })).rejects.toThrow(/KEY_REUSED/);
  expect(await execute('board_query', 'freeze-receipt', { action: 'receipt', attemptId: 'coordinator', key: 'freeze' }))
    .toMatchObject({ receipt: { state: 'succeeded', result: finish } });
}, true), 10_000);

native('registered failed-draft retirement restores only the failed author’s draft and releases the same ticket', () => fixture(async ({
  execute, create, start, store, root, workspace, lease,
}) => {
  await execute('group', 'worker-group', { action: 'create', name: 'workers' });
  const id = await create('workers', 'FailedProducer', 'produce');
  const peerId = await create('workers', 'KeepDraft', 'produce');
  const provider = workspace!;
  const { cwd, rootIdentity } = await recoverGroup(store, provider, 'workers');
  const [producer, peer] = start([id, peerId], cwd, rootIdentity) as [SharedAssignment, SharedAssignment];
  async function save(attempt: SharedAssignment, path: string, text: string) {
    await beginOperation(store, provider, attempt, path, [path]);
    writeFileSync(join(cwd, path), text);
    return (await endOperation(store, provider, attempt, path, true)).changes[0]!.id;
  }
  const failedDraft = await save(producer, 'first.txt', 'Unusable candidate');
  await save(peer, 'second.txt', 'Retain the peer edit');
  store.mutate((board, db) => recordQualityFailure(board, { ticketId: id, attemptId: producer.attemptId,
    receiptId: 'verified-failure', criterion: 'Evidence exists', evidence: ['failed configured check proof'],
  }, db), lease);
  expect(await execute('board', 'waiting', { id })).toMatchObject({
    blockers: [{ id, blockers: expect.arrayContaining([expect.objectContaining({ reason: expect.stringMatching(/draft/i) })]) }],
  });
  const input = { action: 'retireFailedDrafts', ticketId: id, version: 1, attemptId: producer.attemptId, reason: 'Replace failed approach' };
  expect(await execute('project', 'wrong-attempt', { ...input, attemptId: peer.attemptId })).toMatchObject({ state: 'blocked' });
  const retired = await execute('project', 'retirement', input);
  expect(retired).toMatchObject({ state: 'retired', ticketId: id, retiredChanges: [failedDraft] });
  expect(await execute('project', 'retirement', input)).toEqual(retired);
  expect(readFileSync(join(cwd, 'first.txt'), 'utf8')).toBe('first.txt\n');
  expect(readFileSync(join(cwd, 'second.txt'), 'utf8')).toBe('Retain the peer edit');
  expect(readFileSync(join(root, 'second.txt'), 'utf8')).toBe('second.txt\n');
  const retiredBoard = await execute('board', 'retired-draft', { id });
  expect(retiredBoard).toMatchObject({ ready: [], tickets: [{ id, history: [{ attemptId: producer.attemptId, state: 'interrupted' }] }],
    blockers: [{ id, blockers: expect.arrayContaining([expect.objectContaining({ reason: expect.stringMatching(/name/i) })]) }] });
  expect(await execute('ticket', 'rename-after-retirement', { action: 'revise', id, version: 1,
    spec: ticketSpec('workers', 'RecoverProduction', 'produce') })).toMatchObject({ state: 'accepted' });
  expect(await execute('board', 'runnable', { id })).toMatchObject({ ready: expect.arrayContaining([id]) });
}, true), 10_000);
