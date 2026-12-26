import { expect, test } from 'bun:test';
import type { ExtensionAPI, ExtensionCommandContext } from '@oh-my-pi/pi-coding-agent';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline.ts';
import { git } from '../src/baseline-git.ts';
import { collaborationBoard, recordCollaborationInput, recordDisputes, recordExternalInput, recordSyncPending } from '../src/collaboration.ts';
import { receiveFeedback } from '../src/control.ts';
import type { Fragment } from '../src/contribution-replay.ts';
import { freezeControlFingerprint } from '../src/freeze-binding.ts';
import { submitGroup } from '../src/group-checks.ts';
import { createPanelRenderer } from '../src/panel.ts';
import { acceptProductionEvidence, bindAttempt, closeAttempt, createPlanGroup, createPlanTicket, reservePlan, reviseGoalPlan, startAttempt } from '../src/plan.ts';
import { preparePublication, savePublicationPlan, type PublicationPlan } from '../src/publication-state.ts';
import { registerSharedPanel, sharedPanelSource } from '../src/shared-panel.ts';
import { createSharedPanelData, sharedDelivery } from '../src/shared-panel-data.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/workspace-store.ts';
import { ntfsProtection } from '../src/worktree-capabilities.ts';

function open(root: string) {
  const old = process.env.OMP_CONDUCTOR_P1;
  try { process.env.OMP_CONDUCTOR_P1 = '1'; return openWorkspaceStore(root, 'isolated'); }
  finally {
    if (old === undefined) delete process.env.OMP_CONDUCTOR_P1;
    else process.env.OMP_CONDUCTOR_P1 = old;
  }
}

function fixture(check: (state: { writer: WorkspaceStore; reader: WorkspaceStore; start: string }) => void) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-panel-'));
  let writer: WorkspaceStore | undefined;
  let reader: WorkspaceStore | undefined;
  try {
    git(root, ['init', '-qb', 'fixture']).check();
    writeFileSync(join(root, 'result.txt'), 'original\n');
    git(root, ['add', 'result.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'start']).check();
    writer = open(root);
    writer.start('Show collaboration without acknowledging');
    const lease = writer.claimCoordinator('panel-coordinator');
    const baseline = prepareBaseline(root);
    writer.setBaseline(baseline, lease);
    reader = open(root);
    reader.read((_board, db) => db.exec('PRAGMA query_only=ON'));
    check({ writer, reader, start: baseline.head });
  } finally {
    reader?.close();
    writer?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function terminal(store: WorkspaceStore, roles?: Readonly<Record<string, string>>) {
  let refresh: (now: number) => void = () => {};
  let stopped = false;
  let closed = false;
  const size = { columns: 130, rows: 24 };
  const view = createPanelRenderer(sharedPanelSource(store, roles), { size: () => size, requestRender() {} },
    { style: (_style, text) => text }, () => { closed = true; }, () => null,
    callback => { refresh = callback; return () => { stopped = true; }; });
  return { size, key: (raw: string) => view.handleInput!(raw), screen: () => view.render(size.columns).join('\n'),
    refresh: () => refresh(Date.now()), dispose: () => view.dispose!(), isClosed: () => closed && stopped };
}

test('keyboard drills through logged group, member, ticket and output consumer without reading through inbox', () => fixture(({ writer, reader }) => {
  const actor = writer.mutate((board, db) => {
    reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'Paging', text: 'Pagination result' }] });
    createPlanGroup(board, 'backend', { purpose: 'Provide the pagination contract', covers: ['Paging'], integrationOwner: 'Integrator' });
    createPlanGroup(board, 'frontend', { purpose: 'Consume the actual pagination contract' });
    const roles = { builder: 'Fixture builder' };
    const provider = createPlanTicket(board, { group: 'backend', title: 'Provide result', taskSummary: 'ProvideResult', reviewSummary: 'ReviewResult',
      brief: 'Provide the pagination result.', reviewer: '', role: 'builder', access: 'produce', criteria: ['Page boundary'],
      resources: ['result.txt'], depends: [], covers: ['Paging'], outputs: [{ name: 'K', paths: ['result.txt'], allowedGroups: ['frontend'] }] }, roles);
    createPlanTicket(board, { group: 'frontend', title: 'Consume result', taskSummary: 'ConsumeResult', reviewSummary: 'ReviewConsumer',
      brief: 'Use synchronized pagination.', reviewer: '', role: 'builder', access: 'inspect', criteria: ['Page boundary'], resources: [],
      depends: [], inputs: [{ ticketId: provider.id, output: 'K' }] }, roles);
    const [reservation] = reservePlan(board, db, [provider.id], board.workspace!.coordinator!.session, roles);
    const attempt = bindAttempt(board, startAttempt(board, reservation!, board.workspace!.root, board.workspace!.rootIdentity), 'author-session');
    for (let i = 0; i < 53; i++) recordCollaborationInput(board, db, { kind: 'blocked', groupId: 'backend', key: `blocked-${i}`,
      summary: `Awaiting evidence ${i}` });
    return attempt;
  });
  const before = reader.view();
  const term = terminal(reader);
  try {
    expect(term.screen()).toContain('Overview');
    term.key('2');
    expect(term.screen()).toContain('Provide the pagination contract');
    term.key('l');
    expect(term.screen()).toContain(`Member ${actor.member}`);
    // A live, journal-only update must not drop a selected related item or acknowledge events.
    writer.mutate((board, db) => recordCollaborationInput(board, db, { kind: 'blocked', groupId: 'backend', key: 'more', summary: 'New evidence request' }));
    term.refresh();
    expect(term.screen()).toContain('Related');
    term.key('\r');
    expect(term.screen()).toContain('/  Members');
    expect(term.screen()).toContain('Inbox unread: 54 · Read cursor: 0');
    term.key('\x7f');
    expect(term.screen()).toContain('/  Groups');
    term.key('l');
    term.key('\x1b[B');
    term.key('\r');
    expect(term.screen()).toContain('/  Tickets');
    expect(term.screen()).toContain('Provide result');
    Object.assign(term.size, { columns: 44, rows: 14 });
    term.key('5');
    expect(term.screen()).toContain('Not published');
    term.key('l');
    term.key('\x1b[B');
    term.key('\r');
    expect(term.screen()).toContain('/  Groups');
    expect(term.screen()).toContain('Consume the actual pagination contract');
    expect(term.screen().split('\n').every(line => Bun.stringWidth(line) <= 44)).toBe(true);
    term.key('6');
    term.key('\r');
    expect(term.screen()).toContain('New evidence request');
    term.key('\r');
    term.key('\x1b[F');
    term.key('\r');
    expect(term.screen()).toContain('Awaiting evidence 0');
    term.key('\x1b');
    expect(term.isClosed()).toBe(true);
    expect(collaborationBoard(reader, { attempt: actor }).readCursor).toBe(0);
    expect(collaborationBoard(reader, { attempt: actor }).unread).toBe(54);
    expect(reader.view()).toEqual(before);
    const reopen = terminal(reader);
    try {
      reopen.key('3');
      expect(reopen.screen()).toContain('Inbox unread: 54 · Read cursor: 0');
    } finally { reopen.dispose(); }
  } finally { term.dispose(); }
}));

test('external change details identify the worktree without creating a source-group link', () => fixture(({ writer, reader, start }) => {
  writer.mutate((board, db) => {
    createPlanGroup(board, 'backend');
    createPlanGroup(board, 'frontend');
    recordCollaborationInput(board, db, {
      kind: 'ready', groupId: 'frontend', sourceGroup: 'backend', key: 'team-stage', summary: 'A team output is ready.',
    });
    const previousRev = board.workspace!.head!;
    board.workspace!.head = 'external-fixture-revision';
    const entry = { path: 'result.txt', mode: 0o100644, fileId: 'file', object: '1'.repeat(64), size: 9 };
    recordExternalInput(board, db, { previousRev, revision: board.workspace!.head, observedByGroup: 'backend',
      observed: { head: start, index: null }, identities: { [entry.path]: 'physical-file' },
      files: [{ path: entry.path, before: entry, after: { ...entry, object: '2'.repeat(64) } }] });
  });
  const rows = reader.read((board, db) => createSharedPanelData(board, db, start)(5)!.rows);
  const external = rows.find(row => row.title.startsWith('external #'))!;
  expect(external.links?.()).toEqual([{ tab: 1, key: 'backend', label: 'Group backend' }]);
  const team = rows.find(row => row.title.startsWith('ready #'))!;
  expect(team.links?.().map(link => link.key)).toEqual(['frontend', 'backend']);
  const term = terminal(reader);
  try {
    term.key('6');
    term.key('\r');
    expect(term.screen()).toContain('Source: External worktree edit · Group: backend');
    expect(term.screen()).not.toContain('undefined');
  } finally { term.dispose(); }
}));

test('panel uses catalog eligibility and does not verify an outcome on ticket coverage alone', () => fixture(({ writer, reader }) => {
  const roles = { builder: 'Fixture builder' };
  writer.mutate((board, db) => {
    reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'Paging', text: 'Pagination result' }] });
    const group = createPlanGroup(board, 'backend', { covers: ['Paging'], criteria: ['Combined checkout passes'] });
    const completed = createPlanTicket(board, { group: group.groupId, title: 'Provide result', taskSummary: 'ProvideResult', reviewSummary: 'ReviewResult',
      brief: 'Provide the pagination result.', reviewer: '', role: 'builder', access: 'produce', criteria: ['Page boundary'],
      resources: ['result.txt'], depends: [], covers: ['Paging'] }, roles);
    const [reservation] = reservePlan(board, db, [completed.id], board.workspace!.coordinator!.session, roles);
    const attempt = bindAttempt(board, startAttempt(board, reservation!, board.workspace!.root, board.workspace!.rootIdentity), 'author-session');
    closeAttempt(board, attempt, 'submit', 'Verified ticket result', ['result.txt']);
    acceptProductionEvidence(board, completed.id);
    createPlanTicket(board, { group: group.groupId, title: 'Optional investigation', taskSummary: 'Investigate', reviewSummary: 'ReviewInvestigation',
      brief: 'Investigate without modifying the project.', reviewer: '', role: 'builder', access: 'inspect', criteria: ['Notes found'],
      resources: [], depends: [], required: false }, roles);
    expect(submitGroup(board, db, { groupId: group.groupId, planRev: group.planRev }).state).toBe('blocked');
  });
  const term = terminal(reader, roles);
  const missingRole = terminal(reader, {});
  try {
    term.key('\x1b[F');
    expect(term.screen()).toContain('Coverage complete; pending group verification');
    expect(term.screen()).toContain('Current combination evidence is missing.');
    expect(term.screen()).not.toContain('Paging · Verified');
    for (const view of [term, missingRole]) {
      view.key('4');
      view.key('\x1b[F');
      expect(view.screen()).toContain('Optional investigation');
    }
    expect(term.screen()).toContain('Status: ready');
    expect(term.screen()).not.toContain('Host role builder is unavailable');
    expect(missingRole.screen()).toContain('Host role builder is unavailable');
  } finally { term.dispose(); missingRole.dispose(); }
}));

test('a mandatory covering group can block outcome verification even when its reviewer is optional', () => fixture(({ writer, reader }) => {
  const roles = { builder: 'Fixture builder', verifier: 'Fixture verifier' };
  writer.mutate((board, db) => {
    reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'Paging', text: 'Pagination result' }] });
    const production = createPlanGroup(board, 'backend', { covers: ['Paging'] });
    createPlanGroup(board, 'advisory', { covers: ['Paging'], required: false, criteria: ['Advisory benchmark'] });
    const completed = createPlanTicket(board, { group: production.groupId, title: 'Provide result', taskSummary: 'ProvideResult', reviewSummary: 'ReviewResult',
      brief: 'Provide the pagination result.', reviewer: '', role: 'builder', access: 'produce', criteria: ['Page boundary'],
      resources: ['result.txt'], depends: [], covers: ['Paging'] }, roles);
    const [reservation] = reservePlan(board, db, [completed.id], board.workspace!.coordinator!.session, roles);
    const attempt = bindAttempt(board, startAttempt(board, reservation!, board.workspace!.root, board.workspace!.rootIdentity), 'author-session');
    closeAttempt(board, attempt, 'submit', 'Verified ticket result', ['result.txt']);
    acceptProductionEvidence(board, completed.id);
    expect(submitGroup(board, db, { groupId: production.groupId, planRev: production.planRev }).state).toBe('done');
  });
  const term = terminal(reader, roles);
  try {
    term.key('\x1b[F');
    expect(term.screen()).toContain('Paging r1 · Verified');
    writer.mutate((board, db) => {
      const verification = createPlanGroup(board, 'verification', { covers: ['Paging'], criteria: ['Combined checkout passes'] });
      createPlanTicket(board, { group: verification.groupId, title: 'Verify pagination', taskSummary: 'VerifyPaging', reviewSummary: 'ReviewPaging',
        brief: 'Review the combined checkout without modifying the project.', reviewer: '', role: 'verifier', access: 'inspect',
        criteria: ['Combined checkout passes'], resources: [], depends: [], covers: ['Paging'], required: false }, roles);
      const result = submitGroup(board, db, { groupId: verification.groupId, planRev: verification.planRev });
      expect(result.state).toBe('blocked');
      expect(result.blockers.some(blocker => blocker.blockedBy === 'Combined checkout passes')).toBe(true);
    });
    term.refresh();
    expect(term.screen()).toContain('Coverage complete; pending group verification');
    expect(term.screen()).toContain('Group verification:');
    expect(term.screen()).toContain('Current combination evidence is missing.');
    expect(term.screen()).not.toContain('Paging r1 · Verified');
  } finally { term.dispose(); }
}));

test('Git verification binds the actual parent and candidate only; pending and missing evidence never report delivery', () => fixture(({ writer, reader, start }) => {
  const snapshot = reader.view();
  expect(sharedDelivery(snapshot, start).state).toBe('Not verified');
  snapshot.freeze = { id: 'f1', epoch: 1, state: 'verified', message: 'candidate' };
  expect(sharedDelivery(snapshot, start).state).toBe('Verification proof unavailable or no longer current');
  snapshot.freeze.binding = { parent: 'actual-parent', parentTree: 'parent-tree', tree: 'actual-checked-tree',
    indexFingerprint: 'index', indexIdentity: null, indexVersion: null, workFingerprint: 'work', gitMetadata: 'git',
    targetRef: 'refs/heads/fixture', mainRev: snapshot.workspace!.head!, goalRev: 0, feedbackHigh: 0, auditSeq: 'audit', inputRevs: [],
    controlFingerprint: freezeControlFingerprint(snapshot) };
  snapshot.freeze.summary = { paths: [], stagedPaths: ['user-staged.txt'], unstagedPaths: ['user-unstaged.txt'],
    untrackedPaths: ['user-untracked.txt', '.env'], unverifiedUserPaths: [] };
  const noChanges = sharedDelivery(snapshot, start);
  expect(noChanges.state).toBe('No team changes to commit; verified');
  expect(noChanges.detail).toContain(`Starting Git commit: ${start}`);
  expect(noChanges.detail).toContain('Actual Git parent at check: actual-parent');
  expect(noChanges.detail).toContain('Candidate Git tree: actual-checked-tree');
  expect(noChanges.detail).toContain('Final Git commit: Not created (P1 verifies only)');
  expect(noChanges.detail.join('\n')).not.toContain('.env');
  snapshot.freeze.summary.paths.push('result.txt');
  expect(sharedDelivery(snapshot, start).state).toBe('Candidate verified; not delivered');
  writer.mutate(board => { board.freeze = snapshot.freeze; });
  const term = terminal(reader);
  try {
    term.key('8');
    expect(term.screen()).toContain('Candidate verified; not delivered');
    writer.mutate(board => receiveFeedback(board, { text: 'The result must include the new condition.' }));
    expect(reader.view().workspace!.head).toBe(snapshot.freeze.binding.mainRev);
    term.refresh();
    expect(term.screen()).toContain('Verification stale; rerun finish');
    expect(term.screen()).not.toContain('Candidate verified; not delivered');
    expect(term.screen()).toContain('Candidate Git tree: actual-checked-tree');
    term.key('\r');
    term.key('\x1b[F');
    expect(term.screen()).toContain('STALE_FREEZE: The plan, feedback or workspace inputs changed');
    expect(term.screen()).toContain('historical.');
    term.key('\x1b[H');
    writer.mutate((board, db) => {
      const ws = board.workspace!;
      preparePublication(board, db, { id: 'in-flight', intent: { attemptId: 'a1', actorSid: 'worker', runEpoch: ws.runEpoch,
        goalId: ws.goalId, kind: 'contribution', opKey: 'in-flight', expectedRevision: ws.goalRev }, executor: { pid: 1, providerInstance: 'fixture' },
        sourceGroup: 'missing-group', expectedMain: ws.head!, workRev: 1, checkpointId: 'last-known', durableSeq: 2, fenceToken: 'not-displayed',
        attemptIds: ['a1'], selected: [], nextTree: [], treeRef: 'not-settled', remaining: [], checks: [], git: null,
        state: 'recovery_required', inFlight: 0, receipts: [], items: [{ index: 0, operation: 'replace', path: 'result.txt',
          parentPath: '', parentIdentity: 'parent-identity', beforeIdentity: 'file-identity', beforeFingerprint: 'before-fp',
          afterFingerprint: 'after-fp', temporary: '.omp/conductor/private-proof', movePeer: null,
          mechanism: ntfsProtection.replace, volumeSerial: 'not-displayed' }] });
    });
    term.refresh();
    expect(term.screen()).toContain('Recovery required');
    expect(term.screen()).not.toContain('Candidate verified; not delivered');
    term.key('l');
    term.key('\r');
    expect(term.screen()).toContain('result.txt · replace · unknown');
    expect(term.screen()).toContain('Recovery baseline: Not established');
    expect(term.screen()).not.toMatch(/parent-identity|not-displayed|private-proof/);
    writer.mutate((board, db) => db.run('DELETE FROM workspace_publication_plans WHERE goal_id=?', [board.workspace!.goalId]));
    term.refresh();
    expect(term.screen()).toContain('Durable per-path journal is unavailable');
    expect(term.screen()).not.toContain('result.txt · replace · unknown');
  } finally { term.dispose(); }
}));

test('archived panel separates historical publication, blocked consumer and compared conflict evidence', () => fixture(({ writer, reader }) => {
  const ws = writer.view().workspace!;
  const lease = { goalId: ws.goalId, runEpoch: ws.runEpoch, session: ws.coordinator!.session };
  writer.mutate((board, db) => {
    createPlanGroup(board, 'backend');
    const consumer = createPlanGroup(board, 'frontend', { integrationOwner: 'Resolve frontend' });
    const previous = { path: 'result.txt', mode: 0o100644, object: 'base-proof', size: 6, fileId: '1', revision: 'base-file' };
    const local = { ...previous, object: 'draft-object-reference', revision: 'local-file' };
    const after = { ...previous, object: 'published-object-reference', revision: 'published-file' };
    const fragment: Fragment = { id: 'published-change', revision: 1, callId: 'published-call', attemptId: 'author-attempt',
      ticketId: null, member: null, specRev: null, seq: 2, files: [{ path: 'result.txt', before: previous, after }],
      prerequisites: [], status: 'eligible' };
    const receipt = { index: 0, operation: 'replace', path: 'result.txt', parentPath: '', parentIdentity: 'parent-identity',
      beforeIdentity: 'file-identity', afterIdentity: 'file-identity', beforeFingerprint: 'pre', afterFingerprint: 'post',
      temporary: null, movePeer: null, mechanism: ntfsProtection.replace, volumeSerial: 'volume-id' } as const;
    const plan: PublicationPlan = { id: 'batch-backend', intent: { attemptId: 'author-attempt', actorSid: 'writer',
      runEpoch: ws.runEpoch, goalId: ws.goalId, kind: 'contribution', opKey: 'batch-backend', expectedRevision: ws.goalRev },
      sourceGroup: 'backend', executor: { pid: 1, providerInstance: 'fixture' }, expectedMain: ws.head!, workRev: 1,
      checkpointId: 'checkpoint-backend', durableSeq: 2, fenceToken: 'private-fence', attemptIds: ['author-attempt'],
      selected: [fragment], nextTree: [after], treeRef: 'main-published', remaining: [], checks: [], git: null, items: [receipt],
      receipts: [receipt], state: 'applying' };
    preparePublication(board, db, plan);
    plan.state = 'published';
    plan.verified = true;
    savePublicationPlan(board, db, plan);
    board.publications = [{ batchId: plan.id, previousRev: plan.expectedMain, publishedRev: plan.treeRef, sourceGroup: plan.sourceGroup,
      paths: ['result.txt'], attemptIds: plan.attemptIds, treeRef: plan.treeRef, files: [{ path: 'result.txt', before: previous, after }],
      fragments: [fragment], diskReceipts: plan.receipts }];
    board.workspace!.head = plan.treeRef;
    recordSyncPending(board, db, { groupId: consumer.groupId, baseRev: consumer.syncedRev, targetRev: plan.treeRef,
      workRev: consumer.workRev, reason: 'Waiting for the write window', wakeOn: 'operation-settled' });
    recordDisputes(board, db, { operation: 'sync', groupId: consumer.groupId, baseRev: consumer.syncedRev, targetRev: plan.treeRef,
      workRev: consumer.workRev, conflicts: [
        { kind: 'overlap', reason: 'Private .env contents must not appear', path: '.env', paths: ['.env'],
          base: null, ours: null, theirs: null, contributors: [] },
        { kind: 'overlap', reason: 'The exact edits overlap', path: 'result.txt', paths: ['result.txt'], base: previous, ours: local, theirs: after,
          coordinates: [{ ours: { start: 1, end: 3, outputStart: 1, outputEnd: 4 } }],
          contributors: [{ ...fragment, changeId: fragment.id, side: 'theirs', paths: ['result.txt'] }] },
      ] });
    board.closed = true;
  }, lease);
  writer.releaseCoordinator(lease);
  const archive = reader.view();
  const term = terminal(reader);
  try {
    expect(term.screen()).toContain('Archived');
    term.key('6');
    expect(term.screen()).toContain('Published batch batch-backend');
    term.key('\x1b[B');
    expect(term.screen()).toContain('Conflict sync/overlap');
    expect(term.screen()).toContain('local-file');
    expect(term.screen()).toContain('published-file');
    expect(term.screen()).toContain('Local bytes: [1, 3) → [1, 4)');
    term.key('\x1b[B');
    expect(term.screen()).toContain('A restricted path requires review');
    expect(term.screen()).not.toContain('.env');
    term.key('2');
    term.key('\x1b[B');
    expect(term.screen()).toContain('frontend · Blocked');
    expect(term.screen()).toContain('Pending synchronization');
    expect(term.screen()).toContain('Waiting for the write window');
    term.key('\x1b');
    expect(reader.view()).toEqual(archive);
  } finally { term.dispose(); }
}));

test('routed experts and non-interactive Main cannot even read the panel store', async () => {
  const commands = new Map<string, Parameters<ExtensionAPI['registerCommand']>[1]>();
  registerSharedPanel({ registerCommand: (name, command) => { commands.set(name, command); } },
    () => { throw new Error('Unexpected store access'); }, () => { throw new Error('Unexpected catalog access'); });
  const handler = commands.get('team')!.handler;
  for (const ctx of [
    { agent: { kind: 'sub', depth: 1 }, hasUI: true, mode: 'tui' },
    { agent: { kind: 'main', depth: 0 }, hasUI: false, mode: 'rpc' },
    { agent: { kind: 'main', depth: 0 }, hasUI: true, mode: 'rpc' },
  ]) await handler('', ctx as ExtensionCommandContext);
});
