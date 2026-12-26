import { strict as assert } from 'node:assert';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Fixture, Json } from './p0-driver.ts';
import { object, string } from './p1-live-driver.ts';

export function worktreeTokens(f: Fixture, label: string, paths: string[]) {
  const tokens = Object.fromEntries(paths.map(path => {
    const s = statSync(join(f.cwd, path), { bigint: true });
    return [path, `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`];
  }));
  f.evidence.snapshot('files', { label, tokens });
  return tokens;
}

/** Observe the receipt against Git's real target, ancestry, tree and blob contents. */
export function assertCommitted(f: Fixture, delivery: Json, before: Json, tree: string, message: string,
  expected: Record<string, string>) {
  const parent = string(before.head);
  const commit = string(delivery.commit);
  const target = string(before.ref);
  assert.equal(delivery.state, 'committed', JSON.stringify(delivery));
  assert.equal(delivery.closed, true);
  assert.equal(delivery.parent, parent);
  assert.equal(delivery.tree, tree);
  assert.equal(delivery.targetRef, target);
  assert.equal(delivery.userLayersVerified, true);
  assert.equal(delivery.pushed, false);
  assert.notEqual(commit, parent);
  const parentLine = f.git('rev-list', '--parents', '-n', '1', commit).trim();
  assert.equal(parentLine, `${commit} ${parent}`, 'Final history does not have exactly one expected parent');
  const actualTree = f.git('rev-parse', `${commit}^{tree}`).trim();
  assert.equal(actualTree, tree);
  assert.equal(f.git('show', '-s', '--format=%B', commit).trim(), message);
  const paths = f.git('diff-tree', '--no-commit-id', '-r', '--name-only', parent, commit).trim().split('\n').sort();
  assert.deepEqual(paths, Object.keys(expected).sort());
  const blobs = Object.fromEntries(paths.map(path => [path, f.git('show', `${commit}:${path}`)]));
  assert.deepEqual(blobs, expected);
  const actual = f.gitState('verified-real-git-delivery');
  assert.equal(actual.ref, target);
  assert.equal(actual.head, commit);
  assert.equal(actual.refs, `${commit} ${target}`, 'Delivery modified more than one real ref');
  assert.deepEqual(actual.ancestry, [parentLine, ...(before.ancestry as string[])]);
  assert.deepEqual(actual.untracked, before.untracked);
  f.evidence.snapshot('git', { label: 'independently-read-parent-tree-and-blobs', parent, tree: actualTree, commit, target, blobs,
    verification: object(delivery.freeze).binding });
  return actual;
}
