import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { digest, git, identity, nul, stat } from '../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { discardGitDelivery, executeGitDelivery, recoverGitDelivery, type DeliveryEntry, type GitCallbacks, type GitJournal } from '../src/delivery/delivery-git.ts';
import type { FreezeBinding } from '../src/delivery/freeze.ts';

const base = 'staged=0\nunchanged one\nunstaged=0\nunchanged two\nteam=0\n';
const team = base.replace('team=0', 'team=1');
const message = 'Deliver verified local result\n\nInclude only team changes.';
const contents = (value: string) => ({ mode: 0o100644, bytes: Buffer.from(value) });

function fixture(check: (baseline: Baseline) => void) {
  const root = mkdtempSync(join(tmpdir(), 'omp-p2-git-'));
  try {
    git(root, ['init', '-b', 'feature/target', '--template=']).check();
    for (const [key, value] of [['user.name', 'Delivery Fixture'], ['user.email', 'delivery@example.test'],
      ['core.autocrlf', 'false'], ['commit.gpgSign', 'false'], ['core.hooksPath', '.git/test-hooks']]) {
      git(root, ['config', key!, value!]).check();
    }
    for (const [path, text] of Object.entries({ 'source.txt': base, 'old.txt': 'move me\n', 'removed.txt': 'delete me\n',
      'staged-delete.txt': 'user removal\n', 'user-only.txt': 'original user\n', 'skip.txt': 'skip flag\n', 'assume.txt': 'assume flag\n' })) {
      writeFileSync(join(root, path), text);
    }
    git(root, ['add', '--', '*.txt']).check();
    git(root, ['commit', '-m', 'initial fixture']).check();
    check(prepareBaseline(root));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function binding(baseline: Baseline, entries: DeliveryEntry[]): FreezeBinding {
  const { root, repository: { gitDir, indexPath } } = baseline;
  const index = join(gitDir, 'observer-index');
  git(root, ['read-tree', baseline.head], { index }).check();
  const zero = '0'.repeat(baseline.head.length);
  const rows = entries.map(({ path, commit }) => {
    if (!commit) return `0 ${zero}\t${path}`;
    const oid = git(root, ['hash-object', '-w', '--no-filters', '--stdin'], { input: commit.bytes }).text();
    return `${commit.mode.toString(8)} ${oid}\t${path}`;
  });
  git(root, ['update-index', '-z', '--index-info'], { index, input: nul(rows) }).check();
  const tree = git(root, ['write-tree'], { index }).text();
  rmSync(index);
  const info = stat(indexPath)!;
  return { parent: baseline.head, parentTree: baseline.headTree.tree, targetRef: baseline.targetRef, tree, mainRev: 'main-1', goalRev: 1,
    feedbackHigh: 0, inputRevs: [], auditSeq: 'fixture', indexFingerprint: digest(readFileSync(indexPath)),
    indexIdentity: identity(info), indexVersion: `${info.mtimeNs}:${info.ctimeNs}`, workFingerprint: 'callback', gitMetadata: 'callback' };
}

function trackedUpdate(baseline: Baseline, disk = team, index = team) {
  writeFileSync(join(baseline.root, 'source.txt'), disk);
  const entries = [{ path: 'source.txt', commit: contents(team), index: contents(index) }];
  return { entries, binding: binding(baseline, entries) };
}

function observer(baseline: Baseline, paths: string[],
  fault: (stage: GitJournal['stage'] | Parameters<GitCallbacks['verify']>[0], source: 'save' | 'verify') => void = () => {}) {
  const sample = () => paths.map(path => {
    const full = join(baseline.root, path);
    const info = stat(full);
    return info ? [identity(info), info.mtimeNs, info.ctimeNs, readFileSync(full)] : null;
  });
  const work = sample();
  const history: GitJournal[] = [];
  return { history, current: () => history.at(-1)!, callbacks: {
    save(journal) { history.push(JSON.parse(JSON.stringify(journal))); fault(journal.stage, 'save'); },
    verify(stage) { fault(stage, 'verify'); if (!Bun.deepEquals(sample(), work)) throw new Error('The verified worktree changed.'); },
  } satisfies GitCallbacks };
}

function hook({ repository: { gitDir } }: Baseline, name: string, body: string) {
  const path = join(gitDir, 'test-hooks', name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function assertCommit(baseline: Baseline, journal: GitJournal, subject = message) {
  const { root } = baseline;
  expect(git(root, ['symbolic-ref', 'HEAD']).text()).toBe(baseline.targetRef);
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(journal.commit!);
  expect(git(root, ['rev-list', '--parents', '-n', '1', 'HEAD']).text()).toBe(`${journal.commit} ${baseline.head}`);
  expect(git(root, ['rev-parse', 'HEAD^{tree}']).text()).toBe(journal.binding.tree);
  expect(git(root, ['show', '-s', '--format=%B', 'HEAD']).text()).toBe(subject);
  expect(git(root, ['show', '-s', '--format=%an <%ae>', 'HEAD']).text()).toBe('Delivery Fixture <delivery@example.test>');
  expect(git(root, ['rev-list', '--count', 'HEAD']).text()).toBe('2');
}

function realIndex(baseline: Baseline) { return readFileSync(baseline.repository.indexPath); }

const head = ({ root }: Baseline) => git(root, ['rev-parse', 'HEAD']).text();

// T-A54/T-A117: add, remove and both rename paths are explicit. Hooks see the real candidate in an isolated index.
test('ordinary delivery uses Git staging, commit hooks, exact local history and no worktree rewrite', () => fixture(baseline => {
  const { root, repository: { gitDir, indexPath } } = baseline;
  const moved = contents('move me\n');
  writeFileSync(join(root, 'source.txt'), team);
  renameSync(join(root, 'old.txt'), join(root, 'new.txt'));
  rmSync(join(root, 'removed.txt'));
  const entries = [{ path: 'source.txt', commit: contents(team), index: contents(team) }, { path: 'old.txt', commit: null, index: null },
    { path: 'new.txt', commit: moved, index: moved }, { path: 'removed.txt', commit: null, index: null }];
  git(root, ['branch', 'untouched']).check();
  hook(baseline, 'pre-commit', 'git show :source.txt >.git/pre-candidate');
  hook(baseline, 'prepare-commit-msg', 'test "$2" = message && cat "$1" > .git/message-seen');
  hook(baseline, 'commit-msg', 'grep -q "Deliver verified local result" "$1"');
  hook(baseline, 'reference-transaction', `printf "%s\\n" "$1" >> .git/ref-events
if test "$1" = prepared && git symbolic-ref HEAD refs/heads/untouched 2>.git/ref-racer; then exit 19; fi`);
  hook(baseline, 'post-commit', 'git rev-parse HEAD > .git/post-head');
  const observation = observer(baseline, entries.map(entry => entry.path));
  const journal = executeGitDelivery(baseline, binding(baseline, entries), message, entries, observation.callbacks);
  assertCommit(baseline, journal);
  expect(journal.path).toBe('ordinary');
  expect(observation.current().stage).toBe('verified');
  expect(git(root, ['status', '--porcelain', '--', ...entries.map(entry => entry.path)]).text()).toBe('');
  expect(git(root, ['rev-parse', 'untouched']).text()).toBe(baseline.head);
  expect(readFileSync(join(gitDir, 'pre-candidate'), 'utf8')).toBe(team);
  expect(readFileSync(join(gitDir, 'message-seen'), 'utf8').trimEnd()).toBe(message);
  expect(readFileSync(join(gitDir, 'ref-events'), 'utf8').trim().split(/\r?\n/)).toEqual(['prepared', 'committed']);
  expect(readFileSync(join(gitDir, 'ref-racer'), 'utf8')).toContain('HEAD.lock');
  expect(readFileSync(join(gitDir, 'post-head'), 'utf8').trim()).toBe(journal.commit!);
  expect(existsSync(`${indexPath}.lock`)).toBe(false);
  expect(existsSync(join(gitDir, journal.scratch.name))).toBe(false);
}), 25_000);

test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('delivery preserves private permissions on the replaced POSIX index', () => fixture(baseline => {
  const { indexPath } = baseline.repository;
  const previous = process.umask(0o022);
  try {
    chmodSync(indexPath, 0o600);
    const { binding, entries } = trackedUpdate(baseline);
    const journal = executeGitDelivery(baseline, binding, message, entries, observer(baseline, ['source.txt']).callbacks);
    expect(journal.installIndex).toBe(true);
    expect(stat(indexPath)!.mode & 0o777n).toBe(0o600n);
    expect(git(baseline.root, ['show', ':source.txt']).out.toString()).toBe(team);
  } finally { process.umask(previous); }
}), 25_000);

// T-A101/T-A126: user additions and deletions, persisted index flags and independent unstaged edits survive.
test('isolated delivery preserves both user layers, untracked/intent-to-add data and index flags', () => fixture(baseline => {
  const { root } = baseline;
  const userStaged = base.replace('staged=0', 'staged=1');
  const userUnstaged = userStaged.replace('unstaged=0', 'unstaged=1');
  const futureIndex = userStaged.replace('team=0', 'team=1');
  writeFileSync(join(root, 'source.txt'), userStaged);
  git(root, ['add', '--', 'source.txt']).check();
  git(root, ['rm', '--', 'staged-delete.txt']).check();
  git(root, ['update-index', '--skip-worktree', 'skip.txt']).check();
  git(root, ['update-index', '--assume-unchanged', 'assume.txt']).check();
  writeFileSync(join(root, 'intent.txt'), 'user intent\n');
  git(root, ['add', '-N', '--', 'intent.txt']).check();
  writeFileSync(join(root, 'untracked.txt'), 'user draft\n');
  writeFileSync(join(root, 'user-only.txt'), 'unrelated unstaged\n');
  const { entries, binding } = trackedUpdate(baseline, userUnstaged.replace('team=0', 'team=1'), futureIndex);
  const observation = observer(baseline, ['source.txt', 'untracked.txt', 'staged-delete.txt', 'user-only.txt', 'intent.txt']);
  const originalUserDiff = git(root, ['diff', '--cached', '--name-status', '--ita-invisible-in-index']).text();
  const untouchedIndex = git(root, ['ls-files', '--stage', '--debug', '-v', '--', 'assume.txt', 'skip.txt', 'intent.txt']).text();
  const journal = executeGitDelivery(baseline, binding, message, entries, observation.callbacks);
  assertCommit(baseline, journal);
  expect(journal.path).toBe('isolated');
  expect(git(root, ['show', 'HEAD:source.txt']).out.toString()).toBe(team);
  expect(git(root, ['show', ':source.txt']).out.toString()).toBe(futureIndex);
  expect(git(root, ['diff', '--cached', '--name-status', '--ita-invisible-in-index']).text()).toBe(originalUserDiff);
  expect(git(root, ['diff', '--', 'source.txt']).text()).toContain('+unstaged=1');
  expect(git(root, ['diff', '--', 'source.txt']).text()).not.toContain('+staged=1');
  expect(git(root, ['ls-files', '--stage', '--debug', '-v', '--', 'assume.txt', 'skip.txt', 'intent.txt']).text()).toBe(untouchedIndex);
  expect(git(root, ['ls-files', '--others', '--exclude-standard', '--', 'untracked.txt']).text()).toBe('untracked.txt');
}), 25_000);

test('isolates same-file unstaged user edits even when the post-delivery index equals C', () => fixture(baseline => {
  const { root } = baseline;
  const { entries, binding } = trackedUpdate(baseline, team.replace('unstaged=0', 'unstaged=1'));
  const observation = observer(baseline, ['source.txt']);
  const journal = executeGitDelivery(baseline, binding, message, entries, observation.callbacks);
  assertCommit(baseline, journal);
  expect(journal.path).toBe('isolated');
  expect(git(root, ['show', 'HEAD:source.txt']).out.toString()).toBe(team);
  expect(git(root, ['diff', '--cached', '--', 'source.txt']).text()).toBe('');
  expect(git(root, ['diff', '--', 'source.txt']).text()).toContain('+unstaged=1');
}), 25_000);

test('respects foreign index.lock and rejects a same-OID symbolic branch switch before advance', () => fixture(baseline => {
  const { root, repository: { indexPath } } = baseline;
  const { entries, binding } = trackedUpdate(baseline);
  const original = realIndex(baseline);
  const blocked = observer(baseline, ['source.txt']);
  const lock = `${indexPath}.lock`;
  writeFileSync(lock, 'foreign index lock');
  expect(() => executeGitDelivery(baseline, binding, message, entries, blocked.callbacks)).toThrow('index.lock');
  expect(readFileSync(lock, 'utf8')).toBe('foreign index lock');
  expect(realIndex(baseline)).toEqual(original);
  rmSync(lock);
  git(root, ['branch', 'different']).check();
  const switched = observer(baseline, ['source.txt'], stage => {
    if (stage === 'prepared') git(root, ['symbolic-ref', 'HEAD', 'refs/heads/different']).check();
  });
  expect(() => executeGitDelivery(baseline, binding, message, entries, switched.callbacks)).toThrow(/intended branch/i);
  expect(git(root, ['rev-parse', 'feature/target', 'different']).text().split('\n')).toEqual([baseline.head, baseline.head]);
  expect(git(root, ['symbolic-ref', 'HEAD']).text()).toBe('refs/heads/different');
  expect(realIndex(baseline)).toEqual(original);
  discardGitDelivery(baseline, switched.current());
}), 25_000);

test('a prepared reference hook that changes the worktree aborts before the ref or user index moves', () => fixture(baseline => {
  const { root, repository: { gitDir } } = baseline;
  const { entries, binding } = trackedUpdate(baseline);
  hook(baseline, 'reference-transaction', 'if test "$1" = prepared; then echo marker > .git/ref-prepared; echo changed >> source.txt; fi');
  const proof = observer(baseline, ['source.txt']);
  const original = realIndex(baseline);
  expect(() => executeGitDelivery(baseline, binding, message, entries, proof.callbacks)).toThrow('verified worktree changed');
  expect(readFileSync(join(gitDir, 'ref-prepared'), 'utf8').trim()).toBe('marker');
  expect(proof.current().stage).toBe('prepared');
  expect(head(baseline)).toBe(baseline.head);
  expect(realIndex(baseline)).toEqual(original);
  expect(readFileSync(join(root, 'source.txt'), 'utf8')).toContain('changed');
  discardGitDelivery(baseline, proof.current());
}), 25_000);

test('rejects real hook denial, a hook changing the candidate tree and unavailable mandatory signing', () => fixture(baseline => {
  const { root, repository: { gitDir } } = baseline;
  const { entries, binding } = trackedUpdate(baseline);
  const original = realIndex(baseline);
  const noWrites = (diagnostic: string) => {
    const proof = observer(baseline, ['source.txt']);
    expect(() => executeGitDelivery(baseline, binding, message, entries, proof.callbacks)).toThrow(diagnostic);
    expect(head(baseline)).toBe(baseline.head);
    expect(realIndex(baseline)).toEqual(original);
    expect(proof.current().commit).toBeUndefined();
    discardGitDelivery(baseline, proof.current());
  };
  const path = hook(baseline, 'pre-commit', 'echo "fixture policy rejection" >&2; exit 12');
  noWrites('fixture policy rejection');
  hook(baseline, 'pre-commit', 'git update-index --force-remove -- user-only.txt');
  noWrites('expected verified tree');
  rmSync(path);
  const signer = hook(baseline, 'fixture-signer', 'echo "fixture signing rejected" >&2; exit 13');
  git(root, ['config', 'commit.gpgSign', 'true']).check();
  git(root, ['config', 'gpg.program', signer]).check();
  noWrites('fixture signing rejected');
  expect(existsSync(join(gitDir, 'index.lock'))).toBe(false);
}), 25_000);

const sshKeygen = Bun.which('ssh-keygen');
test.skipIf(!sshKeygen)('honors configured SSH signing and Git verifies the final commit signature', () => fixture(baseline => {
  const { root, repository: { gitDir } } = baseline;
  const key = join(gitDir, 'fixture-signing-key');
  const keygen = Bun.spawnSync([sshKeygen!, '-q', '-t', 'ed25519', '-N', '', '-f', key], { cwd: root });
  if (!keygen.success) throw new Error(keygen.stderr.toString());
  const allowed = join(gitDir, 'allowed-signers');
  writeFileSync(allowed, `delivery@example.test ${readFileSync(`${key}.pub`, 'utf8').trim()}\n`);
  for (const [name, value] of [['commit.gpgSign', 'true'], ['gpg.format', 'ssh'], ['gpg.ssh.program', sshKeygen!],
    ['gpg.ssh.allowedSignersFile', allowed], ['user.signingKey', key]]) git(root, ['config', name!, value!]).check();
  const { entries, binding } = trackedUpdate(baseline);
  const proof = observer(baseline, ['source.txt']);
  const journal = executeGitDelivery(baseline, binding, message, entries, proof.callbacks);
  assertCommit(baseline, journal);
  expect(git(root, ['verify-commit', 'HEAD']).code).toBe(0);
}), 25_000);

test('a fresh process adopts only its journaled index.lock after hard exit following the ref update', () => fixture(baseline => {
  const { root, repository: { gitDir, indexPath } } = baseline;
  const plan = trackedUpdate(baseline);
  const original = realIndex(baseline);
  const receiptPath = join(gitDir, 'fault-receipt.json');
  const proof = observer(baseline, ['source.txt']);
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
    import { closeSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
    import { executeGitDelivery } from '../src/delivery/delivery-git.ts';
    executeGitDelivery(${JSON.stringify(baseline)}, ${JSON.stringify(plan.binding)}, ${JSON.stringify(message)},
      [{ path: 'source.txt', commit: { mode: 0o100644, bytes: Buffer.from(${JSON.stringify(team)}) },
        index: { mode: 0o100644, bytes: Buffer.from(${JSON.stringify(team)}) } }], {
      verify() {},
      save(journal) {
        const fd = openSync(${JSON.stringify(receiptPath)}, 'w');
        writeFileSync(fd, JSON.stringify(journal));
        fsyncSync(fd);
        closeSync(fd);
        if (journal.stage === 'advanced') process.exit(87);
      },
    });
  `], { cwd: import.meta.dir, timeout: 25_000 });
  expect(child.stderr.toString()).toBe('');
  expect(child.exitCode).toBe(87);
  const pending: GitJournal = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const lock = `${indexPath}.lock`;
  expect(pending.stage).toBe('advanced');
  expect(head(baseline)).toBe(pending.commit!);
  expect(realIndex(baseline)).toEqual(original);
  expect(identity(stat(lock)!)).toBe(pending.preparedIndex!.identity);
  const result = recoverGitDelivery(baseline, pending, proof.callbacks);
  assertCommit(baseline, result);
  expect(existsSync(lock)).toBe(false);
  expect(git(root, ['show', ':source.txt']).out.toString()).toBe(team);
}), 35_000);

for (const interrupted of ['prepared', 'advancing', 'advanced', 'installed', 'verified'] as const) {
  test(`recovers an interrupted ${interrupted} delivery without a duplicate commit or worktree write`, () => fixture(baseline => {
    const { root } = baseline;
    const { entries, binding } = trackedUpdate(baseline);
    const original = realIndex(baseline);
    const receipt = observer(baseline, ['source.txt'], (stage, source) => {
      if (source === 'save' && stage === interrupted) throw new Error('lost receipt');
    });
    expect(() => executeGitDelivery(baseline, binding, message, entries, receipt.callbacks)).toThrow('lost receipt');
    const journal = receipt.current();
    expect(journal.stage).toBe(interrupted);
    expect(head(baseline)).toBe(['prepared', 'advancing'].includes(interrupted) ? baseline.head : journal.commit!);
    if (interrupted !== 'installed' && interrupted !== 'verified') expect(realIndex(baseline)).toEqual(original);
    else expect(git(root, ['show', ':source.txt']).out.toString()).toBe(team);
    const recovery = observer(baseline, ['source.txt']);
    const result = recoverGitDelivery(baseline, journal, recovery.callbacks);
    expect(result.commit).toBe(journal.commit);
    expect(result.stage).toBe('verified');
    assertCommit(baseline, result);
    expect(recoverGitDelivery(baseline, result, recovery.callbacks)).toEqual(result);
    expect(git(root, ['diff', '--name-only', 'HEAD', '--', 'source.txt']).text()).toBe('');
  }), 25_000);
}

test('recovery never restores an old index, rewrites a later commit or treats a rollback as never executed', () => fixture(baseline => {
  const { root } = baseline;
  const { entries, binding } = trackedUpdate(baseline);
  const receipt = observer(baseline, ['source.txt'], stage => {
    if (stage === 'advanced') throw new Error('lost receipt');
  });
  expect(() => executeGitDelivery(baseline, binding, message, entries, receipt.callbacks)).toThrow('lost receipt');
  const journal = receipt.current();
  writeFileSync(join(root, 'user-only.txt'), 'later staged edit\n');
  git(root, ['add', '--', 'user-only.txt']).check();
  const userIndex = realIndex(baseline);
  const recovery = observer(baseline, ['source.txt', 'user-only.txt']);
  expect(() => recoverGitDelivery(baseline, journal, recovery.callbacks)).toThrow('user index changed');
  expect(realIndex(baseline)).toEqual(userIndex);
  expect(head(baseline)).toBe(journal.commit!);
  git(root, ['commit', '-m', 'user successor', '--', 'user-only.txt']).check();
  const successor = head(baseline);
  expect(() => recoverGitDelivery(baseline, journal, recovery.callbacks)).toThrow(`Delivery commit ${journal.commit} is reachable`);
  expect(head(baseline)).toBe(successor);
  expect(git(root, ['rev-parse', 'HEAD^']).text()).toBe(journal.commit!);
  git(root, ['update-ref', 'HEAD', baseline.head, successor]).check();
  expect(() => recoverGitDelivery(baseline, { ...journal, stage: 'advancing' }, recovery.callbacks)).toThrow('reference history changed');
  expect(head(baseline)).toBe(baseline.head);
}), 25_000);
