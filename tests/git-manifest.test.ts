import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { readBaselineRecord } from '../src/baseline/baseline-capture.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { collectGitManifests, encodeBaselineRecord, expandBaselineRecord, verifyBaselineBinding } from '../src/baseline/git-manifest.ts';
import { commit, file, git, repository, sandbox } from './fixtures/git-baseline.ts';

function archive(path = ':memory:') {
  const db = new Database(path, { create: true, strict: true });
  db.exec(`CREATE TABLE workspace_baselines (goal_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE workspace_baseline_payloads (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, payload TEXT NOT NULL)`);
  return db;
}

function stage(db: Database, goal: string, baseline: Baseline, accepted = true) {
  return db.transaction(() => {
    const payload = encodeBaselineRecord(db, baseline, goal);
    db.run('INSERT INTO workspace_baseline_payloads VALUES (?,?,?)', [goal, goal, payload]);
    if (accepted) db.run('INSERT INTO workspace_baselines VALUES (?,?)', [goal, `capture:${goal}`]);
    return payload;
  }).immediate();
}

test('same scoped commit shares one directory across rule, branch and index changes and reopens byte-for-byte', () => {
  using scratch = sandbox();
  const root = scratch.folder();
  repository(root, { '.gitignore': 'committed', 'src/lib/tool.sh': 'echo hello', 'src/lib/nested/file': 'nested', 'src.txt': 'plain' });
  git(root, 'update-index', '--chmod=+x', '.gitignore', 'src/lib/tool.sh');
  commit(root);
  file(root, '.gitignore', 'local\r\n!exception');
  const first = prepareBaseline(root);
  git(root, 'switch', '-qc', 'second');
  file(root, 'src.txt', 'staged');
  git(root, 'add', 'src.txt');
  file(root, '.gitignore', '');
  const second = prepareBaseline(root);
  rmSync(join(root, '.gitignore'));
  const fallback = prepareBaseline(root);
  expect(first.index.fingerprint).not.toBe(second.index.fingerprint);
  expect(first.tree).not.toBe(second.tree);
  expect(second.gitBaseline?.overlay).toMatchObject({ mode: 0o100755, size: 0 });
  expect(fallback.gitBaseline?.overlay).toBeUndefined();
  const path = join(scratch.dir, 'state.db');
  {
    using db = archive(path);
    for (const [goal, baseline] of Object.entries({ first, second, fallback })) {
      const payload = stage(db, goal, baseline);
      expect(payload).not.toContain('src/lib');
      expect(payload).not.toContain('"entries"');
      expect(db.query(`SELECT json_extract(payload,'$.worktreeCapabilities') AS capabilities,
        json_extract(payload,'$.diskIdentities') AS identities,json_extract(payload,'$.gitBaseline.version') AS version,
        json_extract(payload,'$.index.fingerprint') AS fingerprint,json_extract(payload,'$.headTree.tree') AS headTree,
        json_array_length(payload,'$.workingTree.exclusions') AS exclusions FROM workspace_baseline_payloads WHERE goal_id=?`).get(goal))
        .toEqual({ capabilities: JSON.stringify(baseline.worktreeCapabilities), identities: '{}', version: 1,
          fingerprint: baseline.index.fingerprint, headTree: baseline.headTree.tree, exclusions: 0 });
    }
    expect(db.query('SELECT payload FROM workspace_git_manifests').all()).toEqual([{ payload: JSON.stringify(first.headTree) }]);
  }
  rmSync(root, { recursive: true });
  using reopened = new Database(path, { readonly: true, strict: true });
  for (const [goal, baseline] of Object.entries({ first, second, fallback })) {
    expect(readBaselineRecord(reopened, goal)?.payload).toBe(JSON.stringify(baseline));
  }
}, 15_000);

test('swapping goal payloads with the same commit and effective tree cannot exchange branch or index metadata', () => {
  using scratch = sandbox();
  const root = scratch.folder();
  repository(root, { tracked: 'base' });
  const first = prepareBaseline(root);
  git(root, 'switch', '-qc', 'other');
  file(root, 'tracked', 'staged on other');
  git(root, 'add', 'tracked');
  const second = prepareBaseline(root);
  expect(first.head).toBe(second.head);
  expect(first.tree).toBe(second.tree);
  expect(first.targetRef).not.toBe(second.targetRef);
  expect(first.index.fingerprint).not.toBe(second.index.fingerprint);
  using db = archive();
  const a = stage(db, 'a', first);
  const b = stage(db, 'b', second);
  expect(db.query('SELECT id FROM workspace_git_manifests').all()).toHaveLength(1);
  verifyBaselineBinding(db, a, 'a');
  verifyBaselineBinding(db, b, 'b');
  db.run(`UPDATE workspace_baseline_payloads SET payload=CASE goal_id WHEN 'a' THEN ? ELSE ? END`, [b, a]);
  expect(() => verifyBaselineBinding(db, b, 'a')).toThrow(/Corrupt Git manifest or baseline binding/);
  expect(() => readBaselineRecord(db, 'a')).toThrow(/Corrupt Git manifest or baseline binding/);
  expect(() => readBaselineRecord(db, 'b')).toThrow(/Corrupt Git manifest or baseline binding/);
}, 15_000);

test('empty HEAD and local-only overlay are isolated by repository and scope; collection retains staged and accepted bindings', () => {
  using scratch = sandbox();
  const root = scratch.folder();
  repository(root);
  file(root, 'nested/.gitignore', 'child');
  const empty = prepareBaseline(root);
  file(root, '.gitignore', 'root');
  const local = prepareBaseline(root);
  const child = prepareBaseline(join(root, 'nested'));
  const otherRoot = scratch.folder('other');
  repository(otherRoot);
  const other = prepareBaseline(otherRoot);
  using db = archive();
  const first = stage(db, 'empty', empty);
  const pending = stage(db, 'local', local, false);
  stage(db, 'child', child);
  stage(db, 'other', other);
  expect(JSON.parse(first).gitBaseline.manifest).toBe(JSON.parse(pending).gitBaseline.manifest);
  expect(db.query('SELECT id FROM workspace_git_manifests').all()).toHaveLength(3);
  expect(expandBaselineRecord(db, first, 'empty')).toBe(JSON.stringify(empty));
  const remove = db.transaction((goal: string) => {
    db.run('DELETE FROM workspace_baselines WHERE goal_id=?', [goal]);
    db.run('DELETE FROM workspace_baseline_payloads WHERE goal_id=?', [goal]);
    collectGitManifests(db);
  });
  remove.immediate('empty');
  expect(expandBaselineRecord(db, pending, 'local')).toBe(JSON.stringify(local));
  remove.immediate('local');
  expect(() => expandBaselineRecord(db, pending, 'local')).toThrow(/Missing shared Git manifest/);
  expect(() => verifyBaselineBinding(db, pending, 'local')).toThrow(/Missing shared Git manifest/);
  expect(readBaselineRecord(db, 'child')?.payload).toBe(JSON.stringify(child));
  expect(readBaselineRecord(db, 'other')?.payload).toBe(JSON.stringify(other));
}, 15_000);

test('a failed acceptance rolls back its manifest; corrupt bindings and conflicting shared contents fail closed', () => {
  using scratch = sandbox();
  const root = scratch.folder();
  repository(root, { 'a.txt': 'committed' });
  file(root, '.gitignore', 'local');
  const baseline = prepareBaseline(root);
  using db = archive();
  const payload = stage(db, 'one', baseline);
  const bad = JSON.parse(payload);
  bad.gitBaseline.overlay.size++;
  expect(() => expandBaselineRecord(db, JSON.stringify(bad), 'one')).toThrow(/Corrupt Git manifest/);
  const wrongScope = JSON.parse(payload);
  wrongScope.repository.scope = 'outside';
  expect(() => expandBaselineRecord(db, JSON.stringify(wrongScope), 'one')).toThrow(/Invalid Git manifest binding/);
  file(root, 'a.txt', 'new commit');
  git(root, 'add', 'a.txt');
  commit(root);
  const next = prepareBaseline(root);
  expect(() => stage(db, 'one', next)).toThrow(/UNIQUE/);
  expect(db.query('SELECT id FROM workspace_git_manifests').all()).toHaveLength(1);
  expect(() => stage(db, 'invalid', { ...baseline, entries: [] })).toThrow(/Invalid Git baseline tree/);
  db.run(`UPDATE workspace_git_manifests SET payload=json_set(payload,'$.entries[0].oid',?)`, ['0'.repeat(baseline.head!.length)]);
  expect(() => verifyBaselineBinding(db, payload, 'one')).toThrow(/Corrupt Git manifest/);
  expect(() => readBaselineRecord(db, 'one')).toThrow(/Corrupt Git manifest/);
  expect(() => stage(db, 'two', baseline)).toThrow(/Conflicting shared Git manifest/);
  expect(() => readBaselineRecord(db, 'one')).toThrow(/Corrupt Git manifest/);
});

test('historical snapshots preserve independent disk and index images without any manifest schema', () => {
  using scratch = sandbox();
  const root = scratch.folder();
  repository(root, { tracked: 'base' });
  file(root, 'tracked', 'staged');
  git(root, 'add', 'tracked');
  file(root, 'tracked', 'disk');
  file(root, 'gitBaseline', 'local only');
  const legacy = prepareBaseline(root, { legacyCapture: true });
  using db = archive();
  const payload = stage(db, 'legacy', legacy);
  expect(payload).toBe(JSON.stringify(legacy));
  expect(readBaselineRecord(db, 'legacy')?.payload).toBe(payload);
  expect(expandBaselineRecord(db, ` ${payload}\n`, 'legacy')).toBe(` ${payload}\n`);
  expect(() => verifyBaselineBinding(db, payload, 'legacy')).toThrow(/Invalid Git manifest binding/);
  expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_git_manifests'").get()).toBeNull();
});
