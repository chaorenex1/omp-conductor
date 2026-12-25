import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audit, candidate } from '../src/layerfs.ts';
import type { Report, Ticket } from '../src/model.ts';
import { batch, workerTool } from '../src/policy.ts';
import { groupOf } from '../src/groups.ts';
import { openStore } from '../src/store.ts';

const spec: Ticket = {
  id: 'A', status: 'ready', role: 'worker', reviewer: 'reviewer', taskSummary: 'UpdateAPI', reviewSummary: 'VerifyAPI',
  version: 1, failures: 0, history: [], access: 'produce', title: 'Update API', brief: 'Change src/api',
  group: 'auth', criteria: ['type checks'], resources: ['src/api'], depends: [],
};
const base = 'a'.repeat(66), head = 'b'.repeat(66), merged = 'c'.repeat(66);
const layer = { project: 'store/test', main: base, branch: 'main', head: base };
const revision = { branch: 'work', base, head };
const submit: Report = { outcome: 'submit', summary: 'changed route', evidence: ['src/api/routes.ts'] };
const pass: Report = { outcome: 'pass', summary: 'verified', evidence: ['type checks pass'] };

test('audit rejects forbidden changes on later pages, loops, and unrelated snapshots', async () => {
  const page = { from: base, to: head, items: [{ path: '/src/api/routes.ts' }], next_cursor: 'next' };
  await expect(audit(async args => args.includes('next') ? { ...page, items: [{ path: '/src/api2/key' }] } : page, spec, revision)).rejects.toThrow('src/api2/key');
  await expect(audit(async () => page, spec, revision)).rejects.toThrow('游标');
  await expect(audit(async () => ({ ...page, to: merged }), spec, revision)).rejects.toThrow('版本');
  for (const path of ['/src/api/../../secret', '/src/api\\secret', '/src/api/../api2', '/.omp/conductor/state.db']) {
    await expect(audit(async () => ({ ...page, items: [{ path }] }), spec, revision)).rejects.toThrow('范围');
  }
});

test('a parent directory timestamp is allowed, but broader metadata, siblings and incomplete overlays are not', async () => {
  const row = { path: '/src', type: 'dir', change: 'mtime' };
  const page = { from: base, to: head, items: [row, { path: '/src/api/index.ts', type: 'file', change: 'added' }] };
  await audit(async () => page, spec, revision);
  for (const invalid of [{ ...row, change: 'modified' }, { ...row, path: '/lib' }, { ...row, type: 'symlink' }]) {
    await expect(audit(async () => ({ ...page, items: [invalid] }), spec, revision)).rejects.toThrow('范围');
  }
  await expect(audit(async () => ({ ...page, partial: true }), spec, revision, 'host:worker')).rejects.toThrow('不完整');
});

test('an automatic overwrite is not an acceptable integration', async () => {
  await expect(candidate(async args => args[1] === 'fork' ? { commit: head } : { commit: merged, overwritten_count: 1 }, layer, spec, revision)).rejects.toThrow('Conflict');
});

test('one group review and verification gate downstream tickets across restart', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-snapshot-'));
  let store = openStore(root);
  try {
    store.start('LayerFS', layer);
    store.group('auth');
    store.group('ui');
    store.group('old-main', 'main', base);
    const a = store.create(spec), b = store.create(spec), c = store.create({ ...spec, group: 'ui', depends: [a] });
    const [worker, other] = store.reserve([a, b], 'session');
    expect(() => store.report(worker.member, submit)).toThrow('绑定');
    store.bind(worker.member, { ...revision, head: base });
    store.advance(worker.member, base, head);
    expect(() => store.report(worker.member, submit, base)).toThrow('版本');
    const running = store.view().tickets[0];
    for (const tool of ['eval', 'lsp', 'ast_edit', 'mcp-custom']) expect(workerTool(tool, running, true)).toBe(false);
    expect(workerTool('bash', running, true)).toBe(true);
    store.report(worker.member, submit, head);
    expect(() => store.reserve([a], 'session')).toThrow('整体验收');
    expect(() => store.reserve(['auth'], 'session')).toThrow('交件');
    store.bind(other.member, revision);
    store.report(other.member, { ...submit, evidence: ['second member evidence'] }, head);
    const [review] = store.reserve(['auth'], 'session');
    expect(() => store.create(spec)).toThrow('冻结');
    const task = batch(store.view(), [review]).tasks[0].task;
    expect(task).toContain('second member evidence');
    expect(task).toContain('src/api/routes.ts');
    expect(() => store.bind(review.member, { ...revision, head: merged })).toThrow('交付版本');
    store.bind(review.member, revision);
    expect(workerTool('bash', store.view().tickets[0], true)).toBe(false);
    store.report(review.member, pass, head);
    expect(() => store.reserve([c], 'session')).toThrow('跨组依赖');
    const [check] = store.reserve(['auth'], 'session');
    store.interrupt(check.member, 'stopped');
    store.close();
    store = openStore(root);
    store.unblock(a, 'restart');
    const [retry] = store.reserve(['auth'], 'new');
    expect(retry.phase).toBe('verify');
    store.bind(retry.member, { base, branch: 'merge', head: merged });
    expect(workerTool('edit', store.view().tickets[0], true)).toBe(false);
    expect(workerTool('bash', store.view().tickets[0], true)).toBe(true);
    store.report(retry.member, pass, merged);
    expect(store.view().tickets[2].status).toBe('ready');
    const depends = [a];
    expect(() => store.create({ ...spec, group: 'old-main', depends })).toThrow('跨组依赖');
    const old = store.create({ ...spec, group: 'old-main' });
    const [explorer] = store.reserve([old], 'new');
    store.bind(explorer.member, { branch: 'historic', base, head: base });
    expect(() => store.create({ ...spec, group: 'old-main', depends })).toThrow('跨组依赖');
    store.interrupt(explorer.member, 'stopped');
    store.discard('old-main', 'obsolete');
    store.group('current', 'integration', merged);
    const next = store.create({ ...spec, group: 'current', depends });
    expect(store.view().tickets.find(t => t.id === next)?.status).toBe('ready');
    store.discard('current', 'alternative');
    expect(store.view().tickets.slice(0, 2).map(t => t.status)).toEqual(['done', 'done']);
    expect(() => store.discard('auth', 'too late')).toThrow('终结');
    store.discard('ui', 'out of scope');
    expect(() => store.finish()).toThrow('发布');
    expect(store.beginPublish().head).toBe(merged);
    expect(() => store.create(spec)).toThrow('冻结');
    expect(store.beginPublish().head).toBe(merged);
    store.finish('published');
    expect(store.view().layer?.published).toBe('published');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('replacement and dynamically added collaborators share the last confirmed head, including reversed receipts', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-team-'));
  const store = openStore(root);
  try {
    store.start('auth', layer);
    store.group('auth');
    const a = store.create(spec), b = store.create(spec);
    const [first, second] = store.reserve([a, b], 'session');
    store.bind(first.member, { ...revision, head: base });
    expect(() => store.bind(second.member, { ...revision, branch: 'wrong' })).toThrow('其他分支');
    store.bind(second.member, { ...revision, head: base });
    store.advance(second.member, head, merged);
    store.advance(first.member, base, head);
    const current = groupOf(store.view(), 'auth');
    expect(current.revision?.head).toBe(merged);
    expect(current.pending).toBeUndefined();
    store.interrupt(first.member, 'worker stopped');
    store.revise(a, { ...spec, role: 'replacement' });
    store.unblock(a, 'replacement available');
    const c = store.create({ ...spec, depends: [b] });
    expect(() => store.reserve([c], 'session')).toThrow('pending');
    store.report(second.member, submit, merged);
    const [replacement, extra] = store.reserve([a, c], 'session');
    expect(replacement.role).toBe('replacement');
    store.bind(replacement.member, current.revision!);
    expect(store.view().tickets[0].active?.revision?.head).toBe(merged);
    expect(() => store.discard('auth', 'busy')).toThrow('执行');
    store.interrupt(extra.member, 'stopped');
    store.cancel(c, 'not needed');
    store.report(replacement.member, submit, merged);
    const [review] = store.reserve(['auth'], 'session');
    store.bind(review.member, current.revision!);
    store.report(review.member, { ...pass, outcome: 'reject' }, merged);
    expect(store.view().tickets.map(t => t.status)).toEqual(['rework', 'rework', 'cancelled']);
    expect(groupOf(store.view(), 'auth').revision).toEqual(current.revision);
    expect(groupOf(store.view(), 'auth').frozen).toBeUndefined();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('group dependencies cannot deadlock or silently discard required work', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-deps-'));
  const store = openStore(root);
  try {
    store.start('groups', layer);
    store.group('auth');
    store.group('ui');
    const auth = store.create(spec);
    const ui = store.create({ ...spec, group: 'ui', depends: [auth] });
    expect(() => store.create({ ...spec, depends: [ui] })).toThrow('循环');
    expect(() => store.discard('auth', 'required')).toThrow('依赖');
    expect(() => store.group('alt', 'auth', base)).toThrow('分支');
    store.group('alt', 'main', base);
    expect(groupOf(store.view(), 'alt').source).toEqual({ branch: 'main', head: base });
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
