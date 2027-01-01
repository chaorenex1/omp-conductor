import { gitBaselineStamp } from './baseline-capture.ts';
import { captureCommitBaseline } from './baseline-head.ts';
import { commitTree, digest, headEntries, identity, indexEntries, inspectRepository, optionalFile, order, worktreeBoundary,
  type GitEntry, type GitRepository, type RepositoryState } from './baseline-git.ts';
import { baselineTrackedModes, directoryMode, findBaselineExclusion, gitObjectInputs, gitObjectSources, scanWorkingTreeSources,
  type BaseEntry, type CaptureControl, type Exclusion } from './baseline-files.ts';
import type { InitializationReceipt } from './baseline-legacy.ts';
import { worktreeCapabilities, type WorktreeCapabilities } from '../publication/worktree-capabilities.ts';
import { checkedContentPaths } from '../storage/content-object-files.ts';
import { createContentBatch, initializeContentObjects, requireContentObjects, withContentWriter,
  type ContentSource } from '../storage/content-objects.ts';
import { beginObjectBootstrap, ensureBaselineObjectCatalog, type ObjectBootstrap } from '../storage/object-bootstrap.ts';
import { retainGitLooseSourcesForCapture } from '../storage/retained-sources.ts';
import { protectGitObjectSpool } from '../storage/workspace-object-maintenance.ts';
import { sampleNativeTree, UnstableBaseline, type WorkImages } from './baseline-native-tree.ts';
import { withNativeCollector } from './native-collector.ts';

export type { BaseEntry, Exclusion };
export type { InitializationPlan, InitializationReceipt } from './baseline-legacy.ts';

export type SourceEntry = GitEntry & { object: string | null; size: number };
type Change = 'unchanged' | 'added' | 'deleted' | 'modified';
export type UserSource = { path: string; staged: Change; unstaged: Change | 'excluded' };

export type Baseline = {
  root: string;
  rootIdentity: string;
  targetRef: string;
  head: string | null;
  tree: string;
  entries: BaseEntry[];
  gitBaseline?: { version: 1; overlay?: BaseEntry };
  repository: GitRepository;
  headTree: { tree: string | null; entries: SourceEntry[] };
  index: { fingerprint: string | null; entries: SourceEntry[] };
  workingTree: { tree: string; exclusions: Exclusion[]; origins: UserSource[] };
  worktreeCapabilities?: WorktreeCapabilities;
  diskIdentities?: Record<string, string>;
  initialization?: InitializationReceipt;
};

function sourceChange(before: GitEntry | undefined, after: GitEntry | undefined): Change {
  if (!before) return after ? 'added' : 'unchanged';
  if (!after) return 'deleted';
  return before.oid === after.oid && before.mode === after.mode ? 'unchanged' : 'modified';
}

type Worktree = Exclude<RepositoryState, { kind: 'unmanaged' }>;

function requireWorktree(state: RepositoryState): asserts state is Worktree {
  if (state.kind === 'unmanaged') {
    throw new Error('No Git baseline: the project is not inside an existing Git worktree. Initialize Git and retry with the same coordinator name. No commit is required.');
  }
}

const stabilityAttempts = 4;

export async function captureWorkerBaseline(state: RepositoryState,
  control: CaptureControl & { assertAuthority(): void }, operation: string): Promise<{
    baseline: Baseline; gitStamp: string; catalogIdentity?: string; ignoreStamp?: string;
  }> {
  requireWorktree(state);
  if (control.legacyCapture || control.legacyLooseObjects) return captureLegacyWorkerBaseline(state, control, operation);
  return captureCommitBaseline(state, ensureBaselineObjectCatalog, control, false, operation);
}

async function captureLegacyWorkerBaseline(state: Worktree,
  control: CaptureControl & { assertAuthority(): void }, operation: string) {
  const { root } = state;
  const signal = control.signal;
  const facts = readBaselineInputs(state, signal);
  const { internal, tracked, repository } = facts;
  const modes = baselineTrackedModes(tracked, internal, signal);
  const capabilities = worktreeCapabilities(root);
  let catalog: { id: string; check(): void } | undefined;
  function prepareActiveCatalog() {
    control.assertAuthority();
    if (catalog) { catalog.check(); return; }
    ensureBaselineObjectCatalog(root);
    const paths = checkedContentPaths(root);
    const file = paths.bind();
    if (!file?.ino) throw new Error('Cannot establish the active baseline object catalog identity.');
    catalog = { id: identity(file), check: paths.check };
  }
  const candidates = control.legacyLooseObjects ? [] : agreedGitInputs(facts);
  const objects = candidates.length ? await retainGitLooseSourcesForCapture(root, repository, candidates, {
    signal, prepareCatalog: prepareActiveCatalog,
    assertAuthority() { control.assertAuthority(); catalog?.check(); },
  }) : new Map<string, { object: string; size: number }>();
  const retainedSources = objects.size ? new Map<string, { object: string; size: number }>() : undefined;
  if (retainedSources) for (const { path, oid } of candidates) {
    const source = objects.get(oid);
    if (source) retainedSources.set(path, source);
  }
  function collect(bootstrap?: ObjectBootstrap, manifest?: Map<string, number>) {
    catalog?.check();
    const progress = control.scan?.('capturing-working-tree');
    return withNativeCollector(root, { rootIdentity: state.rootIdentity, signal, assertAuthority: control.assertAuthority,
      operation, legacyLooseObjects: control.legacyLooseObjects, onReadBytes: progress?.onBytes,
      ...(bootstrap && { database: bootstrap.database, databaseIdentity: bootstrap.databaseIdentity, onSpawn: bootstrap.enroll }) },
    async collector => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await sampleNativeTree(collector, { rootIdentity: state.rootIdentity, modes, internal, signal, progress,
            manifest, retainedSources });
        } catch (error) {
          if (!(error instanceof UnstableBaseline) || attempt + 1 >= stabilityAttempts) throw error;
        }
      }
    });
  }
  let tree: WorkImages | undefined;
  if (control.legacyLooseObjects) requireContentObjects(root);
  else if (!retainedSources) {
    const bootstrap = beginObjectBootstrap(root, operation, control.assertAuthority);
    if (bootstrap) {
      try {
        const manifest = new Map<string, number>();
        tree = await collect(bootstrap, manifest);
        const receipt = { entries: manifest };
        if (!bootstrap.publish(receipt)) await bootstrap.replay(receipt, signal);
      } finally { bootstrap.close(); }
    } else prepareActiveCatalog();
  }
  tree ??= await collect();
  const eager = objects.size ? tracked.filter(entry => !objects.has(entry.oid)) : tracked;
  if (eager.length) {
    control.assertAuthority();
    using spool = protectGitObjectSpool(root, operation);
    using batch = createContentBatch(root, operation, undefined, signal, {
      legacyLoose: control.legacyLooseObjects, relativeTemporary: spool.temporary, temporaryIdentity: spool.identity,
      bindTemporary: spool.bindStream,
    });
    const progress = control.scan?.('capturing-git-objects');
    for await (const { oid, input, size } of gitObjectInputs(repository.worktree, eager, repository.objectFormat,
      spool, { signal, onBytes: progress?.onBytes })) {
      const object = await batch.capture(input);
      objects.set(oid, { object, size });
      if (Buffer.isBuffer(input)) progress?.onBytes(size);
      progress?.onEntry();
    }
    await batch.flush();
  }

  // The sampled bytes are the team's merge base. Delivery compares them with the then-current worktree.
  verifyBaselineInputs(state, facts, control);
  catalog?.check();
  return { baseline: buildBaseline(state, facts, tree, objects, capabilities), gitStamp: facts.gitStamp, catalogIdentity: catalog?.id };
}

/** Prepare the same HEAD and root .gitignore inputs as startup, without accepting a team baseline. */
export function prepareBaseline(root: string, control?: CaptureControl): Baseline {
  control?.signal?.throwIfAborted();
  const state = inspectRepository(root);
  requireWorktree(state);
  if (!control?.legacyCapture && !control?.legacyLooseObjects) {
    return captureCommitBaseline(state, initializeContentObjects, control, true).baseline;
  }
  initializeContentObjects(state.root);
  return withContentWriter(state.root, (write, flush) => {
    const steps = captureBaselineSteps(state, control);
    try {
      for (let step = steps.next(); ; step = steps.next()) {
        if (step.done) return step.value;
        if (step.value) write(step.value, control?.signal);
        else flush();
      }
    } finally { steps.return(undefined as never); }
  });
}

type BaselineInputs = {
  repository: GitRepository; head: string | null; gitStamp: string; tree: string | null; indexFingerprint: string | null;
  internal: (path: string) => boolean; headFiles: GitEntry[]; indexFiles: GitEntry[]; tracked: readonly GitEntry[];
};
type GitImages = ReadonlyMap<string, { object: string; size: number }>;

function readBaselineInputs(state: Worktree, signal?: AbortSignal): BaselineInputs {
  signal?.throwIfAborted();
  const { repository, head } = state;
  const gitStamp = gitBaselineStamp(repository, state.targetRef);
  const tree = commitTree(repository, head);
  const indexBytes = optionalFile(repository.indexPath);
  const indexFingerprint = indexBytes ? digest(indexBytes) : null;
  const internal = worktreeBoundary(state.root, repository.gitDir, repository.commonDir, repository.indexPath);
  const headFiles = headEntries(repository, tree).filter(entry => !internal(entry.path));
  const indexFiles = indexEntries(repository.worktree, repository.scope).filter(entry => !internal(entry.path));
  return { repository, head, gitStamp, tree, indexFingerprint, internal, headFiles, indexFiles, tracked: headFiles.concat(indexFiles) };
}

function agreedGitInputs({ headFiles, indexFiles }: BaselineInputs) {
  const candidates: GitEntry[] = [];
  let i = 0;
  for (const entry of indexFiles) {
    while (i < headFiles.length && headFiles[i]!.path < entry.path) i++;
    const head = headFiles[i];
    if (entry.stage === 0 && head?.path === entry.path && sourceChange(head, entry) === 'unchanged') candidates.push(entry);
  }
  return candidates;
}

function* captureBaselineSteps(state: Worktree, control?: CaptureControl): Generator<ContentSource | undefined, Baseline> {
  const signal = control?.signal;
  const input = readBaselineInputs(state, signal);
  const { repository, tracked, internal } = input;
  // HEAD and the index keep independent content objects, even when the disk matches HEAD again.
  const identities = new Map<string, string>();
  const { entries, exclusions } = yield* scanWorkingTreeSources(state.root, tracked, { identities, internal, signal,
    ...control?.scan?.('capturing-working-tree') });
  const objects = yield* gitObjectSources(state.root, repository.worktree, tracked, repository.objectFormat, {
    signal, ...control?.scan?.('capturing-git-objects'),
  });
  yield undefined; // Persist every byte before proving and staging the baseline reference.
  const capabilities = worktreeCapabilities(state.root);
  verifyBaselineInputs(state, input, control);
  return buildBaseline(state, input, { entries, exclusions, identities }, objects, capabilities);
}

function verifyBaselineInputs(state: Worktree, input: BaselineInputs, control?: CaptureControl) {
  const { repository, head, gitStamp, indexFingerprint } = input;
  const afterState = inspectRepository(state.root);
  const afterIndex = optionalFile(repository.indexPath);
  if (afterState.kind !== state.kind || state.rootIdentity !== afterState.rootIdentity ||
    afterState.head !== head || afterState.targetRef !== state.targetRef ||
    JSON.stringify(afterState.repository) !== JSON.stringify(repository) || gitBaselineStamp(repository, state.targetRef) !== gitStamp ||
    (afterIndex ? digest(afterIndex) : null) !== indexFingerprint) {
    throw new Error('Git repository, index or reference changed during baseline capture.');
  }
  control?.signal?.throwIfAborted();
  control?.assertAuthority?.();
}

function buildBaseline(state: Worktree, input: BaselineInputs, { entries, exclusions, identities }: WorkImages,
  objects: GitImages, capabilities: WorktreeCapabilities): Baseline {
  const { repository, head, tree, indexFingerprint, headFiles, indexFiles } = input;
  const hydrate = (rows: GitEntry[]): SourceEntry[] => rows.map(row => ({ ...row, ...objects.get(row.oid)! }));
  const original = hydrate(headFiles);
  const staged = hydrate(indexFiles);
  const workByPath = new Map(entries.map(row => [row.path, row]));
  const headByPath = new Map(original.map(row => [row.path, row]));
  const indexByPath = new Map(staged.map(row => [row.path, row]));
  const paths = new Set([...headByPath.keys(), ...indexByPath.keys(), ...workByPath.keys()]);
  const origins = [...paths].map(path => {
    const before = headByPath.get(path);
    const index = indexByPath.get(path);
    const actual = workByPath.get(path);
    const row: UserSource = { path, staged: sourceChange(before, index),
      unstaged: !actual && findBaselineExclusion(exclusions, path) ? 'excluded' :
        !index ? actual ? 'added' : 'unchanged' :
        !actual ? 'deleted' : actual.object === index.object && actual.mode === index.mode ? 'unchanged' : 'modified' };
    if (actual?.mode === directoryMode && !before && !index) row.unstaged = 'unchanged';
    return row;
  }).sort(order);
  const workTree = digest(JSON.stringify(entries));
  return { root: state.root, rootIdentity: state.rootIdentity, repository, targetRef: state.targetRef, head, tree: workTree, entries,
    headTree: { tree, entries: original }, index: { fingerprint: indexFingerprint, entries: staged },
    workingTree: { tree: workTree, exclusions, origins }, worktreeCapabilities: capabilities,
    diskIdentities: Object.fromEntries(entries.map(({ path }) => [path, identities.get(path)!])) };
}
