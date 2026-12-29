import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hashStable } from '../src/baseline/baseline-files.ts';
import { blobLimit, discardStreamObjectTemp, initializeContentObjects, readContent, withContentWriter } from '../src/storage/content-objects.ts';
import { stat } from '../src/baseline/baseline-git.ts';
import type { Baseline, ProjectAnalysis } from '../src/baseline/baseline.ts';

const moduleUrl = new URL('../src/baseline/baseline.ts', import.meta.url).href;

function fixture(run: (f: ReturnType<typeof isolated>) => void) {
  const scratch = mkdtempSync(join(tmpdir(), 'conductor-baseline-'));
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
  function tool<T>(cwd: string, code: string) {
    const out = spawnSync(process.execPath, ['-e', `import { analyzeProject, captureExistingBaseline, captureSealedInitialization, prepareBaseline } from ${JSON.stringify(moduleUrl)};` +
      `try { console.log(JSON.stringify(${code})); } catch (error) { console.error(error.message); process.exitCode = 1; }`],
    { cwd, env, encoding: 'utf8', windowsHide: true });
    if (out.status !== 0) throw new Error(out.stderr.trim() || String(out.error));
    return JSON.parse(out.stdout) as T;
  }
  function configure() {
    git(root, 'config', '--global', 'user.name', 'Baseline Fixture');
    git(root, 'config', '--global', 'user.email', 'fixture@example.invalid');
    git(root, 'config', '--global', 'init.defaultBranch', 'feature/start');
    git(root, 'config', '--global', 'core.autocrlf', 'false');
  }
  return { root, scratch, env, git, put, configure,
    analyze: (path = root) => tool<ProjectAnalysis>(path, 'analyzeProject(process.cwd())'),
    captureExisting: (path = root) => tool<Baseline>(path, 'captureExistingBaseline(analyzeProject(process.cwd()))'),
    captureSealed: (approval: string) => tool<Baseline>(root, `captureSealedInitialization(process.cwd(), ${JSON.stringify(approval)})`),
    capture: (approval?: string, path = root) => tool<Baseline>(path, `prepareBaseline(process.cwd(), ${JSON.stringify(approval)})`),
    object: (oid: string) => readContent(root, oid).toString(),
  };
}

test('approved initialization selects by Git ignore alone and keeps ignored files visible', () => fixture(f => {
  const { root, git, put } = f;
  f.configure();
  const original = '# original rule\r\n*.log\r\n!important.log\r\n*.bin\r\n!build/keep.bin\r\n!node_modules/future.bin\r\n.env\r\n';
  put('.gitignore', original);
  put('important.log', 'required\n');
  put('scratch.log', 'skip\n');
  put('.env', 'LOCAL_SETTING=not-for-commit\n');
  put('.env.example', 'LOCAL_SETTING=\n');
  put('src/文.ts', 'export const n = 1;\n');
  put('bun.lock', 'lock\n');
  put('node_modules/vendor/build.js', 'generated\n');
  put('build/keep.bin', 'explicit exception\n');
  put('build/output.js', 'not part of the exception\n');
  mkdirSync(join(root, 'empty'));
  const before = f.analyze();
  expect(before.kind).toBe('unmanaged');
  expect(before.targetRef).toBe('refs/heads/feature/start');
  expect(before.initialization?.blockers).toEqual([]);
  expect(existsSync(join(root, '.git'))).toBeFalse();
  expect(existsSync(join(root, '.omp'))).toBeFalse();
  expect(() => f.capture()).toThrow(/requires approval/);
  expect(() => f.capture('wrong')).toThrow(/stale/);
  expect(existsSync(join(root, '.git'))).toBeFalse();
  const base = f.capture(before.initialization!.digest);
  expect(git(root, 'rev-list', '--parents', 'HEAD')).toBe(base.head);
  expect(git(root, '-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual([
    '.env.example', '.gitignore', 'build/keep.bin', 'build/output.js', 'bun.lock', 'important.log', 'node_modules/vendor/build.js', 'src/文.ts',
  ]);
  expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(`${original}/.omp/conductor/\r\n`);
  expect(base.entries.some(entry => entry.path === 'scratch.log')).toBeTrue();
  put('node_modules/future.bin', 'user exception created after initialization\n');
  expect(f.capture().entries.some(entry => entry.path === 'node_modules/future.bin')).toBeTrue();
  expect(base.entries.find(entry => entry.path === 'empty')?.object).toBeNull();
  expect(base.entries.some(entry => entry.path === '.env')).toBeTrue();
  expect(base.entries.some(entry => entry.path.startsWith('.omp/conductor'))).toBeFalse();
  expect(git(root, 'diff', '--cached', '--name-only')).toBe('');
  expect(base.initialization?.head).toBe(base.head);
  expect(f.capture().head).toBe(base.head);
}), 15_000);

test('initialization blocks retained staging, absent identity, and stale content', () => fixture(f => {
  f.put('src.js', 'safe\n');
  const missingIdentity = f.analyze().initialization!;
  expect(missingIdentity.blockers.join()).toContain('identity');
  expect(() => f.capture(missingIdentity.digest)).toThrow(/identity/);
  expect(existsSync(join(f.root, '.git'))).toBeFalse();
  f.configure();
  f.put('some-config.txt', '-----BEGIN PRIVATE KEY-----\nfixture only\n-----END PRIVATE KEY-----\n');
  const approved = f.analyze().initialization!;
  expect(approved.include.some(entry => entry.path === 'some-config.txt')).toBeTrue();
  f.put('src.js', 'different\n');
  expect(() => f.capture(approved.digest)).toThrow(/stale/);
  expect(existsSync(join(f.root, '.git'))).toBeFalse();
  f.git(f.root, 'init', '--initial-branch=unborn');
  f.git(f.root, 'add', 'src.js');
  const idx = readFileSync(join(f.root, '.git', 'index'));
  const staged = f.analyze().initialization!;
  expect(staged.blockers.join()).toContain('already has staged');
  expect(() => f.capture(staged.digest)).toThrow(/already has staged/);
  expect(readFileSync(join(f.root, '.git', 'index'))).toEqual(idx);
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
  put('same.txt', 'original\n');
  put('nested/work.js', 'private work\n');
  put('scratch.txt', 'untracked\n');
  const bytes = readFileSync(join(root, '.git', 'index'));
  const base = f.captureExisting();
  expect(base.head).toBe(head);
  expect(base.targetRef).toBe('refs/heads/work/topic');
  expect(base.initialization).toBeUndefined();
  expect(f.object(base.headTree.entries.find(file => file.path === 'same.txt')!.object!)).toBe('original\n');
  expect(f.object(base.index.entries.find(file => file.path === 'same.txt')!.object!)).toBe('staged\n');
  expect(f.object(base.entries.find(file => file.path === 'same.txt')!.object!)).toBe('original\n');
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
  put('component/module.ts', 'export {};\n');
  put('outside.txt', 'outside\n');
  git(root, 'add', 'component/module.ts', 'outside.txt');
  git(root, 'commit', '-m', 'base');
  const linked = join(f.scratch, 'linked');
  git(root, 'worktree', 'add', '-b', 'linked', linked);
  const component = join(linked, 'component');
  expect(f.analyze(component).repository?.worktree.toLowerCase()).toBe(linked.toLowerCase());
  const base = f.capture(undefined, component);
  expect(base.repository.gitDir).not.toBe(base.repository.commonDir);
  expect(base.targetRef).toBe('refs/heads/linked');
  expect(base.entries.map(file => file.path)).toEqual(['module.ts']);
  expect(existsSync(join(component, '.git'))).toBeFalse();
  git(linked, 'checkout', '--detach');
  expect(() => f.capture(undefined, component)).toThrow(/detached/);
  git(root, 'checkout', '--orphan', 'unborn-with-history');
  expect(() => f.analyze()).toThrow(/existing history/);
}));

test('reuses an unborn Git directory and repairs a missing receipt without repeating the root commit', () => fixture(f => {
  f.configure();
  const { git, put, root } = f;
  git(root, 'init', '--initial-branch=preserved');
  put('.git/custom-marker', 'original Git metadata');
  put('main.txt', 'source\n');
  const plan = f.analyze();
  expect(plan.kind).toBe('unborn');
  const approval = plan.initialization!.digest;
  const first = f.capture(approval);
  expect(f.captureSealed(approval).initialization).toEqual(first.initialization);
  const path = join(root, '.omp', 'conductor', 'initialization.json');
  const interrupted = JSON.parse(readFileSync(path, 'utf8'));
  delete interrupted.receipt;
  writeFileSync(path, JSON.stringify(interrupted));
  expect(f.analyze().recovering).toBeTrue();
  expect(() => f.captureExisting()).toThrow(/settled history/);
  expect(() => f.captureSealed(approval)).toThrow(/matching sealed/);
  expect(git(root, 'rev-list', '--parents', 'HEAD')).toBe(first.head);
  const next = f.capture(approval);
  expect(next.initialization).toEqual(first.initialization);
  expect(git(root, 'rev-list', '--parents', 'HEAD')).toBe(first.head);
  expect(readFileSync(join(root, '.git', 'custom-marker'), 'utf8')).toBe('original Git metadata');
  renameSync(join(root, '.git'), join(f.scratch, 'original-git'));
  git(root, 'init', '--initial-branch=preserved');
  expect(() => f.captureExisting()).toThrow(/different repository/);
  expect(() => f.capture(plan.initialization!.digest)).toThrow(/different repository/);
}), 15_000);

test('honors a pre-commit veto, then resumes the approved unborn initialization without adding rules twice', () => fixture(f => {
  f.configure();
  const { git, put, root } = f;
  git(root, 'init', '--initial-branch=preserved');
  put('main.txt', 'source\n');
  put('.git/hooks/pre-commit', '#!/bin/sh\nif [ ! -f .git/allow-fixture ]; then echo "fixture hook veto" >&2; exit 1; fi\n');
  chmodSync(join(root, '.git', 'hooks', 'pre-commit'), 0o755);
  const approval = f.analyze().initialization!.digest;
  expect(() => f.capture(approval)).toThrow(/fixture hook veto/);
  expect(() => git(root, 'rev-parse', '--verify', 'HEAD')).toThrow();
  expect(existsSync(join(root, '.git', 'index'))).toBeFalse();
  expect(f.analyze().recovering).toBeTrue();
  const ignore = readFileSync(join(root, '.gitignore'), 'utf8');
  put('.git/allow-fixture', '');
  const base = f.capture(approval);
  expect(git(root, 'rev-list', '--parents', 'HEAD')).toBe(base.head);
  expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(ignore);
}), 15_000);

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

test('does not edit a multiply linked .gitignore or its external peer', () => fixture(f => {
  f.configure();
  f.put('source.txt', 'source\n');
  const external = join(f.scratch, 'outside-ignore');
  const original = '# external data\n';
  writeFileSync(external, original);
  const local = join(f.root, '.gitignore');
  linkSync(external, local);
  const plan = f.analyze().initialization!;
  expect(plan.blockers.join(' ')).toMatch(/multiply linked \.gitignore/);
  expect(() => f.capture(plan.digest)).toThrow(/multiply linked \.gitignore/);
  expect(readFileSync(external, 'utf8')).toBe(original);
  expect(readFileSync(local, 'utf8')).toBe(original);
  expect(existsSync(join(f.root, '.git'))).toBeFalse();
}));

test('retains a user index written immediately before the initialization lock', () => fixture(f => {
  f.configure();
  f.git(f.root, 'init');
  f.put('source.txt', 'source\n');
  f.put('.env', 'LOCAL_ONLY=fixture\n');
  const approval = f.analyze().initialization!.digest;
  const harness = join(f.scratch, 'index-race.test.ts');
  writeFileSync(harness, `
    import { expect, mock, test } from 'bun:test';
    import * as fs from 'node:fs';
    import { basename } from 'node:path';
    const original = { ...fs };
    mock.module('node:fs', () => ({ ...original, linkSync(from: string, to: string) {
      if (basename(from) === 'initial-index' && basename(to) === 'index.lock') {
        const staged = Bun.spawnSync(['git', 'add', '-f', '--', '.env']);
        expect(staged.exitCode).toBe(0);
      }
      return original.linkSync(from, to);
    } }));
    // Install the lock-boundary interposition before loading the implementation.
    const { prepareBaseline } = await import(${JSON.stringify(moduleUrl)});
    test('lock recheck keeps the user index', () => {
      expect(() => prepareBaseline(process.cwd(), ${JSON.stringify(approval)})).toThrow(/index changed before the lock was acquired/);
    }, 12000);
  `);
  const result = spawnSync(process.execPath, ['test', harness], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(result.stderr || String(result.error));
  expect(f.git(f.root, 'ls-files')).toBe('.env');
  expect(() => f.git(f.root, 'rev-parse', '--verify', 'HEAD')).toThrow();
  expect(existsSync(join(f.root, '.git', 'index.lock'))).toBeFalse();
}), 15_000);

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

  const baseline = f.captureExisting();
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

test('approved Git initialization verifies CRLF normalization across streaming chunk boundaries', () => fixture(f => {
  f.configure();
  f.git(f.root, 'init');
  f.git(f.root, 'config', 'core.autocrlf', 'true');
  const prefix = 'a'.repeat(256 * 1024 - 1);
  const raw = `${prefix}\r\nsecond\r\nlast`;
  f.put('line.txt', raw);
  const proposal = f.analyze().initialization!;
  const baseline = f.capture(proposal.digest);
  const head = baseline.headTree.entries.find(item => item.path === 'line.txt')!;
  const working = baseline.entries.find(item => item.path === 'line.txt')!;
  expect(f.object(head.object!)).toBe(`${prefix}\nsecond\nlast`);
  expect(f.object(working.object!)).toBe(raw);
}), 15_000);

test('does not treat a damaged Git directory as approval to create history', () => fixture(f => {
  f.configure();
  f.put('.git/HEAD', 'not a Git ref\n');
  f.put('main.txt', 'source\n');
  expect(() => f.analyze()).toThrow(/damaged Git repository|not a git repository/);
  expect(readFileSync(join(f.root, '.git', 'HEAD'), 'utf8')).toBe('not a Git ref\n');
}));
