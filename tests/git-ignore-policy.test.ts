import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directoryMode, git } from '../src/baseline/baseline-git.ts';
import { eligibleChanges } from '../src/baseline/git-ignore.ts';
import { pathKey, type FileDelta, type TreeEntry } from '../src/collaboration/contribution-replay.ts';

const object = 'a'.repeat(64);
function image(path: string, mode = 0o100644, fileId?: string): TreeEntry {
  return { path, mode, fileId, size: mode === directoryMode ? 0 : 1, object: mode === directoryMode ? null : object };
}
function add(path: string, mode?: number, fileId?: string): FileDelta {
  return { path, before: null, after: image(path, mode, fileId) };
}
function remove(path: string, mode?: number, fileId?: string): FileDelta {
  return { path, before: image(path, mode, fileId), after: null };
}

const rules = (entries: Record<string, string>) => (path: string) => Object.hasOwn(entries, path) ? Buffer.from(entries[path]!) : undefined;

test('evaluates root and nested rules with Git anchoring, negation, and wildcard classes', () => {
  const expected = ['deep/root.txt', 'pkg/deep/local.txt', 'pkg/keep.log', 'pkg/open/leaf.txt'];
  const files = ['root.txt', ...expected, 'pkg/drop.log', 'pkg/local.txt', 'pkg/open/cache/old.tmp',
    'pkg/hidden/leaf.txt', '5.build', '!literal', '#literal'].map(path => add(path));
  const readRule = rules({
    '.gitignore': '/root.txt\r\n*.log\r\n/pkg/hidden/\r\n[[:digit:]].build\r\n\\!literal\r\n\\#literal\r\n',
    'pkg/.gitignore': '!keep.log\n/local.txt\nopen/**/old.tmp\n',
    'pkg/hidden/.gitignore': '!leaf.txt\n',
  });
  expect(eligibleChanges(files, readRule).map(file => file.path)).toEqual(expected);
});

test('evaluates byte patterns without decoding the rule as UTF-8', () => {
  const raw = Buffer.concat([Buffer.from('[a'), Buffer.from([0xff]), Buffer.from('].tmp\n')]);
  expect(eligibleChanges([add('a.tmp'), add('b.tmp')], () => raw).map(file => file.path)).toEqual(['b.tmp']);
});

test('distinguishes directory-only rules for absent paths and applies workspace case rules', () => {
  const files = [add('file.log'), add('absent.log', directoryMode), add('absent.log/inside'), add('camel.CASE')];
  const selected = eligibleChanges(files, rules({ '.gitignore': '*.log/\n*.case\n' }));
  expect(selected.map(file => file.path)).toEqual(process.platform === 'win32' ? ['file.log'] : ['file.log', 'camel.CASE']);
});

test('preserves edits, deletes and known versioned restores without reading ignore rules', () => {
  const changed: FileDelta = { ...add('edit.log'), before: image('edit.log'), after: { ...image('edit.log'), object: 'b'.repeat(64) } };
  const files = [changed, remove('removed.log'), add('old.log')];
  const unreadable = () => { throw new Error('unexpected rule read'); };
  expect(eligibleChanges(files, unreadable, undefined, new Set([pathKey('old.log')]))).toEqual(files);
  expect(() => eligibleChanges([add('untracked.log')], unreadable)).toThrow('unexpected rule read');
});

test('rejects unsupported path names instead of interpreting or materializing them', () => {
  for (const path of ['../escaped', '/absolute', 'dir/../../escaped', 'win\\name', 'dir/.git/info', '.omp/conductor/private', 'bad*path']) {
    expect(() => eligibleChanges([add(path)], () => { throw new Error('unexpected rule read'); })).toThrow('Unsupported');
  }
});

test('drops both ends of an ignored file move and only the scaffolding that became empty', () => {
  const files = [remove('source.txt', undefined, 'moved'), add('outer', directoryMode), add('outer/move', directoryMode),
    add('outer/move/result.log', undefined, 'moved'), add('outer/left', directoryMode), add('outer/left/empty', directoryMode),
    add('outer/only-ignored', directoryMode), add('outer/only-ignored/nested', directoryMode), add('outer/only-ignored/nested/ignored.log'),
    add('outer/source-copy.txt')];
  const kept = eligibleChanges(files, rules({ '.gitignore': '*.log\n' }));
  expect(kept).toEqual([files[1]!, files[4]!, files[5]!, files[9]!]);
  expect(files.map(file => file.path)).toContain('source.txt');
  expect(files[3]!.after?.fileId).toBe('moved');
});

test('drops a directory move atomically when a relocated child is ignored', () => {
  const files = [remove('source', directoryMode, 'directory'), remove('source/keep.txt', undefined, 'keep'),
    remove('source/generated.log', undefined, 'log'), add('outer', directoryMode),
    add('outer/renamed', directoryMode, 'directory'), add('outer/renamed/keep.txt', undefined, 'keep'),
    add('outer/renamed/generated.log', undefined, 'log'), add('outer/sibling.txt')];
  expect(eligibleChanges(files, rules({ '.gitignore': '/outer/renamed/*.log\n' }))).toEqual([files[3]!, files[7]!]);
  expect(eligibleChanges(files, rules({ '.gitignore': '/outer/renamed/\n' }), undefined,
    new Set([pathKey('outer/renamed/keep.txt')]))).toEqual([files[3]!, files[7]!]);
});

test('keeps an ignored scaffold only when the selection retains a descendant', () => {
  const dir = add('build', directoryMode);
  const known = add('build/known.log');
  const ignored = add('build/output.bin');
  const readRule = rules({ '.gitignore': '/build/\n' });
  const knownFiles = new Set([pathKey(known.path)]);
  const knownDirectory = new Set([pathKey(dir.path), ...knownFiles]);
  expect(eligibleChanges([dir, known, ignored], readRule, undefined, knownFiles)).toEqual([dir, known]);
  expect(eligibleChanges([dir, ignored], readRule, undefined, knownDirectory)).toEqual([]);
  expect(eligibleChanges([dir], readRule, undefined, knownDirectory)).toEqual([dir]);
});

test('checks frozen and live rules independently, without reclassifying the real index', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-ignore-test-'));
  try {
    git(root, ['init', '-q', '--template=']).check();
    const project = join(root, 'project');
    mkdirSync(join(project, 'tracked'), { recursive: true });
    mkdirSync(join(project, 'replace'));
    mkdirSync(join(project, 'build'));
    const rootRules = '/project/live.log\n/project/nested/\n/project/tracked/\n/project/replace\n/project/build/\n/project/indexed-file/\n';
    writeFileSync(join(root, '.gitignore'), rootRules);
    writeFileSync(join(project, 'tracked', 'index.log'), 'indexed user content');
    writeFileSync(join(project, 'replace', 'child'), 'index does not track the ancestor as a file');
    writeFileSync(join(project, 'build', 'user.txt'), 'unrelated staged sibling');
    writeFileSync(join(project, 'indexed-file'), 'not an indexed directory');
    git(root, ['-c', 'core.autocrlf=false', 'add', '-f', '--',
      'project/tracked/index.log', 'project/replace/child', 'project/build/user.txt', 'project/indexed-file']).check();
    rmSync(join(project, 'replace'), { recursive: true });
    rmSync(join(project, 'indexed-file'));
    const index = join(root, '.git', 'index');
    const originalIndex = readFileSync(index);
    const files = [add('frozen.log'), add('live.log'), add('unignored.txt'), add('tracked', directoryMode),
      add('tracked/index.log'), add('tracked/untracked.log'), add('nested', directoryMode), add('replace'),
      add('build', directoryMode), add('build/output.bin'), add('indexed-file', directoryMode)];
    const readRule = rules({ '.gitignore': '/frozen.log\n!/live.log\n/tracked/\n' });
    expect(eligibleChanges(files, readRule, { worktree: root, scope: 'project' })).toEqual([files[2]!, files[3]!, files[4]!]);
    expect(readFileSync(index)).toEqual(originalIndex);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(rootRules);
    expect(readFileSync(join(project, 'tracked', 'index.log'), 'utf8')).toBe('indexed user content');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
