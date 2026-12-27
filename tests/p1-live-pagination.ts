import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { call, json, read, rpc, shell, write, type Driver, type Fixture } from './p0-driver.ts';
import {
  arrived, assertFiles, board, dispatch, finished, group, handoff, launch, marked, native, object, project, prompt,
  publication, rejected, reportOnly, run, scripted, snapshot, string, unchangedGit, wait, workspaceProvider,
} from './p1-live-driver.ts';
import { observeViews } from './p1-live-sync.ts';
import { assertWireAccess } from './p1-live-wire.ts';
import { assertCommitted, commitWorktree, quote, worktreeTokens } from './p2-live-git.ts';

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
const local = 'local-only.txt', localBytes = 'operator addition after initial handoffs\n';
const privateNote = 'private-note.txt', note0 = 'baseline note\n', noteDraft = 'unsubmitted author note\n';
const passPages = [{ items: [1, 2], pageToken: '2' }, { items: [3, 4], pageToken: '4' }, { items: [5] }];
const failPages = [{ items: [1, 2], pageToken: '2' }, { items: [2, 3], pageToken: '3' }, { items: [3, 4], pageToken: '4' }];

function installPagination(f: Fixture) {
  const baseline = { [contract]: contract0, [query]: query0, [frontend]: client(false), [privateNote]: note0 };
  for (const [path, source] of Object.entries(baseline)) writeFileSync(join(f.cwd, path), source);
  f.git('config', 'core.autocrlf', 'false');
  f.git('add', '--', ...Object.keys(baseline));
  f.git('commit', '-qm', 'pagination fixture baseline');
}

function installCheck(f: Fixture) {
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
const row = { cwd: fs.realpathSync('.'), old, pages,
  local: fs.readFileSync(${JSON.stringify(local)}, 'utf8'), note: fs.readFileSync(${JSON.stringify(privateNote)}, 'utf8'),
  query: fs.readFileSync(${JSON.stringify(query)}, 'utf8') };
fs.appendFileSync(audit, JSON.stringify(row) + '\\n');
console.log('PAGINATION ' + JSON.stringify(row));
try {
  assert.deepEqual(old, {items:[1,2]});
  assert.deepEqual(pages, ${JSON.stringify(passPages)});
} catch { process.exitCode = 1; }
`);
  return { checker, command: [f.node, checker, log].map(quote).join(' '),
    runs: () => readFileSync(log, 'utf8').trim().split('\n').map(json) };
}

function independentTree(f: Fixture, parent: string) {
  const objects = join(f.dir, 'audit-objects');
  mkdirSync(objects, { recursive: true });
  const env = { ...f.env, GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(f.cwd, '.git', 'objects'), GIT_INDEX_FILE: join(f.dir, 'audit-index') };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: f.cwd, env, encoding: 'utf8', timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('read-tree', parent);
  git('add', '--', ...paths, local);
  const tree = git('write-tree');
  assert.deepEqual(git('diff-tree', '--no-commit-id', '--name-only', '-r', parent, tree).split('\n').sort(), [...paths, local].sort());
  f.evidence.snapshot('git', { label: 'pagination-independent-tree', parent, tree });
  return tree;
}

export async function pagination(f: Fixture) {
  installPagination(f);
  const { checker, command, runs } = installCheck(f);
  const coordinatorName = 'PaginationDelivery';
  const message = 'Implement pageToken pagination';
  const initial = f.gitState('pagination-start');
  const parent = string(initial.head);
  const expected = (version: string) => ({ [contract]: contract1, [query]: version, [frontend]: client(true), [local]: localBytes });
  const checkRun = (index: number, good: boolean, tree: string) => {
    const all = runs();
    assert.equal(all.length, index + 1);
    const observed = all[index]!;
    assert.equal(observed.cwd, f.cwd);
    assert.deepEqual(observed.old, { items: [1, 2] });
    assert.deepEqual(observed.pages, good ? passPages : failPages);
    assert.equal(observed.query, good ? queryFixed : queryBad);
    assert.equal(observed.note, note0);
    assert.equal(observed.local, localBytes);
    f.evidence.note('exact-pagination-node-observation', { ...observed, tree, parent });
    return observed;
  };
  const ready = Promise.withResolvers<string>();
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(launch(coordinatorName, 'Implement pagination, check the exact real tree and commit it locally.'));
      await finished(d, 'Coordinator');
      yield* native(wait('pagination-coordinator-exit'));
      const end = yield* snapshot(f, board('main-verified-pagination'));
      assert.equal(object(end.reportedGit).commit, f.git('rev-parse', 'HEAD').trim());
      assert.deepEqual(end.tickets, []);
    },
    async *Coordinator() {
      yield* run(project('create', { text: prompt, source: 'startup', constraints: ['Keep old requests compatible.'] }));
      yield* run(group('backend', { memberNames: ['ImplementPageTokenQuery', 'RepairPageTokenOffset', 'InspectPageTokenInputs'] }));
      yield* run(group('frontend', { memberNames: ['WirePageTokenClient'] }));
      yield* native(dispatch('dispatch-pagination-authors', [
        { actor: 'A', name: 'ImplementPageTokenQuery', task: 'Publish the contract before finishing the query.' },
        { actor: 'B', name: 'WirePageTokenClient', task: 'Use the published contract to wire the client.' },
      ], 'Keep old requests compatible while adding pageToken.'));
      await arrived(d, 'pagination-contract');
      await arrived(d, 'pagination-client-admitted');
      const views = object(workspaceProvider(f, 'pagination-provider').views);
      ready.resolve(string(object(views.frontend).cwd));
      await finished(d, 'A');
      await finished(d, 'B');
      yield* native(wait('initial-pagination-jobs-terminal'));
      writeFileSync(join(f.cwd, local), localBytes);
      assertFiles(f, 'bad-query-landed-but-private-note-did-not', f.cwd, { ...expected(queryBad), [privateNote]: note0 });
      const badTree = independentTree(f, parent);
      const beforeFailure = f.gitState('pagination-before-failed-exact-check');
      rejected(yield marked(shell(command), 'pagination-exact-check-fails'), /PAGINATION|exit code/i);
      checkRun(0, false, badTree);
      unchangedGit(f, 'failed-exact-check-did-not-commit', beforeFailure);
      yield* native(dispatch('dispatch-repair-and-inspection', [
        { actor: 'R', name: 'RepairPageTokenOffset', task: 'Fix the duplicated row on the next page.' },
        { actor: 'I', name: 'InspectPageTokenInputs', task: 'Report the actual current client input.' },
      ]));
      await finished(d, 'R');
      await finished(d, 'I');
      yield* native(wait('repaired-pagination-jobs-terminal'));
      const tree = independentTree(f, parent);
      assert.notEqual(tree, badTree);
      const inspected = [...paths, local, privateNote];
      const tokens = worktreeTokens(f, 'files-before-pagination-check', inspected);
      assert.match(yield* native(marked(shell(command), 'pagination-exact-check-passes')), /PAGINATION/);
      assert.equal(independentTree(f, parent), tree, 'Checked inputs drifted before native Git commit');
      const checked = checkRun(1, true, tree);
      const delivery = yield* commitWorktree(message, 'commit-exact-pagination');
      const actual = assertCommitted(f, delivery, initial, tree, message, expected(queryFixed), []);
      assert.equal(actual.staged, '');
      assert.equal(actual.unstaged, '');
      assert.deepEqual(worktreeTokens(f, 'files-after-pagination-commit', inspected), tokens);
      const replay = join(f.dir, 'actual-git-tree');
      mkdirSync(join(replay, 'src'), { recursive: true });
      for (const path of inspected) writeFileSync(join(replay, path), f.git('show', `${tree}:${path}`));
      const audit = join(f.evidence.dir, 'pagination-git-replay.jsonl');
      f.execute(f.node, [checker, audit], replay);
      const exported = json(readFileSync(audit, 'utf8'));
      for (const key of ['old', 'pages', 'query', 'local', 'note']) assert.deepEqual(exported[key], checked[key]);
      yield* snapshot(f, call('supervise', { action: 'report', summary: 'Verified pagination in the committed tree.',
        evidence: ['Legacy and token-pagination assertions passed on the corrected final tree.'], next: 'Continue with the verified commit.',
        git: { state: 'committed', commit: delivery.commit } }, 'pagination-git-report'));
      yield* snapshot(f, project('complete', { revision: 1 }));
    },
    async *A() {
      yield* native(read(contract));
      yield* native(write(contract, contract1));
      yield* native(read(query));
      yield* native(write(query, queryBad));
      publication(yield* snapshot(f, handoff('pagination-contract', 'ready', { paths: [contract] })), [contract]);
      await arrived(d, 'pagination-client');
      yield* native(read(privateNote));
      yield* native(write(privateNote, noteDraft));
      publication(yield* snapshot(f, handoff('pagination-query-bad', 'submit', { paths: [query] })), [query], true);
    },
    async *B() {
      await arrived(d, 'pagination-contract');
      yield* native(marked(read(frontend), 'pagination-client-admitted'));
      const root = await ready.promise;
      await observeViews(f, 'client-sees-landed-contract-but-not-private-query', [root, f.cwd], { [contract]: contract1, [query]: query0 });
      assert.match(yield* native(marked(read(contract), 'client-reads-real-mount')), /Number\(pageToken\)/);
      yield* native(write(frontend, client(true)));
      publication(yield* snapshot(f, handoff('pagination-client', 'submit', { paths: [frontend] })), [frontend], true);
    },
    async *R() {
      assert.match(yield* native(read(query)), /start = offset\(request\) - /);
      yield* native(write(query, queryFixed));
      publication(yield* snapshot(f, handoff('pagination-query-repaired', 'submit', { paths: [query] })), [query], true);
    },
    async *I() {
      assert.match(yield* native(marked(read(frontend), 'inspect-ordinary-workspace')), /useToken/);
      reportOnly(yield* snapshot(f, handoff('ordinary-pagination-inspection', 'submit')));
    },
  }, turn => { if (turn.index === 0) assertWireAccess(f, turn); });
  try { await rpc(d, prompt); }
  finally { ready.resolve(f.cwd); d.stop(); }
  assertFiles(f, 'after-pagination-delivery', f.cwd, { ...expected(queryFixed), [privateNote]: note0 });
}
