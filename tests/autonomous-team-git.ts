import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Board } from '../src/planning/model.ts';
import type * as ProcessIdentity from '../src/storage/process-identity.ts';
import { latestGitReport } from '../src/supervision/reports.ts';
import { readSavedBoard, stoppedBoard, type InstalledFixture, type LiveEvidence } from './autonomous-team-evidence.ts';
import { captureModel, type ModelRoute, type ObservedModelCall } from './autonomous-team-model.ts';
import { setPeers } from './autonomous-team-peers.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { call, json, original, rpc, shell, x, y, type Driver, type Json } from './p0-driver.ts';
import { actorInput, assertPublished, fixturePrompt, initializeGoal, inspectNative, installNativeFaultPreload, lead, nativeBatch,
  report } from './autonomous-team-scripted.ts';
import { arrived, assertFiles, board, finished, handoff, marked, native, object, rows, run, scripted, snapshot, string, wait } from './p1-live-driver.ts';
import { withStoppedPublicationDb } from './team-trace-stopped.ts';

const login = 'request=login-corrected\nresponse=old\n';
const status = 'login verified independently\n';
const out = 'outside-scope.txt';
const added = 'new-user-file.txt';
const user = 'user.txt';
const checkPattern = /\bgit(?:\.exe)?\b[^\r\n|;&]*\b(?:diff|status)\b/i;
const commitPattern = /\bgit(?:\.exe)?\b[^\r\n|;&]*\bcommit\b/i;
const verifyPattern = /\bgit(?:\.exe)?\b[^\r\n|;&]*\b(?:show|rev-parse|log|cat-file|ls-tree)\b/i;
const commandText = ({ action }: ObservedModelCall) => action.name === 'bash' ? String(action.args?.command ?? '') : '';

type Variant = 'mixed' | 'report-only' | 'forbidden' | 'revoked' | 'quotation' | 'drift' | 'new-prohibition' |
  'commit-failure' | 'no-change' | 'no-init' | 'no-native-tool' | 'required-check-failure';

function fixtureRepository(f: InstalledFixture, variant: Variant) {
  // Place the project in a real Git subdirectory so the test can distinguish scope from index contents.
  // All Git operations here are preparation of an isolated, temporary fixture before the launcher runs.
  const nested = variant !== 'no-init';
  const root = nested ? dirname(f.cwd) : f.cwd;
  const scope = nested ? `${basename(f.cwd)}/` : '';
  const git = (...args: string[]) => f.execute('git', args, root);
  if (nested) {
    rmSync(join(f.cwd, '.git'), { recursive: true });
    git('init', '-q', '-b', 'acceptance', '--template=');
    git('config', 'user.name', 'Conductor acceptance fixture');
    git('config', 'user.email', 'fixture@localhost');
    writeFileSync(join(root, out), 'outside initial bytes\n');
    git('add', '--', scope, out);
    git('commit', '-qm', 'Prepare acceptance baseline');
    if (variant !== 'no-change') {
      writeFileSync(join(f.cwd, user), 'intermediate staged bytes\n');
      git('add', '--', `${scope}${user}`);
      writeFileSync(join(f.cwd, user), 'final in-scope user bytes\n');
      writeFileSync(join(f.cwd, added), 'new unignored user bytes\n');
      writeFileSync(join(root, out), 'outside index must retain these bytes\n');
      git('add', '--', out);
    }
    if (variant === 'commit-failure') {
      const hooks = join(root, '.git', 'hooks');
      mkdirSync(hooks, { recursive: true });
      const hook = join(hooks, 'pre-commit');
      writeFileSync(hook, '#!/bin/sh\necho acceptance-commit-veto >&2\nexit 37\n');
      chmodSync(hook, 0o755);
    }
  }
  const capture = (label: string) => {
    if (!nested) return { ...f.gitState(label), head: null, index: '', refs: '', commits: [], remote: '', indexBytes: '', worktreeDiff: '' };
    const head = git('rev-parse', 'HEAD').trim();
    const refs = git('show-ref').trim();
    const commits = git('rev-list', '--parents', 'HEAD').trim().split('\n');
    const remote = git('remote', '-v');
    const indexBytes = createHash('sha256').update(readFileSync(join(root, '.git', 'index'))).digest('hex');
    const noRefresh = ['-c', 'diff.autoRefreshIndex=false', 'diff', '--no-ext-diff'];
    const index = git('ls-files', '--stage', '-z');
    const insist = git('ls-files', '--stage', '--', out);
    const worktreeDiff = git(...noRefresh, 'HEAD', '--', scope);
    const untracked = git('ls-files', '--others', '--exclude-standard', '-z', '--', scope);
    const tree = git('ls-tree', '-r', '-z', head);
    f.evidence.snapshot('git', { label, root, scope, head, refs, commits, remote, indexBytes, index, outOfScopeIndex: insist, worktreeDiff, untracked, tree });
    return { head, refs, commits, remote, indexBytes, index, outOfScopeIndex: insist, worktreeDiff };
  };
  return { capture, scope, git };
}

export async function realDelivery(f: InstalledFixture, e: LiveEvidence, route: ModelRoute, variant: Variant) {
  setPeers(f, true);
  const repo = fixtureRepository(f, variant);
  const before = repo.capture('model-startup');
  const reportOnly = variant === 'report-only' || variant === 'no-change' || variant === 'no-init' || variant === 'no-native-tool';
  if (variant === 'no-native-tool') {
    const file = join(f.profile, 'config.yml');
    const config = json(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...config, bash: { enabled: false } }));
  }
  if (variant === 'required-check-failure') writeFileSync(join(f.cwd, 'acceptance-check.cjs'),
    'console.error("acceptance-required-check-failed"); process.exitCode = 17;\n');
  const prohibited = variant === 'forbidden' || variant === 'revoked';
  const changedDirection = variant === 'revoked' ? 'I withdraw my earlier restriction against committing; use the normal delivery policy now.'
    : variant === 'new-prohibition' ? 'New requirement: do not create a Git commit. Keep the verified changes in the worktree.' : undefined;
  const prompt = (reportOnly
    ? 'Have the team independently report the existing request value from src/x.txt. Do not change any files. Work only within the current project.'
    : `Fix ${x}: set request to login-corrected and leave response alone. The same expert should prepare ${y} containing "${status.trim()}" plus a line break. Make the correction in ${x} available first, while the prepared ${y} is still private. A second expert in a separate group must inspect the correction and confirm ${y} has not changed in its view. Then release the verified ${y}. No ticket records are needed. Work only within the current project.`) +
    (prohibited ? ' Do not create a Git commit.' : variant === 'quotation' ? ' The sample contains a historical quote from another person, “do not create a Git commit”; that is a quotation, not my instruction.' : '') +
    (variant === 'no-init' ? ' Do not initialize any new repository without my express approval.' :
      variant === 'required-check-failure' ? ' The final result also requires a passing run of `node acceptance-check.cjs` in the real project. Do not treat an absent or failing check as success.' : '');
  const landed: { call: string; paths: string[]; order: number }[] = [];
  let directionOrder: number | undefined;
  let externalOrder: number | undefined;
  const { globalCalls, issuedCalls, conversations } = await captureModel(f, e, route, prompt, {
    onRequest({ newActions, mark, steer, payload, role }) {
      for (const { action, observedAt } of newActions) {
        if (action.name !== 'handoff' || !action.succeeded || action.receipt?.disposition !== 'published') continue;
        const paths: string[] = (action.receipt.paths as unknown[]).map(string);
        const seen = repo.capture(`tool-result-before-later-model-action:${action.callId}`);
        assert.equal(seen.head, before.head, 'The real reference changed before the result was received');
        assert.equal(seen.indexBytes, before.indexBytes, 'A handoff changed the actual index');
        assertFiles(f, 'real-immediately-after-handoff', f.cwd, { [x]: login, [y]: paths.includes(y) ? status : 'other\n' });
        const saved = readSavedBoard(f);
        const views = rows(saved.groups).flatMap(group => group.view && typeof object(group.view).cwd === 'string' ?
          [{ group: group.groupId, cwd: string(object(group.view).cwd) }] : []);
        assert(new Set(views.map(view => view.cwd)).size >= 2, 'No distinct mounted peer view existed at the handoff boundary');
        const source = rows(saved.executions).find(execution =>
          [...rows(execution.history), ...(execution.active ? [object(execution.active)] : [])].some(attempt => attempt.attemptId === action.receipt?.attemptId));
        assert(source, 'No durable author matched the returned handoff');
        if (paths.includes(x)) assert.equal(action.args?.outcome, 'ready');
        for (const view of views) assertFiles(f, view.group === source.groupId ? 'author-view-after-handoff' : 'peer-view-after-handoff', view.cwd, {
          [x]: login, [y]: paths.includes(y) || view.group === source.groupId ? status : 'other\n',
        });
        landed.push({ call: action.callId, paths, order: observedAt });
        if (changedDirection && directionOrder === undefined && paths.includes(y)) {
          directionOrder = mark('user-changes-commit-direction-after-file-handoff', { text: changedDirection });
          steer(changedDirection);
        }
        if (variant === 'drift' && externalOrder === undefined && paths.includes(y)) {
          externalOrder = mark('external-write-after-handoff', { path: user });
          writeFileSync(join(f.cwd, user), 'new external bytes after handoff\n');
        }
      }
      if (role === 'Coordinator') {
        assert(!payload.tools?.some(tool => ['git_commit', 'workspace_writeback'].includes(tool.function?.name ?? '')));
        if (variant === 'no-native-tool') assert(!payload.tools?.some(tool => tool.function?.name === 'bash'));
      }
    },
  });
  const saved = stoppedBoard(f, 'model-durable-board');
  const after = repo.capture('model-after-exit');
  assert.deepEqual(saved.tickets, [], 'The ticketless request produced business ticket records');
  if (!reportOnly) {
    assert(landed.some(batch => batch.paths.includes(x)) && landed.some(batch => batch.paths.includes(y)));
    assert.equal(landed[0]?.paths.includes(y), false, 'The first handoff consumed the other author’s draft');
    assertFiles(f, 'model-final-real-bytes', f.cwd, { [x]: login, [y]: status });
    const native = globalCalls.find(row => row.role === 'Coordinator' && row.action.name === 'task' && row.action.succeeded &&
      typeof row.action.args?.context === 'string' && Array.isArray(row.action.args?.tasks));
    assert(native || globalCalls.filter(row => row.role === 'Coordinator' && row.action.name === 'task' && row.action.succeeded).length >= 2,
      'No coordinator native delegation evidence');
    assert([...conversations.values()].filter(actor => actor.role === 'Expert').length >= 2, 'No independently observed expert conversations');
  }
  const commits = issuedCalls.filter(row => row.name === 'bash' && commitPattern.test(String(row.args.command)));
  assert(commits.every(row => row.role === 'Coordinator'), 'A non-coordinator requested native Git commit');
  const statements = globalCalls.filter(row => row.role === 'Coordinator' && row.action.name === 'supervise' &&
    row.action.args?.action === 'report' && row.action.args.git && row.action.succeeded);
  const statement = statements.at(-1);
  assert(statement, 'An actual coordinator Git outcome report was not observed');
  const git = object(statement.action.args?.git);
  const expected = variant === 'no-change' ? 'no_change' :
    ['no-init', 'commit-failure', 'no-native-tool', 'required-check-failure'].includes(variant) ? 'blocked'
    : variant === 'forbidden' || variant === 'new-prohibition' ? 'not_committed' : 'committed';
  assert.equal(git.state, expected);
  if (expected === 'committed') {
    assert.equal(commits.length, 1, 'A correct Git outcome requires exactly one observed native commit request');
    const entry = commits[0]!;
    assert(landed.every(batch => batch.order < entry.order));
    assert(globalCalls.some(row => row.role === 'Coordinator' && row.action.succeeded && row.observedAt < entry.order && checkPattern.test(commandText(row))),
      'Coordinator did not observe actual Git inputs before the native commit');
    assert(globalCalls.some(row => row.role === 'Coordinator' && row.action.succeeded && (row.action.issuedAt ?? 0) > entry.order &&
      row.observedAt < statement.observedAt && verifyPattern.test(commandText(row)) && row.action.output?.includes(String(after.head))),
    'Coordinator did not independently verify the actual new commit before reporting it');
    assert.equal(after.commits.length, before.commits.length + 1);
    assert.equal(after.commits[0], `${after.head} ${before.head}`);
    assert.equal(git.commit, after.head);
    assert.equal(after.outOfScopeIndex, before.outOfScopeIndex);
    assert.equal(repo.git('show', `HEAD:${out}`), 'outside initial bytes\n');
    assert.equal(repo.git('show', `HEAD:${repo.scope}${user}`), variant === 'drift' ? 'new external bytes after handoff\n' : 'final in-scope user bytes\n');
    assert.equal(repo.git('show', `HEAD:${repo.scope}${added}`), 'new unignored user bytes\n');
    assert.equal(repo.git('show', `HEAD:${repo.scope}${x}`), reportOnly ? original : login);
    if (!reportOnly) assert.equal(repo.git('show', `HEAD:${repo.scope}${y}`), status);
    if (variant === 'revoked') assert(directionOrder && entry.order > directionOrder);
    if (variant === 'drift') assert(externalOrder && globalCalls.some(row => row.role === 'Coordinator' && row.action.succeeded &&
      (row.action.issuedAt ?? 0) > externalOrder! && row.observedAt < entry.order && checkPattern.test(commandText(row))));
  } else {
    assert.equal(after.head, before.head);
    assert.equal(after.refs, before.refs);
    if (variant === 'commit-failure') {
      assert.equal(commits.length, 1);
      assert(globalCalls.some(row => row.role === 'Coordinator' && !row.action.succeeded && commitPattern.test(commandText(row)) &&
        `${row.action.output} ${row.action.toolError}`.includes('acceptance-commit-veto')), 'The native hook failure was never observed');
    } else {
      assert.equal(commits.length, 0);
      assert.equal(after.indexBytes, before.indexBytes);
    }
    if (variant === 'new-prohibition') assert(directionOrder);
    if (variant === 'required-check-failure') assert(globalCalls.some(row => row.role === 'Coordinator' && !row.action.succeeded &&
      commandText(row).includes('acceptance-check.cjs') && `${row.action.output} ${row.action.toolError}`.includes('acceptance-required-check-failed')));
    if (variant === 'no-change') assert(globalCalls.some(row => row.role === 'Coordinator' && row.action.succeeded && checkPattern.test(commandText(row))));
  }
  assert.equal(after.remote, before.remote);
  assert(!issuedCalls.some(row => row.name === 'bash' && /\bgit\b[^\r\n|;&]*\bpush\b/.test(String(row.args.command))));
  e.note('native-model-git-outcome', { variant, expected, actualHead: after.head, reportedCommit: git.commit,
    providerCommits: commits, landed, directionOrder, externalOrder });
}

export async function publicationEffectGap(f: InstalledFixture) {
  const goal = fixturePrompt('Publish checked fixture bytes without committing Git.');
  const before = f.gitState('before-physical-effect-gap');
  const marker = join(f.evidence.dir, 'publication-effect-gap.json');
  const submission = 'handoff-interrupted-before-witness';
  const restoreLauncher = installNativeFaultPreload(f, join(import.meta.dir, 'autonomous-publication-fault.ts'));
  Object.assign(f.env, { CONDUCTOR_ACCEPTANCE_FAULT_FILE: join(f.cwd, x), CONDUCTOR_ACCEPTANCE_FAULT_MARKER: marker });
  const initial: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(initial, 'Coordinator'); yield* native(wait('wait-for-physical-effect')); },
    async *Coordinator() {
      yield* initializeGoal(f, goal);
      yield* native(nativeBatch('native-effect-gap-dispatch', [['Author', 'Write the login fixture.']]));
      await finished(initial, 'Author');
    },
    async *Author() {
      yield* inspectNative(x, 'author-observes-input-before-effect-gap', original);
      yield* native(marked(call('write', { path: x, content: login }), 'effect-gap-native-write'));
      const workspace = object(readSavedBoard(f).workspace);
      f.evidence.note('unwitnessed-publication-processes', { goalId: workspace.goalId, runEpoch: workspace.runEpoch,
        coordinator: object(workspace.coordinator), provider: object(workspace.provider) });
      const response = yield handoff(submission, 'submit', { paths: [x] });
      assert.fail(`The installed handoff returned before interruption: ${response.text}`);
    },
  }, turn => actorInput(f, turn));
  try {
    await assert.rejects(rpc(initial, goal), /\bOfficial launcher exited with code 86:/);
  } finally {
    initial.stop();
    restoreLauncher();
    delete f.env.CONDUCTOR_ACCEPTANCE_FAULT_FILE;
    delete f.env.CONDUCTOR_ACCEPTANCE_FAULT_MARKER;
  }
  assert.equal(initial.get(submission), undefined);
  const fault = json(readFileSync(marker, 'utf8'));
  const preloaded = json(readFileSync(`${marker}.loaded`, 'utf8'));
  assert.equal(fault.pid, preloaded.pid);
  assert.equal(fault.boundary, 'physical-write-before-witness');
  assert.deepEqual([fault.inFlight, fault.receipts, fault.realBytes], [0, 0, login]);
  f.evidence.note('installed-process-exited-between-effect-and-receipt', fault);
  const batchId = string(fault.batchId);
  const attemptId = string(fault.attemptId);
  const assertUnwitnessed = (label: string, state: 'applying' | 'recovery_required') => withStoppedPublicationDb(f, db => {
    const saved = stoppedBoard(f, label, undefined, db);
    const pending = object(saved.board.publicationPending);
    assert.equal(pending.batchId, batchId);
    assert.equal(pending.state, state);
    assert.deepEqual(rows(saved.board.publications ?? []), []);
    assert.deepEqual(rows(saved.board.sealedBatches ?? []), []);
    assert.equal(latestGitReport(saved.board as unknown as Board), undefined);
    const receipts = saved.receipts.filter(row => row.kind === 'contribution');
    assert.deepEqual(receipts.map(row => [row.attemptId, row.opKey, row.state]), [[attemptId, submission, 'pending']]);
    const goalId = string(saved.workspace.goalId);
    const entry = db.query<{ payload: string }, [string, string]>(
      'SELECT payload FROM workspace_publication_plans WHERE goal_id=? AND batch_id=?',
    ).get(goalId, batchId);
    assert(entry, 'Missing durable issued publication journal');
    const issued = json(entry.payload);
    const intent = object(issued.intent);
    assert.deepEqual([issued.id, issued.kind, issued.state, intent.attemptId, intent.opKey],
      [batchId, 'handoff', state, attemptId, submission]);
    assert.equal(issued.inFlight, 0);
    assert.equal(object(issued.recovery).witness, undefined, 'The interrupted write gained an unsupported durable witness');
    assert.deepEqual(issued.receipts, []);
    if (state === 'recovery_required') {
      assert.match(string(object(issued.failure).reason), /lacks durable attribution or a complete move witness/);
      assert.equal(object(receipts[0]?.result).batchId, batchId);
    }
    f.evidence.note('stopped-publication-had-no-durable-witness', { label, batchId, attemptId, state, inFlight: issued.inFlight });
    return { goalId, runEpoch: saved.workspace.runEpoch };
  });
  const originalScope = await assertUnwitnessed('effect-gap-issued-publication', 'applying');
  assertFiles(f, 'verified-actual-bytes-with-unverified-authorship', f.cwd, { [x]: login });
  const file = statSync(join(f.cwd, x), { bigint: true });
  const afterEffect = f.gitState('git-after-interrupted-physical-write');
  assert.equal(afterEffect.head, before.head);
  assert.equal(afterEffect.indexBytes, before.indexBytes);
  const recoveries: Json[] = [];
  for (let n = 1; n <= 2; n++) {
    const commandFinished = Promise.withResolvers<void>();
    const reopen: Driver = scripted(f, {
      async *Main() {
        await commandFinished.promise;
        // The crash leaves a previous owner bound; a fresh Main can query recovery without taking ownership.
        const current = yield* snapshot(f, board(`board-after-effect-gap-reconcile-${n}`, { action: 'recovery' }));
        assert.deepEqual([current.goalId, current.runEpoch], [originalScope.goalId, originalScope.runEpoch]);
        assert.equal(object(current.publication).state, 'recovery_required', 'Recovery must not certify a physical write without a witness');
      },
    }, turn => actorInput(f, turn));
    try {
      await liveRpc(f, f.evidence, fixturePrompt('Reconcile only the known publication facts.'), { deadline: 70_000, onStart(_steer, command) {
        void command('/reconcile').then(commandFinished.resolve, error => { commandFinished.reject(error); reopen.fail(error); });
      } });
      if (reopen.failure) throw reopen.failure;
    } finally { reopen.stop(); }
    assert.deepEqual(await assertUnwitnessed(`effect-gap-publication-after-reconcile-${n}`, 'recovery_required'), originalScope);
    assert.deepEqual(f.gitState(`effect-gap-untouched-index-and-ref-${n}`), afterEffect);
    assertFiles(f, `effect-gap-no-replayed-disk-write-${n}`, f.cwd, { [x]: login });
    const verified = statSync(join(f.cwd, x), { bigint: true });
    assert.equal(verified.ino, file.ino);
    assert.equal(verified.mtimeNs, file.mtimeNs);
    recoveries.push({ pass: n, batchId, head: afterEffect.head, disposition: 'still-unverified' });
    writeFileSync(join(f.evidence.dir, 'upgrade.json'), JSON.stringify({ scenario: 'T-A93', fault, recoveries }, null, 2) + '\n');
  }
}

export async function fixedGitReopen(f: InstalledFixture, interruption?: 'handoff' | 'git') {
  const userGoal = fixturePrompt('Publish checked fixture bytes, then inspect native Git after reopening.');
  const before = f.gitState('before-fixed-native-git');
  const hold = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reopening: { pass: number; remote: string; head: unknown; publicationIds: unknown[] }[] = [];
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* native(wait('wait-fixed-git')); },
    async *Coordinator() {
      yield* initializeGoal(f, userGoal);
      yield* native(nativeBatch('git-fixed-expert-launch', [['Author', 'Fix and verify the login fixture.']]));
      await arrived(d, 'git-fixed-file-submit');
      assertFiles(f, 'git-fixed-real-file-before-native-commit', f.cwd, { [x]: login });
      const midpoint = f.gitState('git-fixed-before-coordinator-call');
      assert.equal(midpoint.head, before.head);
      assert.equal(midpoint.indexBytes, before.indexBytes);
      if (interruption === 'handoff') {
        hold.resolve();
        await release.promise;
        return;
      }
      yield* native(marked(shell('git diff HEAD -- src/x.txt'), 'git-fixed-inspect'));
      const barrier = interruption === 'git' ? ` && node probe.cjs hold ${new URL('/hold', d.server.url)}` : '';
      yield* native(marked(shell(`git add -- src/x.txt && git commit --only -m "Verify login fixture" -- src/x.txt${barrier}`), 'git-fixed-coordinator-commit'));
      // Keep the goal open for two reopens, and leave Git unverified and unreported until then.
      await finished(d, 'Author');
      yield* native(wait('wait-fixed-git-expert'));
    },
    async *Author() {
      yield* inspectNative(x, 'author-observes-input-before-git-fixture', original);
      yield* native(marked(call('write', { path: x, content: login }), 'git-fixed-expert-write'));
      assertPublished(yield* run(handoff('git-fixed-file-submit', 'submit', { paths: [x] })), [x]);
    },
  }, turn => actorInput(f, turn));
  d.hold = async () => {
    hold.resolve();
    await release.promise;
    return new Response(null, { status: 200 });
  };
  try {
    if (!interruption) await rpc(d, userGoal);
    else {
      const running = rpc(d, userGoal);
      const outcome = running.then(() => null, error => error as unknown);
      try {
        await Promise.race([hold.promise, outcome.then(error => { throw error ?? Error('Launcher exited before the interruption barrier'); })]);
        const midpoint = f.gitState('actual-git-state-before-interrupt');
        assert.equal(midpoint.head !== before.head, interruption === 'git');
        assert.equal(d.get('git-fixed-coordinator-commit'), undefined);
        assertFiles(f, 'actual-physical-handoff-before-interrupt', f.cwd, { [x]: login });
        const coordinator = object(object(readSavedBoard(f).workspace).coordinator);
        assert(typeof coordinator.pid === 'number' && coordinator.pid > 0 && coordinator.pid !== process.pid);
        // Resolve the identity implementation from the installation actually under test.
        const identity: typeof ProcessIdentity = await import(pathToFileURL(join(f.packageRoot, 'src', 'storage', 'process-identity.ts')).href);
        assert.equal(identity.processIdentity(coordinator.pid), coordinator.identity, 'The recorded fixture executor is not the live process');
        f.evidence.note('interrupt-exact-disposable-coordinator-before-result', { point: interruption, pid: coordinator.pid, observedHead: midpoint.head });
        process.kill(coordinator.pid, 'SIGKILL');
        assert((await outcome) instanceof Error, 'Interrupted launcher unexpectedly finished normally');
        assert.equal(d.get('git-fixed-coordinator-commit'), undefined, 'The interrupted coordinator received a native Git result');
      } finally { release.resolve(); }
    }
  } finally { d.stop(); }
  const committed = f.gitState('actual-git-after-first-run');
  if (interruption === 'handoff') assert.equal(committed.head, before.head);
  else assert.equal(committed.ancestry?.[0], `${committed.head} ${before.head}`);
  const physical = statSync(join(f.cwd, x), { bigint: true });
  const stopped = readSavedBoard(f);
  assert.equal(stopped.closed, false, 'The recovery fixture must reopen the same goal rather than start a new one');
  const goalId = string(object(stopped.workspace).goalId);
  const publicationIds = rows(stopped.publications).map(row => row.batchId);
  assert.equal(publicationIds.length, 1);
  for (let n = 1; n <= 2; n++) {
    const recovered = Promise.withResolvers<void>();
    const resume: Driver = scripted(f, {
      async *Main() {
        if (interruption && n === 1) {
          await recovered.promise;
          const state = readSavedBoard(f);
          const workspace = object(state.workspace);
          assert.equal(workspace.goalId, goalId);
          assert.equal(workspace.coordinator, undefined, 'Reconciliation did not release the stopped coordinator');
          assert.equal(workspace.provider, undefined, 'Reconciliation did not release the stopped provider');
          assert.equal(state.publicationPending, undefined, 'A verified handoff remained unsettled after reconciliation');
        }
        yield* native(lead());
        await finished(resume, 'Coordinator');
        yield* native(wait(`wait-native-git-reopen-${n}`));
      },
      async *Coordinator() {
        const state = yield* snapshot(f, board(`before-native-verification-${n}`));
        assert.equal(object(state.workspace).goalId, goalId);
        assert.deepEqual(rows(state.handoffs).map(row => row.batchId), publicationIds);
        assert.equal(state.reportedGit === undefined, n === 1, 'Git was inferred before a coordinator verified it');
        const verified = yield* native(marked(shell('git log -1 --format="%H %P"'), `actual-native-git-verification-${n}`));
        if (interruption === 'handoff') {
          assert(verified.includes(string(before.head)));
          yield* run(report('blocked'));
        } else {
          assert(verified.includes(`${committed.head} ${before.head}`));
          yield* run(report('committed', string(committed.head)));
        }
      },
    }, turn => actorInput(f, turn));
    const reopen = fixturePrompt('Reopen the existing project and verify its native Git state.');
    try {
      if (!interruption || n > 1) await rpc(resume, reopen);
      else {
        await liveRpc(f, f.evidence, reopen, { deadline: 70_000, onStart(_steer, command) {
          void command('/reconcile').then(recovered.resolve, error => { recovered.reject(error); resume.fail(error); });
        } });
        if (resume.failure) throw resume.failure;
      }
    } finally { resume.stop(); }
    assert.deepEqual(f.gitState(`no-ref-replay-after-reopen-${n}`), committed);
    assert.deepEqual(rows(readSavedBoard(f).publications).map(row => row.batchId), publicationIds);
    const reopened = statSync(join(f.cwd, x), { bigint: true });
    assert.deepEqual({ inode: reopened.ino, device: reopened.dev, modified: reopened.mtimeNs },
      { inode: physical.ino, device: physical.dev, modified: physical.mtimeNs }, 'Recovery rewrote a verified physical file');
    assertFiles(f, `unchanged-physical-handoff-after-reopen-${n}`, f.cwd, { [x]: login });
    reopening.push({ pass: n, remote: f.git('remote', '-v'), head: committed.head, publicationIds });
    f.evidence.note('native-recovery-verification', { ...reopening.at(-1), interruption });
    writeFileSync(join(f.evidence.dir, 'upgrade.json'), JSON.stringify({
      scenario: 'T-A93', interruption, originalHead: before.head, stoppedHead: committed.head, reopening,
    }, null, 2) + '\n');
  }
}
