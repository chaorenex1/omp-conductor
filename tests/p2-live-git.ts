import { strict as assert } from 'node:assert';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { shell, type Fixture, type Json } from './p0-driver.ts';
import { marked, native, string } from './p1-live-driver.ts';

export const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Both observations and the commit run in the coordinator's real project through native bash. */
export function* commitWorktree(message: string, label: string) {
  yield* native(marked(shell(
    'git symbolic-ref HEAD && git rev-parse HEAD && git ls-files -s -- . && git -c diff.autoRefreshIndex=false diff HEAD -- . && git ls-files --others --exclude-standard -- .'
  ), `${label}-inspect`));
  yield* native(marked(shell(`git add -A -- . && git commit --only -m ${quote(message)} -- .`), label));
  const verification = yield* native(marked(shell(
    'git symbolic-ref HEAD && git rev-parse HEAD "HEAD^" "HEAD^{tree}"'
  ), `${label}-verify`));
  const [targetRef, commit, parent, tree] = verification.trim().split(/\r?\n/);
  assert.match(string(targetRef), /^refs\/heads\//);
  for (const oid of [commit, parent, tree]) assert.match(string(oid), /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
  return { state: 'committed', targetRef: targetRef!, commit: commit!, parent: parent!, tree: tree! };
}

export function* assertNoNetWorktreeChanges(label: string) {
  const output = yield* native(marked(shell(
    'git -c diff.autoRefreshIndex=false diff --quiet HEAD -- . && others=$(git ls-files --others --exclude-standard -- .) && test -z "$others" && printf "NET_WORKTREE_UNCHANGED\\n"'
  ), label));
  assert.match(output, /NET_WORKTREE_UNCHANGED/);
}

export function worktreeTokens(f: Fixture, label: string, paths: string[]) {
  const tokens = Object.fromEntries(paths.map(path => {
    const s = statSync(join(f.cwd, path), { bigint: true });
    return [path, `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`];
  }));
  f.evidence.snapshot('files', { label, tokens });
  return tokens;
}

/** Independently compare the coordinator's observations with actual refs, ancestry and blobs. */
export function assertCommitted(f: Fixture, delivery: Json, before: Json, tree: string, message: string,
  expected: Record<string, string | null>, untracked = before.untracked) {
  const parent = string(before.head);
  const commit = string(delivery.commit);
  const target = string(before.ref);
  assert.equal(delivery.state, 'committed', JSON.stringify(delivery));
  assert.equal(delivery.parent, parent);
  assert.equal(delivery.tree, tree);
  assert.equal(delivery.targetRef, target);
  assert.notEqual(commit, parent);
  const parentLine = f.git('rev-list', '--parents', '-n', '1', commit).trim();
  assert.equal(parentLine, `${commit} ${parent}`, 'Final history does not have exactly one expected parent');
  const actualTree = f.git('rev-parse', `${commit}^{tree}`).trim();
  assert.equal(actualTree, tree);
  assert.equal(f.git('show', '-s', '--format=%B', commit).trim(), message);
  const paths = f.git('diff-tree', '--no-commit-id', '--no-renames', '-r', '--name-only', '-z', parent, commit).split('\0').filter(Boolean).sort();
  assert.deepEqual(paths, Object.keys(expected).sort());
  const present = new Set(f.git('ls-tree', '-r', '--name-only', '-z', commit).split('\0'));
  const blobs = Object.fromEntries(paths.map(path => [path, present.has(path) ? f.git('show', `${commit}:${path}`) : null]));
  assert.deepEqual(blobs, expected);
  const actual = f.gitState('verified-real-git-delivery');
  assert.equal(actual.ref, target);
  assert.equal(actual.head, commit);
  assert.equal(actual.refs, `${commit} ${target}`, 'Delivery modified more than one real ref');
  assert.deepEqual(actual.ancestry, [parentLine, ...(before.ancestry as string[])]);
  assert.deepEqual(actual.untracked, untracked);
  f.evidence.snapshot('git', { label: 'independently-read-parent-tree-and-blobs', parent, tree: actualTree, commit, target, blobs });
  return actual;
}
