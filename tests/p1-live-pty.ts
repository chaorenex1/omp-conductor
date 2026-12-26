import { strict as assert } from 'node:assert';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { isolateDaemonForSmokeTest } from '@oh-my-pi/pi-coding-agent/daemon/client';
import { call, edit, read, terminal, x, type Driver, type Fixture, type Json } from './p0-driver.ts';
import {
  arrived, assertFiles, board, dispatch, finished, group, handoff, marked, native, project, prompt, publication, result,
  run, scripted, sessionEnd, snapshot, ticket, unchangedGit, wait, workspaceProvider,
} from './p1-live-driver.ts';

export async function panelNavigation(f: Fixture) {
  const before = f.gitState('pty-before');
  // Interactive OMP can leave a daemon alive with the fixture's native DLL mapped.
  // Use OMP's own isolated smoke lifecycle, never the user's per-user daemon.
  const stopDaemon = await isolateDaemonForSmokeTest();
  f.env.OMP_DAEMON_DIR = process.env.OMP_DAEMON_DIR!;
  const publishInPanel = Promise.withResolvers<void>();
  const panelClosed = Promise.withResolvers<void>();
  const sealAfterPanel = Promise.withResolvers<void>();
  const coordinatorName = 'TerminalNavigator';
  const expertName = 'PublishTerminalPatch';
  const ticketTitle = 'Publish terminal draft';
  const waitingForCoordinator = `Waiting for background job ${coordinatorName}`;
  const boardScope = { groupId: 'TerminalFlow' };
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { name: coordinatorName, goal: 'Observe an active expert publishing through the narrow, read-only team panel.' }, 'launch'));
      await arrived(d, 'terminal-read');
      yield* snapshot(f, board('pty-live-author-before-panel', boardScope));
      yield sessionEnd;
      yield* snapshot(f, board('pty-editor-still-accepts-tools', boardScope));
    },
    async *Coordinator() {
      yield* run(project('prepare'));
      yield* run(group(boardScope.groupId));
      yield* run(ticket('A', expertName, boardScope.groupId, [x], { title: ticketTitle }));
      yield* native(dispatch(d, 'terminal-dispatch', 'A'));
      workspaceProvider(yield* snapshot(f, project('status', {}, 'pty-provider')));
      await arrived(d, 'terminal-physical-batch');
      const stable = yield* snapshot(f, board('pty-before-reopen', boardScope));
      const todo = yield* snapshot(f, call('team_todo', boardScope, 'pty-team-todo'));
      assert(Array.isArray(todo.duties) && todo.duties.some(row => row.title === ticketTitle && row.status === 'running'));
      await panelClosed.promise;
      const after = yield* snapshot(f, board('pty-after-reopen', boardScope));
      assert.deepEqual(after, stable, 'Panel navigation modified the public Board while no expert wrote');
      sealAfterPanel.resolve();
      await finished(d, 'A');
      yield* native(wait('terminal-author-exit'));
    },
    async *A() {
      yield* native(marked(read(x), 'terminal-read'));
      await publishInPanel.promise;
      yield* native(marked(edit(x, 'request=old', 'request=interactive'), 'terminal-draft'));
      publication(yield* snapshot(f, handoff('terminal-physical-batch', 'ready', { paths: [x] })), [x]);
      await sealAfterPanel.promise;
      const sealed = yield* snapshot(f, handoff('terminal-sealed-after-navigation', 'submit'));
      assert.equal(sealed.state, 'succeeded');
      assert.equal(sealed.sealed, true);
      assert.equal(sealed.disposition, 'no_change');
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
      await capture('coordinator dispatch card', '启动协调者', false);
      await capture('async launch is not completion', '后台运行', false);
      await capture('scoped board header', '团队看板', false);
      await capture('active ticket in compact summary', '执行中', false);
      await capture('ticket title in compact summary', ticketTitle, false);
      assert(!d.completed.has('A') && !d.get('terminal-draft'));
      assertFiles(f, 'pty-real-before-live-publication', f.cwd, { [x]: 'request=old\nresponse=old\n' });
      send('/team\r');
      await capture('narrow team command opens overview', '团队面板  /  Overview');
      send('2');
      await capture('narrow groups list', '团队面板  /  Groups');
      await capture('group fixture preserves its chosen case', boardScope.groupId);
      send('\r');
      await capture('Enter opens the single-column group detail', '▸ 详情');
      await capture('group detail content', 'Goal: Disposable publication fixture');
      send('l');
      await capture('group links picker', 'Related');
      send('\r');
      await capture('member linked from group', '团队面板  /  Members');
      await capture('member currently active', '· active');
      await capture('member uses the chosen expert name', expertName);
      send('\x7f');
      await capture('back to original group', '团队面板  /  Groups');
      send('l');
      await capture('group links reopen', 'Related');
      send('\x1b[B');
      await capture('ticket selected in relationship picker', '› Ticket ');
      send('\r');
      await capture('ticket linked from group', '团队面板  /  Tickets');
      await capture('ticket has a live attempt', 'Current step: active');
      send('6');
      await capture('changes opens before the expert writes', '团队面板  /  Changes');
      await capture('no publication in initial Changes', 'No evidence recorded for this view.');
      publishInPanel.resolve();
      await arrived(d, 'terminal-physical-batch');
      await capture('open panel refreshes while the actual expert publishes', 'Published batch ');
      assertFiles(f, 'pty-real-after-expert-work-with-open-panel', f.cwd, { [x]: 'request=interactive\nresponse=old\n' });
      assert(!d.completed.has('A'), 'ready must not stop the author');
      send('\r');
      await capture('open real publication evidence', 'Disk operation receipts: 1');
      await capture('publication differs from Git', 'A worktree publication is not a Git commit.');
      assert.equal(result(d, 'terminal-physical-batch').sealed, false);
      send('8');
      await capture('delivery panel', '团队面板  /  Delivery');
      send('\r');
      await capture('delivery has not created a verified Git commit', 'Final Git commit: Not verified');
      send('\x1b');
      await capture('Escape returns to the live background job view', waitingForCoordinator);
      await arrived(d, 'pty-before-reopen');
      await arrived(d, 'pty-team-todo');
      send('/hub\r');
      await capture('agent activity opens with the coordinator waiting', 'Activity');
      send('\r');
      await capture('detached coordinator transcript renders the to-do card', '团队待办');
      await capture('detached result shows the active ticket', ticketTitle);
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
      await capture('a second /team opens a new narrow overview', '团队面板  /  Overview');
      send('6');
      await capture('reopened Changes retains the live batch', 'Published batch ');
      send('\r');
      await capture('reopened batch has its physical receipt', 'Disk operation receipts: 1');
      send('\x1b');
      await capture('reopened panel closes without stopping the active expert', waitingForCoordinator);
      assert(!d.completed.has('A'));
      panelClosed.resolve();
      await arrived(d, 'pty-after-reopen');
      await arrived(d, 'terminal-sealed-after-navigation');
      await capture('editor repaints after the active team drains', '╰─');
      d.reopen('Main');
      send(`${prompt} Read the board after reopening and closing the panel.\r`);
      await arrived(d, 'pty-editor-still-accepts-tools');
      await capture('editor accepts a fresh prompt after leaving the panel', 'P0 finished Main');
    }, { cols: 78, rows: 26 });
    assert.deepEqual(f.gitState('immediately-after-team'), observedGit!);
    assertFiles(f, 'pty-real-after-navigation', f.cwd, { [x]: 'request=interactive\nresponse=old\n' });
  } finally {
    publishInPanel.resolve();
    panelClosed.resolve();
    sealAfterPanel.resolve();
    d.stop();
    await stopDaemon();
  }
}
