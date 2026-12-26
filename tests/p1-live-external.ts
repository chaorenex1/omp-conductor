import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { call, edit, json, outside, read, rpc, write, y, type Driver, type Fixture, type Json } from './p0-driver.ts';
import {
  arrived, assertFiles, board, branches, dispatch, finished, group, handoff, ids, marked, native, object, payload, project,
  prompt, publication, result, rows, run, scripted, snapshot, string, ticket, unchangedGit, wait, winfsp, workspaceProvider,
} from './p1-live-driver.ts';
import { assertCommitted, worktreeTokens } from './p2-live-git.ts';

const source = 'src/feature.cjs';
const localFile = 'local-operator.txt';
const isolatedCriterion = 'The Git candidate contains only the verified team feature';
const teamOutside = 'team-owned documentation\n';
const peerY = 'consumer-owned note\n';
const layers = (stage: number, adapter: string, release: number) => `const stagedMarker = 'stage-${stage}';
// independent header
const adapter = '${adapter}';
// business policy below
const first = '${release >= 1 ? 'released' : 'pending'}';
// separate feature toggle
const second = '${release >= 2 ? 'released' : 'pending'}';
// implementation beyond the independently edited values
module.exports = function evaluate() {
  if (first !== 'released') return 0;
  if (!['builtin', 'external-v1', 'external-v2'].includes(adapter)) throw new Error('incompatible adapter');
  return second === 'released' ? 2 : 1;
};
`;
const parentBytes = layers(0, 'builtin', 0);
const originalH = layers(0, 'stub', 0);
const teamOnly = layers(0, 'builtin', 2);
const realD1 = layers(1, 'external-v1', 1);
const realD2 = layers(2, 'external-v2', 2);

function userStage(f: Fixture, bytes: string) {
  // `git add` would inadvertently stage an earlier published team hunk in round two.
  const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: f.cwd, input: bytes, env: f.env,
    encoding: 'utf8', timeout: 5000 }).trim();
  f.git('update-index', '--cacheinfo', `100644,${oid},${source}`);
  assert.equal(f.git('show', `:${source}`), bytes);
}

function actualGitCandidate(f: Fixture, parent: string) {
  // Compose expected blobs in a private object and index namespace. The original
  // worktree provides neither these bytes nor the candidate's user-layer policy.
  const objects = join(f.dir, 'external-audit-objects');
  mkdirSync(objects);
  const env = { ...f.env, GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(f.cwd, '.git', 'objects'),
    GIT_INDEX_FILE: join(f.dir, 'external-audit-index') };
  const git = (args: string[], input?: string) => execFileSync('git', args, { cwd: f.cwd, env, input, encoding: 'utf8', timeout: 5000 });
  git(['read-tree', parent]);
  const expected = { [source]: teamOnly, [outside]: teamOutside, [y]: peerY };
  for (const [path, bytes] of Object.entries(expected)) {
    const blob = git(['hash-object', '-w', '--stdin'], bytes).trim();
    git(['update-index', '--cacheinfo', `100644,${blob},${path}`]);
  }
  const tree = git(['write-tree']).trim();
  const changes = git(['diff-tree', '-r', '--name-only', parent, tree]).trim().split('\n').sort();
  assert.deepEqual(changes, Object.keys(expected).sort());
  for (const [path, bytes] of Object.entries(expected)) assert.equal(git(['show', `${tree}:${path}`]), bytes);
  const tracked = git(['ls-tree', '-r', '--name-only', tree]).trim().split('\n');
  assert(!tracked.includes(localFile));
  f.evidence.snapshot('git', { label: 'external-candidate-independent', parent, tree, changes, tracked });
  return tree;
}

function prepareChecks(f: Fixture) {
  const audit = join(f.evidence.dir, 'external-node-runs.jsonl');
  const script = join(f.dir, 'external-check.cjs');
  writeFileSync(audit, '');
  writeFileSync(script, `const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const [audit, original, kind] = process.argv.slice(2);
const source = ${JSON.stringify(source)};
const bytes = fs.readFileSync(source, 'utf8');
const real = fs.readFileSync(path.join(original, source), 'utf8');
let answer = null, runtimeError = null, writeDenied = null, originalLeaseError = null;
try { answer = require(path.resolve(source))(); } catch (e) { runtimeError = e.message; }
if (kind !== 'old-control') {
  try { fs.closeSync(fs.openSync(source, 'r+')); } catch (e) { writeDenied = e.code; }
  // An independent non-writing open on the fixture disk distinguishes checks
  // outside the physical publication lock from checks run with it held.
  try { fs.closeSync(fs.openSync(path.join(original, source), 'r+')); } catch (e) { originalLeaseError = e.code; }
}
const privateCopy = fs.existsSync(${JSON.stringify(localFile)});
const row = { kind, cwd: fs.realpathSync('.'), bytes, real, answer, runtimeError, writeDenied, originalLeaseError, privateCopy };
fs.appendFileSync(audit, JSON.stringify(row) + '\\n');
console.log('P1_EXTERNAL ' + JSON.stringify(row));
if (runtimeError) process.exit(8);
assert(answer === 1 || answer === 2);
if (kind === 'clean') {
  assert.equal(bytes, ${JSON.stringify(teamOnly)});
  assert.equal(answer, 2);
  assert.equal(privateCopy, false);
}
`);
  const args = [f.node, script, audit, f.cwd];
  f.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({
    merged: [...args, 'submission'], clean: [...args, 'clean'],
    peerproof: [f.node, '-e', `require('node:assert/strict').equal(require('node:fs').readFileSync(${JSON.stringify(y)}, 'utf8'), ${JSON.stringify(peerY)})`],
  });
  return { args, readLog: () => readFileSync(audit, 'utf8').split('\n').filter(Boolean).map(json) };
}

// T-A109 compatible round: old mounted H+team fails; only the real post-user D is
// checked and landed. A new Git candidate excludes both user layers but is checked again.
export async function external(f: Fixture) {
  const p2 = f.env.OMP_CONDUCTOR_P2 === '1';
  const message = 'Release team feature without adopting operator edits';
  f.git('config', 'core.autocrlf', 'false');
  writeFileSync(join(f.cwd, source), parentBytes);
  f.git('add', '--', source);
  f.git('commit', '-qm', 'external input fixture baseline');
  if (p2) userStage(f, layers(-1, 'builtin', 0));
  const workAtLaunch = p2 ? layers(-1, 'stub', 0) : originalH;
  writeFileSync(join(f.cwd, source), workAtLaunch);
  const starting = f.gitState('external-launch-baseline');
  if (p2) {
    assert.equal(f.git('diff', '--cached', '--name-only').trim(), source);
    assert.equal(f.git('diff', '--name-only').trim(), source);
  }
  const parent = string(starting.head);
  const { args, readLog } = prepareChecks(f);
  const userReady = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const peerMayLand = Promise.withResolvers<void>();
  const originalAfterUser: Json[] = [];
  let recordedRuns = 0;
  let sourceRoot = '', consumerRoot = '';
  let freeze: Json;
  const finish = (label: string) => project('finish', { message,
    reviewTicketId: ids(d, 'V')[0], reviewChecks: [{ criterion: isolatedCriterion, check: 'clean' }] }, label);
  const observedChecks = (expected: { kind: string; bytes: string; real: string; answer: number | null }[]) => {
    const log = readLog();
    while (recordedRuns < log.length) {
      const row = log[recordedRuns++]!;
      f.evidence.note('external-actual-node-check', { run: recordedRuns, ...row });
    }
    assert.equal(log.length, expected.length, JSON.stringify(log));
    log.forEach((row, i) => {
      const want = expected[i]!;
      assert.deepEqual({ kind: row.kind, bytes: row.bytes, real: row.real, answer: row.answer }, want);
      if (want.kind !== 'old-control') {
        assert(![sourceRoot, consumerRoot, f.cwd].includes(string(row.cwd)), 'Configured check ran outside an immutable candidate');
        assert.match(string(row.writeDenied), /^E(ACCES|PERM|ROFS)$/);
        assert.equal(row.originalLeaseError, null, 'A project check ran while real write protection was held');
      }
    });
    return log;
  };
  const observed = [
    { kind: 'old-control', bytes: layers(p2 ? -1 : 0, 'stub', 1), real: workAtLaunch, answer: null },
    { kind: 'submission', bytes: realD1, real: layers(1, 'external-v1', 0), answer: 1 },
    { kind: 'submission', bytes: realD2, real: layers(2, 'external-v2', 1), answer: 2 },
  ];
  const realPaths = (label: string, bytes: string, docs: string, peer: string, personal: string | null = 'operator-private\n') =>
    assertFiles(f, label, f.cwd, { [source]: bytes, [outside]: docs, [y]: peer, [localFile]: personal });
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { goal: p2 ? 'Deliver only team changes while preserving both layers of user edits.'
        : 'Automatically merge disjoint real user edits, then verify a team-only Git tree.' }, 'launch'));
      await finished(d, 'Coordinator');
      const report = yield* snapshot(f, board('external-final-main'));
      assert.equal(object(report.freeze).state, 'verified');
      if (p2) assert.equal(report.closed, true);
    },
    async *Coordinator() {
      yield* run(project('prepare'));
      yield* run(project('revise', { revision: 0, goal: { text: 'Verify external user edits and independent team results', conditions: [
        { id: 'Feature', text: 'Team feature is verified' }, { id: 'Consumer', text: 'Consumer remains independent' },
      ] } }));
      yield* run(group('backend', { covers: ['Feature'] }));
      yield* run(group('frontend', { covers: ['Consumer'] }));
      yield* run(ticket('A', 'backend', [source, outside], { criteria: ['merged'], covers: ['Feature'], submissionCheck: 'merged' }));
      yield* run(ticket('B', 'frontend', [y], { criteria: ['peerproof'], covers: ['Consumer'], submissionCheck: 'peerproof' }));
      yield* run(ticket('V', 'backend', [], { access: 'inspect', phase: 'verify', required: false, criteria: [isolatedCriterion] }));
      yield* native(dispatch(d, 'external-dispatch', 'A', 'B'));
      const provider = workspaceProvider(yield* snapshot(f, project('status', {}, 'external-provider')));
      const views = object(provider.views);
      sourceRoot = string(object(views.backend).cwd);
      consumerRoot = string(object(views.frontend).cwd);
      assert.equal(new Set([f.cwd, sourceRoot, consumerRoot]).size, 3);
      await arrived(d, 'first-team-draft');
      await arrived(d, 'source-docs-remaining');
      await arrived(d, 'consumer-draft');
      const old = spawnSync(args[0]!, [...args.slice(1), 'old-control'], { cwd: sourceRoot, env: f.env, encoding: 'utf8', timeout: 5000 });
      f.evidence.note('old-H-plus-team-node-result', { status: old.status, stdout: old.stdout, stderr: old.stderr });
      assert.equal(old.status, 8, old.stderr);
      assert.equal(readLog().at(-1)?.runtimeError, 'incompatible adapter');
      realPaths('drafts-do-not-touch-real-H', workAtLaunch, 'outside-unchanged\n', 'other\n', null);
      const before = yield* snapshot(f, board('main-before-first-external-input'));
      const beforeHead = string(object(before.workspace).head);
      writeFileSync(join(f.cwd, localFile), 'operator-private\n');
      for (const round of [1, 2]) {
        if (round === 2) await arrived(d, 'second-team-draft');
        // This is the only code that writes the original user layers, after actual project(prepare).
        const beforeTeamRelease = round - 1;
        const adapter = round === 1 ? 'external-v1' : 'external-v2';
        userStage(f, layers(round, 'builtin', 0));
        const edited = layers(round, adapter, beforeTeamRelease);
        writeFileSync(join(f.cwd, source), edited);
        originalAfterUser.push(f.gitState(`user-layers-before-handoff-${round}`));
        f.evidence.note('actual-user-edits-complete', { round, adapter, source });
        realPaths(`real-before-merged-D${round}`, edited, 'outside-unchanged\n', 'other\n');
        userReady[round - 1]!.resolve();
        const data = publication(payload(await arrived(d, `merged-publication-${round}`)),
          round === 1 ? [source] : [source, outside], round === 2);
        const previousTeam = round === 1 ? beforeHead : result(d, 'merged-publication-1').publishedRev;
        assert.notEqual(data.previousRev, previousTeam, 'Compatible external input was not independently versioned');
        assert.deepEqual(data.attemptIds, [data.attemptId]);
        const check = object(rows(data.checks).find(row => row.name === 'merged'));
        assert.equal(check.outcome, 'passed');
        observedChecks(observed.slice(0, round + 1));
        unchangedGit(f, `merged-${round}-retains-Git-index-and-user-staging`, originalAfterUser.at(-1)!);
        assert.equal(f.git('show', `:${source}`), layers(round, 'builtin', 0));
        realPaths(`verified-original-D${round}`, round === 1 ? realD1 : realD2,
          round === 1 ? 'outside-unchanged\n' : teamOutside, 'other\n');
      }
      await arrived(d, 'consumer-retains-private-draft');
      const notices = yield* snapshot(f, board('external-team-only-publication-ledger', { view: 'changes', groupId: 'backend', cursor: 0, limit: 50 }));
      const events = rows(notices.items);
      const publications = events.filter(row => row.kind === 'published');
      const externalInputs = events.filter(row => row.kind === 'external');
      assert.equal(publications.length, 2, 'External revisions must not be announced as team publications');
      assert.equal(externalInputs.length, 2, 'Each compatible user change needs distinct protected evidence');
      for (const [n, batch] of publications.entries()) {
        const proof = result(d, `merged-publication-${n + 1}`);
        assert.equal(batch.batchId, proof.batchId);
        assert.equal(batch.baseRev, proof.previousRev);
        const input = externalInputs[n]!;
        assert.equal(input.targetRev, batch.baseRev);
        assert.equal(input.baseRev, n === 0 ? beforeHead : publications[n - 1]!.targetRev);
        assert.deepEqual(input.paths, [source]);
        assert(!input.contributors && !input.diff, 'External notice leaked private payload or credited a team author');
        const authors = rows(batch.contributors);
        assert(authors.length > 0 && authors.every(row => row.attemptId === proof.attemptId && row.origin === 'published'));
        const scoped = object(rows(batch.diff).find(row => row.path === source));
        const from = observed[n + 1]!.real;
        const until = observed[n + 1]!.bytes;
        const name = `const ${n === 0 ? 'first' : 'second'} = `;
        const spans = rows(scoped.spans);
        assert(spans.length, 'Physical contribution has no attributable span');
        for (const span of spans) {
          assert(Number(span.start) >= from.indexOf(name) && Number(span.end) <= from.indexOf('\n', from.indexOf(name)));
          assert(Number(span.outputStart) >= until.indexOf(name) && Number(span.outputEnd) <= until.indexOf('\n', until.indexOf(name)));
        }
      }
      peerMayLand.resolve();
      await finished(d, 'A');
      await finished(d, 'B');
      yield* native(wait('external-producer-jobs-terminal'));
      let settled: Json | undefined;
      for (let i = 0; i < 14 && !settled; i++) {
        const plan = yield* run(board(`external-await-catchup-${i}`));
        const head = object(plan.workspace).head;
        if (rows(plan.groups).every(row => row.syncedRev === head)) settled = plan;
        else await delay(70);
      }
      assert(settled, 'Group after peer publication did not settle');
      for (const groupId of ['backend', 'frontend']) {
        const done: Json = yield* snapshot(f, call('group', { action: 'submit', groupId, planRev: branches(settled, groupId).planRev }, `external-${groupId}-done`));
        assert.equal(done.state, 'done', JSON.stringify(done));
      }
      const user = originalAfterUser.at(-1)!;
      unchangedGit(f, 'before-external-freeze', user);
      realPaths('physical-D2-with-teammate-publication', realD2, teamOutside, peerY);
      const watched = [source, outside, y, localFile];
      const beforeFreeze = worktreeTokens(f, 'original-before-freeze-identity-and-write-tokens', watched);
      freeze = yield* snapshot(f, finish('pin-clean-team-only-tree'));
      assert.equal(freeze.state, 'verifying', JSON.stringify(freeze));
      const binding = object(freeze.binding);
      assert.equal(binding.parent, parent);
      assert.equal(binding.tree, actualGitCandidate(f, parent));
      assert.deepEqual(freeze.stagedPaths, [source]);
      assert.deepEqual(freeze.unstagedPaths, [source]);
      assert.deepEqual(freeze.untrackedPaths, [localFile]);
      await arrived(d, 'external-review-pass');
      await finished(d, 'V');
      yield* native(wait('external-checker-job-terminal'));
      const delivery = yield* snapshot(f, finish(p2 ? 'deliver-clean-team-only-tree' : 'verify-clean-team-only-tree'));
      const verified = p2 ? object(delivery.freeze) : delivery;
      assert.equal(verified.state, 'verified', JSON.stringify(delivery));
      assert.equal(object(verified.binding).tree, binding.tree);
      if (p2) {
        assertCommitted(f, delivery, user, string(binding.tree), message, { [source]: teamOnly, [outside]: teamOutside, [y]: peerY });
        assert.equal(f.git('show', `:${source}`), layers(2, 'builtin', 2), 'The real index failed to preserve the staged edit');
        for (const [layer, args, lines] of [
          ['staged', ['--cached'], ["-const stagedMarker = 'stage-0';", "+const stagedMarker = 'stage-2';"]],
          ['unstaged', [], ["-const adapter = 'builtin';", "+const adapter = 'external-v2';"]],
        ] as const) {
          assert.equal(f.git('diff', ...args, '--name-only').trim(), source);
          const delta = f.git('diff', ...args, '--no-ext-diff', '--no-color', '--unified=0', '--', source);
          assert.deepEqual(delta.split('\n').filter(line => /^[+-]const /.test(line)), [...lines], layer);
        }
      } else {
        assert.equal(verified.delivered, false);
        assert.equal(verified.commitId, null);
        unchangedGit(f, 'after-external-freeze', user);
      }
      realPaths('freeze-does-not-rewrite-user-bytes', realD2, teamOutside, peerY);
      const afterFreeze = worktreeTokens(f, 'original-after-freeze-identity-and-write-tokens', watched);
      assert.deepEqual(afterFreeze, beforeFreeze, 'Freeze rewrote or replaced an original worktree file');
    },
    async *A() {
      yield* native(marked(read(outside), 'A-read-documentation'));
      yield* native(marked(write(outside, teamOutside), 'source-docs-remaining'));
      yield* native(marked(read(source), 'A-read-baseline-incorporating-user-stub'));
      yield* native(marked(edit(source, "const first = 'pending';", "const first = 'released';"), 'first-team-draft'));
      await userReady[0]!.promise;
      const first = publication(yield* snapshot(f, handoff('merged-publication-1', 'ready', { paths: [source] })), [source]);
      assertFiles(f, 'source-retains-remainder-after-external-adoption', sourceRoot, { [source]: realD1, [outside]: teamOutside });
      assert.deepEqual(yield* run(marked(handoff('merged-publication-1', 'ready', { paths: [source] }), 'replay-external-first')), first);
      yield* native(marked(read(source), 'A-read-after-first-merge'));
      yield* native(marked(edit(source, "const second = 'pending';", "const second = 'released';"), 'second-team-draft'));
      await userReady[1]!.promise;
      publication(yield* snapshot(f, handoff('merged-publication-2', 'submit', { paths: [source, outside] })), [source, outside], true);
    },
    async *B() {
      yield* native(marked(read(y), 'B-read-before-draft'));
      yield* native(marked(write(y, peerY), 'consumer-draft'));
      const latest = payload(await arrived(d, 'merged-publication-2'));
      let synced = false;
      for (let i = 0; i < 14 && !synced; i++) {
        const plan = yield* run(board(`external-consumer-checkpoint-${i}`, { groupId: 'frontend' }));
        synced = branches(plan, 'frontend').syncedRev === latest.publishedRev;
        if (!synced) await delay(70);
      }
      assert(synced, 'The consumer did not catch up through external and team transitions');
      assertFiles(f, 'consumer-sync-retains-attributed-draft', consumerRoot, { [source]: realD2, [outside]: teamOutside, [y]: peerY });
      yield* snapshot(f, board('consumer-retains-private-draft', { groupId: 'frontend' }));
      await peerMayLand.promise;
      publication(yield* snapshot(f, handoff('external-peer-later-publishes-own-draft', 'submit', { paths: [y] })), [y], true);
    },
    async *V() {
      await arrived(d, 'pin-clean-team-only-tree');
      const result = yield* run(call('review_check', { check: 'clean' }, 'external-real-clean-review'));
      assert.equal(result.exitCode, 0, JSON.stringify(result));
      assert.equal(result.tree, object(freeze.binding).tree);
      const audited = observedChecks([...observed, { kind: 'submission', bytes: teamOnly, real: realD2, answer: 2 },
        { kind: 'clean', bytes: teamOnly, real: realD2, answer: 2 }]);
      assert.equal(audited.at(-1)!.privateCopy, false);
      const checkout = string(audited.at(-1)!.cwd);
      assertFiles(f, 'reviewer-observes-only-team-Git-tree', checkout,
        { [source]: teamOnly, [outside]: teamOutside, [y]: peerY, [localFile]: null });
      yield* snapshot(f, call('handoff', { outcome: 'pass', summary: 'The final Git candidate carries no operator changes.', results: [
        { criterion: isolatedCriterion, expected: 'exit:0', observed: result.observed, evidence: [result.evidenceRef] },
      ], opKey: 'external-final-review' }, 'external-review-pass'));
    },
  });
  try { await rpc(d, prompt); }
  finally {
    for (const signal of userReady) signal.resolve();
    peerMayLand.resolve();
    d.stop();
  }
  if (!p2) unchangedGit(f, 'external-compatible-after-launch', originalAfterUser.at(-1)!);
  realPaths('external-compatible-final-original', realD2, teamOutside, peerY);
}

// T-A109/T-A126 controls: whole batches contain one independently admissible
// write alongside each incompatible path, and the configured check must never run.
export async function externalControls(f: Fixture) {
  const target = ['src/overlap.txt', 'src/occupant.txt', 'src/cancellation.txt'];
  const safe = ['src/safe-one.txt', 'src/safe-two.txt', 'src/safe-three.txt'];
  const initial = 'value=0\n';
  const team = 'value=team\n';
  const consumerValue = 'value=user\n';
  const checkLog = join(f.evidence.dir, 'conflict-check-must-not-run');
  const check = [f.node, '-e', 'require("node:fs").writeFileSync(process.argv[1], "unsafe checker started")', checkLog];
  f.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ beforeWrite: check });
  for (const path of [target[0]!, target[2]!, ...safe]) writeFileSync(join(f.cwd, path), initial);
  f.git('config', 'core.autocrlf', 'false');
  f.git('add', '--', target[0]!, target[2]!, ...safe);
  f.git('commit', '-qm', 'external conflict fixture baseline');
  const release = Promise.withResolvers<void>();
  let sourceRoot = '';
  let beforeHandoff: Json;
  const real = { [target[0]!]: consumerValue, [target[1]!]: consumerValue, [target[2]!]: initial,
    ...Object.fromEntries(safe.map(path => [path, initial])) };
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { goal: 'Reject whole batches on overlapping, occupied, and canceling user layers.' }, 'negative-launch'));
      await finished(d, 'Coordinator');
    },
    async *Coordinator() {
      yield* run(project('prepare'));
      yield* run(group('conflicts'));
      yield* run(ticket('A', 'conflicts', [...target, ...safe], { criteria: ['beforeWrite'], submissionCheck: 'beforeWrite' }));
      yield* native(dispatch(d, 'external-conflict-dispatch', 'A'));
      const provider = winfsp(yield* snapshot(f, project('status', {}, 'external-conflict-winfsp')));
      sourceRoot = string(object(object(provider.views).conflicts).cwd);
      await arrived(d, 'control-after-all-drafts');
      writeFileSync(join(f.cwd, target[0]!), consumerValue);
      writeFileSync(join(f.cwd, target[1]!), consumerValue);
      writeFileSync(join(f.cwd, target[2]!), consumerValue);
      f.git('add', '--', target[2]!);
      writeFileSync(join(f.cwd, target[2]!), initial);
      beforeHandoff = f.gitState('all-external-conflict-inputs-before-publication');
      assert.equal(f.git('show', `:${target[2]}`), consumerValue, 'the index must actually disagree with HEAD and disk');
      assert.equal(f.git('show', `HEAD:${target[2]}`), initial);
      assertFiles(f, 'untracked-overlap-and-index-cancellation-before-publication', f.cwd, real);
      release.resolve();
      await finished(d, 'A');
      yield* native(wait('external-conflict-expert-terminal'));
      const final = yield* snapshot(f, board('external-conflict-final'));
      assert.equal(object(final.workspace).head, object(final.workspace).baselineId);
      const entries = yield* snapshot(f, board('no-publication-from-external-controls', { view: 'changes', groupId: 'conflicts', cursor: 0, limit: 50 }));
      assert(!rows(entries.items).some(item => item.kind === 'published'));
    },
    async *A() {
      for (const [i, path] of target.entries()) {
        if (i !== 1) yield* native(marked(read(path), `control-read-target-${i}`));
        yield* native(marked(write(path, team), `control-draft-target-${i}`));
        yield* native(marked(read(safe[i]!), `control-read-safe-${i}`));
        yield* native(marked(write(safe[i]!, team), i === 2 ? 'control-after-all-drafts' : `control-draft-safe-${i}`));
      }
      await release.promise;
      for (const [i, path] of target.entries()) {
        const report = yield* snapshot(f, handoff(`external-conflict-batch-${i}`, 'ready', { paths: [safe[i], path] }));
        assert.equal(report.state, 'aborted', JSON.stringify(report));
        assert.equal(report.disposition, 'blocked');
        assert.equal(report.code, ['EXTERNAL_CONFLICT', 'STALE', 'USER_LAYER_OVERLAP'][i], JSON.stringify(report));
        const disputes = rows(report.conflicts);
        assert(disputes.some(row => (row.paths as string[]).includes(path)), `Missing scoped conflict for ${path}: ${JSON.stringify(report)}`);
        assert(!existsSync(checkLog), 'A known impossible publication was checked before rejecting its user layers');
        assertFiles(f, `whole-conflicting-batch-${i}-left-original-untouched`, f.cwd, real);
        assertFiles(f, `retained-drafts-for-${i}`, sourceRoot, { [safe[i]!]: team, [path]: team });
        assert.deepEqual(f.gitState(`retained-git-layers-for-${i}`), beforeHandoff);
      }
      yield* run(handoff('conflicts-retain-drafts', 'blocked'));
    },
  });
  try { await rpc(d, prompt); }
  finally { release.resolve(); d.stop(); }
  assert.deepEqual(f.gitState('all-external-conflicts-after-launch'), beforeHandoff!);
  assertFiles(f, 'all-external-conflicts-final-original', f.cwd, real);
}
