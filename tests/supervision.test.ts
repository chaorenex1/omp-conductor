import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { listTeams, openNamedTeam, openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { epochRecoveryStatus, publicRecoveryStatus } from '../src/storage/epoch-recovery.ts';
import { registerPlanTools } from '../src/tools/plan-tools.ts';
import { createPlanGroup } from '../src/planning/plan.ts';
import { confirmControlStopped } from '../src/planning/control.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';
import { ledgerTransaction, writeState } from '../src/workspace/checkpoints.ts';
import { beginExecution } from './execution-fixture.ts';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-supervision-'));
  const store = openNamedTeam(root, 'SearchLead', 'Make clearing the search reliable', 'Improve search');
  const lease = store.claimCoordinator('owner');
  store.mutate(board => { board.hostMainSid = 'main'; board.workspace!.coordinatorMember = 'SearchLead'; }, lease);
  const mainStore = openWorkspaceStore(root, lease.goalId);
  return { root, store, lease, mainStore,
    [Symbol.dispose]() { mainStore.close(); store.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('the read-only recovery view counts attached restore waiters rather than all preparing jobs', () => {
  using f = fixture();
  const { store, lease, mainStore } = f;
  const now = Date.now();
  store.mutate(board => {
    board.workspace!.head = 'head';
    createPlanGroup(board, 'Search');
    createPlanGroup(board, 'Other');
  }, lease);
  const read = () => publicRecoveryStatus(epochRecoveryStatus(mainStore));
  expect(read().branches.find(branch => branch.groupId === 'Search')?.resources.restoreWaiters).toBeNull();
  store.editPreparations(lease, rows => {
    for (const [index, group, stage] of [
      [1, 'Search', 'restore:opening'], [2, 'Search', 'restore:opening'], [3, 'Search', 'provider-startup'], [4, 'Other', 'restore:opening'],
    ] as const) {
      rows.push({
        id: `prepare-${index}`, goalId: lease.goalId, runEpoch: lease.runEpoch, parentSid: lease.session, ownerId: 'SearchLead',
        callId: `call-${index}`, member: `SearchLead.Peer${index}`, name: `Peer${index}`, group, itemIndex: 0, role: 'expert',
        phase: 'preparing', stage, requestedAt: now, progressAt: now,
        outstanding: stage === 'provider-startup' ? ['provider-startup'] : ['group-restore', 'waiter'],
      });
    }
  });
  const waiters = () => read().branches.map(branch => [branch.groupId, branch.resources.restoreWaiters]);
  expect(waiters()).toEqual(expect.arrayContaining([['Search', 2], ['Other', 1]]));
  store.editPreparations(lease, ([job]) => {
    job!.cancelRequestedAt = now + 1;
    job!.phase = 'cleaning';
    job!.stage = 'draining';
    job!.outstanding = ['group-restore'];
  });
  expect(waiters()).toEqual(expect.arrayContaining([['Search', 1], ['Other', 1]]));
});

test('Main sees named teams, launch failure and conflict scopes without loading conflict file bodies', async () => {
  using f = fixture();
  const { store, root, lease } = f;
  const second = openNamedTeam(root, 'ReviewLead', 'Review search', 'Report only');
  try {
    const otherTeamId = second.view().workspace!.goalId;
    second.mutate(board => { board.hostMainSid = 'main'; });
    const conflict = { scope: 'draft', kind: 'overlap', path: 'search.ts', paths: ['search.ts'], reason: 'Overlapping edits',
      base: null, ours: null, theirs: null } as const;
    store.mutate((board, db) => {
      const ws = board.workspace!;
      ws.head = 'main';
      board.goalPlan = { revision: 2, text: 'Fix delayed search responses', conditions: [] };
      ws.coordinatorLaunch = { id: 'private-launch-token', runEpoch: ws.runEpoch, parent: 'Main', member: 'Main.SearchLead',
        callId: 'native-request', itemIndex: 0, phase: 'cleaning', failure: 'Provider unavailable' };
      createPlanGroup(board, 'Search', {});
      const tx = ledgerTransaction(board, db, 'Search');
      tx.state.branchConflict = { base: 'base', source: 'source', main: 'main', conflicts: [{ ...conflict, paths: ['search.ts'] }] };
      writeState(tx);
      db.exec(`CREATE TABLE workspace_branch_operations (
        goal_id TEXT, group_id TEXT, kind TEXT, op_key TEXT, input TEXT, result TEXT, accepted_range TEXT
      )`);
      db.run('INSERT INTO workspace_branch_operations VALUES (?,?,?,?,?,?,?)', [
        lease.goalId, 'Search', 'push', 'push-key', '', JSON.stringify({ state: 'conflict', head: 'main', paths: ['search.ts'],
          conflicts: [{ ...conflict, content: { ours: { path: 'search.ts', object: 'object', size: 12, text: 'private body' } } }] }), null,
      ]);
    }, lease);
    let actorSid = 'main';
    let observations = 0;
    const tools = new Map<string, ToolDefinition<zod.ZodLikeSchema<unknown>>>();
    const pi = { zod, registerTool(item: ToolDefinition<zod.ZodLikeSchema<unknown>>) { tools.set(item.name, item); } } as unknown as ExtensionAPI;
    registerPlanTools(pi, {
      store: (_ctx, teamId) => teamId === otherTeamId ? second : f.mainStore,
      teams: () => listTeams(root), authorize: () => ({ actorSid }), authorizeTodo: () => ({ actorSid }),
      nativeTasks() { observations++; return []; }, reportIssueAvailable: () => false,
    }, 'main');
    const ctx = { agent: { kind: 'main', depth: 0 } } as ExtensionContext;
    async function call(name: string, input: unknown) {
      const tool = tools.get(name)!;
      return (await tool.execute('board-fixture', tool.parameters.parse(input), undefined, undefined, ctx)).details;
    }
    const aggregate = await call('board', {});
    expect(aggregate).not.toHaveProperty('projectGoal');
    expect(aggregate).toMatchObject({ state: 'project', teams: expect.arrayContaining([
      expect.objectContaining({ teamId: lease.goalId, teamName: 'SearchLead', owned: true, goal: 'Fix delayed search responses',
        coordinatorLaunch: { phase: 'cleaning', failure: 'Provider unavailable' }, branchConflicts: [expect.objectContaining({ path: 'search.ts' })] }),
      expect.objectContaining({ teamId: otherTeamId, teamName: 'ReviewLead', owned: true, goal: 'Review search', branchConflicts: [] }),
    ]) });
    expect(JSON.stringify(aggregate)).not.toMatch(/private body|private-launch-token|Report only|Improve search|Make clearing/);
    expect(await call('board', { teamName: 'SearchLead' })).toMatchObject({ owned: true, liveJobEvidence: 'observed', ompTasks: [],
      goal: 'Fix delayed search responses', teamTask: 'Make clearing the search reliable', projectGoal: 'Improve search' });
    expect(observations).toBe(1);
    actorSid = 'another-main';
    expect(await call('board', { teamName: 'ReviewLead' })).toMatchObject({ owned: false, goal: 'Review search',
      teamTask: 'Review search', projectGoal: 'Report only' });
    expect(await call('board', { teamName: 'SearchLead' })).toMatchObject({
      owned: false, liveJobEvidence: 'unverified', ompTasks: undefined,
      branchConflicts: [expect.objectContaining({ path: 'search.ts' })],
    });
    expect(await call('board', {})).toMatchObject({ teams: expect.arrayContaining([
      expect.objectContaining({ teamId: lease.goalId, owned: false }),
    ]) });
    expect(await call('board_query', { action: 'diagnostics', teamName: 'SearchLead' })).toMatchObject({
      state: 'local_diagnostics', owner: 'unknown', liveJobEvidence: 'unverified',
    });
    expect(observations).toBe(1);
    expect(await call('board_query', { action: 'conflicts', teamName: 'SearchLead', groupId: 'Search', key: 'push-key' })).toMatchObject({
      operation: { conflicts: [{ content: { ours: { text: 'private body' } } }] },
    });
    await expect(call('board_query', { action: 'conflicts', groupId: 'Search', key: 'push-key' })).rejects.toThrow(/teamName/);
    await expect(call('board_query', { action: 'conflicts', teamName: 'missing', groupId: 'Search', key: 'push-key' })).rejects.toThrow(/No team named/);
  } finally { second.close(); }
});

test('user stop blocks production without manufacturing a final report', () => {
  using f = fixture();
  const { store, lease, mainStore } = f;
  store.mutate(board => { board.workspace!.head = 'head'; }, lease);
  submitUserFeedback(mainStore, 'main', 'Stop work', 'stop');
  expect(() => store.mutate(board => beginExecution(board, { name: 'LateTask', parentSid: lease.session }), lease)).toThrow(/not accepting native tasks/i);
  store.mutate(confirmControlStopped, lease);
  store.releaseCoordinator(lease);
  expect(mainStore.view().control?.mode).toBe('stopped');
  expect(mainStore.view().supervision).toBeUndefined();
});
