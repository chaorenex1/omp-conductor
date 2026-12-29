// bun tests/view-tui.live.ts — real interactive OMP in a native PTY (ConPTY on Windows).
import { strict as assert } from 'node:assert';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { PtySession, visibleWidth } from '@oh-my-pi/pi-natives';
import { cleanup, environment, launchArgs, response, type Step } from './view-driver.ts';

const cols = 144, rows = 64;
const parentFile = 'src/parent.txt', childFile = 'src/worker.txt';
const parentMissing = 'src/parent-missing.txt', childMissing = 'src/worker-missing.txt';
const parentBefore = 'parent-before-1709', parentAfter = 'parent-after-1709';
const childBefore = 'worker-before-8421', childAfter = 'worker-after-8421';
const childReport = 'view complete Alpha_5';
const read = (path: string): Step => ({ name: 'read', args: { path } });
const edit = (path: string, old_string: string, new_string: string): Step => ({ name: 'edit', args: { path, old_string, new_string } });
const trace = (dir: string, data: object) => appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(data) + '\n');
const text = (path: string) => readFileSync(path, 'utf8');

// Observe real tools and lazily materialize the fixture at its first read.
export default function probe(pi: ExtensionAPI) {
  const dir = process.env.VIEW_PROBE_DIR!;
  pi.on('before_provider_request', (e, ctx) => ({ ...e.payload as object, user: `view:${ctx.agent.id}` }));
  pi.on('session_start', (_, ctx) => trace(dir, { event: 'start', member: ctx.agent.id, cwd: ctx.cwd,
    tty: Boolean(process.stdin.isTTY && process.stdout.isTTY), cols: process.stdout.columns, rows: process.stdout.rows }));
  pi.on('tool_call', (e, ctx) => {
    if (ctx.agent.depth && e.toolCallId === 'Alpha_0') copyFileSync(join(dir, 'project', childFile), join(ctx.cwd, childFile));
  });
  pi.on('tool_result', (e, ctx) => trace(dir, { event: 'result', member: ctx.agent.id, cwd: ctx.cwd,
    call: e.toolCallId, tool: e.toolName, input: e.input, error: e.isError,
    output: e.content.filter(b => b.type === 'text').map(b => b.text).join('\n') }));
}

// A text-only viewport replay of the cursor, erasing and scrolling commands in
// the PTY stream. The cast is the lossless-in-text native chunk recording;
// styling/terminal metadata are intentionally not part of the text snapshots.
class Viewport {
  cells = Array.from({ length: rows }, () => Array<string>(cols).fill(' '));
  unsupported = new Set<string>();
  pathMetadata = new Set<string>();
  pending = '';
  x = 0;
  y = 0;
  saved = [0, 0];

  down() {
    if (this.y < rows - 1) this.y++;
    else { this.cells.shift(); this.cells.push(Array<string>(cols).fill(' ')); }
  }

  feed(chunk: string) {
    this.pending += chunk;
    const tokens = /\x1b(?:\[([0-?]*)([ -/]*)([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[()][ -~]|[78=>M])|[^\x1b]/guy;
    let m: RegExpExecArray | null;
    let at = 0;
    while ((m = tokens.exec(this.pending))) {
      at = tokens.lastIndex;
      const [token, params, intermediate, code] = m;
      if (code) {
        const [a = 0, b = 0] = params!.split(';').map(Number);
        const n = a || 1;
        const line = this.cells[this.y]!;
        switch (code) {
          case 'H': case 'f': this.y = n - 1; this.x = (b || 1) - 1; break;
          case 'A': this.y -= n; break;
          case 'B': case 'e': this.y += n; break;
          case 'C': case 'a': this.x += n; break;
          case 'D': this.x -= n; break;
          case 'E': this.y += n; this.x = 0; break;
          case 'F': this.y -= n; this.x = 0; break;
          case 'G': case '`': this.x = n - 1; break;
          case 'd': this.y = n - 1; break;
          case 'J':
            for (const [i, row] of this.cells.entries()) {
              if (a === 2 || (a === 0 && i > this.y) || (a === 1 && i < this.y)) row.fill(' ');
              else if (i === this.y && a === 0) row.fill(' ', this.x);
              else if (i === this.y && a === 1) row.fill(' ', 0, this.x + 1);
            }
            break;
          case 'K': line.fill(' ', a === 0 ? this.x : 0, a === 1 ? this.x + 1 : cols); break;
          case 'X': line.fill(' ', this.x, this.x + n); break;
          case 'L': {
            const count = Math.min(n, rows - this.y);
            this.cells.splice(this.y, 0, ...Array.from({ length: count }, () => Array<string>(cols).fill(' ')));
            this.cells.length = rows;
            break;
          }
          case 'M': {
            const count = Math.min(n, rows - this.y);
            this.cells.splice(this.y, count);
            for (let i = 0; i < count; i++) this.cells.push(Array<string>(cols).fill(' '));
            break;
          }
          case 's': this.saved = [this.x, this.y]; break;
          case 'u': if (!params) [this.x, this.y] = this.saved as [number, number]; break;
          case 'm': case 'c': case 'h': case 'l': case 't': case 'n': case 'p': case 'q': break;
          default: this.unsupported.add(`${params}${intermediate}${code}`);
        }
        this.x = Math.max(0, Math.min(this.x, cols - 1));
        this.y = Math.max(0, Math.min(this.y, rows - 1));
      } else if (token.startsWith('\x1b]7;') || token.startsWith('\x1b]8;')) {
        const target = token.match(/file:\/\/[^\x07\x1b]+/)?.[0];
        if (target) this.pathMetadata.add(target);
      } else if (token === '\r') this.x = 0;
      else if (token === '\n') this.down();
      else if (token === '\b') this.x = Math.max(0, this.x - 1);
      else if (token === '\t') this.x = Math.min(cols - 1, (Math.floor(this.x / 8) + 1) * 8);
      else if (token === '\x1b7') this.saved = [this.x, this.y];
      else if (token === '\x1b8') [this.x, this.y] = this.saved as [number, number];
      else if (token === '\x1bM') this.unsupported.add('RI');
      else if (token >= ' ' && token !== '\x7f') {
        const width = token.length === 1 && token < '\x7f' ? 1 : visibleWidth(token, 8);
        if (!width) continue;
        if (this.x + width > cols) { this.x = 0; this.down(); }
        this.cells[this.y]![this.x++] = token;
        if (width === 2) this.cells[this.y]![this.x++] = '';
      }
    }
    this.pending = this.pending.slice(at);
  }

  screen() { return this.cells.map(line => line.join('').trimEnd()).join('\n').trimEnd() + '\n'; }
}

function checkpoint() {
  return { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
}

async function run(dir: string, evidence: string) {
  const project = join(dir, 'project'), profile = join(dir, 'profile'), member = join(dir, 'Alpha'), temp = join(dir, 'tmp');
  for (const path of [join(project, 'src'), join(member, 'src'), join(profile, 'agents'), temp]) mkdirSync(path, { recursive: true });
  writeFileSync(join(project, parentFile), parentBefore + '\n');
  writeFileSync(join(project, childFile), childBefore + '\n');
  // Inline execution keeps the native task card live through completion. Only
  // the agent definition is disposable; dispatch and renderers are stock OMP.
  writeFileSync(join(profile, 'agents', 'visual-probe.md'), `---\nname: visual-probe\ndescription: Disposable view fixture\nmodel: "@task"\nblocking: true\n---\nUse the provided fixture tools.\n`);
  writeFileSync(join(profile, 'config.yml'), JSON.stringify({ modelRoles: { default: 'tprobe/driver', task: 'tprobe/driver', smol: 'tprobe/driver' },
    startup: { setupWizard: false, checkUpdate: false, quiet: true },
    display: { toolActivity: 'detailed' }, tools: { intentTracing: false }, edit: { mode: 'replace' },
    task: { isolation: { enabled: false }, maxRecursionDepth: 2, workerThreads: 0, enableLsp: false, prewalk: false, completionProbe: false } }));
  const checkpointCalls: Readonly<Record<string, string>> = {
    Main_0: 'ready', Main_2: 'parent-folded', Main_4: 'parent-expanded', Main_5: 'task-result',
    Alpha_1: 'worker-read', Alpha_2: 'worker-edit', Alpha_4: 'worker-error',
  };
  const gates = new Map(Object.values(checkpointCalls).map(name => [name, checkpoint()]));
  const hold = async (name: string) => {
    const gate = gates.get(name)!;
    gate.reached.resolve();
    await gate.release.promise;
  };
  const parentSteps = [read(parentFile), read(parentMissing), edit(parentFile, parentBefore, parentAfter), read(parentMissing),
    { name: 'task', args: { context: 'Native view dispatch', tasks: [{ name: 'Alpha', agent: 'visual-probe',
      task: 'Run the delegated fixture sequence', solutionSpace: 'Execute provided sequence' }] } }];
  const childSteps = [read(childFile), edit(childFile, childBefore, childAfter), read(childFile), read(childMissing),
    { name: 'yield', args: { data: { summary: 'Delegated fixture ran' } } }];
  const counts = new Map<string, number>();
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 30, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== 'POST' || path !== '/v1/chat/completions') return new Response(null, { status: 404 });
    const { user } = await req.json() as { user?: string };
    const id = user?.startsWith('view:') ? user.slice(5).split('.').at(-1) : undefined;
    if (id !== 'Main' && id !== 'Alpha') return response('aux');
    const n = counts.get(id) ?? 0;
    counts.set(id, n + 1);
    const call = `${id}_${n}`;
    const stage = checkpointCalls[call];
    if (stage) await hold(stage);
    return response(call, (id === 'Main' ? parentSteps : childSteps)[n]);
  } });
  writeFileSync(join(profile, 'models.yml'), JSON.stringify({ providers: { tprobe: { baseUrl: `${server.url}v1`, api: 'openai-completions', auth: 'none',
    models: [{ id: 'driver', name: 'View probe', contextWindow: 128000, maxTokens: 4096, supportsTools: true }] } } }));

  const viewport = new Viewport();
  const pty = new PtySession();
  const cast = join(evidence, 'terminal.cast');
  let onPaint: (() => void) | undefined;
  const start = performance.now();
  writeFileSync(cast, JSON.stringify({ version: 2, width: cols, height: rows, title: 'OMP native view experiment', env: { TERM: 'xterm-256color' } }) + '\n');
  const record = (direction: 'i' | 'o', data: string) => appendFileSync(cast, JSON.stringify([(performance.now() - start) / 1000, direction, data]) + '\n');
  const send = (input: string) => { record('i', input); pty.write(input); };
  const [application, ...args] = launchArgs(dir, import.meta.path, false);
  let running = true;
  const finished = pty.startArgv({ application: application!, args: [...args, '--no-session', 'Run the native view experiment'],
    cwd: project, env: { ...environment(dir, 'sparse'), TERM: 'xterm-256color', APPDATA: dir, LOCALAPPDATA: dir,
      TEMP: temp, TMP: temp, TMPDIR: temp },
    cols, rows, timeoutMs: 45000 }, (err, chunk) => {
    if (err) { appendFileSync(join(evidence, 'pty-errors.txt'), String(err) + '\n'); return; }
    record('o', chunk);
    viewport.feed(chunk);
    onPaint?.();
  }).finally(() => { running = false; });
  const within = async (condition: Promise<void>, label: string) => {
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => deadline.reject(Error(`No terminal checkpoint: ${label}`)), 13000);
    try {
      await Promise.race([condition, deadline.promise, finished.then(result => {
        throw Error(`PTY exited at ${label}: ${JSON.stringify(result)}`);
      })]);
    } finally { clearTimeout(timer); }
  };
  const snapshots = new Map<string, string>();
  const save = async (name: string, expected: string) => {
    const painted = Promise.withResolvers<void>();
    onPaint = () => { if (viewport.screen().includes(expected)) painted.resolve(); };
    try { onPaint(); await within(painted.promise, name); }
    finally { onPaint = undefined; }
    // Let the coalesced progress/card paint settle before releasing the provider gate.
    await Bun.sleep(400);
    const screen = viewport.screen();
    snapshots.set(name, screen);
    writeFileSync(join(evidence, `${name}.txt`), screen);
  };
  const wait = (name: string) => within(gates.get(name)!.reached.promise, name);
  const release = (name: string) => gates.get(name)!.release.resolve();
  try {
    await wait('ready');
    await save('00-startup', 'Run the native view experiment');
    release('ready');
    await wait('parent-folded');
    await save('01-parent-folded', parentMissing);
    send('\x0f');
    await save('02-toggle-expanded', 'Tool output expansion: enabled');
    release('parent-folded');
    await wait('parent-expanded');
    await save('03-parent-expanded', parentAfter);
    release('parent-expanded');
    await wait('worker-read');
    await save('04-worker-read', `read: ${childFile}`);
    release('worker-read');
    await wait('worker-edit');
    await save('05-worker-edit', `edit: ${childFile}`);
    release('worker-edit');
    await wait('worker-error');
    await save('06-worker-missing', `read: ${childMissing}`);
    release('worker-error');
    await wait('task-result');
    await save('07-task-expanded', childReport);
    send('\x0f');
    await save('08-task-toggled-folded', 'Tool output expansion: disabled');
    release('task-result');
    await save('09-finished', 'view complete Main_5');
    send('\x04');
    const status = await finished;
    assert.deepEqual(status, { cancelled: false, timedOut: false, exitCode: 0 });
  } finally {
    for (const gate of gates.values()) gate.release.resolve();
    if (running && pty.pid() !== null) pty.kill();
    await finished;
    server.stop(true);
    writeFileSync(join(evidence, 'last-screen.txt'), viewport.screen());
    writeFileSync(join(evidence, 'terminal-metadata.json'), JSON.stringify({ cwdAndFileLinks: [...viewport.pathMetadata],
      unhandledViewportControls: [...viewport.unsupported] }, null, 2) + '\n');
    for (const file of ['trace.jsonl', 'routing.jsonl']) if (existsSync(join(dir, file))) copyFileSync(join(dir, file), join(evidence, file));
  }

  const events = text(join(dir, 'trace.jsonl')).trim().split('\n').map(line => JSON.parse(line));
  const route = text(join(dir, 'routing.jsonl')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(route.map(r => [r.id, r.original, r.cwd]), [['Alpha', project, member]]);
  const starts = events.filter(e => e.event === 'start');
  assert(starts.some(e => e.member === 'Main' && e.tty && e.cols === cols && e.rows === rows));
  assert(starts.some(e => e.member.split('.').at(-1) === 'Alpha' && e.cwd === member));
  for (const [call, tool, error] of [
    ['Main_0', 'read', false], ['Main_1', 'read', true], ['Main_2', 'edit', false], ['Main_3', 'read', true],
    ['Main_4', 'task', false],
    ['Alpha_0', 'read', false], ['Alpha_1', 'edit', false], ['Alpha_2', 'read', false], ['Alpha_3', 'read', true],
  ] as const) {
    const result = events.find(e => e.call === call);
    assert(result && result.tool === tool && Boolean(result.error) === error, JSON.stringify(result ?? { call }));
  }
  assert.equal(text(join(project, parentFile)), parentAfter + '\n');
  assert.equal(text(join(project, childFile)), childBefore + '\n');
  assert.equal(text(join(member, childFile)), childAfter + '\n');
  assert.match(snapshots.get('03-parent-expanded')!, /Edit:.*src\/parent\.txt/);
  assert(snapshots.get('03-parent-expanded')!.includes(parentBefore));
  assert(snapshots.get('04-worker-read')!.includes('Alpha'));

  const normalize = (value: string) => value.toLowerCase().replaceAll('\\', '/');
  const signals = { parentFile, parentMissing, parentBefore, parentAfter, childFile, childMissing, childBefore, childAfter, childReport,
    parentErrorText: `Path '${parentMissing}' not found`, childErrorText: `Path '${childMissing}' not found`,
    absoluteScratch: normalize(dir), absoluteWorker: normalize(member), relativeViewPrefix: '../alpha/',
    shortViewPrefix: '~/alpha/', tempProjectSuffix: '/scratch/project', tempWorkerSuffix: '/scratch/alpha',
    windowsTemp: '/appdata/local/temp/', posixTemp: '/tmp/', worker: 'Alpha' };
  const observations = Object.fromEntries([...snapshots].map(([name, screen]) => [name, Object.fromEntries(Object.entries(signals)
    .map(([key, value]) => [key, normalize(screen).includes(normalize(value))]))]));
  writeFileSync(join(evidence, 'observations.json'), JSON.stringify(observations, null, 2) + '\n');
  for (const [name, result] of Object.entries(observations)) {
    console.log(`${name}: ${Object.entries(result).filter(([, visible]) => visible).map(([key]) => key).join(', ')}`);
  }
  const fileMetadata = [...viewport.pathMetadata].map(normalize);
  console.log(`Nonvisual terminal cwd/file-link metadata: parent=${fileMetadata.some(p => p.includes('/scratch/project'))}, Alpha=${fileMetadata.some(p => p.includes('/scratch/alpha'))}`);
  console.log('PTY exit 0; Alpha routed to sparse view; child edit isolated; expected native missing-file errors recorded.');
}

if (import.meta.main) {
  const evidence = mkdtempSync(join(tmpdir(), 'conductor-view-tui-'));
  const dir = join(evidence, 'scratch');
  console.log(`Evidence: ${evidence}`);
  try { await run(dir, evidence); }
  finally { if (existsSync(dir)) cleanup(dir); }
}
