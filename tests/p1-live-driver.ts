import { strict as assert } from 'node:assert';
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
export const ticket = (actor: string, groupId: string, resources: string[], fields: Json = {}) => call('ticket', {
  action: 'create', spec: { groupId, title: `Fixture ${actor}`, brief: `P0Actor_${actor}: perform only the scripted fixture steps.`,
    taskSummary: `Fixture${actor}`, role: 'task', roleSource: 'temporary', roleLabel: 'Fixture expert',
    access: 'produce', criteria: ['Verify the scoped fixture files.'], resources, ...fields },
}, `ticket-${actor}`);
export const board = (label: string, fields: Json = {}) =>
  call(Object.keys(fields).some(key => key !== 'id' && key !== 'groupId') ? 'board_query' : 'board', fields, label);
export const ids = (d: Driver, ...actors: string[]) => actors.map(actor => string(result(d, `ticket-${actor}`).id));
export const dispatch = (d: Driver, label: string, ...actors: string[]) => call('task', { ids: ids(d, ...actors) }, label);
export const wait = (label: string) => call('wait', {}, label);
export const handoff = (label: string, outcome: 'ready' | 'submit' | 'blocked', fields: Json = {}) => call('handoff', {
  outcome, summary: `Fixture ${label}`, evidence: ['Independent observations are recorded in the fixture evidence.'], opKey: label, ...fields,
}, label);
export const branches = (overview: Json, id: string) => object(rows(overview.groups).find(group => group.groupId === id));
export const duty = (overview: Json, id: string) => object(rows(overview.tickets).find(ticket => ticket.id === id));
export const receipt = (attemptId: string, key: string, label: string) => board(label, { action: 'receipt', attemptId, key });

export function publication(data: Json, paths: string[], sealed = false) {
  assert.equal(data.state, 'succeeded', JSON.stringify(data));
  assert.equal(data.disposition, 'published', JSON.stringify(data));
  assert.equal(data.sealed, sealed);
  assert.deepEqual([...(data.paths as string[])].sort(), [...paths].sort());
  assert.notEqual(string(data.publishedRev), string(data.previousRev));
  assert.equal(data.treeRef, data.publishedRev);
  string(data.batchId);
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

const backends: Partial<Record<NodeJS.Platform, string>> = { win32: 'winfsp', linux: 'fuse3', darwin: 'macfuse' };

export function workspaceProvider(status: Json, backend = backends[process.platform]) {
  assert(backend, `No workspace provider for ${process.platform}`);
  const provider = object(status.provider);
  assert.equal(provider.backend, backend);
  assert.equal(status.recovery, undefined);
  return provider;
}

export function winfsp(status: Json) {
  return workspaceProvider(status, 'winfsp');
}
