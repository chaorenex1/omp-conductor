import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { digest, git, identity } from '../src/baseline/baseline-git.ts';
import type { FileDelta } from '../src/collaboration/contribution-replay.ts';
import { protectDisk } from '../src/publication/protected-disk.ts';
import { planDiskDelivery } from '../src/publication/team-delivery-plan.ts';
import { writeContent } from '../src/storage/content-objects.ts';
import { openNamedTeam } from '../src/storage/workspace-store.ts';

const supported = process.platform === 'win32' ? process.arch === 'x64' :
  ['linux', 'darwin'].includes(process.platform) && ['x64', 'arm64'].includes(process.arch);

function admitGitBase(root: string) {
  const candidate = prepareBaseline(root);
  const store = openNamedTeam(root, 'DiskDelivery', 'Exercise a protected Git base');
  try {
    store.setBaseline(candidate, store.claimCoordinator('DiskOwner'));
    return { baseline: store.baseline(), pin: store.view().workspace!.gitProtection! };
  } finally { store.close(); }
}

test.skipIf(!supported).each(['loose', 'git'] as const)('guarded %s delta delivery verifies before issuance and retries only the untouched suffix', async kind => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'conductor-delta-disk-'));
  try {
    const prefix = join(root, 'a.txt');
    const target = join(root, 'z.dat');
    const user = join(root, 'user.txt');
    const initial = Buffer.from('Original controlled bytes.\r\n'.repeat(50_000));
    const fragment = Buffer.from('Replaced bytes.\r\n');
    const position = 4 * 256 * 1024 + 31;
    const output = Buffer.from(initial);
    fragment.copy(output, position);
    const expected = digest(output);
    writeFileSync(prefix, 'before\r\n');
    writeFileSync(target, initial);
    if (process.platform !== 'win32') chmodSync(target, 0o640);
    writeFileSync(user, 'committed\n');
    git(root, ['init', '--initial-branch=main', '--template=']).check();
    git(root, ['config', 'core.autocrlf', 'false']).check();
    git(root, ['add', '.']).check();
    git(root, ['-c', 'user.name=Conductor Test', '-c', 'user.email=author@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'base']).check();
    writeFileSync(user, 'staged\n');
    git(root, ['add', 'user.txt']).check();
    writeFileSync(user, 'unstaged\n');
    const admitted = kind === 'git' ? admitGitBase(root) : undefined;
    const baseline = admitted ? { ...admitted.baseline, diskIdentities: Object.fromEntries(['a.txt', 'z.dat'].map(path =>
      [path, identity(statSync(join(root, path), { bigint: true }))])) } : prepareBaseline(root, { legacyCapture: true });
    const mode = statSync(target).mode;
    const index = readFileSync(baseline.repository.indexPath);
    const head = git(root, ['rev-parse', 'HEAD']).text();
    const branch = git(root, ['symbolic-ref', 'HEAD']).text();
    const directory = join(root, '.omp', 'conductor');
    const gitBase = admitted && baseline.headTree.entries.find(entry => entry.path === 'z.dat')!;
    const base = gitBase?.object ?? writeContent(root, initial);
    const baseKind = admitted ? 1 : 0;
    const pin = admitted?.pin ?? '';
    const commit = admitted ? head : '';
    const oid = gitBase?.oid ?? '';
    const piece = writeContent(root, fragment);
    const prefixOutput = Buffer.from('landed\r\n');
    const prefixDigest = writeContent(root, prefixOutput);
    const ranges = Buffer.alloc(49);
    ranges[0] = 1;
    ranges.writeBigUInt64LE(BigInt(position), 1);
    ranges.writeBigUInt64LE(BigInt(fragment.length), 9);
    Buffer.from(piece, 'hex').copy(ranges, 17);
    const header = ['D1', expected, initial.length, baseKind, base, initial.length, initial.length, pin, commit, oid, ''].join('\n');
    const seal = createHash('sha256').update(header, 'ascii').update(ranges).digest('hex');
    using db = new Database(join(directory, 'objects.db'), { strict: true });
    db.run(`INSERT INTO content_deltas(digest,size,version,base_kind,base_digest,base_size,visible,git_pin,git_commit,git_oid,ranges,seal)
      VALUES(?,?,1,?,?,?,?,?,?,?,?,?)`, [expected, initial.length, baseKind, base, initial.length, initial.length, pin, commit, oid, ranges, seal]);
    const before = (path: string) => baseline.entries.find(entry => entry.path === path)!;
    const changes: FileDelta[] = [
      { path: 'a.txt', before: before('a.txt'), after: { ...before('a.txt'), size: prefixOutput.length, object: prefixDigest } },
      { path: 'z.dat', before: before('z.dat'), after: { ...before('z.dat'), object: expected } },
    ];
    const first = await protectDisk(baseline, changes);
    const { items } = first;
    let receipt;
    try {
      receipt = await first.apply(0);
      let error: unknown;
      try {
        await first.apply(1, () => { throw new Error('witnessed a corrupt output'); }, () => {
          throw new Error('issued a corrupt output');
        }, { confirmWriters: async () => {
          // The preflight succeeded. Break a late range so that private output
          // may receive a prefix but must never become visible at the target.
          db.run('UPDATE content_objects SET body=? WHERE digest=?', [Buffer.alloc(fragment.length, 0x21), piece]);
        } });
      } catch (caught) { error = caught; }
      expect(error).toMatchObject({ code: 'PROTECTION_LOST', message: expect.stringContaining(piece) });
    } finally { await first.close(); }
    const prefixStamp = statSync(prefix, { bigint: true }).mtimeNs;
    expect(readFileSync(prefix)).toEqual(prefixOutput);
    expect(readFileSync(target)).toEqual(initial);
    expect(readdirSync(directory).filter(name => name.startsWith('install-'))).toEqual([]);
    db.run('UPDATE content_objects SET body=? WHERE digest=?', [fragment, piece]);
    const retry = await protectDisk(baseline, changes, { continuation: { items, receipts: [receipt] } });
    try {
      const applied = await retry.apply(1);
      expect(applied).toMatchObject({ path: 'z.dat', afterFingerprint: `${before('z.dat').mode}:${initial.length}:${expected}` });
      retry.verify();
    } finally { await retry.close(); }
    expect(readFileSync(target)).toEqual(output);
    expect(statSync(target).mode).toBe(mode);
    expect(statSync(prefix, { bigint: true }).mtimeNs).toBe(prefixStamp);
    expect(readFileSync(user, 'utf8')).toBe('unstaged\n');
    expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
    expect(git(root, ['symbolic-ref', 'HEAD']).text()).toBe(branch);
    expect(readdirSync(directory).filter(name => name.startsWith('install-'))).toEqual([]);
    expect(readdirSync(join(directory, 'objects'))).not.toContain(expected);
    expect(db.query('SELECT digest FROM content_objects WHERE digest=?').get(expected)).toBeNull();
    if (admitted) {
      expect(db.query('SELECT digest FROM content_objects WHERE digest=?').get(base)).toBeNull();
    } else {
      // A matching physical image is not a substitute for a missing saved
      // source, including a legacy baseline that is not commit-based.
      db.run('DELETE FROM content_deltas WHERE digest=?', [expected]);
      const raw = new Map(baseline.entries.map(entry => [entry.path, entry]));
      const plan = (seals?: Record<string, string>) => planDiskDelivery({ ...baseline, commitBased: false }, [changes[1]!], raw,
        new Map(), baseline.diskIdentities!, (_path, known, actual) => known === actual, {
          seals,
          assertAuthority() {},
          record() { throw new Error('Unexpected new delivery proof'); },
        });
      let failure: unknown;
      try { await plan(); } catch (error) { failure = error; }
      expect(failure).toMatchObject({ message: expect.stringContaining(expected) });
      expect(db.query('SELECT digest FROM content_objects WHERE digest=?').get(expected)).toBeNull();
      expect(writeContent(root, output)).toBe(expected);
      try { await plan({ [expected]: seal }); } catch (error) { failure = error; }
      expect(failure).toMatchObject({ message: `Delivery content delta changed: ${expected}` });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
