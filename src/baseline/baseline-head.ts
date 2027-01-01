import { join } from 'node:path';
import { worktreeCapabilities } from '../publication/worktree-capabilities.ts';
import { blobLimit, checkedContentPaths, type ContentSource } from '../storage/content-object-files.ts';
import { withContentWriter } from '../storage/content-objects.ts';
import { captureGitSources } from '../storage/git-blob-sources.ts';
import { protectContentWriter, protectGitObjectSpool } from '../storage/workspace-object-maintenance.ts';
import { gitBaselineStamp } from './baseline-capture.ts';
import { captureGitignore, committedNamespace, gitignoreStamp, hashStable, UnstableWorkingFile, type BaseEntry,
  type CaptureControl } from './baseline-files.ts';
import { commitTree, digest, directoryIdentity, headEntries, identity, inspectRepository, order, stat, worktreeBoundary,
  type GitEntry, type RepositoryState } from './baseline-git.ts';
import type { Baseline, SourceEntry } from './baseline.ts';

type Worktree = Exclude<RepositoryState, { kind: 'unmanaged' }>;

const stabilityAttempts = 4;

function sameRepository(initial: Worktree, current: RepositoryState): current is Worktree {
  return current.kind !== 'unmanaged' && current.root === initial.root && current.rootIdentity === initial.rootIdentity &&
    JSON.stringify(current.repository) === JSON.stringify(initial.repository);
}

/** The worker owns a single pinned commit; only standalone capture may select another HEAD on retry. */
export function captureCommitBaseline(initial: Worktree, initializeCatalog: (root: string) => void,
  control: CaptureControl | undefined, retryChangedHead: boolean, owner?: string) {
  const { root, rootIdentity, repository } = initial;
  const signal = control?.signal;
  signal?.throwIfAborted();
  control?.assertAuthority?.();
  initializeCatalog(root);
  const paths = checkedContentPaths(root);
  const catalog = paths.bind();
  if (!catalog?.ino) throw new Error('Cannot establish the active baseline object catalog identity.');
  const catalogIdentity = identity(catalog);
  const capabilities = worktreeCapabilities(root);
  const internal = worktreeBoundary(root, repository.gitDir, repository.commonDir, repository.indexPath);
  function assertAuthority() {
    signal?.throwIfAborted();
    control?.assertAuthority?.();
    paths.check();
  }
  using protection = { [Symbol.dispose]: protectContentWriter(root) };
  function captureAttempt(state: Worktree) {
    assertAuthority();
    if (directoryIdentity(root) !== rootIdentity ||
        directoryIdentity(repository.worktree) !== repository.worktreeIdentity ||
        directoryIdentity(repository.gitDir) !== repository.gitIdentity ||
        directoryIdentity(repository.commonDir) !== repository.commonIdentity) {
      throw new Error('Git repository or project scope changed before baseline capture.');
    }
    const { head, targetRef } = state;
    const gitStamp = gitBaselineStamp(repository, targetRef);
    const tree = commitTree(repository, head);
    const rows = headEntries(repository, tree).filter(entry => !internal(entry.path));
    const namespace = committedNamespace(rows, signal);
    const progress = control?.scan?.('capturing-git-objects');
    const objects = captureGitSources(root, repository, rows, { signal, assertAuthority, onBytes: progress?.onBytes });
    function image(row: GitEntry): BaseEntry {
      const blob = objects.get(row.oid);
      if (!blob) throw new Error(`Missing Git baseline source ${row.oid} for ${row.path}`);
      return { path: row.path, mode: row.mode, object: blob.object, size: blob.size };
    }
    const index = stat(repository.indexPath);
    if (index && !index.isFile()) throw new Error(`Not a regular Git index: ${repository.indexPath}`);
    let indexFingerprint: string | null;
    try { indexFingerprint = index ? hashStable(repository.indexPath, index, { signal }).object : null; }
    catch (error) {
      if (gitBaselineStamp(repository, targetRef) !== gitStamp) throw new UnstableWorkingFile('Git index changed during baseline capture.');
      throw error;
    }
    let ignoreIndex: number | undefined;
    const original: SourceEntry[] = [];
    const entries: BaseEntry[] = [];
    for (const [key, row] of namespace) {
      signal?.throwIfAborted();
      if (key === '.gitignore') ignoreIndex = entries.length;
      if ('oid' in row) {
        const committed = image(row);
        original.push({ ...row, object: committed.object, size: committed.size });
        entries.push(committed);
        progress?.onEntry();
      } else entries.push(row);
    }
    let source: ContentSource | undefined;
    const { overlay, stamp: ignoreStamp } = captureGitignore(root, rootIdentity,
      ignoreIndex === undefined ? undefined : entries[ignoreIndex], candidate => { source = candidate; }, control);
    if (overlay) entries[ignoreIndex ?? entries.length] = overlay;
    entries.sort(order);
    const effectiveTree = digest(JSON.stringify(entries));
    const current = inspectRepository(root);
    if (!sameRepository(initial, current)) throw new Error('Git repository or project scope changed during baseline capture.');
    if (current.head !== head || current.targetRef !== targetRef) {
      const message = 'Git branch or HEAD changed during baseline capture.';
      if (retryChangedHead) throw new UnstableWorkingFile(message);
      throw new Error(message);
    }
    function verifyStamps() {
      if (gitBaselineStamp(repository, targetRef) !== gitStamp) throw new UnstableWorkingFile('Git index or reference changed during baseline capture.');
      if (gitignoreStamp(root) !== ignoreStamp) {
        throw new UnstableWorkingFile(`Working file changed during baseline capture: ${join(root, '.gitignore')}`);
      }
    }
    verifyStamps();
    assertAuthority();
    const pending = source;
    if (pending) {
      // Large worker streams need a physical ownership proof tied to the capture reservation.
      using spool = owner !== undefined && pending.size > blobLimit ? protectGitObjectSpool(root, owner) : undefined;
      withContentWriter(root, write => {
        try { write(pending, signal); }
        catch (error) {
          if (error instanceof UnstableWorkingFile) {
            throw new UnstableWorkingFile(`Working file changed during baseline capture: ${join(root, '.gitignore')}`, { cause: error });
          }
          throw error;
        }
        verifyStamps();
        assertAuthority();
      }, owner, undefined, spool && {
        relativeTemporary: spool.temporary, temporaryIdentity: spool.identity, bindTemporary: spool.bindStream,
      });
      verifyStamps();
      assertAuthority();
    }
    const baseline: Baseline = { root, rootIdentity, repository, targetRef, head, tree: effectiveTree, entries,
      gitBaseline: { version: 1, ...(overlay && { overlay }) }, headTree: { tree, entries: original },
      index: { fingerprint: indexFingerprint, entries: [] },
      workingTree: { tree: effectiveTree, exclusions: [], origins: [] }, worktreeCapabilities: capabilities, diskIdentities: {} };
    return { baseline, gitStamp, ignoreStamp, catalogIdentity };
  }
  let state = initial;
  for (let attempt = 0; ; attempt++) {
    try { return captureAttempt(state); }
    catch (error) {
      if (!(error instanceof UnstableWorkingFile) || attempt + 1 >= stabilityAttempts) throw error;
      if (retryChangedHead) {
        const current = inspectRepository(root);
        if (!sameRepository(initial, current)) throw new Error('Git repository or project scope changed during baseline capture.');
        state = current;
      }
    }
  }
}
