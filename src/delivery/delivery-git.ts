import { createHash } from 'node:crypto';
import { closeSync, fchmodSync, fsyncSync, linkSync, mkdtempSync, openSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readStable } from '../baseline/baseline-files.ts';
import { checkPath, decode, digest, directoryIdentity, fold, git, identity, inspectRepository, isControl, nul, projectPath, records, stat } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { advanceDeliveryRef } from './delivery-ref.ts';
import type { FreezeBinding } from './freeze.ts';

type Contents = { mode: number; bytes: Buffer } | null;
export type DeliveryEntry = { path: string; commit: Contents; index: Contents };
export interface GitCallbacks {
  save(journal: GitJournal): void;
  verify(stage: 'before' | 'advanced' | 'installed'): void;
}

type Image = { fingerprint: string; identity: string };
type FileProof = Image & { version: string };
type RefProof = { head: FileProof; loose: FileProof | null; headLog: FileProof | null; branchLog: FileProof | null };
const stages = ['intent', 'prepared', 'advancing', 'advanced', 'installed', 'post-hook', 'post-hook-done', 'verified'] as const;
type Stage = typeof stages[number];
export type GitJournal = {
  version: 1;
  binding: FreezeBinding;
  message: string;
  targetRef: string;
  scratch: { name: string; identity: string };
  refBefore: RefProof;
  policy: string;
  author: string;
  committer: string;
  signingRequired: boolean;
  stage: Stage;
  commit?: string;
  indexAfter?: FileProof | Image;
  preparedIndex?: Image;
  installIndex?: boolean;
  path?: 'ordinary' | 'isolated';
  postHookExit?: number | null;
};

type IndexContents = { proof: FileProof; bytes: Buffer; permissions: number };
const beforeIndex = (binding: FreezeBinding): FileProof | null => binding.indexFingerprint === null ? null : {
  fingerprint: binding.indexFingerprint, identity: binding.indexIdentity!, version: binding.indexVersion!,
};
const sameContent = (a: Contents, b: Contents) => a === b || (!!a && !!b && a.mode === b.mode && a.bytes.equals(b.bytes));

function fileImage(path: string): IndexContents | null {
  const info = stat(path);
  if (!info) return null;
  if (!info.isFile() || !info.ino) throw new Error(`Cannot verify Git metadata file: ${path}`);
  const bytes = readStable(path, info);
  return { bytes, permissions: Number(info.mode & 0o777n),
    proof: { identity: identity(info), fingerprint: digest(bytes), version: `${info.mtimeNs}:${info.ctimeNs}` } };
}

const fileProof = (path: string) => fileImage(path)?.proof ?? null;

function imageMatches(actual: FileProof | null, expected: Image) {
  return actual?.identity === expected.identity && actual.fingerprint === expected.fingerprint &&
    (!('version' in expected) || actual.version === expected.version);
}

function readRefProof(baseline: Baseline): RefProof {
  const { gitDir, commonDir } = baseline.repository;
  const head = fileProof(join(gitDir, 'HEAD'));
  if (!head) throw new Error('Git HEAD is missing.');
  return { head, loose: fileProof(join(commonDir, baseline.targetRef)), headLog: fileProof(join(gitDir, 'logs', 'HEAD')),
    branchLog: fileProof(join(commonDir, 'logs', baseline.targetRef)) };
}

function projectHead(baseline: Baseline) {
  const state = inspectRepository(baseline.root);
  if (state.kind !== 'existing' || state.rootIdentity !== baseline.rootIdentity ||
      !isDeepStrictEqual(state.repository, baseline.repository)) throw new Error('The Git worktree or repository identity changed.');
  if (state.targetRef !== baseline.targetRef) throw new Error(`Git HEAD no longer names the intended branch ${baseline.targetRef}.`);
  return state.head!;
}

function checkedHead(baseline: Baseline, expected: string, commit?: string) {
  try {
    const actual = projectHead(baseline);
    if (actual === expected) return;
    throw new Error(`Git branch ${baseline.targetRef} has unexpected value ${actual}; expected ${expected}.`);
  } catch (error) {
    // A switched worktree, or a later commit on the target, is not permission to repair either ref.
    if (commit) {
      const { worktree } = baseline.repository;
      const ref = git(worktree, ['rev-parse', '--verify', baseline.targetRef]);
      if (ref.code === 0 && git(worktree, ['merge-base', '--is-ancestor', commit, ref.text()]).code === 0) {
        throw new Error(`Delivery commit ${commit} is reachable from ${baseline.targetRef}; the current Git/user state still needs verification.`, { cause: error });
      }
    }
    throw error;
  }
}

function supported(baseline: Baseline) {
  const { worktree, indexPath, gitDir } = baseline.repository;
  if (git(worktree, ['rev-parse', '--show-ref-format']).text() !== 'files' || fold(dirname(indexPath)) !== fold(gitDir) ||
      git(worktree, ['rev-parse', '--shared-index-path']).text()) {
    throw new Error('Safe delivery requires ordinary Git file refs and a standalone worktree index.');
  }
  checkPath(baseline.targetRef);
}

const hooks = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction'] as const;

function readPolicy(root: string) {
  const config = git(root, ['config', '--null', '--list', '--show-origin']).check();
  const configured = (role: 'AUTHOR' | 'COMMITTER') => {
    const ident = git(root, ['var', `GIT_${role}_IDENT`]).text().match(/^(.+ <[^<>]+>) \d+ [+-]\d{4}$/);
    if (!ident) throw new Error(`Cannot verify the configured Git ${role.toLowerCase()} identity.`);
    return ident[1]!;
  };
  const author = configured('AUTHOR'), committer = configured('COMMITTER');
  const hookRoot = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']).text();
  const hookFiles = hooks.map(hook => fileProof(join(hookRoot, hook)));
  const signConfig = git(root, ['config', '--bool', '--get', 'commit.gpgSign']);
  const sign = signConfig.code !== 1 && signConfig.text() === 'true';
  return { policy: digest(JSON.stringify([digest(config), author, committer, hookRoot, hookFiles])),
    author, committer, sign, hooks: new Set(hooks.filter((_, index) => hookFiles[index])) };
}

function assertPolicy(baseline: Baseline, journal: GitJournal) {
  const policy = readPolicy(baseline.repository.worktree);
  if (policy.policy !== journal.policy) throw new Error('The Git identity, configuration or hook files changed after delivery preparation.');
  return policy;
}

function scratchPath(baseline: Baseline, journal: GitJournal) {
  const { name } = journal.scratch;
  if (basename(name) !== name || !/^omp-delivery-[A-Za-z0-9]+$/.test(name)) throw new Error('Invalid Git delivery scratch path.');
  return join(baseline.repository.gitDir, name);
}

function cleanup(baseline: Baseline, journal: GitJournal) {
  const path = scratchPath(baseline, journal);
  const info = stat(path);
  if (!info) return;
  if (!info.isDirectory() || identity(info) !== journal.scratch.identity) throw new Error('The Git delivery scratch identity changed.');
  // Remove only our flat scratch files, never recursively sweep unknown paths.
  for (const file of readdirSync(path)) if (['candidate', 'candidate.lock', 'future', 'future.lock', 'message'].includes(file)) rmSync(join(path, file));
  try { rmdirSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error; }
}

/** An intent or prepared journal never authorized Git to commit its reference transaction. */
export function discardGitDelivery(baseline: Baseline, journal: GitJournal) {
  if (journal.version !== 1 || journal.targetRef !== baseline.targetRef || !['intent', 'prepared'].includes(journal.stage)) {
    throw new Error('Only a Git delivery which did not authorize a reference update can be discarded.');
  }
  const { gitDir, gitIdentity, worktree } = baseline.repository;
  if (directoryIdentity(gitDir) !== gitIdentity) throw new Error('The Git repository identity changed.');
  if (journal.commit) {
    const existing = git(worktree, ['show-ref', '--exists', baseline.targetRef]);
    if (existing.code !== 2) {
      existing.check();
      const target = git(worktree, ['show-ref', '--hash', '--verify', baseline.targetRef]).text();
      const reached = git(worktree, ['merge-base', '--is-ancestor', journal.commit, target]);
      if (reached.code !== 1) {
        reached.check();
        throw new Error(`Prepared delivery ${journal.commit} is already reachable from ${baseline.targetRef}; reconcile it instead.`);
      }
    }
  }
  if (journal.preparedIndex) {
    const path = `${baseline.repository.indexPath}.lock`;
    const lock = stat(path);
    if (lock?.isFile() && identity(lock) === journal.preparedIndex.identity) {
      if (!imageMatches(fileProof(path), journal.preparedIndex)) throw new Error('Our stale Git index.lock has unexpected contents.');
      rmSync(path);
    }
  }
  cleanup(baseline, journal);
}

function validateEntries(baseline: Baseline, entries: readonly DeliveryEntry[]) {
  const scope = baseline.repository.scope;
  const seen = new Set<string>();
  for (const entry of entries) {
    checkPath(entry.path);
    const path = fold(entry.path);
    const relative = scope ? path.startsWith(`${fold(scope)}/`) ? entry.path.slice(scope.length + 1) : undefined : entry.path;
    if (relative === undefined || isControl(relative) || seen.has(path)) throw new Error(`Delivery path is duplicate or outside the allowed Git scope: ${entry.path}`);
    seen.add(path);
    for (const row of [entry.commit, entry.index]) if (row && row.mode !== 0o100644 && row.mode !== 0o100755) {
      throw new Error(`Unsupported delivery file mode at ${entry.path}.`);
    }
  }
}

function gitIndexEntries(root: string, index: string) {
  const result = new Map<string, { path: string; mode: number; oid: string; flags: number }>();
  const data = decode(git(root, ['ls-files', '--stage', '--debug', '--sparse', '-z'], { index }).check());
  const details = /  ctime: [^\n]+\n  mtime: [^\n]+\n  dev: [^\n]+\n  uid: [^\n]+\n  size: \d+\tflags: ([0-9a-f]+)\n/y;
  for (let from = 0; from < data.length;) {
    const tab = data.indexOf('\t', from), end = data.indexOf('\0', tab);
    const [mode, oid, stage] = data.slice(from, tab).split(' ');
    details.lastIndex = end + 1;
    const match = details.exec(data);
    const path = data.slice(tab + 1, end);
    if (tab < from || end < tab || !match || !oid || stage !== '0' || mode === '040000' || result.has(fold(path))) {
      throw new Error(`Cannot safely preserve a sparse, unmerged or ambiguous Git index (${path}).`);
    }
    // CE_VALID (assume unchanged), CE_INTENT_TO_ADD and CE_SKIP_WORKTREE. Git can regenerate stat/FSMonitor caches.
    result.set(fold(path), { path, mode: parseInt(mode!, 8), oid, flags: parseInt(match[1]!, 16) & 0x60008000 });
    from = details.lastIndex;
  }
  return result;
}

type StagedEntry = { mode: number; oid: string } | null;

const indexArgs = ['-c', 'core.splitIndex=false'];

function updateIndex(root: string, index: string, rows: ReadonlyMap<string, StagedEntry>, zero: string) {
  if (!rows.size) return;
  git(root, [...indexArgs, 'update-index', '-z', '--index-info'], { index,
    input: nul([...rows].map(([path, row]) => `${row?.mode.toString(8) ?? '0'} ${row?.oid ?? zero}\t${path}`)) }).check();
}

function stagedTree(root: string, index: string) {
  return git(root, [...indexArgs, 'write-tree'], { index }).text();
}

function exactTree(root: string, candidate: string, journal: GitJournal, paths: string[]) {
  const tree = stagedTree(root, candidate);
  if (tree !== journal.binding.tree) throw new Error(`The actual staged Git tree is ${tree}; expected verified tree ${journal.binding.tree}.`);
  const changed = records(git(root, ['diff-tree', '--name-only', '--no-renames', '-r', '-z', journal.binding.parentTree, tree]).check()).sort();
  if (!isDeepStrictEqual(changed, [...paths].sort())) throw new Error('The exact Git tree changes paths outside the selected delivery entries.');
}

function stableOrdinaryPaths({ worktree: root, scope, objectFormat }: Baseline['repository'], index: string, parent: string, entries: readonly DeliveryEntry[]) {
  if (!entries.every(entry => sameContent(entry.commit, entry.index))) return false;
  const staged = git(root, ['diff-index', '--cached', '--quiet', parent, '--'], { index });
  if (staged.code === 1) return false;
  staged.check();
  const paths = records(git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], { index }).check())
    .filter(row => !row.startsWith('?? ') || !isControl(projectPath(scope, row.slice(3)) ?? ''));
  if (paths.length !== entries.length ||
      !isDeepStrictEqual(paths.filter(row => [' M ', ' D ', '?? '].includes(row.slice(0, 3))).map(row => row.slice(3)).sort(),
        entries.map(entry => entry.path).sort())) return false;
  // Status cannot distinguish user and team edits on one unstaged path. Read Git's actual
  // cleaned worktree hashes without storing any user bytes before using ordinary add.
  const files = entries.filter(entry => entry.commit);
  if (!files.length) return true;
  const disk = git(root, ['hash-object', '--stdin-paths'], { input: `${files.map(entry => entry.path).join('\n')}\n` }).text().split('\n');
  return disk.length === files.length && files.every(({ commit }, i) => {
    const bytes = commit!.bytes;
    return createHash(objectFormat).update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === disk[i];
  });
}

function prepareIndexes(baseline: Baseline, journal: GitJournal, before: IndexContents | null, entries: readonly DeliveryEntry[]) {
  const { worktree: root, objectFormat } = baseline.repository;
  const scratch = scratchPath(baseline, journal);
  const candidate = join(scratch, 'candidate'), future = join(scratch, 'future');
  if (before) writeFileSync(future, before.bytes, { flag: 'wx' });
  else git(root, [...indexArgs, 'read-tree', '--empty'], { index: future }).check();
  const original = gitIndexEntries(root, future);
  const ordinary = !!before && stableOrdinaryPaths(baseline.repository, future, journal.binding.parent, entries);
  const zero = '0'.repeat(objectFormat === 'sha1' ? 40 : 64);
  const commitRows = new Map<string, StagedEntry>(), futureRows = new Map<string, StagedEntry>();
  const indexed = (content: Contents): StagedEntry => content && { mode: content.mode,
    oid: ordinary ? createHash(objectFormat).update(`blob ${content.bytes.length}\0`).update(content.bytes).digest('hex') :
      git(root, ['hash-object', '-w', '--no-filters', '--stdin'], { input: content.bytes }).text() };
  for (const entry of entries) {
    const { path } = entry;
    const prior = original.get(fold(path));
    if (prior && (prior.path !== path || prior.flags || ![0o100644, 0o100755].includes(prior.mode))) {
      throw new Error(`Git delivery cannot replace a specially marked or non-regular index entry at ${path}.`);
    }
    const commit = indexed(entry.commit);
    const index = sameContent(entry.commit, entry.index) ? commit : indexed(entry.index);
    commitRows.set(path, commit);
    if (prior?.oid !== index?.oid || prior?.mode !== index?.mode) futureRows.set(path, index);
  }
  if (ordinary) {
    git(root, [...indexArgs, 'add', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { index: future, input: nul(entries.map(entry => entry.path)), literal: true }).check();
    writeFileSync(candidate, fileImage(future)!.bytes, { flag: 'wx' });
  } else {
    git(root, [...indexArgs, 'read-tree', journal.binding.parent], { index: candidate }).check();
    updateIndex(root, candidate, commitRows, zero);
    updateIndex(root, future, futureRows, zero);
  }
  exactTree(root, candidate, journal, entries.map(entry => entry.path));
  const expected = original;
  for (const [path, row] of futureRows) {
    if (row) expected.set(fold(path), { path, ...row, flags: 0 });
    else expected.delete(fold(path));
  }
  if (!isDeepStrictEqual(gitIndexEntries(root, future), expected)) throw new Error('The proposed Git index does not preserve the existing user entries and flags.');
  const fd = openSync(future, 'r+');
  try {
    // The scratch index becomes the actual index; do not let the current umask broaden its permissions.
    if (before && process.platform !== 'win32') fchmodSync(fd, before.permissions);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  const after = fileProof(future)!;
  const preparedIndex = { identity: after.identity, fingerprint: after.fingerprint };
  return { candidate, preparedIndex, indexAfter: before && !futureRows.size ? before.proof : preparedIndex,
    installIndex: !before || !!futureRows.size, path: ordinary ? 'ordinary' as const : 'isolated' as const };
}

function messageBytes(message: string) { return `${message.replace(/\n*$/, '')}\n`; }

function checkCommit(baseline: Baseline, journal: GitJournal) {
  const oid = journal.commit!;
  const { worktree, objectFormat } = baseline.repository;
  if (oid.length !== (objectFormat === 'sha1' ? 40 : 64) || !/^[0-9a-f]+$/.test(oid) ||
      git(worktree, ['cat-file', '-t', oid]).text() !== 'commit') throw new Error('The prepared delivery object is not a Git commit.');
  const raw = git(worktree, ['cat-file', 'commit', oid]).check();
  const split = raw.indexOf('\n\n');
  const headers = split < 0 ? [] : decode(raw.subarray(0, split)).split('\n');
  const exact = (prefix: string, value: string) => {
    const rows = headers.filter(line => line.startsWith(prefix));
    return rows.length === 1 && rows[0] === `${prefix}${value}`;
  };
  const ident = (prefix: string, value: string) => {
    const rows = headers.filter(line => line.startsWith(prefix));
    return rows.length === 1 && rows[0]!.replace(/ \d+ [+-]\d{4}$/, '') === `${prefix}${value}`;
  };
  const signed = headers.some(line => line.startsWith('gpgsig ') || line.startsWith('gpgsig-sha256 '));
  if (headers.some(line => line.startsWith('encoding ') && !/^encoding utf-?8$/i.test(line)) && raw.some(byte => byte >= 0x80)) {
    throw new Error('The configured Git commit encoding would reinterpret the verified UTF-8 message or identity.');
  }
  if (!exact('tree ', journal.binding.tree) || !exact('parent ', journal.binding.parent) ||
      !ident('author ', journal.author) || !ident('committer ', journal.committer) || signed !== journal.signingRequired ||
      split < 0 || !raw.subarray(split + 2).equals(Buffer.from(messageBytes(journal.message)))) {
    throw new Error(`Git delivery commit ${oid} does not have the verified parent, tree, identity and message.`);
  }
}

function checkParent(baseline: Baseline, journal: GitJournal) {
  checkedHead(baseline, journal.binding.parent, journal.commit);
  if (git(baseline.repository.worktree, ['rev-parse', `${journal.binding.parent}^{tree}`]).text() !== journal.binding.parentTree ||
      !isDeepStrictEqual(readRefProof(baseline), journal.refBefore)) {
    throw new Error('Git’s parent, symbolic HEAD or reference history changed; an old delivery intent cannot be continued.');
  }
  if (!isDeepStrictEqual(fileProof(baseline.repository.indexPath), beforeIndex(journal.binding))) {
    throw new Error('The real Git index changed after verification; it will not be replaced.');
  }
}

function save(journal: GitJournal, callbacks: GitCallbacks, update: Partial<GitJournal>) {
  const result = { ...journal, ...update };
  callbacks.save(result);
  return result;
}

export function executeGitDelivery(baseline: Baseline, binding: FreezeBinding, message: string,
  entries: readonly DeliveryEntry[], callbacks: GitCallbacks): GitJournal {
  const { worktree: root, indexPath, gitDir } = baseline.repository;
  if (binding.targetRef !== baseline.targetRef || !message.trim() || message.includes('\0') || !entries.length || binding.parentTree === binding.tree) {
    throw new Error('Git delivery requires a verified nonempty tree, exact message and the intended branch.');
  }
  validateEntries(baseline, entries);
  checkedHead(baseline, binding.parent);
  supported(baseline);
  if (stat(`${indexPath}.lock`)) throw new Error('Git index.lock is owned by another operation.');
  const policy = readPolicy(root);
  const refBefore = readRefProof(baseline);
  const before = fileImage(indexPath);
  if (!isDeepStrictEqual(before?.proof ?? null, beforeIndex(binding))) throw new Error('The real Git index changed after verification.');
  callbacks.verify('before');
  const dir = mkdtempSync(join(gitDir, 'omp-delivery-'));
  let journal: GitJournal = { version: 1, targetRef: baseline.targetRef, stage: 'intent', binding, message, refBefore,
    scratch: { name: basename(dir), identity: directoryIdentity(dir) }, policy: policy.policy,
    author: policy.author, committer: policy.committer, signingRequired: policy.sign };
  try { callbacks.save(journal); }
  catch (error) { cleanup(baseline, journal); throw error; }
  checkParent(baseline, journal);
  const { candidate, preparedIndex, indexAfter, installIndex, path } = prepareIndexes(baseline, journal, before, entries);
  const messagePath = join(dir, 'message');
  const messageText = Buffer.from(messageBytes(message));
  writeFileSync(messagePath, messageText, { flag: 'wx' });
  const paths = entries.map(entry => entry.path);
  for (const [hook, args] of [['pre-commit', []], ['prepare-commit-msg', [messagePath, 'message']], ['commit-msg', [messagePath]]] as const) {
    if (!policy.hooks.has(hook)) continue;
    git(root, ['hook', 'run', '--ignore-missing', hook, ...(args.length ? ['--', ...args] : [])], { index: candidate }).check();
    exactTree(root, candidate, journal, paths);
    if (!fileImage(messagePath)?.bytes.equals(messageText)) throw new Error(`Git ${hook} changed the verified commit message.`);
    callbacks.verify('before');
    checkParent(baseline, journal);
    assertPolicy(baseline, journal);
  }
  assertPolicy(baseline, journal);
  const commit = git(root, ['commit-tree', binding.tree, '-p', binding.parent, ...(policy.sign ? ['-S'] : []), '-F', messagePath]).text();
  checkCommit(baseline, { ...journal, commit });
  journal = save(journal, callbacks, { stage: 'prepared', commit, preparedIndex, indexAfter, installIndex, path });
  return recoverGitDelivery(baseline, journal, callbacks);
}

function indexLock(baseline: Baseline, journal: GitJournal) {
  const index = baseline.repository.indexPath;
  const lock = `${index}.lock`, scratch = scratchPath(baseline, journal);
  if (directoryIdentity(scratch) !== journal.scratch.identity) throw new Error('The prepared Git index directory was replaced.');
  const future = join(scratch, 'future');
  const prepared = journal.preparedIndex!;
  if (!imageMatches(fileProof(future), prepared)) throw new Error('The prepared Git index cannot be verified.');
  if (!stat(lock)) {
    try { linkSync(future, lock); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const assert = () => {
    if (!imageMatches(fileProof(lock), prepared)) throw new Error('Git index.lock is owned by another operation or its contents changed.');
  };
  assert();
  return { assert, install() { assert(); renameSync(lock, index); }, close() {
    const info = stat(lock);
    if (info?.isFile() && identity(info) === prepared.identity) rmSync(lock);
  } };
}

function verifyInstalled(baseline: Baseline, journal: GitJournal, callbacks: GitCallbacks) {
  checkedHead(baseline, journal.commit!, journal.commit);
  if (!imageMatches(fileProof(baseline.repository.indexPath), journal.indexAfter!)) {
    throw new Error(`Git commit ${journal.commit} exists but the installed user index has changed or cannot be proven.`);
  }
  callbacks.verify('installed');
  checkedHead(baseline, journal.commit!, journal.commit);
  if (!imageMatches(fileProof(baseline.repository.indexPath), journal.indexAfter!)) {
    throw new Error(`Git commit ${journal.commit} exists but the installed user index changed during verification.`);
  }
}

export function recoverGitDelivery(baseline: Baseline, original: GitJournal, callbacks: GitCallbacks): GitJournal {
  let journal = original;
  if (journal.version !== 1 || !stages.includes(journal.stage) || journal.stage === 'intent' || !journal.commit || !journal.preparedIndex || !journal.indexAfter ||
      journal.binding.targetRef !== baseline.targetRef || journal.targetRef !== baseline.targetRef) {
    throw new Error('The Git delivery intent has no durable commit and index plan.');
  }
  const { worktree: root, indexPath, gitDir, commonDir } = baseline.repository;
  supported(baseline);
  checkCommit(baseline, journal);
  const { parent } = journal.binding, commit = journal.commit;
  let head: string;
  try { head = projectHead(baseline); }
  catch { checkedHead(baseline, commit, commit); throw new Error('Cannot verify the recorded Git delivery target.'); }
  if (head !== parent && head !== commit) checkedHead(baseline, commit, commit);
  if (head === parent && !['prepared', 'advancing'].includes(journal.stage)) {
    throw new Error(`The recorded Git delivery commit ${commit} was already advanced; it cannot be applied again.`);
  }
  if (head === commit && journal.stage === 'prepared') throw new Error(`Git reached ${commit} before the recorded reference transaction began.`);
  if (journal.stage === 'verified') {
    verifyInstalled(baseline, journal, callbacks);
    cleanup(baseline, journal);
    return journal;
  }
  const installed = head === commit && imageMatches(fileProof(indexPath), journal.indexAfter);
  if (!installed) {
    if (head === parent) {
      checkParent(baseline, journal);
      assertPolicy(baseline, journal);
    } else if (['installed', 'post-hook', 'post-hook-done'].includes(journal.stage) ||
        !isDeepStrictEqual(fileProof(indexPath), beforeIndex(journal.binding))) {
      throw new Error(`Git commit ${commit} exists, but the user index changed; it will not be replaced.`);
    }
    const lock = indexLock(baseline, journal);
    try {
      if (head === parent) {
        callbacks.verify('before');
        checkParent(baseline, journal);
        const headLock = join(gitDir, 'HEAD.lock'), branchLock = join(commonDir, `${baseline.targetRef}.lock`);
        if (stat(headLock) || stat(branchLock)) throw new Error('The Git HEAD or target branch is already locked by another operation.');
        advanceDeliveryRef(root, parent, commit, journal.message.split('\n', 1)[0]!, () => {
          if (!stat(headLock)?.isFile() || !stat(branchLock)?.isFile()) throw new Error('Git did not lock the symbolic HEAD and its intended target together.');
          callbacks.verify('before');
          assertPolicy(baseline, journal);
          checkParent(baseline, journal);
          lock.assert();
          if (journal.stage === 'prepared') journal = save(journal, callbacks, { stage: 'advancing' });
        });
      }
      checkedHead(baseline, commit, commit);
      if (journal.stage === 'advancing') journal = save(journal, callbacks, { stage: 'advanced' });
      callbacks.verify('advanced');
      checkedHead(baseline, commit, commit);
      if (!isDeepStrictEqual(fileProof(indexPath), beforeIndex(journal.binding))) {
        throw new Error(`Git commit ${commit} exists, but the user index changed before installation.`);
      }
      if (journal.installIndex) lock.install();
    } finally { lock.close(); }
  } else if (journal.stage === 'advancing' || journal.stage === 'advanced') {
    // A crash may have landed both file operations without a durable installed receipt.
    callbacks.verify('advanced');
    const lock = stat(`${indexPath}.lock`);
    if (lock && !journal.installIndex) indexLock(baseline, journal).close();
  }
  verifyInstalled(baseline, journal, callbacks);
  if (journal.stage === 'post-hook') throw new Error(`Git commit ${commit} exists, but its post-commit hook outcome is unknown; it will not be replayed.`);
  if (journal.stage !== 'post-hook-done') {
    if (journal.stage !== 'installed') journal = save(journal, callbacks, { stage: 'installed' });
    if (assertPolicy(baseline, journal).hooks.has('post-commit')) {
      journal = save(journal, callbacks, { stage: 'post-hook' });
      // A nonzero post-commit hook cannot veto a real Git commit, but observed mutations can invalidate the receipt.
      const post = git(root, ['hook', 'run', '--ignore-missing', 'post-commit']);
      journal = save(journal, callbacks, { stage: 'post-hook-done', postHookExit: post.code });
      verifyInstalled(baseline, journal, callbacks);
    }
  }
  cleanup(baseline, journal);
  return save(journal, callbacks, { stage: 'verified' });
}
