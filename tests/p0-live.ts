// Set OMP_CONDUCTOR_LIVE=1 to exercise real workspace publication, recovery and Git delivery.
// bun tests/p0-live.ts [shared|fault|pty|init|workers|lsp|check] [evidence-root] [isolated|local]
// shared/workers/lsp also support a built Linux FUSE3 or Darwin macFUSE provider; the other scenarios require Windows x64.
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { both, call, compileEntry, Driver, edit, Evidence, Fixture, frontendEntry, frontendVariant, json, onlyA, original, outside,
  read, rootIdentity, rpc, shell, terminal, variant, write, x, y, type Json, type Step, type ToolResult } from './p0-driver.ts';
import { OfflineLspUnavailable, prepareTypeScriptLsp } from './p0-typescript.ts';
import { assertFiles, content, finished, native, publication, rejected, result, run, scripted, snapshot, unchangedGit } from './p1-live-driver.ts';
import type { Script } from './p1-live-driver.ts';
import { assertCommitted } from './p2-live-git.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { reconcileWorkspace } from '../src/tools/recovery.ts';

const backendName: Partial<Record<NodeJS.Platform, string>> = { win32: 'winfsp', linux: 'fuse3', darwin: 'macfuse' };
const prompt = 'P0-fixture-command: run the disposable workspace evidence script.';
const goal = 'Verify shared and independent roots against a real temporary Git project.';
const parallel = 'src/parallel.tmp';
const backendLiteral = 'contract-p0';
const frontendLiteral = 'frontend-p0';
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc')).replaceAll('\\', '/').replaceAll("'", "'\\''");
const compile = (label: string, entry = compileEntry) => marked(shell(`node probe.cjs compile '${tsc}' '${entry}'`), label);
const hover = (label: string, entry = compileEntry) => call('lsp', { action: 'hover', file: entry, line: 2, symbol: 'branchLiteral' }, label);
const p0 = (actor: string) => `P0Actor_${actor}`;
const marked = (step: Step, label: string): Step => ({ ...step, label });
const board = (label: string) => call('board', {}, label);
const project = (action: string, rest: Json = {}, label = action) => call('project', { action, ...rest }, label);
const group = (name: string, fields: Json = {}) => call('group', { action: 'create', name, purpose: 'Disposable workspace fixture', ...fields }, `group-${name}`);
const ticket = (actor: string, name: string, groupId: string, access: 'produce' | 'inspect', resources: string[], fields: Json = {}) => call('ticket', {
  action: 'create', spec: { name, groupId, access, resources, title: `Fixture ${actor}`,
    brief: `${p0(actor)}: Follow the scripted fixture only.`,
    criteria: ['Verify only the prescribed fixture operations and paths.'], depends: [], ...fields },
}, `ticket-${actor}`);
const submit = (label: string, outcome: 'ready' | 'submit', paths?: string[]) => call('handoff', {
  outcome, summary: `Fixture ${label}`, evidence: ['Independent observer compares the mounted and original files.'],
  paths, opKey: label,
}, label);
const blocked = (label: string) => call('handoff', { outcome: 'blocked', summary: `Fixture ${label}`,
  evidence: ['Independent observer will compare the on-disk branch and recovered checkpoint.'], opKey: label }, label);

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
const waitResult = (driver: Driver, label: string) => driver.until(label, () => driver.get(label));
const waitCompleted = (driver: Driver, ...actors: string[]) => driver.until(`completion of ${actors.join(',')}`,
  () => actors.every(actor => driver.completed.has(actor)) ? true : undefined, 60_000);
const waitEntered = (driver: Driver, ...actors: string[]) => driver.until(`live participants ${actors.join(',')}`,
  () => actors.every(actor => driver.entered.has(actor)) ? true : undefined);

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
  const fault = mode === 'fault', lsp = mode === 'lsp';
  const sampleNames = ['RequestSample', 'ResponseSample', 'CursorSample', 'OffsetSample', 'LimitSample', 'TokenSample', 'SchemaSample',
    'ErrorSample', 'RetrySample', 'CacheSample', 'TimeoutSample', 'HeaderSample', 'QuerySample'];
  const workers = mode === 'workers' ? sampleNames.map((_, i) => `Worker${i + 1}`) : [];
  const actors = ['A', 'B', 'C', ...workers];
  const frontendX = 'request=old\nresponse=frontend-p0\n';
  const variantBytes = (literal: string) => `export const branchValue = "${literal}";\n`;
  const publishedPaths = { [x]: onlyA, [y]: 'other\n', [variant]: variantBytes(backendLiteral),
    [frontendVariant]: variantBytes(fault ? 'baseline-p0' : frontendLiteral), [outside]: 'outside-unchanged\n', [parallel]: null };
  let liveRoots: { A: string; B: string; C: string } | undefined;
  const compared = Promise.withResolvers<void>();
  const published = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const releaseFault = Promise.withResolvers<void>();
  const held = new Map<string, number>();
  let shellAtFault: number | undefined;
  const firstKey = 'A-publish-own-draft';
  const recoverReceipt = (attemptId: string, label: string) => call('board_query', { action: 'receipt', attemptId, key: firstKey }, label);
  const verifyReceipt = (data: Json, first: Json) => {
    const receipt = object(data.receipt);
    assert.equal(receipt.state, 'succeeded');
    const recorded = object(receipt.result);
    for (const key of ['batchId', 'publishedRev', 'paths', 'attemptIds', 'selectedIds'] as const) {
      assert.deepEqual(recorded[key], first[key]);
    }
  };
  const restoreActors = lsp ? ['Restore', 'RestoreFront'] : ['Restore'];
  const groupDetail = (groupId: string, label: string) => call('board_query', { groupId, detailPath: ['groups', 0] }, label);
  const prep = [project('analyze'), project('prepare'), group('backend'), group('frontend'),
    ticket('A', 'UpdateRequestContract', 'backend', 'produce', [x, variant, parallel]),
    ticket('B', 'UpdateResponseDraft', 'backend', 'produce', [x, y]),
    ticket('C', 'CheckFrontendIsolation', 'frontend', 'produce', [x, frontendVariant, parallel]),
    ...workers.map((actor, i) => ticket(actor, sampleNames[i]!, 'frontend', 'produce', [`src/${actor}.txt`]))];
  fixture.usage('before-mount', { real: fixture.cwd });
  const d: Driver = scripted(fixture, {
    async *Main() {
      yield* native(call('task', { name: 'WorkspaceComparison', goal }, 'launch'));
      await finished(d, 'Coordinator');
      if (!fault) {
        yield* native(call('wait', {}, 'coordinator-drained'));
        for (const id of ['backend', 'frontend']) yield* snapshot(fixture, groupDetail(id, `settled-${id}`));
      }
      const final = yield* snapshot(fixture, board('main-final'));
      assert.equal(final.closed, false, 'The remaining backend draft must not be delivered automatically');
      if (fault) {
        const first = result(d, firstKey);
        verifyReceipt(yield* snapshot(fixture, recoverReceipt(string(first.attemptId), 'durable-receipt-after-provider-death')), first);
      }
    },
    async *Coordinator() {
      for (const step of prep) yield* run(step);
      const before = yield* snapshot(fixture, board('inventory-before-dispatch'));
      const a = branch(before, 'backend'), b = branch(before, 'frontend');
      assert.equal(a.head, b.head);
      assert(!a.cwd && !b.cwd, 'Creating a logical group eagerly mounted a root');
      yield* native(dispatch(d, ...actors));
      yield* snapshot(fixture, project('status', {}, 'provider-live'));
      provider(d, 'provider-live');
      if (fault) {
        await d.until('active shell at the provider fault', () => shellAtFault);
        yield* snapshot(fixture, project('status', {}, 'provider-at-fault'));
      }
      await waitCompleted(d, ...actors);
      // A model completing its script does not close its native job. Each wait
      // may acknowledge just one of the members, including LSP owners.
      for (let i = 0; i < actors.length; i++) {
        const settled = yield call('wait', {}, `expert-jobs-terminal-${i}`);
        if (fault || !output(settled).includes('## Still Running')) break;
      }
      yield* snapshot(fixture, board('coordinator-final'));
    },
    async *A() {
      await waitEntered(d, ...actors);
      const assigned = yield* snapshot(fixture, board('A-board'));
      yield* native(marked(shell('node probe.cjs'), 'A-root'));
      yield* native(marked(shell(`node probe.cjs hold ${d.server.url}hold A`), 'parallel-A'));
      assert.match(yield* native(marked(read(x), 'A-initial')), /request=old\nresponse=old/);
      yield* native(marked(edit(x, 'request=old', 'request=contract-p0'), 'A-edit'));
      yield* native(marked(read(variant), 'A-read-variant'));
      yield* native(marked(edit(variant, '"baseline-p0"', `"${backendLiteral}"`), 'A-edit-variant'));
      yield* native(marked(read(x), 'A-after'));
      await waitResult(d, lsp ? 'B-hover' : 'B-after');
      await waitResult(d, 'C-after');
      await waitResult(d, 'provider-live');
      rejected(yield marked(write(outside, 'authorization failure must prevent this'), 'outside-rejected'),
        /outside|scope|resource|authoriz|范围|授权/i);
      const backend = branch(assigned, 'backend');
      const a = rootFrom(d.need('A-root')), b = rootFrom(d.need('B-root')), c = rootFrom(d.need('C-root'));
      liveRoots = { A: string(a.cwd), B: string(b.cwd), C: string(c.cwd) };
      const { A, B, C } = liveRoots;
      assert.equal(A, B);
      assert.equal(a.dev, b.dev);
      assert.equal(a.ino, b.ino);
      assert.equal(new Set([A, C, fixture.cwd]).size, 3);
      assert.equal(A, backend.cwd);
      assert.deepEqual(rows(assigned.groups).map(group => group.groupId), ['backend']);
      const peer = yield* snapshot(fixture, call('board', { groupId: 'frontend' }, 'A-peer-board'));
      assert.equal(branch(peer, 'frontend').cwd, undefined, 'The expert saw a peer branch root');
      assert.equal(C, object(object(provider(d, 'provider-live').views).frontend).cwd);
      assert.deepEqual(rootIdentity(A), rootIdentity(B));
      assertFiles(fixture, 'coauthors-see-drafts-in-one-mount', A, { [x]: both, [y]: 'other B\n', [variant]: variantBytes(backendLiteral) });
      assertFiles(fixture, 'independent-branch-before-publication', C,
        { [x]: frontendX, [variant]: variantBytes('baseline-p0'), [frontendVariant]: variantBytes(frontendLiteral) });
      assertFiles(fixture, 'drafts-do-not-land', fixture.cwd,
        { [x]: original, [y]: 'other\n', [variant]: variantBytes('baseline-p0'), [frontendVariant]: variantBytes('baseline-p0') });
      assert.deepEqual(fixture.gitState('before-A-publication'), initial);
      compared.resolve();
      // Remove the isolation probe from C before landing A; the remaining front-end draft is disjoint.
      await waitResult(d, 'C-revert-isolation-probe');
      const batch = publication(yield* snapshot(fixture, submit(firstKey, 'ready', [x, variant])), [x, variant]);
      const active = rows(backend.active);
      const attemptA = object(active.find(row => row.id === ids(d, 'A')[0]));
      const attemptB = object(active.find(row => row.id === ids(d, 'B')[0]));
      assert.notEqual(attemptA.attemptId, attemptB.attemptId);
      assert.deepEqual(batch.attemptIds, [attemptA.attemptId]);
      assert(Array.isArray(batch.selectedIds) && batch.selectedIds.length > 0);
      assertFiles(fixture, 'only-A-lands-on-real-disk', fixture.cwd,
        { [x]: onlyA, [y]: 'other\n', [variant]: variantBytes(backendLiteral), [frontendVariant]: variantBytes('baseline-p0') });
      assertFiles(fixture, 'B-draft-retained-after-A-publication', B, { [x]: both, [y]: 'other B\n' });
      unchangedGit(fixture, 'A-publication-is-not-a-Git-commit', initial);
      const activeAfter = yield* snapshot(fixture, board('A-after-publication'));
      assert(rows(branch(activeAfter, 'backend').active).some(member => member.attemptId === attemptA.attemptId && member.state === 'active'),
        'A must retain production authority after ready');
      const changes = yield* snapshot(fixture, call('board_query', { view: 'changes', groupId: 'backend', cursor: 0 }, 'A-publication-ledger'));
      const event = object(rows(changes.items).find(item => item.kind === 'published' && item.batchId === batch.batchId));
      const authors = rows(event.contributors);
      assert(authors.length > 0 && authors.every(author => author.attemptId === attemptA.attemptId));
      fixture.usage('after-authorized-worktree-publication', { A, B, C, real: fixture.cwd }, provider(d, 'provider-live'));
      if (fault) {
        published.resolve();
        const pid = await d.until('active shell at the provider fault', () => shellAtFault);
        await waitResult(d, 'provider-at-fault');
        const mounted = provider(d, 'provider-at-fault');
        const view = object(object(mounted.views).backend);
        assert.equal(view.cwd, B);
        assert.equal(view.generation, branch(activeAfter, 'backend').mountGeneration);
        e.note('provider-fault-cut', { batchId: batch.batchId, publishedRev: batch.publishedRev,
          checkpoint: string(branch(activeAfter, 'backend').checkpointId), shellPid: pid, view });
        cutProvider(fixture, mounted);
        releaseFault.resolve();
        return;
      }
      const sealed = yield* run(submit('A-seal', 'submit'));
      assert.equal(sealed.state, 'succeeded');
      assert.equal(sealed.disposition, 'no_change');
      assert.equal(sealed.sealed, true);
      published.resolve();
    },
    async *B() {
      yield* native(marked(shell('node probe.cjs'), 'B-root'));
      await waitResult(d, 'A-after');
      const bytes = yield* native(marked(read(x), 'B-sees-A'));
      assert.match(bytes, /request=contract-p0\nresponse=old/);
      assert.match(yield* native(call('grep', { pattern: `request=${backendLiteral}`, path: 'src' }, 'B-grep')), /x\.txt.*request=contract-p0/s);
      assert.match(yield* native(compile('B-compile')), new RegExp(`P0_COMPILED ${backendLiteral}`));
      yield* native(marked(edit(x, 'response=old', 'response=implementation-p0'), 'B-edit'));
      assert.equal(content(yield marked(read(y), 'B-read-y')).trim(), 'other');
      yield* native(marked(write(y, 'other B\n'), 'B-write-y'));
      assert.match(yield* native(marked(read(x), 'B-after')), /request=contract-p0\nresponse=implementation-p0/);
      if (lsp) assert.match(yield* native(hover('B-hover')), /branchLiteral: "contract-p0"/);
      await published.promise;
      if (!fault) {
        assert.equal((yield* run(blocked('B-ends-with-draft'))).state, 'succeeded');
        return;
      }
      assert.equal(content(yield marked(read(y), 'B-reread-y')).trim(), 'other B');
      rejected(yield marked(shell(`node probe.cjs hold ${d.server.url}hold?scenario=fault`), 'fault-shell'),
        /provider|mount|root|view|checkpoint|disconnect|health|unknown|挂载|工作区/i);
      rejected(yield marked(read(x), 'fault-read'), /provider|mount|root|view|checkpoint|disconnect|health|handle|挂载|工作区/i);
      rejected(yield marked(write(x, 'write after dead provider must not execute'), 'fault-write'),
        /provider|mount|root|view|attempt|authoriz|health|封|授权|挂载/i);
      assertFiles(fixture, 'published-A-survives-provider-death', fixture.cwd, publishedPaths);
    },
    async *C() {
      // An opaque shell write window invalidates overlapping reader observations.
      await Promise.all(workers.map(actor => waitResult(d, `${actor}-read`)));
      yield* native(marked(shell('node probe.cjs'), 'C-root'));
      yield* native(marked(shell(`node probe.cjs hold ${d.server.url}hold C`), 'parallel-C'));
      await waitResult(d, 'A-after');
      assert.match(yield* native(marked(read(x), 'C-still-original')), /request=old\nresponse=old/);
      yield* native(marked(edit(x, 'response=old', 'response=frontend-p0'), 'C-edit'));
      yield* native(marked(read(frontendVariant), 'C-read-variant'));
      yield* native(marked(edit(frontendVariant, '"baseline-p0"', `"${frontendLiteral}"`), 'C-edit-variant'));
      assert.match(yield* native(marked(read(x), 'C-after')), /request=old\nresponse=frontend-p0/);
      if (lsp) {
        assert.equal(content(yield marked(read(frontendVariant), 'C-confirm-variant')).trim(), variantBytes(frontendLiteral).trim());
        assert.match(yield* native(compile('C-compile', frontendEntry)), /P0_COMPILED frontend-p0/);
        assert.match(yield* native(hover('C-hover', frontendEntry)), /branchLiteral: "frontend-p0"/);
      }
      await compared.promise;
      yield* native(marked(edit(x, 'response=frontend-p0', 'response=old'), 'C-revert-isolation-probe'));
      await published.promise;
      if (!fault) {
        await finished(d, 'A');
        publication(yield* snapshot(fixture, submit('C-publish', 'submit')), [frontendVariant], true);
      }
    },
    ...Object.fromEntries(workers.map((actor, i) => [actor, async function* (): Script {
      await waitEntered(d, ...actors);
      yield* native(marked(read(x), `${actor}-read`));
      await waitCompleted(d, workers[i - 1] ?? 'C');
      const resource = `src/${actor}.txt`;
      yield* native(marked(write(resource, `${actor} is in a Worker placement run\n`), `${actor}-write`));
      publication(yield* snapshot(fixture, submit(`${actor}-publish`, 'ready', [resource])), [resource]);
      assert.equal((yield* snapshot(fixture, blocked(`${actor}-thread`))).state, 'succeeded');
    }] as const)),
  });
  d.hold = async (pid, request) => {
    const query = new URL(request.url).searchParams;
    if (query.get('scenario') === 'fault') {
      assert(fault && shellAtFault === undefined && liveRoots);
      shellAtFault = pid;
      e.note('fault-external-shell-entered', { pid, root: liveRoots.B });
      d.signal();
      await releaseFault.promise;
      return new Response('');
    }
    const actor = query.get('actor');
    assert((actor === 'A' || actor === 'C') && !held.has(actor), 'Unexpected external writer at concurrency barrier');
    held.set(actor, pid);
    e.note('external-writer-entered', { actor, pid, path: parallel });
    if (held.size === 2) {
      const a = string(rootFrom(d.need('A-root')).cwd), c = string(rootFrom(d.need('C-root')).cwd);
      assertFiles(fixture, 'concurrent-shell-A', a, { [parallel]: 'A\n' });
      assertFiles(fixture, 'concurrent-shell-C', c, { [parallel]: 'C\n' });
      assertFiles(fixture, 'concurrent-shells-do-not-write-real-disk', fixture.cwd, { [parallel]: null });
      assert.notEqual(a, c);
      assert.notEqual(held.get('A'), held.get('C'));
      release.resolve();
    }
    await release.promise;
    return new Response('');
  };
  try { await rpc(d, prompt); }
  finally { compared.resolve(); published.resolve(); release.resolve(); releaseFault.resolve(); d.stop(); }
  assert.equal(held.size, 2);
  assert(liveRoots, 'Live same-group and isolated mounts were never compared');
  const oldRoots = liveRoots;
  const first = result(d, firstKey);
  const attemptId = string(first.attemptId);
  const workersOnDisk = Object.fromEntries(workers.map(actor => [`src/${actor}.txt`, `${actor} is in a Worker placement run\n`]));
  assertFiles(fixture, 'real-publications-after-first-launch', fixture.cwd, { ...publishedPaths, ...workersOnDisk });
  const afterPublication = unchangedGit(fixture, 'only-worktree-changed-after-first-launch',
    { ...initial, untracked: [...(initial.untracked ?? []), ...Object.keys(workersOnDisk)].sort() });
  if (!fault) {
    assert(!existsSync(oldRoots.A) && !existsSync(oldRoots.C), 'The completed launcher left its mounts accessible');
    const threads = ['B-ends-with-draft', ...workers.map(actor => `${actor}-thread`)].map(label => number(result(d, label).threadId));
    if (workers.length) assert(threads.includes(0) && threads.some(thread => thread > 0), `Actual main and Worker placement required: ${threads}`);
    else assert.deepEqual(threads, [0]);
    e.note('worker-placement-verified', { threads });
  }
  if (lsp) {
    // A stopped host can leave an LSP-owning epoch to /reconcile. Require
    // recovery without discarding any tail before starting the next host.
    const store = openWorkspaceStore(fixture.cwd, e.mode);
    try {
      if (store.view().workspace?.coordinator) {
        const recovery = object(await reconcileWorkspace(store));
        e.note('stopped-lsp-epoch', recovery);
        assert.equal(recovery.state, 'rotated');
      }
    } finally { store.close(); }
  }
  const resume: Driver = scripted(fixture, {
    async *Main() {
      const launched = yield call('task', { name: 'RecoverWorkspace', resume: true }, 'resume');
      if (fault) {
        const explanation = launched.error === true ? launched.text : (yield call('wait', {}, 'resume-native-terminal')).text;
        assert.match(explanation, /provider|recover|reconcile|pending|unknown|lease|owner|active attempt|not.*stop|失联|接管|恢复|核实/i);
        assert(!resume.entered.has('Coordinator') && !resume.entered.has('Restore'), 'Uncertain old generation reached a production session');
        const after = yield* snapshot(fixture, board('refused-resume-board'));
        assert.equal(object(after.workspace).runEpoch, object(result(d, 'main-final').workspace).runEpoch);
      } else {
        output(launched);
        await finished(resume, 'Coordinator');
        yield* snapshot(fixture, board('resume-final'));
      }
    },
    async *Coordinator() {
      assert(!fault);
      for (const id of ['backend', 'frontend']) {
        const before = object(result(d, `settled-${id}`).value);
        const after = object((yield* snapshot(fixture, groupDetail(id, `restore-before-${id}`))).value);
        assert.equal(after.head, before.head);
        assert.equal(string(after.checkpointId), before.checkpointId);
      }
      verifyReceipt(yield* snapshot(fixture, recoverReceipt(attemptId, 'durable-receipt-after-reopen')), first);
      // Ready tickets are automatically scheduled. Create restore duties only on the new run.
      yield* run(ticket('Restore', 'ReadRestoredBackend', 'backend', lsp ? 'produce' : 'inspect', lsp ? [variant] : []));
      if (lsp) yield* run(ticket('RestoreFront', 'CompileRestoredFrontend', 'frontend', 'produce', [frontendVariant]));
      yield* native(call('task', { ids: ids(resume, ...restoreActors) }, 'restore-dispatch'));
      yield* snapshot(fixture, project('status', {}, 'restore-status'));
      await waitCompleted(resume, ...restoreActors);
      for (let i = 0; i < restoreActors.length; i++) {
        if (!(yield* native(call('wait', {}, `restore-job-terminal-${i}`))).includes('## Still Running')) break;
      }
    },
    Restore: restore('Restore', 'backend', variant, compileEntry, backendLiteral, both, 'other B\n'),
    RestoreFront: restore('RestoreFront', 'frontend', frontendVariant, frontendEntry, frontendLiteral, onlyA, 'other\n'),
  });
  function restore(actor: string, groupId: string, file: string, entry: string, literal: string, expectedX: string, expectedY: string) {
    return async function* (): Script {
      const current = yield* snapshot(fixture, board(`${actor}-live`));
      assert.equal(content(yield marked(read(x), `${actor}-x`)).trim(), expectedX.trim());
      assert.equal(content(yield marked(read(y), `${actor}-y`)).trim(), expectedY.trim());
      if (lsp) {
        assert.equal(content(yield marked(read(file), `${actor}-variant`)).trim(), variantBytes(literal).trim());
        assert((yield* native(compile(`${actor}-compile`, entry))).includes(`P0_COMPILED ${literal}`));
        assert((yield* native(hover(`${actor}-hover`, entry))).includes(`branchLiteral: "${literal}"`));
      }
      const recovered = branch(current, groupId);
      const previous = object(result(d, `settled-${groupId}`).value);
      assert(number(recovered.mountGeneration) > number(previous.mountGeneration), 'Recovery did not use a fresh mount generation');
      const root = string(recovered.cwd);
      assert.notEqual(root, groupId === 'backend' ? oldRoots.A : oldRoots.C);
      assertFiles(fixture, `${actor}-recovered-checkpoint`, root, { [x]: expectedX, [y]: expectedY, [file]: variantBytes(literal) });
      const report = lsp ? blocked(`${actor}-report`) : submit(`${actor}-report`, 'submit');
      assert.equal((yield* run(report)).state, 'succeeded');
    };
  }
  try { await rpc(resume, prompt); }
  finally { resume.stop(); }
  if (!fault) {
    const remount = provider(resume, 'restore-status'), before = provider(d, 'provider-live');
    assert.notEqual(remount.instance, before.instance);
    assert(number(remount.epoch) > number(before.epoch));
  }
  assert.deepEqual(fixture.gitState('after-second-launch'), afterPublication);
  assertFiles(fixture, 'recovery-does-not-republish', fixture.cwd, { ...publishedPaths, ...workersOnDisk });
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
  const checkPublished = (label: string) => assertFiles(fixture, label, fixture.cwd,
    { [use]: corrected, [helper]: null, 'user.txt': 'user-unstaged\n', 'untracked.txt': 'user-untracked\n' });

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
  const failed = submit('check-failed', 'submit', [use]);
  const correctedKey = 'check-corrected';
  const message = 'Deliver the independently typechecked fixture';
  const checkedDisk = Promise.withResolvers<void>();
  let sharedRoot: string;
  const d: Driver = scripted(fixture, {
    async *Main() {
      yield* native(call('task', { name: 'TypecheckDelivery', goal }, 'check-launch'));
      await finished(d, 'Coordinator');
      const final = yield* snapshot(fixture, board('check-final-main'));
      assert.equal(final.closed, true);
      assert.equal(object(final.freeze).state, 'verified');
    },
    async *Coordinator() {
      yield* run(project('analyze'));
      yield* run(project('prepare'));
      yield* run(project('revise', { revision: 0, goal: { text: message, conditions: [{ id: 'Typed', text: 'The result typechecks without a peer draft' }] } }));
      yield* run(group('backend', { covers: ['Typed'] }));
      yield* run(ticket('A', 'FixCheckedConsumer', 'backend', 'produce', [use],
        { submissionCheck: 'typecheck', criteria: ['typecheck'], covers: ['Typed'] }));
      yield* run(ticket('B', 'DraftTypeHelper', 'backend', 'produce', [helper], { required: false }));
      yield* native(dispatch(d, 'A', 'B'));
      yield* snapshot(fixture, project('status', {}, 'check-provider'));
      await waitCompleted(d, 'A', 'B');
      yield* native(call('wait', {}, 'check-jobs-terminal'));
      const retired = yield* snapshot(fixture, call('ticket', { action: 'cancel', id: ids(d, 'B')[0],
        version: object(result(d, 'ticket-B').ticket).version, reason: 'Retire the optional draft after proving selection isolation.' }, 'retire-peer-draft'));
      assert.equal(retired.state, 'cancelled');
      assert.equal((retired.retiredChanges as string[]).length, 1);
      const plan = yield* snapshot(fixture, board('check-before-group-close'));
      const done = yield* snapshot(fixture, call('group', { action: 'submit', groupId: 'backend', planRev: branch(plan, 'backend').planRev },
        'check-group-close'));
      assert.equal(done.state, 'done', JSON.stringify(done));
      const batch = result(d, correctedKey);
      const persisted = object((yield* snapshot(fixture, call('board_query', { action: 'receipt', attemptId: batch.attemptId, key: correctedKey },
        'check-succeeded-receipt'))).receipt);
      assert.equal(persisted.state, 'succeeded');
      assert.equal(object(persisted.result).batchId, batch.batchId);
      assert.deepEqual(object(persisted.result).checks, batch.checks);
      const before = unchangedGit(fixture, 'before-checked-delivery', { ...initial, untracked: [...(initial.untracked ?? []), use].sort() });
      const delivery = yield* snapshot(fixture, project('finish', { message }, 'deliver-typechecked-work'));
      const freeze = object(delivery.freeze);
      const tree = string(object(freeze.binding).tree);
      const checked = observedCompile('final-Git-candidate', 4, corrected, null, true);
      const checkedRoot = string(checked.cwd);
      assert.notEqual(checkedRoot, sharedRoot);
      assert.notEqual(checkedRoot, fixture.cwd);
      assert.match(string(checked.writeDenied), /^E(ACCES|PERM|ROFS)$/);
      assert.deepEqual(freeze.checks, [{ name: 'typecheck', candidateTree: tree, outcome: 'passed' }]);
      const actual = assertCommitted(fixture, delivery, { ...before, untracked: initial.untracked }, tree, message, { [use]: corrected });
      assert.equal(actual.staged, initial.staged);
      assert.equal(actual.unstaged, initial.unstaged);
    },
    async *B() {
      yield* native(marked(write(helper, draft), 'check-B-write'));
      assert.match(yield* native(marked(read(helper), 'check-B-draft')), /"B draft"/);
      await checkedDisk.promise;
      assert.equal((yield* run(blocked('check-B-retires-probe'))).state, 'succeeded');
    },
    async *A() {
      await waitResult(d, 'check-B-draft');
      yield* native(marked(write(use, dependent), 'check-A-write'));
      const command = argv.map(arg => `'${arg.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`).join(' ');
      yield* native(marked(shell(command), 'check-shared-compile'));
      const shared = observedCompile('shared', 1, dependent, draft, true);
      assert.equal(shared.writeDenied, null);
      sharedRoot = string(shared.cwd);
      await waitResult(d, 'check-provider');
      const mount = provider(d, 'check-provider');
      assert.deepEqual(rootIdentity(sharedRoot), rootIdentity(string(object(object(mount.views).backend).cwd)));
      const aborted = yield* snapshot(fixture, failed);
      assert.equal(aborted.state, 'aborted');
      assert.equal(aborted.code, 'CHECK_FAILED');
      const failedCheck = object(aborted.failedCheck);
      assert.equal(failedCheck.name, 'typecheck');
      const rejectedRun = observedCompile('selected-failed', 2, dependent, null, false);
      assert.equal(failedCheck.exitCode, rejectedRun.status);
      assert.match(string(rejectedRun.diagnostics), /TS2307: Cannot find module ['"]\.\/check-helper['"]/);
      assert.match(string(rejectedRun.writeDenied), /^E(ACCES|PERM|ROFS)$/);
      const rejectedRoot = string(rejectedRun.cwd);
      assert.notEqual(rejectedRoot, sharedRoot);
      assert.notEqual(rejectedRoot, fixture.cwd);
      const current = yield* snapshot(fixture, board('check-after-failure'));
      const [a, b] = ids(d, 'A', 'B').map(id => object(rows(current.tickets).find(row => row.id === id)?.active));
      assert.equal(a!.state, 'active');
      assert.equal(b!.state, 'active');
      const attemptA = string(a!.attemptId);
      assert.notEqual(attemptA, b!.attemptId);
      assert.deepEqual(rows(failedCheck.possiblePrerequisites).map(row => row.ticketId), [ids(d, 'B')[0]]);
      assertFiles(fixture, 'check-drafts-after-failure', sharedRoot, { [use]: dependent, [helper]: draft });
      assertRealUntouched('check-real-after-failure');
      const history = object((yield* snapshot(fixture, call('board_query', { action: 'receipt', attemptId: attemptA, key: failed.args.opKey },
        'check-aborted-receipt'))).receipt);
      assert.equal(history.state, 'aborted');
      assert.equal(history.kind, 'contribution');
      assert.deepEqual(object(history.result).failedCheck, failedCheck);
      const abortAudit = readFileSync(audit, 'utf8');
      const replay = yield* run(marked(failed, 'check-failed-replay'));
      assert.equal(replay.state, 'aborted');
      assert.equal(replay.code, 'CHECK_FAILED');
      assert.equal(readFileSync(audit, 'utf8'), abortAudit, 'Replaying a rejected key reran the compiler');
      assert.match(yield* native(marked(read(use), 'check-A-read-before-fix')), /import \{ helper \}/);
      yield* native(marked(edit(use, imports, replacement), 'check-A-fix'));
      const correct = publication(yield* snapshot(fixture, submit(correctedKey, 'submit', [use])), [use], true);
      assert.equal(correct.attemptId, attemptA);
      assert.equal(correct.opKey, correctedKey);
      const check = object(rows(correct.checks)[0]);
      const candidateTree = string(check.candidateTree);
      assert.match(candidateTree, /^[a-f0-9]{64}$/);
      assert.deepEqual(correct.checks, [{ name: 'typecheck', candidateTree, outcome: 'passed' }]);
      const correctedRun = observedCompile('selected-corrected', 3, corrected, null, true);
      const correctedRoot = string(correctedRun.cwd);
      assert.match(string(correctedRun.writeDenied), /^E(ACCES|PERM|ROFS)$/);
      assert.equal(new Set([correctedRoot, rejectedRoot, sharedRoot, fixture.cwd]).size, 4);
      assertFiles(fixture, 'check-drafts-after-publication', sharedRoot, { [use]: corrected, [helper]: draft });
      checkPublished('only-checked-files-land');
      checkedDisk.resolve();
    },
  });
  try { await rpc(d, prompt); }
  finally { checkedDisk.resolve(); d.stop(); }
  checkPublished('after-checked-delivery');
}

async function initialize(fixture: Fixture) {
  assert.equal(fixture.gitState('uninitialized').head, null);
  const e = fixture.evidence;
  const d = new Driver(fixture, ({ actor, index }) => {
    if (actor === 'Main') {
      if (index === 0) return call('task', { name: 'ProposeInitialBaseline', goal }, 'start-uninitialized');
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
      rejected(d.need('missing-approval'), /approv|digest|authoriz|confirm|批准|授权|确认/i);
      return call('task', { ids: ['T1'] }, 'dispatch-before-baseline');
    }
    rejected(d.need('dispatch-before-baseline'), /baseline|prepare|基线|准备/i);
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
  const approved: Driver = new Driver(fixture, ({ actor, index }): Step | undefined => {
    if (actor === 'Main') {
      if (index === 0) return call('task', { name: 'ApplyApprovedBaseline', resume: true }, 'resume-initialization');
      output(approved.need('resume-initialization'));
      return;
    }
    assert.equal(actor, 'Coordinator');
    if (index === 0) return project('prepare', { approval }, 'approved-prepare');
    if (index === 1) {
      assert.equal(result(approved, 'approved-prepare').state, 'prepared');
      return call('board_query', { action: 'receipt', attemptId: 'coordinator', key: `initialize:${approval}` }, 'initialization-receipt');
    }
    if (index === 2) {
      const receipt = object(result(approved, 'initialization-receipt').receipt);
      assert.equal(receipt.state, 'succeeded');
      assert.deepEqual(receipt.result, result(approved, 'approved-prepare').initialization);
      return project('prepare', {}, 'retry-prepare');
    }
    assert.equal(result(approved, 'retry-prepare').head, result(approved, 'approved-prepare').head);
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

async function ptyComparison(root: string, mode: Evidence['mode']) {
  const coordinationMs = 30000;
  for (const plain of [true, false]) {
    const e = new Evidence(root, plain ? 'terminal-plain' : 'terminal-entry', plain ? 'local' : mode);
    const f = new Fixture(e, { isolated: !plain && mode === 'isolated', approval: true });
    const before = f.gitState('before-terminal');
    const entry = plain ? 'Main' : 'A';
    const steps = [marked(read(x), 'terminal-read'), marked(edit(x, 'request=old', 'request=terminal-p0'), 'terminal-edit'),
      marked(write('src/denied.txt', 'not authorized by operator'), 'terminal-denied'),
      marked(read(x), 'terminal-readback'), marked(shell('node probe.cjs'), 'terminal-bash')];
    let observed = false;
    const d: Driver = new Driver(f, async ({ actor, index, previous }): Promise<Step | undefined> => {
      if (index > 0) {
        if (previous?.label === 'terminal-denied') rejected(previous, /denied by user/i);
        else output(previous!);
      }
      if (actor === entry) {
        if (index < steps.length) return steps[index];
        if (index > steps.length) {
          publication(result(d, 'terminal-publish'), [x], true);
          assertFiles(f, 'terminal-published-to-real-worktree', f.cwd,
            { [x]: 'request=terminal-p0\nresponse=old\n', 'src/denied.txt': null });
          observed = true;
          return;
        }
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
          return submit('terminal-publish', 'submit', [x]);
        }
        observed = true;
        return;
      }
      if (actor === 'Main') {
        if (index === 0) return call('task', { name: 'TerminalScopeLead', goal });
        if (index === 1) {
          await finished('Coordinator');
          return call('wait', {}, 'terminal-coordinator-stopped');
        }
        return;
      }
      assert.equal(actor, 'Coordinator');
      if (index === 0) return project('prepare');
      if (index === 1) return group('backend');
      if (index === 2) return ticket('A', 'EditTerminalRequest', 'backend', 'produce', [x, 'src/denied.txt']);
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
      unchangedGit(f, 'terminal-keeps-Git-layers', before);
      f.clean();
      e.saveStatus('observed');
      console.log(`${plain ? 'Stock OMP' : 'Conductor'} PTY denial and continued native operations observed: ${e.dir}`);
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
    assert(!installedLauncher, 'The stock-vs-Conductor PTY comparison is a source-build diagnostic.');
    await ptyComparison(root, mode);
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
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Set OMP_CONDUCTOR_LIVE=1 to run native live scenarios.');
  await runP0Live(process.argv[2] ?? 'shared', resolve(process.argv[3] ?? join(tmpdir(), 'omp-conductor-p0-evidence')),
    (process.argv[4] ?? 'isolated') as Evidence['mode']);
}
