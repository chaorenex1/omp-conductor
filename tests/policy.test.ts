import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { active, batch, catalog, checkWorkerPath, editTargets, peer, workerTool } from '../src/policy.ts';
import type { Assignment, Board, Ticket } from '../src/model.ts';

const work: Assignment = { id: 'T01', member: 'Task-CheckAssets-2', phase: 'work', role: 'task', session: 'first', version: 2 };
const review: Assignment = { ...work, phase: 'review', member: 'Reviewer-VerifyAssets', role: 'reviewer' };
const t: Ticket = { id: 'T01', status: 'running', title: '复核目录', role: 'task', reviewer: 'reviewer',
  taskSummary: 'CheckAssets', reviewSummary: 'VerifyAssets',
  brief: '检查资源目录', criteria: ['有可核实输出'], access: 'produce', resources: ['src/data'], depends: [],
  history: [], active: work, failures: 0, version: 2 };
const board: Board = { goal: '检查资源', closed: false, paused: false, decisions: [], tickets: [t] };

test('agent messages cannot revive, cross sessions, broadcast or redirect to files', () => {
  expect(peer(board, 'first', work.member)).toBe('agent://Task-CheckAssets-2');
  for (const bad of ['all', `${work.member}/model`, `1/${work.member}`, `../${work.member}`, 'Main', `${work.member}?progress`]) {
    expect(() => peer(board, 'first', bad)).toThrow();
  }
  expect(() => peer(board, 'second', work.member)).toThrow();
  expect(() => peer({ ...board, tickets: [{ ...t, active: undefined }] }, 'first', work.member)).toThrow();
});

test('reviewer of a production ticket is read-only, and handoff ends all production tools', () => {
  const r = { ...t, active: review };
  expect(workerTool('bash', t, false)).toBe(true);
  expect(workerTool('read', r, false)).toBe(true);
  for (const name of ['bash', 'eval', 'edit', 'ast_edit', 'task', 'ticket', 'board', 'project', 'mcp-blender']) {
    expect(workerTool(name, r, false)).toBe(false);
    expect(workerTool(name, { ...t, access: 'inspect' }, false)).toBe(false);
  }
  for (const tool of ['board', 'task', 'ticket', 'project']) expect(workerTool(tool, t, false)).toBe(false);
  expect(workerTool('handoff', active(board, review.member), false)).toBe(false);
  const check = (path: string) => checkWorkerPath(board, r, process.cwd(), path, 'Main');
  check('agent://Main');
  expect(() => check('src/data/report')).toThrow();
  expect(() => check('agent://all')).toThrow();
});

test('native specialists require a bound revision and keep phase-specific tool access', () => {
  const binding = { revision: { branch: 'assets', base: 'a'.repeat(40), head: 'b'.repeat(40) }, sid: 'specialist-session' };
  expect(workerTool('read', { ...t, active: { ...work, revision: binding.revision } }, true)).toBe(false);
  expect(workerTool('read', { ...t, active: { ...work, sid: binding.sid } }, true)).toBe(false);
  const producer = { ...t, active: { ...work, ...binding } };
  for (const name of ['read', 'edit', 'ast_edit', 'bash', 'lsp']) {
    expect(workerTool(name, producer, true)).toBe(true);
  }
  for (const name of ['eval', 'task', 'mcp-blender']) expect(workerTool(name, producer, true)).toBe(false);
  const reviewer = { ...t, active: { ...review, ...binding } };
  const verifier = { ...t, active: { ...review, ...binding, phase: 'verify' as const } };
  expect(workerTool('lsp', reviewer, true)).toBe(true);
  expect(workerTool('bash', reviewer, true)).toBe(false);
  expect(workerTool('bash', verifier, true)).toBe(true);
  for (const assignment of [reviewer, verifier, { ...producer, access: 'inspect' as const }]) {
    for (const name of ['edit', 'ast_edit']) expect(workerTool(name, assignment, true)).toBe(false);
  }
});

test('direct edits respect path segments and reject internal protocols', () => {
  const check = (path: string) => checkWorkerPath(board, t, process.cwd(), path, 'Main');
  check('src/data/report.json');
  check(resolve('src/data/report.json'));
  for (const bad of ['src/data2/x', 'src/data/../private', 'proc://other/kill', '.omp/conductor/state.db', `agent://${work.member}`, 'agent://Main/model']) {
    expect(() => check(bad)).toThrow();
  }
});

test('edit authorization includes rename targets and rejects indeterminate payloads', () => {
  const moves = [
    { path: 'src/data/a', edits: [{ op: 'update', rename: 'private/b', diff: '@@\n-old\n+new' }] },
    { input: '*** Begin Patch\n*** Update File: src/data/a\n*** Move to: private/b\n@@\n-old\n+new\n*** End Patch' },
  ];
  for (const input of moves) {
    const paths = editTargets(input);
    expect(paths.has('private/b')).toBe(true);
    expect(() => { for (const path of paths) checkWorkerPath(board, t, process.cwd(), path); }).toThrow();
  }
  expect(() => editTargets({ paths: ['src/data/a'], input: 'unknown' })).toThrow();
});

test('junction below a permitted directory cannot redirect direct writes outside its lock', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-policy-'));
  try {
    mkdirSync(join(root, 'src/data'), { recursive: true });
    mkdirSync(join(root, 'private'));
    symlinkSync(join(root, 'private'), join(root, 'src/data/alias'), 'junction');
    expect(() => checkWorkerPath(board, t, root, 'src/data/alias/result')).toThrow();
  } finally {
    rmSync(root, { recursive: true });
  }
});

test('dispatch sends submission evidence to independent role, never stale roles or unrelated work', () => {
  const submission = { ...work, report: { outcome: 'submit' as const, summary: '已提交', evidence: ['proof-v2'] } };
  const blocked = { ...review, report: { outcome: 'blocked' as const, summary: '等待输入', evidence: [] } };
  const state = { ...board, tickets: [{ ...t, active: review, history: [submission, blocked, blocked, blocked] }] };
  const [item] = batch(state, [review]).tasks;
  expect(item.agent).toBe('reviewer');
  expect(item.name).toBe('Reviewer-VerifyAssets');
  expect(item.isolated).toBe(false);
  expect(item.task).toContain('proof-v2');
  expect(item.task).toContain('有可核实输出');
  expect(item.task).toContain('Do not make changes');
});

test('role discovery ignores unrelated prompt bullets and retains project specialists', () => {
  const roles = catalog('- `name`: param\n# Available Agents\n- `art-director` (tools: read): 审稿\n- `task`: worker');
  expect(Object.keys(roles)).toEqual(['art-director', 'task']);
});
