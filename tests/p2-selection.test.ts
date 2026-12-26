import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { directoryIdentity, git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { ContributionError } from '../src/workspace/checkpoints.ts';
import { contributionObjects, overlayTree, treeDeltas } from '../src/collaboration/contribution-replay.ts';
import type { DeliveryEntry } from '../src/delivery/delivery-git.ts';
import { buildGitCandidate, readGitFreezeInput } from '../src/delivery/freeze-git.ts';

const source = 'first=0\nnorth anchor\nsecond=0\nsouth anchor\nthird=0\nwest anchor\nfourth=0\n';
const file = (text: string, mode = 0o100644) => ({ mode, bytes: Buffer.from(text) });

function write(root: string, path: string, body: string) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
}

function commit(root: string, ...paths: string[]) {
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture',
    ...(paths.length ? ['--', ...paths] : [])]).check();
}

function fixture(files: Record<string, string>, check: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'omp-p2-selection-'));
  try {
    git(root, ['init', '-b', 'fixture']).check();
    git(root, ['config', 'core.autocrlf', 'false']).check();
    for (const [path, text] of Object.entries(files)) write(root, path, text);
    git(root, ['add', '--', ...Object.keys(files)]).check();
    commit(root);
    check(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function selection(baseline: Baseline, changes: Record<string, DeliveryEntry['commit']>) {
  const objects = contributionObjects(baseline.root);
  const original = overlayTree(baseline.entries, []);
  const main = overlayTree(baseline.entries, Object.entries(changes).map(([path, image]) => image ?
    { path, mode: image.mode, size: image.bytes.length, object: objects.write(image.bytes) } :
    { path, mode: 0, size: 0, object: null }));
  const files = treeDeltas(original, main);
  return (entries?: DeliveryEntry[], approval?: string) => {
    const input = readGitFreezeInput(baseline, files);
    const physical = new Map(files.map(delta => [delta.path, { afterIdentity: input.identities.get(delta.path) ?? null,
      parentIdentity: directoryIdentity(dirname(join(baseline.root, delta.path))) }]));
    return buildGitCandidate(baseline, input, main, files, physical, undefined, { entries, approval });
  };
}

function overlap(run: () => unknown) {
  try { run(); } catch (error) {
    if (error instanceof ContributionError && error.code === 'USER_LAYER_OVERLAP') {
      const evidence = error.evidence as { path: string; layer?: string; approval?: string; ranges?: unknown[] };
      return evidence;
    }
    throw error;
  }
  throw new Error('Expected selection to block on a staged overlap');
}

test('P2 authorizes exact scoped overlaps as one decision and keeps both other user layers', () => fixture({
  'project/a.txt': source, 'project/b.txt': 'value=0\n', 'outside.txt': 'original\n', '.gitignore': '*.swp\n',
}, root => {
  const project = join(root, 'project');
  const baseline = prepareBaseline(project);
  const c = source.replace('third=0', 'third=2').replace('fourth=0', 'fourth=3');
  const i = source.replace('first=0', 'first=staged').replace('third=0', 'third=2');
  const w = i.replace('second=0', 'second=unstaged').replace('fourth=0', 'fourth=3');
  write(project, 'a.txt', i);
  write(project, 'b.txt', 'value=1\n');
  write(root, 'outside.txt', 'other staged\n');
  git(root, ['add', '--', 'project/a.txt', 'project/b.txt', 'outside.txt']).check();
  write(project, 'a.txt', w);
  write(project, 'build/generated.txt', 'untracked generated\n');
  write(project, 'ignored.swp', 'ignored\n');
  write(project, 'local.txt', 'untracked user input\n');
  const indexBefore = readFileSync(baseline.repository.indexPath);
  const select = selection(baseline, { 'a.txt': file(c), 'b.txt': file('value=1\n') });
  const entries: DeliveryEntry[] = [];
  const proposal = overlap(() => select(entries));
  const third = source.indexOf('third=0') + 'third='.length;
  const shifted = i.indexOf('third=2') + 'third='.length;
  expect(proposal).toEqual({ path: 'project/a.txt', approval: expect.stringMatching(/^[0-9a-f]{64}$/), ranges: [
    { path: 'project/a.txt', kind: 'content', parent: [third, third + 1], candidate: [third, third + 1], index: [shifted, shifted + 1] },
    { path: 'project/b.txt', kind: 'content', parent: [6, 7], candidate: [6, 7], index: [6, 7] },
  ] });
  const changedCandidate = selection(baseline, { 'a.txt': file(source.replace('third=0', 'third=2')), 'b.txt': file('value=1\n') });
  const changed = overlap(() => changedCandidate(entries, proposal.approval));
  expect(changed.ranges).toEqual(proposal.ranges!);
  expect(changed.approval).not.toBe(proposal.approval);
  expect(entries).toEqual([]);
  const result = select(entries, proposal.approval);
  const future = i.replace('fourth=0', 'fourth=3');
  expect(entries).toEqual([
    { path: 'project/a.txt', commit: file(c), index: file(future) },
    { path: 'project/b.txt', commit: file('value=1\n'), index: file('value=1\n') },
  ]);
  expect(result.stagedPaths).toEqual(['a.txt']);
  expect(result.unstagedPaths).toEqual(['a.txt']);
  expect(result.untrackedPaths).toEqual(['local.txt']);
  expect(readFileSync(baseline.repository.indexPath)).toEqual(indexBefore);
  expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe(w);
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
}), 15_000);

test('P2 refuses an approval after either index or work input drifts and rechecks after unstaging', () => fixture({
  'source.txt': source, 'other.txt': 'original\n',
}, root => {
  const baseline = prepareBaseline(root);
  const c = source.replace('third=0', 'third=2');
  write(root, 'source.txt', c);
  git(root, ['add', '--', 'source.txt']).check();
  const select = selection(baseline, { 'source.txt': file(c) });
  const entries: DeliveryEntry[] = [];
  const first = overlap(() => select(entries));
  write(root, 'other.txt', 'modified user\n');
  const workDrift = overlap(() => select(entries, first.approval));
  expect(workDrift.approval).not.toBe(first.approval);
  expect(workDrift.ranges).toEqual(first.ranges!);
  git(root, ['add', '--', 'other.txt']).check();
  const indexDrift = overlap(() => select(entries, workDrift.approval));
  expect(indexDrift.approval).not.toBe(workDrift.approval);
  expect(entries).toEqual([]);
  git(root, ['reset', 'HEAD', '--', 'source.txt']).check();
  expect(() => select(entries, indexDrift.approval)).toThrow(/STALE_GIT_INPUT.*obsolete approval/);
  expect(entries).toEqual([]);
  expect(select(entries).stagedPaths).toEqual(['other.txt']);
  expect(entries).toEqual([{ path: 'source.txt', commit: file(c), index: file(c) }]);
}), 15_000);

test('P2 excludes wholly and partly user-committed team work, then reaches no_change', () => fixture({
  'already.txt': 'old\n', 'mixed.txt': source,
}, root => {
  const baseline = prepareBaseline(root);
  const partial = source.replace('third=0', 'third=2');
  const c = partial.replace('fourth=0', 'fourth=3');
  write(root, 'already.txt', 'team\n');
  write(root, 'mixed.txt', partial);
  commit(root, 'already.txt', 'mixed.txt');
  const i = partial.replace('first=0', 'first=1');
  const future = i.replace('fourth=0', 'fourth=3');
  write(root, 'mixed.txt', i);
  git(root, ['add', '--', 'mixed.txt']).check();
  const w = future.replace('second=0', 'second=1');
  write(root, 'mixed.txt', w);
  const select = selection(baseline, { 'already.txt': file('team\n'), 'mixed.txt': file(c) });
  const entries: DeliveryEntry[] = [];
  expect(select(entries).paths).toEqual(['mixed.txt']);
  expect(entries).toEqual([{ path: 'mixed.txt', commit: file(c), index: file(future) }]);
  write(root, 'mixed.txt', c);
  commit(root, 'mixed.txt');
  write(root, 'mixed.txt', i.replace('fourth=0', 'fourth=3'));
  git(root, ['add', '--', 'mixed.txt']).check();
  write(root, 'mixed.txt', w);
  const empty: DeliveryEntry[] = [];
  const result = select(empty);
  expect(result.tree).toBe(git(root, ['rev-parse', 'HEAD^{tree}']).text());
  expect(result.paths).toEqual([]);
  expect(empty).toEqual([]);
  expect(result.stagedPaths).toEqual(['mixed.txt']);
  expect(result.unstagedPaths).toEqual(['mixed.txt']);
}), 15_000);

test('P2 does not mistake a staged change canceled on disk for a safe overlap', () => fixture({ 'source.txt': source }, root => {
  write(root, 'source.txt', source.replace('first=0', 'first=1'));
  git(root, ['add', '--', 'source.txt']).check();
  write(root, 'source.txt', source);
  const baseline = prepareBaseline(root);
  const sameSpot = source.replace('first=0', 'first=2');
  write(root, 'source.txt', sameSpot);
  const reject = selection(baseline, { 'source.txt': file(sameSpot) });
  const entries: DeliveryEntry[] = [];
  expect(overlap(() => reject(entries)).approval).toBeUndefined();
  expect(entries).toEqual([]);
  const disjoint = source.replace('third=0', 'third=2');
  write(root, 'source.txt', disjoint);
  const result = selection(baseline, { 'source.txt': file(disjoint) })(entries);
  expect(entries).toEqual([{ path: 'source.txt', commit: file(disjoint), index: file(disjoint.replace('first=0', 'first=1')) }]);
  expect(result.stagedPaths).toEqual(['source.txt']);
  expect(result.unstagedPaths).toEqual(['source.txt']);
}));

test('P2 attributes identical staged creations and deletions only with whole-path approval', () => fixture({ 'old.txt': 'old\n' }, root => {
  const baseline = prepareBaseline(root);
  rmSync(join(root, 'old.txt'));
  write(root, 'new.txt', 'new\n');
  git(root, ['add', '-A']).check();
  const select = selection(baseline, { 'new.txt': file('new\n'), 'old.txt': null });
  const entries: DeliveryEntry[] = [];
  const proposal = overlap(() => select(entries));
  expect(proposal.ranges).toEqual([
    { path: 'new.txt', kind: 'add', mode: 0o100644, size: 4 },
    { path: 'old.txt', kind: 'delete', mode: 0o100644, size: 4 },
  ]);
  expect(select(entries, proposal.approval).stagedPaths).toEqual([]);
  expect(entries).toEqual([
    { path: 'new.txt', commit: file('new\n'), index: file('new\n') },
    { path: 'old.txt', commit: null, index: null },
  ]);
}));

test('P2 separates executable mode from staged and unstaged content on the same path', () => fixture({ 'source.txt': source }, root => {
  const baseline = prepareBaseline(root);
  const mode = 0o100755;
  const staged = source.replace('first=0', 'first=1');
  write(root, 'source.txt', staged);
  if (process.platform !== 'win32') chmodSync(join(root, 'source.txt'), 0o755);
  git(root, ['add', '--chmod=+x', '--', 'source.txt']).check();
  write(root, 'source.txt', staged.replace('second=0', 'second=1'));
  const select = selection(baseline, { 'source.txt': file(source, mode) });
  const entries: DeliveryEntry[] = [];
  const proposal = overlap(() => select(entries));
  expect(proposal.ranges).toEqual([{ path: 'source.txt', kind: 'mode', before: 0o100644, after: mode }]);
  const result = select(entries, proposal.approval);
  expect(entries).toEqual([{ path: 'source.txt', commit: file(source, mode), index: file(staged, mode) }]);
  expect(result.stagedPaths).toEqual(['source.txt']);
  expect(result.unstagedPaths).toEqual(['source.txt']);
}));

test('P2 withholds authority when an identical staged insertion has ambiguous byte coordinates', () => fixture({ 'source.txt': 'value=aa\n' }, root => {
  const baseline = prepareBaseline(root);
  write(root, 'source.txt', 'value=aaa\n');
  git(root, ['add', '--', 'source.txt']).check();
  const select = selection(baseline, { 'source.txt': file('value=aaa\n') });
  const entries: DeliveryEntry[] = [];
  expect(overlap(() => select(entries))).toEqual({ path: 'source.txt', layer: 'the current user index' });
  expect(entries).toEqual([]);
}));
