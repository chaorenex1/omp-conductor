import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { call, json, read, rootIdentity, rpc, write, type Driver, type Fixture, type Json } from './p0-driver.ts';
import {
  arrived, assertFiles, board, branches, dispatch, duty, finished, group, handoff, ids, marked, native, object, project, prompt,
  payload, publication, rejected, result, rows, run, scripted, sessionEnd, snapshot, string, ticket, unchangedGit, wait, winfsp,
  workspaceProvider,
} from './p1-live-driver.ts';
import { assertWireAccess, reviewAssignment, type ReviewAssignment } from './p1-live-wire.ts';
import { assertCommitted, worktreeTokens } from './p2-live-git.ts';

function renameAttempt(d: Driver, overview: Json, actor: string, name: string) {
  const current = duty(overview, ids(d, actor)[0]!);
  const spec = object(d.need(`ticket-${actor}`).args.spec);
  return call('ticket', { action: 'revise', id: current.id, version: current.version, spec: { ...spec, name } }, `rename-${actor}`);
}

const contract = 'src/page-contract.cjs', query = 'src/page-query.cjs', frontend = 'src/page-client.cjs';
const contract0 = 'exports.offset = ({ offset }) => offset ?? 0;\n';
const contract1 = 'exports.offset = ({ offset, pageToken }) => pageToken === undefined ? (offset ?? 0) : Number(pageToken);\n';
const query0 = `const {offset} = require('./page-contract.cjs');
const values = [1,2,3,4,5];
exports.list = request => ({ items: values.slice(offset(request), offset(request) + 2) });
`;
const queryBad = `const {offset} = require('./page-contract.cjs');
const values = [1,2,3,4,5];
exports.list = request => {
  const start = offset(request) - (request.pageToken === undefined ? 0 : 1);
  const end = start + 2;
  return { items: values.slice(start, end), ...(request.useToken && end < values.length ? { pageToken: String(end) } : {}) };
};
`;
const queryFixed = queryBad.replace('offset(request) - (request.pageToken === undefined ? 0 : 1)', 'offset(request)');
const client = (wireToken: boolean) => `const {list} = require('./page-query.cjs');
exports.request = (isNew, pageToken) => list(${wireToken ? 'isNew ? { useToken: true, pageToken } : ' : ''}{ offset: 0 });
`;
const paths = [contract, query, frontend];
const check = 'pagination';
const criterion = 'Old requests stay compatible and pageToken traverses without duplicates';
const localOnly = 'local-only.txt';
const passPages = [{ items: [1, 2], pageToken: '2' }, { items: [3, 4], pageToken: '4' }, { items: [5] }];
const failPages = [{ items: [1, 2], pageToken: '2' }, { items: [2, 3], pageToken: '3' }, { items: [3, 4], pageToken: '4' }];

function installPagination(f: Fixture) {
  for (const [path, source] of [[contract, contract0], [query, query0], [frontend, client(false)]] as const) {
    writeFileSync(join(f.cwd, path), source);
  }
  f.git('config', 'core.autocrlf', 'false');
  f.git('add', '--', ...paths);
  f.git('commit', '-qm', 'pagination fixture baseline');
  const checker = join(f.dir, 'pagination.cjs');
  const log = join(f.evidence.dir, 'pagination-runs.jsonl');
  writeFileSync(checker, `const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const [audit] = process.argv.slice(2);
const request = require(path.resolve(${JSON.stringify(frontend)})).request;
const old = request(false);
const pages = [request(true)];
for (let i = 1; i < 3 && pages.at(-1).pageToken !== undefined; i++) pages.push(request(true, pages.at(-1).pageToken));
let denied = null;
try { fs.closeSync(fs.openSync(${JSON.stringify(query)}, 'r+')); } catch (e) { denied = e.code; }
const row = { cwd: fs.realpathSync('.'), old, pages, denied, userCopy: fs.existsSync(${JSON.stringify(localOnly)}),
  query: fs.readFileSync(${JSON.stringify(query)}, 'utf8') };
fs.appendFileSync(audit, JSON.stringify(row) + '\\n');
console.log('P1_PAGINATION ' + JSON.stringify(row));
try {
  assert.deepEqual(old, {items:[1,2]});
  assert.deepEqual(pages, ${JSON.stringify(passPages)});
} catch { process.exitCode = 1; }
`);
  f.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ pagination: [f.node, checker, log],
    units: [f.node, '-e', `const assert = require('node:assert/strict');
assert.deepEqual(require('./${frontend}').request(false), {items:[1,2]});
assert.equal(typeof require('./${contract}').offset, 'function');`] });
  return { checker, runs: () => readFileSync(log, 'utf8').trim().split('\n').map(json) };
}

function independentTree(f: Fixture, parent: string, evidenceLabel: string) {
  // Read HEAD objects through a Git alternate; the probe writes its own objects and index, never the user's.
  const objects = join(f.dir, 'audit-objects');
  mkdirSync(objects, { recursive: true });
  const env = { ...f.env, GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(f.cwd, '.git', 'objects'), GIT_INDEX_FILE: join(f.dir, 'audit-index') };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: f.cwd, env, encoding: 'utf8', timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('read-tree', parent);
  git('add', '--', ...paths);
  const tree = git('write-tree');
  const treeFiles = git('ls-tree', '-r', '--name-only', tree).split('\n');
  assert.deepEqual(git('diff-tree', '--no-commit-id', '--name-only', '-r', parent, tree).split('\n').sort(), [...paths].sort());
  assert(!treeFiles.includes(localOnly));
  f.evidence.snapshot('git', { label: evidenceLabel, parent, tree, treeFiles });
  return tree;
}

// T-A82 / T-A118: verify, deliver and replay requests against the real Git tree.
export async function pagination(f: Fixture) {
  const { checker, runs } = installPagination(f);
  const message = 'Implement pageToken pagination';
  const initial = f.gitState('pagination-start');
  assert.equal(initial.unstaged, '');
  const parent = string(initial.head);
  const expected = (version: string, connected = true) => ({ [contract]: contract1, [query]: version, [frontend]: client(connected) });
  const checkRun = (label: string, data: Json, count: number, good: boolean, tree: string, snapshotId: string) => {
    assert.equal(data.exitCode, good ? 0 : 1);
    assert.equal(data.tree, tree);
    assert.equal(data.snapshotId, snapshotId);
    const all = runs();
    assert.equal(all.length, count);
    const observed = all.at(-1)!;
    f.evidence.note('pagination-node-observation', { label, ...observed, tree, parent, snapshotId });
    assert.deepEqual(observed.old, { items: [1, 2] });
    assert.deepEqual(observed.pages, good ? passPages : failPages);
    assert.equal(observed.query, good ? queryFixed : queryBad);
    assert.equal(observed.userCopy, false);
    assert.notEqual(observed.cwd, f.cwd);
    assert.match(string(observed.denied), /EACCES|EPERM|EROFS/i);
    assertFiles(f, label, string(observed.cwd), { ...expected(good ? queryFixed : queryBad), [localOnly]: null });
    return { checkEvidence: string(data.evidenceRef), root: rootIdentity(string(observed.cwd)) };
  };
  let originalDuringFreeze: Json;
  let admittedReview: ReviewAssignment;
  const coordinatorName = 'PaginationDelivery';
  const initialReviewer = 'VerifyPageTokenTraversal';
  const finalReviewer = 'VerifyRepairedTraversal';
  const repairExpert = 'RepairPageTokenOffset';
  const finishRequest = (d: Driver, label: string) => project('finish', { message,
    reviewTicketId: ids(d, 'V')[0], reviewChecks: [{ criterion, check }] }, label);
  const submitGroup = (id: string, plan: Json, label: string) => call('group', { action: 'submit', groupId: id,
    planRev: branches(plan, id).planRev }, label);
  async function* settledPlan(label: string) {
    for (let i = 0; i < 12; i++) {
      const plan = yield* run(board(`${label}-${i}`));
      const main = object(plan.workspace).head;
      const branchReady = rows(plan.groups).every(group => group.syncedRev === main);
      const working = rows(object(plan.groupProgress).groups).some(group => rows(group.blockers).some(blocker =>
        blocker.wakeOn === 'group checkpoint settled'));
      if (branchReady && !working) {
        f.evidence.snapshot('board', { label, ...plan });
        return plan;
      }
      await delay(75);
    }
    throw Error(`Provider checkpoints did not settle for ${label}`);
  }
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { name: coordinatorName, goal: 'Verify and deliver pageToken pagination to the real local branch.' }, 'launch'));
      await finished(d, 'Coordinator');
      const end = yield* snapshot(f, board('main-verified-candidate'));
      assert.equal(object(end.freeze).state, 'verified');
      assert.equal(end.closed, true);
    },
    async *Coordinator() {
      yield* run(project('prepare'));
      yield* run(project('revise', { revision: 0, goal: { text: 'Pagination!', conditions: [
        { id: 'Backend', text: 'Keep old requests compatible' }, { id: 'Client', text: 'Wire pageToken requests' },
      ] } }));
      yield* run(group('backend', { covers: ['Backend'] }));
      yield* run(group('frontend', { covers: ['Client'] }));
      yield* run(ticket('A', 'BuildPageTokenQuery', 'backend', [contract, query], { criteria: ['units'], covers: ['Backend'], submissionCheck: 'units' }));
      yield* run(ticket('B', 'WirePageTokenClient', 'frontend', [frontend], { criteria: ['units'], covers: ['Client'], submissionCheck: 'units' }));
      yield* run(ticket('V', initialReviewer, 'backend', [], { access: 'inspect', awaitSnapshot: true, required: false, criteria: [criterion] }));
      yield* native(dispatch(d, 'dispatch-publishers', 'A', 'B'));
      workspaceProvider(yield* snapshot(f, project('status', {}, 'pagination-provider')));
      await finished(d, 'A');
      await finished(d, 'B');
      yield* native(wait('initial-producers-terminal'));
      const prior = yield* settledPlan('initial-production');
      assert.equal((yield* snapshot(f, submitGroup('backend', prior, 'backend-first-complete'))).state, 'done');
      assert.equal((yield* snapshot(f, submitGroup('frontend', prior, 'frontend-no-independent-review'))).state, 'done');
      // A local file exists in the original worktree, but cannot get into the candidate.
      writeFileSync(join(f.cwd, localOnly), 'not a candidate input\n');
      originalDuringFreeze = unchangedGit(f, 'pagination-before-review', { ...initial, untracked: [localOnly] });
      assertFiles(f, 'real-composition-before-review', f.cwd, expected(queryBad));
      const freeze1 = yield* snapshot(f, finishRequest(d, 'pin-first-candidate'));
      assert.equal(freeze1.state, 'verifying', JSON.stringify(freeze1));
      const firstBinding = object(freeze1.binding);
      assert.equal(firstBinding.parent, parent);
      const badTree = independentTree(f, parent, 'negative-tree-independent');
      assert.equal(firstBinding.tree, badTree);
      const firstReview = await arrived(d, 'V-reject');
      assert.equal(object(object(payload(firstReview).review).result).outcome, 'reject');
      const initialA = publication(result(d, 'I-first-submit'), [query], true);
      assertFiles(f, 'failed-review-does-not-roll-back', f.cwd, expected(queryBad));
      assert.equal(result(d, 'V-reject').reviewState, 'blocked');
      unchangedGit(f, 'negative-candidate-no-commit', originalDuringFreeze);
      // The same ticket must refill only after an explicit revision gives it a new native name.
      const failed = yield* snapshot(f, board('failed-candidate-awaits-repair-name'));
      assert(!(failed.ready as string[]).includes(ids(d, 'A')[0]!));
      assert.equal(d.get('A-rework-admission'), undefined);
      yield* run(renameAttempt(d, failed, 'A', repairExpert));
      await arrived(d, 'A-rework-admission');
      const retry = yield* snapshot(f, board('affected-production-retry', { groupId: 'backend' }));
      const producer = duty(retry, ids(d, 'A')[0]!);
      assert.equal(object(producer.active).member, repairExpert);
      assert.notEqual(string(object(producer.active).attemptId), initialA.attemptId);
      assert(rows(producer.history).some(entry => entry.attemptId === initialA.attemptId && entry.member === 'BuildPageTokenQuery'));
      await arrived(d, 'I-corrected-submit');
      await finished(d, 'A');
      await finished(d, 'V');
      yield* native(wait('rework-terminal'));
      const reviewFailed = yield* run(board('repaired-candidate-awaits-review-name'));
      d.reopen('V');
      yield* run(renameAttempt(d, reviewFailed, 'V', finalReviewer));
      const repaired = yield* settledPlan('production-repaired');
      assert.equal((yield* snapshot(f, submitGroup('backend', repaired, 'backend-repair-complete'))).state, 'done');
      assertFiles(f, 'real-corrected-result', f.cwd, expected(queryFixed));
      const freeze2 = yield* snapshot(f, finishRequest(d, 'pin-repaired-candidate'));
      assert.equal(freeze2.state, 'verifying', JSON.stringify(freeze2));
      const finalBinding = object(freeze2.binding);
      assert.equal(finalBinding.parent, parent);
      assert.notEqual(finalBinding.tree, badTree);
      assert.notEqual(object(freeze2.review).snapshotId, object(freeze1.review).snapshotId);
      assert.equal(finalBinding.tree, independentTree(f, parent, 'repaired-tree-independent'));
      await arrived(d, 'V-pass');
      await finished(d, 'V');
      yield* native(wait('candidate-verifier-terminal'));
      const tokens = worktreeTokens(f, 'before-pagination-delivery', [...paths, localOnly]);
      const closed = yield* snapshot(f, finishRequest(d, 'deliver-verified-pagination'));
      const verified = object(closed.freeze);
      assert.equal(verified.state, 'verified', JSON.stringify(closed));
      assert.equal(object(verified.binding).tree, finalBinding.tree);
      assert.equal(object(verified.binding).parent, parent);
      assert.equal(object(object(verified.review).result).outcome, 'pass');
      assert.deepEqual([...(verified.paths as string[])].sort(), [...paths].sort());
      assert.deepEqual(verified.untrackedPaths, [localOnly]);
      const tree = string(finalBinding.tree);
      const actual = assertCommitted(f, closed, originalDuringFreeze, tree, message, expected(queryFixed));
      assert.equal(actual.staged, '');
      assert.equal(actual.unstaged, '');
      assert.deepEqual(worktreeTokens(f, 'after-pagination-delivery', [...paths, localOnly]), tokens);
      // Re-run the identical request against blobs exported from the actual verified Git tree.
      const root = join(f.dir, 'actual-git-tree');
      mkdirSync(join(root, 'src'), { recursive: true });
      for (const path of paths) writeFileSync(join(root, path), f.git('show', `${tree}:${path}`));
      const audit = join(f.evidence.dir, 'pagination-git-replay.jsonl');
      f.execute(f.node, [checker, audit], root);
      const replay = json(readFileSync(audit, 'utf8'));
      const checked = runs().at(-1)!;
      assert.deepEqual(replay.old, checked.old);
      assert.deepEqual(replay.pages, checked.pages);
      assert.equal(replay.query, checked.query);
      assert.equal(replay.userCopy, false);
      f.evidence.note('pagination-actual-git-tree-replay', { ...replay, parent, tree, commit: closed.commit,
        snapshotId: object(verified.review).snapshotId });
    },
    async *A() {
      yield* native(marked(read(contract), 'contract-read'));
      yield* native(marked(write(contract, contract1), 'K-draft'));
      yield* native(marked(read(query), 'query-read'));
      yield* native(marked(write(query, queryBad), 'I-draft'));
      const pinned = yield* snapshot(f, board('producer-view', { groupId: 'backend' }));
      const mount = string(branches(pinned, 'backend').cwd);
      assertFiles(f, 'K-and-I-mounted', mount, expected(queryBad, false));
      assertFiles(f, 'real-before-K', f.cwd, { [contract]: contract0, [query]: query0, [frontend]: client(false) });
      publication(yield* snapshot(f, handoff('K-only', 'ready', { paths: [contract] })), [contract]);
      assertFiles(f, 'K-without-I-in-original', f.cwd, expected(query0, false));
      assertFiles(f, 'I-still-a-draft', mount, { [query]: queryBad });
      await arrived(d, 'client-submit');
      publication(yield* snapshot(f, handoff('I-first-submit', 'submit', { paths: [query] })), [query], true);
      yield sessionEnd;
      yield* snapshot(f, board('A-rework-admission', { groupId: 'backend' }));
      await arrived(d, 'affected-production-retry');
      assert.match(yield* native(marked(read(query), 'read-bad-on-new-attempt')), /start = offset\(request\) - /);
      yield* native(marked(write(query, queryFixed), 'corrected-query'));
      publication(yield* snapshot(f, handoff('I-corrected-submit', 'submit', { paths: [query] })), [query], true);
    },
    async *B() {
      const target = payload(await arrived(d, 'K-only')).publishedRev;
      // Reading during the native switch must fail closed. Wait for the public
      // synced revision before asserting a stable native read of the new K.
      let synced = false;
      for (let i = 0; i < 12 && !synced; i++) {
        const current = yield* run(board(`client-await-K-checkpoint-${i}`, { groupId: 'frontend' }));
        synced = branches(current, 'frontend').syncedRev === target;
        if (synced) f.evidence.snapshot('board', { label: 'client-K-confirmed-synced', ...current });
        else await delay(75);
      }
      assert(synced, 'Consumer did not acquire just-published K');
      assert.match(yield* native(marked(read(contract), 'client-reads-synced-K')), /Number\(pageToken\)/);
      assert.match(yield* native(marked(read(query), 'client-cannot-see-I-draft')), /slice\(offset\(request\), offset\(request\) \+ 2\)/);
      assert.match(yield* native(marked(read(frontend), 'client-read')), /exports.request/);
      yield* native(marked(write(frontend, client(true)), 'client-draft'));
      publication(yield* snapshot(f, handoff('client-submit', 'submit', { paths: [frontend] })), [frontend], true);
    },
    async *V() {
      const f1 = await arrived(d, 'pin-first-candidate');
      const first = payload(f1);
      const firstAdmission = admittedReview;
      assert.equal(firstAdmission.name, initialReviewer);
      assert.equal(firstAdmission.member, `${coordinatorName}.${initialReviewer}`);
      assert.equal(firstAdmission.snapshotId, object(first.review).snapshotId);
      assert.equal(firstAdmission.tree, object(first.binding).tree);
      rejected(yield marked(write(query, queryFixed), 'V-production-write-denied'), /inspect|read.only|authoriz|write/i);
      rejected(yield call('review_check', { check: 'not-assigned' }, 'V-unassigned-check-denied'), /configured|check|pinned/i);
      const bad = yield* run(call('review_check', { check: firstAdmission.check }, 'V-bad-real-node'));
      const badRun = checkRun('immutable-negative-check', bad, 1, false, string(object(first.binding).tree), string(object(first.review).snapshotId));
      await finished(d, 'A');
      d.reopen('A');
      const verdict = (good: boolean, ref: string) => call('handoff', { outcome: good ? 'pass' : 'reject',
        summary: good ? 'Page tokens traverse the expected data once.' : 'Composition returns duplicate item 2.',
        opKey: good ? 'pass-composition' : 'reject-composition', results: [{ criterion, expected: 'exit:0', observed: good ? 'exit:0' : 'exit:1',
          evidence: [ref], ...(!good ? { producerTicketIds: firstAdmission.owners } : {}) }] }, good ? 'V-pass' : 'V-reject');
      yield* snapshot(f, verdict(false, badRun.checkEvidence));
      yield sessionEnd;
      const f2 = await arrived(d, 'pin-repaired-candidate');
      const second = payload(f2);
      assert.equal(admittedReview.name, finalReviewer);
      assert.equal(admittedReview.member, `${coordinatorName}.${finalReviewer}`);
      assert.equal(admittedReview.snapshotId, object(second.review).snapshotId);
      assert.equal(admittedReview.tree, object(second.binding).tree);
      const good = yield* run(call('review_check', { check: admittedReview.check }, 'V-good-real-node'));
      const goodRun = checkRun('immutable-positive-check', good, 2, true, string(object(second.binding).tree), string(object(second.review).snapshotId));
      assert.notDeepEqual(goodRun.root, badRun.root);
      const stale = verdict(true, badRun.checkEvidence);
      rejected(yield call('handoff', { ...stale.args, opKey: 'invalid-historical-proof' }, 'V-stale-proof-denied'), /must match|recorded check|evidence/i);
      yield* snapshot(f, verdict(true, goodRun.checkEvidence));
    },
  }, turn => {
    if (turn.index === 0) assertWireAccess(f, turn, coordinatorName);
    if (turn.actor === 'V') {
      if (!admittedReview) f.evidence.note('review-first-wire-message', { text: turn.text });
      const received = reviewAssignment(turn, criterion, check);
      if (admittedReview?.snapshotId !== received.snapshotId) f.evidence.note('review-repair-scope-received', { ...received });
      admittedReview = received;
    }
  });
  try { await rpc(d, prompt); }
  finally { d.stop(); }
  assertFiles(f, 'original-after-freeze', f.cwd, { ...expected(queryFixed), [localOnly]: 'not a candidate input\n' });
}

// T-A82 dependency leg: withdraw the named contract without rolling the disk back,
// then consume its replacement through a newly authorized dependent attempt.
export async function paginationWithdrawal(f: Fixture) {
  installPagination(f);
  const gitBefore = f.gitState('generations-initial-git');
  const k1 = contract1.replaceAll('pageToken', 'cursor');
  const c1 = client(true).replaceAll('pageToken', 'cursor');
  const replace = Promise.withResolvers<void>();
  let firstConsumer = '';
  const groupAction = (action: string, label: string, details: Json) => call('group', { action, ...details }, label);
  const approval = (generation: number) => ({ groupId: 'frontend', providerTicketId: ids(d, 'A')[0], output: 'K', generation });
  const stage = (plan: Json, output: string, generation: number) => object(rows(object(plan.groupProgress).stages)
    .find(item => item.output === output && item.generation === generation));
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { name: 'ReplaceCursorContract', goal: 'Retire the cursor contract and observe the actual dependent pageToken generation.' }, 'launch'));
      await finished(d, 'Coordinator');
    },
    async *Coordinator() {
      yield* run(project('prepare'));
      yield* run(group('backend'));
      yield* run(group('frontend'));
      yield* run(ticket('A', 'PublishPaginationContract', 'backend', [contract, query], { criteria: ['units'], submissionCheck: 'units',
        outputs: [{ name: 'K', paths: [contract], allowedGroups: ['frontend'] }] }));
      yield* run(ticket('B', 'BuildCursorClient', 'frontend', [frontend], { criteria: ['units'], submissionCheck: 'units',
        inputs: [{ ticketId: ids(d, 'A')[0], output: 'K' }], outputs: [{ name: 'Client', paths: [frontend] }] }));
      const before = yield* snapshot(f, board('client-waits-for-first-K', { groupId: 'frontend' }));
      assert(!(before.ready as string[]).includes(ids(d, 'B')[0]!));
      yield* native(dispatch(d, 'dispatch-K-and-refill', 'A'));
      winfsp(yield* snapshot(f, project('status', {}, 'generation-winfsp')));
      await finished(d, 'B');
      const first = yield* snapshot(f, board('K1-and-Client1-published'));
      const firstK = stage(first, 'K', 1);
      const firstClient = stage(first, 'Client', 1);
      assert.equal(firstK.mainRev, result(d, 'K-generation-1').publishedRev);
      assert.deepEqual(firstClient.inputs, [{ ticketId: ids(d, 'A')[0], output: 'K', generation: 1 }]);
      firstConsumer = string(firstClient.attemptId);
      assert(rows(object(first.groupProgress).consumption).some(item => item.generation === 1 && item.consumerAttemptId === firstConsumer));
      assertFiles(f, 'K1-and-client-physical-without-I', f.cwd, { [contract]: k1, [frontend]: c1, [query]: query0 });
      const why = 'Replace the cursor contract with pageToken; K1 consumption is obsolete.';
      const withdrawn = yield* snapshot(f, groupAction('withdraw', 'withdraw-K1', { providerTicketId: firstK.ticketId,
        output: 'K', generation: firstK.generation, reason: why }));
      assert.equal(object(object(withdrawn.output).superseded).reason, why);
      const invalidated = yield* snapshot(f, board('K1-dependency-invalidated'));
      assert.equal(object(stage(invalidated, 'K', 1).superseded).reason, why);
      assert.match(string(object(stage(invalidated, 'Client', 1).superseded).reason), /input|condition/i);
      const invalidDuty = duty(invalidated, ids(d, 'B')[0]!);
      assert.notEqual(invalidDuty.status, 'done');
      assert(!(invalidated.ready as string[]).includes(ids(d, 'B')[0]!));
      assert(rows(invalidated.blockers).some(row => row.id === invalidDuty.id));
      const events = yield* snapshot(f, board('frontend-durable-outdated-notices', { groupId: 'frontend', view: 'inputs', cursor: 0 }));
      assert(rows(events.items).some(row => row.kind === 'outdated' && String(row.summary).includes('/K@1')));
      rejected(yield groupAction('consume', 'coordinator-cannot-consume-withdrawn-K', approval(1)), /current.*synchronized.*generation/i);
      assertFiles(f, 'withdrawal-does-not-revert-original', f.cwd, { [contract]: k1, [frontend]: c1, [query]: query0 });
      assert.equal(object(invalidated.workspace).head, object(first.workspace).head);
      d.reopen('B');
      yield* run(renameAttempt(d, invalidated, 'B', 'MigratePageTokenClient'));
      replace.resolve();
      await finished(d, 'B');
      await finished(d, 'A');
      yield* native(wait('replacement-duties-ended'));
      const end = yield* snapshot(f, board('K2-and-Client2-published'));
      const secondClient = stage(end, 'Client', 2);
      assert.equal(stage(end, 'K', 2).mainRev, result(d, 'K-generation-2').publishedRev);
      assert.deepEqual(secondClient.inputs, [{ ticketId: ids(d, 'A')[0], output: 'K', generation: 2 }]);
      assert.notEqual(secondClient.attemptId, firstConsumer);
      const consumerId = ids(d, 'B')[0]!;
      const consumer = duty(yield* snapshot(f, board('client-attribution-after-replacement', { id: consumerId })), consumerId);
      assert(rows(consumer.history).some(entry => entry.member === 'BuildCursorClient' && entry.attemptId === firstConsumer));
      assert(rows(consumer.history).some(entry => entry.member === 'MigratePageTokenClient' && entry.attemptId === secondClient.attemptId));
      const consumed = rows(object(end.groupProgress).consumption).filter(item => item.output === 'K');
      assert(consumed.some(item => item.generation === 1 && item.consumerAttemptId === firstConsumer));
      assert(consumed.some(item => item.generation === 2 && item.consumerAttemptId === secondClient.attemptId));
    },
    async *A() {
      yield* native(marked(read(contract), 'A-read-generation-base'));
      yield* native(marked(write(contract, k1), 'A-stage-cursor-K'));
      yield* native(marked(read(query), 'A-read-I-base'));
      yield* native(marked(write(query, queryFixed), 'A-stage-I-separately'));
      publication(yield* snapshot(f, handoff('K-generation-1', 'ready', { paths: [contract], outputs: ['K'] })), [contract]);
      await replace.promise;
      yield* native(marked(read(contract), 'A-read-old-K-after-withdrawal'));
      yield* native(marked(write(contract, contract1), 'A-stage-pageToken-K'));
      publication(yield* snapshot(f, handoff('K-generation-2', 'ready', { paths: [contract], outputs: ['K'] })), [contract]);
      await arrived(d, 'client-generation-2');
      publication(yield* snapshot(f, handoff('I-published-separately-from-K-generations', 'submit', { paths: [query] })), [query], true);
    },
    async *B() {
      const consume = (generation: number) => groupAction('consume', `expert-consumes-K${generation}`, approval(generation));
      const oldK = yield* native(marked(read(contract), 'expert-reads-actual-K1'));
      assert.match(oldK, /Number\(cursor\)/);
      rejected(yield groupAction('withdraw', 'expert-withdraw-denied', { providerTicketId: ids(d, 'A')[0], output: 'K',
        generation: 1, reason: 'Experts cannot withdraw a stage.' }), /only.*coordinator/i);
      const consumed1 = yield* snapshot(f, consume(1));
      assert.equal(object(consumed1.input).generation, 1);
      yield* native(marked(read(frontend), 'B-reads-initial-client'));
      yield* native(marked(write(frontend, c1), 'client-cursor-draft'));
      publication(yield* snapshot(f, handoff('client-generation-1', 'submit', { paths: [frontend], outputs: ['Client'] })), [frontend], true);
      yield sessionEnd;
      assert.match(yield* native(marked(read(contract), 'expert-reads-actual-K2')), /Number\(pageToken\)/);
      rejected(yield marked(consume(1), 'new-expert-cannot-consume-K1'), /current.*synchronized.*generation/i);
      const consumed2 = yield* snapshot(f, consume(2));
      assert.equal(object(consumed2.input).generation, 2);
      assert.notEqual(object(consumed2.input).consumerAttemptId, object(consumed1.input).consumerAttemptId);
      yield* native(marked(read(frontend), 'B-reads-old-client-on-new-attempt'));
      yield* native(marked(write(frontend, client(true)), 'client-pageToken-draft'));
      publication(yield* snapshot(f, handoff('client-generation-2', 'submit', { paths: [frontend], outputs: ['Client'] })), [frontend], true);
    },
  });
  try { await rpc(d, prompt); }
  finally { replace.resolve(); d.stop(); }
  assertFiles(f, 'replace-K-and-deliver-I-original', f.cwd, { [contract]: contract1, [frontend]: client(true), [query]: queryFixed });
  unchangedGit(f, 'replace-K-keeps-Git-layers', gitBefore);
}
