import { digest, git, headEntries, indexEntries, inspectRepository, optionalFile, order, worktreeBoundary,
  type GitEntry, type GitRepository, type RepositoryState } from './baseline-git.ts';
import { directoryMode, findBaselineExclusion, objectWriter, readGitObjects, scanWorkingTree,
  type BaseEntry, type Exclusion } from './baseline-files.ts';
import { initializationJournal, initializeProject, planInitialization, type InitializationPlan, type InitializationReceipt } from './baseline-init.ts';
import { worktreeCapabilities, type WorktreeCapabilities } from '../publication/worktree-capabilities.ts';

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
export function analyzeProject(root: string): ProjectAnalysis {
  const state = inspectRepository(root);
  const journal = initializationJournal(state);
  if (journal && !journal.receipt) return { ...state, initialization: journal.plan, recovering: true };
  if (journal?.receipt && state.repository?.gitIdentity !== journal.gitIdentity) {
    throw new Error('Git initialization receipt refers to a different repository');
  }
  return state.kind === 'existing' ? state : { ...state, initialization: planInitialization(state) };
}

function sourceChange(before: GitEntry | undefined, after: GitEntry | undefined): Change {
  if (!before) return after ? 'added' : 'unchanged';
  if (!after) return 'deleted';
  return before.oid === after.oid && before.mode === after.mode ? 'unchanged' : 'modified';
}

/** Capture an existing repository without creating or recovering Git history. */
export function captureExistingBaseline(state: ProjectAnalysis): Baseline {
  if (state.kind !== 'existing' || state.initialization) throw new Error('An existing Git repository with settled history is required.');
  return captureBaseline(state);
}

/** Recover a verified initialization receipt without resuming any Git effects. */
export function captureSealedInitialization(root: string, approval: string): Baseline {
  const state = inspectRepository(root);
  const journal = initializationJournal(state);
  const receipt = journal?.receipt;
  const candidate = journal?.candidate;
  if (!journal || !receipt || !candidate || journal.plan.digest !== approval || receipt.plan !== approval ||
      !state.repository || state.repository.gitIdentity !== journal.gitIdentity || receipt.targetRef !== state.targetRef ||
      receipt.head !== candidate.head || receipt.head !== state.head || receipt.tree !== candidate.tree) {
    throw new Error('No matching sealed Git initialization receipt is available.');
  }
  const baseline = captureBaseline(state, receipt);
  if (baseline.index.fingerprint !== candidate.index || baseline.headTree.tree !== receipt.tree) {
    throw new Error('The sealed Git initialization index or tree no longer matches its receipt.');
  }
  return baseline;
}

/** Prepare a baseline after explicitly approved initialization or during its journal recovery. */
export function prepareBaseline(root: string, approval?: string): Baseline {
  const first = inspectRepository(root);
  const initialization = initializeProject(first, approval);
  const state = first.kind === 'existing' && !initialization ? first : inspectRepository(first.root);
  if (state.rootIdentity !== first.rootIdentity) throw new Error('A verified real Git baseline is required');
  return captureBaseline(state, initialization);
}

function captureBaseline(state: RepositoryState, initialization?: InitializationReceipt): Baseline {
  const { repository, head } = state;
  if (!repository || !head) throw new Error('A verified real Git baseline is required');
  const tree = git(repository.worktree, ['rev-parse', `${head}^{tree}`]).text();
  const indexBytes = optionalFile(repository.indexPath);
  const indexFingerprint = indexBytes ? digest(indexBytes) : null;
  const internal = worktreeBoundary(state.root, repository.gitDir, repository.commonDir, repository.indexPath);
  const headFiles = headEntries(repository, tree).filter(entry => !internal(entry.path));
  const indexFiles = indexEntries(repository.worktree, repository.scope).filter(entry => !internal(entry.path));
  const tracked = headFiles.concat(indexFiles);
  // HEAD and the index keep independent content objects, even when the disk matches HEAD again.
  const write = objectWriter(state.root);
  const identities = new Map<string, string>();
  const { entries, exclusions } = scanWorkingTree(state.root, tracked, { write, identities, internal });
  const objects = readGitObjects(repository.worktree, tracked, repository.objectFormat, write);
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
  const afterIdentities = new Map<string, string>();
  const afterWork = scanWorkingTree(state.root, tracked, { identities: afterIdentities, internal });
  const capabilities = worktreeCapabilities(state.root);
  const afterState = inspectRepository(state.root);
  const afterIndex = optionalFile(repository.indexPath);
  if (state.rootIdentity !== afterState.rootIdentity || afterState.head !== head || afterState.targetRef !== state.targetRef ||
    JSON.stringify(afterState.repository) !== JSON.stringify(repository) ||
    (afterIndex ? digest(afterIndex) : null) !== indexFingerprint ||
    JSON.stringify(afterWork.entries) !== JSON.stringify(entries) || JSON.stringify(afterWork.exclusions) !== JSON.stringify(exclusions) ||
    entries.some(({ path }) => identities.get(path) !== afterIdentities.get(path))) {
    throw new Error('Git index, reference or working input changed during baseline capture.');
  }
  return { root: state.root, rootIdentity: state.rootIdentity, repository, targetRef: state.targetRef, head, tree: workTree, entries,
    headTree: { tree, entries: original }, index: { fingerprint: indexFingerprint, entries: staged },
    workingTree: { tree: workTree, exclusions, origins }, worktreeCapabilities: capabilities,
    diskIdentities: Object.fromEntries(entries.map(({ path }) => [path, identities.get(path)!])),
    ...(initialization ? { initialization } : {}) };
}
