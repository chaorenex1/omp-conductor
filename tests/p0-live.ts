// Set OMP_CONDUCTOR_LIVE=1 to exercise real workspace publication, recovery and Git delivery.
// bun tests/p0-live.ts [shared|fault|pty|init|workers|lsp|check] [evidence-root] [isolated|local]
// The provider fault and stock-vs-Conductor PTY comparisons require Windows x64.
import { strict as assert } from 'node:assert';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { both, call, compileEntry, Driver, edit, Evidence, Fixture, frontendEntry, frontendVariant, json, onlyA, original, outside,
  read, rootIdentity, rpc, shell, terminal, variant, write, x, y, type Json, type Step, type ToolResult } from './p0-driver.ts';
import { OfflineLspUnavailable, prepareTypeScriptLsp } from './p0-typescript.ts';
import { arrived as waitResult, assertFiles, board, branches as branch, content, dispatch, execution, finished, group,
  handoff, launch, marked, native, object, ok as output, project,
  publication, receipt, rejected, reportOnly, result, rows, run, savedBoard, scripted, snapshot, string, unchangedGit, wait,
  workspaceProvider, type NativeFixtureTask, type Script } from './p1-live-driver.ts';
import { assertCommitted, commitWorktree } from './p2-live-git.ts';
import { initializationIntentKey } from '../src/storage/epoch-recovery.ts';

const backendName: Partial<Record<NodeJS.Platform, string>> = { win32: 'winfsp', linux: 'fuse3', darwin: 'macfuse' };
const prompt = 'P0-fixture-command: run the disposable workspace evidence script.';
const goal = 'Verify shared and independent roots against a real temporary Git project.';
const noCommitPrompt = `${prompt} Do not commit the fixture changes.`;
const parallel = 'src/parallel.tmp';
const backendLiteral = 'contract-p0';
const frontendLiteral = 'frontend-p0';
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc')).replaceAll('\\', '/').replaceAll("'", "'\\''");
const compile = (label: string, entry = compileEntry) => marked(shell(`node probe.cjs compile '${tsc}' '${entry}'`), label);
const hover = (label: string, entry = compileEntry) => call('lsp', { action: 'hover', file: entry, line: 3, symbol: 'branchLiteral' }, label);
const lspDependency = 'node_modules/p0-mounted-dep';

function seedLspDependency(cwd: string) {
  mkdirSync(join(cwd, lspDependency), { recursive: true });
  appendFileSync(join(cwd, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(cwd, lspDependency, 'package.json'), JSON.stringify({
    name: 'p0-mounted-dep', version: '1.0.0', main: 'index.js', types: 'index.d.ts',
  }));
  writeFileSync(join(cwd, lspDependency, 'index.js'), 'exports.keep = value => value;\n');
  writeFileSync(join(cwd, lspDependency, 'index.d.ts'), 'export declare function keep<T>(value: T): T;\n');
  for (const entry of [compileEntry, frontendEntry]) {
    const file = join(cwd, entry);
    const source = readFileSync(file, 'utf8').replace('const branchLiteral = branchValue;', 'const branchLiteral = keep(branchValue);');
    writeFileSync(file, `import { keep } from "p0-mounted-dep";\n${source}`);
  }
}

function* readLspDependency(actor: string) {
  const files = yield* native(marked(shell(`ls -1 ${lspDependency}`), `${actor}-dependency-list`));
  assert.match(files, /^index\.d\.ts\r?\nindex\.js\r?\npackage\.json(?:\r?\n|$)/m);
  assert.match(yield* native(marked(read(`${lspDependency}/index.d.ts`), `${actor}-dependency-read`)), /function keep<T>/);
}
const submit = (label: string, outcome: 'ready' | 'submit', paths?: string[]) =>
  handoff(label, outcome, paths ? { paths } : {});
const blocked = (label: string) => handoff(label, 'blocked');
function number(input: unknown): number {
  assert(typeof input === 'number' && Number.isSafeInteger(input) && input >= 0, `Expected nonnegative integer: ${JSON.stringify(input)}`);
  return input;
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
const waitCompleted = (driver: Driver, ...actors: string[]) => driver.until(`completion of ${actors.join(',')}`,
  () => actors.every(actor => driver.completed.has(actor)) ? true : undefined, 60_000);
const waitEntered = (driver: Driver, ...actors: string[]) => driver.until(`live participants ${actors.join(',')}`,
  () => actors.every(actor => driver.entered.has(actor)) ? true : undefined);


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
  const workerTasks = mode === 'workers' ? sampleNames.map((name, i) => ({
    actor: `Worker${i + 1}`, name, task: `Create and hand off src/Worker${i + 1}.txt.`,
  })) : [];
  const workers = workerTasks.map(({ actor }) => actor);
  const backend: NativeFixtureTask[] = [
    { actor: 'A', name: 'UpdateRequestContract', task: 'Update the request contract and compile literal.' },
    { actor: 'B', name: 'UpdateResponseDraft', task: 'Verify the request and keep a separate response draft.' },
  ];
  const frontend: NativeFixtureTask[] = [
    { actor: 'C', name: 'CheckFrontendIsolation', task: 'Compare group isolation and publish the frontend compile literal.' },
    ...workerTasks,
  ];
  const tasks = [...backend, ...frontend];
  const actors = tasks.map(({ actor }) => actor);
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
  const recoverReceipt = (attemptId: string, label: string) => receipt(attemptId, firstKey, label);
  const verifyReceipt = (data: Json, first: Json) => {
    const receipt = object(data.receipt);
    assert.equal(receipt.state, 'succeeded');
    const recorded = object(receipt.result);
    for (const key of ['batchId', 'publishedRev', 'paths', 'attemptIds', 'selectedIds'] as const) {
      assert.deepEqual(recorded[key], first[key]);
    }
  };
  const restoreBackend = { actor: 'Restore', name: 'ReadRestoredBackend', task: 'Verify the restored backend files.' };
  const restoreFrontend = { actor: 'RestoreFront', name: 'CompileRestoredFrontend', task: 'Verify the restored frontend files.' };
  const restoreTasks = lsp ? [restoreBackend, restoreFrontend] : [restoreBackend];
  const restoreActors = restoreTasks.map(({ actor }) => actor);
  const groupDetail = (groupId: string, label: string) => board(label, { groupId, detailPath: ['groups', 0] });
  let firstMount: Json;
  let freshMount: Json;
  fixture.usage('before-mount', { real: fixture.cwd });
  const d: Driver = scripted(fixture, {
    async *Main() {
      yield* native(launch('WorkspaceComparison', goal));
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
      assert.equal((yield* run(project('baseline'))).head, initial.head);
      yield* run(group('backend', { memberNames: [...backend, restoreBackend].map(({ name }) => name) }));
      yield* run(group('frontend', { memberNames: [...frontend, restoreFrontend].map(({ name }) => name) }));
      const before = yield* snapshot(fixture, board('inventory-before-dispatch'));
      const a = branch(before, 'backend'), b = branch(before, 'frontend');
      assert.equal(a.head, b.head);
      assert(!a.cwd && !b.cwd, 'Creating a logical group eagerly mounted a root');
      assert.deepEqual(before.tickets, []);
      yield* native(dispatch('dispatch-concurrent-views', tasks, goal));
      if (workers.length) {
        await waitEntered(d, ...actors);
        const roster = yield* snapshot(fixture, board('concurrent-native-members', { detailPath: ['members', 'experts'] }));
        const members = rows(roster.value);
        const names = members.map(member => string(member.address).split('.').at(-1)).sort();
        assert.deepEqual(names, tasks.map(task => task.name).sort());
        assert.equal(new Set(members.map(member => member.attemptId)).size, tasks.length);
        assert.equal(new Set(members.map(member => string(object(member.nativeJob).id))).size, tasks.length);
      }
      await waitCompleted(d, ...actors);
      // A model completing its script does not close its native job. Each wait
      // may acknowledge just one of the members, including LSP owners.
      for (let i = 0; i < actors.length; i++) {
        const settled = yield wait(`expert-jobs-terminal-${i}`);
        if (fault || !output(settled).includes('## Still Running')) break;
      }
      const final = yield* snapshot(fixture, board('coordinator-final'));
      assert.deepEqual(final.tickets, [], 'Native dispatch and handoff must not create ticket records');
    },
    async *A() {
      await waitEntered(d, ...actors);
      const assigned = yield* snapshot(fixture, board('A-board', { groupId: 'backend' }));
      yield* native(marked(shell('node probe.cjs'), 'A-root'));
      yield* native(marked(shell(`node probe.cjs hold ${d.server.url}hold A`), 'parallel-A'));
      assert.match(yield* native(marked(read(x), 'A-initial')), /request=old\nresponse=old/);
      yield* native(marked(edit(x, 'request=old', 'request=contract-p0'), 'A-edit'));
      yield* native(marked(read(variant), 'A-read-variant'));
      yield* native(marked(edit(variant, '"baseline-p0"', `"${backendLiteral}"`), 'A-edit-variant'));
      yield* native(marked(read(x), 'A-after'));
      await waitResult(d, lsp ? 'B-hover' : 'B-after');
      await waitResult(d, 'C-after');
      const ownGroup = branch(assigned, 'backend');
      await waitResult(d, 'B-root');
      await waitResult(d, 'C-root');
      firstMount = workspaceProvider(fixture, 'both-views-active');
      const a = rootFrom(d.need('A-root')), b = rootFrom(d.need('B-root')), c = rootFrom(d.need('C-root'));
      liveRoots = { A: string(a.cwd), B: string(b.cwd), C: string(c.cwd) };
      const { A, B, C } = liveRoots;
      assert.equal(A, B);
      assert.equal(a.dev, b.dev);
      assert.equal(a.ino, b.ino);
      assert.equal(new Set([A, C, fixture.cwd]).size, 3);
      assert.equal(A, ownGroup.cwd);
      assert.deepEqual(rows(assigned.groups).map(group => group.groupId), ['backend']);
      const peer = yield* snapshot(fixture, board('A-peer-board', { groupId: 'frontend' }));
      assert.equal(branch(peer, 'frontend').cwd, undefined, 'The expert saw a peer branch root');
      assert.equal(C, object(object(firstMount.views).frontend).cwd);
      // A native task has no ticket path whitelist. Ordinary mounted writes
      // still cannot change the original worktree before handoff.
      yield* native(marked(read(outside), 'A-unlisted-read'));
      yield* native(marked(write(outside, 'temporary mounted edit\n'), 'A-unlisted-write'));
      assertFiles(fixture, 'native-write-stays-in-view', A, { [outside]: 'temporary mounted edit\n' });
      assertFiles(fixture, 'native-write-does-not-touch-real', fixture.cwd, { [outside]: 'outside-unchanged\n' });
      yield* native(marked(read(outside), 'A-unlisted-reread'));
      yield* native(marked(write(outside, 'outside-unchanged\n'), 'A-unlisted-revert'));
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
      const live = yield* snapshot(fixture, board('backend-authors-before-ready', { groupId: 'backend' }));
      const attemptA = object(execution(live, backend[0]!.name).active);
      const attemptB = object(execution(live, backend[1]!.name).active);
      const batch = publication(yield* snapshot(fixture, submit(firstKey, 'ready', [x, variant])), [x, variant]);
      assert.notEqual(attemptA.attemptId, attemptB.attemptId);
      assert.deepEqual(batch.attemptIds, [attemptA.attemptId]);
      assert(Array.isArray(batch.selectedIds) && batch.selectedIds.length > 0);
      assertFiles(fixture, 'only-A-lands-on-real-disk', fixture.cwd,
        { [x]: onlyA, [y]: 'other\n', [variant]: variantBytes(backendLiteral), [frontendVariant]: variantBytes('baseline-p0') });
      assertFiles(fixture, 'B-draft-retained-after-A-publication', B, { [x]: both, [y]: 'other B\n' });
      unchangedGit(fixture, 'A-publication-is-not-a-Git-commit', initial);
      const activeAfter = yield* snapshot(fixture, board('A-after-publication', { groupId: 'backend' }));
      const stillActive = object(execution(activeAfter, backend[0]!.name).active);
      assert.equal(stillActive.attemptId, attemptA.attemptId);
      assert.equal(stillActive.state, 'active', 'A must retain production authority after ready');
      const changes = yield* snapshot(fixture, call('board_query', { view: 'changes', groupId: 'backend', cursor: 0 }, 'A-publication-ledger'));
      const event = object(rows(changes.items).find(item => item.kind === 'published' && item.batchId === batch.batchId));
      const authors = rows(event.contributors);
      assert(authors.length > 0 && authors.every(author => author.attemptId === attemptA.attemptId));
      fixture.usage('after-authorized-worktree-publication', { A, B, C, real: fixture.cwd }, firstMount);
      if (fault) {
        published.resolve();
        const pid = await d.until('active shell at the provider fault', () => shellAtFault);
        const oldMount = workspaceProvider(fixture, 'provider-at-fault');
        const view = object(object(oldMount.views).backend);
        assert.equal(view.cwd, B);
        assert.equal(view.generation, branch(activeAfter, 'backend').mountGeneration);
        e.note('provider-fault-cut', { batchId: batch.batchId, publishedRev: batch.publishedRev,
          checkpoint: string(branch(activeAfter, 'backend').checkpointId), shellPid: pid, view });
        cutProvider(fixture, oldMount);
        releaseFault.resolve();
        return;
      }
      // Reverting the probe restored its bytes, not its two authored history entries.
      const report = yield* run(submit('A-final-report', 'submit', [outside]));
      reportOnly(report);
      assert(Array.isArray(report.selectedIds) && report.selectedIds.length === 2);
      published.resolve();
    },
    async *B() {
      yield* native(marked(shell('node probe.cjs'), 'B-root'));
      await waitResult(d, 'A-after');
      const bytes = yield* native(marked(read(x), 'B-sees-A'));
      assert.match(bytes, /request=contract-p0\nresponse=old/);
      assert.match(yield* native(call('grep', { pattern: `request=${backendLiteral}`, path: 'src' }, 'B-grep')), /x\.txt.*request=contract-p0/s);
      if (lsp) yield* readLspDependency('B');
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
        // Both shell probes need the post-edit observation before opening an opaque write window.
        assert.equal(content(yield marked(read(frontendVariant), 'C-confirm-variant')).trim(), variantBytes(frontendLiteral).trim());
        yield* readLspDependency('C');
        assert.match(yield* native(compile('C-compile', frontendEntry)), /P0_COMPILED frontend-p0/);
        assert.match(yield* native(hover('C-hover', frontendEntry)), /branchLiteral: "frontend-p0"/);
      }
      await compared.promise;
      yield* native(marked(edit(x, 'response=frontend-p0', 'response=old'), 'C-revert-isolation-probe'));
      await published.promise;
      if (!fault) {
        assert.match(yield* native(marked(read(x), 'C-sees-landed-A')), /request=contract-p0\nresponse=old/);
        publication(yield* snapshot(fixture, submit('C-publish', 'submit', [frontendVariant, x])), [frontendVariant], true);
      }
    },
    ...Object.fromEntries(workers.map((actor, i) => [actor, async function* (): Script {
      await waitEntered(d, ...actors);
      yield* native(marked(read(x), `${actor}-read`));
      await waitCompleted(d, workers[i - 1] ?? 'C');
      const resource = `src/${actor}.txt`;
      yield* native(marked(write(resource, `${actor} is in a Worker placement run\n`), `${actor}-write`));
      publication(yield* snapshot(fixture, submit(`${actor}-publish`, 'submit', [resource])), [resource], true);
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
  try { await rpc(d, noCommitPrompt); }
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
    e.note('native-expert-batch-observed', { workerThreads: fixture.workerThreads, actors });
    if (workers.length) {
      // Native host logs show worker startup, not per-expert thread ownership.
      const logs = join(fixture.dir, '.omp', 'logs');
      const boots = readdirSync(logs).filter(file => /^omp\..+\.log$/.test(file)).flatMap(file =>
        readFileSync(join(logs, file), 'utf8').split(/\r?\n/).filter(line => line.includes('"message":"Subagent worker booted"')).map(json));
      assert(boots.some(row => number(row.threadId) > 0), 'The native worker-enabled run did not start an OMP subagent worker');
      e.note('native-worker-boots', { boots });
    }
  }
  if (lsp && object(savedBoard(fixture).workspace).coordinator) {
    const recovery = new Driver(fixture, ({ actor }) => {
      assert.equal(actor, 'Main');
      return undefined;
    });
    try {
      await terminal(recovery, noCommitPrompt, false, async (send, painted) => {
        await painted('Main ready to reconcile the stopped LSP epoch', 'P0 finished Main');
        send('/reconcile status\r');
        await painted('stopped LSP epoch reported by the launcher', 'Workspace recovery status', true);
        send('/reconcile\r');
        await painted('LSP epoch rotated without discard', '恢复：rotated', true);
      });
    } finally { recovery.stop(); }
  }
  const resume: Driver = scripted(fixture, {
    async *Main() {
      const launched = yield launch('RecoverWorkspace', 'Resume the unfinished workspace comparison.', 'resume');
      if (fault) {
        const explanation = launched.error === true ? launched.text : `${launched.text}\n${(yield wait('resume-native-terminal')).text}`;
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
      yield* native(dispatch('restore-dispatch', restoreTasks, 'Verify the actual recovered group checkpoints.'));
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
      const current = yield* snapshot(fixture, board(`${actor}-live`, { groupId }));
      if (actor === 'Restore') freshMount = workspaceProvider(fixture, 'restored-provider');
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
      // In the restored backend, B's unpublished draft is still present but
      // must remain absent from the real checkout.
      reportOnly(yield* run(submit(`${actor}-report`, 'submit', [])));
    };
  }
  try { await rpc(resume, noCommitPrompt); }
  finally { resume.stop(); }
  if (!fault) {
    assert.notEqual(freshMount!.instance, firstMount!.instance);
    assert(number(freshMount!.epoch) > number(firstMount!.epoch));
  }
  assert.deepEqual(fixture.gitState('after-second-launch'), afterPublication);
  assertFiles(fixture, 'recovery-does-not-republish', fixture.cwd, { ...publishedPaths, ...workersOnDisk });
}

async function checkedDelivery(fixture: Fixture) {
  const e = fixture.evidence;
  const use = 'src/check-use.ts', helper = 'src/check-helper.ts';
  const draft = 'export const helper = () => "B draft";\n';
  const imports = 'import { helper } from "./check-helper";';
  const replacement = 'const helper = () => "A independent";';
  const dependent = `${imports}\nexport const use = helper();\n`;
  const corrected = `${replacement}\nexport const use = helper();\n`;
  const originalRequest = `${prompt} Typecheck the actual final worktree before committing.`;
  const initial = fixture.gitState('check-before-launch');
  const message = 'Deliver the independently typechecked fixture';
  const paths = [use, helper, 'user.txt', 'untracked.txt'];
  const before = e.observe('check-real-before', fixture.cwd, paths);
  assert.equal(before[use], null);
  assert.equal(before[helper], null);

  // Record the real compiler's cwd, exact inputs and exit outside all views.
  const wrapper = join(fixture.dir, 'check.cjs');
  const audit = join(fixture.dir, 'check.jsonl');
  writeFileSync(wrapper, `
const fs = require('node:fs');
const [audit, tsc, entry, helperPath] = process.argv.slice(2);
const source = fs.readFileSync(entry, 'utf8');
let helper = null;
try { helper = fs.readFileSync(helperPath, 'utf8'); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
process.once('exit', status => {
  fs.appendFileSync(audit, JSON.stringify({ cwd: fs.realpathSync('.'), source, helper, status }) + '\\n');
});
process.argv = [process.execPath, tsc, '--noEmit', '--strict', '--skipLibCheck', '--pretty', 'false', entry];
require(tsc);
`);
  const argv = [fixture.node, wrapper, audit, fileURLToPath(import.meta.resolve('typescript/bin/tsc')), use, helper];
  fixture.checks = { typecheck: argv };
  const command = argv.map(arg => `'${arg.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`).join(' ');
  const check = (label: string) => marked(shell(command), label);
  const observedCompile = (label: string, count: number, source: string, expectedHelper: string | null, passed: boolean) => {
    const attempts = readFileSync(audit, 'utf8').split('\n').filter(Boolean).map(json);
    assert.equal(attempts.length, count, `${label} must execute exactly ${count} total compiles`);
    const run = attempts[count - 1]!;
    e.note('typecheck-process-observed', { label, ...run });
    assert.equal(run.source, source);
    assert.equal(run.helper, expectedHelper);
    assert.equal(number(run.status) === 0, passed, label);
    return string(run.cwd);
  };
  const checkedFailure = Promise.withResolvers<void>();
  const checkedSuccess = Promise.withResolvers<void>();
  const names = ['FixCheckedConsumer', 'DraftTypeHelper'];
  const d: Driver = scripted(fixture, {
    async *Main() {
      yield* native(launch('TypecheckDelivery', 'Check the actual final worktree and verify native Git delivery.', 'check-launch'));
      await finished(d, 'Coordinator');
      yield* native(wait('check-coordinator-stopped'));
      const final = yield* snapshot(fixture, board('check-final-main'));
      assert.equal(object(final.completion).revision, 1);
      assert.equal(object(final.reportedGit).commit, fixture.git('rev-parse', 'HEAD').trim());
    },
    async *Coordinator() {
      assert.equal((yield* run(project('baseline'))).head, initial.head);
      yield* run(project('create', { text: originalRequest, source: 'startup' }));
      yield* run(group('backend', { memberNames: names }));
      yield* native(dispatch('check-dispatch', [
        { actor: 'A', name: names[0]!, task: 'Typecheck with the peer draft, then fix the isolated consumer after the real-input check.' },
        { actor: 'B', name: names[1]!, task: 'Write but do not hand off the type helper.' },
      ]));
      await waitResult(d, 'check-dependent-ready');
      assertFiles(fixture, 'check-dependent-real-input', fixture.cwd, { [use]: dependent, [helper]: null });
      const first = yield check('check-real-failure');
      assert.match(first.text, /TS2307: Cannot find module ['"]\.\/check-helper['"]/);
      assert.equal(observedCompile('real-without-peer-draft', 2, dependent, null, false), fixture.cwd);
      unchangedGit(fixture, 'failing-real-check-does-not-commit', { ...initial, untracked: [...(initial.untracked ?? []), use].sort() });
      checkedFailure.resolve();

      await waitResult(d, 'check-corrected-submit');
      const batch = result(d, 'check-corrected-submit');
      const persisted = object((yield* snapshot(fixture, receipt(string(batch.attemptId), 'check-corrected-submit',
        'check-succeeded-receipt'))).receipt);
      assert.equal(persisted.state, 'succeeded');
      assert.equal(object(persisted.result).batchId, batch.batchId);
      assertFiles(fixture, 'corrected-file-landed-before-git', fixture.cwd, { [use]: corrected, [helper]: null });
      yield* native(check('check-corrected-real-input'));
      assert.equal(observedCompile('final-real-input', 3, corrected, null, true), fixture.cwd);
      checkedSuccess.resolve();
      await waitCompleted(d, 'A', 'B');
      for (let i = 0; i < names.length; i++) {
        if (!(yield* native(wait(`check-expert-stopped-${i}`))).includes('## Still Running')) break;
      }

      const before = unchangedGit(fixture, 'before-verified-native-delivery',
        { ...initial, untracked: [...(initial.untracked ?? []), use].sort() });
      const delivery = yield* commitWorktree(message, 'check-native-delivery');
      const actual = assertCommitted(fixture, delivery, before, delivery.tree, message,
        { [use]: corrected, 'user.txt': 'user-unstaged\n', 'untracked.txt': 'user-untracked\n' }, []);
      assert.equal(actual.staged, '');
      assert.equal(actual.unstaged, '');
      yield* run(call('supervise', { action: 'report', summary: 'Typechecked the submitted file and verified the local commit.',
        evidence: [`Verified parent ${delivery.parent} and tree ${delivery.tree}.`], next: 'No remaining fixture work.',
        git: { state: 'committed', commit: delivery.commit } }, 'checked-git-report'));
      assert.equal((yield* run(project('complete', { revision: 1 }))).state, 'completed');
    },
    async *B() {
      yield* native(marked(write(helper, draft), 'check-B-write'));
      assert.match(yield* native(marked(read(helper), 'check-B-draft')), /"B draft"/);
      await checkedSuccess.promise;
      assert.equal((yield* run(blocked('check-B-leaves-private-draft'))).state, 'succeeded');
    },
    async *A() {
      await waitResult(d, 'check-B-draft');
      yield* native(marked(write(use, dependent), 'check-A-write'));
      yield* native(check('check-shared-compile'));
      const groupRoot = observedCompile('shared-with-peer-draft', 1, dependent, draft, true);
      assert.notEqual(groupRoot, fixture.cwd);
      assert.equal(groupRoot, object(workspaceProvider(fixture, 'check-mounted-root').views.backend).cwd);
      assert.deepEqual(e.observe('check-real-before-first-handoff', fixture.cwd, paths), before);
      publication(yield* snapshot(fixture, submit('check-dependent-ready', 'ready', [use])), [use]);
      await checkedFailure.promise;
      assert.match(yield* native(marked(read(use), 'check-A-read-before-fix')), /import \{ helper \}/);
      yield* native(marked(edit(use, imports, replacement), 'check-A-fix'));
      publication(yield* snapshot(fixture, submit('check-corrected-submit', 'submit', [use])), [use], true);
      assertFiles(fixture, 'check-private-helper-preserved', groupRoot, { [use]: corrected, [helper]: draft });
    },
  });
  try { await rpc(d, originalRequest); }
  finally { checkedFailure.resolve(); checkedSuccess.resolve(); d.stop(); }
  assertFiles(fixture, 'after-checked-delivery', fixture.cwd,
    { [use]: corrected, [helper]: null, 'user.txt': 'user-unstaged\n', 'untracked.txt': 'user-untracked\n' });
}

async function initialize(fixture: Fixture) {
  assert.equal(fixture.gitState('uninitialized').head, null);
  const request = `${prompt} Inspect the initial baseline without creating Git history unless I explicitly approve it.`;
  const d: Driver = scripted(fixture, {
    async *Main() {
      yield* native(launch('ProposeInitialBaseline', 'Inspect the proposed baseline and do not bypass initialization approval.', 'start-uninitialized'));
      await finished(d, 'Coordinator');
      yield* native(wait('unapproved-coordinator-stopped'));
    },
    async *Coordinator() {
      yield* snapshot(fixture, board('unapproved-workspace'));
      const proposal = yield* snapshot(fixture, project('baseline', {}, 'proposed-initialization'));
      assert.equal(proposal.state, 'initialization_required');
      assert.match(string(proposal.message), /approv/i);
      const admission = yield dispatch('dispatch-before-baseline', [
        { actor: 'Premature', name: 'ReadBeforeBaseline', task: 'Read the mounted baseline.' },
      ]);
      const explanation = admission.error === true ? admission.text :
        `${admission.text}\n${(yield wait('premature-native-job')).text}`;
      assert.match(explanation, /baseline|initializ|approv|基线|授权/i);
      assert(!d.entered.has('Premature'));
      assert.equal(fixture.gitState('unapproved').head, null);
    },
  });
  try { await rpc(d, request); }
  finally { d.stop(); }
  assert.equal(fixture.gitState('after-unapproved-launch').head, null);
  const first = object(result(d, 'unapproved-workspace').workspace);
  const approval = string(object(result(d, 'proposed-initialization').initialization).digest);
  assert.match(approval, /^[a-f0-9]{64}$/);
  fixture.initializationApproval = approval;
  const approved: Driver = scripted(fixture, {
    async *Main() {
      yield* native(launch('ApplyApprovedBaseline', 'Resume the goal and verify the approved startup baseline.', 'resume-initialization'));
      await finished(approved, 'Coordinator');
      yield* native(wait('approved-coordinator-stopped'));
    },
    async *Coordinator() {
      const current = object((yield* snapshot(fixture, board('approved-workspace'))).workspace);
      const epoch = number(current.runEpoch);
      assert.equal(current.goalId, first.goalId);
      assert(epoch > number(first.runEpoch));
      const baseline = yield* snapshot(fixture, project('baseline', {}, 'approved-baseline'));
      assert.equal(baseline.state, 'prepared');
      const initialization = yield* snapshot(fixture, receipt('coordinator', initializationIntentKey(approval, epoch), 'initialization-receipt'));
      const initialized = object(initialization.receipt);
      assert.equal(initialized.state, 'succeeded');
      assert.deepEqual(initialized.result, baseline.initialization);
      assert.deepEqual(yield* run(project('baseline', {}, 'repeat-baseline')), baseline);
      yield* native(dispatch('dispatch-after-baseline', [{ actor: 'Verify', name: 'ReadApprovedBaseline', task: 'Verify the initialized mounted file.' }]));
      await finished(approved, 'Verify');
      yield* native(wait('verified-expert-stopped'));
    },
    async *Verify() {
      assert.match(yield* native(marked(read(x), 'initialized-mounted-file')), /request=old\nresponse=old/);
      reportOnly(yield* run(submit('initialized-mounted-report', 'submit', [])));
    },
  });
  try { await rpc(approved, request); }
  finally { approved.stop(); }
  const after = fixture.gitState('initialized-once');
  assert(after.head);
  assert.equal(after.head, result(approved, 'approved-baseline').head);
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
          assertFiles(f, 'terminal-handoff-updates-real-worktree', f.cwd,
            { [x]: 'request=terminal-p0\nresponse=old\n', 'src/denied.txt': null });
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
        if (index === 0) return launch('TerminalScopeLead', 'Use native approval controls for workspace writes.');
        if (index === 1) {
          await finished('Coordinator');
          return call('wait', {}, 'terminal-coordinator-stopped');
        }
        return;
      }
      assert.equal(actor, 'Coordinator');
      if (index === 0) return project('baseline');
      if (index === 1) return group('backend', { memberNames: ['EditTerminalRequest'] });
      if (index === 2) return dispatch('terminal-expert', [{ actor: 'A', name: 'EditTerminalRequest' }]);
      if (index === 3) {
        await finished('A');
        return call('wait', {}, 'terminal-expert-stopped');
      }
      assertFiles(f, 'terminal-verified-real-worktree', f.cwd,
        { [x]: 'request=terminal-p0\nresponse=old\n', 'src/denied.txt': null });
      observed = true;
    });
    const finished = (actor: string) =>
      d.until(`terminal completion from ${actor}`, () => d.completed.has(actor) ? true : undefined, coordinationMs);
    try {
      await terminal(d, noCommitPrompt, plain, async (send, painted) => {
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

export const installedWorkspaceScenarios = [
  'shared', 'workers', 'lsp', 'init', 'check', ...(process.platform === 'win32' ? ['fault'] : []),
];

export async function runP0Live(scenario: string, root: string, mode: Evidence['mode'], installedLauncher?: string) {
  assert(['shared', 'fault', 'pty', 'init', 'workers', 'lsp', 'check'].includes(scenario), `Unknown P0 evidence scenario: ${scenario}`);
  assert(mode === 'isolated' || mode === 'local', `Unknown P0 execution mode: ${mode}`);
  const windows = process.platform === 'win32';
  const supported = windows ? process.arch === 'x64' : !!backendName[process.platform] &&
    (process.arch === 'x64' || process.arch === 'arm64') && installedWorkspaceScenarios.includes(scenario);
  if (scenario === 'pty' && supported) {
    assert(!installedLauncher, 'The package matrix uses its own installed PTY scenario.');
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
      workerThreads: scenario === 'workers' || scenario === 'check' && mode === 'isolated' ? 2 : 0, lsp: scenario === 'lsp' });
    try {
      if (scenario === 'lsp') {
        await prepareTypeScriptLsp(fixture);
        seedLspDependency(fixture.cwd);
      }
      if (scenario === 'init') await initialize(fixture);
      else if (scenario === 'check') await checkedDelivery(fixture);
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
