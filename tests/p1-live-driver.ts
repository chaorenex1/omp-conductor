import { strict as assert } from 'node:assert';
import { isAbsolute, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { Driver, call, json, type Fixture, type Json, type Step, type ToolResult, type Turn } from './p0-driver.ts';

export const prompt = 'P0-fixture-command: exercise a disposable project through its publication and delivery tools.';
export const sessionEnd = Symbol('end native model session');
export type Script = AsyncGenerator<Step | typeof sessionEnd, void, ToolResult>;
export type Scripts = Record<string, () => Script>;

export function scripted(fixture: Fixture, scripts: Scripts, inspect?: (turn: Turn) => void) {
  const actors = new Map<string, Script>();
  return new Driver(fixture, async turn => {
    const { actor, previous } = turn;
    inspect?.(turn);
    let script = actors.get(actor);
    if (!script) {
      assert(scripts[actor], `Unplanned native actor: ${actor}`);
      script = scripts[actor]!();
      actors.set(actor, script);
    }
    const next = await script.next(previous!);
    if (next.done || next.value === sessionEnd) return;
    return next.value;
  });
}

export function object(value: unknown): Json {
  assert(value && typeof value === 'object' && !Array.isArray(value), `Expected object: ${JSON.stringify(value)}`);
  return value as Json;
}
export function string(value: unknown): string {
  assert(typeof value === 'string' && value, `Expected nonempty string: ${JSON.stringify(value)}`);
  return value;
}
export function rows(value: unknown): Json[] {
  assert(Array.isArray(value), `Expected array: ${JSON.stringify(value)}`);
  return value.map(object);
}
export function ok(result: ToolResult) {
  assert.notEqual(result.error, true, `${result.label}: ${result.text}`);
  return result.text;
}
export function content(result: ToolResult) {
  const output = ok(result);
  const event = output.lastIndexOf('\n{"conductorCollaboration":');
  return event < 0 ? output : output.slice(0, event);
}
export function payload(result: ToolResult) { return json(content(result)); }
export function rejected(result: ToolResult, expected: RegExp) {
  assert.equal(result.error, true, `${result.label} did not fail: ${result.text}`);
  assert.match(result.text, expected, result.label);
}
export const marked = (step: Step, label: string) => ({ ...step, label });
export function* run(step: Step) { return payload(yield step); }
export function* native(step: Step) { return ok(yield step); }
export function* snapshot(fixture: Fixture, step: Step) {
  const data = yield* run(step);
  fixture.evidence.snapshot('board', { label: step.label, ...data });
  return data;
}
export function result(driver: Driver, label: string) { return payload(driver.need(label)); }
export const arrived = (driver: Driver, label: string) => driver.until(label, () => driver.get(label));
export const finished = (driver: Driver, actor: string) => driver.until(`${actor} model completion`, () => driver.completed.has(actor) || undefined,
  actor === 'Coordinator' ? 60_000 : undefined);
export const project = (action: string, fields: Json = {}, label = action) => call('project', { action, ...fields }, label);
export const group = (name: string, fields: Json = {}) => call('group', { action: 'create', name, purpose: 'Disposable publication fixture', ...fields }, `group-${name}`);
export const ticket = (actor: string, name: string, groupId: string, fields: Json = {}) => call('ticket', {
  action: 'create', spec: { groupId, name, title: `Fixture ${actor}`, brief: `Record the work of ${name}.`, ...fields },
}, `ticket-${actor}`);
export const board = (label: string, fields: Json = {}) =>
  call(Object.keys(fields).some(key => !['id', 'groupId', 'executionId'].includes(key)) ? 'board_query' : 'board', fields, label);

export type NativeFixtureTask = { actor: string; name: string; task?: string; solutionSpace?: string };

export function launch(name: string, task: string, label = 'launch', solutionSpace = 'Use the disposable project and its native tools.') {
  return call('task', { context: 'Coordinate the current fixture in the real project.', tasks: [{ name, agent: 'task', task, solutionSpace }] }, label);
}

export function dispatch(label: string, tasks: NativeFixtureTask[], context = 'Work only on the disposable fixture.') {
  return call('task', { context, tasks: tasks.map(({ actor, name, task = 'Perform the fixture work.',
    solutionSpace = 'Use the mounted view.' }) => ({ name, task: `P0Actor_${actor}: ${task}`, solutionSpace })) }, label);
}
export const wait = (label: string) => call('wait', {}, label);
export const handoff = (label: string, outcome: 'ready' | 'submit' | 'blocked', fields: Json = {}) => call('handoff', {
  outcome, summary: `Fixture ${label}`, evidence: ['Independent observations are recorded in the fixture evidence.'], opKey: label, ...fields,
}, label);
export const branches = (overview: Json, id: string) => object(rows(overview.groups).find(group => group.groupId === id));
export const execution = (overview: Json, name: string) => object(rows(overview.executions).find(row => row.name === name));
export const receipt = (attemptId: string, key: string, label: string) => board(label, { action: 'receipt', attemptId, key });

function exactPaths(actual: unknown, expected: string[]) {
  assert(Array.isArray(actual));
  assert.deepEqual([...actual].sort(), [...expected].sort());
}

function batch(data: Json, paths: string[], submitted: boolean) {
  assert.equal(data.state, 'succeeded', JSON.stringify(data));
  assert.equal(data.outcome, submitted ? 'submit' : 'ready');
  assert.equal(data.sealed, submitted);
  exactPaths(data.paths, paths);
  string(data.batchId);
  assert.equal(data.treeRef, string(data.publishedRev));
  assert.equal(data.mainRev, data.publishedRev);
}

export function publication(data: Json, paths: string[], submitted = false) {
  batch(data, paths, submitted);
  assert(paths.length > 0);
  assert.equal(data.disposition, 'published', JSON.stringify(data));
  assert.notEqual(data.publishedRev, string(data.previousRev));
  return data;
}

export function reportOnly(data: Json, submitted = true) {
  batch(data, [], submitted);
  assert.equal(data.disposition, 'no_change', JSON.stringify(data));
  assert.equal(data.mainRev, string(data.previousRev));
  return data;
}

export function unchangedGit(fixture: Fixture, label: string, before: Json) {
  const now: Json = fixture.gitState(label);
  for (const key of ['identity', 'worktree', 'head', 'ref', 'ancestry', 'commit', 'refs', 'index', 'indexBytes', 'staged', 'untracked'] as const) {
    assert.deepEqual(now[key], before[key], `${label}: changed Git ${key}`);
  }
  return now;
}

export function assertFiles(fixture: Fixture, label: string, root: string, expected: Record<string, string | null>) {
  const files = fixture.evidence.observe(label, root, Object.keys(expected));
  for (const [path, value] of Object.entries(expected)) assert.equal(files[path]?.bytes ?? null, value, `${label}: ${path}`);
}

export function savedBoard(fixture: Fixture) {
  using db = new Database(join(fixture.cwd, '.omp', 'conductor', 'state.db'), { readonly: true });
  const row = db.query<{ snapshot: string }, []>('SELECT snapshot FROM goals ORDER BY id DESC LIMIT 1').get();
  assert(row, 'No live goal persisted by the launcher');
  return object(json(row.snapshot).board);
}

export function workspaceProvider(fixture: Fixture, label = 'mounted-provider') {
  const board = savedBoard(fixture);
  const workspace = object(board.workspace);
  const provider = object(workspace.provider);
  assert.equal(workspace.mode, fixture.evidence.mode);
  assert.equal(provider.state, 'mounted');
  const { pid } = provider;
  const instance = string(provider.instance), mountRoot = string(provider.mountRoot), rootIdentity = string(provider.rootIdentity);
  assert(typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0);
  assert(isAbsolute(mountRoot));
  assert(rootIdentity.startsWith(`${instance}:`));
  const epoch = workspace.runEpoch;
  assert(typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch > 0);
  const views = Object.fromEntries(rows(board.groups).flatMap(group => {
    if (!group.view) return [];
    const view = object(group.view);
    if (view.epoch !== epoch || view.generation !== group.mountGeneration) return [];
    return [[string(group.groupId), view] as const];
  }));
  const result = { pid, instance, mountRoot, rootIdentity, epoch, mode: workspace.mode, views };
  fixture.evidence.note('provider-mount-observed', { label, provider: result });
  return result;
}
