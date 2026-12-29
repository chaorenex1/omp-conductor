// Opt-in: bun tests/view-lsp.live.ts. Requires Node/npm and the cached server tarball.
import { strict as assert } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const serverVersion = '4.3.4';
const tarball = `typescript-language-server-${serverVersion}.tgz`;
const windows = process.platform === 'win32';

export function installServer(dir: string): string {
  const node = Bun.which('node');
  const npmShim = Bun.which('npm');
  assert(node && npmShim, 'Node and npm must be on PATH');
  const npm = windows ? join(dirname(npmShim), 'node_modules/npm/bin/npm-cli.js') : realpathSync(npmShim);
  const cache = resolve(process.env.npm_config_cache ?? process.env.NPM_CONFIG_CACHE ??
    (windows ? join(process.env.LOCALAPPDATA!, 'npm-cache') : join(homedir(), '.npm')));
  const archive = join(dir, tarball);
  // Read one blob through npm's cache reader. Install the copy using a disposable cache,
  // so npm never runs against the source cache or the repository's node_modules.
  execFileSync(node, ['-e', `
    const [npm, cache, key, archive] = process.argv.slice(1);
    const cacache = require('node:module').createRequire(npm)('cacache');
    const output = require('node:fs').createWriteStream(archive);
    require('node:stream/promises').pipeline(cacache.get.stream(cache, key), output)
      .catch(error => { console.error(error); process.exitCode = 1; });
  `, npm, join(cache, '_cacache'),
  `make-fetch-happen:request-cache:https://registry.npmjs.org/typescript-language-server/-/${tarball}`, archive], { cwd: dir, timeout: 15_000 });
  execFileSync(node, [npm, 'install', '--offline', '--ignore-scripts', '--prefix', '.', '--cache', '.npm-cache',
    '--userconfig', 'empty-user.npmrc', '--globalconfig', 'empty-global.npmrc', '--no-package-lock',
    '--no-audit', '--no-fund', '--logs-max=0', '--update-notifier=false', `./${tarball}`], { cwd: dir, timeout: 30_000 });
  const pkg = join(dir, 'node_modules/typescript-language-server');
  assert.equal(JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version, serverVersion);
  return join(pkg, 'lib/cli.mjs');
}

type Position = { line: number; character: number };
type Diagnostic = { code: number; message: string; range: { start: Position } };
type Publication = { uri: string; diagnostics: Diagnostic[] };
type Hover = { contents: { value: string } | []; range?: { start: Position } } | null;
type Message = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } };
type Exit = { code: number | null; signal: NodeJS.Signals | null };

async function deadline<T>(promise: Promise<T>, label: string, ms = 12_000) {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error(`Timed out: ${label}`)), ms);
  try {
    return await Promise.race([promise, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

class Lsp {
  readonly #process;
  readonly #closed: Promise<Exit>;
  readonly #pending = new Map<number, PromiseWithResolvers<unknown>>();
  readonly #events = new EventEmitter();
  #nextId = 0;
  #buffer: Buffer = Buffer.alloc(0);
  #failure?: Error;
  readonly publications: Publication[] = [];
  readonly logs: unknown[] = [];
  stderr = '';

  constructor(node: string, cli: string, root: string) {
    this.#process = spawn(node, [cli, '--stdio'], { cwd: root, detached: !windows, windowsHide: true });
    const closed = Promise.withResolvers<Exit>();
    this.#closed = closed.promise;
    this.#process.once('close', (code, signal) => {
      closed.resolve({ code, signal });
      this.#fail(new Error(`LSP closed (code=${code}, signal=${signal})`));
    });
    this.#process.on('error', error => this.#fail(error));
    this.#process.stdin.on('error', error => this.#fail(error));
    this.#process.stderr.setEncoding('utf8').on('data', (text: string) => { this.stderr += text; });
    this.#process.stdout.on('data', (chunk: Buffer) => {
      try { this.#receive(chunk); }
      catch (error) { this.#fail(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  get pid() { return this.#process.pid; }

  #fail(error: Error) {
    this.#failure ??= error;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#events.emit('update');
  }

  #receive(chunk: Buffer) {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    for (;;) {
      const headerEnd = this.#buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const length = this.#buffer.toString('ascii', 0, headerEnd).match(/^Content-Length: (\d+)$/im);
      assert(length, 'Missing LSP Content-Length');
      const start = headerEnd + 4;
      const end = start + Number(length[1]);
      if (this.#buffer.length < end) return;
      const message = JSON.parse(this.#buffer.toString('utf8', start, end)) as Message;
      this.#buffer = this.#buffer.subarray(end);
      if (message.method && message.id !== undefined) {
        this.#send({ id: message.id, error: { code: -32601, message: `Unsupported client request: ${message.method}` } });
      } else if (typeof message.id === 'number') {
        const pending = this.#pending.get(message.id);
        if (message.error) pending?.reject(new Error(`LSP ${message.error.code}: ${message.error.message}`));
        else pending?.resolve(message.result);
      } else if (message.method === 'textDocument/publishDiagnostics') {
        this.publications.push(message.params as Publication);
        this.#events.emit('update');
      } else if (message.method === 'window/logMessage' || message.method === '$/typescriptVersion') {
        this.logs.push(message.params);
      }
    }
  }

  #send(message: Message) {
    if (this.#failure) throw this.#failure;
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    this.#process.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  notify(method: string, params?: unknown) { this.#send({ method, params }); }

  async request<T>(method: string, params?: unknown): Promise<T> {
    const id = ++this.#nextId;
    const pending = Promise.withResolvers<unknown>();
    this.#pending.set(id, pending);
    try {
      this.#send({ id, method, params });
      return await deadline(pending.promise, method) as T;
    } finally {
      this.#pending.delete(id);
    }
  }

  async semanticBatch(mainPath: string, sentinelLine: number) {
    const signal = AbortSignal.timeout(12_000);
    // VS Code URI encoding can lowercase the Windows drive letter and encode its colon.
    const canonical = (path: string) => windows ? path.toLowerCase() : path;
    const expected = canonical(mainPath);
    for (;;) {
      if (this.#failure) throw this.#failure;
      const publication = this.publications.find(p => canonical(fileURLToPath(p.uri)) === expected &&
        p.diagnostics.some(d => d.code === 2322 && d.range.start.line === sentinelLine));
      if (publication) return publication.diagnostics;
      await once(this.#events, 'update', { signal });
    }
  }

  async stop() {
    try {
      assert.equal(await this.request('shutdown'), null);
      this.notify('exit');
      this.#process.stdin.end();
      const status = await deadline(this.#closed, 'LSP exit', 4_000);
      assert.deepEqual(status, { code: 0, signal: null });
      return status;
    } catch (error) {
      if (this.pid !== undefined && this.#process.exitCode === null && this.#process.signalCode === null) {
        if (windows) {
          execFileSync('taskkill.exe', ['/pid', String(this.pid), '/t', '/f'], { timeout: 4_000, windowsHide: true });
        } else {
          process.kill(-this.pid, 'SIGKILL');
        }
      }
      await deadline(this.#closed, 'forced LSP exit', 4_000);
      throw error;
    }
  }
}

const config = JSON.stringify({ compilerOptions: {
  strict: true, noEmit: true, module: 'NodeNext', moduleResolution: 'NodeNext', types: [],
}, include: ['*.ts'] });
const dependency = (name: string, owner: string) => `export const ${name} = '${owner}-${name}';\n`;
const source = (owner: string) => [
  'import { opened } from "./opened.js";',
  'import { unopened } from "./unopened.js";',
  `export const own = '${owner}-local';`,
  'export const viaOpened = opened;',
  'export const viaUnopened = unopened;',
  `export const openedCheck: '${owner}-opened' = viaOpened;`,
  `export const unopenedCheck: '${owner}-unopened' = viaUnopened;`,
  // Detect the semantic publication, not an earlier empty syntactic publication.
  'export const semanticSentinel: 1 = 2;',
].join('\n') + '\n';

function position(text: string, declaration: string): Position {
  const lines = text.split('\n');
  const line = lines.findIndex(value => value.startsWith(`export const ${declaration}`));
  assert.notEqual(line, -1, declaration);
  return { line, character: 'export const '.length };
}

function fixture(root: string, owner: string, missing = false) {
  mkdirSync(root);
  writeFileSync(join(root, 'tsconfig.json'), config);
  writeFileSync(join(root, 'main.ts'), source(owner));
  writeFileSync(join(root, 'opened.ts'), dependency('opened', owner));
  if (!missing) writeFileSync(join(root, 'unopened.ts'), dependency('unopened', owner));
  return realpathSync(root);
}

function snapshot(root: string) {
  return Object.fromEntries(readdirSync(root).sort().map(name => [name, readFileSync(join(root, name), 'utf8')]));
}

type Mode = 'shared' | 'materialized' | 'missing';
type CaseEvidence = {
  mode: Mode; owner: string; root: string; pid?: number;
  disk: Record<string, string>; openedDocuments: Record<string, string>;
  hovers: Record<string, Hover>; semanticDiagnostics?: Diagnostic[];
  logs?: unknown[]; diagnostics?: Publication[]; stderr?: string; exit?: Exit;
  error?: string; cleanupError?: string;
};

function expectHover(hover: Hover, name: string, type: string) {
  assert(hover?.contents && !Array.isArray(hover.contents), `Missing hover: ${name}`);
  assert(hover.contents.value.split('\n').includes(`const ${name}: ${type}`), hover.contents.value);
}

type Runtime = { node: string; cli: string; tsserver: string; typescriptVersion: string };

async function probe({ node, cli, tsserver, typescriptVersion }: Runtime, evidence: CaseEvidence) {
  const { mode, owner, root, disk, openedDocuments, hovers } = evidence;
  const lsp = new Lsp(node, cli, root);
  evidence.pid = lsp.pid;
  const uri = (file: string) => pathToFileURL(join(root, file)).href;
  const main = mode === 'shared' ? source(owner) : disk['main.ts'];
  const opened = mode === 'shared' ? dependency('opened', owner) : disk['opened.ts'];
  const open = (file: string, text: string) => {
    openedDocuments[file] = text;
    lsp.notify('textDocument/didOpen', { textDocument: { uri: uri(file), languageId: 'typescript', version: 1, text } });
  };
  const hover = async (file: string, text: string, declaration: string) =>
    hovers[declaration] = await lsp.request<Hover>('textDocument/hover', { textDocument: { uri: uri(file) }, position: position(text, declaration) });
  try {
    await lsp.request('initialize', {
      processId: process.pid, rootUri: pathToFileURL(root).href,
      capabilities: { textDocument: { hover: { contentFormat: ['markdown'] }, publishDiagnostics: {} } },
      initializationOptions: { disableAutomaticTypingAcquisition: true, tsserver: { path: tsserver } },
    });
    lsp.notify('initialized', {});
    if (mode === 'shared') open('opened.ts', opened);
    open('main.ts', main);

    // Quickinfo can use a partial syntax server before the configured project is ready.
    const sentinelLine = position(main, 'semanticSentinel').line;
    const semantic = await lsp.semanticBatch(join(root, 'main.ts'), sentinelLine);
    evidence.semanticDiagnostics = semantic.filter(d => d.range.start.line !== sentinelLine);
    await hover('main.ts', main, 'own');
    await hover('main.ts', main, 'viaOpened');
    await hover('main.ts', main, 'viaUnopened');
    await hover('opened.ts', opened, 'opened');
    await hover('unopened.ts', dependency('unopened', owner), 'unopened');

    expectHover(hovers.own, 'own', `"${owner}-local"`);
    expectHover(hovers.viaOpened, 'viaOpened', `"${owner}-opened"`);
    const expectedUnopened = mode === 'missing' ? 'any' : `"${mode === 'shared' ? 'disk' : owner}-unopened"`;
    expectHover(hovers.viaUnopened, 'viaUnopened', expectedUnopened);
    if (mode === 'shared') expectHover(hovers.opened, 'opened', `"${owner}-opened"`);
    else assert.deepEqual(hovers.opened, { contents: [] });
    assert.deepEqual(hovers.unopened, { contents: [] });
    const diagnostics = evidence.semanticDiagnostics;
    if (mode === 'shared') {
      assert.deepEqual(diagnostics.map(d => [d.code, d.range.start.line]), [[2322, position(main, 'unopenedCheck').line]]);
      assert(diagnostics[0].message.includes('disk-unopened') && diagnostics[0].message.includes(`${owner}-unopened`));
    } else if (mode === 'missing') {
      assert.deepEqual(diagnostics.map(d => [d.code, d.range.start.line]), [[2307, 1]]);
      assert(diagnostics[0].message.includes('./unopened.js'));
    } else {
      assert.deepEqual(diagnostics, []);
    }
    const versionMessage = `Using Typescript version (user-setting) ${typescriptVersion} from path "${tsserver}"`;
    assert(lsp.logs.some(log => typeof log === 'object' && log !== null && 'message' in log && log.message === versionMessage),
      'Expected the pinned project tsserver');
  } catch (error) {
    evidence.error = error instanceof Error ? error.stack ?? error.message : String(error);
  } finally {
    try { evidence.exit = await lsp.stop(); }
    catch (error) { evidence.cleanupError = String(error); }
    evidence.logs = lsp.logs;
    evidence.diagnostics = lsp.publications;
    evidence.stderr = lsp.stderr;
  }
}

async function main() {
  const node = Bun.which('node');
  assert(node, 'Node must be on PATH');
  const tsserver = realpathSync(resolve(import.meta.dir, '../node_modules/typescript/lib/tsserver.js'));
  const typescriptVersion = JSON.parse(readFileSync(join(dirname(tsserver), '../package.json'), 'utf8')).version as string;
  const evidenceDir = realpathSync(mkdtempSync(join(tmpdir(), 'conductor-lsp-views-')));
  const scratch = join(evidenceDir, 'scratch');
  mkdirSync(scratch);
  const cases: CaseEvidence[] = [];
  const report: { languageServer: string; typescriptVersion: string; tsserver: string; cases: CaseEvidence[];
    sharedDiskAfter?: Record<string, string>; error?: string } = { languageServer: serverVersion, typescriptVersion, tsserver, cases };
  const evidenceFile = join(evidenceDir, 'evidence.json');
  try {
    const install = join(scratch, 'server');
    mkdirSync(install);
    const runtime = { node, cli: installServer(install), tsserver, typescriptVersion };
    const run = (mode: Mode, owner: string, root: string) => {
      const row: CaseEvidence = { mode, owner, root, disk: snapshot(root), openedDocuments: {}, hovers: {} };
      cases.push(row);
      return probe(runtime, row);
    };
    const shared = fixture(join(scratch, 'shared'), 'disk');
    await Promise.all(['alpha', 'beta'].map(owner => run('shared', owner, shared)));
    assert(cases[0].pid && cases[1].pid && cases[0].pid !== cases[1].pid, 'Expected distinct shared-root server processes');
    report.sharedDiskAfter = snapshot(shared);
    assert.deepEqual(report.sharedDiskAfter, cases[0].disk, 'didOpen must not change shared files');
    const views = ['alpha', 'beta'].map(owner => ({ owner, root: fixture(join(scratch, owner), owner) }));
    await Promise.all(views.map(({ owner, root }) => run('materialized', owner, root)));
    await run('missing', 'alpha', fixture(join(scratch, 'missing'), 'alpha', true));
    const failures = cases.filter(c => c.error || c.cleanupError);
    assert.equal(failures.length, 0, failures.map(c => `${c.mode}/${c.owner}: ${c.error ?? ''} ${c.cleanupError ?? ''}`).join('\n'));
    console.log(`PASS: ${cases.length} real LSP sessions; isolated didOpen, disk fallback, materialized views, and missing dependency`);
  } catch (error) {
    report.error = error instanceof Error ? error.stack ?? error.message : String(error);
    throw error;
  } finally {
    writeFileSync(evidenceFile, JSON.stringify(report, null, 2) + '\n');
    console.log(`Evidence: ${evidenceFile}`);
    rmSync(scratch, { recursive: true, maxRetries: 5, retryDelay: 100 });
  }
}

if (import.meta.main) await main();
