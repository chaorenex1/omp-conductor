import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { openWorkspaceStore, type WorkspaceLease } from '../src/storage/workspace-store.ts';
import { registerSupervision } from '../src/tools/supervise.ts';
import { coordinatorMonitor, mainMonitor } from '../src/supervision/monitor.ts';
import { issueReport, needsCorrection } from '../src/supervision/reports.ts';
import { createSharedPanelData } from '../src/ui/panel-data.ts';
import { deliverProject } from '../src/delivery/delivery.ts';
import type { Workspace } from '../src/workspace/workspace.ts';

const claim = { summary: 'All work done', evidence: ['Author statement'], next: 'Deliver' };
const adjust = { action: 'feedback', reportId: 1, decision: 'adjust', summary: 'Investigate the blocker', evidence: ['T1 is blocked'] };
const inspect = { action: 'inspect', reportId: 1 };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-supervision-'));
  const store = openWorkspaceStore(root, 'local');
  store.start('Make clearing the search reliable');
  const lease = store.claimCoordinator('owner');
  store.mutate(board => { board.hostMainSid = 'main'; board.workspace!.coordinatorMember = 'SearchLead'; }, lease);
  const mainStore = openWorkspaceStore(root, 'local');
  function tools(sid: string, lease?: WorkspaceLease) {
    type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
    let tool: Tool;
    const pi = { zod, registerTool(item: Tool) { tool = item; } } as unknown as ExtensionAPI;
    registerSupervision(pi, () => ({ store: lease ? store : mainStore, sid, lease }));
    return async (input: unknown) => (await tool.execute('supervise', tool.parameters.parse(input), undefined, undefined, {} as ExtensionContext)).details;
  }
  return { store, lease, mainStore, main: tools('main'), coordinator: tools('owner', lease), outsider: tools('other'),
    [Symbol.dispose]() { mainStore.close(); store.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('three-minute cadence coalesces changes, wakes only the bound Main once and preserves production revision', async () => {
  using f = fixture();
  const { store, lease, main, mainStore } = f;
  const start = Date.now();
  const watch = coordinatorMonitor(store, lease, () => {}, start);
  const notices: number[] = [];
  const observe = mainStore.watchExternalChanges(mainMonitor('main', id => notices.push(id)));
  observe();
  const rev = store.view().workspace!.goalRev;
  watch(store.view(), start + 179999);
  expect(store.view().supervision).toBeUndefined();
  watch(store.view(), start + 180000);
  expect(mainStore.view().supervision?.current).toMatchObject({ id: 1, reason: 'interval', status: 'pending', coordinator: 'SearchLead' });
  expect(store.view().workspace!.goalRev).toBe(rev);
  mainMonitor('stranger', () => { throw Error('Wrong Main'); })(mainStore.view());
  observe();
  store.mutate(board => { board.tickets.push({ id: 'T1', version: 1, name: 'ClearInput', status: 'blocked', reason: 'Missing expected result',
    title: 'Inspect input', brief: 'Find clear handler', access: 'inspect', criteria: [], resources: [], depends: [], failures: 0, history: [] }); }, lease);
  watch(store.view(), start + 400000);
  observe();
  expect(notices).toEqual([1]);
  expect(await main(inspect)).toMatchObject({ changedSinceReport: true, totalTickets: 1, done: 0 });
  await main({ ...adjust, decision: 'confirm' });
  watch(store.view(), start + 400001);
  expect(store.view().supervision?.current).toMatchObject({ id: 2, reason: 'blocker', evidence: expect.arrayContaining([expect.stringContaining('Missing expected result')]) });
  observe();
  expect(notices).toEqual([1, 2]);
});

test('inspection checks independent records; correction survives restart and needs a second Main review before delivery', async () => {
  using f = fixture();
  const { coordinator, main, outsider, lease, store } = f;
  const report = { action: 'report', ...claim };
  await expect(main(report)).rejects.toThrow(/coordinator/);
  await expect(coordinator({ ...report, evidence: [] })).rejects.toThrow();
  await coordinator(report);
  await expect(coordinator(report)).rejects.toThrow(/not reviewed/);
  await expect(outsider(inspect)).rejects.toThrow(/Main/);
  await expect(outsider(adjust)).rejects.toThrow(/Main/);
  await expect(coordinator(adjust)).rejects.toThrow(/Main/);
  await expect(main(adjust)).rejects.toThrow(/Inspect/);
  expect(await main(inspect)).toMatchObject({ report: claim, totalTickets: 0, totalBatches: 0 });
  store.mutate(board => { board.decisions.push('Unexpected external requirement'); }, lease);
  await expect(main(adjust)).rejects.toThrow(/latest/);
  await main(inspect);
  await main(adjust);
  await expect(main(adjust)).rejects.toThrow(/already/);
  expect(store.view().control?.feedback).toBeUndefined();
  expect(needsCorrection(store.view())).toBe(true);
  await expect(deliverProject(store, {} as Workspace, lease, 'premature', { action: 'finish', message: 'Premature' })).rejects.toThrow(/correction/);
  store.releaseCoordinator(lease);
  expect(store.view().supervision?.final?.summary).toBe('unfinished');
  const next = store.claimCoordinator('new-owner');
  store.mutate(board => { board.workspace!.coordinatorMember = 'SearchRecovery'; }, next);
  const corrections: number[] = [];
  const watch = coordinatorMonitor(store, next, id => corrections.push(id));
  watch(store.view()); watch(store.view());
  expect(corrections).toEqual([1]);
  const answer = { summary: 'Checked specification', evidence: ['Clear handler returns an empty list'], next: 'Verify' };
  await expect(coordinator({ action: 'resolve', reportId: 1, ...answer })).rejects.toThrow();
  expect(() => store.updateSupervision(next, board => issueReport(board, 'resolution', answer, Date.now(), 2))).toThrow(/matching/);
  store.updateSupervision(next, board => issueReport(board, 'resolution', answer, Date.now(), 1));
  await expect(deliverProject(store, {} as Workspace, next, 'unverified', { action: 'finish', message: 'Unverified' })).rejects.toThrow(/recheck/);
  expect(store.view().supervision?.current).toMatchObject({ id: 2, coordinator: 'SearchRecovery', replyTo: 1 });
  expect(store.view().supervision?.history[0]).toMatchObject({ status: 'answered', feedback: { decision: 'adjust' } });
});

test('a genuine response needs a fresh inspection and shows both sides in the team panel', async () => {
  using f = fixture();
  const { store, coordinator, main } = f;
  await coordinator({ action: 'report', ...claim });
  await main(inspect); await main(adjust);
  await expect(coordinator({ action: 'resolve', reportId: 1, ...claim })).rejects.toThrow(/new evidence/);
  await coordinator({ action: 'resolve', reportId: 1, summary: 'Added missing case', evidence: ['Empty input'], next: 'Retest' });
  await expect(main(inspect)).rejects.toThrow(/not current/);
  const confirm = { ...adjust, reportId: 2, decision: 'confirm', summary: 'Case accounted for', evidence: ['Recorded criterion'] };
  await expect(main(confirm)).rejects.toThrow(/Inspect/);
  await main({ ...inspect, reportId: 2 });
  await main(confirm);
  expect(needsCorrection(store.view())).toBe(false);
  store.read((board, db) => {
    const panel = createSharedPanelData(board, db);
    expect(panel(0).rows.some(row => row.title === 'Report #2 · confirmed')).toBe(true);
    expect(panel(8).rows.flatMap(row => row.detail())).toEqual(expect.arrayContaining(['Added missing case', 'Case accounted for', 'Investigate the blocker']));
  });
});
