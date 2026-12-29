import { strict as assert } from 'node:assert';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isolateDaemonForSmokeTest } from '@oh-my-pi/pi-coding-agent/daemon/client';
import { call, edit, read, terminal, x, type Driver, type Fixture, type Json } from './p0-driver.ts';
import {
  arrived, assertFiles, board, dispatch, execution, finished, group, handoff, launch, marked, native, object, project, prompt,
  publication, rejected, reportOnly, result, rows, run, scripted, sessionEnd, snapshot, string, ticket, unchangedGit, wait, workspaceProvider,
} from './p1-live-driver.ts';

export async function panelNavigation(f: Fixture) {
  const config = join(f.profile, 'config.yml');
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), dev: { autoqa: false } }));
  const before = f.gitState('pty-before');
  // Interactive OMP can leave a daemon alive with the fixture's native DLL mapped.
  // Use OMP's own isolated smoke lifecycle, never the user's per-user daemon.
  const stopDaemon = await isolateDaemonForSmokeTest();
  f.env.OMP_DAEMON_DIR = process.env.OMP_DAEMON_DIR!;
  const abandonInPanel = Promise.withResolvers<void>();
  const appendInPanel = Promise.withResolvers<void>();
  const publishInPanel = Promise.withResolvers<void>();
  const panelClosed = Promise.withResolvers<void>();
  const sealAfterPanel = Promise.withResolvers<void>();
  const coordinatorName = 'TerminalNavigator';
  const expertName = 'PublishTerminalPatch';
  const ticketTitle = 'Publish terminal draft';
  const waitingForCoordinator = `Waiting for background job ${coordinatorName}`;
  const boardScope = { groupId: 'TerminalFlow' };
  const planDetail = { action: 'plan', detailPath: ['plan', 'list'] };
  const finalStep = 'Record the appended terminal result';
  const d: Driver = scripted(f, {
    async *Main() {
      const startup = yield* snapshot(f, board('pty-main-unbound'));
      assert.equal(startup.state, 'main_unbound');
      assert.equal(startup.stage, 'awaiting_goal_launch');
      yield* native(launch(coordinatorName, 'Observe an active expert publishing through the narrow, read-only team panel.'));
      await arrived(d, 'terminal-report');
      const recovery = yield* snapshot(f, call('board_query', { action: 'recovery', ...boardScope }, 'pty-main-recovery'));
      assert.equal(recovery.state, 'owner_active');
      assert.equal(object(recovery.owner).state, 'active');
      assert(rows(recovery.branches).some(branch => branch.groupId === boardScope.groupId && branch.checkpointId));
      assert(string(recovery.nextStep).includes('recheck'));
      const diagnostics = yield* snapshot(f, call('board_query', { action: 'diagnostics', ...boardScope }, 'pty-main-diagnostics'));
      assert.equal(diagnostics.state, 'local_diagnostics');
      assert.equal(diagnostics.runEpoch, recovery.runEpoch);
      assert.equal(object(diagnostics.evidence).path, '.omp/conductor/state.db');
      assert.deepEqual(object(diagnostics.reportIssue), { available: false, sent: false,
        message: 'report_issue is unavailable in this session. No report was sent.' });
      const issued = result(d, 'terminal-report');
      const reportId = object(issued.report).id;
      const advice = yield* snapshot(f, call('supervise', { action: 'feedback', goalId: issued.goalId, reportId, decision: 'adjust',
        summary: 'Consider checking the draft before publication.', evidence: ['The expert is still working.'] }, 'terminal-advice'));
      assert.equal(object(advice.report).id, reportId);
      assert(rows(object(advice.report).feedback).some(item => item.source === 'main' && item.decision === 'adjust'));
      yield* snapshot(f, board('pty-live-author-before-panel', boardScope));
      yield sessionEnd;
      yield* snapshot(f, board('pty-editor-still-accepts-tools', boardScope));
      const handoff = result(d, 'terminal-worktree-batch');
      const recorded = yield* snapshot(f, call('board_query', { action: 'receipt', attemptId: handoff.attemptId,
        key: 'terminal-worktree-batch' }, 'pty-bound-main-attempt-receipt'));
      assert.equal(object(object(recorded.receipt).result).batchId, handoff.batchId);
    },
    async *Coordinator() {
      yield* run(project('create', { text: prompt, source: 'startup' }));
      yield* snapshot(f, call('team_todo', { op: 'init', list: [
        { phase: 'Planning', items: ['Observe expert activity'] },
        { phase: 'Long review', items: [...Array.from({ length: 145 }, (_, i) =>
          `Review item ${i + 1}. ${'Compare the recorded result and the observed task activity. '.repeat(3)}`),
          'Read the original final step'] },
      ] }, 'terminal-lead-plan'));
      const first = yield* snapshot(f, call('board_query', planDetail, 'terminal-first-plan-page'));
      assert.equal(first.format, 'json');
      const next = object(first.next);
      yield* run(group(boardScope.groupId, { memberNames: [expertName] }));
      yield* native(dispatch('terminal-dispatch', [{ actor: 'A', name: expertName, task: 'Publish the selected terminal patch.' }]));
      await arrived(d, 'terminal-read');
      const admitted = execution(yield* snapshot(f, board('terminal-admitted-attempt', boardScope)), expertName);
      const executionId = string(admitted.executionId);
      const attemptId = string(object(admitted.active).attemptId);
      const record = yield* run(ticket('A', expertName, boardScope.groupId, { title: ticketTitle, executionIds: [executionId] }));
      const registered = yield* snapshot(f, call('ticket', {
        action: 'status', id: record.id, expectedRecordRev: object(record.ticket).recordRev, status: 'completed',
      }, 'terminal-ticket-record'));
      assert.equal(object(registered.ticket).recordStatus, 'completed');
      yield* snapshot(f, call('supervise', { action: 'report', summary: 'The terminal expert is admitted.',
        next: 'Continue the panel checks.', evidence: ['The active execution is independent of the completed record.'],
        git: { state: 'blocked' } }, 'terminal-report'));
      workspaceProvider(f, 'pty-provider');
      await appendInPanel.promise;
      const appended = yield* snapshot(f, call('team_todo', { op: 'append', revision: 1, phase: 'Long review', items: [finalStep] },
        'terminal-lead-append'));
      assert.equal(object(appended.plan).revision, 2);
      rejected(yield call('board_query', { ...planDetail, ...next }, 'terminal-stale-plan-page'), /Board detail changed/);
      await arrived(d, 'terminal-worktree-batch');
      const completion = yield* snapshot(f, project('complete', { revision: 1 }, 'terminal-goal-complete'));
      assert.equal(object(completion.completion).revision, 1);
      const stable = yield* snapshot(f, board('pty-before-reopen', boardScope));
      assert.equal(execution(stable, expertName).status, 'running');
      assert.equal(object(execution(stable, expertName).active).attemptId, attemptId);
      assert(rows(stable.tickets).some(row => row.id === record.id && row.recordStatus === 'completed'));
      assert(rows(stable.ompTasks).some(task => task.executionId === executionId && task.status === 'running'));
      const todo = yield* snapshot(f, call('team_todo', { op: 'view', ...boardScope }, 'pty-team-todo'));
      assert(rows(todo.plans).some(plan => plan.executionId === executionId && plan.revision === 4 && plan.historical === false));
      await panelClosed.promise;
      const after = yield* snapshot(f, board('pty-after-reopen', boardScope));
      for (const key of ['completion', 'tickets', 'executions', 'plans', 'handoffs', 'reportedGit']) {
        assert.deepEqual(after[key], stable[key], `Panel navigation modified ${key}`);
      }
      sealAfterPanel.resolve();
      await finished(d, 'A');
      yield* native(wait('terminal-author-exit'));
    },
    async *A() {
      const created = yield* snapshot(f, call('team_todo', { op: 'init', list: [{ phase: 'Draft',
        items: ['Original draft route', 'Optional review route'] }] }, 'terminal-author-plan'));
      const [active, pending] = rows(rows(object(created.plan).list)[0]!.items);
      yield* run(call('team_todo', { op: 'start', revision: 1, itemId: active!.itemId }, 'terminal-author-start'));
      yield* native(marked(read(x), 'terminal-read'));
      await abandonInPanel.promise;
      yield* run(call('team_todo', { op: 'abandon', revision: 2, itemId: pending!.itemId }, 'terminal-abandoned-pending'));
      const allAbandoned = yield* snapshot(f, call('team_todo', { op: 'abandon', revision: 3, itemId: active!.itemId },
        'terminal-abandoned-active'));
      assert(rows(rows(object(allAbandoned.plan).list)[0]!.items).every(item => item.status === 'abandoned'));
      await publishInPanel.promise;
      yield* native(marked(edit(x, 'request=old', 'request=interactive'), 'terminal-draft'));
      publication(yield* snapshot(f, handoff('terminal-worktree-batch', 'ready', { paths: [x] })), [x]);
      await sealAfterPanel.promise;
      reportOnly(yield* snapshot(f, handoff('terminal-submit-after-navigation', 'submit')));
    },
  });
  try {
    let observedGit: Json;
    await terminal(d, prompt, false, async (send, painted) => {
      const capture = async (label: string, text: string, afterInput = true) => {
        await painted(label, text, afterInput);
        f.evidence.note('pty-rendered', { label, text });
        appendFileSync(join(f.evidence.dir, 'terminal-observed.txt'), `${label}: ${text}\n`);
      };
      await capture('initial main prompt complete before production', 'P0 finished Main', false);
      await capture('native coordinator is in a background job', waitingForCoordinator, false);
      await capture('startup card before the native claim', 'Main 尚未绑定', false);
      await capture('bound diagnostic card explains that no report was sent', 'report_issue 不可用 · 没有上报', false);
      await capture('Main recovery query paints the active-owner result card', '所有者仍活跃', false);
      await capture('Main recovery card identifies the owner as active', '协调者：仍活跃', false);
      await capture('Main recommendation is recorded as nonblocking advice', 'Main 建议（不阻塞）', false);
      await capture('scoped board header', '团队看板', false);
      await capture('active ticket in compact summary', '执行中', false);
      await capture('ticket title in compact summary', ticketTitle, false);
      assert(!d.completed.has('A') && !d.get('terminal-draft'));
      assertFiles(f, 'pty-real-before-live-publication', f.cwd, { [x]: 'request=old\nresponse=old\n' });
      send('/team\r');
      await capture('narrow team command opens members', '筛选成员');
      await capture('OMP still observes a live background job', '本会话活跃作业');
      await capture('member list contains the assigned expert', expertName);
      send('5');
      await capture('records view includes recent reports', '筛选记录');
      send('/本地诊断\r');
      await capture('records include local diagnostics', '本地诊断');
      send('\r');
      await capture('diagnostics identify the actual local database', 'Local evidence: .omp/conductor/state.db');
      await capture('diagnostics remain readable without report_issue', 'report_issue is unavailable in this session. No report was sent.');
      send('2');
      await capture('tasks include actual executions', '实际执行');
      await capture('group fixture preserves its chosen case', boardScope.groupId);
      send('/Disposable publication fixture\r\r');
      await capture('group detail content', 'Disposable publication fixture');
      send('l');
      await capture('group links picker', '关联项');
      send('\r');
      await capture('actual expert work is still running', 'Execution status: running');
      await capture('expert admission is independently confirmed', 'Expert admission confirmed');
      send('1');
      await capture('Members shows the expert separately', '筛选成员');
      send('\r');
      const activeExecution = execution(result(d, 'pty-live-author-before-panel'), expertName);
      await capture('default selection is the live attempt', `Execution: ${string(activeExecution.executionId)}`);
      await capture('member uses the chosen expert name', `Member: ${coordinatorName}.${expertName}`);
      await capture('expert plan shows its recorded step', 'Original draft route');
      await capture('Main sees the assigned expert’s OMP task in the panel', 'OMP activity: running');
      abandonInPanel.resolve();
      await arrived(d, 'terminal-abandoned-active');
      await capture('open member details refresh after plan-only activity', '执行计划 r4');
      await capture('active planned step was directly abandoned', 'Original draft route');
      await capture('pending planned step was directly abandoned', 'Optional review route');
      send('2');
      await capture('business and execution records are in tasks', '筛选任务');
      send('/Ticket only\r');
      await capture('empty filter has a recovery hint', '没有匹配项');
      send('/\x15Record status:\r\r');
      await capture('business status is distinct from execution', 'Record status: completed');
      await capture('ticket links the independently running execution', 'Execution references:');
      await capture('ticket does not claim native activity', 'This record does not establish native activity');
      send('1');
      await capture('returns to members after inspecting the ticket', '筛选成员');
      await capture('member page is available again', expertName);
      send('\x1b[H\r');
      await capture('coordinator has a separate long plan', 'Observe expert activity');
      send('\x1b[F');
      await capture('End reaches the original final plan step', 'Read the original final step');
      send('\x1b[H');
      await capture('Home returns to the start of the long plan', 'Observe expert activity');
      appendInPanel.resolve();
      await arrived(d, 'terminal-lead-append');
      await capture('open panel refreshes the coordinator plan revision', '执行计划 r2');
      send('\x1b[F');
      await capture('new last step remains reachable', finalStep);
      send('3');
      await capture('changes opens before the expert writes', '筛选变更');
      await capture('no publication in initial Changes', '暂无变更记录');
      publishInPanel.resolve();
      await arrived(d, 'terminal-worktree-batch');
      await capture('open panel refreshes after the real handoff', '已落盘');
      await capture('changes identify the actual file', x);
      assertFiles(f, 'pty-real-after-handoff-with-open-panel', f.cwd, { [x]: 'request=interactive\nresponse=old\n' });
      assert(!d.completed.has('A'), 'ready must not stop the author');
      send('4/Verified disk receipts:\r\r');
      await capture('worktree handoff identifies its revision', 'Worktree revision:');
      await capture('handoff shows its verified physical receipt', 'Verified disk receipts: 1');
      assert.equal(result(d, 'terminal-worktree-batch').sealed, false);
      await arrived(d, 'terminal-goal-complete');
      send('/\x15Git 交付\r\r');
      await capture('delivery displays the coordinator report, not a Git result inferred from handoff', 'Coordinator reports: blocked');
      await capture('the Git report is not independently verified', 'Conductor does not independently verify');
      send('5/\x15\r');
      await capture('reports are separate from delivery', '筛选记录');
      await capture('supervision reports are visible', '报告 #');
      send('/当前目标\r\r');
      await capture('goal completion remains visible while delivery is blocked', 'Goal status: Complete');
      send('1');
      await capture('return to unfiltered member list', '筛选成员');
      send('\x1b');
      await capture('Escape returns to the live background job view', waitingForCoordinator);
      await arrived(d, 'pty-before-reopen');
      await arrived(d, 'pty-team-todo');
      send('/hub\r');
      await capture('agent activity opens with the coordinator waiting', 'Activity');
      send('\r');
      await capture('detached coordinator transcript renders the to-do card', '团队待办');
      await capture('detached result identifies the expert plan', expertName);
      await capture('detached result shows the new plan revision', 'r4');
      send('\x13');
      await capture('closing the transcript returns to the running session', waitingForCoordinator);
      observedGit = unchangedGit(f, 'immediately-before-team-reopen', before);
      assert(!d.completed.has('A') && !d.completed.has('Coordinator'));
      send('/reconcile status\r');
      await capture('Main reads recovery status while the owner is live', 'Workspace recovery status');
      await capture('recovery summary explains the blocker without a raw epoch dump', '阻塞：');
      send('/reconcile\r');
      await capture('Main receives reconciliation refusal while the owner is live', 'Reconciliation:');
      await capture('recovery is blocked by the live owner', 'previous coordinator may still be active.');
      assert(!d.completed.has('A') && !d.completed.has('Coordinator'));
      assert.deepEqual(f.gitState('immediately-after-live-reconcile-status'), observedGit);
      send('/team\r');
      await capture('a second /team opens a new member list', '筛选成员');
      send('3');
      await capture('reopened Changes retains the live batch', '已落盘');
      send('4/Verified disk receipts:\r\r');
      await capture('reopened batch retains its real revision', 'Worktree revision:');
      send('\x1b[27u\x1b[27u\x1b[27u');
      await capture('reopened panel closes without stopping the active expert', waitingForCoordinator);
      assert(!d.completed.has('A'));
      panelClosed.resolve();
      await arrived(d, 'pty-after-reopen');
      await arrived(d, 'terminal-submit-after-navigation');
      await capture('editor repaints after the active team drains', '╰─');
      d.reopen('Main');
      send(`${prompt} Read the board after reopening and closing the panel.\r`);
      await arrived(d, 'pty-bound-main-attempt-receipt');
      await capture('editor accepts a fresh prompt after leaving the panel', 'P0 finished Main');
      send('/team\r');
      await capture('panel still opens after the expert hands off', '筛选成员');
      send('/Historical attempt\r\r');
      await capture('previously active attempt is now historical', 'Historical attempt; not live');
      await capture('historical plan keeps its own final revision', '历史计划 r4');
      send('\x1b[F');
      await capture('historical handoff evidence remains independent of the abandoned plan', 'Outcome: submit');
      send('\x1b[27u\x1b[27u\x1b[27u');
      // The editor status bar repaints after the overlay closes, even if its frame does not.
      await capture('Escape restores the editor status bar before PTY shutdown', 'real-fixture');
    }, { cols: 78, rows: 26 });
    assert.deepEqual(f.gitState('immediately-after-team'), observedGit!);
    assertFiles(f, 'pty-real-after-navigation', f.cwd, { [x]: 'request=interactive\nresponse=old\n' });
  } finally {
    abandonInPanel.resolve();
    appendInPanel.resolve();
    publishInPanel.resolve();
    panelClosed.resolve();
    sealAfterPanel.resolve();
    d.stop();
    await stopDaemon();
  }
}
