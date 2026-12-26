import guidance from '../../prompts/guidance.json';
import { closeSync, fsyncSync, fstatSync, openSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkPath, digest, directoryIdentity, fold, git, headEntries, identity, indexEntries, inspectRepository, stat, type GitEntry } from '../baseline/baseline-git.ts';
import { fileMode, objectWriter, readGitObjects, readStable } from '../baseline/baseline-files.ts';
import type { Baseline, SourceEntry } from '../baseline/baseline.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { contributionObjects, diffSpans, type FileDelta, type Span, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { PosixWorktree } from './posix-worktree.ts';
import { NtfsHandles, type NtfsObject } from './protected-ntfs.ts';

function checkedHead(baseline: Baseline): string {
  const actual = inspectRepository(baseline.root);
  if (actual.kind !== 'existing' || !actual.head || actual.targetRef !== baseline.targetRef ||
    actual.rootIdentity !== baseline.rootIdentity || !isDeepStrictEqual(actual.repository, baseline.repository)) {
    throw new ContributionError('STALE_GIT_INPUT', 'Git target, repository or working tree identity changed.');
  }
  return actual.head;
}

function checkedIndex(path: string) {
  const info = stat(path);
  if (!info) return { digest: null, token: null };
  if (!info.isFile() || !info.ino) throw new ContributionError('STALE_GIT_INPUT', 'The real index is not a verified regular file.');
  const hash = digest(readStable(path, info));
  return { digest: hash, token: `${identity(info)}:${hash}` };
}

// Adjacent nonempty ranges can be independent; an insertion on a changed boundary cannot be assumed so.
function intersects(a: number, b: number, c: number, d: number) {
  if (a === b) return c <= a && a <= d;
  if (c === d) return a <= c && c <= b;
  return a < d && c < b;
}

function overlapsTwoLayers(staged: readonly Span[], unstaged: readonly Span[], team: readonly Span[]) {
  return unstaged.some(undone => staged.some(change => intersects(change.outputStart, change.outputEnd, undone.start, undone.end)) &&
    team.some(change => intersects(undone.outputStart, undone.outputEnd, change.start, change.end)));
}

export type PublicationGitInput = { head: string; index: string | null };

export function readPublicationGitInput(baseline: Baseline): PublicationGitInput {
  const { worktree, indexPath } = baseline.repository;
  const head = checkedHead(baseline);
  if (head !== baseline.head) {
    const ancestry = git(worktree, ['merge-base', '--is-ancestor', baseline.head, head]);
    if (ancestry.code === 1) throw new ContributionError('STALE_GIT_INPUT', 'The real branch no longer descends from the starting commit.');
    ancestry.check();
  }
  return { head, index: checkedIndex(indexPath).token };
}

export function checkPublicationInput(baseline: Baseline, work: Tree, files: readonly FileDelta[]): PublicationGitInput {
  const { worktree, scope, objectFormat } = baseline.repository;
  const input = readPublicationGitInput(baseline);
  const { head, index } = input;
  const beforeHead = head === baseline.head ? baseline.headTree.entries :
    headEntries(baseline.repository, git(worktree, ['rev-parse', `${head}^{tree}`]).text());
  const beforeIndex = (index?.slice(index.lastIndexOf(':') + 1) ?? null) === baseline.index.fingerprint ?
    baseline.index.entries : indexEntries(worktree, scope);
  const writes = new Map<string, FileDelta>();
  const parents = new Set<string>();
  for (const file of files) {
    const key = fold(file.path);
    if (writes.has(key)) throw new ContributionError('GIT_INDEX_UNVERIFIED', `Ambiguous write path at ${file.path}.`);
    writes.set(key, file);
    for (let slash = key.lastIndexOf('/'); slash > 0; slash = key.lastIndexOf('/', slash - 1)) parents.add(key.slice(0, slash));
  }
  function touched(key: string) {
    if (writes.has(key) || parents.has(key)) return true;
    for (let slash = key.lastIndexOf('/'); slash > 0; slash = key.lastIndexOf('/', slash - 1)) {
      if (writes.has(key.slice(0, slash))) return true;
    }
    return false;
  }
  const row = (entries: readonly GitEntry[]) => {
    const scoped = new Map<string, GitEntry>();
    for (const entry of entries) {
      const key = fold(entry.path);
      if (!touched(key)) continue;
      if (scoped.has(key)) throw new ContributionError('GIT_INDEX_UNVERIFIED', `Ambiguous Git entry at ${entry.path}.`, { path: entry.path });
      scoped.set(key, entry);
    }
    return scoped;
  };
  const originals = row(beforeHead), staged = row(beforeIndex);
  const changed = new Map<string, { path: string; head?: GitEntry; index?: GitEntry }>();
  for (const key of new Set([...originals.keys(), ...staged.keys()])) {
    const p = originals.get(key), i = staged.get(key);
    if (p?.oid === i?.oid && p?.mode === i?.mode && p?.path === i?.path) continue;
    const path = (p ?? i)!.path;
    changed.set(key, { path, head: p, index: i });
  }
  const unknownFlag = [...staged.values()].find(entry => entry.stage !== 0 || entry.flag !== 'H' || /^0+$/.test(entry.oid));
  if (unknownFlag) throw new ContributionError('GIT_INDEX_UNVERIFIED', `Unsupported staged entry at ${unknownFlag.path}.`, { path: unknownFlag.path });
  if (changed.size) {
    const working = new Map<string, TreeEntry>();
    for (const entry of work.values()) {
      const key = fold(entry.path);
      if (!changed.has(key)) continue;
      if (working.has(key)) throw new ContributionError('GIT_INDEX_UNVERIFIED', `Ambiguous worktree entry at ${entry.path}.`, { path: entry.path });
      working.set(key, entry);
    }
    const desired = [...changed.values()].flatMap(({ head: p, index: i }) =>
      [p, i].filter((entry): entry is GitEntry => !!entry && !('object' in entry) && [fileMode, 0o100755].includes(entry.mode)));
    const content = readGitObjects(worktree, desired, objectFormat, objectWriter(baseline.root));
    const objects = contributionObjects(baseline.root);
    const lookup = (entry: GitEntry | undefined): SourceEntry | undefined => {
      if (!entry) return;
      if ('object' in entry) return entry as SourceEntry;
      const blob = content.get(entry.oid);
      return blob && { ...entry, ...blob };
    };
    for (const [key, { path, head: p, index: i }] of changed) {
      const expected = working.get(key), parent = lookup(p), stagedEntry = lookup(i), team = writes.get(key);
      if ((!i && !expected) || (stagedEntry?.object && expected?.object === stagedEntry.object && expected.mode === stagedEntry.mode)) continue;
      if (parent?.object && stagedEntry?.object && expected?.object && team?.before?.object && team.after?.object &&
        parent.mode === stagedEntry.mode && stagedEntry.mode === expected.mode && expected.mode === team.after.mode) {
        const stagedBytes = objects.read(stagedEntry), workingBytes = objects.read(expected);
        const first = diffSpans(objects.read(parent), stagedBytes), second = diffSpans(stagedBytes, workingBytes);
        const third = diffSpans(workingBytes, objects.read(team.after));
        if (Array.isArray(first) && Array.isArray(second) && Array.isArray(third) && !overlapsTwoLayers(first, second, third)) continue;
      }
      const actualPath = team?.path ?? expected?.path ?? path;
      throw new ContributionError('USER_LAYER_OVERLAP', `Cannot preserve both staged and unstaged changes at ${actualPath}.`,
        { path: actualPath, layers: ['index', 'working-tree'] });
    }
  }
  assertPublicationInput(baseline, input);
  return input;
}

export function assertPublicationInput(baseline: Baseline, input: PublicationGitInput): void {
  if (checkedHead(baseline) !== input.head || checkedIndex(baseline.repository.indexPath).token !== input.index) {
    throw new ContributionError('STALE_GIT_INPUT', 'Git HEAD or index changed in the protected publication window.');
  }
}

export interface ProtectedGitInput {
  assertHeld(input: PublicationGitInput): void;
  close(): void;
}

function ntfsGitPins() {
  const nt = new NtfsHandles();
  const drives = new Map<string, NtfsObject>(), parents = new Map<string, NtfsObject>(), files: NtfsObject[] = [];
  function directory(path: string): NtfsObject {
    const known = parents.get(path);
    if (known) return known;
    const { root, base } = parse(path);
    if (!/^[a-z]:\\$/i.test(root)) throw new ContributionError('UNSUPPORTED_GIT_INPUT', 'Git metadata requires a verified local NTFS path.');
    if (path === root) {
      const drive = nt.drive(root);
      drives.set(root, drive);
      parents.set(root, drive);
      return drive;
    }
    const result = nt.child(directory(dirname(path)), base, path, true, 'content-directory', false);
    parents.set(path, result);
    return result;
  }
  return {
    pin(path: string) {
      const { base, dir } = parse(path);
      const result = nt.child(directory(dir), base, path, false, 'read');
      files.push(result);
      return result;
    },
    verify() {
      for (const drive of drives.values()) nt.checkDrive(drive);
      for (const parent of parents.values()) nt.check(parent, false);
      for (const file of files) nt.check(file, false);
    },
    close() { nt.close(); },
  };
}

function posixGitPins(baseline: Baseline) {
  const parents = new Map<string, PosixWorktree>();
  const files: { path: string; fd: number; stamp: string }[] = [];
  let closed = false;
  const stamp = (info: BigIntStats) => `${identity(info)}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  const changed = (path: string) =>
    new ContributionError('STALE_GIT_INPUT', `The retained Git metadata changed: ${path}`);
  return {
    pin(path: string) {
      const { dir, base } = parse(path);
      let parent = parents.get(dir);
      if (!parent) parents.set(dir, parent = new PosixWorktree(dir));
      const info = stat(path);
      if (!info?.isFile() || !info.ino) throw changed(path);
      const fd = parent.child(parent.rootFd, base, 'file');
      if (fd === undefined) throw changed(path);
      const initial = stamp(info);
      files.push({ path, fd, stamp: initial });
      if (stamp(fstatSync(fd, { bigint: true })) !== initial) throw changed(path);
      return { path, identity: identity(info) };
    },
    verify() {
      if (closed) throw new ContributionError('STALE_GIT_INPUT', 'The Git input observation has closed.');
      try {
        for (const parent of parents.values()) parent.verify();
      } catch (error) {
        throw new ContributionError('STALE_GIT_INPUT', `The retained Git directory binding changed: ${String(error)}`);
      }
      const { worktree, worktreeIdentity, gitDir, gitIdentity, commonDir, commonIdentity } = baseline.repository;
      if (directoryIdentity(worktree) !== worktreeIdentity || directoryIdentity(gitDir) !== gitIdentity ||
          directoryIdentity(commonDir) !== commonIdentity) throw changed(gitDir);
      for (const file of files) {
        const actual = stat(file.path);
        if (!actual || stamp(actual) !== file.stamp || stamp(fstatSync(file.fd, { bigint: true })) !== file.stamp) {
          throw changed(file.path);
        }
      }
    },
    close() {
      if (closed) return;
      closed = true;
      const errors: unknown[] = [];
      for (const { fd } of files) try { closeSync(fd); } catch (error) { errors.push(error); }
      files.length = 0;
      for (const parent of parents.values()) try { parent.close(); } catch (error) { errors.push(error); }
      parents.clear();
      if (errors.length) throw new AggregateError(errors, 'Cannot release POSIX Git input observations.');
    },
  };
}

/** Retain the actual Git inputs under the worktree mutex, without creating Git locks. */
export function retainPublicationGitInput(baseline: Baseline): ProtectedGitInput {
  const { worktree, gitDir, commonDir, indexPath } = baseline.repository;
  if (git(worktree, ['rev-parse', '--show-ref-format']).text() !== 'files' ||
      git(worktree, ['rev-parse', '--shared-index-path']).text()) {
    throw new ContributionError('UNSUPPORTED_GIT_INPUT', 'Protected publication requires loose branch references and a standalone index.');
  }
  checkPath(baseline.targetRef);
  const targetPath = join(commonDir, baseline.targetRef);
  if (!stat(targetPath)?.isFile() || !stat(indexPath)?.isFile()) {
    throw new ContributionError('UNSUPPORTED_GIT_INPUT', 'Cannot retain an absent loose branch ref or index for protected publication.');
  }
  const { pin, verify, close } = process.platform === 'win32' ? ntfsGitPins() : posixGitPins(baseline);
  try {
    const head = pin(join(gitDir, 'HEAD'));
    const branch = pin(targetPath);
    const index = pin(indexPath);
    pin(join(commonDir, 'config'));
    const dotGit = join(worktree, '.git');
    if (fold(resolve(dotGit)) !== fold(gitDir)) pin(dotGit);
    if (commonDir !== gitDir) {
      pin(join(gitDir, 'commondir'));
      pin(join(gitDir, 'gitdir'));
    }
    return {
      assertHeld(input) {
        verify();
        const liveHead = checkedIndex(head.path);
        const liveBranch = checkedIndex(branch.path);
        const rawHead = `ref: ${baseline.targetRef}`;
        if (![`${rawHead}\n`, `${rawHead}\r\n`].some(bytes => liveHead.token === `${head.identity}:${digest(bytes)}`) ||
          ![`${input.head}\n`, `${input.head}\r\n`].some(bytes => liveBranch.token === `${branch.identity}:${digest(bytes)}`) ||
          !input.index?.startsWith(`${index.identity}:`) || checkedIndex(index.path).token !== input.index) {
          throw new ContributionError('STALE_GIT_INPUT', 'The retained Git HEAD, direct branch or index does not match the verified input.');
        }
      },
      close,
    };
  } catch (error) {
    try { close(); }
    catch (closeError) { throw new AggregateError([error, closeError], 'Git input admission and handle release failed.'); }
    throw error;
  }
}

export type WorktreeMarker = { batchId: string; goalId: string; rootIdentity: string; runEpoch: number; scope: string };
export interface WorktreePublicationGuard { assertHeld(): void; release(): void; }
const markerName = 'omp-conductor-pending-publication';

function readMarker(path: string) {
  const info = stat(path);
  if (!info) return;
  if (!info.isFile() || info.size > 4096n || info.ino === 0n) {
    throw new ContributionError('RECOVERY_REQUIRED', 'The real worktree has an unrecognized publication guard.');
  }
  return { identity: identity(info), bytes: readStable(path, info).toString('utf8') };
}

export function assertWorktreePublicationClear(baseline: Baseline): void {
  if (readMarker(join(baseline.repository.gitDir, markerName))) throw new ContributionError('RECOVERY_REQUIRED',
    'A durable publication guard still exists for this Git worktree; reconcile it before continuing.');
}

/** The real-worktree mutex must already be held. The Git directory is specific to this worktree. */
export function guardWorktreePublication(baseline: Baseline, marker: WorktreeMarker,
  isSettled: (batchId: string) => boolean): WorktreePublicationGuard {
  const path = join(baseline.repository.gitDir, markerName);
  const old = readMarker(path);
  if (old) {
    let origin: WorktreeMarker | undefined;
    try { origin = JSON.parse(old.bytes); } catch { /* An incomplete guard is still a guard. */ }
    if (origin?.goalId !== marker.goalId || origin.rootIdentity !== marker.rootIdentity || typeof origin.batchId !== 'string' ||
      !isSettled(origin.batchId) || readMarker(path)?.identity !== old.identity) {
      throw new ContributionError('RECOVERY_REQUIRED', guidance.reconcileGuard);
    }
    unlinkSync(path);
  }
  const bytes = JSON.stringify(marker);
  let fd: number;
  try { fd = openSync(path, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new ContributionError('RECOVERY_REQUIRED', 'Another publication guard exists for this Git worktree.');
  }
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  return resumeWorktreePublication(baseline, marker);
}

/** Only the exact durable marker of the admitted intent may be resumed or removed. Hold the real-worktree mutex. */
export function resumeWorktreePublication(baseline: Baseline, marker: WorktreeMarker): WorktreePublicationGuard {
  const guard = existingWorktreePublication(baseline, marker);
  if (!guard) throw new ContributionError('RECOVERY_REQUIRED', 'The exact real-worktree publication guard is missing.');
  return guard;
}

export function existingWorktreePublication(baseline: Baseline, marker: WorktreeMarker): WorktreePublicationGuard | undefined {
  const path = join(baseline.repository.gitDir, markerName);
  const bytes = JSON.stringify(marker);
  const markerFile = readMarker(path);
  if (!markerFile) return;
  if (markerFile.bytes !== bytes) throw new ContributionError('RECOVERY_REQUIRED',
    'The real-worktree publication guard does not belong to this exact intent.');
  const assertHeld = () => {
    const current = readMarker(path);
    if (!current || current.identity !== markerFile.identity || current.bytes !== bytes) {
      throw new ContributionError('RECOVERY_REQUIRED', 'The durable real-worktree publication guard changed.');
    }
  };
  return { assertHeld, release() { assertHeld(); unlinkSync(path); } };
}
