import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { RESERVED_AGENT_IDS } from '@oh-my-pi/pi-coding-agent/session/artifacts-dir-entries';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Assignment, Report, Revision, Spec, Store } from '../src/model.ts';
import { openStore } from '../src/store.ts';

const roots: string[] = [];
const handles = new Set<Store>();

afterEach(() => {
  for (const handle of handles) handle.close();
  handles.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-ledger-'));
  roots.push(root);
  return root;
}

function connect(root: string) {
  const store = openStore(root);
  handles.add(store);
  return store;
}

function workspace() {
  const root = temporaryRoot();
  const store = connect(root);
  store.start('验收工作区交付');
  return { root, store };
}

function spec(overrides: Partial<Spec> = {}): Spec {
  return {
    title: '调整角色模型', brief: '修正轮廓并记录变化', role: 'modeler', reviewer: 'evaluator',
    taskSummary: 'BuildCharacter', reviewSummary: 'CheckGeometry',
    access: 'produce', criteria: ['轮廓与参照图相符'], resources: ['assets/hero'], depends: [],
    ...overrides,
  };
}

const submission: Report = { outcome: 'submit', summary: '模型改件已交付', evidence: ['assets/hero/fit.blend'] };
const approval: Report = { outcome: 'pass', summary: '轮廓已独立复核', evidence: ['正视图比对误差 0.2%'] };
const rejection: Report = { outcome: 'reject', summary: '轮廓局部过宽', evidence: ['左耳标记偏移 3 像素'] };

const initial = 'a'.repeat(40);
const changed = 'b'.repeat(40);
const integrated = 'c'.repeat(40);
const coordinatorSid = 'coordinator-session';

function nativeWorkspace() {
  const root = realpathSync.native(temporaryRoot());
  const store = connect(root);
  store.start('Native goal', {
    backend: 'native', root, repo: temporaryRoot(), project: 'native-project',
    main: initial, head: initial, branch: 'integration',
  });
  store.claimCoordinator('main-session', 'Main');
  return { root, store };
}

function connectCoordinator(store: Store, sid = coordinatorSid) {
  store.connectCoordinator(store.view().coordinator!.member, sid);
}

function nativeGroup(store: Store, name: string) {
  const group = store.view().native?.groups?.find(candidate => candidate.name === name);
  if (!group) throw new Error(`Missing native group in test fixture: ${name}`);
  return group;
}

function startWave(store: Store, assignments: Assignment[], sid: string, revision: Revision) {
  const group = nativeGroup(store, assignments[0].group!);
  const cwd = realpathSync.native(temporaryRoot());
  for (const assignment of assignments) store.bind(assignment.member, revision);
  const lease = store.attachGroup(group.lease!.member, group.lease!.owner, sid, cwd, process.pid);
  store.startBatch(lease.member, sid);
  return { lease, cwd };
}

function deliver(store: Store, id: string, decision: Report = approval) {
  const [worker] = store.reserve([id], 'work-session');
  store.report(worker.member, submission);
  const [reviewer] = store.reserve([id], 'review-session');
  store.report(reviewer.member, decision);
  return { worker, reviewer };
}

test('member names use the phase role and action, numbering collisions across batches and rework', () => {
  const { store } = workspace();
  const a = store.create(spec({ reviewer: 'art-director' }));
  const b = store.create(spec({ resources: ['other'], taskSummary: 'BuildCHARACTER' }));
  expect(() => store.reserve([a, 'missing'], 'main')).toThrow(/找不到/);
  const [first, second] = store.reserve([a, b], 'main');
  expect(first.member).toBe('Modeler-BuildCharacter');
  expect(second.member).toBe('Modeler-BuildCHARACTER-2');
  store.report(first.member, submission);
  const [review] = store.reserve([a], 'main');
  expect(review).toMatchObject({ member: 'ArtDirector-CheckGeometry', role: 'art-director' });
  store.report(review.member, rejection);
  expect(store.reserve([a], 'main')[0].member).toBe('Modeler-BuildCharacter-3');
  expect(() => store.report(first.member, submission)).toThrow(/没有当前版本/);
});

test('dispatch skips native reserved handles so OMP does not rename assigned members', () => {
  const { store } = workspace();
  for (const reserved of RESERVED_AGENT_IDS) {
    const [role, action] = reserved.split('-');
    if (!action) continue;
    const taskSummary = action[0].toUpperCase() + action.slice(1);
    const ids = [1, 2].map(() => store.create(spec({ role, taskSummary, access: 'inspect', resources: [] })));
    const members = store.reserve(ids, 'main').map(a => a.member.toLowerCase());
    expect(members).toEqual([`${reserved}-2`, `${reserved}-3`]);
  }
});

test('member summaries cannot inject separators or override the assigned role', () => {
  const { store } = workspace();
  for (const invalid of ['', '修改模型', 'Build Character', 'buildCharacter', 'Build-2', 'A'.repeat(25)]) {
    expect(() => store.create(spec({ taskSummary: invalid }))).toThrow(/taskSummary/);
    expect(() => store.create(spec({ reviewSummary: invalid }))).toThrow(/reviewSummary/);
  }
  const id = store.create(spec());
  store.revise(id, spec({ role: 'backend', taskSummary: 'ImplementAuth', reviewer: 'reviewer', reviewSummary: 'ReviewAuth' }));
  const { worker, reviewer } = deliver(store, id);
  expect(worker.member).toBe('Backend-ImplementAuth');
  expect(reviewer.member).toBe('Reviewer-ReviewAuth');
});

test('competing handles see reservations and a failed batch has no partial effect', () => {
  const { root, store } = workspace();
  const other = connect(root);
  const parent = store.create(spec({ resources: ['assets\\hero\\.'] }));
  const child = other.create(spec({ resources: ['assets/hero/head.blend'] }));
  const sibling = store.create(spec({ resources: ['assets/heroes'] }));

  expect(() => other.reserve([parent, child], 'same-batch')).toThrow(/冲突/);
  expect(() => other.reserve([sibling, 'unknown'], 'unknown-in-batch')).toThrow(/找不到/);
  expect(() => other.reserve([sibling, sibling], 'duplicate')).toThrow(/重复/);
  expect(() => other.reserve([sibling, ` ${sibling}`], 'ambiguous')).toThrow(/找不到/);
  expect(store.view().tickets.map(ticket => ticket.status)).toEqual(['ready', 'ready', 'ready']);

  const [active] = store.reserve([parent], 'owner');
  expect(() => other.reserve([parent], 'duplicate-owner')).toThrow(/不能派发/);
  expect(() => other.reserve([sibling, child], 'competing-owner')).toThrow(/冲突/);
  expect(other.reserve([sibling], 'disjoint-owner')[0].session).toBe('disjoint-owner');
  other.interrupt(active.member, '运行时确认模型师已停止');
  expect(other.reserve([child], 'new-owner')[0].id).toBe(child);
});

test('two processes cannot each reserve an overlapping writer', async () => {
  const { root, store } = workspace();
  const ids = [store.create(spec()), store.create(spec({ resources: ['assets/hero/face'] }))];
  const module = new URL('../src/store.ts', import.meta.url).href;
  const code = `
    import { openStore } from ${JSON.stringify(module)};
    const { CONDUCTOR_TEST_ROOT: root, CONDUCTOR_TEST_ID: id } = process.env;
    await Bun.stdin.text();
    const ledger = openStore(root);
    try { ledger.reserve([id], id); console.log('reserved'); }
    catch (error) { if (!error.message.includes('冲突')) throw error; console.log('conflict'); }
    finally { ledger.close(); }
  `;
  const children = ids.map(id => Bun.spawn([process.execPath, '-e', code], {
    env: { ...process.env, CONDUCTOR_TEST_ROOT: root, CONDUCTOR_TEST_ID: id },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  }));
  for (const child of children) child.stdin.end();
  const results = await Promise.all(children.map(async child => {
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
    return stdout.trim();
  }));
  expect(results.sort()).toEqual(['conflict', 'reserved']);
  expect(store.view().tickets.map(ticket => ticket.status).sort()).toEqual(['ready', 'running']);
});

test('normalizes paths, rejects escapes and protects the conductor state', () => {
  const { root, store } = workspace();
  for (const path of ['.', '../sibling', 'assets/../other', 'C:asset', 'C:\\asset', '/asset', '\\\\host\\share',
    '.omp', '.omp/conductor/state.db', 'assets/face:stream', 'assets/face. ', 'assets/face ', 'assets/NUL.txt']) {
    expect(() => store.create(spec({ resources: [path] }))).toThrow();
  }
  expect(() => store.create(spec({ resources: [] }))).toThrow(/写入资源/);
  const assets = join(root, 'assets');
  mkdirSync(assets);
  symlinkSync(assets, join(root, 'shortcut'), 'junction');
  symlinkSync(join(root, '.omp', 'conductor'), join(root, 'ledger-alias'), 'junction');
  symlinkSync(temporaryRoot(), join(root, 'external'), 'junction');
  expect(() => store.create(spec({ resources: ['ledger-alias/state.db'] }))).toThrow(/协调器目录/);
  expect(() => store.create(spec({ resources: ['external/next.blend'] }))).toThrow(/工作区内/);

  const parent = store.create(spec({ resources: ['assets'] }));
  const alias = store.create(spec({ resources: ['shortcut/hero/new.blend'] }));
  const upper = store.create(spec({ resources: ['ASSETS/HERO/case.blend'] }));
  store.reserve([parent], 'writer');
  expect(() => store.reserve([alias], 'via-alias')).toThrow(/冲突/);
  if (process.platform === 'win32') {
    expect(() => store.create(spec({ resources: ['.OMP/Conductor/STATE.DB'] }))).toThrow(/协调器目录/);
    expect(() => store.reserve([upper], 'via-case')).toThrow(/冲突/);
  }
});

test('holds a submission until review settles, but read-only investigation can proceed', () => {
  const { store } = workspace();
  const producing = store.create(spec());
  const competing = store.create(spec({ resources: ['assets/hero/eyes'] }));
  const inspecting = store.create(spec({ access: 'inspect', resources: ['assets/hero/eyes'], role: 'modeler' }));
  const [worker, investigator] = store.reserve([producing, inspecting], 'phase-one');
  expect(investigator.phase).toBe('work');
  store.report(worker.member, submission);
  expect(() => store.reserve([competing], 'before-review')).toThrow(/冲突/);
  expect(() => store.cancel(producing, '试图跳过复核')).toThrow(/已经提交/);
  expect(() => store.revise(producing, spec({ resources: ['assets/replacement'] }))).toThrow(/不可修订/);

  const [reviewer] = store.reserve([producing], 'independent-review');
  expect(reviewer).toMatchObject({ phase: 'review', role: 'evaluator', version: worker.version });
  expect(reviewer.member).not.toBe(worker.member);
  expect(() => store.reserve([competing], 'during-review')).toThrow(/冲突/);
  store.report(reviewer.member, approval);
  expect(() => store.revise(producing, spec({ access: 'inspect', resources: [] }))).toThrow(/不可修订/);
  expect(store.reserve([competing], 'after-review')[0].phase).toBe('work');
});

test('dependencies only advance after approval and invalid edits leave the graph unchanged', () => {
  const { store } = workspace();
  const a = store.create(spec());
  const bPlan = spec({ resources: ['assets/wardrobe'], depends: [a] });
  const b = store.create(bPlan);
  const c = store.create(spec({ access: 'inspect', resources: [], depends: [b] }));
  expect(() => store.create(spec({ depends: ['missing'] }))).toThrow(/不存在/);
  expect(() => store.create(spec({ depends: [a, a] }))).toThrow(/重复/);
  expect(() => store.revise(a, spec({ depends: [a] }))).toThrow(/循环/);
  expect(() => store.revise(a, spec({ depends: [c] }))).toThrow(/循环/);
  expect(() => store.cancel(a, '试图跳过前置条件')).toThrow(/仍依赖/);
  expect(() => store.reserve([b], 'premature')).toThrow(/pending/);
  const [worker] = store.reserve([a], 'work');
  store.report(worker.member, submission);
  expect(() => store.reserve([b], 'unreviewed-dependency')).toThrow(/pending/);
  const [reviewer] = store.reserve([a], 'review');
  store.report(reviewer.member, approval);
  expect(store.view().tickets.map(ticket => [ticket.status, ticket.depends])).toEqual([
    ['done', []], ['ready', [a]], ['pending', [b]],
  ]);
  expect(() => store.revise(a, spec({ criteria: ['更改原来已通过的标准'] }))).toThrow(/不可修订/);
  expect(() => store.cancel(a, '试图取消已签收交付')).toThrow(/已经终结/);
  store.cancel(c, '不再需要下游调查');
  expect(() => store.revise(b, { ...bPlan, depends: [c] })).toThrow(/已取消/);
});

test('validates evidence, active membership, and the phase of each report', () => {
  const { store } = workspace();
  const id = store.create(spec());
  const [worker] = store.reserve([id], 'worker');
  expect(() => store.report(worker.member.toLowerCase(), submission)).toThrow(/没有当前版本/);
  expect(() => store.report(worker.member, approval)).toThrow(/阶段不符/);
  expect(() => store.report(worker.member, { ...submission, summary: ' ' })).toThrow(/摘要/);
  expect(() => store.report(worker.member, { ...submission, evidence: [' '] })).toThrow(/证据/);
  expect(() => store.report(worker.member, { ...submission, evidence: [] })).toThrow(/证据/);
  expect(store.view().tickets[0].active).toEqual(worker);
  store.report(worker.member, submission);
  expect(() => store.report(worker.member, submission)).toThrow(/没有当前版本/);
  const [reviewer] = store.reserve([id], 'reviewer');
  expect(() => store.report(reviewer.member, submission)).toThrow(/阶段不符/);
  expect(() => store.report(reviewer.member, { ...approval, evidence: [] })).toThrow(/证据/);
  expect(() => store.finish()).toThrow(/未验收/);
  store.report(reviewer.member, approval);
  expect(store.view().tickets[0].history.map(entry => [entry.member, entry.report?.outcome])).toEqual([
    [worker.member, 'submit'], [reviewer.member, 'pass'],
  ]);
});

test('reopening keeps live work reserved; confirmation and unblock resume the right phase', () => {
  const { root, store } = workspace();
  const id = store.create(spec());
  const competing = store.create(spec());
  const [oldWorker] = store.reserve([id], 'old-session');
  store.close();
  handles.delete(store);

  const resumed = connect(root);
  expect(resumed.view().tickets[0].active).toEqual(oldWorker);
  expect(() => resumed.reserve([id], 'new-session')).toThrow(/不能派发/);
  expect(() => resumed.reserve([competing], 'new-session')).toThrow(/冲突/);
  expect(() => resumed.interrupt(oldWorker.member, ' ')).toThrow(/停止依据/);
  resumed.interrupt(oldWorker.member, '旧成员已退出');
  expect(() => resumed.report(oldWorker.member, submission)).toThrow(/没有当前版本/);
  expect(() => resumed.reserve([id], 'new-session')).toThrow(/blocked/);
  resumed.unblock(id, '新成员可以重做');
  const [newWorker] = resumed.reserve([id], 'new-session');
  expect(newWorker.member).not.toBe(oldWorker.member);
  resumed.report(newWorker.member, submission);

  const [oldReviewer] = resumed.reserve([id], 'old-review');
  resumed.report(oldReviewer.member, { outcome: 'blocked', summary: '缺参照图' } as Report);
  expect(() => resumed.reserve([competing], 'stray-writer')).toThrow(/冲突/);
  resumed.unblock(id, '参照图已补齐');
  const [newReviewer] = resumed.reserve([id], 'new-review');
  expect(newReviewer).toMatchObject({ phase: 'review', version: oldReviewer.version });
  expect(newReviewer.member).not.toBe(oldReviewer.member);
  expect(() => resumed.report(oldReviewer.member, approval)).toThrow(/没有当前版本/);
  resumed.interrupt(newReviewer.member, '复核进程确认终止');
  expect(() => resumed.reserve([competing], 'stray-writer')).toThrow(/冲突/);
  resumed.unblock(id, '改派复核人');
  const [finalReviewer] = resumed.reserve([id], 'final-review');
  expect(finalReviewer).toMatchObject({ phase: 'review', version: oldReviewer.version });
  resumed.report(finalReviewer.member, approval);
  expect(resumed.reserve([competing], 'released-writer')[0].id).toBe(competing);
});

test('rejection requires a new submission and repeated failures cannot skip replanning', () => {
  const { store } = workspace();
  const original = spec();
  const id = store.create(original);
  const first = deliver(store, id, rejection);
  expect(store.view().tickets[0]).toMatchObject({ status: 'rework', failures: 1 });
  const second = deliver(store, id, rejection);
  expect(second.worker.version).toBeGreaterThan(first.worker.version);
  expect(() => store.report(first.reviewer.member, approval)).toThrow(/没有当前版本/);
  expect(() => store.reserve([id], 'repeat-without-diagnosis')).toThrow(/rework/);
  expect(() => store.revise(id, { ...original, title: '仅改标题', brief: `${original.brief} ` })).toThrow(/失败诊断/);
  expect(() => store.cancel(id, '试图取消后重建')).toThrow(/已经提交/);
  const secondPlan = { ...original, brief: '诊断：标定偏差。新方案：先重做正交标定，再修轮廓。' };
  store.revise(id, secondPlan);

  const third = deliver(store, id, rejection);
  expect(store.view().tickets[0]).toMatchObject({ status: 'escalated', failures: 3 });
  store.decide('仅记录讨论还不够，方案尚未改变');
  expect(() => store.reserve([id], 'escalated-without-replan')).toThrow(/escalated/);
  expect(() => store.unblock(id, '试图绕过升级')).toThrow(/不处于阻塞/);
  expect(() => store.revise(id, secondPlan)).toThrow(/失败诊断/);
  const thirdPlan = { ...original, brief: '诊断：旧参考图畸变。新方案：换经过校准的参照；复核双视角。' };
  store.revise(id, thirdPlan);
  expect(store.view().decisions).toEqual(expect.arrayContaining([
    expect.stringContaining(secondPlan.brief), expect.stringContaining(thirdPlan.brief),
  ]));
  const [worker] = store.reserve([id], 'replanned-work');
  expect(worker.version).toBeGreaterThan(third.worker.version);
  expect(() => store.report(third.reviewer.member, approval)).toThrow(/没有当前版本/);
  store.report(worker.member, submission);
  const [reviewer] = store.reserve([id], 'replanned-review');
  store.report(reviewer.member, approval);
  expect(store.view().tickets[0]).toMatchObject({ status: 'done', failures: 3 });
});

test('pause accepts outstanding results and closed goals survive a fresh start', () => {
  const root = temporaryRoot();
  const store = connect(root);
  expect(store.view().goal).toBe('');
  expect(() => store.create(spec())).toThrow(/先建立/);
  store.start('第一个目标');
  expect(() => store.start('重复启动')).toThrow(/未归档/);
  const cancelled = store.create(spec());
  store.cancel(cancelled, '不再需要这条路线');
  expect(() => store.finish()).toThrow(/没有已验收/);

  const id = store.create(spec());
  const [worker] = store.reserve([id], 'main');
  store.pause(true);
  store.report(worker.member, submission);
  expect(() => store.reserve([id], 'while-paused')).toThrow(/暂停/);
  expect(() => store.finish()).toThrow(/未验收/);
  store.pause(false);
  const [reviewer] = store.reserve([id], 'review');
  store.pause(true);
  store.report(reviewer.member, approval);
  store.finish();
  expect(store.view()).toMatchObject({ goal: '第一个目标', closed: true });
  expect(() => store.create(spec())).toThrow(/已归档/);
  expect(() => store.pause(false)).toThrow(/已归档/);

  const resumed = connect(root);
  resumed.start('另一个目标');
  expect(resumed.view()).toMatchObject({ goal: '另一个目标', paused: false, closed: false, tickets: [] });
  const next = resumed.create(spec());
  expect(next).not.toBe(id);
  const [newWorker] = resumed.reserve([next], 'main');
  expect(newWorker.member).toBe('Modeler-BuildCharacter-2');
  expect(() => resumed.report(worker.member, submission)).toThrow(/没有当前版本/);
  const db = new Database(join(root, '.omp', 'conductor', 'state.db'), { readonly: true });
  try {
    const archived = db.query<{ snapshot: string }, []>('SELECT snapshot FROM goals ORDER BY id LIMIT 1').get();
    expect(JSON.parse(archived!.snapshot).board).toMatchObject({ goal: '第一个目标', closed: true, tickets: [
      { id: cancelled, status: 'cancelled' }, { id, status: 'done', history: [{ member: worker.member }, { member: reviewer.member }] },
    ] });
  } finally {
    db.close();
  }
});

test('legacy LayerFS goals block changes while open and remain intact when archived', () => {
  const { root, store } = workspace();
  const id = store.create(spec());
  const historic = store.view();
  const head = 'a'.repeat(66);
  const layer = { project: 'project/history', main: head, branch: 'integration', head };
  const state = new Database(join(root, '.omp', 'conductor', 'state.db'));
  try {
    const snapshot = (closed: boolean) => JSON.stringify({ board: { ...historic, layer, closed } });
    const replace = state.query('UPDATE goals SET snapshot = ? WHERE id = 1');
    const snapshots = state.query<{ snapshot: string }, []>('SELECT snapshot FROM goals ORDER BY id');
    const open = snapshot(false);
    replace.run(open);

    const resumed = connect(root);
    expect(() => resumed.view()).toThrow(/未归档.*LayerFS/);
    expect(() => resumed.reserve([id], 'session')).toThrow(/未归档.*LayerFS/);
    expect(() => resumed.start('New project')).toThrow(/未归档.*LayerFS/);
    expect(snapshots.all()).toEqual([{ snapshot: open }]);

    const archived = snapshot(true);
    replace.run(archived);
    expect(resumed.view()).toEqual({ ...historic, closed: true });
    resumed.start('New project');
    const [worker] = resumed.reserve([resumed.create(spec())], 'local-session');
    expect(worker.session).toBe('local-session');
    expect(snapshots.all()[0].snapshot).toBe(archived);
  } finally {
    state.close();
  }
});

test('legacy isolation settings and the empty-parent explanation are not backend observations', () => {
  const { root, store } = nativeWorkspace();
  const state = new Database(join(root, '.omp', 'conductor', 'state.db'));
  try {
    const board = store.view();
    const isolation = { backend: 'rcopy', parent: 'seed', reason: '没有可用基线' };
    state.query('UPDATE goals SET snapshot = ?').run(JSON.stringify({ board: { ...board, native: { ...board.native, isolation } } }));
  } finally { state.close(); }
  expect(connect(root).view().native?.isolation).toEqual({
    configuredBackend: 'rcopy',
    parent: 'seed', seedReason: '没有可用基线',
  });
});

test('native reservations are atomic and isolate groups; only an attached lease can dispatch its own wave', () => {
  const { root, store } = nativeWorkspace();
  const other = connect(root);
  store.group('first');
  expect(() => store.group('short-pin', 'main', 'a'.repeat(12))).toThrow(/Git Commit/);
  store.group('second', 'main', initial);
  expect(nativeGroup(store, 'second').source).toEqual({ branch: 'main', head: initial });
  expect(store.view().native?.head).toBe(initial);
  expect(() => store.create(spec({ group: 'first', resources: ['nested/.GIT/config'] }))).toThrow(/Git 元数据/);
  const a = store.create(spec({ group: 'first' }));
  const b = store.create(spec({ group: 'first', resources: ['assets/hero/fit.blend'] }));
  const c = store.create(spec({ group: 'first', resources: ['assets/wardrobe'] }));
  const d = store.create(spec({ group: 'second' }));

  expect(() => other.reserve([a], coordinatorSid)).toThrow(/仅当前协调者/);
  connectCoordinator(store);
  expect(() => other.reserve([a], 'main-session')).toThrow(/仅当前协调者/);
  expect(() => other.reserve([a, d, b], coordinatorSid)).toThrow(/冲突/);
  expect(nativeGroup(store, 'first').lease).toBeUndefined();
  expect(nativeGroup(store, 'second').lease).toBeUndefined();
  if (process.platform === 'win32') {
    const caseAlias = store.create(spec({ group: 'first', resources: ['ASSETS/HERO/alternate'] }));
    expect(() => other.reserve([a, caseAlias], coordinatorSid)).toThrow(/冲突/);
  }
  const [worker, peer, distant] = store.reserve([a, c, d], coordinatorSid);
  const first = nativeGroup(other, 'first').lease!;
  const second = nativeGroup(other, 'second').lease!;
  expect(first).toMatchObject({ generation: 1, owner: coordinatorSid, state: 'granted', phase: 'work' });
  expect(first.cwd).toBeUndefined();
  expect(worker.member.startsWith(`${first.member}.`)).toBe(true);
  expect(peer.member.startsWith(`${first.member}.`)).toBe(true);
  expect(distant.member.startsWith(`${second.member}.`)).toBe(true);
  expect(first.member).not.toBe(second.member);

  const cwd = realpathSync.native(temporaryRoot());
  const otherCwd = realpathSync.native(temporaryRoot());
  expect(() => store.attachGroup(first.member, 'main-session', 'first-group', cwd, process.pid)).toThrow(/父会话/);
  expect(() => store.attachGroup(first.member, coordinatorSid, 'first-group', root, process.pid)).toThrow(/原项目/);
  expect(() => store.startBatch(first.member, 'first-group')).toThrow(/未获授权/);
  store.attachGroup(first.member, coordinatorSid, 'first-group', cwd, process.pid);
  expect(() => store.attachGroup(first.member, coordinatorSid, 'other-group', otherCwd, process.pid)).toThrow(/已绑定/);
  expect(() => store.attachGroup(second.member, coordinatorSid, 'other-group', cwd, process.pid)).toThrow(/独立/);
  store.attachGroup(second.member, coordinatorSid, 'second-group', otherCwd, process.pid);
  expect(() => store.startBatch(first.member, 'second-group')).toThrow(/未获授权/);
  expect(() => store.startBatch(first.member, 'first-group')).toThrow(/先绑定/);
  const revision = { branch: 'first', base: initial, head: initial };
  store.bind(worker.member, revision);
  store.bind(peer.member, revision);
  expect(() => store.bindExpert(worker.member, 'first-group', 'worker', cwd)).toThrow(/会话已绑定/);
  store.pause(true);
  expect(() => store.startBatch(first.member, 'first-group')).toThrow(/暂停/);
  store.pause(false);
  const wave = store.startBatch(first.member, 'first-group');
  expect(wave.map(item => item.member)).toEqual([worker.member, peer.member]);
  expect(() => other.startBatch(first.member, 'first-group')).toThrow(/已开始派工/);
  expect(() => store.bindExpert(worker.member, 'second-group', 'worker', cwd)).toThrow(/父会话/);
  expect(() => store.bindExpert(worker.member, 'first-group', 'worker', otherCwd)).toThrow(/继承本组/);
  store.bindExpert(worker.member, 'first-group', 'worker', cwd);
  expect(() => store.bindExpert(peer.member, 'first-group', 'worker', cwd)).toThrow(/会话已绑定/);
  expect(() => store.bindExpert(worker.member, 'first-group', 'intruder', cwd)).toThrow(/会话已绑定/);
  const free = store.create(spec({ group: 'first', resources: ['unrelated'] }));
  expect(() => other.reserve([free], coordinatorSid)).toThrow(/在途租约/);
  store.message({ from: worker.member, to: first.member, kind: 'peer', text: 'Group update', at: 1 });
  expect(other.view().messages?.at(-1)).toMatchObject({ from: worker.member, to: first.member });
});

test('native checkpoints compare the group head, and final handoff audits it separately from the worker pin', () => {
  const { root, store } = nativeWorkspace();
  connectCoordinator(store);
  store.group('assets');
  const writer = store.create(spec({ group: 'assets' }));
  const inspector = store.create(spec({ group: 'assets', access: 'inspect', resources: [] }));
  const assignments = store.reserve([writer, inspector], coordinatorSid);
  const [work, inspect] = assignments;
  const { lease, cwd } = startWave(store, assignments, 'work-group', { branch: 'assets', base: initial, head: initial });
  store.bindExpert(work.member, 'work-group', 'writer-session', cwd);
  store.bindExpert(inspect.member, 'work-group', 'inspector-session', cwd);
  expect(store.view().todos?.find(plan => plan.member === work.member)?.list[0].items[0].status).toBe('in_progress');

  expect(() => store.checkpoint(inspect.member, 'inspector-session', initial, changed)).toThrow(/生产派工/);
  expect(() => store.checkpoint(work.member, 'inspector-session', initial, changed)).toThrow(/未获授权/);
  const other = connect(root);
  other.checkpoint(work.member, 'writer-session', initial, changed);
  expect(() => store.checkpoint(work.member, 'writer-session', initial, integrated)).toThrow(/已变化/);
  expect(() => store.report(work.member, approval, changed, 'writer-session')).toThrow(/阶段不符/);
  expect(() => store.report(work.member, submission, changed, 'work-group')).toThrow(/未获授权/);
  expect(() => store.report(work.member, submission, initial, 'writer-session')).toThrow(/已变化/);
  store.report(work.member, submission, changed, 'writer-session');
  expect(nativeGroup(other, 'assets').lease).toMatchObject({ member: lease.member, state: 'active' });
  expect(() => other.report(inspect.member, submission, initial, 'inspector-session')).toThrow(/未审计/);
  expect(() => other.report(inspect.member, submission, initial, 'inspector-session', initial)).toThrow(/已变化/);
  other.report(inspect.member, submission, initial, 'inspector-session', changed);
  expect(nativeGroup(store, 'assets')).toMatchObject({
    lease: { member: lease.member, state: 'closed' },
    revision: { head: changed },
    frozen: { branch: 'assets', base: initial, head: changed },
  });
  expect(store.view().tickets[0].history[0]).toMatchObject({
    start: initial, commits: [changed], revision: { head: changed }, report: { outcome: 'submit' },
  });
  expect(store.view().todos?.find(plan => plan.member === inspect.member)?.list[0].items[0].status).toBe('completed');
  expect(() => store.checkpoint(work.member, 'writer-session', changed, integrated)).toThrow(/没有当前版本/);
});

test('native recovery keeps checkpoints, rotates leases, rejects stale sessions and verifies the frozen delivery independently', () => {
  const { root, store } = nativeWorkspace();
  connectCoordinator(store);
  store.group('assets');
  store.group('dependent');
  const id = store.create(spec({ group: 'assets' }));
  const dependent = store.create(spec({ group: 'dependent', depends: [id] }));
  const [oldWorker] = store.reserve([id], coordinatorSid);
  const before = startWave(store, [oldWorker], 'old-group', { branch: 'assets', base: initial, head: initial });
  store.bindExpert(oldWorker.member, 'old-group', 'old-worker', before.cwd);
  store.checkpoint(oldWorker.member, 'old-worker', initial, changed);
  store.close();
  handles.delete(store);

  const resumed = connect(root);
  expect(() => resumed.reserve([id], coordinatorSid)).toThrow(/不能派发/);
  expect(() => resumed.stopCoordinator(resumed.view().coordinator!.member, 'operator confirmed')).toThrow(/在途/);
  resumed.interrupt(oldWorker.member, 'Old process confirmed stopped');
  expect(resumed.view().todos?.find(plan => plan.member === oldWorker.member)?.list[0].items[0]).toMatchObject({
    status: 'blocked', reason: 'Old process confirmed stopped',
  });
  expect(nativeGroup(resumed, 'assets')).toMatchObject({ lease: { state: 'closed' }, revision: { head: changed } });
  resumed.stopCoordinator(resumed.view().coordinator!.member, 'Coordinator confirmed stopped');
  resumed.claimCoordinator('new-main-session', 'Main');
  connectCoordinator(resumed, 'new-coordinator');
  resumed.unblock(id, 'Continue from durable checkpoint');
  const [worker] = resumed.reserve([id], 'new-coordinator');
  const group = nativeGroup(resumed, 'assets');
  expect(group.lease).toMatchObject({ generation: 2, owner: 'new-coordinator', state: 'granted' });
  expect(group.lease!.member).not.toBe(before.lease.member);
  expect(group.previousLeases).toMatchObject([{ member: before.lease.member, cwd: before.cwd, state: 'closed' }]);
  expect(() => resumed.attachGroup(group.lease!.member, 'new-coordinator', 'replacement-group', before.cwd, process.pid)).toThrow(/独立/);
  expect(() => resumed.attachGroup(before.lease.member, coordinatorSid, 'late-group', before.cwd, process.pid)).toThrow(/没有当前租约/);
  expect(() => resumed.report(oldWorker.member, submission, changed, 'old-worker', changed)).toThrow(/没有当前版本/);
  expect(() => resumed.bind(worker.member, { branch: 'assets', base: initial, head: initial })).toThrow(/当前版本已变化/);
  const current = startWave(resumed, [worker], 'replacement-group', group.revision!);
  expect(() => resumed.bindExpert(worker.member, 'replacement-group', 'old-worker', current.cwd)).toThrow(/会话已绑定/);
  resumed.bindExpert(worker.member, 'replacement-group', 'replacement-worker', current.cwd);
  resumed.report(worker.member, submission, changed, 'replacement-worker', changed);

  const [review] = resumed.reserve(['assets'], 'new-coordinator');
  expect(review.phase).toBe('review');
  const frozen = nativeGroup(resumed, 'assets').frozen!;
  expect(() => resumed.bind(review.member, { ...frozen, head: initial })).toThrow(/不匹配/);
  const independent = startWave(resumed, [review], 'review-group', frozen);
  expect(() => resumed.bindExpert(review.member, 'review-group', 'reviewer', independent.cwd)).toThrow(/独立/);
  expect(() => resumed.bindExpert(review.member, 'review-group', 'reviewer', current.cwd)).toThrow(/独立/);
  resumed.bindExpert(review.member, 'review-group', 'reviewer', temporaryRoot());
  expect(() => resumed.checkpoint(review.member, 'reviewer', changed, integrated)).toThrow(/生产派工/);
  expect(() => resumed.report(review.member, submission, changed, 'reviewer')).toThrow(/阶段不符/);
  resumed.report(review.member, approval, changed, 'reviewer');
  expect(() => resumed.reserve([dependent], 'new-coordinator')).toThrow(/未集成/);

  const [verify] = resumed.reserve(['assets'], 'new-coordinator');
  expect(verify.phase).toBe('verify');
  expect(() => resumed.bind(verify.member, { branch: 'integration', base: changed, head: integrated })).toThrow(/已变化/);
  startWave(resumed, [verify], 'verify-group', { branch: 'integration', base: initial, head: integrated });
  resumed.bindExpert(verify.member, 'verify-group', 'verifier', temporaryRoot());
  expect(() => resumed.report(verify.member, approval, changed, 'verifier')).toThrow(/已变化/);
  resumed.report(verify.member, approval, integrated, 'verifier');
  expect(resumed.view().tickets.map(t => t.status)).toEqual(['done', 'ready']);
  expect(() => resumed.beginPublish()).toThrow(/未验收/);
  resumed.discard('dependent', 'Not needed after verification');
  expect(resumed.beginPublish()).toMatchObject({ backend: 'native', head: integrated, publishing: true });
  expect(() => resumed.finish(changed)).toThrow(/尚未确认/);
  resumed.finish(integrated);
  expect(resumed.view()).toMatchObject({ closed: true, native: { head: integrated, published: integrated }, coordinator: { state: 'stopped' } });
});

test('native publication conflicts can archive only the current frozen goal without marking it published', () => {
  const { root, store } = nativeWorkspace();
  connectCoordinator(store);
  store.group('assets');
  const id = store.create(spec({ group: 'assets', access: 'inspect', resources: [] }));
  const [worker] = store.reserve([id], coordinatorSid);
  const { cwd } = startWave(store, [worker], 'work-group', { branch: 'assets', base: initial, head: initial });
  store.bindExpert(worker.member, 'work-group', 'worker', cwd);
  store.report(worker.member, submission, initial, 'worker', initial);
  const [reviewer] = store.reserve(['assets'], coordinatorSid);
  startWave(store, [reviewer], 'review-group', nativeGroup(store, 'assets').frozen!);
  store.bindExpert(reviewer.member, 'review-group', 'reviewer', temporaryRoot());
  store.report(reviewer.member, approval, initial, 'reviewer');

  expect(() => store.archiveConflict(id, changed, 'Moved main')).toThrow(/不存在发布冲突/);
  store.beginPublish();
  const resumed = connect(root);
  expect(() => resumed.archiveConflict('stale-ticket', changed, 'Moved main')).toThrow(/项目已变更/);
  expect(() => resumed.archiveConflict(id, initial, 'Unchanged main')).toThrow(/不存在发布冲突/);
  resumed.archiveConflict(id, changed, 'Moved main');
  const archived = store.view();
  expect(archived).toMatchObject({
    closed: true,
    native: { branch: 'integration', head: initial, conflictingMain: changed },
    coordinator: { state: 'stopped' },
    tickets: [{ id, status: 'done' }],
  });
  expect(archived.native?.published).toBeUndefined();
  expect(archived.native?.publishing).toBeUndefined();
  expect(archived.decisions.at(-1)).toContain(`integration@${initial}`);
});
