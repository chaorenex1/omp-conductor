import guidance from '../../prompts/guidance.json';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, fsyncSync, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { directoryIdentity, digest, git, gitIgnorePatterns, identity, inspectRepository, nul, optionalFile, order,
  records, selectGitPaths, stat, indexEntries, type RepositoryState } from './baseline-git.ts';
import { checkedIgnoreText, ignoreAfter, readStable, readStableChunks, safeControl, scanWorkingTree,
  writeAtomic, type BaseEntry, type CaptureControl, type Exclusion } from './baseline-files.ts';

const subject = 'Initial project baseline';
const message = `${subject}\n\nRecord the approved starting files for this project.\n`;

export type InitializationPlan = {
  digest: string;
  kind: 'unborn' | 'unmanaged';
  root: string;
  rootIdentity: string;
  gitIdentity: string | null;
  targetRef: string;
  author: string | null;
  committer: string | null;
  message: string;
  index: string | null;
  include: BaseEntry[];
  exclude: Exclusion[];
  blockers: string[];
  ignore: { before: string | null; after: string | null; append: string; identity: string | null };
};

export type InitializationReceipt = { plan: string; targetRef: string; head: string; tree: string; subject: string };

type Candidate = { head: string; tree: string; index: string; indexIdentity: string };
export type InitializationJournal = {
  version: 1;
  plan: InitializationPlan;
  gitIdentity?: string;
  candidate?: Candidate;
  postHook?: 'started' | 'done';
  receipt?: InitializationReceipt;
};

function contents(root: string, dir?: string, control?: CaptureControl) {
  const scan = scanWorkingTree(root, [], { signal: control?.signal, ...control?.scan?.('reviewing-initialization-inputs') });
  const files = scan.entries.filter(entry => entry.object !== null);
  const included = selectGitPaths(root, '', files.map(entry => entry.path), [], dir);
  return { entries: files.filter(entry => included.has(entry.path)), exclusions: scan.exclusions.concat(
    files.filter(entry => !included.has(entry.path)).map(entry => ({ path: entry.path, reason: 'Git ignore rule' }))).sort(order) };
}

function configuredIdentity(root: string, role: 'AUTHOR' | 'COMMITTER', dir?: string) {
  const result = git(root, ['var', `GIT_${role}_IDENT`], { dir });
  if (result.code !== 0) return null;
  return result.text().replace(/ \d+ [+-]\d{4}$/, '');
}

function makePlan(state: RepositoryState & { kind: InitializationPlan['kind'] }, dir?: string, control?: CaptureControl): InitializationPlan {
  const { root, kind, targetRef, rootIdentity, repository } = state;
  const scan = contents(root, dir, control);
  const ignorePath = join(root, '.gitignore');
  const ignoreInfo = stat(ignorePath);
  if (ignoreInfo && !ignoreInfo.isFile()) throw new Error('Initial .gitignore must be a regular file');
  const exclude = scan.exclusions;
  const include = scan.entries;
  const before = checkedIgnoreText(ignoreInfo && include.some(entry => entry.path === '.gitignore') ? readStable(ignorePath, ignoreInfo) : undefined);
  const rules = gitIgnorePatterns(root, ['.omp/conductor/', '.gitignore'], dir);
  const ignoreRule = rules.get('.gitignore');
  const canSupplement = before !== undefined || (!ignoreInfo && (!ignoreRule || ignoreRule.startsWith('!')));
  const after = canSupplement ? ignoreAfter(before, rules.has('.omp/conductor/') ? [] : ['.omp/conductor/']) : undefined;
  const blockers: string[] = [];
  if (ignoreInfo && before && after && !after.equals(before) && ignoreInfo.nlink !== 1n) {
    blockers.push('Cannot supplement a multiply linked .gitignore; replace it with a project-local file');
  }
  if (!include.some(entry => entry.path !== '.gitignore')) blockers.push('No project files eligible for an initial commit');
  for (const entry of exclude) if (entry.review) blockers.push(`${entry.reason}: ${entry.path}`);
  const author = configuredIdentity(root, 'AUTHOR', dir);
  const committer = configuredIdentity(root, 'COMMITTER', dir);
  if (!author || !committer) blockers.push(guidance.configureGit);
  if (repository && git(root, ['ls-files', '-z']).check().length) blockers.push('The unborn branch already has staged paths; review the existing index before initialization');
  const index = repository ? optionalFile(repository.indexPath) : undefined;
  if (after && (before === undefined || !after.equals(before))) {
    const entry = { path: '.gitignore', object: digest(after), size: after.length, mode: include.find(file => file.path === '.gitignore')?.mode ?? 0o100644 };
    const at = include.findIndex(file => file.path === entry.path);
    if (at < 0) include.push(entry);
    else include[at] = entry;
    include.sort(order);
  }
  const plan = { kind, root, targetRef, rootIdentity, gitIdentity: repository?.gitIdentity ?? null, author, committer, message,
    index: index ? digest(index) : null, include, exclude, blockers,
    ignore: { before: before ? digest(before) : null, after: after ? digest(after) : null,
      append: after?.subarray(before?.length ?? 0).toString('base64') ?? '', identity: ignoreInfo ? identity(ignoreInfo) : null } };
  return { ...plan, digest: digest(JSON.stringify(plan)) };
}

export function planInitialization(state: RepositoryState, control?: CaptureControl): InitializationPlan {
  control?.signal?.throwIfAborted();
  if (state.kind === 'existing') throw new Error('An existing branch does not need Git initialization');
  const planState = { ...state, kind: state.kind };
  if (state.kind === 'unborn') return makePlan(planState, undefined, control);
  // Query real ignore precedence and Git configuration without creating metadata in the project.
  const temporary = mkdtempSync(join(tmpdir(), 'conductor-git-inspect-'));
  try {
    git(temporary, ['init', '--initial-branch', state.targetRef.slice('refs/heads/'.length)]).check();
    return makePlan(planState, join(temporary, '.git'), control);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

function journalPath(root: string) {
  return join(safeControl(root, false), 'initialization.json');
}

export function initializationJournal(state: RepositoryState): InitializationJournal | undefined {
  const raw = optionalFile(journalPath(state.root));
  if (!raw) return;
  const journal = JSON.parse(raw.toString()) as InitializationJournal;
  if (journal.version !== 1 || journal.plan.root !== state.root || journal.plan.rootIdentity !== state.rootIdentity) {
    throw new Error('Git initialization intent does not belong to this working tree');
  }
  const { digest: recorded, ...plan } = journal.plan;
  if (recorded !== digest(JSON.stringify(plan))) throw new Error('Invalid Git initialization approval record');
  return journal;
}

function ensureGit(state: RepositoryState, journal: InitializationJournal, save: () => void): RepositoryState {
  if (state.repository) {
    if (state.repository.gitIdentity !== journal.gitIdentity) throw new Error('Pending Git initialization: unexpected repository identity');
    return state;
  }
  const scratch = join(safeControl(state.root, true), 'initial-repository');
  const gitDir = join(scratch, '.git');
  if (!journal.gitIdentity) {
    if (stat(scratch) && !stat(scratch)?.isDirectory()) throw new Error('Unsafe staging directory for Git initialization');
    if (!stat(scratch)) mkdirSync(scratch, { mode: 0o700 });
    // This path is inside the operation's control directory, never the project repository.
    if (!stat(gitDir)) git(scratch, ['init', '--initial-branch', journal.plan.targetRef.slice('refs/heads/'.length)]).check();
    const created = inspectRepository(scratch);
    if (created.kind !== 'unborn' || created.targetRef !== journal.plan.targetRef || optionalFile(created.repository!.indexPath)) {
      throw new Error('Unexpected Git state in the initialization staging directory');
    }
    journal.gitIdentity = directoryIdentity(gitDir);
    save();
  }
  const projectGit = join(state.root, '.git');
  if (directoryIdentity(gitDir) !== journal.gitIdentity || stat(projectGit) || directoryIdentity(state.root) !== state.rootIdentity) {
    throw new Error('Git initialization staging or destination changed; no repository was installed');
  }
  renameSync(gitDir, projectGit);
  const installed = inspectRepository(state.root);
  if (installed.repository?.gitIdentity !== journal.gitIdentity || installed.targetRef !== journal.plan.targetRef) {
    throw new Error('Installed repository could not be verified');
  }
  return installed;
}

function checkCheckout(plan: InitializationPlan, beforeIgnore = false, control?: CaptureControl) {
  const scan = contents(plan.root, undefined, control);
  const obstruction = scan.exclusions.find(entry => entry.review);
  if (obstruction) throw new Error(`${obstruction.reason}: ${obstruction.path}`);
  const expected = new Map(plan.include.map(entry => [entry.path, entry]));
  for (const entry of scan.entries) {
    if (entry.object === null) continue;
    const wanted = expected.get(entry.path);
    const oid = entry.path === '.gitignore' && beforeIgnore ? plan.ignore.before : wanted?.object;
    if (!wanted || entry.object !== oid || entry.mode !== wanted.mode) throw new Error(`Approved Git input changed: ${entry.path}`);
    expected.delete(entry.path);
  }
  if (beforeIgnore && plan.ignore.before === null) expected.delete('.gitignore');
  if (expected.size) throw new Error(`Approved Git input is missing: ${expected.keys().next().value}`);
}

function installIgnore(plan: InitializationPlan) {
  if (!plan.ignore.append) return;
  const path = join(plan.root, '.gitignore');
  const current = optionalFile(path);
  const currentDigest = current ? digest(current) : null;
  if (currentDigest === plan.ignore.after) return;
  if (currentDigest !== plan.ignore.before) throw new Error('Approved .gitignore changed before installation');
  const fd = openSync(path, current ? 'a+' : 'ax+', 0o666);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n) throw new Error('Cannot supplement a multiply linked or non-regular .gitignore');
    if (current && (identity(opened) !== plan.ignore.identity || digest(readFileSync(fd)) !== currentDigest)) {
      throw new Error('Approved .gitignore was replaced before installation');
    }
    writeFileSync(fd, Buffer.from(plan.ignore.append, 'base64'));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  if (digest(readFileSync(path)) !== plan.ignore.after) throw new Error('The final .gitignore does not match the approved bytes');
}

function verifyRootCommit(state: RepositoryState, candidate: Candidate) {
  const result = git(state.root, ['rev-list', '--parents', '-n', '1', candidate.head]).text();
  if (result !== candidate.head || git(state.root, ['rev-parse', `${candidate.head}^{tree}`]).text() !== candidate.tree) {
    throw new Error('Initial commit is not the approved parentless tree');
  }
}

function refuseFilters(root: string, files: string[]) {
  const attributes = records(git(root, ['check-attr', '-z', '--stdin', 'filter', 'working-tree-encoding', 'ident'], { input: nul(files) }).check());
  for (let i = 0; i < attributes.length; i += 3) {
    if (!['unspecified', 'unset'].includes(attributes[i + 2])) throw new Error(`Initial commit cannot safely preview ${attributes[i + 1]} for ${attributes[i]}`);
  }
}

function verifiedIndex(state: RepositoryState, plan: InitializationPlan, index: string, control?: CaptureControl) {
  const repository = state.repository!;
  const entries = indexEntries(repository.worktree, '', index);
  if (entries.length !== plan.include.length) throw new Error('Staged paths differ from the approved initial manifest');
  const signal = control?.signal;
  const progress = control?.scan?.('verifying-initialization-index');
  for (let i = 0; i < entries.length; ++i) {
    signal?.throwIfAborted();
    const entry = entries[i];
    const wanted = plan.include[i];
    if (wanted.path !== entry.path || wanted.mode !== entry.mode || entry.stage !== 0) throw new Error(`Unapproved staged path or mode: ${entry.path}`);
    const path = join(state.root, entry.path);
    const info = stat(path);
    if (!info?.isFile()) throw new Error(`Approved Git input changed: ${entry.path}`);
    const original = createHash('sha256');
    const raw = createHash(repository.objectFormat).update(`blob ${info.size}\0`);
    let crlf = 0, previousCr = false;
    readStableChunks(path, info, bytes => {
      original.update(bytes);
      raw.update(bytes);
      if (previousCr && bytes[0] === 10) crlf++;
      for (let at = bytes.indexOf(13); at !== -1; at = bytes.indexOf(13, at + 1)) {
        if (bytes[at + 1] === 10) crlf++;
      }
      previousCr = bytes.at(-1) === 13;
      progress?.onBytes(bytes.length);
    }, signal);
    if (original.digest('hex') !== wanted.object) throw new Error(`Approved Git input changed: ${entry.path}`);
    if (raw.digest('hex') !== entry.oid) {
      // Git's built-in CRLF normalization is allowed; external filters or transformations are not.
      if (!crlf) throw new Error(`Git produced unapproved staged bytes: ${entry.path}`);
      const normalized = createHash(repository.objectFormat).update(`blob ${info.size - BigInt(crlf)}\0`);
      previousCr = false;
      readStableChunks(path, info, bytes => {
        if (previousCr && bytes[0] !== 10) normalized.update('\r');
        const end = bytes.length - Number(bytes.at(-1) === 13);
        let writeAt = 0;
        for (let i = 0; i < end; i++) {
          if (bytes[i] !== 13 || bytes[i + 1] !== 10) bytes[writeAt++] = bytes[i]!;
        }
        previousCr = end < bytes.length;
        normalized.update(bytes.subarray(0, writeAt));
      }, signal);
      if (previousCr) normalized.update('\r');
      if (normalized.digest('hex') !== entry.oid) throw new Error(`Git produced unapproved staged bytes: ${entry.path}`);
    }
    progress?.onEntry();
  }
  return git(state.root, ['write-tree'], { index }).text();
}

function buildCandidate(state: RepositoryState, plan: InitializationPlan, index: string, control?: CaptureControl) {
  const { root } = state;
  const paths = plan.include.map(entry => entry.path);
  const options = { index };
  // This is exclusively a disposable index; no writes to the user's real index yet.
  rmSync(index, { force: true });
  rmSync(`${index}.lock`, { force: true });
  refuseFilters(root, paths);
  git(root, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], { index, literal: true, input: nul(paths) }).check();
  if (configuredIdentity(root, 'AUTHOR') !== plan.author || configuredIdentity(root, 'COMMITTER') !== plan.committer) {
    throw new Error('The configured Git identity changed from the approved plan');
  }
  const tree = verifiedIndex(state, plan, index, control);
  control?.assertAuthority?.();
  const messagePath = join(safeControl(root, false), 'initial-message');
  writeAtomic(messagePath, plan.message, true);
  git(root, ['hook', 'run', '--ignore-missing', 'pre-commit'], options).check();
  git(root, ['hook', 'run', '--ignore-missing', 'prepare-commit-msg', '--', messagePath, 'message'], options).check();
  git(root, ['hook', 'run', '--ignore-missing', 'commit-msg', '--', messagePath], options).check();
  if (optionalFile(messagePath)?.toString() !== plan.message || verifiedIndex(state, plan, index, control) !== tree) {
    throw new Error('A Git hook changed the approved initial tree or message');
  }
  checkCheckout(plan, false, control);
  control?.assertAuthority?.();
  const signing = git(root, ['config', '--bool', '--get', 'commit.gpgSign']);
  const sign = signing.code !== 1 && signing.text() === 'true';
  const head = git(root, ['commit-tree', tree, ...(sign ? ['-S'] : []), '-F', messagePath]).text();
  const fd = openSync(index, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  return { head, tree, index: digest(readFileSync(index)), indexIdentity: identity(stat(index)!) };
}

export function initializeProject(state: RepositoryState, approval: string | undefined, control?: CaptureControl) {
  control?.signal?.throwIfAborted();
  let journal = initializationJournal(state);
  if (journal?.receipt) {
    if (state.repository?.gitIdentity !== journal.gitIdentity) throw new Error('Git initialization receipt refers to a different repository');
    return state.head === journal.receipt.head ? journal.receipt : undefined;
  }
  if (!journal && state.kind === 'existing') return;
  if (!approval) throw new Error('Git initialization requires approval of the exact initialization plan');
  if (!journal) {
    const plan = planInitialization(state, control);
    if (approval !== plan.digest) throw new Error('Git initialization approval is stale or does not match this project');
    if (plan.blockers.length) throw new Error(plan.blockers.join('; '));
    control?.assertAuthority?.();
    safeControl(state.root, true);
    journal = { version: 1, plan, ...(plan.gitIdentity ? { gitIdentity: plan.gitIdentity } : {}) };
    writeAtomic(journalPath(state.root), JSON.stringify(journal), false);
  } else if (approval !== journal.plan.digest) throw new Error('Git initialization approval does not match the pending intent');
  const operation = journal;
  const plan = operation.plan;
  const root = state.root;
  const save = () => writeAtomic(journalPath(root), JSON.stringify(operation), true);
  if (state.targetRef !== plan.targetRef) throw new Error('Git initialization target branch changed');
  if (state.kind === 'unmanaged' && !operation.gitIdentity) {
    const current = planInitialization(state, control);
    if (current.digest !== plan.digest) throw new Error('Approved Git initialization inputs changed before repository installation');
  }
  control?.assertAuthority?.();
  state = ensureGit(state, operation, save);
  const index = state.repository!.indexPath;
  const actualIndex = () => { const bytes = optionalFile(index); return bytes ? digest(bytes) : null; };
  const beforeIgnore = !operation.candidate && (() => {
    const current = optionalFile(join(root, '.gitignore'));
    return (current ? digest(current) : null) === plan.ignore.before && plan.ignore.after !== plan.ignore.before;
  })();
  if (!operation.candidate && (state.head || actualIndex() !== plan.index || stat(`${index}.lock`))) {
    throw new Error('The approved unborn branch or empty index changed');
  }
  checkCheckout(plan, beforeIgnore, control);
  control?.assertAuthority?.();
  installIgnore(plan);
  const preparedIndex = join(safeControl(root, false), 'initial-index');
  if (!operation.candidate) {
    operation.candidate = buildCandidate(state, plan, preparedIndex, control);
    save();
  }
  const candidate = operation.candidate;
  verifyRootCommit(state, candidate);
  if (state.head && state.head !== candidate.head) throw new Error(`Initial commit outcome differs from the approved candidate ${candidate.head}`);
  const indexLock = `${index}.lock`;
  const currentIndex = actualIndex();
  if (currentIndex !== candidate.index) {
    if (currentIndex !== plan.index) throw new Error(`Git index changed; do not overwrite it (initial candidate ${candidate.head})`);
    const source = stat(preparedIndex);
    if (!source?.isFile() || identity(source) !== candidate.indexIdentity || digest(readFileSync(preparedIndex)) !== candidate.index) {
      throw new Error('Cannot verify the prepared initial index');
    }
    control?.assertAuthority?.();
    if (!stat(indexLock)) linkSync(preparedIndex, indexLock);
    const acquired = stat(indexLock);
    if (!acquired || identity(acquired) !== candidate.indexIdentity) throw new Error('Git index is locked by another operation');
    try {
      if (actualIndex() !== plan.index) throw new Error(`Git index changed before the lock was acquired (initial candidate ${candidate.head})`);
      checkCheckout(plan, false, control);
      control?.assertAuthority?.();
      if (!state.head) {
        const helper = fileURLToPath(new URL('./baseline-ref.ts', import.meta.url));
        const ref = spawnSync(process.execPath, ['--no-env-file', '--no-install', helper,
          root, plan.targetRef, candidate.head, join(state.repository!.gitDir, 'HEAD.lock'), subject],
        { cwd: dirname(helper), encoding: 'utf8', windowsHide: true });
        if (ref.error || ref.status !== 0) throw new Error(`Cannot create the initial Git reference: ${ref.error?.message || ref.stderr.trim()}`);
      }
      renameSync(indexLock, index);
    } finally {
      const lock = stat(indexLock);
      if (lock && identity(lock) === candidate.indexIdentity) rmSync(indexLock);
    }
  } else if (!state.head) throw new Error('The initial index is present without the expected reference');
  const confirmed = inspectRepository(root);
  if (confirmed.head !== candidate.head || confirmed.targetRef !== plan.targetRef || confirmed.repository?.gitIdentity !== operation.gitIdentity ||
    actualIndex() !== candidate.index) throw new Error(`Initial commit or index needs verification: ${candidate.head}`);
  if (operation.postHook === 'started') throw new Error(`Initial commit exists but the post-commit hook outcome is unknown: ${candidate.head}`);
  if (operation.postHook !== 'done') {
    // Match Git commit: post-commit runs after the commit and cannot veto it.
    const hook = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/post-commit']).text();
    if (stat(hook)) {
      control?.assertAuthority?.();
      operation.postHook = 'started';
      save();
      git(root, ['hook', 'run', '--ignore-missing', 'post-commit']);
    }
    operation.postHook = 'done';
    save();
  }
  checkCheckout(plan, false, control);
  const final = inspectRepository(root);
  if (final.head !== candidate.head || final.targetRef !== plan.targetRef || final.repository?.gitIdentity !== operation.gitIdentity ||
    actualIndex() !== candidate.index) throw new Error(`Initial commit or index changed during post-commit: ${candidate.head}`);
  operation.receipt = { plan: plan.digest, targetRef: plan.targetRef, head: candidate.head, tree: candidate.tree, subject };
  save();
  return operation.receipt;
}
