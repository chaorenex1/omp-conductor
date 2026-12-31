import { expect, test } from 'bun:test';
import type { AsyncJobSnapshot, ExtensionAPI, ExtensionCommandContext } from '@oh-my-pi/pi-coding-agent';
import { currentTheme } from '@oh-my-pi/pi-tui/theme/runtime';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import type { ChangeNotice } from '../src/collaboration/collaboration.ts';
import { receiveFeedback } from '../src/planning/control.ts';
import type { Board } from '../src/planning/model.ts';
import { beginNativeAttempt, bindAttempt, closeAttempt, createPlanGroup, planExecution, startAttempt } from '../src/planning/plan.ts';
import { todoOwner } from '../src/planning/team-todo.ts';
import { preparePublication, savePublicationPlan, type PublicationPlan, type SealedBatch } from '../src/publication/publication-state.ts';
import { ntfsProtection } from '../src/publication/worktree-capabilities.ts';
import { persistExecutionReport } from '../src/storage/execution-reports.ts';
import { appendRealInput } from '../src/storage/input-history.ts';
import { openNamedTeam, openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { publicOmpTasks, type NativeTaskRow } from '../src/supervision/reports.ts';
import { archivedReport } from './archived-report.ts';
import { createSharedPanelData } from '../src/ui/panel-data.ts';
import { registerSharedPanel, sharedPanelSource } from '../src/ui/panel.ts';
import { createPanelRenderer } from '../src/ui/renderer.ts';
import { ledgerTransaction, writeState } from '../src/workspace/checkpoints.ts';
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
    writer = openWorkspaceStore(root);
    writer.start('Show collaboration as read-only evidence');
    const lease = writer.claimCoordinator('panel-coordinator');
    const baseline = prepareBaseline(root);
    writer.setBaseline(baseline, lease);
    reader = openWorkspaceStore(root, lease.goalId);
    reader.read((_board, db) => db.exec('PRAGMA query_only=ON'));
    if (!baseline.head) throw new Error('Panel fixture requires a committed baseline.');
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
    () => ({ style: (_style, text) => text, symbols: currentTheme().symbols }), () => {}, jobs, callback => { refresh = callback; return () => {}; });
  return { size, key: (raw: string) => view.handleInput!(raw), screen: () => view.render(size.columns).join('\n'),
    refresh: () => refresh(Date.now()), dispose: () => view.dispose!() };
}

test('dispatch selection pins the coordinator and resumed expert to their own evidence even with identical names', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-panel-epochs-'));
  git(root, ['init', '-qb', 'fixture']).check();
  writeFileSync(join(root, 'draft.txt'), 'original\n');
  git(root, ['add', 'draft.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'start']).check();
  const first = openNamedTeam(root, 'CraftTeam', 'Old assignment', 'Old team brief');
  const bind = (board: Board) => {
    const ws = board.workspace!;
    ws.coordinatorMember = 'Main.CraftTeam';
    ws.coordinatorLaunch = { id: 'lead', member: ws.coordinatorMember, parent: 'Main', runEpoch: ws.runEpoch,
      callId: 'launch', itemIndex: 0, phase: 'settled' };
  };
  function work(board: Board, label: string) {
    const ws = board.workspace!;
    const claim = beginNativeAttempt(board, { name: 'Writer', member: 'Main.CraftTeam.Writer-8', role: 'task',
      parentSid: ws.coordinator!.session, parentMember: ws.coordinatorMember!, callId: label, spawnKey: '0' });
    const active = planExecution(board, claim.id).active!;
    active.task = `${label} individual task`;
    active.context = `${label} expert brief`;
    const bound = bindAttempt(board, startAttempt(board, claim, ws.root, ws.rootIdentity), `${label}-writer`);
    (board.todos ??= []).push({ ...todoOwner(board, { actorSid: bound.sid!, attempt: bound }), revision: 1,
      updatedAt: 0, list: [{ phase: label, items: [{ itemId: '1', task: `${label} step`, status: 'completed' }] }] });
    closeAttempt(board, bound, 'blocked', `${label} finding`, [`${label} proof`]);
    receiveFeedback(board, { text: `${label} feedback` });
    board.supervision ??= { history: [] };
    board.supervision.current = { id: ws.runEpoch, epoch: ws.runEpoch, at: 0, revision: 1, coordinator: ws.coordinatorMember!,
      reason: 'manual', summary: `${label} progress`, evidence: ['source'], next: 'read' };
    return bound.id;
  }
  let second: WorkspaceStore | undefined;
  try {
    const lease = first.claimCoordinator('old', bind, { preparation: true });
    first.setBaseline(prepareBaseline(root), lease);
    const id = first.mutate(board => {
      board.goalPlan = { text: 'Old goal', revision: 7, conditions: [] };
      return work(board, 'Old');
    }, lease);
    const authority = { mainSid: 'viewer', teamId: lease.goalId, runEpoch: lease.runEpoch };
    const pinned = sharedPanelSource(first, undefined, authority);
    expect(pinned.sample()!.goal).toBe('CraftTeam · Old goal');
    first.releaseCoordinator(lease);
    second = openNamedTeam(root, 'CraftTeam', 'New assignment', 'New team brief');
    const next = second.claimCoordinator('new', bind, { preparation: true });
    expect(second.mutate(board => work(board, 'New'), next)).toBe(id);
    const earlier = pinned.sample()!;
    const later = sharedPanelSource(second, undefined, { ...authority, runEpoch: next.runEpoch }).sample()!;
    expect(earlier.state.text).toContain('历史派工');
    expect(earlier.members).toEqual([]);
    expect(earlier).toMatchObject({ revision: 7 });
    expect(later).toMatchObject({ revision: 8 });
    for (const [sample, label, other] of [[earlier, 'Old', 'New'], [later, 'New', 'Old']] as const) {
      expect(sample.data(0)!.rows.map(row => row.title)).toEqual(['CraftTeam', 'Writer-8']);
      const expert = sample.data(0)!.rows[1]!.detail();
      expect(expert).toContain(`本人任务：${label} individual task`);
      expect(expert).toContain(`本批共享简报：${label} expert brief`);
      expect(expert).toContain(`团队简报：${label} team brief`);
      const all = [0, 1, 2, 3, 4].flatMap(tab => sample.data(tab)!.rows.flatMap(row => row.detail())).join('\n');
      for (const suffix of ['assignment', 'team brief', 'individual task', 'expert brief', 'step', 'finding', 'proof', 'progress', 'feedback']) {
        expect(all).toContain(`${label} ${suffix}`);
        expect(all).not.toContain(`${other} ${suffix}`);
      }
    }
    second.mutate(board => { delete board.dispatchHistory; }, next);
    const legacy = sharedPanelSource(second, undefined, authority).sample()!;
    expect(legacy.goal).toBe('CraftTeam · 旧版未记录本轮目标');
    expect(legacy.data(0)!.rows[1]!.detail().join('\\n')).not.toMatch(/New assignment|New team brief/);
    second.releaseCoordinator(next);
  } finally {
    second?.close();
    first.close();
    rmSync(root, { recursive: true, force: true });
  }
});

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
    const tasks = () => reader.read((board, db) => createSharedPanelData(board, db)(1)!.rows);
    const [ticket, execution, group] = tasks();
    expect([ticket!.group, execution!.group, group!.group]).toEqual(['工单', '实际执行', '小组']);
    expect(execution!.detail()).toContain(`执行编号：${attempt.id}`);
    expect(execution!.ref).toBeUndefined();
    expect(ticket!.key).not.toBe(execution!.key);
    expect(ticket!.links?.()).not.toContainEqual(expect.objectContaining({ key: execution!.key }));
    term.key('2');
    term.key('\r');
    expect(term.screen()).toContain('已完成');
    expect(ticket!.detail()).toContain('工单状态：已完成 · r2');
    expect(ticket!.detail()).toContain('执行引用：未记录');
    expect(term.screen()).not.toContain('原生活动');
    expect(execution!.detail()).toContain('原生任务已接收，尚未确认专家接入。');
    expect(execution!.status).toBe('原生任务已接收');
    expect(reader.view()).toEqual(before);
    writer.mutate(board => bindAttempt(board, attempt, 'private-expert-session'));
    expect(tasks().find(row => row.key === execution!.key)?.detail()).toContain('专家已接入。');
    writer.mutate(board => { board.tickets[0]!.executionIds = [attempt.id]; });
    expect(tasks().find(row => row.key === ticket!.key)?.links?.()).toContainEqual(expect.objectContaining({ tab: 1, key: execution!.key }));
    const members = sharedPanelSource(reader, board => publicOmpTasks(board, [native])).sample()!.data(0)!.rows;
    const expert = members.find(row => row.title === 'ResultExpert');
    expect(expert?.preview?.()).toContainEqual(expect.objectContaining({ text: expect.stringContaining('当前工具 read') }));
    expect(expert?.detail().join('\n')).not.toContain('private-expert-session');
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
  const actor = { goalId, runEpoch, actorSid: attempt.sid! };
  const owner = (board: Board) => todoOwner(board, { actorSid: attempt.sid!, attempt });
  const plan = writer.applyTodo(actor, 'current-plan', { op: 'init', list: [
    { phase: 'Review', items: ['Read actual result'] }, { phase: 'Evidence', items: ['Collect sample'] },
  ] }, owner);
  writer.applyTodo(actor, 'sample', { op: 'done', revision: plan.revision, itemId: plan.list[1]!.items[0]!.itemId }, owner);
  let currentTool = 'read';
  const trackedJob: AsyncJobSnapshot['running'][number] = { id: 'expert-job', agentId: attempt.member, label: 'Read result',
    type: 'task', status: 'running', startTime: Date.now() - 1000 };
  const term = terminal(reader, () => ({ running: [trackedJob], recent: [], delivery: { queued: 0, delivering: false, pendingJobIds: [] } }),
    () => [{ type: 'task', id: 'expert-job', generation: 2, status: 'running', agentId: attempt.member,
      latestDetails: { progress: [{ id: attempt.member, status: 'running', currentTool, toolCount: 1 }] } }]);
  try {
    Object.assign(term.size, { columns: 64, rows: 27 });
    const rows = reader.read((board, db) => createSharedPanelData(board, db, undefined, undefined, undefined, undefined,
      undefined, undefined, {
        teamId: goalId, goal: board.goal, status: 'running',
        coordinator: { member: 'TerminalLead', role: '结果核验负责人', task: '审查实际结果', status: 'running', address: 'agent://TerminalLead' },
        experts: [
          { member: 'ResultExpert', role: '结果核验员', task: '核对新结果', status: 'running', address: 'agent://TerminalLead.ResultExpert' },
          { member: 'Fallback', role: '备用评审员', task: '准备后续验证', status: 'idle' },
        ],
      })(0)!.rows);
    const [lead, live, fallback, past] = rows;
    expect(rows.map(row => row.title)).toEqual(['TerminalLead', 'ResultExpert', 'Fallback', 'ResultExpert']);
    expect(lead!.detail()).toContain('角色：结果核验负责人');
    expect(live!.group).not.toContain('执行历史');
    expect(past!.group).toContain('执行历史');
    expect(live!.preferred).toBe(true);
    expect(live!.subtitle).toBe('核对新结果');
    expect(live!.detail()).toEqual(expect.arrayContaining(['本人任务：核对新结果', '角色：结果核验员', '地址：agent://TerminalLead.ResultExpert']));
    expect(fallback!.detail()).toEqual(expect.arrayContaining(['角色：备用评审员', '联系：未确认可联系']));
    expect(past!.detail().join('\n')).not.toMatch(/agent:\/\/|核对新结果/);
    expect(past!.preview?.()).toContainEqual(expect.objectContaining({ kind: 'completed', text: 'Only the earlier attempt' }));
    expect(live!.preview?.()).toContainEqual(expect.objectContaining({ progress: { done: 1, total: 2 } }));
    term.key('\r');
    expect(term.screen()).toMatch(/Review[\s\S]*Read actual result[\s\S]*Evidence[\s\S]*Collect sample/);
    expect(term.screen()).toContain('当前工具 read');
    expect(term.screen()).not.toContain('Only the earlier attempt');
    currentTool = 'grep';
    term.refresh();
    expect(term.screen()).toContain('当前工具 grep');
    expect(term.screen().split('\n').every(line => Bun.stringWidth(line) <= 64)).toBe(true);
  } finally { term.dispose(); }
}));

test('explicit filtering finds evidence in an oversized historical handoff before opening it', () => fixture(({ writer, reader }) => {
  const summary = 'Original investigation report';
  const lastLine = 'Original evidence ends here';
  const evidence = ['First finding', 'Second finding', '汉字😀\\quoted\n'.repeat(1_800), lastLine];
  const historicalId = writer.mutate((board, db) => {
    const ws = board.workspace!;
    ws.coordinatorMember = 'TerminalLead';
    const claim = beginExecution(board, { name: 'ResultExpert', parentSid: ws.coordinator!.session });
    const attempt = bindAttempt(board, startAttempt(board, claim, ws.root, ws.rootIdentity), 'older');
    const execution = closeAttempt(board, attempt, 'submit', summary, evidence);
    persistExecutionReport(db, board, execution, execution.history.at(-1)!);
    const newer = beginExecution(board, { name: 'InlineExpert', parentSid: ws.coordinator!.session });
    const current = bindAttempt(board, startAttempt(board, newer, ws.root, ws.rootIdentity), 'newer');
    closeAttempt(board, current, 'submit', 'Later inline report', ['Later evidence']);
    return attempt.attemptId;
  });
  const evidenceRows = sharedPanelSource(reader).sample()!.data(4)!.rows;
  const historical = evidenceRows.find(row => row.detail().some(line => line.includes(`尝试编号：${historicalId}`)))!;
  expect(historical.detail()).toContain('以下为交件报告摘要，展开详情查看完整证据。');
  expect(historical.detail()).not.toContain(lastLine);
  expect(historical.expandedDetail?.().slice(1, -1)).toEqual([summary, ...evidence]);

  const term = terminal(reader);
  try {
    term.key('5');
    const unfiltered = term.screen();
    expect(unfiltered).toContain('交件报告 · InlineExpert');
    expect(unfiltered).toContain('交件报告 · ResultExpert');
    expect(unfiltered).not.toContain(lastLine);
    term.key('/');
    term.key('\x1b[200~ENDS HERE\x1b[201~');
    expect(term.screen()).not.toContain('交件报告 · ResultExpert');
    term.key('\r');
    const filtered = term.screen();
    expect(filtered).toContain('1 条');
    expect(filtered).toContain('交件报告 · ResultExpert');
    expect(filtered).toContain('展开详情查看完整交件证据');
    expect(filtered).not.toContain('交件报告 · InlineExpert');
    term.key('\r');
    term.key('\x1b[F');
    expect(term.screen()).toContain(lastLine);
    expect(term.screen()).not.toContain('以下为交件报告摘要');
  } finally { term.dispose(); }

  const retiring = openWorkspaceStore(writer.view().workspace!.root, writer.view().workspace!.goalId);
  const retiredRows = (() => {
    try { return sharedPanelSource(retiring).sample()!.data(4)!.rows; }
    finally { retiring.close(); }
  })();
  const retained = retiredRows.find(row => row.detail().some(line => line.includes(`尝试编号：${historicalId}`)))!;
  expect(retained.expandedDetail?.()).toEqual(expect.arrayContaining([
    '交件报告原文不可用，以下为保留的摘要。',
    '可在 board 找到对应的 reportDetail，再交给 board_query 读取保留的原文。',
  ]));
}));

test('a scoped goal revision distinguishes a stale named expert from an unaffected temporary attempt', () => fixture(({ writer, reader }) => {
  writer.mutate(board => {
    const ws = board.workspace!;
    ws.coordinatorMember = 'TerminalLead';
    board.projectGoal = 'Check the project inputs';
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
  const data = sharedPanelSource(reader).sample()!.data;
  const goal = data(4)!.rows.find(row => row.title === '当前目标');
  expect(goal?.preview?.()).toContainEqual(expect.objectContaining({ text: 'Alice：Review the new edge case' }));
  expect(goal?.detail()).toEqual(expect.arrayContaining(['目标来源：用户反馈 #2',
    '条件 cases r3 · Alice：Review the new edge case', '条件 source r1 · 全体成员：Read the fixture']));
  expect(goal?.detail()).toContain('本轮派工：Show collaboration as read-only evidence');
  expect(goal?.detail()).toContain('本轮简报：Check the project inputs');
  const actual = data(1)!.rows.filter(row => row.group === '实际执行');
  const alice = actual.find(row => row.title === 'Alice');
  const bob = actual.find(row => row.title === 'Bob');
  expect(alice?.status).toBe('已过期');
  expect(alice?.detail()).toEqual(expect.arrayContaining(['来源：OMP 角色 · Reviewer · 用户配置',
    '执行目标：r2', '条件版本：source r1、cases r2', '此记录不适用于当前目标条件。']));
  expect(bob?.detail()).toEqual(expect.arrayContaining(['来源：临时专家', '条件版本：source r1']));
  expect(bob?.detail().join('\n')).not.toMatch(/不适用于当前目标条件|Reviewer|cases r2/);
}));

test('goal completion, pending disk work and a reported Git blocker can coexist without Git verification', () => fixture(({ writer, reader, start }) => {
  writer.mutate(board => {
    board.workspace!.coordinatorMember = 'TerminalLead';
    board.goalPlan = { text: 'Current revised goal', revision: 2, conditions: [] };
    board.goalCompletions = [{ revision: 2, completedAt: 1 }];
  });
  const read = () => reader.read((board, db) => createSharedPanelData(board, db, start));
  expect(read()(4)!.rows.find(row => row.title === '当前目标')?.detail()).toContain('目标状态：已完成');
  expect(read()(3)!.rows.find(row => row.title === 'Git 交付')?.status).toBe('未报告');
  writer.mutate((board, db) => {
    const ws = board.workspace!;
    archivedReport(board, 'manual', { summary: 'Native shell unavailable', evidence: ['Host did not enable bash'], next: 'Inform the user', git: { state: 'blocked' } }, 2);
    archivedReport(board, 'interval', { summary: 'No more expert jobs', evidence: [], next: 'Wait for user feedback' }, 3);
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
  expect(view(4)!.rows.find(row => row.title === '当前目标')?.status).toBe('已完成');
  const delivery = view(3)!.rows;
  const gitReport = delivery.find(row => row.title === 'Git 交付');
  const pending = delivery.find(row => row.title === '未结算的工作树操作');
  expect(gitReport?.status).toBe('报告受阻');
  expect(gitReport?.detail()).toContain('Host did not enable bash');
  expect(gitReport?.detail().join('\n')).toContain('Conductor 未独立核验 Git');
  expect(pending?.detail()).toContain('result.txt · 替换 · 结果未知');
  expect(pending?.detail().join('\n')).not.toMatch(/parent-identity|not-displayed|private-proof/);
  writer.mutate(board => { board.goalPlan = { text: 'New directions', revision: 3, conditions: [] }; });
  const revised = read();
  expect(revised(4)!.rows.find(row => row.title === '当前目标')?.status).toBe('未标记完成');
  expect(revised(3)!.rows.find(row => row.title === 'Git 交付')?.detail()).toContain('这份报告对应较早的目标版本。');
}));

test('disk receipt proof is shown separately from snapshot checks and an external move', () => fixture(({ writer, reader }) => {
  writer.mutate((board, db) => {
    const ws = board.workspace!;
    const claim = beginExecution(board, { name: 'Author', parentSid: ws.coordinator!.session });
    const author = bindAttempt(board, startAttempt(board, claim, ws.root, ws.rootIdentity), 'published-attempt');
    closeAttempt(board, author, 'submit', 'Published the result', ['Reviewed the result file.']);
    const successor = beginExecution(board, { name: 'Author', parentSid: ws.coordinator!.session });
    bindAttempt(board, startAttempt(board, successor, ws.root, ws.rootIdentity), 'same-name-new-attempt');
    const file = { path: 'result.txt', before: null, after: { path: 'result.txt', mode: 0o100644, size: 1, object: 'opaque-hash', fileId: '1' } };
    const fragments: SealedBatch['fragments'] = [{ id: 'landed-fragment', revision: 1, callId: 'save',
      attemptId: author.attemptId!, ticketId: author.id, member: author.member, specRev: 1, seq: 1, status: 'eligible',
      files: [file, { path: 'net-unchanged.txt', before: null, after: { ...file.after, path: 'net-unchanged.txt', fileId: '2' } }],
      prerequisites: [],
    }];
    const disk = { index: 0, operation: 'replace' as const, path: file.path, parentPath: '', parentIdentity: 'parent', beforeIdentity: null,
      afterIdentity: 'file', beforeFingerprint: 'before', afterFingerprint: 'after', temporary: null, movePeer: null,
      mechanism: ntfsProtection.replace, volumeSerial: 'volume' };
    const checks = [{ name: 'suite', outcome: 'passed' as const, definitionDigest: 'bound', candidateTree: 'checked-tree' }];
    const prior = ws.head!;
    const batch: SealedBatch = { batchId: 'landed', sourceGroup: author.group, previousRev: prior, baseRev: prior,
      treeRef: 'landed-tree', sharedRev: 'landed-tree', realRev: 'landed-tree', paths: [file.path], files: [file], fragments,
      attemptIds: [author.attemptId!], checks, outcome: 'ready', producerAttemptId: author.attemptId!, ticketId: author.id, ticketVersion: 1, receiptKey: 'landed-key' };
    board.sealedBatches = [batch];
    board.publications = [{ batchId: batch.batchId, publishedRev: 'landed-tree', treeRef: 'landed-tree', previousRev: prior,
      sourceGroup: author.group, paths: batch.paths, attemptIds: batch.attemptIds, files: batch.files, fragments, diskReceipts: [disk] }];
    const journal: PublicationPlan = { kind: 'handoff', id: batch.batchId, intent: { goalId: ws.goalId, runEpoch: ws.runEpoch,
      actorSid: 'fixture', attemptId: author.attemptId!, kind: 'contribution', opKey: 'landed-key', expectedRevision: ws.goalRev }, sourceGroup: author.group,
      executor: { pid: 1, providerInstance: 'fixture' }, expectedMain: prior, workRev: 1, checkpointId: 'checkpoint', durableSeq: 1,
      fenceToken: 'private', attemptIds: batch.attemptIds, selected: [], nextTree: [], treeRef: 'landed-tree', remaining: [], checks, git: null,
      items: [{ ...disk, beforeIdentity: 'previous' }], receipts: [], state: 'prepared' };
    preparePublication(board, db, journal);
    savePublicationPlan(board, db, { ...journal, receipts: [disk], verified: true, state: 'published' });
    appendRealInput(db, board, { previousRev: prior, revision: 'landed-tree', writebackId: batch.batchId, files: [file] });
    ws.realRev = 'landed-tree';
    appendRealInput(db, board, { previousRev: ws.realRev, revision: 'external-tree', files: [
      { path: 'from.txt', before: { ...file.after, path: 'from.txt' }, after: { ...file.after, path: 'to.txt' } },
    ] });
    ws.realRev = 'external-tree';
  });
  const source = sharedPanelSource(reader);
  const data = source.sample()!.data;
  const changes = data(2)!.rows;
  const external = (rows: typeof changes) => rows.filter(item => item.status === '外部变更').map(item => item.detail());
  const moved = ['路径：from.txt、to.txt', '真实工作树版本：landed-tree → external-tree'];
  const delivery = data(3)!.rows;
  const batch = delivery.find(item => item.title === '交件批次 · result.txt' && item.group === '交件批次');
  const fileChange = changes.find(item => item.title === 'result.txt');
  expect(fileChange?.preview?.()).toContainEqual(expect.objectContaining({ text: 'result.txt', kind: 'file', meta: '已落盘' }));
  expect(fileChange?.links?.()).toContainEqual(expect.objectContaining({ tab: 3, key: batch?.key }));
  expect(batch?.detail()).toContain('已核实落盘回执：1 份');
  const [live, historical] = data(0)!.rows.filter(item => item.title === 'Author');
  expect(live?.preview?.().filter(item => item.kind === 'file')).toEqual([]);
  expect(historical?.preview?.().filter(item => item.kind === 'file')).toEqual([
    expect.objectContaining({ text: 'result.txt', meta: '已落盘' }),
  ]);
  expect(external(changes)).toEqual([moved]);
  expect(delivery.find(item => item.group === '检查证据' && item.links?.().some(link => link.key === batch?.key))?.detail())
    .toContain('suite：已通过 · 已检查快照 checked-tree');
  expect(delivery.find(item => item.title === 'Git 交付')?.status).toBe('未报告');

  writer.mutate((board, db) => {
    appendRealInput(db, board, { previousRev: 'external-tree', revision: 'next-external-tree', files: [
      { path: 'to.txt', before: { path: 'to.txt', mode: 0o100644, size: 1, object: 'opaque-hash', fileId: '1' }, after: null },
    ] });
    board.workspace!.realRev = 'next-external-tree';
  });
  const updated = source.sample()!.data;
  expect(external(updated(2)!.rows)).toEqual([['路径：to.txt', '真实工作树版本：external-tree → next-external-tree'], moved]);
  expect(external(changes)).toEqual([moved]);
}));

test('selected team shows saved but unmerged branch revisions and their own conflict evidence', () => fixture(({ writer, reader }) => {
  writer.mutate((board, db) => {
    const ws = board.workspace!;
    ws.coordinatorMember = 'TerminalLead';
    const attempt = beginExecution(board, { name: 'RetryWork', member: 'TerminalLead.RetryWork-98', parentSid: ws.coordinator!.session });
    const branch = ledgerTransaction(board, db, attempt.group);
    const from = branch.group.head;
    branch.group.head = 'saved-branch-tip';
    branch.group.pushedHead = 'previously-merged-tip';
    branch.state.branchConflict = { base: from, source: branch.group.head, main: ws.head!, conflicts: [{
      scope: 'draft', kind: 'overlap', reason: 'Retained edits disagree', path: 'result.txt', paths: ['result.txt'],
      base: null, ours: null, theirs: null,
    }] };
    writeState(branch);
    db.exec(`CREATE TABLE workspace_branch_operations (
      goal_id TEXT NOT NULL, group_id TEXT NOT NULL, kind TEXT NOT NULL, op_key TEXT NOT NULL,
      input TEXT NOT NULL, result TEXT NOT NULL, accepted_range TEXT,
      PRIMARY KEY(goal_id,group_id,kind,op_key)
    ) WITHOUT ROWID`);
    db.run('INSERT INTO workspace_branch_operations VALUES (?,?,?,?,?,?,?)', [
      ws.goalId, attempt.group, 'save', 'save-result', '{}',
      JSON.stringify({ state: 'saved', head: branch.group.head, commitId: branch.group.head, paths: ['result.txt'] }), null,
    ]);
  });
  const pages = sharedPanelSource(reader).sample()!.data;
  const branch = pages(2)!.rows.find(row => row.title === '虚拟分支 · DefaultBranch');
  expect(branch?.detail()).toEqual(expect.arrayContaining([
    '已保存分支版本：saved-branch-tip', '已合入主线的分支版本：previously-merged-tip',
  ]));
  expect(branch?.detail().join('\n')).not.toContain('已同步');
  const conflict = pages(2)!.rows.find(row => row.title === '分支冲突 · result.txt');
  expect(conflict?.detail()).toEqual(expect.arrayContaining(['Retained edits disagree', '涉及范围：保留的草稿']));
  expect(conflict?.links?.()).toContainEqual(expect.objectContaining({ key: branch?.key }));
  const expert = pages(0)!.rows.find(row => row.title === 'RetryWork-98');
  expect(expert?.preview?.()).toContainEqual(expect.objectContaining({ text: 'result.txt', kind: 'file', meta: '已保存（虚拟）' }));
  expect(expert?.links?.()).toContainEqual(expect.objectContaining({ key: branch?.key }));
  expect(pages(1)!.rows.find(row => row.title === 'RetryWork-98')?.detail()).toContain('负责人：RetryWork-98');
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
  const evidence = data(3)!.rows;
  const share = evidence.find(item => item.title === '交件批次 · virtual.txt');
  const onlyVirtual = data(2)!.rows.find(item => item.title === 'virtual.txt');
  expect(onlyVirtual?.preview?.()).toContainEqual(expect.objectContaining({ kind: 'file', meta: '历史虚拟共享' }));
  expect(share?.detail()).toContain('虚拟版本：virtual-tree');
  expect(share?.detail().join('\n')).not.toContain('已核实落盘回执');
  expect(share?.preview?.()[0]?.text).toBe('最终交件');
  expect(evidence.find(item => item.title === 'old-suite')?.status).toBe('仅有历史证据');
  expect(evidence.find(item => item.title === 'new-suite')?.status).toBe('未记录证据');
  const shipcheck = evidence.find(item => item.title === 'shipcheck');
  expect(shipcheck?.status).toBe('缺少检查定义');
  expect(shipcheck?.detail()).toContain('检查范围：最终交付输入');
}));

test('a historical conflict is visible without implying a decision or completed synchronization', () => fixture(({ writer, reader }) => {
  writer.mutate((board, db) => {
    const group = createPlanGroup(board, 'Backend');
    const baseRev = group.head;
    const targetRev = 'new-worktree-revision';
    board.workspace!.head = targetRev;
    const input = { groupId: group.groupId, baseRev, targetRev, workRev: group.workRev };
    const base = { path: '.env', object: 'base', fileId: 'file', mode: 0o100644, size: 6 };
    // Import retained events in their on-disk schema without calling retired collaboration writers.
    db.exec(`CREATE TABLE workspace_collab_events (
      seq INTEGER PRIMARY KEY, goal_id TEXT NOT NULL, event_id TEXT NOT NULL, group_id TEXT NOT NULL,
      ticket_id TEXT NOT NULL, origin INTEGER NOT NULL, kind TEXT NOT NULL, dispute_id TEXT,
      actor_id TEXT, call_id TEXT, payload TEXT NOT NULL,
      UNIQUE(goal_id,event_id,group_id,ticket_id)
    );`);
    const notices: Omit<ChangeNotice, 'seq' | 'eventId'>[] = [
      { ...input, kind: 'conflict', paths: [base.path], summary: 'Two edits touch the same bytes',
        conflict: { ...input, operation: 'sync', kind: 'overlap', paths: [base.path], reason: 'Two edits touch the same bytes',
          baseRef: base, oursRef: { ...base, object: 'ours', revision: 'local-edit' },
          theirsRef: { ...base, object: 'other', revision: targetRev },
          coordinates: [{ ours: { start: 1, end: 3, outputStart: 1, outputEnd: 4 } }], contributors: [] } },
      { ...input, kind: 'pending', paths: [], summary: 'Waiting for the write window' },
    ];
    for (const notice of notices) {
      db.run(`INSERT INTO workspace_collab_events(goal_id,event_id,group_id,ticket_id,origin,kind,payload)
        VALUES (?,?,?,'',1,?,?)`, [board.workspace!.goalId, notice.kind, group.groupId, notice.kind, JSON.stringify(notice)]);
    }
  });
  const before = reader.view();
  const data = reader.read((board, db) => createSharedPanelData(board, db));
  const change = data(2)!.rows.find(item => item.status === '冲突');
  expect(change?.title).toBe('.env');
  expect(change?.detail()).toContain('路径：.env');
  expect(change?.detail()).toContain('本地字节范围：[1, 3) → [1, 4)');
  expect(change?.detail().join('\n')).toContain('同步冲突 · 编辑范围重叠：Two edits touch the same bytes');
  const group = data(1)!.rows.find(row => row.group === '小组');
  expect(group?.status).toBe('待同步');
  expect(group?.detail()).toContain('Waiting for the write window');
  expect(change?.links?.()).toContainEqual(expect.objectContaining({ tab: 1, key: group?.key }));
  expect(data(4)!.rows.some(row => row.group === '协调者汇报')).toBe(false);
  expect(reader.view()).toEqual(before);
}));

test('report history separates advice from user instructions and is read-only', () => fixture(({ writer, reader }) => {
  writer.mutate(board => {
    board.workspace!.coordinatorMember = 'TerminalLead';
    const first = archivedReport(board, 'manual', { summary: 'Earlier report', evidence: [], next: 'Continue work' }, 1);
    archivedReport(board, 'manual', { summary: 'Latest report', evidence: [], next: 'Verify output' }, 2);
    first.feedback = [{ source: 'main', at: 3, decision: 'adjust', summary: 'Consider switching approaches', evidence: ['Advice context'] }];
    receiveFeedback(board, { text: 'Do not edit the fixtures.' });
  });
  const before = reader.view();
  const term = terminal(reader);
  try {
    term.key('5');
    expect(term.screen()).toContain('报告 #2');
    expect(term.screen()).toContain('用户要求 #1');
    expect(term.screen()).not.toContain('Consider switching approaches');
    term.key('\x1b[B');
    expect(term.screen()).toContain('报告 #1');
    expect(term.screen()).toContain('主会话建议（不阻塞）');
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
  const report = data(4)!.rows.find(row => row.title === '报告 #4');
  expect(report?.status).toBe('历史记录');
  expect(report?.detail().join('\n')).toContain('主会话建议（不阻塞）');
  expect(report?.detail()).toContain('Review old inputs');
  expect(report?.detail()).toContain('旧版报告状态：主会话建议（不阻塞）');
  expect(data(3)!.rows.find(row => row.title === 'Git 交付')?.status).toBe('未报告');
}));

test('the open panel shows startup guidance until this exact Main is bound and hides evidence when replaced', () => fixture(({ writer, reader }) => {
  writer.mutate(board => {
    board.hostMainSid = 'original-main';
    board.tickets.push({ id: 'private-ticket', name: 'PrivateTicket', title: 'Original Main evidence', brief: 'Do not expose to a foreign Main.', depends: [] });
  });
  const original = sharedPanelSource(reader, undefined, { mainSid: 'original-main', reportIssueAvailable: false });
  const successor = sharedPanelSource(reader, undefined, { mainSid: 'successor-main', reportIssueAvailable: false });
  expect(original.sample()!.data(1)!.rows[0]!.title).toContain('Original Main evidence');
  const startup = successor.sample()!.data(0)!.rows[0]!;
  expect(startup.title).toBe('主会话尚未绑定');
  expect(startup.detail().join(' ')).toContain('不要接管正在运行的团队');
  expect(successor.sample()).toBeUndefined();

  writer.mutate(board => { board.hostMainSid = 'successor-main'; });
  expect(original.sample()!.data(1)!.rows).toEqual([]);
  const bound = successor.sample()!;
  expect(bound.data(1)!.rows[0]!.title).toContain('Original Main evidence');
  expect(bound.data(4)!.rows.find(row => row.title === '本地诊断')?.detail()).toContain('本地证据：.omp/conductor/state.db');
}));

test('routed experts and non-interactive Main cannot even read the panel store', async () => {
  const commands = new Map<string, Parameters<ExtensionAPI['registerCommand']>[1]>();
  registerSharedPanel({ registerCommand: (name, command) => { commands.set(name, command); } },
    () => { throw new Error('Unexpected store access'); }, {
      teams() { throw new Error('Unexpected project overview access'); },
    });
  const handler = commands.get('team')!.handler;
  for (const ctx of [
    { agent: { kind: 'sub', depth: 1 }, hasUI: true, mode: 'tui' },
    { agent: { kind: 'main', depth: 0 }, hasUI: false, mode: 'rpc' },
    { agent: { kind: 'main', depth: 0 }, hasUI: true, mode: 'rpc' },
  ]) await handler('', ctx as ExtensionCommandContext);
});
