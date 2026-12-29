import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, type BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { contributionObjects } from '../src/collaboration/contribution-replay.ts';
import { currentRealTree } from '../src/publication/external-input.ts';
import { realIdentities } from '../src/storage/input-history.ts';
import { realIndexCoverage, realIndexIdentityPaths, realIndexPaths } from '../src/storage/real-index.ts';
import type { WorkspaceStore } from '../src/storage/workspace-store.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { gitState } from './scan-background-fixture.ts';

const directoryMode = 0o040000;
const windows = process.platform === 'win32';
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Identity is an observation of the filesystem, not a value taken from either stored index.
function diskIdentity(stat: BigIntStats) {
  return windows ? `${stat.dev}:${stat.ino}` : `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

type Image = { path: string; mode: number; size: number; object: string | null };
type OracleEntry = { entry: Image; identity: string; mtimeNs: string; ctimeNs: string; bytes?: Buffer };
type Oracle = { rootIdentity: string; paths: Map<string, OracleEntry> };

export function enumerate(root: string, options: { bytes?: true; omit?: ReadonlySet<string> } = {}): Oracle {
  const paths = new Map<string, OracleEntry>();
  const walk = (dir: string) => {
    for (const leaf of readdirSync(join(root, dir))) {
      const path = dir ? `${dir}/${leaf}` : leaf;
      if (path === '.git' || path === '.omp/conductor' || options.omit?.has(path)) continue;
      // A control-only .omp directory isn't an input. Other .omp files still are.
      if (path === '.omp' && readdirSync(join(root, path)).every(name => name === 'conductor')) continue;
      const full = join(root, path);
      const stat = lstatSync(full, { bigint: true });
      assert(stat.isDirectory() || stat.isFile(), `Unexpected fixture path ${path}`);
      const bytes = stat.isFile() ? readFileSync(full) : undefined;
      const mode = bytes ? !windows && (stat.mode & 0o100n) !== 0n ? 0o100755 : 0o100644 : directoryMode;
      paths.set(path, { entry: { path, mode, size: bytes?.length ?? 0, object: bytes ? sha256(bytes) : null },
        identity: diskIdentity(stat), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs),
        ...(options.bytes && bytes ? { bytes } : {}) });
      if (stat.isDirectory()) walk(path);
    }
  };
  walk('');
  return { rootIdentity: diskIdentity(lstatSync(root, { bigint: true })), paths };
}

export function contentChanges(before: Oracle, after: Oracle): string[] {
  const first = before.paths, second = after.paths;
  return [...new Set([...first.keys(), ...second.keys()])].filter(path => {
    const a = first.get(path)?.entry, b = second.get(path)?.entry;
    return a?.mode !== b?.mode || a?.size !== b?.size || a?.object !== b?.object;
  }).sort();
}

export function assertProjection(root: string, store: WorkspaceStore, oracle: Oracle,
  options: { issues?: string[]; reverseIdentities?: boolean; receiptPaths?: readonly string[] } = {}) {
  const baseline = store.baseline();
  const objects = contributionObjects(root);
  const expected = oracle.paths;
  store.read((board, db) => {
    const ws = board.workspace!;
    assert.equal(ws.rootIdentity, oracle.rootIdentity);
    assert.equal(ws.realIndex?.rootIdentity, oracle.rootIdentity);
    assert.equal(realIndexCoverage(board), true);
    const committed = currentRealTree(db, board, baseline);
    const shared = revisionTree(db, baseline, ws.head!, ws.goalId);
    const identities = realIdentities(db, board);
    const rows = realIndexPaths(db, board, [''], { subtrees: true });
    const live = new Map(rows.filter(row => row.entry !== null && row.path !== '').map(row => [row.path, row]));
    const paths = [...expected.keys()].sort();
    assert.deepEqual([...committed.keys()].sort(), paths, 'Confirmed real tree paths');
    assert.deepEqual([...shared.keys()].sort(), paths, 'Shared revision paths');
    assert.deepEqual([...live.keys()].sort(), paths, 'Live index paths');
    assert.deepEqual(rows.filter(row => row.issue).map(row => row.path).sort(), [...(options.issues ?? [])].sort(), 'Index blockers');
    const byIdentity = new Map<string, string[]>();
    for (const [path, image] of expected) {
      for (const [label, tree] of [['Confirmed real', committed], ['Shared revision', shared]] as const) {
        const { path: spelling, mode, size, object } = tree.get(path)!;
        assert.deepEqual({ path: spelling, mode, size, object }, image.entry, `${label} image: ${path}`);
      }
      const indexed = live.get(path)!;
      const { path: spelling, mode, size, object } = indexed.entry!;
      assert.deepEqual({ path: spelling, mode, size, object }, image.entry, `Indexed image: ${path}`);
      assert.equal(indexed.identity, image.identity, `Indexed identity: ${path}`);
      assert.equal(Object.hasOwn(identities, path) ? identities[path] : baseline.diskIdentities?.[path],
        image.identity, `Publication identity: ${path}`);
      if (!indexed.issue && image.entry.mode !== directoryMode) {
        const receiptOnly = options.receiptPaths?.includes(path);
        assert.equal(indexed.mtimeNs, receiptOnly ? undefined : image.mtimeNs, `Indexed modification stamp: ${path}`);
        assert.equal(indexed.ctimeNs, receiptOnly ? undefined : image.ctimeNs, `Indexed change stamp: ${path}`);
      }
      if (image.bytes) assert.deepEqual(objects.read(committed.get(path)!), image.bytes, `Stored object bytes: ${path}`);
      if (options.reverseIdentities && image.identity) {
        const list = byIdentity.get(image.identity) ?? [];
        list.push(path);
        byIdentity.set(image.identity, list);
      }
    }
    for (const [identity, bindings] of byIdentity) {
      assert.deepEqual(realIndexIdentityPaths(db, board, identity).sort(), bindings.sort(), `Identity lookup: ${identity}`);
    }
  });
}

export function pathIndexRepository(tracked: Record<string, string>) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-path-index-')));
  const dispose = () => rmSync(root, { recursive: true, force: true });
  try {
    git(root, ['init', '-q', '--initial-branch=fixture', '--template=']).check();
    git(root, ['config', 'core.autocrlf', 'false']).check();
    const write = (path: string, bytes: string | Buffer) => {
      const full = join(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, bytes);
    };
    write('.gitignore', 'node_modules/\n');
    for (const [path, bytes] of Object.entries(tracked)) write(path, bytes);
    git(root, ['add', '--', '.gitignore', ...Object.keys(tracked)]).check();
    git(root, ['-c', 'user.name=Index Fixture', '-c', 'user.email=index@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial']).check();
    const originalGit = gitState(root);
    return { root, write, checkGit: () => assert.deepEqual(gitState(root), originalGit), [Symbol.dispose]: dispose };
  } catch (error) { dispose(); throw error; }
}
