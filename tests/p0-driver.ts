import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { fileURLToPath } from 'node:url';
import { PtySession } from '@oh-my-pi/pi-natives';

export const x = 'src/x.txt';
export const y = 'src/y.txt';
export const outside = 'src/outside.txt';
export const compileEntry = 'src/compile.ts';
export const variant = 'src/variant.ts';
export const frontendEntry = 'src/frontend-compile.ts';
export const frontendVariant = 'src/frontend-variant.ts';
export const original = 'request=old\nresponse=old\n';
export const onlyA = 'request=contract-p0\nresponse=old\n';
export const both = 'request=contract-p0\nresponse=implementation-p0\n';
export type Step = { name: string; args: Record<string, unknown>; label?: string };
export const call = (name: string, args: Step['args'] = {}, label?: string): Step => ({ name, args, label });
export type Json = Record<string, unknown>;
export type ToolResult = Step & { id: string; actor: string; text: string; error?: boolean };
type WireFunction = { name: string; description?: string; parameters?: unknown; strict?: boolean };
export type Turn = { actor: string; index: number; previous?: ToolResult; text: string; tools: string[];
  wire: { instructions: string[]; functions: WireFunction[] } };
export const read = (path: string) => call('read', { path });
export const write = (path: string, content: string) => call('write', { path, content });
export const edit = (path: string, old_string: string, new_string: string) => call('edit', { path, old_string, new_string });
export const shell = (command: string) => call('bash', { command, timeout: 12, pty: false });

export function json(text: string): Json {
  const parsed: unknown = JSON.parse(text);
  assert(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'expected a public tool object');
  return parsed as Json;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? '');
}

export function optional(path: string): Buffer | null {
  try { return readFileSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return null; }
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export function rootIdentity(path: string) {
  const stat = statSync(path, { bigint: true });
  assert(stat.isDirectory(), `${path} is not a directory`);
  // The native realpath variant requires a Windows final-path lookup that
  // this WinFsp volume does not provide; stat still reports the root identity.
  return { path: realpathSync(path), volume: String(stat.dev), inode: String(stat.ino) };
}

export class Evidence {
  readonly dir: string;
  readonly trace: Json[] = [];
  readonly #streams = new Map<string, unknown[]>();
  constructor(root: string, scenario: string, readonly launcher = resolve(import.meta.dir, '../bin/omp-conductor.mjs')) {
    this.dir = join(root, process.platform, scenario, randomUUID());
    mkdirSync(this.dir, { recursive: true });
    this.note('entry', { scenario, node: process.version, bun: Bun.version, launcher: this.launcher });
  }
  get traceTeam(): boolean { return false; }
  note(event: string, fields: Json = {}) {
    const row = { ...fields, seq: this.trace.length + 1, time: new Date().toISOString(), tMs: performance.now(), event };
    this.trace.push(row);
    appendFileSync(join(this.dir, 'trace.jsonl'), JSON.stringify(row) + '\n');
  }
  snapshot(name: 'board' | 'files' | 'git' | 'usage', row: Json) {
    let stream = this.#streams.get(name);
    if (!stream) this.#streams.set(name, stream = []);
    stream.push({ seq: this.trace.length, ...row });
    writeFileSync(join(this.dir, `${name}.json`), JSON.stringify(stream, null, 2) + '\n');
  }
  observe(label: string, path: string, paths = [x, y, outside]) {
    const files = Object.fromEntries(paths.map(file => {
      const data = optional(join(path, file));
      return [file, data === null ? null : { bytes: data.toString('utf8'), sha256: sha(data) }];
    }));
    this.snapshot('files', { label, root: rootIdentity(path), files });
    return files;
  }
  capture(direction: 'i' | 'o', chunk: string) {
    // Raw chunks are also retained as a terminal cast; raw ANSI is intentional.
    appendFileSync(join(this.dir, 'terminal.cast'), JSON.stringify([performance.now() / 1000, direction, chunk]) + '\n');
    if (direction === 'o') appendFileSync(join(this.dir, 'terminal.txt'), chunk);
  }
  saveStatus(result: string, details?: string) {
    writeFileSync(join(this.dir, 'result.json'), JSON.stringify({ result, details }, null, 2) + '\n');
  }
}

export function mainPromptSections(asset: (path: string) => string) {
  return [asset('main.md'), asset('collaboration/principles.md'), asset('collaboration/dispatch.md')];
}

export class Fixture {
  readonly dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-p0-')));
  readonly cwd = join(this.dir, 'project');
  readonly profile = join(this.dir, 'profile');
  readonly env: Record<string, string> = {};
  beforeLaunch?: (prompt: string) => void;
  readonly node: string;
  readonly workerThreads: number;
  readonly persistent: boolean;
  checks?: Record<string, unknown>;
  constructor(readonly evidence: Evidence, config: {
    workerThreads?: number; approval?: boolean; history?: boolean; dirty?: boolean; lsp?: boolean; persistent?: boolean;
  } = {}) {
    const { workerThreads = 0, approval = false, history = true, dirty = true, lsp = false, persistent = false } = config;
    this.workerThreads = workerThreads;
    this.persistent = persistent;
    const temp = join(this.dir, 'tmp');
    for (const path of [join(this.cwd, 'src'), this.profile, temp]) mkdirSync(path, { recursive: true });
    for (const [key, value] of Object.entries(process.env)) {
      if (value && /^(path|pathext|systemroot|windir|comspec|lang|shell|programfiles.*|systemdrive|number_of_processors)$/i.test(key)) this.env[key] = value;
    }
    Object.assign(this.env, { HOME: this.dir, USERPROFILE: this.dir, APPDATA: this.dir, LOCALAPPDATA: this.dir,
      TEMP: temp, TMP: temp, TMPDIR: temp, PI_CODING_AGENT_DIR: this.profile, TERM: 'xterm-256color',
      PI_EDIT_VARIANT: 'replace', PI_OFFLINE: '1', OMP_AUTH_ENCRYPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1',
      OMP_DAEMON_IDLE_GRACE_MS: '100', OMP_DAEMON_RESUME_LEASE_GRACE_MS: '100' });
    this.node = this.execute('node', ['-p', 'process.execPath']).trim();
    writeFileSync(join(this.profile, 'config.yml'), JSON.stringify({
      // The bundled task defaults to auto effort, which sends a separate judge
      // request. Fixed effort keeps this fixture focused on routing and tools.
      modelRoles: { default: 'p0/driver', task: 'p0/driver:off', smol: 'p0/driver' },
      startup: { setupWizard: false, checkUpdate: false, quiet: true }, display: { toolActivity: 'detailed' },
      edit: { mode: 'replace' }, tools: { intentTracing: false, commands: !lsp, approval: approval ? { write: 'prompt' } : {} },
      lsp: { enabled: lsp, shared: false },
      task: { workerThreads, maxConcurrency: 24, enableLsp: lsp,
        prewalk: false, completionProbe: false, pendingJobs: 'block' },
    }));
    writeFileSync(join(this.cwd, '.gitignore'), '# private Conductor state is not a Git input\n.omp/\n');
    writeFileSync(join(this.cwd, x), original);
    writeFileSync(join(this.cwd, y), 'other\n');
    writeFileSync(join(this.cwd, outside), 'outside-unchanged\n');
    writeFileSync(join(this.cwd, variant), 'export const branchValue = "baseline-p0";\n');
    writeFileSync(join(this.cwd, compileEntry),
      'import { branchValue } from "./variant.ts";\nconst branchLiteral = branchValue;\nconsole.log("P0_COMPILED", branchLiteral);\n');
    writeFileSync(join(this.cwd, frontendVariant), 'export const branchValue = "baseline-p0";\n');
    writeFileSync(join(this.cwd, frontendEntry),
      'import { branchValue } from "./frontend-variant.ts";\nconst branchLiteral = branchValue;\nconsole.log("P0_COMPILED", branchLiteral);\n');
    writeFileSync(join(this.cwd, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
      strict: true, noEmit: true, allowImportingTsExtensions: true, moduleResolution: 'Bundler', module: 'ESNext', types: [],
    }, include: ['src/*.ts'] }));
    writeFileSync(join(this.cwd, 'user.txt'), 'initial\n');
    writeFileSync(join(this.cwd, 'probe.cjs'), `const fs = require('node:fs');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const info = fs.statSync('.', { bigint: true });
console.log('P0_ROOT ' + JSON.stringify({ cwd: fs.realpathSync('.'), dev: String(info.dev), ino: String(info.ino), pid: process.pid }));
if (process.argv[2] === 'hold') {
  const route = new URL(process.argv[3]);
  const actor = process.argv[4];
  route.searchParams.set('pid', process.pid);
  if (actor) {
    route.searchParams.set('actor', actor);
    fs.writeFileSync('src/parallel.tmp', actor + '\\n');
  }
  const req = http.get(route, res => {
    res.resume();
    res.on('end', () => {
      if (res.statusCode !== 200) process.exitCode = 9;
      else if (actor) fs.unlinkSync('src/parallel.tmp');
    });
  });
  req.on('error', err => { console.error(err.message); process.exitCode = 8; });
} else if (process.argv[2] === 'compile') {
  const out = fs.mkdtempSync('src/.p0-compile-');
  try {
    const entry = process.argv[4] || '${compileEntry}';
    execFileSync(process.execPath, [process.argv[3], entry, '--strict', '--module', 'commonjs',
      '--rewriteRelativeImportExtensions', '--rootDir', 'src', '--outDir', out], { stdio: 'inherit' });
    execFileSync(process.execPath, [join(out, require('node:path').basename(entry, '.ts') + '.js')], { stdio: 'inherit' });
  } finally {
    fs.rmSync(out, { recursive: true });
  }
}
`);
    if (history) {
      this.git('init', '-q', '-b', 'real-fixture', '--template=');
      this.git('config', 'user.name', 'Conductor P0 fixture');
      this.git('config', 'user.email', 'fixture@localhost');
      this.git('add', '.');
      this.git('commit', '-qm', 'p0 baseline');
      if (dirty) {
        writeFileSync(join(this.cwd, 'user.txt'), 'user-staged\n');
        this.git('add', 'user.txt');
        writeFileSync(join(this.cwd, 'user.txt'), 'user-unstaged\n');
        writeFileSync(join(this.cwd, 'untracked.txt'), 'user-untracked\n');
      }
    } else {
      writeFileSync(join(this.dir, '.gitconfig'), '[user]\n\tname = Conductor P0 fixture\n\temail = fixture@localhost\n[init]\n\tdefaultBranch = real-fixture\n');
    }
  }
  execute(application: string, args: string[], cwd = this.cwd) {
    return execFileSync(application, args, { cwd, env: this.env, encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  git(...args: string[]) { return this.execute('git', args); }
  gitState(label: string) {
    let head: string | null;
    try { head = this.git('rev-parse', '--verify', 'HEAD').trim(); }
    catch (error) {
      const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : '';
      if (!/not a git repository|Needed a single revision/.test(stderr)) throw error;
      head = null;
    }
    const indexPath = head ? resolve(this.cwd, this.git('rev-parse', '--git-path', 'index').trimEnd()) : undefined;
    const data = head && indexPath ? {
      identity: rootIdentity(this.cwd), worktree: this.git('rev-parse', '--show-toplevel').trim(), head,
      ref: this.git('symbolic-ref', 'HEAD').trim(), ancestry: this.git('rev-list', '--parents', 'HEAD').trim().split('\n'),
      commit: this.git('show', '-s', '--format=%T%n%B', head).trim(), refs: this.git('show-ref').trim(),
      index: this.git('ls-files', '-s', '-z').split('\0').filter(Boolean),
      indexBytes: sha(readFileSync(indexPath)),
      staged: this.git('diff', '--no-ext-diff', '--no-color', '--cached'),
      // Plain diff refreshes stat-only changes in the real index after an edit/revert pair.
      unstaged: this.git('-c', 'diff.autoRefreshIndex=false', 'diff', '--no-ext-diff', '--no-color'),
      untracked: this.git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean),
    } : { identity: rootIdentity(this.cwd), head };
    if (indexPath) assert.equal(sha(readFileSync(indexPath)), data.indexBytes, 'The evidence reader changed the real index');
    this.evidence.snapshot('git', { label, ...data });
    return data;
  }
  usage(label: string, roots: Record<string, string>, provider?: unknown) {
    const catalog = join(this.cwd, '.omp', 'conductor', 'objects.db');
    type Usage = { kind: number; count: number; bytes: number };
    let rows: Usage[] = []; // Before first startup there is no catalog yet.
    if (statSync(catalog, { throwIfNoEntry: false })) {
      using db = new Database(catalog, { readonly: true, strict: true });
      rows = db.query<Usage, []>(
        'SELECT full_kind AS kind,count(*) AS count,sum(size) AS bytes FROM content_objects GROUP BY full_kind ORDER BY full_kind').all();
    }
    this.evidence.snapshot('usage', { label, roots: Object.fromEntries(Object.entries(roots).map(([key, value]) => [key, rootIdentity(value)])),
      objectCount: rows.reduce((count, row) => count + row.count, 0), objectBytes: rows.reduce((bytes, row) => bytes + row.bytes, 0),
      objectStorage: rows.map(({ kind, ...row }) => ({ kind: kind === 1 ? 'blob' : 'loose', ...row })), provider });
  }
  args(plain = false) {
    const entry = plain ? [process.execPath, '--no-env-file', '--no-install', fileURLToPath(import.meta.resolve('@oh-my-pi/pi-coding-agent/cli.js'))]
      : [this.node, this.evidence.launcher];
    if (!plain && this.checks) {
      const file = join(this.profile, 'checks.json');
      writeFileSync(file, JSON.stringify(this.checks));
      entry.push(`--checks-file=${file}`);
    }
    return [...entry, '--cwd', this.cwd, '--no-title', ...(this.persistent ? [] : ['--no-session']),
      '--no-context-files', '--model', 'p0/driver', '--thinking', 'off'];
  }
  clean() {
    execFileSync(this.node, ['-e', 'require("node:fs").rmSync(process.argv[1],{recursive:true,maxRetries:12,retryDelay:100})', this.dir],
      { env: this.env, stdio: 'pipe', timeout: 10000 });
  }
}

type Chat = {
  messages?: { role: string; content: unknown; tool_call_id?: string; tool_calls?: { id?: string }[] }[];
  tools?: { function?: WireFunction }[];
  tool_choice?: unknown;
};
type Entry = { actor: string; index: number; step: Step };

export function expertActor(payload: string): string | undefined {
  return /\bP0Actor_([A-Za-z0-9_]+):/.exec(payload)?.[1];
}

function completion(id: string, step: Step | undefined, assistantText: string) {
  const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ id: `chat_${id}`, model: 'driver',
    object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const delta = step ? { tool_calls: [{ index: 0, id, type: 'function', function: { name: step.name, arguments: JSON.stringify(step.args) } }] }
    : { content: assistantText };
  return new Response(chunk({ role: 'assistant' }) + chunk(delta) + chunk({}, step ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

export class Driver {
  readonly results = new Map<string, ToolResult>();
  readonly calls = new Map<string, Entry>();
  readonly entered = new Set<string>();
  readonly completed = new Set<string>();
  readonly #advance = new EventTarget();
  readonly #counts = new Map<string, number>();
  // Each launcher run must issue distinct operation keys, including after resume.
  readonly #session = crypto.randomUUID().slice(0, 12);
  readonly #tracing?: AsyncLocalStorage<{ requestId: string; seen: Set<string> }>;
  readonly #reopened?: Set<string>;
  readonly #observedTools?: Set<string>;
  readonly #observedNativeResults?: Set<string>;
  readonly server: Bun.Server<undefined>;
  failure?: Error;
  hold?: (pid: number, request: Request) => Promise<Response> | Response;
  allowUnlisted?: (step: Step, turn: Turn) => boolean;
  maxModelRequests?: Readonly<Partial<Record<string, number>>>;
  finalText?: Readonly<Partial<Record<string, string>>>;
  readonly next: (turn: Turn) => Promise<Step | undefined> | Step | undefined;
  constructor(readonly fixture: Fixture, next: Driver['next']) {
    this.next = next;
    if (fixture.evidence.traceTeam) {
      this.#tracing = new AsyncLocalStorage();
      this.#reopened = new Set();
      this.#observedTools = new Set();
      this.#observedNativeResults = new Set();
    }
    this.server = Bun.serve<undefined>({ hostname: '127.0.0.1', port: 0, idleTimeout: fixture.workerThreads ? 60 : 32, fetch: async request => {
      const url = new URL(request.url);
      if (url.pathname === '/hold' && this.hold) {
        const pid = Number(url.searchParams.get('pid'));
        try {
          assert(Number.isSafeInteger(pid) && pid > 0);
          if (!this.#tracing) return await this.hold(pid, request);
          const id = `hold-${crypto.randomUUID()}`;
          fixture.evidence.note('fixture-hold-received', { id, pid });
          try {
            const response = await this.hold(pid, request);
            fixture.evidence.note('fixture-hold-replied', { id, pid, status: response.status });
            return response;
          } catch (error) {
            fixture.evidence.note('fixture-hold-replied', { id, pid, status: 500 });
            throw error;
          }
        } catch (error) { this.fail(error); return new Response(null, { status: 500 }); }
      }
      if (url.pathname !== '/v1/chat/completions' || request.method !== 'POST') return new Response(null, { status: 404 });
      try { return await this.chat(await request.json() as Chat); }
      catch (error) {
        this.fail(error);
        return Response.json({ error: { type: 'invalid_request_error', message: this.failure!.message } }, { status: 400 });
      }
    } });
    writeFileSync(join(fixture.profile, 'models.yml'), JSON.stringify({ providers: { p0: {
      baseUrl: `${this.server.url}v1`, api: 'openai-completions', auth: 'none',
      compat: { wrapToolResultJson: true, supportsStrictMode: true },
      models: [{ id: 'driver', name: 'P0 scripted input', contextWindow: 128000, maxTokens: 4096, supportsTools: true }],
    } } }));
  }
  signal() { this.#advance.dispatchEvent(new Event('advance')); }
  fail(error: unknown) {
    if (!this.failure) {
      this.failure = error instanceof Error ? error : new Error(String(error));
      this.fixture.evidence.note('driver-error', { message: this.failure.message, stack: this.failure.stack });
    }
    this.signal();
  }
  async until<T>(label: string, check: () => T | undefined, timeoutMs = 30000): Promise<T> {
    const evidence = this.fixture.evidence;
    const start = performance.now();
    const waiting = this.#tracing && { id: `barrier-${crypto.randomUUID()}`, label, modelRequestId: this.#tracing.getStore()?.requestId };
    if (waiting) evidence.note('fixture-barrier-start', waiting);
    const gate = Promise.withResolvers<T>();
    const checkAvailable = () => {
      try {
        if (this.failure) throw this.failure;
        const value = check();
        if (value !== undefined) gate.resolve(value);
      } catch (error) { gate.reject(error); }
    };
    const advance = this.#tracing ? AsyncLocalStorage.bind(checkAvailable) : checkAvailable;
    const timer = setTimeout(() => gate.reject(Error(`Required barrier not reached: ${label}`)), timeoutMs);
    this.#advance.addEventListener('advance', advance);
    try {
      advance();
      const result = await gate.promise;
      if (waiting) evidence.note('fixture-barrier-end', { ...waiting, outcome: 'released' });
      return result;
    } catch (error) {
      if (waiting) evidence.note('fixture-barrier-end', { ...waiting, outcome: 'failed' });
      throw error;
    } finally {
      clearTimeout(timer);
      this.#advance.removeEventListener('advance', advance);
      evidence.note('fixture-wait', { label, elapsedMs: performance.now() - start });
    }
  }
  get(label: string) {
    const result = this.results.get(label);
    const request = this.#tracing?.getStore();
    if (result && request && !request.seen.has(result.id)) {
      request.seen.add(result.id);
      this.fixture.evidence.note('fixture-consumed-tool-result', { modelRequestId: request.requestId, toolCallId: result.id, label });
    }
    return result;
  }
  // A replacement expert invokes a new native session for the same fixture script.
  // Keep call IDs monotone across both sessions; only reopen its script.
  reopen(actor: string) {
    assert(this.completed.delete(actor), `Cannot reopen ${actor} before its model script ended`);
    this.#reopened?.add(actor);
  }
  need(label: string): ToolResult {
    const result = this.get(label);
    assert(result, `Missing genuine native/tool result ${label}`);
    return result;
  }
  private async chat(body: Chat) {
    const functions = body.tools?.flatMap(t => t.function ?? []) ?? [];
    const tools = functions.map(entry => entry.name);
    const messages = body.messages ?? [];
    const systems = messages.filter(m => m.role === 'system' || m.role === 'developer').map(m => text(m.content));
    // The native executor sends these best-effort label requests beside each
    // spawn. They quote the assignment, so they can contain an expert marker
    // without being that expert's turn.
    if (!tools.length && systems.some(system => system.includes('Label the delegated work in the next user message:'))) {
      this.fixture.evidence.note('task-label-request', { roles: messages.map(message => message.role) });
      return completion('task_label', undefined, '<title>Check the shared workspace fixture</title>');
    }
    const users = messages.filter(m => m.role === 'user').map(({ content }) => Array.isArray(content)
      ? content.flatMap(part => part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n')
      : text(content));
    const first = users[0] ?? '';
    const payload = users.join('\n');
    const callIds = messages.flatMap(message => [
      ...(message.tool_call_id ? [message.tool_call_id] : []),
      ...(message.tool_calls ?? []).flatMap(call => call.id ?? []),
    ]);
    const owner = callIds.map(id => this.calls.get(id)?.actor).findLast(value => value !== undefined);
    // OMP can prefix the first user message with context. Team tools identify
    // both management roles; ordinary OMP still uses the fixture's input markers.
    const actor = tools.includes('handoff') ? owner ?? expertActor(payload) :
      tools.includes('project') ? owner ?? expertActor(payload) ?? 'Coordinator' :
      tools.includes('board') && tools.includes('reconcile') ? 'Main' :
      owner ?? (first.includes('P0-fixture-command') ? 'Main' : expertActor(first));
    if (!actor) {
      if (tools.length) {
        this.fixture.evidence.note('unattributed-provider-request', {
          tools, toolChoice: body.tool_choice, callIds,
          roles: messages.map(message => message.role), instructions: systems.map(system => system.slice(0, 180)),
        });
        throw Error(`Unattributed provider request with tools: ${tools.join(', ')}`);
      }
      return completion('auxiliary', undefined, 'P0 auxiliary response');
    }
    const index = this.#counts.get(actor) ?? 0;
    const id = `${this.#session}_${actor}_${index}`;
    let previous: ToolResult | undefined;
    for (const message of messages) {
      const toolCallId = message.tool_call_id;
      if (message.role !== 'tool' || !toolCallId) continue;
      const entry = this.calls.get(toolCallId);
      if (!entry || entry.actor !== actor) continue;
      const { step } = entry;
      const label = step.label ?? toolCallId;
      let output = text(message.content);
      let error: boolean | undefined;
      try {
        const wrapped = json(output);
        if (typeof wrapped.output === 'string') { output = wrapped.output; error = false; }
        else if (typeof wrapped.error === 'string') { output = wrapped.error; error = true; }
      } catch { /* Native tools can return ordinary text. */ }
      previous = { ...step, id: toolCallId, actor, text: output, error };
      const firstLabel = !this.results.has(label);
      if (firstLabel) this.results.set(label, previous);
      if (this.#observedTools ? !this.#observedTools.has(previous.id) : firstLabel) {
        this.#observedTools?.add(previous.id);
        this.fixture.evidence.note('tool-result', this.#tracing ? { ...previous, receivedOn: id } : previous);
      }
    }
    if (this.#observedNativeResults && tools.includes('task') && !tools.includes('handoff')) {
      for (const match of payload.matchAll(/<task-result id="([^"]+)"[^>\r\n]*\bstatus="([^"]+)"/g)) {
        const key = `${actor}/${match.index}/${match[1]}/${match[2]}`;
        if (this.#observedNativeResults.has(key)) continue;
        this.#observedNativeResults.add(key);
        this.fixture.evidence.note('native-task-result-delivery', { actor, nativeId: match[1], status: match[2], receivedOn: id });
      }
    }
    this.#counts.set(actor, index + 1);
    const firstRequest = !index || this.#reopened?.delete(actor) === true;
    if (this.#tracing) this.fixture.evidence.note('scripted-model-request', { id, actor, index, first: firstRequest, previousToolCallId: previous?.id });
    if (!index) {
      this.entered.add(actor);
      this.fixture.evidence.note('actor-entered', { actor });
      appendFileSync(join(this.fixture.evidence.dir, 'model.jsonl'), JSON.stringify({
        actor, index, source: 'scripted', workerThreads: this.fixture.workerThreads, system: systems, user: payload, functions,
      }) + '\n');
    }
    const maxRequests = this.maxModelRequests?.[actor] ?? 48;
    assert(index < maxRequests, `Too many model requests for ${actor} (limit: ${maxRequests})`);
    this.signal();
    const finalText = this.finalText?.[actor];
    const respond = (step?: Step) => {
      const response = completion(id, step, finalText ?? `P0 finished ${actor}`);
      if (this.#tracing) this.fixture.evidence.note('scripted-model-response', { id, actor, outcome: step ? 'tool' : 'complete' });
      return response;
    };
    if (this.completed.has(actor)) return respond();
    const turn: Turn = { actor, index, previous, text: payload, tools, wire: { instructions: systems, functions } };
    const step = await (this.#tracing ? this.#tracing.run({ requestId: id, seen: new Set() }, () => this.next(turn)) : this.next(turn));
    if (step) {
      assert(tools.includes(step.name) || this.allowUnlisted?.(step, turn),
        `${actor} at ${index} cannot call ${step.name}; active tools: ${tools.join(', ')}`);
      assert(!this.calls.has(id), `duplicate scripted call ${id}`);
      this.calls.set(id, { actor, index, step });
      this.fixture.evidence.note('tool-issued', { actor, index, id, ...step });
      this.signal();
    } else {
      this.completed.add(actor);
      this.fixture.evidence.note('actor-completion-sent', { actor, ...(finalText !== undefined && { text: finalText }) });
      this.signal();
    }
    return respond(step);
  }
  stop() { this.server.stop(true); }
}

export async function rpc(driver: Driver, prompt: string, options: {
  approval?: (f: Json) => string | undefined;
  inputs?: readonly string[];
  onInputAccepted?: (message: string, index: number, frame: Json) => void;
} = {}) {
  const { fixture } = driver;
  const args = [...fixture.args(), '--mode', 'rpc'];
  fixture.beforeLaunch?.(prompt);
  const proc = Bun.spawn(args, { cwd: fixture.cwd,
    env: fixture.env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  if (fixture.evidence.traceTeam) fixture.evidence.note('rpc-spawn', { pid: proc.pid });
  const send = (frame: Json) => { proc.stdin.write(JSON.stringify(frame) + '\n'); proc.stdin.flush(); };
  const stderr = new Response(proc.stderr).text();
  const pendingInputs = options.inputs?.length
    ? new Map(options.inputs.map((message, index) => [`p0-steer-${index}`, { message, index }]))
    : undefined;
  let ready = false, done = false, settled = false, ending = false;
  const timer = setTimeout(() => { driver.fail('Official RPC entry exceeded its deadline'); proc.kill(); }, 70000);
  try {
    let pending = '';
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      const rows = (pending + chunk).split('\n');
      pending = rows.pop()!;
      for (const row of rows) {
        if (!row.trimStart().startsWith('{')) {
          if (row.trim()) fixture.evidence.note('rpc-stdout', { text: row });
          continue;
        }
        const frame = json(row);
        if (['ready', 'prompt_result', 'session_settled', 'tool_execution_start', 'tool_execution_end', 'extension_ui_request'].includes(text(frame.type))) {
          fixture.evidence.note('rpc-frame', { frame });
        }
        if (frame.type === 'ready') {
          assert(!ready);
          ready = true;
          if (fixture.evidence.traceTeam) fixture.evidence.note('user-goal', { prompt });
          send({ id: 'p0-turn', type: 'prompt', message: prompt });
          if (pendingInputs) {
            for (const [id, { message }] of pendingInputs) {
              fixture.evidence.note('rpc-user-steering', { id, message });
              send({ id, type: 'steer', message });
            }
          }
        }
        if (frame.type === 'response' && typeof frame.id === 'string' && pendingInputs) {
          const input = pendingInputs.get(frame.id);
          if (input) {
            fixture.evidence.note('rpc-frame', { frame });
            assert.equal(frame.command, 'steer');
            assert.equal(frame.success, true, `Host refused user steering: ${JSON.stringify(frame)}`);
            pendingInputs.delete(frame.id);
            options.onInputAccepted?.(input.message, input.index, frame);
            driver.signal();
          }
        }
        if (frame.type === 'extension_ui_request') {
          const value = options.approval?.(frame);
          send({ type: 'extension_ui_response', id: frame.id, ...(value === undefined ? { cancelled: true } : { value }) });
        }
        if (frame.type === 'prompt_result' && frame.id === 'p0-turn') {
          if (frame.status !== 'completed' || frame.agentInvoked !== true) driver.fail(`RPC turn failed: ${JSON.stringify(frame)}`);
          done = true;
          settled = frame.sessionSettled === true;
        }
        if (frame.type === 'session_settled' && done) settled = true;
        if (!ending && done && (driver.failure || settled && !pendingInputs?.size)) {
          ending = true;
          proc.stdin.end();
        }
      }
    }
    const code = await proc.exited;
    if (driver.failure) throw driver.failure;
    if (code !== 0) assert.fail(`Official launcher exited with code ${code}: ${(await stderr).trim()}`);
    assert(!pendingInputs?.size, 'Not all scripted user steering commands received host acknowledgments');
    assert(ready && done && driver.completed.has('Main'), 'official RPC entry never completed a real Main turn');
  } finally {
    clearTimeout(timer);
    if (proc.exitCode === null) proc.kill();
    const exit = await proc.exited;
    if (fixture.evidence.traceTeam) fixture.evidence.note('rpc-exit', { pid: proc.pid, exit, signal: proc.signalCode });
    const errors = await stderr;
    if (errors) appendFileSync(join(fixture.evidence.dir, 'stderr.txt'), errors);
  }
}

export async function terminal(driver: Driver, prompt: string, plain: boolean, interact: (keys: (input: string) => void, painted: (label: string, value: string, afterInput?: boolean) => Promise<unknown>) => Promise<void>,
  { cols = 144, rows = 48 } = {}) {
  const { fixture } = driver;
  const pty = new PtySession();
  const [application, ...args] = fixture.args(plain);
  writeFileSync(join(fixture.evidence.dir, 'terminal.cast'), JSON.stringify({ version: 2, width: cols, height: rows, env: { TERM: 'xterm-256color' } }) + '\n');
  let painted = '', inputOffset = 0;
  fixture.beforeLaunch?.(prompt);
  if (fixture.evidence.traceTeam) fixture.evidence.note('user-goal', { prompt, via: 'pty-argv' });
  const running = pty.startArgv({ application, args: [...args, prompt], cwd: fixture.cwd,
    env: fixture.env, cols, rows, timeoutMs: plain ? 60000 : 75000 }, (error, chunk) => {
    if (error) { driver.fail(error); return; }
    fixture.evidence.capture('o', chunk);
    painted += chunk;
    driver.signal();
  });
  const launcherPid = fixture.evidence.traceTeam ? pty.pid() : undefined;
  if (fixture.evidence.traceTeam) fixture.evidence.note('pty-spawn', { pid: launcherPid });
  let active = true;
  const stopped = running.then(result => {
    fixture.evidence.note('pty-exit', fixture.evidence.traceTeam ? { ...result, pid: launcherPid } : { ...result });
    return result;
  }).finally(() => { active = false; });
  const send = (key: string) => { fixture.evidence.capture('i', key); inputOffset = painted.length; pty.write(key); };
  try {
    await Promise.race([interact(send, (label, value, afterInput = false) =>
      driver.until(label, () => stripVTControlCharacters(afterInput ? painted.slice(inputOffset) : painted).includes(value) ? true : undefined)),
      stopped.then(status => { throw Error(`PTY exited before its required assertions: ${JSON.stringify(status)}`); })]);
    send('\x04');
    const result = await stopped;
    if (driver.failure) throw driver.failure;
    assert.equal(result.exitCode, 0);
    assert(!result.cancelled && !result.timedOut, 'PTY did not exit normally');
  } finally {
    if (active && pty.pid() !== null) pty.kill();
    await stopped;
  }
}
