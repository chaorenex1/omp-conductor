import { expect, test } from 'bun:test';
import type { AsyncJobSnapshot, ExtensionAPI, ExtensionCommandContext } from '@oh-my-pi/pi-coding-agent';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { formatConsole, registerConsole } from '../src/console.ts';
import type { Board, Coordinator, GroupLease, NativeGoal, RecordEntry, Store, Ticket, WorkGroup } from '../src/model.ts';
import { captureNative, initializeNative, publicationNative, publishNative } from '../src/native-git.ts';

function ticket(id: string, overrides: Partial<Ticket> = {}): Ticket {
  return {
    id, title: `工单 ${id}`, brief: '只修改约定范围', role: '开发', reviewer: '审阅', access: 'produce',
    taskSummary: 'VerifyMigration', reviewSummary: 'ReviewMigration',
    criteria: [], resources: [], depends: [], status: 'ready', version: 1, failures: 0, history: [],
    ...overrides,
  };
}

function board(tickets: Ticket[] = [], overrides: Partial<Board> = {}): Board {
  return { goal: '检查迁移结果', paused: false, closed: false, decisions: [], tickets, ...overrides };
}

const revision = { branch: 'group-auth', base: 'a'.repeat(66), head: 'b'.repeat(66) };
const nativeGoal: NativeGoal = {
  backend: 'native', repo: 'PrivateRepo', root: 'Project', project: 'migration',
  main: revision.base, branch: 'integration', head: revision.base,
};

function grouped(tickets: Ticket[], groups: WorkGroup[]): Board {
  return board(tickets, { native: { ...nativeGoal, groups } });
}

const coordinator: Coordinator = {
  member: 'Task-CoordinateAuth', session: 'OldMain', parent: 'main', childSession: 'Child', state: 'running',
};
const worker = {
  id: 'TK01', phase: 'work' as const, member: `${coordinator.member}.Backend-Auth`, version: 1, role: '开发', session: 'Child',
};

const nativeLease: GroupLease = {
  member: `${coordinator.member}.Task-GroupAuth`, owner: 'Child', state: 'active', generation: 2, phase: 'work',
  sid: 'group-session', cwd: 'DisposableAuth',
};
const nativeWorker = {
  ...worker, member: `${nativeLease.member}.Backend-Auth`, generation: nativeLease.generation, group: 'auth', sid: 'expert-session',
};
const nativePeer = { ...nativeWorker, member: `${nativeLease.member}.Backend-Claims`, id: 'TK02', sid: 'peer-session' };
const nativeOtherLease = { ...nativeLease, member: `${coordinator.member}.Task-GroupOther`, sid: 'other-group-session' };
const nativeOther = {
  ...nativeWorker, member: `${nativeOtherLease.member}.Backend-Other`, id: 'TK03', group: 'other', sid: 'other-expert-session',
};
function nativeWorking(lease = nativeLease): Board {
  return board([nativeWorker, nativePeer, nativeOther].map(active => ticket(active.id, { group: active.group, active, status: 'running' })), {
    coordinator,
    native: { ...nativeGoal, groups: [
      { name: 'auth', status: 'open', revision, lease }, { name: 'other', status: 'open', revision, lease: nativeOtherLease },
    ] },
  });
}

function commandHarness(initial: Board, confirm: (description: string) => Promise<boolean>) {
  let current = initial;
  const notices: string[] = [];
  const stops: string[][] = [];
  const interruptions: string[][] = [];
  const archives: string[][] = [];
  const confirmation: string[] = [];
  const running: AsyncJobSnapshot['running'] = [];
  const handlers = new Map<string, (args: string, ctx: ExtensionCommandContext) => void | Promise<void>>();
  const pi = {
    registerCommand: (name: string, options: { handler: (args: string, ctx: ExtensionCommandContext) => void | Promise<void> }) =>
      handlers.set(name, options.handler),
  } as unknown as ExtensionAPI;
  const store = {
    view: () => current,
    stopCoordinator: (member: string, reason: string) => stops.push([member, reason]),
    interrupt: (member: string, reason: string) => interruptions.push([member, reason]),
    archiveConflict: (ticket: string, head: string, reason: string) => archives.push([ticket, head, reason]),
  } as unknown as Store;
  const ctx = {
    agent: { kind: 'main' }, mode: 'tui', hasUI: true, cwd: 'Project',
    sessionManager: { getSessionId: () => 'CurrentMain' }, isIdle: () => true,
    getAsyncJobSnapshot: (): AsyncJobSnapshot => ({ running, recent: [], delivery: { queued: 0, delivering: false, pendingJobIds: [] } }),
    ui: {
      notify: (message: string) => notices.push(message),
      confirm: async (_title: string, description: string) => {
        confirmation.push(description);
        return confirm(description);
      },
    },
  } as unknown as ExtensionCommandContext;
  registerConsole(pi, () => store);
  return {
    notices, running, stops, interrupts: interruptions, archives, confirmation,
    setBoard(next: Board) { current = next; },
    async run(name: string, args: string) { await handlers.get(name)!(args, ctx); },
    async reconcile(member: string) { await handlers.get('reconcile')!(`${member} 已独立核实退出`, ctx); },
  };
}

test('reconciling a coordinator requires an affirmative independent verification', async () => {
  let approved = false;
  const console = commandHarness(board([], { coordinator }), async () => approved);
  await console.reconcile(coordinator.member);
  expect(console.stops).toEqual([]);
  expect(console.confirmation[0]).toContain('本会话无法检查其运行情况');
  expect(console.confirmation[0]).toContain('不会终止进程');

  approved = true;
  await console.reconcile(coordinator.member);
  expect(console.stops).toEqual([[coordinator.member, '已独立核实退出']]);
});

test('a coordinator with occupied child tickets must reconcile the stopped workers first', async () => {
  const current = board([ticket(worker.id, { status: 'running', active: worker })], { coordinator });
  const console = commandHarness(current, async () => true);
  await console.reconcile(coordinator.member);
  expect(console.confirmation).toEqual([]);
  expect(console.notices[0]).toContain(worker.member);
  expect(console.stops).toEqual([]);

  await console.reconcile(worker.member);
  expect(console.interrupts).toEqual([[worker.member, '已独立核实退出']]);
});

test('rechecking after confirmation prevents releasing a replacement coordinator or new children', async () => {
  for (const changed of [
    board([], { coordinator: { ...coordinator, member: 'Task-CoordinateNew' } }),
    board([ticket(worker.id, { status: 'running', active: worker })], { coordinator }),
  ]) {
    const console = commandHarness(board([], { coordinator }), async () => {
      console.setBoard(changed);
      return true;
    });
    await console.reconcile(coordinator.member);
    expect(console.confirmation).toHaveLength(1);
    expect(console.stops).toEqual([]);
  }
});

test('the coordinator cannot be reconciled when its numbered task turn is still running', async () => {
  const console = commandHarness(board([], { coordinator }), async () => true);
  const id = `${coordinator.member}-2`;
  console.running.push({ id, label: id, type: 'task', status: 'running', startTime: Date.now() });
  await console.reconcile(coordinator.member);
  expect(console.confirmation).toEqual([]);
  expect(console.stops).toEqual([]);
  expect(console.notices[0]).toContain(id);
});

test('native reconcile requires affirmative verification and only releases the targeted lease members', async () => {
  let approved = false;
  const console = commandHarness(nativeWorking(), async () => approved);
  await console.reconcile('auth');
  expect(console.interrupts).toEqual([]);
  expect(console.confirmation[0]).toContain(nativeWorker.member);
  expect(console.confirmation[0]).toContain(nativePeer.member);
  expect(console.confirmation[0]).not.toContain(nativeOther.member);

  approved = true;
  await console.reconcile(nativeLease.member);
  expect(console.interrupts).toEqual([
    [nativeWorker.member, '已独立核实退出'], [nativePeer.member, '已独立核实退出'],
  ]);
  expect(console.notices.at(-1)).toContain('按新代次恢复');
});

test('native group reconcile refuses a live lease process or a job started while confirming', async () => {
  const live = commandHarness(nativeWorking({ ...nativeLease, pid: process.pid }), async () => true);
  await live.reconcile('auth');
  expect(live.confirmation).toEqual([]);
  expect(live.interrupts).toEqual([]);
  expect(live.notices[0]).toContain(String(process.pid));

  const console = commandHarness(nativeWorking(), async () => {
    const id = `${nativeLease.member}-2`;
    console.running.push({ id, label: id, type: 'task', status: 'running', startTime: Date.now() });
    return true;
  });
  await console.reconcile('auth');
  expect(console.confirmation).toHaveLength(1);
  expect(console.interrupts).toEqual([]);
  expect(console.notices[0]).toContain('仍有活跃作业');
});

test('confirmation cannot release a replaced native lease or an expert who bound after confirmation opened', async () => {
  const changed = nativeWorking({ ...nativeLease, member: `${nativeLease.member}-2`, generation: nativeLease.generation + 1 });
  const current = nativeWorking();
  for (const target of ['auth', nativeWorker.member]) {
    const console = commandHarness(current, async () => {
      console.setBoard(target === 'auth' ? changed : {
        ...current, tickets: current.tickets.map(item => item.id === nativeWorker.id
          ? { ...item, active: { ...nativeWorker, sid: 'replacement-session' } } : item),
      });
      return true;
    });
    await console.reconcile(target);
    expect(console.confirmation).toHaveLength(1);
    expect(console.interrupts).toEqual([]);
    expect(console.notices[0]).toContain('变更');
  }

  const console = commandHarness(current, async () => true);
  await console.reconcile(nativeWorker.member);
  expect(console.interrupts).toEqual([[nativeWorker.member, '已独立核实退出']]);
});

test('native conflict archival requires user confirmation and does not modify the private main ref', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'conductor-console-publication-'));
  try {
    const root = join(temp, 'source');
    const work = join(temp, 'work');
    await mkdir(root);
    await mkdir(join(work, '.git'), { recursive: true });
    await writeFile(join(root, 'file.txt'), 'stored');
    const goal = await initializeNative(root);
    try {
      const file = join(work, 'file.txt');
      await writeFile(file, 'verified version');
      const head = await captureNative(goal, work, goal.main);
      const publishing = { ...goal, head, publishing: true };
      const pending = board([ticket('TK01', { group: 'auth', status: 'done' })], { native: publishing });
      const confirmed = commandHarness(pending, async () => true);
      await confirmed.run('archive-conflict', '留存快照');
      expect(confirmed.notices[0]).toContain('未发现其他发布');
      expect(confirmed.archives).toEqual([]);

      await writeFile(file, 'published elsewhere');
      const current = await captureNative(goal, work, goal.main);
      await publishNative({ ...goal, head: current });
      const denied = commandHarness(pending, async () => false);
      await denied.run('archive-conflict', '留存快照');
      expect(denied.confirmation[0]).toContain(head);
      expect(denied.archives).toEqual([]);
      expect(denied.notices).toEqual([]);

      await confirmed.run('archive-conflict', '留存快照');
      expect(confirmed.archives).toEqual([['TK01', current, '留存快照']]);
      expect(await publicationNative(publishing)).toEqual({ current, status: 'conflict' });
    } finally {
      await rm(dirname(goal.repo), { recursive: true, force: true });
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('native export uses the published snapshot and does not overwrite a nonempty directory', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'conductor-console-export-'));
  try {
    const root = join(temp, 'project');
    const destination = join(temp, 'export');
    await mkdir(root);
    await mkdir(destination);
    await writeFile(join(root, 'file.txt'), 'stored');
    const goal = await initializeNative(root);
    try {
      const console = commandHarness(board([], { native: goal }), async () => false);
      await console.run('export-team', destination);
      expect(console.notices[0]).toContain('/export-team 失败');

      console.setBoard(board([], { closed: true, native: { ...goal, published: goal.head } }));
      await writeFile(join(root, 'file.txt'), 'original directory edit');
      await console.run('export-team', destination);
      expect(console.notices.at(-1)).toContain(`已导出版本 ${goal.head}`);
      expect(await readFile(join(destination, 'file.txt'), 'utf8')).toBe('stored');
      expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('original directory edit');

      await writeFile(join(destination, 'file.txt'), 'local copy');
      await console.run('export-team', destination);
      expect(console.notices.at(-1)).toContain('/export-team 失败');
      expect(await readFile(join(destination, 'file.txt'), 'utf8')).toBe('local copy');
    } finally {
      await rm(dirname(goal.repo), { recursive: true, force: true });
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('an uninitialized board explains how to start without inventing progress', () => {
  const empty = board([], { goal: '' });
  for (const view of ['team', 'board', 'groups', 'workflow', 'reviews', 'decisions', 'progress'] as const) {
    const text = formatConsole(empty, view);
    expect(text).toContain('尚未设置团队目标');
    expect(text).toContain('请主代理');
    expect(text).not.toMatch(/(?:NaN|\d+%)/);
  }
});

test('data cannot emit ANSI commands, bidi overrides, or injected rows', () => {
  const text = formatConsole(board([
    ticket('T001', { title: '正常\x1b[31m标题\x1b[0m\n伪状态', reason: '\x1b]52;c;HIDDEN\x07阻塞\x9b2J\u202e原因\u2028续行' }),
  ], { goal: '保留\x1bPSECRET\x1b\\目标' }), 'board');
  expect(text).toContain('正常标题 伪状态');
  expect(text).toContain('阻塞原因 续行');
  expect(text).toContain('保留目标');
  expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u202e]|HIDDEN|SECRET|\n伪状态/);
});

test('board pages keep later tickets reachable and long titles bounded', () => {
  const tickets = Array.from({ length: 57 }, (_, index) => ticket(`TK${index + 100}`, {
    title: '🚀'.repeat(3000),
  }));
  const view = board(tickets);
  const first = formatConsole(view, 'board');
  expect(first).toContain('TK100');
  expect(first).not.toContain('TK156');
  expect(first).toContain('/board 2');
  expect(first.length).toBeLessThan(6000);
  expect(first.isWellFormed()).toBe(true);
  expect(formatConsole(view, 'board', 'TK156')).toContain('TK156');
  expect(formatConsole(view, 'board', '999999')).toContain('页码超出范围');
});

test('workflow shows the actual unresolved prerequisite and its status', () => {
  const text = formatConsole(board([
    ticket('TK03', { status: 'pending', depends: ['TK01', 'TK02'] }),
    ticket('TK01', { status: 'done' }),
    ticket('TK02', { status: 'blocked', reason: '缺少样本' }),
  ]), 'workflow', 'TK03');
  expect(text).toContain('TK03');
  expect(text).toMatch(/TK01[^\n]*已完成/);
  expect(text).toMatch(/TK02[^\n]*阻塞[^\n]*缺少样本/);
});

test('an older reviewer rejection identifies its own version, reviewer and evidence', () => {
  const text = formatConsole(board([ticket('TK03', {
    status: 'rework', version: 3, history: [{
      id: 'TK03', member: 'ReviewCopper', role: '独立审核', session: 'SessionA', phase: 'review', version: 2,
      report: { outcome: 'reject', summary: '未覆盖空输入', evidence: ['src/read.ts:19'] },
    }],
  })]), 'reviews', 'TK03');
  expect(text).toMatch(/TK03[^\n]*v2[^\n]*ReviewCopper[^\n]*退回/);
  expect(text).toContain('未覆盖空输入');
  expect(text).toContain('src/read.ts:19');
});

test('cancelled work is shown separately and is not counted as completed', () => {
  const text = formatConsole(board([
    ticket('TK01', { status: 'done' }), ticket('TK02', { status: 'cancelled' }), ticket('TK03', { status: 'ready' }),
  ], { paused: true }), 'progress');
  expect(text).toContain('已暂停');
  expect(text).toContain('1/2');
  expect(text).toContain('已取消 1');
  expect(text).toContain('/resume-team');
});

test('a fully cancelled board does not show a zero denominator', () => {
  const text = formatConsole(board([ticket('TK01', { status: 'cancelled' })]), 'progress');
  expect(text).toContain('已取消 1');
  expect(text).not.toMatch(/0\/0|NaN|100%/);
});

test('groups expose membership, frozen revision, source and reason without injecting output', () => {
  const view = grouped([
    ticket('TK01', { group: 'auth', status: 'blocked' }),
    ticket('TK02', { group: 'auth', status: 'cancelled' }),
    ticket('TK03', { group: 'other' }),
  ], [
    { name: 'auth', status: 'blocked', revision, frozen: revision,
      source: { branch: 'upstream', head: revision.base }, reason: '\x1b]52;c;HIDDEN\x07需要\u202e复核\n额外说明' },
    { name: 'other', status: 'open' },
  ]);
  const list = formatConsole(view, 'groups');
  expect(list).toMatch(/auth[^\n]*阻塞/);
  expect(list).toMatch(/other[^\n]*开放/);
  expect(list).toContain('group-auth');
  expect(list).toContain('TK01');
  const detail = formatConsole(view, 'groups', 'auth');
  expect(detail).toContain(`冻结：group-auth@${revision.head}`);
  expect(detail).toContain(`来源：upstream@${revision.base}`);
  expect(detail).toContain('原因：需要复核 额外说明');
  expect(detail).toMatch(/TK02[^\n]*已取消/);
  expect(detail).not.toMatch(/TK03|HIDDEN|[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]|\n额外说明/);
});

test('group pagination reaches late groups and late members independently', () => {
  const view = grouped(
    Array.from({ length: 20 }, (_, n) => ticket(`TK${n + 100}`, { group: 'group-20' })),
    Array.from({ length: 20 }, (_, n) => ({ name: `group-${n + 1}`, status: 'open' })),
  );
  const first = formatConsole(view, 'groups');
  expect(first).not.toContain('group-20');
  expect(first).toContain('/groups 2');
  expect(formatConsole(view, 'groups', '2')).toContain('group-20');
  const detail = formatConsole(view, 'groups', 'group-20');
  expect(detail).toContain('TK100');
  expect(detail).not.toContain('TK119');
  expect(detail).toContain('/groups group-20 2');
  expect(formatConsole(view, 'groups', 'group-20 2')).toContain('TK119');
  expect(formatConsole(view, 'groups', 'group-20 3')).toContain('页码超出范围');
});

test('group review queue waits for all noncancelled tickets and lists the group once', () => {
  const auth: WorkGroup = { name: 'auth', status: 'open', revision };
  const groups: WorkGroup[] = [auth, { name: 'empty', status: 'open', revision }];
  const submitted = ticket('TK01', { group: 'auth', status: 'submitted' });
  const cancelled = ticket('TK03', { group: 'auth', status: 'cancelled' });
  const partial = grouped([submitted, ticket('TK02', { group: 'auth', status: 'running' }), cancelled], groups);
  expect(formatConsole(partial, 'reviews')).not.toContain('auth');

  const ready = grouped([submitted, ticket('TK02', { group: 'auth', status: 'submitted' }), cancelled], groups);
  const queue = formatConsole(ready, 'reviews');
  expect(queue.match(/^• .*auth.*待审/gm)).toHaveLength(1);
  expect(queue).not.toMatch(/TK01|TK02|empty/);
  expect(formatConsole(ready, 'reviews', 'TK02')).toMatch(/auth[^\n]*待审/);
  const leased = grouped(ready.tickets, [{ ...auth, lease: nativeLease }]);
  expect(formatConsole(leased, 'reviews')).not.toMatch(/auth[^\n]*待审/);
  expect(formatConsole(leased, 'groups')).not.toMatch(/auth[^\n]*待审/);
});

test('group review and verification history is reachable from any member without duplicate queue or records', () => {
  const reviewed: RecordEntry = {
    id: 'TK01', member: 'ReviewCopper', role: '审阅', session: 'SessionA', phase: 'review', version: 1, revision,
    report: { outcome: 'pass', summary: '组产物符合验收', evidence: ['src/auth.ts:19'] },
  };
  const verifying = { ...reviewed, member: 'VerifyCopper', phase: 'verify' as const };
  const view = grouped([
    ticket('TK01', { group: 'auth', status: 'verifying', active: verifying, history: [reviewed] }),
    ticket('TK02', { group: 'auth', status: 'submitted', history: [reviewed] }),
  ], [{ name: 'auth', status: 'verifying', revision, frozen: revision }]);

  for (const name of ['', 'auth', 'TK02']) {
    const reviews = formatConsole(view, 'reviews', name);
    expect(reviews.match(/^• .*auth.*集成验证中/gm)).toHaveLength(1);
    expect(reviews.match(/ReviewCopper/g)).toHaveLength(1);
    expect(reviews).toContain('VerifyCopper');
    expect(reviews).toContain('src/auth.ts:19');
    expect(reviews).not.toMatch(/^• .*TK02.*待审/gm);
  }
  expect(formatConsole(view, 'team')).toMatch(/TK01[^\n]*auth[^\n]*VerifyCopper/);
});

test('grouped ticket status and dependencies show how separate work reaches group review', () => {
  const view = grouped([
    ticket('TK01', { group: 'auth', status: 'submitted' }),
    ticket('TK02', { group: 'auth', status: 'ready', depends: ['TK01'] }),
  ], [{ name: 'auth', status: 'open', revision }]);
  const tickets = formatConsole(view, 'board');
  expect(tickets).toMatch(/TK01[^\n]*已提交/);
  expect(tickets).toContain('任务组 auth');
  expect(formatConsole(view, 'board', 'TK01')).toContain('/reviews auth');
  const workflow = formatConsole(view, 'workflow');
  expect(workflow).toMatch(/组租约[^\n]*共享原生工作区/);
  expect(workflow).toMatch(/同组依赖[^\n]*提交[^\n]*跨组依赖[^\n]*完成/);
  expect(workflow).toMatch(/TK02[^\n]*auth[^\n]*←[^\n]*TK01/);
  expect(formatConsole(view, 'workflow', 'TK02')).toMatch(/TK01[^\n]*已提交/);
});

test('group progress is separate from ticket completion and preserves publication recovery', () => {
  const view = grouped([
    ticket('TK01', { group: 'landed', status: 'done' }),
    ticket('TK02', { group: 'auth', status: 'submitted' }),
    ticket('TK03', { group: 'auth', status: 'submitted' }),
    ticket('TK04', { group: 'dropped', status: 'cancelled' }),
  ], [
    { name: 'landed', status: 'done' }, { name: 'auth', status: 'approved', revision, frozen: revision },
    { name: 'dropped', status: 'discarded', reason: '不再交付' },
  ]);
  const text = formatConsole(view, 'progress');
  expect(text).toContain('已完成 1/3');
  expect(text).toContain('已完成任务组 1/2');
  expect(text).toContain('已淘汰 1');
  expect(text).toContain('待集成 1');
  const groupList = formatConsole(view, 'groups');
  expect(groupList).toMatch(/dropped[^\n]*已淘汰/);
  expect(groupList).toContain('不再交付');
  const complete = grouped([ticket('TK01', { group: 'landed', status: 'done' })], [{ name: 'landed', status: 'done' }]);
  const publishing = formatConsole({ ...complete, native: { ...complete.native!, publishing: true } }, 'progress');
  expect(publishing).toContain('待确认发布');
  expect(publishing).toContain('/archive-conflict');
  const archived = formatConsole({ ...complete, closed: true, native: { ...complete.native!, conflictingMain: revision.head } }, 'progress');
  expect(archived).toContain('发布冲突 · 已归档');
  expect(archived).toContain(`保留分支 integration@${revision.base}`);
  expect(archived).not.toContain('/export-team');
  const published = formatConsole({ ...complete, closed: true, native: { ...complete.native!, published: revision.base } }, 'progress');
  expect(published).toContain('/export-team');
});

test('native groups show lease recovery, revisions and one review queue entry for the whole group', () => {
  const view = nativeWorking();
  const groups = formatConsole(view, 'groups', 'auth');
  expect(groups).toContain('原生隔离');
  expect(groups).toContain(nativeLease.member);
  expect(groups).toContain('第 2 代');
  expect(groups).toContain('/reconcile auth');
  expect(groups).not.toContain(nativeOther.id);
  expect(formatConsole(view, 'workflow')).toContain('共享原生工作区');
  expect(formatConsole(view, 'team')).toContain(nativeWorker.member);

  view.native!.groups = [{ name: 'auth', status: 'open', revision, lease: { ...nativeLease, state: 'closed' } }];
  view.tickets = view.tickets.slice(0, 2).map(item => ({ ...item, status: 'submitted', active: undefined }));
  const queue = formatConsole(view, 'reviews');
  expect(queue.match(/^• .*auth.*待审/gm)).toHaveLength(1);
  expect(queue).not.toMatch(/TK01|TK02/);
});

test('local views retain ticket reviews and do not advertise group workflows', () => {
  const view = board([ticket('TK01', { status: 'submitted' })]);
  expect(formatConsole(view, 'reviews')).toMatch(/TK01[^\n]*待审/);
  expect(formatConsole(view, 'workflow')).not.toContain('任务组');
  expect(formatConsole(view, 'progress')).not.toContain('任务组');
  expect(formatConsole(view, 'groups')).toContain('任务组仅原生隔离模式可用');
});
