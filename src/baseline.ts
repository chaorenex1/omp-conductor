import { digest, git, headEntries, indexEntries, inspectRepository, optionalFile, order,
  type GitEntry, type GitRepository, type RepositoryState } from './baseline-git.ts';
import { directoryMode, findBaselineExclusion, isRedactedExclusion, objectWriter, privatePath, readGitObjects,
  redactedPath, scanWorkingTree, type BaseEntry, type Exclusion } from './baseline-files.ts';
import { initializationJournal, initializeProject, planInitialization, type InitializationPlan, type InitializationReceipt } from './baseline-init.ts';
import { worktreeCapabilities, type WorktreeCapabilities } from './worktree-capabilities.ts';

export { findBaselineExclusion };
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
  return state.kind === 'existing' ? state : { ...state, initialization: planInitialization(state) };
}

function sourceChange(before: GitEntry | undefined, after: GitEntry | undefined): Change {
  if (!before) return after ? 'added' : 'unchanged';
  if (!after) return 'deleted';
  return before.oid === after.oid && before.mode === after.mode ? 'unchanged' : 'modified';
}

/** Capture immutable inputs; callers persist this Baseline once per goal and reuse it on resume. */
export function prepareBaseline(root: string, approval?: string): Baseline {
  const first = inspectRepository(root);
  const initialization = initializeProject(first, approval);
  const state = first.kind === 'existing' && !initialization ? first : inspectRepository(first.root);
  const { repository, head } = state;
  if (!repository || !head || state.rootIdentity !== first.rootIdentity) throw new Error('A verified real Git baseline is required');
  const tree = git(repository.worktree, ['rev-parse', `${head}^{tree}`]).text();
  const indexBytes = optionalFile(repository.indexPath);
  const indexFingerprint = indexBytes ? digest(indexBytes) : null;
  const headFiles = headEntries(repository, tree);
  const indexFiles = indexEntries(repository.worktree, repository.scope);
  const rawSources = new Map(headFiles.map(file => [file.path, file]));
  for (const file of indexFiles) rawSources.set(file.path, file);
  const tracked = [...rawSources.values()];
  // HEAD and the index keep independent content objects, even when the disk matches HEAD again.
  const write = objectWriter(state.root);
  const identities = process.platform === 'win32' ? new Map<string, string>() : undefined;
  const work = scanWorkingTree(state.root, tracked, { write, identities });
  const redactions = new Map(work.exclusions.filter(isRedactedExclusion).map(row => [row.path, row]));
  for (const { path } of tracked) {
    let scope = path;
    while (scope) {
      if (privatePath(scope)) {
        const path = redactedPath(scope, 'private');
        redactions.set(path, { path, reason: 'Local environment or credential file' });
      }
      scope = scope.slice(0, Math.max(scope.lastIndexOf('/'), 0));
    }
  }
  let hidden = [...redactions.values()];
  const visible = (row: { path: string }) => !hidden.length || !findBaselineExclusion(hidden, row.path);
  const sources = [...headFiles, ...indexFiles].filter(visible);
  const objects = readGitObjects(repository.worktree, sources, repository.objectFormat, write);
  for (const row of sources) {
    if (!objects.has(row.oid)) {
      const path = redactedPath(row.path, 'review');
      redactions.set(path, { path, reason: 'Possible credential in a Git input blob', review: true });
    }
  }
  hidden = [...redactions.values()];
  const hydrate = (rows: GitEntry[]): SourceEntry[] => rows.filter(visible).map(row => ({ ...row, ...objects.get(row.oid)! }));
  const original = hydrate(headFiles);
  const staged = hydrate(indexFiles);
  const entries = hidden.length ? work.entries.filter(visible) : work.entries;
  const workByPath = new Map(entries.map(row => [row.path, row]));
  const headByPath = new Map(original.map(row => [row.path, row]));
  const indexByPath = new Map(staged.map(row => [row.path, row]));
  const paths = new Set([...headByPath.keys(), ...indexByPath.keys(), ...workByPath.keys()]);
  const origins = [...paths].map(path => {
    const before = headByPath.get(path);
    const index = indexByPath.get(path);
    const actual = workByPath.get(path);
    const row: UserSource = { path, staged: sourceChange(before, index), unstaged: !index ? actual ? 'added' : 'unchanged' :
      index.object === null ? 'excluded' : !actual ? 'deleted' : actual.object === index.object && actual.mode === index.mode ? 'unchanged' : 'modified' };
    if (actual?.mode === directoryMode && !before && !index) row.unstaged = 'unchanged';
    return row;
  }).sort(order);
  const workTree = digest(JSON.stringify(entries));
  const afterIdentities = identities && new Map<string, string>();
  const afterWork = scanWorkingTree(state.root, tracked, { identities: afterIdentities });
  const capabilities = worktreeCapabilities(state.root);
  const afterState = inspectRepository(state.root);
  const afterIndex = optionalFile(repository.indexPath);
  if (state.rootIdentity !== afterState.rootIdentity || afterState.head !== head || afterState.targetRef !== state.targetRef ||
    JSON.stringify(afterState.repository) !== JSON.stringify(repository) ||
    (afterIndex ? digest(afterIndex) : null) !== indexFingerprint ||
    JSON.stringify(afterWork.entries) !== JSON.stringify(work.entries) || JSON.stringify(afterWork.exclusions) !== JSON.stringify(work.exclusions) ||
    (identities && entries.some(({ path }) => identities.get(path) !== afterIdentities!.get(path)))) {
    throw new Error('Git index, reference or working input changed during baseline capture; analyze the project again');
  }
  const exclusions = [...work.exclusions.filter(exclusion => !isRedactedExclusion(exclusion) && visible(exclusion)), ...hidden].sort(order);
  return { root: state.root, rootIdentity: state.rootIdentity, repository, targetRef: state.targetRef, head, tree: workTree, entries,
    headTree: { tree, entries: original }, index: { fingerprint: indexFingerprint, entries: staged },
    workingTree: { tree: workTree, exclusions, origins }, worktreeCapabilities: capabilities,
    ...(identities ? { diskIdentities: Object.fromEntries(entries.map(({ path }) => [path, identities.get(path)!])) } : {}),
    ...(initialization ? { initialization } : {}) };
}
