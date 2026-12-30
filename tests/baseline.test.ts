import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hashStable } from '../src/baseline/baseline-files.ts';
import { blobLimit, discardStreamObjectTemp, initializeContentObjects, readContent, withContentWriter } from '../src/storage/content-objects.ts';
import { headEntries, indexEntries, selectGitPaths, stat } from '../src/baseline/baseline-git.ts';
import type { Baseline } from '../src/baseline/baseline.ts';
import { legacyInitializationPlan, writeLegacyInitialization } from './fixtures/legacy-baseline.ts';

const moduleUrl = new URL('../src/baseline/baseline.ts', import.meta.url).href;

function fixture(run: (f: ReturnType<typeof isolated>) => void) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'conductor-baseline-')));
  try { run(isolated(scratch)); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}

function isolated(scratch: string) {
  const root = join(scratch, 'project');
  const home = join(scratch, 'home');
  mkdirSync(root);
  mkdirSync(home);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, LC_ALL: 'C' };
  function git(cwd: string, ...args: string[]) {
    const out = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true });
    if (out.status !== 0) throw new Error(`${args.join(' ')}: ${out.stderr || out.error}`);
    return out.stdout.trimEnd();
  }
  function put(path: string, content: string) {
    const name = join(root, path);
    mkdirSync(dirname(name), { recursive: true });
    writeFileSync(name, content);
  }
  function capture(cwd = root): Baseline {
    const out = spawnSync(process.execPath, ['-e', `import { prepareBaseline } from ${JSON.stringify(moduleUrl)};` +
      'try { console.log(JSON.stringify(prepareBaseline(process.cwd()))); } catch (error) { console.error(error.message); process.exitCode = 1; }'],
    { cwd, env, encoding: 'utf8', windowsHide: true });
    if (out.status !== 0) throw new Error(out.stderr.trim() || String(out.error));
    return JSON.parse(out.stdout) as Baseline;
  }
  function configure() {
    git(root, 'config', '--global', 'user.name', 'Baseline Fixture');
    git(root, 'config', '--global', 'user.email', 'fixture@example.invalid');
    git(root, 'config', '--global', 'init.defaultBranch', 'feature/start');
    git(root, 'config', '--global', 'core.autocrlf', 'false');
  }
  return { root, scratch, git, put, configure, capture,
    object: (oid: string) => readContent(root, oid).toString(),
  };
}

test('requires Git but captures independent index and disk inputs before the first commit', () => fixture(f => {
  const { root, git, put } = f;
  const original = '# user rules\r\n*.log\r\n';
  put('.gitignore', original);
  put('main.txt', 'source\n');

  expect(() => f.capture()).toThrow(/No Git baseline: .*existing Git worktree/);
  expect(existsSync(join(root, '.git'))).toBeFalse();
  expect(existsSync(join(root, '.omp'))).toBeFalse();
  expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(original);

  git(root, 'init', '--initial-branch=unborn');
  git(root, 'add', 'main.txt');
  const indexPath = join(root, '.git', 'index');
  const index = readFileSync(indexPath);
  put('main.txt', 'edited\n');
  const baseline = f.capture();
  expect(baseline.head).toBeNull();
  expect(baseline.headTree).toEqual({ tree: null, entries: [] });
  expect(baseline.workingTree.origins).toContainEqual({ path: 'main.txt', staged: 'added', unstaged: 'modified' });
  expect(f.object(baseline.index.entries[0]!.object!)).toBe('source\n');
  expect(f.object(baseline.entries.find(entry => entry.path === 'main.txt')!.object!)).toBe('edited\n');
  expect(() => git(root, 'rev-parse', '--verify', 'HEAD')).toThrow();
  expect(readFileSync(indexPath)).toEqual(index);
  expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(original);
}));

test('captures ignored files but keeps control data and effective ignores out of Git selection', () => fixture(f => {
  f.configure();
  const { root, git, put } = f;
  git(root, 'init');
  put('.gitignore', '*.log\n!important.log\n.env\n');
  put('main.txt', 'source\n');
  git(root, 'add', '.gitignore', 'main.txt');
  git(root, 'commit', '-m', 'base');
  put('scratch.log', 'ignored data\n');
  put('important.log', 'unignored input\n');
  put('.env', 'LOCAL_SETTING=fixture\n');
  put('.omp/conductor/mounts/fake/work.txt', 'virtual data\n');
  mkdirSync(join(root, 'empty'));

  const base = f.capture();
  expect(base.entries.map(file => file.path)).toEqual(['.env', '.gitignore', 'empty', 'important.log', 'main.txt', 'scratch.log']);
  expect(f.object(base.entries.find(file => file.path === 'scratch.log')!.object!)).toBe('ignored data\n');
  const tracked = headEntries(base.repository, base.head).concat(indexEntries(root, ''));
  expect([...selectGitPaths(root, '', ['main.txt', 'scratch.log', 'important.log', '.env', '.omp/conductor/mounts/fake/work.txt'], tracked)])
    .toEqual(['main.txt', 'important.log']);
}));

test('captures independently durable HEAD, index, and disk bytes without changing user staging', () => fixture(f => {
  f.configure();
  const { root, put, git } = f;
  git(root, 'init', '--initial-branch=work/topic');
  put('same.txt', 'original\n');
  put('deleted.txt', 'present\n');
  put('nested/work.js', 'old\n');
  git(root, 'add', 'same.txt', 'deleted.txt', 'nested/work.js');
  git(root, 'commit', '-m', 'repository started');
  const head = git(root, 'rev-parse', 'HEAD');
  put('same.txt', 'staged\n');
  git(root, 'add', 'same.txt');
  git(root, 'rm', 'deleted.txt');
  put('same.txt', 'actual bytes\n');
  put('nested/work.js', 'private work\n');
  put('scratch.txt', 'untracked\n');
  const bytes = readFileSync(join(root, '.git', 'index'));
  const base = f.capture();
  expect(base.head).toBe(head);
  expect(base.targetRef).toBe('refs/heads/work/topic');
  expect(base.initialization).toBeUndefined();
  expect(f.object(base.headTree.entries.find(file => file.path === 'same.txt')!.object!)).toBe('original\n');
  expect(f.object(base.index.entries.find(file => file.path === 'same.txt')!.object!)).toBe('staged\n');
  expect(f.object(base.entries.find(file => file.path === 'same.txt')!.object!)).toBe('actual bytes\n');
  expect(base.workingTree.origins).toContainEqual({ path: 'same.txt', staged: 'modified', unstaged: 'modified' });
  expect(base.workingTree.origins).toContainEqual({ path: 'deleted.txt', staged: 'deleted', unstaged: 'unchanged' });
  expect(base.workingTree.origins).toContainEqual({ path: 'scratch.txt', staged: 'unchanged', unstaged: 'added' });
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(bytes);
  expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
}));

test('recognizes linked worktrees and scoped paths without creating nested history', () => fixture(f => {
  f.configure();
  const { git, put, root } = f;
  git(root, 'init');
  put('component[core]/module.ts', 'export {};\n');
  put('outside.txt', 'outside\n');
  git(root, '--literal-pathspecs', 'add', 'component[core]/module.ts', 'outside.txt');
  git(root, 'commit', '-m', 'base');
  const linked = join(f.scratch, 'linked');
  git(root, 'worktree', 'add', '-b', 'linked', linked);
  const component = join(linked, 'component[core]');
  const base = f.capture(component);
  expect(base.repository.worktree.toLowerCase()).toBe(linked.toLowerCase());
  expect(base.repository.gitDir).not.toBe(base.repository.commonDir);
  expect(base.targetRef).toBe('refs/heads/linked');
  expect(base.entries.map(file => file.path)).toEqual(['module.ts']);
  expect(base.headTree.entries.map(file => file.path)).toEqual(['module.ts']);
  expect(base.index.entries.map(file => file.path)).toEqual(['module.ts']);
  expect(existsSync(join(component, '.git'))).toBeFalse();
  git(linked, 'checkout', '--detach');
  expect(() => f.capture(component)).toThrow(/detached/);
  git(root, 'checkout', '--orphan', 'unborn-with-history');
  const orphan = f.capture();
  expect(orphan.head).toBeNull();
  expect(orphan.targetRef).toBe('refs/heads/unborn-with-history');
  expect(orphan.headTree.entries).toEqual([]);
  expect(orphan.workingTree.origins).toContainEqual({ path: 'outside.txt', staged: 'added', unstaged: 'unchanged' });
}));

test('a new baseline neither resumes nor adopts an old initialization journal', () => fixture(f => {
  f.configure();
  const { git, put, root } = f;
  git(root, 'init');
  put('main.txt', 'source\n');
  git(root, 'add', 'main.txt');
  git(root, 'commit', '-m', 'already initialized');
  const head = git(root, 'rev-parse', 'HEAD');
  const journal = writeLegacyInitialization(legacyInitializationPlan(root));
  const journalPath = join(root, '.omp', 'conductor', 'initialization.json');
  const indexPath = join(root, '.git', 'index');
  const index = readFileSync(indexPath);

  const baseline = f.capture();
  expect(baseline.head).toBe(head);
  expect(baseline.initialization).toBeUndefined();
  expect(JSON.parse(readFileSync(journalPath, 'utf8'))).toEqual(journal);
  expect(readFileSync(indexPath)).toEqual(index);
  expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
  expect(existsSync(join(root, '.gitignore'))).toBeFalse();
}));

test('does not report unavailable sparse files as user deletions', () => fixture(f => {
  f.configure();
  const { git, put, root } = f;
  git(root, 'init');
  put('selected/main.txt', 'present\n');
  put('omitted/main.txt', 'out of cone\n');
  git(root, 'add', 'selected/main.txt', 'omitted/main.txt');
  git(root, 'commit', '-m', 'base');
  git(root, 'sparse-checkout', 'set', 'selected');
  expect(existsSync(join(root, 'omitted', 'main.txt'))).toBeFalse();
  expect(() => f.capture()).toThrow(/Sparse checkout input is not available: omitted\/main\.txt/);
}));

test('captures credential-like names, historical bytes, and files beyond the former size threshold', () => fixture(f => {
  f.configure();
  const { git, root, put } = f;
  git(root, 'init');
  const privateDir = '.env.hidden';
  const reviewedFile = 'sensitive-config.ini';
  put(`${privateDir}/original.txt`, 'private name and content\n');
  put(reviewedFile, '-----BEGIN PRIVATE KEY-----\nfixture only\n-----END PRIVATE KEY-----\n');
  put('public.txt', 'project\n');
  git(root, 'add', '--', privateDir, reviewedFile, 'public.txt');
  git(root, 'commit', '-m', 'base');
  put(reviewedFile, 'working replacement\n');
  put('large.bin', '');
  truncateSync(join(root, 'large.bin'), 64 * 1024 * 1024 + 1);
  const base = f.capture();
  expect(base.entries.find(entry => entry.path === 'large.bin')?.size).toBe(64 * 1024 * 1024 + 1);
  expect(f.object(base.headTree.entries.find(entry => entry.path === reviewedFile)!.object!)).toContain('fixture only');
  expect(f.object(base.index.entries.find(entry => entry.path === `${privateDir}/original.txt`)!.object!)).toBe('private name and content\n');
  expect(f.object(base.entries.find(entry => entry.path === reviewedFile)!.object!)).toBe('working replacement\n');
  expect(base.workingTree.exclusions).toEqual([]);
}), 15_000);

test('large working and Git blobs preserve distinct bytes and cancelled large hashing installs no object', () => fixture(f => {
  f.configure();
  f.git(f.root, 'init');
  const path = join(f.root, 'large.bin');
  const original = Buffer.alloc(5 * 1024 * 1024 + 17, 13);
  const current = Buffer.from(original);
  current[256 * 1024] = 77;
  writeFileSync(path, original);
  f.git(f.root, 'add', '--', 'large.bin');
  f.git(f.root, 'commit', '-m', 'large fixture');
  writeFileSync(path, current);
  const expected = createHash('sha256').update(current).digest('hex');
  const cancel = new AbortController();
  const reason = new Error('cancel on first bounded chunk');
  initializeContentObjects(f.root);
  expect(() => withContentWriter(f.root, write => hashStable(path, stat(path)!, { write, signal: cancel.signal, onBytes(bytes) {
    if (bytes > 0) cancel.abort(reason);
  } }))).toThrow(reason.message);
  const objects = join(f.root, '.omp', 'conductor', 'objects');
  expect(existsSync(join(objects, expected))).toBeFalse();

  const baseline = f.capture();
  const head = baseline.headTree.entries.find(entry => entry.path === 'large.bin')!;
  const working = baseline.entries.find(entry => entry.path === 'large.bin')!;
  expect(working).toMatchObject({ object: expected, size: current.length });
  expect(readFileSync(join(objects, head.object!)).equals(original)).toBeTrue();
  expect(readFileSync(join(objects, working.object!)).equals(current)).toBeTrue();
}), 15_000);

test('stopped streaming object cleanup preserves another owner and permits retry', () => fixture(f => {
  const path = join(f.root, 'source.txt');
  const content = Buffer.alloc(blobLimit + 1, 37);
  writeFileSync(path, content);
  const owner = crypto.randomUUID(), other = crypto.randomUUID();
  initializeContentObjects(f.root);
  const objects = join(f.root, '.omp', 'conductor', 'objects');
  // The stopped owner left its exclusive staging file before it could install a verified object.
  writeFileSync(join(objects, `.tmp-${owner}`), 'partial object');
  const unrelated = join(objects, `.tmp-${other}`);
  writeFileSync(unrelated, 'other scan');
  const capture = () => withContentWriter(f.root, write => hashStable(path, stat(path)!, { write }), owner);
  expect(capture).toThrow(/EEXIST/);

  discardStreamObjectTemp(f.root, owner);
  const { object } = capture();
  expect(readContent(f.root, object, content.length)).toEqual(content);
  expect(readFileSync(join(objects, object)).equals(content)).toBeTrue();
  expect(readFileSync(unrelated, 'utf8')).toBe('other scan');
}));

test('preserves disk line endings independently from normalized Git blobs', () => fixture(f => {
  f.configure();
  f.git(f.root, 'init');
  f.git(f.root, 'config', 'core.autocrlf', 'true');
  const prefix = 'a'.repeat(256 * 1024 - 1);
  const raw = `${prefix}\r\nsecond\r\nlast`;
  f.put('line.txt', raw);
  f.git(f.root, 'add', 'line.txt');
  f.git(f.root, 'commit', '-m', 'normalized fixture');
  const baseline = f.capture();
  const head = baseline.headTree.entries.find(item => item.path === 'line.txt')!;
  const working = baseline.entries.find(item => item.path === 'line.txt')!;
  expect(f.object(head.object!)).toBe(`${prefix}\nsecond\nlast`);
  expect(f.object(working.object!)).toBe(raw);
}), 15_000);

test('reports damaged Git metadata without replacing it', () => fixture(f => {
  f.configure();
  f.put('.git/HEAD', 'not a Git ref\n');
  f.put('main.txt', 'source\n');
  expect(() => f.capture()).toThrow(/damaged Git repository|not a git repository/);
  expect(readFileSync(join(f.root, '.git', 'HEAD'), 'utf8')).toBe('not a Git ref\n');
}));
