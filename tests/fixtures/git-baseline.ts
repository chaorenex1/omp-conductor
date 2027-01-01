import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as zod from '@oh-my-pi/omptype/zod';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { getBundledAgent } from '@oh-my-pi/pi-coding-agent/task/agents';
import type { ExecutorOptions } from '@oh-my-pi/pi-coding-agent/task/executor';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import registerSharedHost from '../../src/host/extension.ts';
import { identifyNativeTask, nativeDispatchName, routeSubprocess, stageNativeTaskItems, type Route } from '../../src/host/route.ts';
import { listTeams, openWorkspaceStore, teamNameOf } from '../../src/storage/workspace-store.ts';
import { connectCoordinatorProvider, type CoordinatorProvider } from '../../src/workspace/provider.ts';

export const control = (root: string) => join(root, '.omp', 'conductor');
export const bytes = (cwd: string, file: string) => readFileSync(join(cwd, file));
export const text = (cwd: string, file: string) => bytes(cwd, file).toString();
export const git = (root: string, ...args: string[]) => execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
  maxBuffer: 16 * 1024 * 1024, env: gitEnv, windowsHide: true,
});
export const gitText = (root: string, ...args: string[]) => git(root, ...args).toString().trimEnd();
export const gitStatus = (root: string, ...args: string[]) => spawnSync('git', ['--no-optional-locks', '-C', root, ...args],
  { env: gitEnv, windowsHide: true }).status;
const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' };

export function file(root: string, path: string, content: string | Buffer) {
  const target = join(root, path);
  const parent = dirname(target);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
  writeFileSync(target, content);
}

export function repository(root: string, files?: Record<string, Buffer | string>) {
  git(root, 'init', '-q', '-b', 'fixture', '--template=');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'config', 'gc.auto', '0');
  if (!files) return;
  for (const [path, value] of Object.entries(files)) file(root, path, value);
  git(root, 'add', '--force', '.');
  commit(root);
}

export function commit(root: string) {
  git(root, '-c', 'user.name=Baseline Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  return gitText(root, 'rev-parse', 'HEAD');
}

export function sandbox() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-git-baseline-')));
  return { dir, folder(name = 'project') {
    const root = join(dir, name);
    mkdirSync(root, { recursive: true });
    return root;
  }, [Symbol.dispose]() { rmSync(dir, { recursive: true, force: true }); } };
}

export async function withEnvironment<T>(changes: Record<string, string>, run: () => Promise<T>) {
  const before = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]]));
  Object.assign(process.env, changes);
  try { return await run(); }
  finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export interface Host {
  ctx: ExtensionContext;
  observeWorkspace?(): Pick<CoordinatorProvider, 'status' | 'stats' | 'inspect' | 'capture'>;
  event(name: string, event?: object): Promise<unknown>;
  execute(name: string, args: unknown, call?: string): Promise<unknown>;
  command(name: string, args: string): Promise<void>;
}

// Only the SDK registration and the model's turn are supplied by the fixture. The
// task routing, worker, tools, native provider, session admission and cleanup are real.
function host(cwd: string, agent: ExtensionContext['agent'], notify: (message: string, kind: string) => void = () => {}): Host {
  type Handler = (event: never, ctx: ExtensionContext) => unknown;
  const events = new Map<string, Handler[]>();
  const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): Promise<void> }>();
  const tools = new Map<string, { name: string; execute(...args: unknown[]): Promise<{ details?: unknown }> }>();
  let active = ['task', 'read', 'write', 'bash', 'eval'];
  const pi = { zod, sendMessage() {}, getActiveTools: () => active, setActiveTools: (value: string[]) => { active = value; },
    registerTool: (tool: { name: string; execute(...args: unknown[]): Promise<{ details?: unknown }> }) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: { handler(args: string, ctx: ExtensionContext): Promise<void> }) => commands.set(name, command),
    on(name: string, callback: Handler) {
      const handlers = events.get(name);
      if (handlers) handlers.push(callback);
      else events.set(name, [callback]);
    },
  } as unknown as ExtensionAPI;
  const sid = crypto.randomUUID();
  const ctx = { cwd, agent, sessionManager: { getSessionId: () => sid }, ui: { setStatus() {}, notify },
    getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
  registerSharedHost(pi);
  return { ctx,
    async event(name, event = {}) {
      const handlers = events.get(name);
      if (!handlers) return;
      if (name === 'session_shutdown') {
        const failures = (await Promise.allSettled(handlers.map(async handler => handler(event as never, ctx))))
          .flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'Fixture session shutdown failed');
        return;
      }
      let result: unknown;
      for (const handler of handlers) {
        const value = await handler(event as never, ctx);
        if (value !== undefined) result = value;
      }
      return result;
    },
    execute: async (name, args, call = crypto.randomUUID()) => (await tools.get(name)!.execute(call, args, undefined, undefined, ctx)).details,
    command: async (name, args) => commands.get(name)!.handler(args, ctx) };
}

async function runHost<T>(session: Host, enter: () => Promise<T>) {
  await session.event('session_start');
  let result: T;
  try { result = await enter(); }
  catch (error) {
    try { await session.event('session_shutdown'); }
    catch (shutdown) { throw new AggregateError([error, shutdown], 'Fixture action and shutdown failed', { cause: error }); }
    throw error;
  }
  await session.event('session_shutdown');
  return result;
}

type Task = { name: string; task: string };
export const item = (name: string): Task => ({ name, task: `Inspect or edit the mounted baseline for ${name}.` });

export function dispatch(parent: Host, items: Task[], enter: (child: Host, index: number) => Promise<void>) {
  const agent = getBundledAgent('task')!;
  const main = parent.ctx;
  const callId = crypto.randomUUID();
  const sid = main.sessionManager.getSessionId();
  stageNativeTaskItems(sid, callId, items, items.map(() => ({ agent })), task => task.task!);
  return items.map((task, index) => {
    const id = `${main.agent.id}.${nativeDispatchName(sid, task.name)}`;
    const options = { id, cwd: main.cwd, parentAgentId: main.agent.id, parentToolCallId: callId, index, agent,
      taskDepth: main.agent.depth, task: task.task } as ExecutorOptions;
    identifyNativeTask(options, { session: { sessionManager: main.sessionManager }, invocationKind: 'task',
      assignment: task.task }, { agent }, task);
    return routeSubprocess(async options => {
      const { cwd, conductorRoute } = options as ExecutorOptions & { conductorRoute?: Route };
      const child = host(cwd, { id, kind: 'sub', depth: main.agent.depth + 1, parentId: main.agent.id, name: agent.name });
      let observer: CoordinatorProvider | undefined;
      if (conductorRoute?.kind === 'coordinator') {
        child.observeWorkspace = () => (observer ??= connectCoordinatorProvider(conductorRoute.provider));
      }
      await runHost(child, async () => {
        try { await enter(child, index); }
        finally { observer?.disconnect(); }
      });
      return { id, exitCode: 0 } as SingleResult;
    }, options);
  });
}

export async function withMain<T>(root: string, run: (main: Host) => Promise<T>, notify?: (message: string, kind: string) => void) {
  return withEnvironment({ OMP_CONDUCTOR_ROOT: root }, async () => {
    const main = host(root, { id: 'Main', kind: 'main', depth: 0, name: 'Main' }, notify);
    return runHost(main, () => run(main));
  });
}

export function team(root: string, name: string) {
  const row = listTeams(root).find(board => teamNameOf(board) === name);
  if (!row?.workspace) throw new Error(`Missing fixture team ${name}.`);
  return row;
}

export function readBaseline(root: string, name: string) {
  const store = openWorkspaceStore(root, team(root, name).workspace!.goalId);
  try { return store.baseline(); }
  finally { store.close(); }
}

export type TreeFile = { mode: number; oid: string; bytes: Buffer };
export function gitTree(root: string, revision: string): Map<string, TreeFile> {
  const result = new Map<string, TreeFile>();
  const objects = new Map<string, Buffer>();
  for (const row of git(root, 'ls-tree', '-rz', '--full-tree', revision).toString().split('\0').filter(Boolean)) {
    const [header, path] = row.split('\t');
    const [mode, type, oid] = header!.split(' ');
    if (type !== 'blob' || !path || !mode || !oid) throw new Error(`Unexpected Git fixture row: ${row}`);
    let body = objects.get(oid);
    if (!body) { body = git(root, 'cat-file', 'blob', oid); objects.set(oid, body); }
    result.set(path, { mode: parseInt(mode, 8), oid, bytes: body });
  }
  return result;
}

export function mountedFiles(root: string, under = ''): string[] {
  return readdirSync(join(root, under), { withFileTypes: true }).flatMap(entry => {
    const path = under ? `${under}/${entry.name}` : entry.name;
    return entry.isDirectory() ? mountedFiles(root, path) : [path];
  }).sort();
}

export function assertMount(cwd: string, expected: ReadonlyMap<string, { bytes: Buffer }>) {
  assert.deepEqual(mountedFiles(cwd), [...expected.keys()].sort());
  for (const [path, image] of expected) assert(bytes(cwd, path).equals(image.bytes), `Wrong mounted bytes: ${path}`);
}

export async function until<T>(description: string, state: () => T | undefined) {
  const deadline = performance.now() + 10_000;
  for (;;) {
    const value = state();
    if (value !== undefined) return value;
    if (performance.now() >= deadline) throw new Error(description);
    await Bun.sleep(10);
  }
}

export function stopped(root: string, name: string) {
  return until(`${name} did not finish normal cleanup.`, () => {
    const workspace = team(root, name).workspace!;
    if (!workspace.provider && !workspace.coordinator && workspace.coordinatorLaunch?.phase === 'settled') return workspace;
  });
}

export function privateRefs(root: string) {
  return new Map(gitText(root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/omp-conductor/baselines/').split('\n').filter(Boolean)
    .map(row => row.split(' ') as [string, string]));
}

export function indexImage(root: string) {
  const path = gitText(root, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  return existsSync(path) ? readFileSync(path) : undefined;
}
