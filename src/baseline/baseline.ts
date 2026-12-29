import { gitBaselineStamp } from './baseline-capture.ts';
import { digest, git, headEntries, identity, indexEntries, inspectRepository, optionalFile, order, worktreeBoundary,
  type GitEntry, type GitRepository, type RepositoryState } from './baseline-git.ts';
import { baselineTrackedModes, directoryMode, findBaselineExclusion, gitObjectInputs, gitObjectSources, scanWorkingTree, scanWorkingTreeSources,
  type BaseEntry, type CaptureControl, type Exclusion } from './baseline-files.ts';
import { initializationJournal, initializeProject, planInitialization,
  type InitializationJournal, type InitializationPlan, type InitializationReceipt } from './baseline-init.ts';
import { worktreeCapabilities, type WorktreeCapabilities } from '../publication/worktree-capabilities.ts';
import { checkedContentPaths } from '../storage/content-object-files.ts';
import { createContentBatch, initializeContentObjects, requireContentObjects, withContentWriter,
  type ContentSource } from '../storage/content-objects.ts';
import { beginObjectBootstrap, ensureBaselineObjectCatalog, type ObjectBootstrap } from '../storage/object-bootstrap.ts';
import { retainGitLooseSourcesForCapture } from '../storage/retained-sources.ts';
import { protectGitObjectSpool } from '../storage/workspace-object-maintenance.ts';
import { affectedBaselinePaths, projectNativeTree, sampleNativeTree, UnstableBaseline,
  type BaselineScope, type NativeTree, type WorkImages } from './baseline-native-tree.ts';
import { openBaselineWindow } from './baseline-window.ts';
import { withNativeCollector } from './native-collector.ts';

export type { BaseEntry, Exclusion, InitializationPlan, InitializationReceipt };
export type ProjectAnalysis = RepositoryState & { initialization?: InitializationPlan; recovering?: boolean };

export type SourceEntry = GitEntry & { object: string | null; size: number };
type Change = 'unchanged' | 'added' | 'deleted' | 'modified';
export type UserSource = { path: string; staged: Change; unstaged: Change | 'excluded' };

export type Baseline = {
  root: string;
  rootIdentity: string;
  targetRef: string;
  head: string;
  tree: string;
  entries: BaseEntry[];
  repository: GitRepository;
  headTree: { tree: string; entries: SourceEntry[] };
  index: { fingerprint: string | null; entries: SourceEntry[] };
  workingTree: { tree: string; exclusions: Exclusion[]; origins: UserSource[] };
  worktreeCapabilities?: WorktreeCapabilities;
  diskIdentities?: Record<string, string>;
  initialization?: InitializationReceipt;
};

/** Read-only with respect to the project. An initialization digest is a proposal, not authorization. */
export function analyzeProject(root: string, control?: CaptureControl): ProjectAnalysis {
  control?.signal?.throwIfAborted();
  const state = inspectRepository(root);
  const journal = initializationJournal(state);
  if (journal && !journal.receipt) return { ...state, initialization: journal.plan, recovering: true };
  if (journal?.receipt && state.repository?.gitIdentity !== journal.gitIdentity) {
    throw new Error('Git initialization receipt refers to a different repository');
  }
  return state.kind === 'existing' ? state : { ...state, initialization: planInitialization(state, control) };
}

function sourceChange(before: GitEntry | undefined, after: GitEntry | undefined): Change {
  if (!before) return after ? 'added' : 'unchanged';
  if (!after) return 'deleted';
  return before.oid === after.oid && before.mode === after.mode ? 'unchanged' : 'modified';
}

function assertExistingBaseline(state: ProjectAnalysis) {
  if (state.kind !== 'existing' || state.initialization) throw new Error('An existing Git repository with settled history is required.');
}

/** Capture an existing repository without creating or recovering Git history. */
export function captureExistingBaseline(state: ProjectAnalysis, control?: CaptureControl): Baseline {
  assertExistingBaseline(state);
  return captureBaseline(state, undefined, control);
}

/** Recover a verified initialization receipt without resuming any Git effects. */
export function captureSealedInitialization(root: string, approval: string, control?: CaptureControl): Baseline {
  return captureSealedBaseline(inspectRepository(root), approval, control);
}

export function captureSealedBaseline(state: RepositoryState, approval: string, control?: CaptureControl,
  journal = initializationJournal(state)): Baseline {
  const { receipt, index } = sealedBaselineInputs(state, approval, journal);
  const baseline = captureBaseline(state, receipt, control);
  verifySealedBaseline(baseline, receipt, index);
  return baseline;
}

function sealedBaselineInputs(state: RepositoryState, approval: string, journal: InitializationJournal | undefined) {
  const receipt = journal?.receipt;
  const candidate = journal?.candidate;
  if (!journal || !receipt || !candidate || journal.plan.digest !== approval || receipt.plan !== approval ||
      !state.repository || state.repository.gitIdentity !== journal.gitIdentity || receipt.targetRef !== state.targetRef ||
      receipt.head !== candidate.head || receipt.head !== state.head || receipt.tree !== candidate.tree) {
    throw new Error('No matching sealed Git initialization receipt is available.');
  }
  return { receipt, index: candidate.index };
}

function verifySealedBaseline(baseline: Baseline, receipt: InitializationReceipt, index: string) {
  if (baseline.index.fingerprint !== index || baseline.headTree.tree !== receipt.tree) {
    throw new Error('The sealed Git initialization index or tree no longer matches its receipt.');
  }
}

/** Prepare a baseline after explicitly approved initialization or during its journal recovery. */
export function prepareBaseline(root: string, approval?: string, control?: CaptureControl): Baseline {
  const { state, initialization } = initializedBaselineInputs(root, approval, control);
  return captureBaseline(state, initialization, control);
}

function initializedBaselineInputs(root: string, approval?: string, control?: CaptureControl) {
  const first = inspectRepository(root);
  const initialization = initializeProject(first, approval, control);
  const state = first.kind === 'existing' && !initialization ? first : inspectRepository(first.root);
  if (state.rootIdentity !== first.rootIdentity) throw new Error('A verified real Git baseline is required');
  return { state, initialization };
}

type WorkerBaseline = { kind: 'existing'; state: ProjectAnalysis } |
  { kind: 'initialize'; approval: string } |
  { kind: 'sealed'; state: RepositoryState; approval: string; journal: InitializationJournal };

const stabilityAttempts = 4;

export async function captureWorkerBaseline<Result>(root: string, input: WorkerBaseline,
  control: CaptureControl & { assertAuthority(): void }, operation: string,
  handoff: (baseline: Baseline, confirmWindow: () => Promise<void>, catalogIdentity?: string) => Promise<Result>): Promise<Result> {
  let state: RepositoryState;
  let initialization: InitializationReceipt | undefined;
  let sealed: { receipt: InitializationReceipt; index: string } | undefined;
  if (input.kind === 'existing') {
    assertExistingBaseline(input.state);
    state = input.state;
  } else if (input.kind === 'initialize') ({ state, initialization } = initializedBaselineInputs(root, input.approval, control));
  else {
    state = input.state;
    sealed = sealedBaselineInputs(state, input.approval, input.journal);
    initialization = sealed.receipt;
  }
  const signal = control.signal;
  let window = await openBaselineWindow(root, state.rootIdentity, signal);
  try {
    const facts = readBaselineInputs(state, signal);
    const { internal, tracked, repository } = facts;
    const modes = baselineTrackedModes(tracked, internal, signal);
    const capabilities = worktreeCapabilities(root);
    const requireWriteExclusion = process.platform === 'win32' && capabilities.volume?.fileSystem === 'NTFS';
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
    const collectOptions = { rootIdentity: state.rootIdentity, signal, assertAuthority: control.assertAuthority, operation,
      legacyLooseObjects: control.legacyLooseObjects };
    function collect(stage: string, previous?: NativeTree, scope?: BaselineScope,
      privateCatalog?: { bootstrap: ObjectBootstrap; manifest: Map<string, number> }) {
      catalog?.check();
      const progress = control.scan?.(stage);
      const bootstrap = privateCatalog?.bootstrap;
      return withNativeCollector(root, { ...collectOptions, onReadBytes: progress?.onBytes,
        ...(bootstrap && { database: bootstrap.database, databaseIdentity: bootstrap.databaseIdentity, onSpawn: bootstrap.enroll }) },
      async collector => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await sampleNativeTree(collector, { rootIdentity: state.rootIdentity, modes, internal, signal, progress,
              manifest: privateCatalog?.manifest, requireWriteExclusion, retainedSources }, previous, scope);
          } catch (error) {
            if (!(error instanceof UnstableBaseline) || attempt + 1 >= stabilityAttempts) throw error;
          }
        }
      });
    }
    let tree: NativeTree | undefined;
    if (control.legacyLooseObjects) requireContentObjects(root);
    else if (!retainedSources) {
      const bootstrap = beginObjectBootstrap(root, operation, control.assertAuthority);
      if (bootstrap) {
        try {
          const manifest = new Map<string, number>();
          tree = await collect('capturing-working-tree', undefined, undefined, { bootstrap, manifest });
          const receipt = { entries: manifest };
          if (!bootstrap.publish(receipt)) await bootstrap.replay(receipt, signal);
        } finally { bootstrap.close(); }
      } else prepareActiveCatalog();
    }
    tree ??= await collect('capturing-working-tree');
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

    const pending: BaselineScope = { paths: new Set(), namespaces: new Set() };
    // Inotify scopes ordinary edits but does not attest writes through an
    // existing shared mapping. A quiet event queue is not Linux byte coverage.
    let verifyWhole = process.platform === 'linux' || (process.platform === 'win32' && !requireWriteExclusion);
    for (let attempt = 0; attempt < stabilityAttempts; attempt++) {
      const changes = await window.fence();
      const affected = affectedBaselinePaths(changes, tree, state.rootIdentity, internal);
      verifyWhole ||= affected.gap;
      if (changes.reconnect) {
        await window.close();
        window = await openBaselineWindow(root, state.rootIdentity, signal);
      }
      for (const path of affected.scope.paths) pending.paths.add(path);
      for (const path of affected.scope.namespaces) pending.namespaces.add(path);
      if (affected.blocked) {
        if (affected.gap) throw new UnstableBaseline('Cannot establish stable coverage for an outstanding worktree writer.');
        continue;
      }
      if (pending.paths.size || pending.namespaces.size) {
        tree = await collect('reconciling-working-tree', tree, pending);
        pending.paths.clear();
        pending.namespaces.clear();
        continue;
      }
      verifyBaselineInputs(state, facts, control);
      const captured = projectNativeTree(tree, verifyWhole);
      const baseline = buildBaseline(state, facts, captured, objects, capabilities, initialization);
      if (sealed) verifySealedBaseline(baseline, sealed.receipt, sealed.index);
      const verifiedTree = tree;
      catalog?.check();
      async function lateCoverage() {
        const changes = await window.fence();
        const late = affectedBaselinePaths(changes, verifiedTree, state.rootIdentity, internal);
        if (late.blocked || late.scope.paths.size || late.scope.namespaces.size) {
          throw new UnstableBaseline('Working inputs changed or lost observation coverage before baseline staging completed.');
        }
        return { late, reconnect: changes.reconnect };
      }
      return await handoff(baseline, async () => {
        const { late, reconnect } = await lateCoverage();
        if (verifyWhole || late.gap) {
          if (reconnect) {
            await window.close();
            window = await openBaselineWindow(root, state.rootIdentity, signal);
          }
          const identities = new Map<string, string>(), versions = new Map<string, string>();
          if (!verifyWhole) for (const { entry, stamp } of verifiedTree.samples.values()) {
            if (entry.object !== null) captured.versions.set(entry.path, stamp.version);
          }
          const verified = scanWorkingTree(root, tracked, { identities, versions, internal, signal,
            ...control.scan?.('verifying-working-tree') });
          if (!sameWorkImages(captured, { ...verified, identities, versions })) {
            throw new UnstableBaseline('Working inputs changed during baseline capture and could not be confirmed.');
          }
          const after = await lateCoverage();
          if (after.late.gap && !after.late.degraded) {
            throw new UnstableBaseline('Working input observation was lost during final baseline verification.');
          }
        }
        control.assertAuthority();
        if (gitBaselineStamp(repository, state.targetRef) !== facts.gitStamp) {
          throw new Error('Git index or reference changed before baseline confirmation.');
        }
        catalog?.check();
      }, catalog?.id);
    }
    throw new UnstableBaseline('Working inputs did not stabilize during baseline capture.');
  } finally { await window.close(); }
}

function captureBaseline(state: RepositoryState, initialization?: InitializationReceipt, control?: CaptureControl): Baseline {
  control?.signal?.throwIfAborted();
  if (!state.repository || !state.head) throw new Error('A verified real Git baseline is required');
  // Standalone capture has no control-store bootstrap (unlike the worker path).
  if (!control) initializeContentObjects(state.root);
  return withContentWriter(state.root, (write, flush) => {
    const steps = captureBaselineSteps(state, initialization, control);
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
  repository: GitRepository; head: string; gitStamp: string; tree: string; indexFingerprint: string | null;
  internal: (path: string) => boolean; headFiles: GitEntry[]; indexFiles: GitEntry[]; tracked: readonly GitEntry[];
};
type GitImages = ReadonlyMap<string, { object: string; size: number }>;

function readBaselineInputs(state: RepositoryState, signal?: AbortSignal): BaselineInputs {
  signal?.throwIfAborted();
  const { repository, head } = state;
  if (!repository || !head) throw new Error('A verified real Git baseline is required');
  const gitStamp = gitBaselineStamp(repository, state.targetRef);
  const tree = git(repository.worktree, ['rev-parse', `${head}^{tree}`]).text();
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

function* captureBaselineSteps(state: RepositoryState, initialization?: InitializationReceipt,
  control?: CaptureControl): Generator<ContentSource | undefined, Baseline> {
  const signal = control?.signal;
  const input = readBaselineInputs(state, signal);
  const { repository, tracked, internal } = input;
  // HEAD and the index keep independent content objects, even when the disk matches HEAD again.
  const identities = new Map<string, string>(), versions = new Map<string, string>();
  const { entries, exclusions } = yield* scanWorkingTreeSources(state.root, tracked, { identities, versions, internal, signal,
    ...control?.scan?.('capturing-working-tree') }, true);
  const objects = yield* gitObjectSources(state.root, repository.worktree, tracked, repository.objectFormat, {
    signal, ...control?.scan?.('capturing-git-objects'),
  });
  yield undefined; // Persist every byte before proving and staging the baseline reference.
  const afterIdentities = new Map<string, string>(), afterVersions = new Map<string, string>();
  const afterWork = scanWorkingTree(state.root, tracked, { identities: afterIdentities, versions: afterVersions, internal, signal,
    ...control?.scan?.('verifying-working-tree') });
  if (!sameWorkImages({ entries, exclusions, identities, versions },
    { ...afterWork, identities: afterIdentities, versions: afterVersions })) {
    throw new Error('Git index, reference or working input changed during baseline capture.');
  }
  const capabilities = worktreeCapabilities(state.root);
  verifyBaselineInputs(state, input, control);
  return buildBaseline(state, input, { entries, exclusions, identities, versions }, objects, capabilities, initialization);
}

function sameWorkImages(before: WorkImages, after: WorkImages) {
  return before.entries.length === after.entries.length && before.exclusions.length === after.exclusions.length &&
    before.entries.every(({ path, mode, size, object }, i) => {
      const next = after.entries[i]!;
      return path === next.path && mode === next.mode && object === next.object && size === next.size &&
        before.identities.get(path) === after.identities.get(path) && before.versions.get(path) === after.versions.get(path);
    }) && before.exclusions.every(({ path, reason, review, directory }, i) => {
      const next = after.exclusions[i]!;
      return path === next.path && reason === next.reason && review === next.review && directory === next.directory;
    });
}

function verifyBaselineInputs(state: RepositoryState, input: BaselineInputs, control?: CaptureControl) {
  const { repository, head, gitStamp, indexFingerprint } = input;
  const afterState = inspectRepository(state.root);
  const afterIndex = optionalFile(repository.indexPath);
  if (state.rootIdentity !== afterState.rootIdentity || afterState.head !== head || afterState.targetRef !== state.targetRef ||
    JSON.stringify(afterState.repository) !== JSON.stringify(repository) || gitBaselineStamp(repository, state.targetRef) !== gitStamp ||
    (afterIndex ? digest(afterIndex) : null) !== indexFingerprint) {
    throw new Error('Git index, reference or working input changed during baseline capture.');
  }
  control?.signal?.throwIfAborted();
  control?.assertAuthority?.();
  control?.verified?.(gitStamp);
}

function buildBaseline(state: RepositoryState, input: BaselineInputs, { entries, exclusions, identities }: WorkImages,
  objects: GitImages, capabilities: WorktreeCapabilities, initialization?: InitializationReceipt): Baseline {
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
    diskIdentities: Object.fromEntries(entries.map(({ path }) => [path, identities.get(path)!])),
    ...(initialization ? { initialization } : {}) };
}
