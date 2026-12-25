import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { RESERVED_AGENT_IDS } from '@oh-my-pi/pi-coding-agent/session/artifacts-dir-entries';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Report, Spec, Store } from '../src/model.ts';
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
