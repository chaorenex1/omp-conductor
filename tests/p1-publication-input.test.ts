import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline-git.ts';
import { prepareBaseline } from '../src/baseline.ts';
import { contributionObjects, overlayTree, type FileDelta } from '../src/contribution-replay.ts';
import { assertWorktreePublicationClear, checkPublicationInput, guardWorktreePublication } from '../src/publication-input.ts';

test('two user layers that cancel on disk block overlapping edits, not a disjoint change in the same file', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-user-layers-'));
  const path = 'source.txt';
  const original = 'one=0\nseparator: north\nthree=0\n';
  try {
    git(root, ['init', '-b', 'fixture']).check();
    writeFileSync(join(root, path), original);
    git(root, ['add', '--', path]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    writeFileSync(join(root, path), original.replace('one=0', 'one=1'));
    git(root, ['add', '--', path]).check();
    writeFileSync(join(root, path), original);
    const baseline = prepareBaseline(root);
    const index = readFileSync(baseline.repository.indexPath);
    const work = overlayTree(baseline.entries, []);
    const from = work.get(path)!;
    const objects = contributionObjects(root);
    const change = (key: string): FileDelta => {
      const buffer = Buffer.from(original.replace(`${key}=0`, `${key}=2`));
      return { path: from.path, before: from, after: { ...from, object: objects.write(buffer), size: buffer.length } };
    };
    expect(() => checkPublicationInput(baseline, work, [change('one')])).toThrow('USER_LAYER_OVERLAP');
    expect(checkPublicationInput(baseline, work, [change('three')]).head).toBe(baseline.head);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
    expect(readFileSync(join(root, path), 'utf8')).toBe(original);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a same-name ref that no longer descends from the baseline cannot authorize original writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-rewritten-target-'));
  try {
    git(root, ['init', '-b', 'fixture']).check();
    const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m'];
    writeFileSync(join(root, 'owned.txt'), 'unchanged input\n');
    git(root, ['add', '--', 'owned.txt']).check();
    git(root, [...commit, 'Original parent']).check();
    const parent = git(root, ['rev-parse', 'HEAD']).text();
    writeFileSync(join(root, 'unrelated.txt'), 'new committed content\n');
    git(root, ['add', '--', 'unrelated.txt']).check();
    git(root, [...commit, 'Starting point']).check();
    const baseline = prepareBaseline(root);
    const work = overlayTree(baseline.entries, []);
    const before = work.get('owned.txt')!;
    const bytes = Buffer.from('team edit\n');
    const after = { ...before, object: contributionObjects(root).write(bytes), size: bytes.length };
    const index = readFileSync(baseline.repository.indexPath);
    git(root, ['update-ref', 'refs/heads/preserve-starting-point', baseline.head]).check();
    git(root, ['update-ref', baseline.targetRef, parent, baseline.head]).check();

    expect(() => checkPublicationInput(baseline, work, [{ path: before.path, before, after }])).toThrow('STALE_GIT_INPUT');
    expect(git(root, ['symbolic-ref', 'HEAD']).text()).toBe(baseline.targetRef);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
    expect(readFileSync(join(root, before.path), 'utf8')).toBe('unchanged input\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== 'win32')('matches staged deletion to the retained working file with different case', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-case-layer-'));
  try {
    git(root, ['init', '-b', 'fixture']).check();
    writeFileSync(join(root, 'source.txt'), 'user bytes\n');
    git(root, ['add', '--', 'source.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    git(root, ['rm', '--cached', '--', 'source.txt']).check();
    renameSync(join(root, 'source.txt'), join(root, 'rename-temp.txt'));
    renameSync(join(root, 'rename-temp.txt'), join(root, 'SOURCE.txt'));
    const baseline = prepareBaseline(root);
    const work = overlayTree(baseline.entries, []);
    const before = work.get('SOURCE.txt')!;
    const bytes = Buffer.from('team edit\n');
    const after = { ...before, object: contributionObjects(root).write(bytes), size: bytes.length };
    expect(() => checkPublicationInput(baseline, work, [{ path: before.path, before, after }])).toThrow('USER_LAYER_OVERLAP');
    expect(readFileSync(join(root, 'SOURCE.txt'), 'utf8')).toBe('user bytes\n');
    expect(git(root, ['diff', '--cached', '--name-status']).text()).toBe('D\tsource.txt');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an unresolved durable guard blocks another scoped root in the same real worktree', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-guard-'));
  try {
    const sub = join(root, 'nested');
    mkdirSync(sub);
    writeFileSync(join(sub, 'source.txt'), 'scoped input');
    git(root, ['init', '-b', 'fixture']).check();
    git(root, ['add', '--', 'nested']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    const outer = prepareBaseline(root), nested = prepareBaseline(sub);
    const marker = { batchId: 'outer-batch', goalId: 'outer-goal', rootIdentity: outer.rootIdentity, runEpoch: 1, scope: outer.repository.scope };
    const first = guardWorktreePublication(outer, marker, () => false);
    expect(() => assertWorktreePublicationClear(nested)).toThrow('RECOVERY_REQUIRED');
    expect(() => guardWorktreePublication(nested, { ...marker, batchId: 'nested-batch', goalId: 'nested-goal',
      rootIdentity: nested.rootIdentity, scope: nested.repository.scope }, () => true)).toThrow('RECOVERY_REQUIRED');
    first.assertHeld();
    first.release();

    // A committed original goal can clear its own marker left by a caller lost after SQLite settled.
    guardWorktreePublication(outer, marker, () => false);
    const next = guardWorktreePublication(outer, { ...marker, batchId: 'next-batch' }, batch => batch === marker.batchId);
    next.release();
    assertWorktreePublicationClear(nested);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
