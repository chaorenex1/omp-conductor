// Opt-in, never part of `bun test tests`. P0 evidence only: no automatic publication or final Git delivery.
// bun tests/p0-live.ts [shared|fault|pty|init|workers|lsp|check] [evidence-root] [isolated|local]
// shared/workers/lsp also support a built Linux FUSE3 or Darwin macFUSE provider; the other scenarios require Windows x64.
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { both, call, compileEntry, Driver, edit, Evidence, Fixture, json, onlyA, original, outside, read, rootIdentity, rpc, shell,
  terminal, variant, write, x, y, type Json, type Step, type ToolResult, type Turn } from './p0-driver.ts';
import { OfflineLspUnavailable, prepareTypeScriptLsp } from './p0-typescript.ts';

const backendName: Partial<Record<NodeJS.Platform, string>> = { win32: 'winfsp', linux: 'fuse3', darwin: 'macfuse' };
const prompt = 'P0-fixture-command: run the disposable workspace evidence script.';
const goal = 'P0 workspace evidence: verify shared and independent roots against a real temporary Git project.';
const parallel = 'src/parallel.tmp';
const backendLiteral = 'contract-p0';
const frontendLiteral = 'frontend-p0';
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc')).replaceAll('\\', '/').replaceAll("'", "'\\''");
const compile = (label: string) => marked(shell(`node probe.cjs compile '${tsc}'`), label);
const hover = (label: string) => call('lsp', { action: 'hover', file: compileEntry, line: 2, symbol: 'branchLiteral' }, label);
const p0 = (actor: string) => `P0Actor_${actor}`;
const marked = (step: Step, label: string): Step => ({ ...step, label });
const board = (label: string) => call('board', {}, label);
const project = (action: string, rest: Json = {}, label = action) => call('project', { action, ...rest }, label);
const group = (name: string) => call('group', { action: 'create', name, purpose: 'Disposable P0 verification only' }, `group-${name}`);
const ticket = (actor: string, group: string, access: 'produce' | 'inspect', resources: string[], submissionCheck?: string) => call('ticket', {
  action: 'create', spec: { group, access, resources, title: `Fixture ${actor}`, taskSummary: `Fixture${actor}`,
    brief: `${p0(actor)}: Follow the scripted fixture only.`, role: 'task', roleSource: 'temporary', roleLabel: 'Fixture expert',
    criteria: ['Verify only the prescribed fixture operations and paths.'], depends: [],
    ...(submissionCheck === undefined ? {} : { submissionCheck }) },
}, `ticket-${actor}`);
const submit = (actor: string, paths: string[], outcome: 'ready' | 'submit' = 'submit', seal = false) => call('handoff', {
  outcome, summary: `Verify fixture author ${actor}`, evidence: [`Checked only ${paths.join(', ')}`],
  paths, opKey: `p0-${actor}-${seal ? 'finish' : 'select'}`,
}, `${seal ? 'seal' : 'proof'}-${actor}`);
const blocked = (label: string) => call('handoff', { outcome: 'blocked', summary: 'Fixture retains these changes as unselected draft',
  evidence: ['Independent observer will compare the on-disk branch and recovered checkpoint.'] }, label);

function object(input: unknown): Json {
  assert(input && typeof input === 'object' && !Array.isArray(input), `Expected object: ${JSON.stringify(input)}`);
  return input as Json;
}
function string(input: unknown): string {
  assert(typeof input === 'string' && input.length, `Expected nonempty string: ${JSON.stringify(input)}`);
  return input;
}
function number(input: unknown): number {
  assert(typeof input === 'number' && Number.isSafeInteger(input) && input >= 0, `Expected nonnegative integer: ${JSON.stringify(input)}`);
  return input;
}
function rows(input: unknown) {
  assert(Array.isArray(input), `Expected array: ${JSON.stringify(input)}`);
  return input.map(object);
}
function output(result: ToolResult) {
  assert.notEqual(result.error, true, `${result.label ?? result.id}: ${result.text}`);
  return result.text;
}
function result(driver: Driver, label: string) { return json(output(driver.need(label))); }
function ids(driver: Driver, ...actors: string[]) { return actors.map(actor => string(result(driver, `ticket-${actor}`).id)); }
function dispatch(driver: Driver, ...actors: string[]) { return call('task', { ids: ids(driver, ...actors) }, `dispatch-${actors[0]}`); }
function branch(state: Json, groupId: string) {
  const found = rows(state.groups).find(group => group.groupId === groupId);
  assert(found, `Public board is missing group ${groupId}`);
  return found;
}
function state(driver: Driver, label: string) {
  const board = result(driver, label);
  driver.fixture.evidence.snapshot('board', { label, board });
  return board;
}
function rootFrom(result: ToolResult) {
  const match = /^P0_ROOT (\{.*\})$/m.exec(output(result));
  assert(match, `Missing external-process cwd and identity: ${result.text}`);
  return json(match[1]!);
}
function matches(driver: Driver, label: string, ...values: string[]) {
  const found = output(driver.need(label));
  for (const value of values) assert(found.includes(value), `${label} did not read ${JSON.stringify(value)}: ${found}`);
}
function denied(driver: Driver, label: string, reason: RegExp) {
  const found = driver.need(label);
  assert.equal(found.error, true, `${label} did not return an actual tool error: ${found.text}`);
  assert.match(found.text, reason, label);
}
const waitResult = (driver: Driver, label: string) => driver.until(label, () => driver.get(label));
// Worker writers arrive together but select in order against a shared branch
// revision. Their aggregate barrier must cover the queue, not one writer.
const waitCompleted = (driver: Driver, ...actors: string[]) => driver.until(`completion of ${actors.join(',')}`,
  () => actors.every(actor => driver.completed.has(actor)) ? true : undefined, driver.fixture.workerThreads ? 52000 : 13000);
const waitEntered = (driver: Driver, ...actors: string[]) => driver.until(`live participants ${actors.join(',')}`,
  () => actors.every(actor => driver.entered.has(actor)) ? true : undefined);

function proof(driver: Driver, actor: string) {
  const payload = result(driver, `proof-${actor}`);
  const selection = object(payload.selection ?? payload);
  const candidate = string(selection.cwd ?? payload.candidateCwd);
  return { payload, selection, candidate, thread: number(payload.threadId) };
}

function provider(driver: Driver, label: string) {
  const status = result(driver, label);
  const mount = object(status.provider);
  assert.equal(mount.backend, backendName[process.platform]);
  assert.equal(object(status.workspace).mode, driver.fixture.evidence.mode);
  assert(isAbsolute(string(mount.mountRoot)), 'provider did not report an absolute mount root');
  number(mount.pid);
  number(mount.epoch);
  const instance = string(mount.instance);
  assert(string(mount.rootIdentity).startsWith(`${instance}:`));
  return mount;
}

function cutProvider(fixture: Fixture, mount: Json) {
  const pid = number(mount.pid);
  const root = fixture.cwd.replaceAll("'", "''");
  // The live provider receipt alone is not authorization to kill a PID. Verify
  // executable, parent command-line fixture root, process handle and termination
  // independently. Only this launch's private provider can pass the gate.
  const script = `$ErrorActionPreference='Stop';
$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}';
if (!$p -or $p.Name -ne 'omp-workspace.exe') { throw 'Not the fixture provider' };
$parent = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $p.ParentProcessId);
if (!$parent.CommandLine -or !$parent.CommandLine.Contains('${root}')) { throw 'Not owned by the fixture launcher' };
$target = [Diagnostics.Process]::GetProcessById(${pid});
$targetPath = $target.MainModule.FileName;
if ($targetPath -ne $p.ExecutablePath) { throw 'Provider identity changed' };
$target.Kill(); if (!$target.WaitForExit(5000)) { throw 'Provider did not exit' };
[ordered]@{pid=${pid}; parentPid=$p.ParentProcessId; executable=$targetPath; exitCode=$target.ExitCode} | ConvertTo-Json -Compress;`;
  const stopped = json(fixture.execute('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]));
  assert.equal(stopped.pid, pid);
  fixture.evidence.note('provider-death-observed', { ...stopped, instance: mount.instance, epoch: mount.epoch });
}

async function shared(fixture: Fixture, mode: 'shared' | 'fault' | 'workers' | 'lsp') {
  const e = fixture.evidence;
  const initial = fixture.gitState('before-entry');
  e.observe('real-before', fixture.cwd);
  fixture.usage('before-mount', { real: fixture.cwd });
  const fault = mode === 'fault', lsp = mode === 'lsp';
  const extras = mode === 'workers' ? Array.from({ length: 13 }, (_, i) => `Worker${i + 1}`) : [];
  const actors = ['A', 'B', 'C', ...extras];
  let liveRoots: { A: string; B: string; C: string } | undefined;
  let oldGeneration = 0;
  let proofThread: number | undefined;
  let selectedAttempts: string[] = [];
  const held = new Map<string, number>();
  const release = Promise.withResolvers<void>();
  const releaseFault = Promise.withResolvers<void>();
  let shellAtFault: number | undefined;
  const prep = [project('analyze'), project('prepare'), group('backend'), group('frontend'),
    ticket('A', 'backend', 'produce', [x, variant, parallel]), ticket('B', 'backend', 'produce', [x, y]), ticket('C', 'frontend', 'produce', [x, variant, parallel]),
    ...extras.map(actor => ticket(actor, 'frontend', 'produce', [`src/${actor}.txt`])),
    ticket('Restore', 'backend', lsp ? 'produce' : 'inspect', lsp ? [variant] : []),
    ...(lsp ? [ticket('RestoreFront', 'frontend', 'produce', [variant])] : []), board('inventory-before-dispatch')];

  const next = async ({ actor, index, previous }: Turn): Promise<Step | undefined> => {
    if (actor === 'Main') {
      if (!index) return call('task', { goal }, 'launch');
      if (index === 1) {
        output(d.need('launch'));
        await waitCompleted(d, 'Coordinator');
        return board('main-final');
      }
      output(d.need('main-final'));
      return;
    }
    if (actor === 'Coordinator') {
      if (index > 0 && index <= prep.length) output(previous!);
      if (index < prep.length) return prep[index];
      if (index === prep.length) {
        const before = state(d, 'inventory-before-dispatch');
        const a = branch(before, 'backend'), b = branch(before, 'frontend');
        assert.equal(string(a.head), string(b.head));
        assert(!a.cwd && !b.cwd, 'Creating a logical group eagerly mounted a production root');
        return dispatch(d, ...actors);
      }
      if (index === prep.length + 1) {
        output(d.need('dispatch-A'));
        return project('status', {}, 'provider-live');
      }
      if (index === prep.length + 2 && fault) {
        await d.until('confirmed selection before the fault status query', () => liveRoots);
        return project('status', {}, 'provider-at-fault');
      }
      const terminalIndex = prep.length + (fault ? 3 : 2);
      if (index === terminalIndex) {
        provider(d, 'provider-live');
        await waitCompleted(d, ...actors);
        return call('wait', {}, 'expert-jobs-terminal');
      }
      if (index === terminalIndex + 1) return board('coordinator-final');
      state(d, 'coordinator-final');
      return;
    }
    if (actor === 'A') {
      switch (index) {
        case 0: await waitEntered(d, ...actors); return board('A-board');
        case 1: return marked(shell('node probe.cjs'), 'A-root');
        case 2: return marked(shell(`node probe.cjs hold ${d.server.url}hold A`), 'parallel-A');
        case 3: output(d.need('parallel-A')); return marked(read(x), 'A-initial');
        case 4: matches(d, 'A-initial', 'request=old', 'response=old'); return marked(edit(x, 'request=old', 'request=contract-p0'), 'A-edit');
        case 5: output(d.need('A-edit')); return marked(read(variant), 'A-read-variant');
        case 6:
          matches(d, 'A-read-variant', '"baseline-p0"');
          return marked(edit(variant, '"baseline-p0"', `"${backendLiteral}"`), 'A-edit-variant');
        case 7: output(d.need('A-edit-variant')); return marked(read(x), 'A-after');
        case 8:
          matches(d, 'A-after', 'request=contract-p0', 'response=old');
          await waitResult(d, 'B-after');
          await waitResult(d, 'C-after');
          return marked(write(outside, 'authorization failure must prevent this'), 'outside-rejected');
        case 9:
          denied(d, 'outside-rejected', /outside|scope|resource|authoriz|范围|授权/i);
          return submit('A', [x, variant], 'ready');
        case 10: {
          const observed = proof(d, 'A');
          assert.equal(observed.payload.disposition, 'preview');
          proofThread = observed.thread;
          const current = state(d, 'A-board');
          const backend = branch(current, 'backend');
          const rootA = rootFrom(d.need('A-root'));
          const rootB = rootFrom(d.need('B-root'));
          const A = string(rootA.cwd);
          const B = string(rootB.cwd);
          const C = string(rootFrom(d.need('C-root')).cwd);
          assert.equal(A, B);
          assert.equal(string(rootA.dev), string(rootB.dev));
          assert.equal(string(rootA.ino), string(rootB.ino));
          assert.notEqual(A, C);
          assert.notEqual(A, fixture.cwd);
          assert.notEqual(C, fixture.cwd);
          assert.equal(A, backend.cwd);
          assert.equal(branch(current, 'frontend').cwd, undefined, 'another branch root must be redacted from an expert');
          assert.equal(C, object(object(provider(d, 'provider-live').views).frontend).cwd);
          assert.deepEqual(rootIdentity(A), rootIdentity(B));
          assert.notEqual(observed.candidate, A);
          assert.notEqual(observed.candidate, C);
          assert.notEqual(observed.candidate, fixture.cwd);
          oldGeneration = number(backend.mountGeneration);
          assert(oldGeneration > 0);
          assert.equal(e.observe('live-A-and-B', A)[x]?.bytes, both);
          assert.equal(e.observe('live-A-and-B-after-peer-write', B)[y]?.bytes, 'other B\n');
          assert.equal(e.observe('live-C-independent', C)[x]?.bytes, 'request=old\nresponse=frontend-p0\n');
          const candidateFiles = e.observe('immutable-A-selection', observed.candidate, [x, y, variant]);
          assert.equal(candidateFiles[x]?.bytes, onlyA);
          assert.equal(candidateFiles[y]?.bytes, 'other\n');
          assert.equal(candidateFiles[variant]?.bytes, `export const branchValue = "${backendLiteral}";\n`);
          assert.equal(e.observe('real-during-proof', fixture.cwd)[x]?.bytes, original);
          assert.deepEqual(fixture.gitState('during-proof'), initial);
          const selected = rows(observed.selection.selected);
          const remaining = rows(observed.selection.remaining);
          selectedAttempts = [...new Set(selected.map(fragment => string(fragment.attemptId)))];
          const remainingAttempts = [...new Set(remaining.map(fragment => string(fragment.attemptId)))];
          assert.equal(selectedAttempts.length, 1, 'A selected another author or no changes');
          assert.equal(remainingAttempts.length, 1, 'B draft ownership was not retained');
          assert.notEqual(selectedAttempts[0], remainingAttempts[0]);
          assert.equal(observed.payload.attemptId, selectedAttempts[0], 'handoff attempt must be original fragment author');
          const participants = rows(backend.active);
          assert(participants.some(person => person.attemptId === selectedAttempts[0]));
          assert(participants.some(person => person.attemptId === remainingAttempts[0]));
          assert.equal(new Set(selected.map(fragment => string(fragment.member))).size, 1);
          assert.notEqual(selected[0]!.member, remaining[0]!.member);
          assert(string(observed.selection.checkpointId));
          e.snapshot('board', { label: 'A-author-selection', result: observed.payload });
          fixture.usage('live-mounts-and-candidate', { A, B, C, candidate: observed.candidate }, provider(d, 'provider-live'));
          liveRoots = { A, B, C };
          e.note('live-proof-compared', { roots: liveRoots, oldGeneration, thread: observed.thread });
          d.signal();
          if (fault) {
            const pid = await d.until('active shell operation at the provider fault', () => shellAtFault);
            await waitResult(d, 'provider-at-fault');
            const mounted = provider(d, 'provider-at-fault');
            const view = object(object(mounted.views).backend);
            assert.equal(view.cwd, B);
            assert.equal(view.generation, observed.selection.generation);
            assert(number(view.seq) >= number(observed.selection.durableSeq), 'fault preceded the durable checkpoint');
            e.note('provider-fault-cut', { checkpoint: observed.selection.checkpointId, durableSeq: observed.selection.durableSeq,
              shellPid: pid, view });
            cutProvider(fixture, mounted);
            releaseFault.resolve();
            return;
          }
          return board('A-after-preview');
        }
        case 11: {
          const active = rows(branch(state(d, 'A-after-preview'), 'backend').active);
          assert(active.some(member => member.attemptId === selectedAttempts[0] && member.state === 'active'),
            'A must retain production authority after preview');
          return submit('A', [x, variant], 'submit', true);
        }
        case 12:
          assert.equal(result(d, 'seal-A').state, 'succeeded');
          return;
        default: throw Error(`Unplanned A request ${index}`);
      }
    }
    if (actor === 'B') {
      switch (index) {
        case 0: return marked(shell('node probe.cjs'), 'B-root');
        case 1: await waitResult(d, 'A-after'); return marked(read(x), 'B-sees-A');
        case 2: matches(d, 'B-sees-A', 'request=contract-p0', 'response=old'); return call('grep', { pattern: `request=${backendLiteral}`, path: 'src' }, 'B-grep');
        case 3: matches(d, 'B-grep', 'x.txt', 'request=contract-p0'); return compile('B-compile');
        case 4: matches(d, 'B-compile', `P0_COMPILED ${backendLiteral}`); return marked(edit(x, 'response=old', 'response=implementation-p0'), 'B-edit');
        case 5: output(d.need('B-edit')); return marked(read(y), 'B-read-y');
        case 6:
          assert.equal(output(d.need('B-read-y')).trim(), 'other');
          return marked(write(y, 'other B\n'), 'B-write-y');
        case 7:
          output(d.need('B-write-y'));
          return fault ? marked(read(y), 'B-reread-y') : marked(read(x), 'B-after');
        case 8:
          if (lsp) return hover('B-hover');
          if (fault) {
            assert.equal(output(d.need('B-reread-y')).trim(), 'other B');
            return marked(read(x), 'B-after');
          }
          await d.until('selection and independent readback', () => liveRoots);
          return blocked('B-ends-with-draft');
        case 9:
          if (lsp) {
            matches(d, 'B-hover', `branchLiteral: "${backendLiteral}"`);
            await d.until('selection and independent readback', () => liveRoots);
            return blocked('B-ends-with-draft');
          }
          if (!fault) { output(d.need('B-ends-with-draft')); return; }
          await d.until('selection and independent readback', () => liveRoots);
          return marked(shell(`node probe.cjs hold ${d.server.url}hold?scenario=fault`), 'fault-shell');
        case 10:
          if (lsp) { output(d.need('B-ends-with-draft')); return; }
          denied(d, 'fault-shell', /provider|mount|root|view|checkpoint|disconnect|health|unknown|挂载|工作区/i);
          return marked(read(x), 'fault-read');
        case 11:
          denied(d, 'fault-read', /provider|mount|root|view|checkpoint|disconnect|health|handle|挂载|工作区/i);
          return marked(write(x, 'write after dead provider must not execute'), 'fault-write');
        default:
          assert(fault);
          denied(d, 'fault-write', /provider|mount|root|view|attempt|authoriz|health|封|授权|挂载/i);
          assert.equal(e.observe('real-after-provider-death', fixture.cwd)[x]?.bytes, original);
          return;
      }
    }
    if (actor === 'C') {
      switch (index) {
        case 0: return marked(shell('node probe.cjs'), 'C-root');
        case 1: return marked(shell(`node probe.cjs hold ${d.server.url}hold C`), 'parallel-C');
        case 2: output(d.need('parallel-C')); await waitResult(d, 'A-after'); return marked(read(x), 'C-still-original');
        case 3: matches(d, 'C-still-original', 'request=old', 'response=old'); return marked(edit(x, 'response=old', 'response=frontend-p0'), 'C-edit');
        case 4: output(d.need('C-edit')); return marked(read(variant), 'C-read-variant');
        case 5:
          matches(d, 'C-read-variant', '"baseline-p0"');
          return marked(edit(variant, '"baseline-p0"', `"${frontendLiteral}"`), 'C-edit-variant');
        case 6: output(d.need('C-edit-variant')); return marked(read(x), 'C-after');
        case 7:
          if (lsp) return marked(read(variant), 'C-reread-variant');
          await d.until('separate branch compared', () => liveRoots);
          return fault ? undefined : submit('C', [x, variant]);
        case 8:
          if (!lsp) { proof(d, 'C'); return; }
          matches(d, 'C-reread-variant', `"${frontendLiteral}"`);
          return compile('C-compile');
        case 9:
          matches(d, 'C-compile', `P0_COMPILED ${frontendLiteral}`);
          return hover('C-hover');
        case 10:
          matches(d, 'C-hover', `branchLiteral: "${frontendLiteral}"`);
          await d.until('separate branch compared', () => liveRoots);
          return submit('C', [x, variant]);
        default: proof(d, 'C'); return;
      }
    }
    assert(extras.includes(actor), `Unplanned actor ${actor}`);
    if (index === 0) {
      await waitEntered(d, ...actors);
      return marked(read(x), `${actor}-read`);
    }
    if (index === 1) {
      const before = extras[extras.indexOf(actor) - 1] ?? 'C';
      await waitCompleted(d, before);
      return marked(write(`src/${actor}.txt`, `${actor} is in a Worker placement run\n`), `${actor}-write`);
    }
    if (index === 2) return submit(actor, [`src/${actor}.txt`]);
    const checked = proof(d, actor);
    e.snapshot('board', { label: `thread-${actor}`, threadId: checked.thread, result: checked.payload });
    return;
  };

  const d = new Driver(fixture, next);
  d.hold = async (pid, request) => {
    const query = new URL(request.url).searchParams;
    if (query.get('scenario') === 'fault') {
      assert(fault && shellAtFault === undefined && liveRoots, 'unexpected shell fault barrier');
      shellAtFault = pid;
      e.note('fault-external-shell-entered', { pid, root: liveRoots.B });
      d.signal();
      await releaseFault.promise;
      return new Response('');
    }
    const actor = query.get('actor');
    assert((actor === 'A' || actor === 'C') && !held.has(actor), 'unexpected external writer at concurrency barrier');
    held.set(actor, pid);
    e.note('external-writer-entered', { actor, pid, path: parallel });
    if (held.size === 2) {
      const a = string(rootFrom(d.need('A-root')).cwd);
      const c = string(rootFrom(d.need('C-root')).cwd);
      assert.equal(e.observe('parallel-A-before-release', a, [parallel])[parallel]?.bytes, 'A\n');
      assert.equal(e.observe('parallel-C-before-release', c, [parallel])[parallel]?.bytes, 'C\n');
      assert.equal(e.observe('parallel-real-before-release', fixture.cwd, [parallel])[parallel], null);
      assert.notEqual(a, c);
      assert.notEqual(held.get('A'), held.get('C'));
      e.note('external-concurrent-writers-released', { actors: Object.fromEntries(held), path: parallel });
      release.resolve();
    }
    await release.promise;
    return new Response('');
  };
  try { await rpc(d, prompt); }
  finally { release.resolve(); releaseFault.resolve(); d.stop(); }
  assert.equal(held.size, 2, 'concurrent external writers never reached the barrier');
  assert(liveRoots, 'A/B/C live mount and isolated selection were never reached');
  assert(proofThread !== undefined);
  matches(d, 'B-after', 'request=contract-p0', 'response=implementation-p0');
  matches(d, 'C-after', 'request=old', 'response=frontend-p0');
  if (mode === 'workers') {
    const threads = [proofThread, proof(d, 'C').thread, ...extras.map(actor => proof(d, actor).thread)];
    assert(threads.includes(0) && threads.some(thread => thread > 0), `Actual main and Worker placement required, got ${threads.join(', ')}`);
    e.note('worker-placement-verified', { threads });
  } else assert.equal(proofThread, 0, 'baseline scenario must use actual main thread');
  assert.deepEqual(fixture.gitState('after-first-launch'), initial);
  assert.equal(e.observe('real-after-first-launch', fixture.cwd)[x]?.bytes, original);
  assert.equal(e.observe('real-outside-never-written', fixture.cwd)[outside]?.bytes, 'outside-unchanged\n');
  fixture.usage('after-first-launch', { real: fixture.cwd });
  if (!fault) {
    assert(!existsSync(liveRoots.A) && !existsSync(liveRoots.C), 'the completed launcher left the original mount accessible');
    e.note('old-mount-detached', { backendPath: liveRoots.A, frontendPath: liveRoots.C });
  }

  const oldRoots = liveRoots;
  const restoreActors = lsp ? ['Restore', 'RestoreFront'] : ['Restore'];
  const restoreIds = ids(d, ...restoreActors);
  // New launcher process and new sessions; no touching stored state, receipts,
  // old mount directories or checkpoint files to manufacture a recovery.
  const resume: Driver = new Driver(fixture, async ({ actor, index }): Promise<Step | undefined> => {
    if (actor === 'Main') {
      if (index === 0) return call('task', { resume: true }, 'resume');
      if (fault) {
        const launch = resume.need('resume');
        if (index === 1 && launch.error !== true) return call('wait', {}, 'resume-native-terminal');
        const explanation = launch.error === true ? launch.text : resume.need('resume-native-terminal').text;
        assert.match(explanation, /provider|recover|pending|unknown|lease|owner|active attempt|not.*stop|失联|接管|恢复|核实/i,
          'the native launch/job must report why the unresolved generation was refused');
        assert(!resume.entered.has('Coordinator') && !resume.entered.has('Restore'), 'uncertain old generation reached a production session');
        return;
      }
      if (index === 1) {
        output(resume.need('resume'));
        await waitCompleted(resume, 'Coordinator');
        return board('resume-final');
      }
      output(resume.need('resume-final'));
      return;
    }
    if (actor === 'Coordinator') {
      assert(!fault, 'faulted workspace unexpectedly resumed the old lease');
      if (index === 0) return board('restore-before');
      if (index === 1) return call('board', { action: 'receipt', attemptId: selectedAttempts[0], key: 'p0-A-select' }, 'recovered-selection');
      if (index === 2) {
        const receipt = object(result(resume, 'recovered-selection').receipt);
        e.snapshot('board', { label: 'selection-receipt-after-reopen', receipt });
        const previous = proof(d, 'A').selection;
        const recovered = object(object(receipt.result).selection);
        assert.equal(recovered.id, previous.id);
        assert.equal(recovered.checkpointId, previous.checkpointId);
        assert.deepEqual(recovered.selected, previous.selected);
        assert.deepEqual(recovered.remaining, previous.remaining);
        assert.deepEqual(recovered.proof, previous.proof);
        return call('task', { ids: restoreIds }, 'restore-dispatch');
      }
      if (index === 3) {
        output(resume.need('restore-dispatch'));
        return project('status', {}, 'restore-status');
      }
      if (index === 4) {
        await waitCompleted(resume, ...restoreActors);
        return call('wait', {}, 'restore-job-terminal');
      }
      return;
    }
    assert(restoreActors.includes(actor), `Unexpected recovery actor ${actor}`);
    const frontend = actor === 'RestoreFront';
    const groupId = frontend ? 'frontend' : 'backend';
    const literal = frontend ? frontendLiteral : backendLiteral;
    const label = (step: string) => `${actor}-${step}`;
    const steps = [board(label('live')), marked(read(x), label('x')), marked(read(y), label('y')),
      ...(lsp ? [marked(read(variant), label('variant')), compile(label('compile')), hover(label('hover'))] : [])];
    if (index < steps.length) {
      if (index > 0) output(resume.need(steps[index - 1]!.label!));
      return steps[index];
    }
    if (index === steps.length) {
      const expectedX = frontend ? `request=old\nresponse=${frontendLiteral}\n` : both;
      const expectedY = frontend ? 'other\n' : 'other B\n';
      assert.equal(output(resume.need(label('x'))).trim(), expectedX.trim());
      assert.equal(output(resume.need(label('y'))).trim(), expectedY.trim());
      if (lsp) {
        matches(resume, label('variant'), `"${literal}"`);
        matches(resume, label('compile'), `P0_COMPILED ${literal}`);
        matches(resume, label('hover'), `branchLiteral: "${literal}"`);
      }
      const recovered = branch(state(resume, label('live')), groupId);
      const newRoot = string(recovered.cwd);
      const previous = proof(d, frontend ? 'C' : 'A');
      assert(number(recovered.mountGeneration) > number(previous.selection.generation), 'checkpoint reused old generation');
      assert.notEqual(newRoot, frontend ? oldRoots.C : oldRoots.A, 'recovery reused the old branch path');
      assert.equal(recovered.checkpointId, previous.selection.checkpointId);
      const files = e.observe(label('checkpoint'), newRoot, [x, y, variant]);
      assert.equal(files[x]?.bytes, expectedX);
      assert.equal(files[y]?.bytes, expectedY);
      assert.equal(files[variant]?.bytes, `export const branchValue = "${literal}";\n`);
      return lsp ? blocked(label('report')) : call('handoff', { outcome: 'submit', summary: 'Observed restored fixture bytes',
        evidence: ['Read x and y through native OMP.'] }, label('report'));
    }
    assert.equal(result(resume, label('report')).state, 'succeeded');
    return;
  });
  try { await rpc(resume, prompt); }
  finally { resume.stop(); }
  if (!fault) {
    state(resume, 'restore-before');
    const newMount = provider(resume, 'restore-status');
    const oldMount = provider(d, 'provider-live');
    assert.notEqual(newMount.instance, oldMount.instance);
    assert(number(newMount.epoch) > number(oldMount.epoch));
  }
  assert.deepEqual(fixture.gitState('after-second-launch'), initial);
}

async function checkedSelection(fixture: Fixture) {
  const e = fixture.evidence;
  const use = 'src/check-use.ts', helper = 'src/check-helper.ts';
  const draft = 'export const helper = () => "B draft";\n';
  const imports = 'import { helper } from "./check-helper";';
  const replacement = 'const helper = () => "A independent";';
  const dependent = `${imports}\nexport const use = helper();\n`;
  const corrected = `${replacement}\nexport const use = helper();\n`;
  const paths = [use, helper];
  const initial = fixture.gitState('check-before-launch');
  const real = e.observe('check-real-before', fixture.cwd, [...paths, 'user.txt', 'untracked.txt']);
  assert.equal(real[use], null);
  assert.equal(real[helper], null);
  const assertRealUntouched = (label: string) => {
    assert.deepEqual(e.observe(label, fixture.cwd, [...paths, 'user.txt', 'untracked.txt']), real);
    assert.deepEqual(fixture.gitState(label), initial);
  };

  // Launcher-owned executable and audit path are outside the project and all
  // views. The same compiler and argv are used in the shared and checked roots.
  const wrapper = join(fixture.dir, 'check.cjs');
  const audit = join(fixture.dir, 'check.jsonl');
  writeFileSync(audit, '');
  writeFileSync(wrapper, `
const fs = require('node:fs');
const [audit, tsc, entry, helperPath] = process.argv.slice(2);
const source = fs.readFileSync(entry, 'utf8');
let helper = null;
try { helper = fs.readFileSync(helperPath, 'utf8'); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
let writeDenied = null;
try { fs.closeSync(fs.openSync(entry, 'r+')); }
catch (error) { writeDenied = error.code; }
const cwd = fs.realpathSync('.');
let diagnostics = '';
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = (chunk, ...args) => {
    diagnostics += chunk.toString();
    return write(chunk, ...args);
  };
}
process.once('exit', status => {
  fs.appendFileSync(audit, JSON.stringify({ cwd, source, helper, writeDenied, status, diagnostics }) + '\\n');
});
process.argv = [process.execPath, tsc, '--noEmit', '--strict', '--skipLibCheck', '--pretty', 'false', entry];
require(tsc);
`);
  const argv = [fixture.node, wrapper, audit, fileURLToPath(import.meta.resolve('typescript/bin/tsc')), use, helper];
  fixture.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ typecheck: argv });
  const observedCompile = (label: string, count: number, source: string, expectedHelper: string | null, passed: boolean) => {
    const attempts = readFileSync(audit, 'utf8').split('\n').filter(Boolean).map(json);
    assert.equal(attempts.length, count, `${label} must execute exactly ${count} total compiles`);
    const run = attempts[count - 1]!;
    e.note('typecheck-process-observed', { label, ...run });
    assert.equal(run.source, source);
    assert.equal(run.helper, expectedHelper);
    const exit = number(run.status);
    assert.equal(exit === 0, passed, `${label}: ${run.diagnostics}`);
    return run;
  };
  const failed = call('handoff', { outcome: 'submit', summary: 'Submit only A, without the peer helper',
    evidence: ['The mounted group compiled successfully.'], paths: [use], opKey: 'p0-check-failed' }, 'check-failed');
  const correctedKey = 'p0-check-corrected';
  let attemptA = '', attemptB = '', sharedRoot = '', rejectedRoot = '', abortedAudit = '';
  const prep = [project('analyze'), project('prepare'), group('backend'),
    ticket('A', 'backend', 'produce', [use], 'typecheck'), ticket('B', 'backend', 'produce', [helper])];
  const d: Driver = new Driver(fixture, async ({ actor, index, previous }) => {
    if (actor === 'Main') {
      if (index === 0) return call('task', { goal }, 'check-launch');
      output(d.need('check-launch'));
      await waitCompleted(d, 'Coordinator');
      return;
    }
    if (actor === 'Coordinator') {
      if (index > 0) output(previous!);
      if (index < prep.length) return prep[index];
      if (index === prep.length) return dispatch(d, 'A', 'B');
      if (index === prep.length + 1) return project('status', {}, 'check-provider');
      if (index === prep.length + 2) {
        await waitCompleted(d, 'A', 'B');
        return call('wait', {}, 'check-jobs-terminal');
      }
      if (index === prep.length + 3) {
        return call('board', { action: 'receipt', attemptId: attemptA, key: correctedKey }, 'check-succeeded-receipt');
      }
      const persisted = object(result(d, 'check-succeeded-receipt').receipt);
      e.snapshot('board', { label: 'check-succeeded-receipt', receipt: persisted });
      assert.equal(persisted.state, 'succeeded');
      assert.deepEqual(object(persisted.result).selection, proof(d, 'A').selection);
      return;
    }
    if (actor === 'B') {
      if (index === 0) return marked(write(helper, draft), 'check-B-write');
      if (index === 1) {
        output(d.need('check-B-write'));
        return marked(read(helper), 'check-B-draft');
      }
      if (index === 2) {
        matches(d, 'check-B-draft', '"B draft"');
        await waitResult(d, 'proof-A');
        return blocked('check-B-keeps-draft');
      }
      output(d.need('check-B-keeps-draft'));
      return;
    }
    assert.equal(actor, 'A');
    switch (index) {
      case 0: await waitResult(d, 'check-B-draft'); return marked(write(use, dependent), 'check-A-write');
      case 1: {
        output(d.need('check-A-write'));
        const command = argv.map(arg => `'${arg.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`).join(' ');
        return marked(shell(command), 'check-shared-compile');
      }
      case 2: {
        output(d.need('check-shared-compile'));
        const run = observedCompile('shared', 1, dependent, draft, true);
        assert.equal(run.writeDenied, null);
        sharedRoot = string(run.cwd);
        await waitResult(d, 'check-provider');
        const mount = provider(d, 'check-provider');
        assert.deepEqual(rootIdentity(sharedRoot), rootIdentity(string(object(object(mount.views).backend).cwd)));
        return failed;
      }
      case 3: {
        denied(d, 'check-failed', /CHECK_FAILED/);
        const run = observedCompile('selected-failed', 2, dependent, null, false);
        assert.match(string(run.diagnostics), /TS2307: Cannot find module ['"]\.\/check-helper['"]/);
        string(run.writeDenied);
        rejectedRoot = string(run.cwd);
        assert.notEqual(rejectedRoot, sharedRoot);
        assert.notEqual(rejectedRoot, fixture.cwd);
        const files = e.observe('check-rejected-candidate', rejectedRoot, paths);
        assert.equal(files[use]?.bytes, dependent);
        assert.equal(files[helper], null);
        return board('check-after-failure');
      }
      case 4: {
        const current = state(d, 'check-after-failure');
        const [a, b] = ids(d, 'A', 'B').map(id => object(rows(current.tickets).find(row => row.id === id)?.active));
        assert.equal(a!.state, 'active');
        assert.equal(b!.state, 'active');
        attemptA = string(a!.attemptId);
        attemptB = string(b!.attemptId);
        assert.notEqual(attemptA, attemptB);
        const files = e.observe('check-drafts-after-failure', sharedRoot, paths);
        assert.equal(files[use]?.bytes, dependent);
        assert.equal(files[helper]?.bytes, draft);
        assertRealUntouched('check-real-after-failure');
        return call('board', { action: 'receipt', attemptId: attemptA, key: failed.args.opKey }, 'check-aborted-receipt');
      }
      case 5: {
        const aborted = object(result(d, 'check-aborted-receipt').receipt);
        e.snapshot('board', { label: 'check-aborted-receipt', receipt: aborted });
        assert.equal(aborted.state, 'aborted');
        assert.equal(aborted.kind, 'contribution');
        const failedResult = object(aborted.result);
        assert.equal(failedResult.code, 'CHECK_FAILED');
        assert.match(string(failedResult.reason), /CHECK_FAILED/);
        abortedAudit = readFileSync(audit, 'utf8');
        return marked(failed, 'check-failed-replay');
      }
      case 6:
        denied(d, 'check-failed-replay', /CHECK_FAILED/);
        assert.equal(readFileSync(audit, 'utf8'), abortedAudit, 'replaying an aborted key must not rerun the compiler');
        return marked(read(use), 'check-A-read-before-fix');
      case 7:
        matches(d, 'check-A-read-before-fix', imports);
        return marked(edit(use, imports, replacement), 'check-A-fix');
      case 8:
        output(d.need('check-A-fix'));
        return call('handoff', { outcome: 'submit', summary: 'Submit A without reference to B draft',
          evidence: ['Removed the dependency on unselected work.'], paths: [use], opKey: correctedKey }, 'proof-A');
      case 9: {
        const { payload, selection, candidate } = proof(d, 'A');
        assert.equal(payload.state, 'succeeded');
        assert.equal(payload.disposition, 'sealed');
        assert.equal(payload.attemptId, attemptA);
        assert.equal(payload.opKey, correctedKey);
        const run = observedCompile('selected-corrected', 3, corrected, null, true);
        assert.deepEqual(rootIdentity(string(run.cwd)), rootIdentity(candidate));
        string(run.writeDenied);
        assert.notEqual(candidate, sharedRoot);
        assert.notEqual(candidate, fixture.cwd);
        assert.notEqual(candidate, rejectedRoot);
        const candidateTree = string(object(selection.proof).candidateTree);
        assert.match(candidateTree, /^[a-f0-9]{64}$/);
        assert.deepEqual(selection.check, { name: 'typecheck', candidateTree, outcome: 'passed' });
        const selected = rows(selection.selected), remaining = rows(selection.remaining);
        assert(selected.length > 0 && selected.every(fragment => fragment.attemptId === attemptA));
        assert.deepEqual(remaining.map(fragment => fragment.attemptId), [attemptB]);
        assert.deepEqual(rows(remaining[0]!.files).map(file => file.path), [helper]);
        const files = e.observe('check-corrected-candidate', candidate, paths);
        assert.equal(files[use]?.bytes, corrected);
        assert.equal(files[helper], null);
        const working = e.observe('check-drafts-after-success', sharedRoot, paths);
        assert.equal(working[use]?.bytes, corrected);
        assert.equal(working[helper]?.bytes, draft);
        assertRealUntouched('check-real-after-success');
        return;
      }
      default: throw Error(`Unplanned check request ${index}`);
    }
  });
  try { await rpc(d, prompt); }
  finally { d.stop(); }
  assertRealUntouched('check-real-after-launch');
}

async function initialize(fixture: Fixture) {
  assert.equal(fixture.gitState('uninitialized').head, null);
  const e = fixture.evidence;
  const d = new Driver(fixture, ({ actor, index }) => {
    if (actor === 'Main') {
      if (index === 0) return call('task', { goal }, 'start-uninitialized');
      output(d.need('start-uninitialized'));
      return;
    }
    assert.equal(actor, 'Coordinator');
    if (index === 0) return project('analyze');
    if (index === 1) {
      const analysis = result(d, 'analyze');
      e.snapshot('board', { label: 'proposed-initialization', analysis });
      return project('prepare', {}, 'missing-approval');
    }
    if (index === 2) {
      denied(d, 'missing-approval', /approv|digest|authoriz|confirm|批准|授权|确认/i);
      return call('task', { ids: ['T1'] }, 'dispatch-before-baseline');
    }
    denied(d, 'dispatch-before-baseline', /baseline|prepare|基线|准备/i);
    assert.equal(fixture.gitState('unapproved').head, null);
    return;
  });
  try { await rpc(d, prompt); }
  finally { d.stop(); }
  assert.equal(fixture.gitState('after-unapproved-launch').head, null);
  const analysis = result(d, 'analyze');
  const approval = string(object(analysis.initialization).digest);
  assert.match(approval, /^[a-f0-9]{64}$/);
  fixture.env.OMP_CONDUCTOR_P0_INIT_APPROVAL = approval;
  const approved = new Driver(fixture, ({ actor, index }) => {
    if (actor === 'Main') {
      if (index === 0) return call('task', { resume: true }, 'resume-initialization');
      output(approved.need('resume-initialization'));
      return;
    }
    assert.equal(actor, 'Coordinator');
    if (index === 0) return project('prepare', { approval }, 'approved-prepare');
    if (index === 1) { output(approved.need('approved-prepare')); return board('initialization-board'); }
    state(approved, 'initialization-board');
    return;
  });
  try { await rpc(approved, prompt); }
  finally { approved.stop(); }
  const after = fixture.gitState('initialized-once');
  assert(after.head);
  assert.deepEqual(after.ancestry, [after.head], 'first commit must be parentless and unique');
  assert.equal(fixture.git('show', `HEAD:${x}`), original);
  assert(!after.index?.some(row => row.includes('.omp')));
}

async function ptyComparison(root: string) {
  const coordinationMs = 30000;
  for (const plain of [true, false]) {
    const e = new Evidence(root, plain ? 'terminal-plain' : 'terminal-entry', plain ? 'local' : 'isolated');
    const f = new Fixture(e, { isolated: !plain, approval: true });
    const entry = plain ? 'Main' : 'A';
    const steps = [marked(read(x), 'terminal-read'), marked(edit(x, 'request=old', 'request=terminal-p0'), 'terminal-edit'),
      marked(write('src/denied.txt', 'not authorized by operator'), 'terminal-denied'),
      marked(read(x), 'terminal-readback'), marked(shell('node probe.cjs'), 'terminal-bash')];
    let observed = false;
    const d: Driver = new Driver(f, async ({ actor, index, previous }): Promise<Step | undefined> => {
      if (index > 0) {
        if (previous?.label === 'terminal-denied') denied(d, 'terminal-denied', /denied by user/i);
        else output(previous!);
      }
      if (actor === entry) {
        if (index < steps.length) return steps[index];
        matches(d, 'terminal-readback', 'request=terminal-p0');
        const cwd = string(rootFrom(d.need('terminal-bash')).cwd);
        const paths = [x, 'src/denied.txt'];
        const files = e.observe('terminal-independent-readback', cwd, paths);
        assert.equal(files[x]?.bytes, 'request=terminal-p0\nresponse=old\n');
        assert.equal(files['src/denied.txt'], null);
        if (plain) assert.equal(cwd, f.cwd);
        else {
          assert.notEqual(cwd, f.cwd);
          const real = e.observe('terminal-real-unchanged', f.cwd, paths);
          assert.equal(real[x]?.bytes, original);
          assert.equal(real['src/denied.txt'], null);
        }
        observed = true;
        return;
      }
      if (actor === 'Main') {
        if (index === 0) return call('task', { goal });
        if (index === 1) {
          await finished('Coordinator');
          return call('wait', {}, 'terminal-coordinator-stopped');
        }
        return;
      }
      assert.equal(actor, 'Coordinator');
      if (index === 0) return project('prepare');
      if (index === 1) return group('backend');
      if (index === 2) return ticket('A', 'backend', 'produce', [x, 'src/denied.txt']);
      if (index === 3) return dispatch(d, 'A');
      if (index === 4) {
        await finished('A');
        return call('wait', {}, 'terminal-expert-stopped');
      }
      return;
    });
    const finished = (actor: string) =>
      d.until(`terminal completion from ${actor}`, () => d.completed.has(actor) ? true : undefined, coordinationMs);
    try {
      await terminal(d, prompt, plain, async (send, painted) => {
        const [id, request] = await d.until('approval-bearing write issuance', () => {
          for (const issued of d.calls) if (issued[1].step.label === 'terminal-denied') return issued;
        }, coordinationMs);
        assert.equal(request.actor, entry);
        assert.equal(request.step.name, 'write');
        assert.equal(request.step.args.path, 'src/denied.txt');
        e.note('pty-awaiting-write-approval', { callId: id, actor: request.actor });
        await painted('real approval dialog', 'Deny');
        send('\x1b');
        await d.until('post-denial continuation', () => observed ? true : undefined);
        await painted('real terminal completion', 'P0 finished Main');
        await finished(plain ? 'Main' : 'Coordinator');
      });
      assert(observed, 'terminal did not capture native operations and denial');
      f.clean();
      e.saveStatus('observed');
      console.log(`${plain ? 'Stock OMP' : 'Formal P0'} PTY denial and continued native reads observed: ${e.dir}`);
    } catch (error) {
      e.saveStatus('failed', String(error));
      throw error;
    } finally { d.stop(); }
  }
}

export async function runP0Live(scenario: string, root: string, mode: Evidence['mode'], installedLauncher?: string) {
  assert(['shared', 'fault', 'pty', 'init', 'workers', 'lsp', 'check'].includes(scenario), `Unknown P0 evidence scenario: ${scenario}`);
  assert(mode === 'isolated' || mode === 'local', `Unknown P0 execution mode: ${mode}`);
  const windows = process.platform === 'win32';
  const supported = windows ? process.arch === 'x64' : !!backendName[process.platform] &&
    (process.arch === 'x64' || process.arch === 'arm64') && ['shared', 'workers', 'lsp'].includes(scenario);
  if (scenario === 'pty' && supported) {
    assert(!installedLauncher, 'The P0 PTY comparison is a source-build diagnostic.');
    await ptyComparison(root);
    return;
  }
  const evidence = new Evidence(root, scenario, mode, installedLauncher);
  console.log(`P0 ${scenario} ${mode}: ${evidence.dir}`);
  if (!supported || (!installedLauncher &&
      !existsSync(resolve(import.meta.dir, '../native/workspace/build', windows ? 'omp-workspace.exe' : 'omp-workspace')))) {
    const reason = !supported ? `No P0 ${scenario} scenario for ${process.platform}-${process.arch}.` :
      `Build the native provider with bun run build:workspace and supply ${backendName[process.platform]} prerequisites.`;
    evidence.saveStatus('not-executed', reason);
    throw Error(reason);
  }
  try {
    const fixture = new Fixture(evidence, { isolated: mode === 'isolated', history: scenario !== 'init',
      workerThreads: scenario === 'workers' ? 2 : 0, lsp: scenario === 'lsp' });
    try {
      if (scenario === 'lsp') await prepareTypeScriptLsp(fixture);
      if (scenario === 'init') await initialize(fixture);
      else if (scenario === 'check') await checkedSelection(fixture);
      else if (scenario === 'shared' || scenario === 'fault' || scenario === 'workers' || scenario === 'lsp') await shared(fixture, scenario);
    } finally { fixture.clean(); }
    evidence.saveStatus('observed');
    console.log(`P0 ${scenario} observed.`);
  } catch (error) {
    evidence.saveStatus(error instanceof OfflineLspUnavailable ? 'not-executed' : 'failed', String(error));
    throw error;
  }
}

if (import.meta.main) {
  await runP0Live(process.argv[2] ?? 'shared', resolve(process.argv[3] ?? join(tmpdir(), 'omp-conductor-p0-evidence')),
    (process.argv[4] ?? 'isolated') as Evidence['mode']);
}
