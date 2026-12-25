// Opt-in, no model calls. Point LAYERFS_ROOT at a disposable Linux directory.
import type { ExtensionAPI, ExtensionCommandContext } from '@oh-my-pi/pi-coding-agent';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as z from '@oh-my-pi/omptype/zod';
import { formatConsole, registerConsole } from '../src/console.ts';
import { client, commit, exportTree, initialize, publish } from '../src/layerfs.ts';
import type { Report, Spec, Store } from '../src/model.ts';
import { openStore } from '../src/store.ts';
import { registerTeamTodo } from '../src/team-todo.ts';
import { handoff, prepare, registerWorkspace } from '../src/workspace.ts';

assert(process.env.LAYERFS_ROOT, 'Set LAYERFS_ROOT to a disposable Linux directory.');
const cwd = mkdtempSync(join(tmpdir(), 'conductor layer '));
const store = openStore(cwd);
const staleCwd = join(cwd, 'stale');
let staleStore: Store | undefined;
const spec: Spec = { title: 'Edit greeting', brief: 'Change greeting', criteria: ['checked text'], access: 'produce',
  resources: ['src'], taskSummary: 'EditGreeting', reviewSummary: 'CheckGreeting', role: 'worker', reviewer: 'reviewer', depends: [] };
function report(outcome: 'submit' | 'pass', summary: string, ...evidence: string[]): Report {
  return { outcome, summary, evidence };
}
interface TestTool {
  parameters: { parse(input: unknown): unknown };
  execute(...args: unknown[]): Promise<{ content: { text: string }[] }>;
}
const tools = new Map<string, TestTool>();
const registry: Pick<ExtensionAPI, 'zod' | 'registerTool'> = {
  zod: z,
  registerTool(tool) { tools.set(tool.name, tool as unknown as TestTool); },
};
registerWorkspace(registry as ExtensionAPI, directory => directory === staleCwd ? staleStore! : store);
registerTeamTodo(registry as ExtensionAPI, directory => directory === staleCwd ? staleStore! : store);
async function run(member: string, tool: string, input: Record<string, unknown>, directory = cwd) {
  const handler = tools.get(tool)!;
  const result = await handler.execute('call', handler.parameters.parse(input), undefined, undefined, { cwd: directory, agent: { id: member, kind: 'sub' } });
  return result.content[0].text;
}
async function dispatch(ids: string[], owner = store) {
  const assigned = owner.reserve(ids, 'session');
  await prepare(owner, assigned);
  return assigned;
}
async function groupAssignment(name: string, phase: 'review' | 'verify', lead: string, owner = store) {
  const assigned = await dispatch([name], owner);
  assert.equal(assigned.length, 1);
  const [assignment] = assigned;
  assert.equal(assignment.phase, phase);
  assert.equal(assignment.id, lead);
  return assignment;
}
const ticket = (id: string) => store.view().tickets.find(entry => entry.id === id)!;
const group = (name: string) => store.view().layer!.groups!.find(entry => entry.name === name)!;
const raw = (path: string) => ({ path: `${path}:raw` });
const bash = async (member: string, command: string) => JSON.parse(await run(member, 'bash', { command }));

try {
  mkdirSync(join(cwd, 'src'));
  const path = 'src/greeting.txt';
  const statusPath = 'src/status';
  const detailsPath = 'src/details.txt';
  const alternativePath = 'src/alternative.txt';
  const experimentPath = 'src/experiment.txt';
  writeFileSync(join(cwd, path), 'original\n');
  const layer = await initialize(cwd, 'auto');
  assert.deepEqual(await initialize(cwd, layer.project), layer);
  store.start('LayerFS integration', layer);
  const call = client(layer.project);
  const coordinator = store.claimCoordinator('root', 'Main');
  store.connectCoordinator(coordinator.member, 'session');
  store.group('auth');
  store.group('ui');
  const auth = store.create({ ...spec, group: 'auth', taskSummary: 'ImplementLogin', resources: ['login.ts'] });
  const peer = store.create({ ...spec, group: 'auth', taskSummary: 'CheckSession', resources: ['session.ts'] });
  const ui = store.create({ ...spec, group: 'ui', role: 'task', taskSummary: 'ShowLogin', resources: ['app.ts'] });
  const [author, colleague, consumer] = await dispatch([auth, peer, ui]);
  await run(author.member, 'team_todo', { op: 'init', items: ['实现接口', '验证登录'] });
  assert.match(await run(author.member, 'read', { path: '.', cursor: null }), /src\//);
  await run(author.member, 'write', { path: 'login.ts', content: 'export const login = true;' });
  await run(author.member, 'team_todo', { op: 'done', task: '实现接口' });
  for (const member of [colleague.member, consumer.member]) {
    const result = JSON.parse(await run(member, 'team_todo', { op: 'view', group: 'auth', ticket: auth }));
    assert.equal(result.plans[0].list[0].items[0].status, 'completed');
  }
  await assert.rejects(run(consumer.member, 'team_todo', { op: 'done', member: author.member, task: '验证登录' }), /只能修改自己/);
  await assert.rejects(run(consumer.member, 'write', { path: 'login.ts', content: 'wrong branch' }), /范围/);
  await assert.rejects(run(consumer.member, 'read', raw('login.ts')), /NotFound/);
  assert.equal(await run(colleague.member, 'read', raw('login.ts')), 'export const login = true;');
  for (const member of [author.member, colleague.member, consumer.member]) store.interrupt(member, '已停止隔离测试');
  store.discard('auth', '隔离测试，不发布');
  store.discard('ui', '隔离测试，不发布');
  const branchHead = async (branch: string) => commit(await call(['branch', 'get', branch]));

  store.group('greeting');
  const a = store.create({ ...spec, group: 'greeting', resources: [path, statusPath] });
  const b = store.create({ ...spec, group: 'greeting', title: 'Add greeting details', taskSummary: 'AddDetails',
    resources: [path, detailsPath] });
  const [one, two] = await dispatch([a, b]);
  const branch = one.revision!.branch;
  assert.equal(two.revision!.branch, branch);
  assert.notEqual(one.member, two.member);
  assert.equal(group('greeting').status, 'open');
  assert.deepEqual([ticket(a).status, ticket(b).status], ['running', 'running']);
  assert.equal(await run(two.member, 'read', raw(path)), 'original\n');
  await Promise.all([
    run(one.member, 'write', { path: statusPath, content: 'working\n' }),
    run(two.member, 'write', { path: detailsPath, content: 'details\n' }),
  ]);
  assert.equal(await run(two.member, 'read', raw(statusPath)), 'working\n');
  assert.equal(await run(one.member, 'read', raw(detailsPath)), 'details\n');
  await run(one.member, 'write', { path, content: 'hello\n' });
  const earlier = await branchHead(branch);
  await assert.rejects(run(two.member, 'write', { path, content: 'stale\n' }), /Conflict/);
  assert.equal(await branchHead(branch), earlier);
  assert.equal(await run(two.member, 'read', raw(path)), 'hello\n');
  await run(two.member, 'edit', { path, old_string: 'hello', new_string: '你好' });
  assert.equal(await run(one.member, 'read', raw(path)), '你好\n');
  assert.match(await run(one.member, 'grep', { pattern: '你好', path: null, cursor: null, limit: null, case: null, gitignore: null }), /greeting.txt:1:你好/);
  assert.match(await run(one.member, 'glob', { path: 'src/**/*.txt', cursor: null, limit: null, pattern: null, hidden: null, gitignore: null }), /src\/greeting.txt/);
  await assert.rejects(run(one.member, 'write', { path: 'outside', content: 'bad' }), /范围/);
  await assert.rejects(run(one.member, 'write', { path: detailsPath, content: 'bad' }), /范围/);
  await assert.rejects(run(one.member, 'read', raw('.omp/conductor/state.db')), /NotFound/);
  const executed = await bash(one.member, 'cat src/greeting.txt; echo done > src/status; exit 3');
  assert.equal(executed.exit_code, 3);
  assert.equal(executed.stdout, '你好\n');
  assert.equal(await run(two.member, 'read', raw(statusPath)), 'done\n');
  const beforeForbidden = await branchHead(branch);
  await assert.rejects(bash(one.member, 'echo dirty > src/status; echo forbidden > outside'), /outside/);
  assert.equal(await branchHead(branch), beforeForbidden);
  assert.equal(await run(two.member, 'read', raw(statusPath)), 'done\n');
  await assert.rejects(run(two.member, 'read', raw('outside')), /NotFound/);

  store.group('explore', 'greeting', earlier);
  const explore = store.create({ ...spec, group: 'explore', resources: [experimentPath] });
  const [explorer] = await dispatch([explore]);
  assert.notEqual(explorer.revision!.branch, branch);
  assert.equal(explorer.revision!.head, earlier);
  assert.equal(await run(explorer.member, 'read', raw(path)), 'hello\n');
  await run(explorer.member, 'write', { path: experimentPath, content: 'exploration\n' });
  await handoff(store, explorer.member, report('submit', 'Historical experiment', experimentPath));
  store.discard('explore', 'Keep the greeting group');
  assert.equal(group('explore').status, 'discarded');
  assert.equal(ticket(explore).status, 'cancelled');
  assert.throws(() => store.reserve(['explore'], 'session'));

  store.group('competing');
  const c = store.create({ ...spec, group: 'competing', resources: [path] });
  const d = store.create({ ...spec, group: 'competing', title: 'Add alternative', taskSummary: 'AddAlternative',
    resources: [alternativePath] });
  const [rival, alternative] = await dispatch([c, d]);
  assert.notEqual(rival.revision!.branch, branch);
  assert.equal(alternative.revision!.branch, rival.revision!.branch);
  assert.equal(await run(rival.member, 'read', raw(path)), 'original\n');
  await run(rival.member, 'write', { path, content: 'incompatible\n' });
  await run(alternative.member, 'write', { path: alternativePath, content: 'unintegrated\n' });
  await handoff(store, rival.member, report('submit', 'Competing greeting', path));
  await handoff(store, alternative.member, report('submit', 'Initial alternative', alternativePath));
  const competingReview = await groupAssignment('competing', 'review', c);
  assert.equal(await run(competingReview.member, 'read', raw(path)), 'incompatible\n');
  assert.equal(await run(competingReview.member, 'read', raw(alternativePath)), 'unintegrated\n');
  await handoff(store, competingReview.member, report('pass', 'Reviewed competing group', path, alternativePath));

  const greetingSubmit = report('submit', 'Greeting and shell status', path, statusPath);
  const detailsSubmit = report('submit', 'Greeting details', detailsPath);
  await handoff(store, one.member, greetingSubmit);
  assert.equal(ticket(a).status, 'submitted');
  assert.throws(() => store.reserve(['greeting'], 'session'));
  await handoff(store, two.member, detailsSubmit);
  assert.deepEqual([ticket(a).status, ticket(b).status], ['submitted', 'submitted']);
  assert.deepEqual(ticket(a).history.at(-1)?.report, greetingSubmit);
  assert.deepEqual(ticket(b).history.at(-1)?.report, detailsSubmit);
  const reviewer = await groupAssignment('greeting', 'review', a);
  const frozen = group('greeting').frozen!;
  assert.equal(reviewer.revision!.head, frozen.head);
  assert.equal(await branchHead(branch), frozen.head);
  assert.equal(group('greeting').status, 'reviewing');
  assert.deepEqual([ticket(a).status, ticket(b).status], ['reviewing', 'submitted']);
  // Move the working branch only after the review assignment has bound its snapshot.
  await call(['file', 'write', branch, `/${path}`], 'unreviewed\n');
  assert.notEqual(await branchHead(branch), frozen.head);
  assert.equal(await run(reviewer.member, 'read', raw(path)), '你好\n');
  assert.equal(await run(reviewer.member, 'read', raw(detailsPath)), 'details\n');
  await assert.rejects(run(reviewer.member, 'write', { path, content: 'bad' }), /不可/);
  const reviewed = report('pass', 'Reviewed both deliveries', path, statusPath, detailsPath);
  await handoff(store, reviewer.member, reviewed);
  assert.equal(group('greeting').status, 'approved');
  assert.deepEqual([ticket(a).status, ticket(b).status], ['approved', 'submitted']);
  assert.deepEqual(ticket(a).history.at(-1)?.report, reviewed);

  const validator = await groupAssignment('greeting', 'verify', a);
  assert.equal(group('greeting').status, 'verifying');
  console.log(formatConsole(store.view(), 'team'));
  console.log(formatConsole(store.view(), 'groups'));
  console.log(formatConsole(store.view(), 'reviews', 'greeting'));
  const verified = await bash(validator.member, 'cat src/greeting.txt; echo tampered > src/greeting.txt');
  assert.equal(verified.stdout, '你好\n');
  assert.equal(await run(validator.member, 'read', raw(path)), '你好\n');
  assert.equal(await branchHead(validator.revision!.branch), validator.revision!.head);
  const integrated = report('pass', 'Integrated greeting and details', path, statusPath, detailsPath);
  await handoff(store, validator.member, integrated);
  assert.equal(group('greeting').status, 'done');
  assert.deepEqual([ticket(a).status, ticket(b).status], ['done', 'done']);
  assert.deepEqual(ticket(a).history.map(entry => entry.phase), ['work', 'review', 'verify']);
  assert.deepEqual(ticket(b).history.map(entry => entry.phase), ['work']);
  assert.deepEqual(ticket(a).history.at(-1)?.report, integrated);
  const integrationHead = store.view().layer!.head;
  assert.equal(integrationHead, validator.revision!.head);

  await assert.rejects(dispatch(['competing']), /Conflict/);
  assert.deepEqual([ticket(c).status, ticket(d).status], ['rework', 'rework']);
  assert.equal(store.view().layer!.head, integrationHead);
  const [retry, retryAlternative] = await dispatch([c, d]);
  assert.equal(retry.revision!.branch, retryAlternative.revision!.branch);
  assert.equal(retry.revision!.head, integrationHead);
  assert.equal(await run(retry.member, 'read', raw(path)), '你好\n');
  await handoff(store, retry.member, report('submit', 'Kept integrated greeting', path));
  await run(retryAlternative.member, 'write', { path: alternativePath, content: 'resolved\n' });
  const resolved = report('submit', 'Resolved alternative', alternativePath);
  await handoff(store, retryAlternative.member, resolved);
  assert.deepEqual(ticket(d).history.at(-1)?.report, resolved);
  const review = await groupAssignment('competing', 'review', c);
  assert.equal(await run(review.member, 'read', raw(alternativePath)), 'resolved\n');
  await handoff(store, review.member, report('pass', 'Reviewed reworked group', path, alternativePath));
  const check = await groupAssignment('competing', 'verify', c);
  assert.equal(await run(check.member, 'read', raw(path)), '你好\n');
  assert.equal(await run(check.member, 'read', raw(alternativePath)), 'resolved\n');
  await handoff(store, check.member, report('pass', 'Integrated alternative', path, alternativePath));
  assert.equal(group('competing').status, 'done');
  assert.deepEqual([ticket(c).status, ticket(d).status], ['done', 'done']);

  // Prepare both publications against the same main head before either publishes.
  mkdirSync(staleCwd);
  const stale = openStore(staleCwd);
  staleStore = stale;
  stale.start('Stale main', layer);
  stale.group('stale');
  const staleId = stale.create({ ...spec, group: 'stale', resources: [path] });
  const [staleWorker] = await dispatch([staleId], stale);
  await run(staleWorker.member, 'write', { path, content: 'stale main\n' }, staleCwd);
  await handoff(stale, staleWorker.member, report('submit', 'Second coordinator greeting', path));
  const staleReview = await groupAssignment('stale', 'review', staleId, stale);
  const stalePass = report('pass', 'Checked second coordinator greeting', path);
  await handoff(stale, staleReview.member, stalePass);
  const staleCheck = await groupAssignment('stale', 'verify', staleId, stale);
  assert.equal(await run(staleCheck.member, 'read', raw(path), staleCwd), 'stale main\n');
  await handoff(stale, staleCheck.member, stalePass);
  const stalePinned = stale.beginPublish();
  const pinned = store.beginPublish();
  assert.equal(stalePinned.main, pinned.main);
  await call(['file', 'write', pinned.branch, `/${path}`], 'wrong version\n');
  const published = await publish(pinned);
  assert.equal(await publish(pinned), published);
  store.finish(published);
  assert(store.view().closed);
  assert.equal(store.view().layer?.published, published);
  const out = join(cwd, 'export');
  mkdirSync(out);
  await exportTree(store.view().layer!, out);
  assert.equal(readFileSync(join(out, path), 'utf8'), '你好\n');
  assert.equal(readFileSync(join(out, alternativePath), 'utf8'), 'resolved\n');
  assert.equal(readFileSync(join(out, detailsPath), 'utf8'), 'details\n');
  assert.equal(readFileSync(join(out, statusPath), 'utf8'), 'done\n');
  assert.equal(readFileSync(join(cwd, path), 'utf8'), 'original\n');
  for (const excluded of [experimentPath, 'outside', '.omp/conductor']) assert(!existsSync(join(out, excluded)), excluded);
  console.log(formatConsole(store.view(), 'progress'));
  await assert.rejects(publish(stalePinned), /Conflict/);
  let archive: (reason: string) => Promise<void> = async () => assert.fail('missing archive command');
  let consent = false;
  const commands: Pick<ExtensionAPI, 'registerCommand'> = {
    registerCommand(name, command) {
      if (name !== 'archive-conflict') return;
      archive = async reason => {
        await command.handler(reason, { cwd: staleCwd, agent: { kind: 'main' }, hasUI: true, mode: 'tui', isIdle: () => true,
          ui: { confirm: async () => consent, notify: console.log } } as unknown as ExtensionCommandContext);
      };
    },
  };
  registerConsole(commands as ExtensionAPI, () => stale);
  await archive('preserve main');
  assert(!stale.view().closed);
  consent = true;
  await archive('preserve main');
  const archived = stale.view();
  assert(archived.closed);
  assert.equal(archived.layer?.conflictingMain, published);
  assert.equal(archived.layer?.branch, stalePinned.branch);
  assert.equal(archived.layer?.head, stalePinned.head);
  assert(!archived.layer?.published);
  assert.equal(await branchHead('main'), published);
  console.log(formatConsole(archived, 'progress'));
  stale.start('Next goal', await initialize(staleCwd, layer.project));
  assert.equal(stale.view().layer?.main, published);
  console.log('PASS: real LayerFS, shared groups, scoped tools, frozen review, rework, publication and archive.');
} finally {
  staleStore?.close();
  store.close();
  rmSync(cwd, { recursive: true, force: true });
}
