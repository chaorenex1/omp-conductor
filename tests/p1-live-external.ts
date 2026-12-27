import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { call, read, rpc, write, type Driver, type Fixture } from './p0-driver.ts';
import {
  arrived, assertFiles, board, dispatch, finished, group, handoff, launch, marked, native, object, project, prompt, publication,
  reportOnly, run, scripted, snapshot, string, wait, workspaceProvider,
} from './p1-live-driver.ts';
import { observeViews } from './p1-live-sync.ts';
import { assertNoNetWorktreeChanges, commitWorktree } from './p2-live-git.ts';

const changes = [
  { path: 'src/disjoint.txt', base: 'a=1; b=2; c=3\nnext=0\n', team: 'a=4; b=2; c=6\nnext=1\n',
    user: '前置行\na=1; b=5; c=3\nnext=0\n', merged: '前置行\na=4; b=5; c=6\nnext=1\n' },
  { path: 'src/overlap.txt', base: 'a=1; b=2; c=3\nnext=0\n', team: 'a=4; b=2; c=6\nnext=0\n',
    user: 'a=1; b=5; c=7\nnext=1\n', merged: 'a=4; b=5; c=7\nnext=1\n' },
  { path: 'src/partial.txt', base: '0123456789\n', team: '01ABCD6789\n', user: '0123WXYZ89\n', merged: '01ABWXYZ89\n' },
  { path: 'src/utf8.txt', base: '前甲乙丙丁終\n', team: '前天乙同丙團丁終\n', user: '新前甲地同丙用丁終\n', merged: '新前天地同丙用丁終\n' },
];
const stageTip = 'src/staged-to-tip.txt';
const stageBack = 'src/staged-to-parent.txt';
const source = 'author', independent = 'ordinary';
const fields = <K extends 'base' | 'team' | 'user' | 'merged'>(key: K) => Object.fromEntries(changes.map(change => [change.path, change[key]]));
const changedPaths = changes.map(change => change.path);
const rules = '.omp/\n*.secret\nnested/*.tmp\n!nested/keep.tmp\nescaped-link\n';
const privateNote = 'private-note.txt';
const outsideStaged = 'outside-scope.txt';
const startingIgnored = { 'start.secret': 'baseline ignored\n' };
const newInput = {
  'local-operator.txt': 'included external work\n', 'new.secret': 'ignored external work\n',
  'nested/keep.tmp': 'negated ignore\n', 'nested/drop.tmp': 'nested ignore\n',
  'repo-exclude.txt': 'repository exclude\n', 'global-exclude.txt': 'global exclude\n',
};
const additions = { '.env': 'CONDUCTOR_SYNTHETIC_ONLY=1\n', 'dist/sample.txt': 'ordinary synthetic output\n',
  'author.secret': 'ignored author work\n', 'later-ignored.txt': 'newly ignored author work\n' };
const eligibleAdditions = ['.env', 'dist/sample.txt'];
const trackedIgnored = 'tracked.secret', indexedIgnored = 'already-in-index.secret';

function writeFiles(root: string, contents: Record<string, string>) {
  for (const [path, bytes] of Object.entries(contents)) writeFileSync(join(root, path), bytes);
}

function scopedRepo(f: Fixture) {
  // The launcher still runs from the same project directory, now scoped inside its enclosing Git worktree.
  renameSync(join(f.cwd, '.git'), join(f.dir, 'fixture-original-git'));
  const git = (...args: string[]) => f.execute('git', args, f.dir);
  git('init', '-q', '-b', 'real-fixture', '--template=');
  git('config', 'user.name', 'Conductor scope fixture');
  git('config', 'user.email', 'fixture@localhost');
  git('config', 'core.autocrlf', 'false');
  mkdirSync(join(f.dir, '.git', 'info'), { recursive: true });
  writeFileSync(join(f.dir, '.git', 'info', 'exclude'), '/project/repo-exclude.txt\n');
  const global = join(f.dir, 'global-excludes');
  writeFileSync(global, 'global-exclude.txt\n');
  git('config', 'core.excludesFile', global);
  for (const dir of ['nested', 'dist']) mkdirSync(join(f.cwd, dir));
  writeFiles(f.cwd, { ...fields('base'), [stageTip]: 'value=10\n', [stageBack]: 'value=10\n',
    [trackedIgnored]: 'original tracked\n', '.gitignore': rules });
  writeFileSync(join(f.dir, outsideStaged), 'outside parent\n');
  git('add', '--', 'project', outsideStaged);
  git('add', '-f', '--', `project/${trackedIgnored}`);
  git('commit', '-qm', 'scoped external fixture baseline');
  writeFileSync(join(f.dir, outsideStaged), 'outside index\n');
  git('add', '--', outsideStaged);
  writeFileSync(join(f.dir, outsideStaged), 'outside disk\n');
  writeFiles(f.cwd, startingIgnored);
  const directory = join(f.dir, 'escaped');
  mkdirSync(directory);
  writeFileSync(join(directory, 'sentinel.txt'), 'outside link target\n');
  symlinkSync(directory, join(f.cwd, 'escaped-link'), process.platform === 'win32' ? 'junction' : 'dir');
  return git;
}

// T-A53/54/55/72/83: prove final worktree selection, not a staging snapshot or virtual branch projection.
export async function external(f: Fixture) {
  const git = scopedRepo(f);
  const parent = git('rev-parse', 'HEAD').trim();
  const outsideEntry = git('ls-files', '-s', '--', outsideStaged);
  const gitRef = git('symbolic-ref', 'HEAD').trim();
  const index = () => readFileSync(join(f.dir, '.git', 'index'));
  const allowHandoff = Promise.withResolvers<void>();
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(launch('FinalizeScopedGit', 'Merge touched intervals and commit only real, scoped Git-eligible changes once.'));
      await finished(d, 'Coordinator');
    },
    async *Coordinator() {
      yield* run(project('create', { text: prompt, source: 'startup' }));
      yield* run(group(source, { memberNames: ['PublishTeamIntervals'] }));
      yield* run(group(independent, { memberNames: ['OpenSeparateGitView'] }));
      yield* native(dispatch('scoped-git-dispatch', [
        { actor: 'A', name: 'PublishTeamIntervals' }, { actor: 'B', name: 'OpenSeparateGitView' },
      ]));
      await arrived(d, 'draft-later-ignored.txt');
      await arrived(d, 'external-inspection-complete');
      const views = object(workspaceProvider(f, 'external-provider').views);
      yield* snapshot(f, board('external-workspace-mode'));
      const author = string(object(views[source]).cwd), peer = string(object(views[independent]).cwd);
      assertFiles(f, 'starting-ignore-is-visible-not-part-of-Git', peer, {
        ...startingIgnored, '.git/HEAD': null, '.omp/conductor/state.db': null, 'escaped-link/sentinel.txt': null,
      });
      assertFiles(f, 'unsubmitted-ranges-did-not-land', f.cwd, fields('base'));
      const indexed = { [stageTip]: 'value=20\n', [stageBack]: 'value=20\n', [indexedIgnored]: 'indexed before final edit\n' };
      writeFiles(f.cwd, indexed);
      git('add', '--', `project/${stageTip}`, `project/${stageBack}`);
      git('add', '-f', '--', `project/${indexedIgnored}`);
      const newRules = `${rules}later-ignored.txt\n`;
      writeFiles(f.cwd, { ...fields('user'), ...newInput, [stageTip]: 'value=30\n', [stageBack]: 'value=10\n',
        '.gitignore': newRules, [trackedIgnored]: 'changed although ignored\n', [indexedIgnored]: 'real final bytes\n' });
      mkdirSync(join(f.cwd, '.omp', 'fixture-control'), { recursive: true });
      writeFileSync(join(f.cwd, '.omp', 'fixture-control', 'excluded.txt'), 'not a work file\n');
      f.git('add', '--intent-to-add', '--', 'local-operator.txt');
      for (const [path, expected] of Object.entries(indexed)) assert.equal(git('show', `:project/${path}`), expected);
      const stagedIndex = Buffer.from(index());
      assert.equal(git('ls-files', '-s', '--', outsideStaged), outsideEntry);
      await observeViews(f, 'external-ignored-work-and-updated-rules-visible', [peer], { ...fields('user'), ...newInput, '.gitignore': newRules });
      await observeViews(f, 'author-draft-rebased-over-only-actual-user-intervals', [author], fields('merged'), 4000);
      allowHandoff.resolve();
      await finished(d, 'A');
      await finished(d, 'B');
      yield* native(wait('external-jobs-terminal'));
      assert(index().equals(stagedIndex), 'Handoff modified the original Git index');
      assertFiles(f, 'landed-real-byte-intervals', f.cwd, { ...fields('merged'), ...additions, [privateNote]: null });
      await observeViews(f, 'landed-intervals-and-ignored-files-in-independent-view', [peer], {
        ...fields('merged'), ...additions, [privateNote]: null,
      });
      const postWriteback = 'a=4; b=5; c=8\nnext=1\n';
      writeFiles(f.cwd, { 'src/overlap.txt': postWriteback });
      await observeViews(f, 'later-user-change-preserves-surviving-team-interval', [author, peer], { 'src/overlap.txt': postWriteback });
      const expected: Record<string, string> = { ...fields('merged'), ...newInput, ...additions, [stageTip]: 'value=30\n', [stageBack]: 'value=10\n',
        [trackedIgnored]: 'changed although ignored\n', [indexedIgnored]: 'real final bytes\n', '.gitignore': newRules, 'src/overlap.txt': postWriteback };
      const delivery = yield* commitWorktree('Land the final scoped worktree', 'commit-scoped-real-tree');
      const commit = delivery.commit;
      assert.equal(git('rev-list', '--parents', '-1', 'HEAD').trim(), `${commit} ${parent}`);
      assert.equal(git('show-ref').trim(), `${commit} ${gitRef}`);
      assert.equal(git('rev-parse', 'HEAD^{tree}').trim(), delivery.tree);
      const included = [stageTip, 'local-operator.txt', 'nested/keep.tmp', trackedIgnored, indexedIgnored, '.gitignore', ...changedPaths, ...eligibleAdditions];
      assert.deepEqual(git('diff-tree', '--no-commit-id', '-r', '--name-only', parent, commit).trim().split('\n').sort(),
        included.map(path => `project/${path}`).sort());
      for (const path of [...included, stageBack]) {
        assert.equal(git('show', `HEAD:project/${path}`), expected[path]);
        assert.equal(git('show', `:project/${path}`), expected[path]);
      }
      assert.equal(git('ls-files', '-s', '--', outsideStaged), outsideEntry);
      assert.equal(git('show', `HEAD:${outsideStaged}`), 'outside parent\n');
      assert.equal(git('show', `:${outsideStaged}`), 'outside index\n');
      assert.equal(readFileSync(join(f.dir, outsideStaged), 'utf8'), 'outside disk\n');
      assertFiles(f, 'git-commit-left-worktree-in-place', f.cwd, { ...expected, ...startingIgnored, [privateNote]: null });
      f.evidence.snapshot('git', { label: 'scoped-parent-and-committed-tree', parent, commit, target: gitRef, included, outsideEntry, index: git('ls-files', '-s') });
      yield* snapshot(f, call('supervise', { action: 'report', summary: 'Verified the scoped worktree commit.',
        evidence: ['The verified commit preserves the index and disk content outside the project scope.'],
        next: 'Retain the verified local result.', git: { state: 'committed', commit } }, 'scoped-git-report'));
      yield* snapshot(f, project('complete', { revision: 1 }, 'scoped-goal-complete'));
    },
    async *A() {
      for (const [path, bytes] of Object.entries(fields('team'))) {
        yield* native(read(path));
        yield* native(write(path, bytes));
      }
      for (const [path, bytes] of Object.entries(additions)) yield* native(marked(write(path, bytes), `draft-${path}`));
      await allowHandoff.promise;
      publication(yield* snapshot(f, handoff('external-merged-intervals', 'ready', { paths: changedPaths })), changedPaths);
      yield* native(write(privateNote, 'not part of the selected file handoff\n'));
      publication(yield* snapshot(f, handoff('external-scoped-additions', 'submit', { paths: Object.keys(additions) })), Object.keys(additions), true);
    },
    async *B() {
      assert.match(yield* native(read('start.secret')), /baseline ignored/);
      reportOnly(yield* snapshot(f, handoff('external-inspection-complete', 'submit')));
    },
  });
  try { await rpc(d, prompt); }
  finally { allowHandoff.resolve(); d.stop(); }
}

// T-A54 negative: no final worktree delta means no empty commit and no rewrite of the staged intermediate blob.
export async function externalControls(f: Fixture) {
  const path = 'src/no-net-change.txt';
  const before = 'value=10\n';
  writeFileSync(join(f.cwd, path), before);
  f.git('add', '--', path);
  f.git('commit', '-qm', 'staging no-net fixture baseline');
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(launch('ProtectIntermediateIndex', 'Check the final project tree without committing staged intermediate bytes.', 'negative-launch'));
      await finished(d, 'Coordinator');
    },
    async *Coordinator() {
      yield* run(project('create', { text: prompt, source: 'startup' }));
      writeFileSync(join(f.cwd, path), 'value=20\n');
      f.git('add', '--', path);
      writeFileSync(join(f.cwd, path), before);
      const original = f.gitState('restored-disk-with-intermediate-index');
      yield* snapshot(f, board('external-controls-workspace-mode'));
      yield* assertNoNetWorktreeChanges('inspect-net-change-natively');
      yield* snapshot(f, call('supervise', { action: 'report', summary: 'No net worktree changes.', evidence: ['Native Git comparison is empty.'],
        next: 'Keep the staging untouched.', git: { state: 'no_change' } }, 'no-net-change'));
      yield* snapshot(f, project('complete', { revision: 1 }));
      const final = f.gitState('no-net-change-untouched-Git');
      assert.equal(final.head, original.head);
      assert.equal(final.indexBytes, original.indexBytes);
      assert.equal(f.git('show', `:${path}`), 'value=20\n');
      assertFiles(f, 'no-net-change-keeps-disk-restored', f.cwd, { [path]: before });
    },
  });
  try { await rpc(d, prompt); }
  finally { d.stop(); }
}
