import { expect, test } from 'bun:test';
import type { AsyncJobSnapshot, ExtensionAPI, ExtensionCommandContext } from '@oh-my-pi/pi-coding-agent';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { recordConflicts, recordSyncPending } from '../src/collaboration/collaboration.ts';
import { receiveFeedback } from '../src/planning/control.ts';
import { beginNativeAttempt, bindAttempt, closeAttempt, createPlanGroup, planExecution, startAttempt } from '../src/planning/plan.ts';
import { todoOwner } from '../src/planning/team-todo.ts';
import { preparePublication, savePublicationPlan, type PublicationPlan, type SealedBatch } from '../src/publication/publication-state.ts';
import { ntfsProtection } from '../src/publication/worktree-capabilities.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { issueReport, publicOmpTasks, recordFeedback, type NativeTaskRow } from '../src/supervision/reports.ts';
import { createSharedPanelData } from '../src/ui/panel-data.ts';
import { registerSharedPanel, sharedPanelSource } from '../src/ui/panel.ts';
import { createPanelRenderer } from '../src/ui/renderer.ts';
import { beginExecution } from './execution-fixture.ts';

function fixture(check: (state: { writer: WorkspaceStore; reader: WorkspaceStore; start: string }) => void) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-panel-'));
  let writer: WorkspaceStore | undefined;
  let reader: WorkspaceStore | undefined;
  try {
    git(root, ['init', '-qb', 'fixture']).check();
    writeFileSync(join(root, 'result.txt'), 'original\n');
    git(root, ['add', 'result.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'start']).check();
    writer = openWorkspaceStore(root, 'isolated');
    writer.start('Show collaboration as read-only evidence');
    const lease = writer.claimCoordinator('panel-coordinator');
    const baseline = prepareBaseline(root);
    writer.setBaseline(baseline, lease);
    reader = openWorkspaceStore(root, 'isolated');
    reader.read((_board, db) => db.exec('PRAGMA query_only=ON'));
    check({ writer, reader, start: baseline.head });
  } finally {
    reader?.close();
    writer?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function terminal(store: WorkspaceStore, jobs: () => AsyncJobSnapshot | null = () => null, tasks?: () => NativeTaskRow[]) {
  let refresh: (now: number) => void = () => {};
  const size = { columns: 130, rows: 26 };
  const source = sharedPanelSource(store, tasks ? board => publicOmpTasks(board, tasks()) : undefined);
  const view = createPanelRenderer(source, { size: () => size, requestRender() {} },
    { style: (_style, text) => text }, () => {}, jobs, callback => { refresh = callback; return () => {}; });
  return { size, key: (raw: string) => view.handleInput!(raw), screen: () => view.render(size.columns).join('\n'),
    refresh: () => refresh(Date.now()), dispose: () => view.dispose!() };
}

test('tickets link only to recorded references, and a ticket cannot claim native activity', () => fixture(({ writer, reader }) => {
  const attempt = writer.mutate(board => {
    const ws = board.workspace!;
    ws.coordinatorMember = 'TerminalLead';
    createPlanGroup(board, 'Backend', { memberNames: ['ResultExpert'] });
    const claim = beginExecution(board, { name: 'ResultExpert', parentSid: ws.coordinator!.session });
    const starting = startAttempt(board, claim, ws.root, ws.rootIdentity);
    planExecution(board, claim.id).active!.nativeJob = { id: 'native-job', generation: 4 };
    // A stale record can have the same ID and name; that is not a link.
    board.tickets.push({ id: claim.id, name: 'ResultExpert', title: 'Check result', brief: 'Ticket only.',
      groupId: 'Backend', depends: [], recordStatus: 'completed', recordRev: 2 });
    return starting;
  });
  const native: NativeTaskRow = { type: 'task', id: 'native-job', generation: 4, status: 'running', agentId: attempt.member,
    latestDetails: { progress: [{ id: attempt.member, status: 'running', currentTool: 'read', toolCount: 1 }] } };
  const before = reader.view();
  const term = terminal(reader, undefined, () => [native]);
  try {
    term.key('4');
    expect(term.screen()).toContain('Record status: completed');
    expect(term.screen()).toContain('Execution references: None recorded');
    expect(term.screen()).not.toContain('OMP activity: running');
    term.key('5');
    expect(term.screen()).toContain('Native task accepted · Admission not confirmed');
    expect(term.screen()).not.toContain('Execution status: running');
    expect(reader.view()).toEqual(before);
    writer.mutate(board => bindAttempt(board, attempt, 'private-expert-session'));
    term.refresh();
    expect(term.screen()).toContain('Expert admission confirmed');
    expect(term.screen()).toContain('Execution status: running');
    expect(term.screen()).not.toContain('private-expert-session');
    term.key('3');
    expect(term.screen()).toContain('OMP activity: running · read · 1 tool call');
    const page = reader.read((board, db) => createSharedPanelData(board, db)(3)!);
    expect(page.rows[0]!.links?.()).not.toContainEqual(expect.objectContaining({ tab: 4 }));
    writer.mutate(board => { board.tickets[0]!.executionIds = [attempt.id]; });
    const linked = reader.read((board, db) => createSharedPanelData(board, db)(3)!);
    expect(linked.rows[0]!.links?.()).toContainEqual(expect.objectContaining({ tab: 4, key: attempt.id }));
  } finally { term.dispose(); }
}));

test('narrow Members show the real attempt plan and leave a same-name historical plan on its old attempt', () => fixture(({ writer, reader }) => {
  const attempt = writer.mutate(board => {
    const ws = board.workspace!;
    ws.coordinatorMember = 'TerminalLead';
    const first = beginExecution(board, { name: 'ResultExpert', parentSid: ws.coordinator!.session });
    const old = bindAttempt(board, startAttempt(board, first, ws.root, ws.rootIdentity), 'prior-session');
    closeAttempt(board, old, 'submit', 'Previous findings', ['Prior report evidence']);
    board.todos = [{ ownerKey: 'earlier-owner', member: old.member, executionId: old.id, attemptId: old.attemptId,
      phase: 'work', group: old.group, runEpoch: old.runEpoch, revision: 1, updatedAt: 1,
      list: [{ phase: 'Earlier plan', items: [{ itemId: 'previous', status: 'completed', task: 'Only the earlier attempt' }] }] }];
    const second = beginExecution(board, { name: 'ResultExpert', parentSid: ws.coordinator!.session });
    const current = bindAttempt(board, startAttempt(board, second, ws.root, ws.rootIdentity), 'current-session');
    planExecution(board, current.id).active!.nativeJob = { id: 'expert-job', generation: 2 };
    return current;
  });
  const { goalId, runEpoch } = writer.view().workspace!;
  writer.applyTodo({ goalId, runEpoch, actorSid: attempt.sid! }, 'current-plan', { op: 'init',
    list: [{ phase: 'Review', items: ['Read actual result'] }] }, board => todoOwner(board, { actorSid: attempt.sid!, attempt }));
  let currentTool = 'read';
  const trackedJob: AsyncJobSnapshot['running'][number] = { id: 'expert-job', agentId: attempt.member, label: 'Read result',
    type: 'task', status: 'running', startTime: Date.now() - 1000 };
  const term = terminal(reader, () => ({ running: [trackedJob], recent: [], delivery: { queued: 0, delivering: false, pendingJobIds: [] } }),
    () => [{ type: 'task', id: 'expert-job', generation: 2, status: 'running', agentId: attempt.member,
      latestDetails: { progress: [{ id: attempt.member, status: 'running', currentTool, toolCount: 1 }] } }]);
  try {
    Object.assign(term.size, { columns: 64, rows: 27 });
    term.key('3');
    term.key('\x1b[B');
    term.key('\r');
    expect(term.screen()).toContain('Read actual result');
    expect(term.screen()).toContain('OMP activity: running · read · 1 tool call');
    expect(term.screen()).not.toContain('Only the earlier attempt');
    currentTool = 'grep';
    term.refresh();
    expect(term.screen()).toContain('OMP activity: running · grep · 1 tool call');
    expect(term.screen().split('\n').every(line => Bun.stringWidth(line) <= 64)).toBe(true);
  } finally { term.dispose(); }
}));

test('a scoped goal revision distinguishes a stale named expert from an unaffected temporary attempt', () => fixture(({ writer, reader }) => {
  writer.mutate(board => {
    const ws = board.workspace!;
    ws.coordinatorMember = 'TerminalLead';
    board.goalPlan = { text: 'Review both inputs', revision: 2, intentRevision: 2, conditions: [
      { id: 'source', text: 'Read the fixture', revision: 1 },
      { id: 'cases', text: 'Check both cases', revision: 2, memberNames: ['Alice'] },
    ] };
    for (const [name, roleSource] of [['Alice', { kind: 'agent', name: 'Reviewer', source: 'user' }],
      ['Bob', { kind: 'task', name: 'task' }]] as const) {
      const attempt = beginNativeAttempt(board, { name, parentSid: ws.coordinator!.session, parentMember: ws.coordinatorMember,
        role: roleSource.name, roleSource, callId: 'panel-attempts', spawnKey: name });
      const bound = bindAttempt(board, startAttempt(board, attempt, ws.root, ws.rootIdentity), `session-${name}`);
      closeAttempt(board, bound, 'submit', `${name} read a fixture`, ['Tests not run.']);
    }
    const goalPlan = { ...board.goalPlan, revision: 3, conditions: [board.goalPlan.conditions[0]!,
      { id: 'cases', text: 'Review the new edge case', memberNames: ['Alice'], revision: 3 }] };
    board.goalHistory = [
      { goalPlan: board.goalPlan, source: { kind: 'feedback', text: 'Review both inputs', feedbackId: 1 } },
      { goalPlan, source: { kind: 'feedback', text: 'Alice: Review the new edge case', feedbackId: 2 } },
    ];
    board.goalPlan = goalPlan;
  });
  const term = terminal(reader);
  try {
    Object.assign(term.size, { columns: 66, rows: 28 });
    term.key('\r');
    expect(term.screen()).toContain('Review both inputs');
    expect(term.screen()).toContain('Goal source: feedback #2');
    expect(term.screen()).toContain('Condition cases r3 · Alice: Review the new edge case');
    expect(term.screen()).toContain('Condition source r1 · All members: Read the fixture');
    expect(term.screen()).toContain('Historical startup goal:');
    term.key('5');
    term.key('\r');
    expect(term.screen()).toContain('Expert source: OMP Agent · Reviewer · user');
    expect(term.screen()).toContain('Attempt goal: r2');
    expect(term.screen()).toContain('Condition revisions: source r1, cases r2');
    expect(term.screen()).toContain('Superseded: not evidence for the current requirements.');
    term.key('\r');
    term.key('\x1b[B');
    term.key('\r');
    expect(term.screen()).toContain('Expert source: Temporary task');
    expect(term.screen()).toContain('Condition revisions: source r1');
    expect(term.screen()).not.toContain('Superseded');
    expect(term.screen()).not.toContain('Reviewer');
  } finally { term.dispose(); }
}));

test('goal completion, pending disk work and a reported Git blocker can coexist without Git verification', () => fixture(({ writer, reader, start }) => {
  writer.mutate(board => {
    board.workspace!.coordinatorMember = 'TerminalLead';
    board.goalPlan = { text: 'Current revised goal', revision: 2, conditions: [] };
    board.goalCompletions = [{ revision: 2, completedAt: 1 }];
  });
  const read = () => reader.read((board, db) => createSharedPanelData(board, db, start));
  expect(read()(0)!.rows[0]!.detail()).toContain('Goal status: Complete');
  expect(read()(7)!.rows[0]!.subtitle).toBe('Git delivery not reported');
  writer.mutate((board, db) => {
    const ws = board.workspace!;
    issueReport(board, 'manual', { summary: 'Native shell unavailable', evidence: ['Host did not enable bash'], next: 'Inform the user', git: { state: 'blocked' } }, 2);
    issueReport(board, 'interval', { summary: 'No more expert jobs', evidence: [], next: 'Wait for user feedback' }, 3);
    const pending: PublicationPlan = { kind: 'handoff', id: 'in-flight', intent: { attemptId: 'a1', actorSid: 'worker', runEpoch: ws.runEpoch,
      goalId: ws.goalId, kind: 'contribution', opKey: 'in-flight', expectedRevision: ws.goalRev }, executor: { pid: 1, providerInstance: 'fixture' },
      sourceGroup: 'Backend', expectedMain: ws.head!, workRev: 1, checkpointId: 'last-known', durableSeq: 2, fenceToken: 'not-displayed',
      attemptIds: ['a1'], selected: [], nextTree: [], treeRef: 'not-settled', remaining: [], checks: [], git: null,
      state: 'recovery_required', inFlight: 0, receipts: [], items: [{ index: 0, operation: 'replace', path: 'result.txt',
        parentPath: '', parentIdentity: 'parent-identity', beforeIdentity: 'file-identity', beforeFingerprint: 'before-fp',
        afterFingerprint: 'after-fp', temporary: '.omp/conductor/private-proof', movePeer: null,
        mechanism: ntfsProtection.replace, volumeSerial: 'not-displayed' }] };
    preparePublication(board, db, pending);
  });
  const view = read();
  expect(view(0)!.rows[0]!.detail()).toContain('Goal status: Complete');
  const [gitReport, , pending] = view(7)!.rows;
  expect(gitReport?.subtitle).toBe('Coordinator reports: blocked');
  expect(gitReport?.detail()).toContain('Host did not enable bash');
  expect(gitReport?.detail().join('\n')).toContain('does not independently verify');
  expect(pending?.detail()).toContain('result.txt · replace · unknown');
  expect(pending?.detail().join('\n')).not.toMatch(/parent-identity|not-displayed|private-proof/);
  writer.mutate(board => { board.goalPlan = { text: 'New directions', revision: 3, conditions: [] }; });
  const revised = read();
  expect(revised(0)!.rows[0]!.detail()).toContain('Goal status: Not marked complete');
  expect(revised(7)!.rows[0]!.detail()).toContain('This report is for an earlier goal version.');
}));

test('disk receipt proof is shown separately from snapshot checks and an external move', () => fixture(({ writer, reader }) => {
  writer.mutate((board, db) => {
    const ws = board.workspace!;
    const group = createPlanGroup(board, 'Backend');
    const file = { path: 'result.txt', before: null, after: { path: 'result.txt', mode: 0o100644, size: 1, object: 'opaque-hash', fileId: '1' } };
    const disk = { index: 0, operation: 'replace' as const, path: file.path, parentPath: '', parentIdentity: 'parent', beforeIdentity: null,
      afterIdentity: 'file', beforeFingerprint: 'before', afterFingerprint: 'after', temporary: null, movePeer: null,
      mechanism: ntfsProtection.replace, volumeSerial: 'volume' };
    const checks = [{ name: 'suite', outcome: 'passed' as const, definitionDigest: 'bound', candidateTree: 'checked-tree' }];
    const prior = ws.head!;
    const batch: SealedBatch = { batchId: 'landed', sourceGroup: group.groupId, previousRev: prior, baseRev: prior,
      treeRef: 'landed-tree', sharedRev: 'landed-tree', realRev: 'landed-tree', paths: [file.path], files: [file], fragments: [],
      attemptIds: ['a1'], checks, outcome: 'ready', producerAttemptId: 'a1', ticketId: 'execution', ticketVersion: 1, receiptKey: 'landed-key' };
    board.sealedBatches = [batch];
    board.publications = [{ batchId: batch.batchId, publishedRev: 'landed-tree', treeRef: 'landed-tree', previousRev: prior,
      sourceGroup: group.groupId, paths: batch.paths, attemptIds: batch.attemptIds, files: batch.files, fragments: [], diskReceipts: [disk] }];
    const journal: PublicationPlan = { kind: 'handoff', id: batch.batchId, intent: { goalId: ws.goalId, runEpoch: ws.runEpoch,
      actorSid: 'fixture', attemptId: 'a1', kind: 'contribution', opKey: 'landed-key', expectedRevision: ws.goalRev }, sourceGroup: group.groupId,
      executor: { pid: 1, providerInstance: 'fixture' }, expectedMain: prior, workRev: 1, checkpointId: 'checkpoint', durableSeq: 1,
      fenceToken: 'private', attemptIds: batch.attemptIds, selected: [], nextTree: [], treeRef: 'landed-tree', remaining: [], checks, git: null,
      items: [{ ...disk, beforeIdentity: 'previous' }], receipts: [], state: 'prepared' };
    preparePublication(board, db, journal);
    savePublicationPlan(board, db, { ...journal, receipts: [disk], verified: true, state: 'published' });
    ws.realRev = 'external-tree';
    board.realInputs = [{ previousRev: 'landed-tree', revision: 'external-tree', files: [
      { path: 'from.txt', before: { ...file.after, path: 'from.txt' }, after: { ...file.after, path: 'to.txt' } },
    ] }];
  });
  const data = reader.read((board, db) => createSharedPanelData(board, db));
  const changes = data(5)!.rows;
  expect(changes.find(item => item.title === 'Verified worktree handoff')?.detail()).toContain('Verified disk receipts: 1');
  expect(changes.find(item => item.title === 'External worktree change')?.detail()).toContain('Paths: from.txt, to.txt');
  expect(data(6)!.rows.find(item => item.title.startsWith('Handoff checks'))?.detail()).toContain('suite: passed · Checked tree checked-tree');
  expect(data(7)!.rows[0]!.subtitle).toBe('Git delivery not reported');
}));

test('historical virtual sharing and check evidence remain distinct from physical delivery', () => fixture(({ writer, reader }) => {
  writer.mutate(board => {
    const group = createPlanGroup(board, 'Backend');
    board.sealedBatches = [{ batchId: 'historical-share', historical: true, sourceGroup: group.groupId,
      previousRev: group.head, baseRev: group.head, treeRef: 'virtual-tree', sharedRev: 'virtual-tree',
      paths: ['virtual.txt'], files: [], fragments: [], attemptIds: ['old-attempt'], outcome: 'submit',
      producerAttemptId: 'old-attempt', ticketVersion: 1, ticketId: 'old-execution', receiptKey: 'legacy-share',
      checks: [{ name: 'old-suite', candidateTree: 'virtual-tree', definitionDigest: 'old-bound', outcome: 'passed' }] }];
    board.requiredChecks = [
      { name: 'old-suite', scope: 'development', definitionDigest: 'old-bound' },
      { name: 'new-suite', scope: 'development', definitionDigest: 'new-bound' },
      { name: 'shipcheck', scope: 'candidate', awaitingDefinition: true },
    ];
  });
  const data = reader.read((board, db) => createSharedPanelData(board, db));
  const [share] = data(5)!.rows;
  expect(share?.title).toBe('Historical virtual share');
  expect(share?.detail()).toContain('Virtual revision: virtual-tree');
  expect(share?.detail().join('\n')).not.toContain('Verified disk receipts');
  const evidence = data(6)!.rows;
  expect(evidence.find(item => item.title === 'Required check · old-suite')?.subtitle).toBe('Only historical evidence recorded');
  expect(evidence.find(item => item.title === 'Required check · new-suite')?.subtitle).toBe('No recorded evidence');
  const shipcheck = evidence.find(item => item.title === 'Required check · shipcheck');
  expect(shipcheck?.subtitle).toBe('Missing bound definition');
  expect(shipcheck?.detail()).toContain('Scope: Final delivery input');
}));

test('a compared file conflict is visible without implying a decision or completed synchronization', () => fixture(({ writer, reader }) => {
  writer.mutate((board, db) => {
    const group = createPlanGroup(board, 'Backend');
    const baseRev = group.head;
    const targetRev = 'new-worktree-revision';
    board.workspace!.head = targetRev;
    const input = { groupId: group.groupId, baseRev, targetRev, workRev: group.workRev };
    const base = { path: '.env', object: 'base', fileId: 'file', mode: 0o100644, size: 6 };
    recordConflicts(board, db, { ...input, operation: 'sync', conflicts: [{
      kind: 'overlap', path: base.path, paths: [base.path], reason: 'Two edits touch the same bytes',
      base, ours: { ...base, object: 'ours', revision: 'local-edit' }, theirs: { ...base, object: 'other', revision: targetRev },
      coordinates: [{ ours: { start: 1, end: 3, outputStart: 1, outputEnd: 4 } }], contributors: [],
    }] });
    recordSyncPending(board, db, { ...input, reason: 'Waiting for the write window' });
  });
  const before = reader.view();
  const data = reader.read((board, db) => createSharedPanelData(board, db));
  const change = data(5)!.rows.find(item => item.title.startsWith('conflict #'));
  expect(change?.detail()).toContain('Paths: .env');
  expect(change?.detail()).toContain('Local bytes: [1, 3) → [1, 4)');
  expect(change?.detail().join('\n')).toContain('Conflict sync/overlap: Two edits touch the same bytes');
  expect(data(1)!.rows[0]!.subtitle).toBe('Pending synchronization');
  expect(data(1)!.rows[0]!.detail()).toContain('Waiting for the write window');
  expect(data(8)!.rows).toEqual([]);
  expect(reader.view()).toEqual(before);
}));

test('report history separates advice from user instructions and is read-only', () => fixture(({ writer, reader }) => {
  writer.mutate(board => {
    board.workspace!.coordinatorMember = 'TerminalLead';
    const first = issueReport(board, 'manual', { summary: 'Earlier report', evidence: [], next: 'Continue work' }, 1);
    issueReport(board, 'manual', { summary: 'Latest report', evidence: [], next: 'Verify output' }, 2);
    const reference = { goalId: board.workspace!.goalId, reportId: first.id };
    recordFeedback(board, reference, { decision: 'adjust', summary: 'Consider switching approaches', evidence: ['Advice context'] });
    receiveFeedback(board, { text: 'Do not edit the fixtures.' });
  });
  const before = reader.view();
  const term = terminal(reader);
  try {
    term.key('9');
    expect(term.screen()).toContain('Report #2 · Latest');
    expect(term.screen()).toContain('User instruction #1');
    expect(term.screen()).not.toContain('Consider switching approaches');
    term.key('\x1b[B');
    expect(term.screen()).toContain('Report #1 · Historical');
    expect(term.screen()).toContain('Main advice (nonblocking)');
    expect(term.screen()).toContain('Consider switching approaches');
    expect(reader.view()).toEqual(before);
  } finally { term.dispose(); }
}));

test('archived advice remains readable without becoming a current Git report', () => fixture(({ writer, reader }) => {
  writer.mutate(board => {
    const report = { id: 4, epoch: 1, coordinator: 'OldLead', at: 1, reason: 'manual', revision: 1,
      summary: 'Old report', evidence: [], next: 'Old next step', status: 'adjust',
      feedback: { decision: 'adjust', at: 2, summary: 'Review old inputs', evidence: ['Archived context'] } };
    board.supervision = { history: [report as unknown as NonNullable<typeof board.supervision>['history'][number]] };
    board.closed = true;
  });
  const data = reader.read((board, db) => createSharedPanelData(board, db));
  const [report] = data(8)!.rows;
  expect(report?.title).toBe('Report #4 · Historical');
  expect(report?.detail().join('\n')).toContain('Main advice (nonblocking)');
  expect(report?.detail()).toContain('Review old inputs');
  expect(report?.detail()).toContain('Pre-upgrade report status: adjust');
  expect(data(7)!.rows[0]!.subtitle).toBe('Git delivery not reported');
}));

test('routed experts and non-interactive Main cannot even read the panel store', async () => {
  const commands = new Map<string, Parameters<ExtensionAPI['registerCommand']>[1]>();
  registerSharedPanel({ registerCommand: (name, command) => { commands.set(name, command); } },
    () => { throw new Error('Unexpected store access'); });
  const handler = commands.get('team')!.handler;
  for (const ctx of [
    { agent: { kind: 'sub', depth: 1 }, hasUI: true, mode: 'tui' },
    { agent: { kind: 'main', depth: 0 }, hasUI: false, mode: 'rpc' },
    { agent: { kind: 'main', depth: 0 }, hasUI: true, mode: 'rpc' },
  ]) await handler('', ctx as ExtensionCommandContext);
});
