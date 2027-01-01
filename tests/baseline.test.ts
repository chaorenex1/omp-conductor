import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hashStable } from '../src/baseline/baseline-files.ts';
import { blobLimit, discardStreamObjectTemp, initializeContentObjects, readContent, withContentWriter } from '../src/storage/content-objects.ts';
import { headEntries, indexEntries, selectGitPaths, stat } from '../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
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

test('requires Git and uses an empty committed tree before the first commit', () => fixture(f => {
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
  expect(baseline.entries.map(entry => entry.path)).toEqual(['.gitignore']);
  expect(f.object(baseline.entries[0]!.object!)).toBe(original);
  expect(baseline.gitBaseline?.overlay).toEqual(baseline.entries[0]);
  expect(baseline.index).toEqual({ fingerprint: createHash('sha256').update(index).digest('hex'), entries: [] });
  expect(() => git(root, 'rev-parse', '--verify', 'HEAD')).toThrow();
  expect(readFileSync(indexPath)).toEqual(index);
  expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(original);
}));

test('does not import ignored files while retaining independent Git path selection', () => fixture(f => {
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
  expect(base.entries.map(file => file.path)).toEqual(['.gitignore', 'main.txt']);
  expect(base.gitBaseline).toEqual({ version: 1 });
  const tracked = headEntries(base.repository, base.head).concat(indexEntries(root, ''));
  expect([...selectGitPaths(root, '', ['main.txt', 'scratch.log', 'important.log', '.env', '.omp/conductor/mounts/fake/work.txt'], tracked)])
    .toEqual(['main.txt', 'important.log']);
}));

test('uses HEAD bytes and modes without changing divergent user index or disk contents', () => fixture(f => {
  f.configure();
  const { root, put, git } = f;
  git(root, 'init', '--initial-branch=work/topic');
  put('same.txt', 'original\n');
  put('deleted.txt', 'present\n');
  put('nested/work.js', 'old\n');
  git(root, 'add', 'same.txt', 'deleted.txt', 'nested/work.js');
  git(root, 'update-index', '--chmod=+x', 'nested/work.js');
  git(root, 'commit', '-m', 'repository started');
  const head = git(root, 'rev-parse', 'HEAD');
  put('same.txt', 'staged\n');
  git(root, 'add', 'same.txt');
  git(root, 'rm', 'deleted.txt');
  put('only-staged.txt', 'staged new path\n');
  git(root, 'add', 'only-staged.txt');
  put('same.txt', 'actual bytes\n');
  put('nested/work.js', 'private work\n');
  put('scratch.txt', 'untracked\n');
  put('.gitignore', 'deleted.txt\n');
  const bytes = readFileSync(join(root, '.git', 'index'));
  const base = f.capture();
  expect(base.head).toBe(head);
  expect(base.targetRef).toBe('refs/heads/work/topic');
  expect(base.initialization).toBeUndefined();
  expect(f.object(base.headTree.entries.find(file => file.path === 'same.txt')!.object!)).toBe('original\n');
  expect(base.entries.map(file => file.path)).toEqual(['.gitignore', 'deleted.txt', 'nested', 'nested/work.js', 'same.txt']);
  expect(f.object(base.entries.find(file => file.path === 'same.txt')!.object!)).toBe('original\n');
  expect(f.object(base.entries.find(file => file.path === 'deleted.txt')!.object!)).toBe('present\n');
  expect(base.entries.find(file => file.path === 'nested/work.js')).toMatchObject({ mode: 0o100755 });
  expect(base.entries.find(file => file.path === 'nested')).toMatchObject({ mode: 0o040000, object: null });
  expect(base.index).toEqual({ fingerprint: createHash('sha256').update(bytes).digest('hex'), entries: [] });
  expect(readFileSync(join(root, 'same.txt'), 'utf8')).toBe('actual bytes\n');
  expect(git(root, 'show', ':same.txt')).toBe('staged');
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
  writeFileSync(join(linked, '.gitignore'), 'outside rules');
  writeFileSync(join(component, '.gitignore'), 'component rules');
  const base = f.capture(component);
  expect(base.repository.worktree.toLowerCase()).toBe(linked.toLowerCase());
  expect(base.repository.gitDir).not.toBe(base.repository.commonDir);
  expect(base.targetRef).toBe('refs/heads/linked');
  expect(base.entries.map(file => file.path)).toEqual(['.gitignore', 'module.ts']);
  expect(base.headTree.entries.map(file => file.path)).toEqual(['module.ts']);
  expect(readContent(component, base.gitBaseline!.overlay!.object!).toString()).toBe('component rules');
  expect(existsSync(join(component, '.git'))).toBeFalse();
  git(linked, 'checkout', '--detach');
  expect(() => f.capture(component)).toThrow(/detached/);
  git(root, 'checkout', '--orphan', 'unborn-with-history');
  const orphan = f.capture();
  expect(orphan.head).toBeNull();
  expect(orphan.targetRef).toBe('refs/heads/unborn-with-history');
  expect(orphan.headTree.entries).toEqual([]);
  expect(orphan.entries).toEqual([]);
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

test('includes committed files absent from a sparse checkout without altering the index', () => fixture(f => {
  f.configure();
  const { git, put, root } = f;
  git(root, 'init');
  put('selected/main.txt', 'present\n');
  put('omitted/main.txt', 'out of cone\n');
  git(root, 'add', 'selected/main.txt', 'omitted/main.txt');
  git(root, 'commit', '-m', 'base');
  git(root, 'sparse-checkout', 'set', 'selected');
  expect(existsSync(join(root, 'omitted', 'main.txt'))).toBeFalse();
  const indexPath = join(root, '.git', 'index');
  const before = readFileSync(indexPath);
  const omitted = f.capture().entries.find(entry => entry.path === 'omitted/main.txt');
  expect(f.object(omitted!.object!)).toBe('out of cone\n');
  expect(readFileSync(indexPath)).toEqual(before);
}));

test('captures committed credential-like names without importing large untracked files', () => fixture(f => {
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
  expect(base.entries.some(entry => entry.path === 'large.bin')).toBeFalse();
  expect(f.object(base.entries.find(entry => entry.path === `${privateDir}/original.txt`)!.object!)).toBe('private name and content\n');
  expect(f.object(base.entries.find(entry => entry.path === reviewedFile)!.object!)).toContain('fixture only');
  expect(base.workingTree.exclusions).toEqual([]);
}), 15_000);

test('reports actual Git body reads, not duplicate paths or reused source mappings', () => fixture(f => {
  f.configure();
  const { root, git, put } = f;
  git(root, 'init');
  put('a', 'one body');
  put('duplicate', 'one body');
  put('b', 'another body');
  git(root, 'add', 'a', 'b', 'duplicate');
  git(root, 'commit', '-m', 'fixture');
  put('untracked', 'not counted');

  function measuredCapture() {
    let bytes = 0;
    const baseline = prepareBaseline(root, { scan: stage => ({
      onEntry() {},
      onBytes(count) { if (stage === 'capturing-git-objects') bytes += count; },
    }) });
    return { baseline, bytes };
  }
  const first = measuredCapture();
  expect(first.baseline.entries.map(row => row.path)).toEqual(['a', 'b', 'duplicate']);
  expect(first.bytes).toBe(Buffer.byteLength('one bodyanother body'));
  const second = measuredCapture();
  expect(second.baseline.tree).toBe(first.baseline.tree);
  expect(second.bytes).toBe(0);
}));

test('large committed blobs read from Git and cancelled standalone hashing installs no object', () => fixture(f => {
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
  const committed = baseline.entries.find(entry => entry.path === 'large.bin')!;
  expect(committed).toMatchObject({ object: createHash('sha256').update(original).digest('hex'), size: original.length });
  expect(readContent(f.root, committed.object!, original.length).equals(original)).toBeTrue();
  expect(existsSync(join(objects, committed.object!))).toBeFalse();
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

test('discarding a stopped worker capture removes its partial large gitignore stream', () => fixture(f => {
  const { root, git } = f;
  git(root, 'init');
  const bytes = Buffer.alloc(blobLimit * 2 + 17, 42);
  const object = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(root, '.gitignore'), bytes);
  const store = openWorkspaceStore(root);
  try {
    store.start('Recover an interrupted overlay');
    const lease = store.claimCoordinator('interrupted-overlay');
    const authority = store.reserveBaselineCapture(lease);
    const gitUrl = new URL('../src/baseline/baseline-git.ts', import.meta.url).href;
    const worker = spawnSync(process.execPath, ['-e', `
      import { Database } from 'bun:sqlite';
      import { captureWorkerBaseline } from ${JSON.stringify(moduleUrl)};
      import { inspectRepository } from ${JSON.stringify(gitUrl)};
      const authority = ${JSON.stringify(authority)};
      const root = process.cwd();
      const db = new Database(authority.database, { readonly: true, strict: true });
      const reservation = db.query('SELECT 1 FROM workspace_baseline_captures WHERE id=? AND authority=? AND metadata IS NULL');
      let observed = 0;
      await captureWorkerBaseline(inspectRepository(root), {
        assertAuthority() {
          if (!reservation.get(authority.id, JSON.stringify(authority))) throw new Error('Capture reservation lost');
        },
        scan(stage) { return {
          onEntry() {},
          onBytes(count) {
            if (stage === 'capturing-gitignore' && (observed += count) > ${bytes.length + blobLimit}) process.exit(86);
          },
        }; },
      }, authority.id);
    `], { cwd: root, encoding: 'utf8', windowsHide: true });
    if (worker.status !== 86) throw new Error(`Worker did not stop during overlay staging: ${worker.stderr || worker.error || worker.status}`);
    const objects = join(root, '.omp', 'conductor', 'objects');
    const spool = join(objects, `.git-stage-${authority.id}`);
    expect(stat(join(spool, 'stream'))?.size).toBe(BigInt(blobLimit));
    expect(() => readContent(root, object)).toThrow(/missing.*catalog entry/i);

    store.discardBaselineCapture(authority);
    expect(existsSync(spool)).toBeFalse();
    expect(() => store.assertBaselineCapture(authority)).toThrow();
    const recovered = f.capture();
    expect(recovered.gitBaseline?.overlay).toMatchObject({ object, size: bytes.length });
    expect(readContent(root, object)).toEqual(bytes);
  } finally { store.close(); }
}), 15_000);

test('only the root gitignore overlays raw disk bytes on normalized Git content', () => fixture(f => {
  f.configure();
  f.git(f.root, 'init');
  f.git(f.root, 'config', 'core.autocrlf', 'true');
  const prefix = 'a'.repeat(256 * 1024 - 1);
  const raw = `# ${prefix}\r\ncache/\r\n!last`;
  f.put('line.txt', 'normalized\r\n');
  f.put('.gitignore', 'committed\n');
  f.put('nested/.gitignore', 'nested from HEAD\n');
  f.git(f.root, 'add', '.gitignore', 'line.txt', 'nested/.gitignore');
  f.git(f.root, 'update-index', '--chmod=+x', '.gitignore');
  f.git(f.root, 'commit', '-m', 'normalized fixture');
  f.put('.gitignore', 'staged\n');
  f.git(f.root, 'add', '.gitignore');
  f.put('.gitignore', raw);
  f.put('nested/.gitignore', 'not imported\n');
  f.put('cache/chunk', 'not imported');
  const one = f.capture();
  expect(one.entries.map(entry => entry.path)).toEqual(['.gitignore', 'line.txt', 'nested', 'nested/.gitignore']);
  expect(f.object(one.headTree.entries.find(item => item.path === '.gitignore')!.object!)).toBe('committed\n');
  expect(one.gitBaseline!.overlay!.mode).toBe(0o100755);
  expect(f.object(one.gitBaseline!.overlay!.object!)).toBe(raw);
  expect(f.object(one.entries.find(item => item.path === 'line.txt')!.object!)).toBe('normalized\n');
  expect(f.object(one.entries.find(item => item.path === 'nested/.gitignore')!.object!)).toBe('nested from HEAD\n');

  f.put('.gitignore', '');
  const empty = f.capture();
  expect(empty.gitBaseline!.overlay!.size).toBe(0);
  expect(f.object(empty.entries[0]!.object!)).toBe('');
  expect(f.object(one.gitBaseline!.overlay!.object!)).toBe(raw);

  rmSync(join(f.root, '.gitignore'));
  const missing = f.capture();
  expect(missing.gitBaseline!.overlay).toBeUndefined();
  expect(f.object(missing.entries[0]!.object!)).toBe('committed\n');
}), 15_000);

test('rejects a linked or directory root gitignore and does not capture its target', () => fixture(f => {
  f.git(f.root, 'init');
  const path = join(f.root, '.gitignore');
  const outside = join(f.scratch, 'outside');
  if (process.platform === 'win32') {
    mkdirSync(outside);
    symlinkSync(outside, path, 'junction');
  } else {
    writeFileSync(outside, 'outside content');
    symlinkSync(outside, path);
  }
  expect(() => f.capture()).toThrow(/\.gitignore.*regular file/);
  rmSync(path);
  mkdirSync(path);
  expect(() => f.capture()).toThrow(/\.gitignore.*regular file/);
}));

test('retries an edited gitignore before sealing and rejects persistent instability', () => fixture(f => {
  const { root, git, put } = f;
  git(root, 'init');
  put('.gitignore', 'first');
  let revisions = 0;
  const capture = (persistent: boolean) => prepareBaseline(root, { scan: stage => ({
    onBytes() {},
    onEntry() {
      if (stage === 'capturing-gitignore' && (persistent || !revisions)) put('.gitignore', 'stable'.repeat(++revisions));
    },
  }) });
  const baseline = capture(false);
  expect(revisions).toBe(1);
  expect(f.object(baseline.entries[0]!.object!)).toBe('stable');
  expect(() => capture(true)).toThrow(/file changed.*\.gitignore/i);
  expect(f.object(baseline.entries[0]!.object!)).toBe('stable');
}));

test('retries standalone capture onto one new commit if its branch changes during enumeration', () => fixture(f => {
  f.configure();
  const { root, git, put } = f;
  git(root, 'init');
  put('old-only', 'old');
  git(root, 'add', 'old-only');
  git(root, 'commit', '-m', 'first');
  git(root, 'switch', '-c', 'other');
  git(root, 'rm', 'old-only');
  put('new-only', 'new');
  git(root, 'add', 'new-only');
  git(root, 'commit', '-m', 'second');
  const next = git(root, 'rev-parse', 'HEAD');
  git(root, 'switch', 'feature/start');

  let switched = false;
  const baseline = prepareBaseline(root, { scan(stage) {
    if (stage === 'capturing-git-objects' && !switched) {
      git(root, 'switch', 'other');
      switched = true;
    }
    return { onEntry() {}, onBytes() {} };
  } });
  expect(baseline.targetRef).toBe('refs/heads/other');
  expect(baseline.head).toBe(next);
  expect(baseline.entries.map(row => row.path)).toEqual(['new-only']);
  expect(f.object(baseline.entries[0]!.object!)).toBe('new');
}));

test('uses actual committed bytes rather than local Git replacement objects', () => fixture(f => {
  f.configure();
  const { root, git, put } = f;
  git(root, 'init');
  put('a', 'real content');
  git(root, 'add', 'a');
  git(root, 'commit', '-m', 'real commit');
  const head = git(root, 'rev-parse', 'HEAD');
  git(root, 'switch', '-c', 'replacement');
  put('a', 'replacement content');
  git(root, 'commit', '-am', 'replacement commit');
  const replacement = git(root, 'rev-parse', 'HEAD');
  git(root, 'switch', 'feature/start');
  git(root, 'replace', head, replacement);
  expect(git(root, 'show', 'HEAD:a')).toBe('replacement content');

  const captured = f.capture();
  expect(captured.head).toBe(head);
  expect(f.object(captured.entries[0]!.object!)).toBe('real content');
}));

test('rejects a committed gitlink instead of importing a worktree at that path', () => fixture(f => {
  f.configure();
  const { root, git, put } = f;
  git(root, 'init');
  put('main', 'fixture');
  git(root, 'add', 'main');
  git(root, 'commit', '-m', 'first');
  git(root, 'update-index', '--add', '--cacheinfo', `160000,${git(root, 'rev-parse', 'HEAD')},submodule`);
  git(root, 'commit', '-m', 'gitlink');
  expect(() => f.capture()).toThrow(/Unsupported Git input.*submodule/);
}));

test('reports damaged Git metadata without replacing it', () => fixture(f => {
  f.configure();
  f.put('.git/HEAD', 'not a Git ref\n');
  f.put('main.txt', 'source\n');
  expect(() => f.capture()).toThrow(/damaged Git repository|not a git repository/);
  expect(readFileSync(join(f.root, '.git', 'HEAD'), 'utf8')).toBe('not a Git ref\n');
}));
