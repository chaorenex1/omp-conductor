import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { assertPublicationInput, assertWorktreePublicationClear, guardWorktreePublication,
  readPublicationGitInput } from '../src/publication/publication-input.ts';

test('staged changes canceled on disk are independent, and index drift invalidates an unsupported-path query', () => {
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
    const input = readPublicationGitInput(baseline);
    expect(input.head).toBe(baseline.head);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
    expect(readFileSync(join(root, path), 'utf8')).toBe(original);
    git(root, ['add', '--', path]).check();
    expect(() => assertPublicationInput(baseline, input)).toThrow('STALE_GIT_INPUT');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a first commit invalidates an in-flight Git input even when the index stays absent', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-unborn-input-'));
  try {
    git(root, ['init', '-b', 'main']).check();
    const baseline = prepareBaseline(root);
    const input = readPublicationGitInput(baseline);
    expect(input).toEqual({ head: null, index: null });
    assertPublicationInput(baseline, input);
    const tree = git(root, ['mktree'], { input: Buffer.alloc(0) }).text();
    const head = git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit-tree', tree, '-m', 'first']).text();
    git(root, ['update-ref', 'refs/heads/main', head]).check();
    expect(readPublicationGitInput(baseline)).toEqual({ head, index: null });
    expect(() => assertPublicationInput(baseline, input)).toThrow('STALE_GIT_INPUT');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const posix = test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin');

posix('unsupported-path eligibility observes the linked worktree and rejects a byte-identical replacement of its index', () => {
  const dir = mkdtempSync(join(tmpdir(), 'conductor-posix-git-input-'));
  try {
    const root = join(dir, 'primary'), linked = join(dir, 'linked');
    git(dir, ['init', '-b', 'main', '--template=', root]).check();
    writeFileSync(join(root, 'source.txt'), 'linked worktree input\n');
    git(root, ['add', '--', 'source.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'initial']).check();
    git(root, ['worktree', 'add', '-b', 'linked', linked]).check();
    const baseline = prepareBaseline(linked);
    const { indexPath } = baseline.repository;
    const input = readPublicationGitInput(baseline);
    const replacement = `${indexPath}.replacement`;
    writeFileSync(replacement, readFileSync(indexPath));
    renameSync(replacement, indexPath);
    const replaced = readPublicationGitInput(baseline);
    expect(replaced.head).toBe(input.head);
    expect(() => assertPublicationInput(baseline, input)).toThrow('STALE_GIT_INPUT');
  } finally { rmSync(dir, { recursive: true, force: true }); }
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
