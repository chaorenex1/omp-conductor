import guidance from '../../prompts/guidance.json';
import { interpolate } from '../resources/prompts.ts';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { directoryMode, fileMode, findBaselineExclusion, objectWriter, privatePath, readGitObjects, readStable, scanWorkingTree,
  type BaseEntry } from '../baseline/baseline-files.ts';
import { checkPath, digest, fold, git, headEntries, identity, indexEntries, inspectRepository, nul, optionalFile, order, records, stat,
  type GitEntry } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import type { ExternalUserImage } from '../publication/external-input.ts';
import type { DeliveryEntry } from './delivery-git.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { composeSpans, contributionObjects, diffSpans, mergeContent, overlayTree, provenSpans, relatedPaths,
  type FileDelta, type Span, type Tree } from '../collaboration/contribution-replay.ts';

const attributes = ['text', 'crlf', 'eol', 'filter', 'ident', 'working-tree-encoding'] as const;
const conversionValues = [
  { unspecified: true, unset: true, set: true, auto: true },
  { unspecified: true, unset: true, set: true, input: true, auto: true },
  { unspecified: true, unset: true, lf: true, crlf: true },
];
const coreOptions = ['core.autocrlf', 'core.eol', 'core.safecrlf', 'core.attributesFile'] as const;
const asFiles = (entries: Iterable<BaseEntry>) => [...entries].filter(entry => entry.mode !== directoryMode);
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const isRegular = (mode: number) => mode === fileMode || mode === 0o100755;
const indexProof = (path: string) => {
  const info = stat(path);
  if (!info) return null;
  if (!info.isFile() || !info.ino) throw new ContributionError('STALE_GIT_INPUT', 'Cannot verify the original index identity.');
  return { identity: identity(info), version: `${info.mtimeNs}:${info.ctimeNs}`, digest: digest(readStable(path, info)) };
};

function gitConfig(root: string, key: string) {
  const path = key === 'core.attributesFile';
  const result = git(root, ['config', ...(path ? ['--path'] : []), '--get', key]);
  if (result.code === 1) return;
  const value = result.text();
  return path ? resolve(root, value) : value;
}

function readAttributes(cwd: string, paths: string[], cached = false, options: string[] = []) {
  if (!paths.length) return new Map<string, string[]>();
  const values = records(git(cwd, [...options, 'check-attr', '-z', ...(cached ? ['--cached'] : []), '--stdin', ...attributes], { input: nul(paths) }).check());
  const result = new Map<string, string[]>();
  for (const path of paths) {
    const row = attributes.map((attribute, index) => {
      const offset = (result.size * attributes.length + index) * 3;
      if (values[offset] !== path || values[offset + 1] !== attribute || values[offset + 2] === undefined) {
        throw new ContributionError('GIT_ATTRIBUTES_UNVERIFIED', `Git attribute lookup did not account for ${path}.`);
      }
      return values[offset + 2]!;
    });
    result.set(path, row);
  }
  if (values.length !== paths.length * attributes.length * 3) throw new ContributionError('GIT_ATTRIBUTES_UNVERIFIED', 'Unexpected Git attributes returned.');
  return result;
}

function matchEntry(a?: GitEntry, b?: GitEntry) {
  return a?.mode === b?.mode && a?.oid === b?.oid && a?.path === b?.path;
}

export interface GitFreezeInput {
  parent: string;
  parentTree: string;
  parentEntries: GitEntry[];
  indexEntries: GitEntry[];
  indexToken: { identity: string; version: string; digest: string } | null;
  stagedPaths: string[];
  work: Map<string, BaseEntry>;
  identities: Map<string, string>;
  exclusions: Baseline['workingTree']['exclusions'];
  workFingerprint: string;
  attr: Map<string, string[]>;
  core: (string | undefined)[];
  infoAttributes: Buffer | undefined;
  metadata: string;
}

export function readGitFreezeInput(baseline: Baseline, files: readonly FileDelta[]): GitFreezeInput {
  const state = inspectRepository(baseline.root);
  const { repository: repo } = baseline;
  if (state.kind !== 'existing' || !state.head || state.targetRef !== baseline.targetRef ||
      state.rootIdentity !== baseline.rootIdentity || !isDeepStrictEqual(state.repository, repo)) {
    throw new ContributionError('STALE_GIT_INPUT', 'Git target branch, repository or working tree identity changed.');
  }
  const ancestry = git(repo.worktree, ['merge-base', '--is-ancestor', baseline.head, state.head]);
  if (ancestry.code === 1) throw new ContributionError('STALE_GIT_INPUT', 'The real branch no longer descends from the starting commit.');
  ancestry.check();
  const indexToken = indexProof(repo.indexPath);
  const parentTree = git(repo.worktree, ['rev-parse', `${state.head}^{tree}`]).text();
  const parent = headEntries(repo, parentTree);
  const index = indexEntries(repo.worktree, repo.scope);
  const scopePrefix = repo.scope ? `${repo.scope}/` : '';
  const fullPath = (path: string) => `${scopePrefix}${path}`;
  const stagedPaths = records(git(repo.worktree, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--ita-invisible-in-index', '--name-only', '-z', state.head]).check()).filter(path => path.startsWith(scopePrefix))
    .map(path => path.slice(scopePrefix.length)).filter(path => !/^\.omp\/conductor(?:\/|$)/i.test(path));
  const tracked = new Map(parent.map(row => [fold(row.path), row]));
  for (const row of index) tracked.set(fold(row.path), row);
  for (const { path, before, after } of files) {
    const entry = after ?? before;
    if (entry && isRegular(entry.mode) && !tracked.has(fold(path))) tracked.set(fold(path), { path, mode: entry.mode, oid: '' });
  }
  const identities = new Map<string, string>();
  const scan = scanWorkingTree(baseline.root, [...tracked.values()], { identities });
  const work = new Map(scan.entries.map(entry => [entry.path, entry]));
  const workFingerprint = digest(JSON.stringify([scan.exclusions, scan.entries.map((entry) => {
    const info = stat(join(baseline.root, entry.path));
    if (!info || identity(info) !== identities.get(entry.path) || (entry.object !== null && info.size !== BigInt(entry.size))) {
      throw new ContributionError('STALE_GIT_INPUT', `Physical input changed while collecting ${entry.path}.`);
    }
    // Also bind observed writes that restored the original bytes, without tracking access times.
    return [entry, identities.get(entry.path), entry.object === null ? null : `${info.mtimeNs}:${info.ctimeNs}`];
  })]));
  const attrPaths = new Set(files.filter(file => isRegular(file.after?.mode ?? file.before?.mode ?? 0)).map(file => fullPath(file.path)));
  for (const row of index) if (work.get(row.path)?.object) attrPaths.add(fullPath(row.path));
  const attr = readAttributes(repo.worktree, [...attrPaths]);
  const core = coreOptions.map(key => gitConfig(repo.worktree, key));
  const infoAttributes = optionalFile(join(repo.commonDir, 'info', 'attributes'));
  const metadata = digest(JSON.stringify([index, core, [...attr], infoAttributes && digest(infoAttributes)]));
  if (!isDeepStrictEqual(indexToken, indexProof(repo.indexPath)) ||
      git(repo.worktree, ['symbolic-ref', '--quiet', 'HEAD']).text() !== state.targetRef ||
      git(repo.worktree, ['rev-parse', '--verify', state.targetRef]).text() !== state.head) {
    throw new ContributionError('STALE_GIT_INPUT', 'Git target or index changed while collecting the freeze inputs.');
  }
  return { parent: state.head, parentTree, parentEntries: parent, indexEntries: index, indexToken, stagedPaths, work, identities,
    exclusions: scan.exclusions, workFingerprint, attr, core, infoAttributes, metadata };
}

export function gitFreezeBinding(input: GitFreezeInput) {
  return { parent: input.parent, parentTree: input.parentTree, indexFingerprint: input.indexToken?.digest ?? null,
    indexIdentity: input.indexToken?.identity ?? null, indexVersion: input.indexToken?.version ?? null,
    workFingerprint: input.workFingerprint, gitMetadata: input.metadata };
}

type Contents = { mode: number; bytes: Buffer } | null;
const same = (a: Contents, b: Contents) => a === b || (!!a && !!b && a.mode === b.mode && a.bytes.equals(b.bytes));

function compose(path: string, base: Contents, team: Contents, other: Contents, label: string, equivalent = false,
  known?: { ours?: readonly Span[]; theirs?: readonly Span[] }): Contents {
  if (same(base, team)) return other;
  if (same(base, other)) return team;
  const conflict = () => new ContributionError('USER_LAYER_OVERLAP', `Cannot separate the verified team change at ${path} from ${label}.`, { path, layer: label });
  if (same(team, other)) {
    if (equivalent) return other;
    throw conflict();
  }
  if (!base || !team || !other) throw conflict();
  if (base.mode !== team.mode && base.mode !== other.mode && (!equivalent || team.mode !== other.mode)) throw conflict();
  const mode = team.mode === base.mode ? other.mode : team.mode;
  if (!base.bytes.equals(team.bytes) && team.bytes.equals(other.bytes) && !equivalent) throw conflict();
  const merge = mergeContent(base.bytes, team.bytes, other.bytes, known);
  if (merge.conflicts || (!equivalent && merge.equivalent.length)) throw conflict();
  return { mode, bytes: merge.bytes };
}

type StagedOverlap =
  | { path: string; kind: 'content'; parent: [number, number]; candidate: [number, number]; index: [number, number] }
  | { path: string; kind: 'mode'; before: number; after: number }
  | { path: string; kind: 'add' | 'delete'; mode: number; size: number };

function selectIndex(path: string, parent: Contents, candidate: Contents, index: Contents, overlaps: StagedOverlap[]): Contents {
  if (same(parent, candidate)) return index;
  if (same(parent, index)) return candidate;
  const conflict = () => new ContributionError('USER_LAYER_OVERLAP',
    `Cannot separate the verified team change at ${path} from the current user index.`, { path, layer: 'the current user index' });

  if (!parent || !candidate || !index) {
    if (!same(candidate, index)) throw conflict();
    const image = (parent ?? candidate)!;
    overlaps.push({ path, kind: parent ? 'delete' : 'add', mode: image.mode, size: image.bytes.length });
    return index;
  }

  if (parent.mode !== candidate.mode && parent.mode !== index.mode) {
    if (candidate.mode !== index.mode) throw conflict();
    overlaps.push({ path, kind: 'mode', before: parent.mode, after: candidate.mode });
  }
  const mode = parent.mode === candidate.mode ? index.mode : candidate.mode;
  if (parent.bytes.equals(candidate.bytes)) return { mode, bytes: index.bytes };
  if (parent.bytes.equals(index.bytes)) return { mode, bytes: candidate.bytes };

  const equal = candidate.bytes.equals(index.bytes);
  const ours = diffSpans(parent.bytes, candidate.bytes);
  const theirs = equal ? ours : diffSpans(parent.bytes, index.bytes);
  if (!Array.isArray(ours) || !Array.isArray(theirs)) throw conflict();
  const merge = equal ? undefined : mergeContent(parent.bytes, candidate.bytes, index.bytes, { ours, theirs });
  if (merge?.conflicts) throw conflict();

  // Only equal edits at exact coordinates can be consumed. Do not authorize a widened
  // alignment envelope (such as an insertion that can slide across repeated bytes).
  let at = 0;
  for (const span of merge?.equivalent ?? ours) {
    while (theirs[at] && (theirs[at]!.start < span.start ||
        theirs[at]!.start === span.start && theirs[at]!.end < span.end)) at++;
    const other = theirs[at];
    if (!other || span.ambiguous || other.ambiguous || other.start !== span.start || other.end !== span.end) throw conflict();
    overlaps.push({ path, kind: 'content', parent: [span.start, span.end],
      candidate: [span.outputStart, span.outputEnd], index: [other.outputStart, other.outputEnd] });
  }
  return { mode, bytes: merge?.bytes ?? index.bytes };
}

/** Map byte offsets only for a verified CRLF-to-LF normalization; do not guess other conversions. */
function cleanOffsets(raw: Buffer, cleaned: Buffer, points: readonly number[]) {
  if (raw.equals(cleaned)) return points;
  const offsets: number[] = [];
  let from = 0, to = 0, next = 0;
  while (from <= raw.length) {
    if (points[next] === from) {
      if (from && raw[from - 1] === 13 && raw[from] === 10) return;
      do { offsets.push(to); next++; } while (points[next] === from);
    }
    if (from === raw.length) break;
    const byte = raw[from++]!;
    if (byte === 13 && raw[from] === 10) continue;
    if (cleaned[to++] !== byte) return;
  }
  if (to === cleaned.length && next === points.length) return offsets;
}

function retainedUnstagedSpans(futureIndex: NonNullable<Contents>, team: NonNullable<Contents>, integrated: NonNullable<Contents>,
  working: NonNullable<Contents>, teamRaw: NonNullable<Contents>, integratedRaw: NonNullable<Contents>, proof: ExternalUserImage) {
  if (futureIndex.mode !== team.mode || team.mode !== integrated.mode || integrated.mode !== working.mode) return;
  const { withoutExternal } = proof;
  const from = cleanOffsets(integratedRaw.bytes, integrated.bytes, withoutExternal.flatMap(span => [span.start, span.end]));
  const to = cleanOffsets(teamRaw.bytes, team.bytes, withoutExternal.flatMap(span => [span.outputStart, span.outputEnd]));
  if (!from || !to) return;
  const external = withoutExternal.map((span, n) => ({ ...span, start: to[2 * n]!, end: to[2 * n + 1]!,
    outputStart: from[2 * n]!, outputEnd: from[2 * n + 1]! }));
  if (!provenSpans(team.bytes, integrated.bytes, external)) return;
  const indexed = diffSpans(futureIndex.bytes, team.bytes), later = diffSpans(integrated.bytes, working.bytes);
  if (!Array.isArray(indexed) || !Array.isArray(later)) return;
  // This is FI → team-only → integrated → W, keeping retained edits separate from the spaces between them.
  let combined = indexed.length ? composeSpans(indexed, external) : external;
  if (later.length) combined = composeSpans(combined, later);
  const sparse = combined.filter(span => !futureIndex.bytes.subarray(span.start, span.end)
    .equals(working.bytes.subarray(span.outputStart, span.outputEnd)));
  if (provenSpans(futureIndex.bytes, working.bytes, sparse)) return sparse;
}

export type GitCandidate = {
  tree: string;
  paths: string[];
  stagedPaths: string[];
  unstagedPaths: string[];
  untrackedPaths: string[];
  unverifiedUserPaths: string[];
  checkout: Tree;
  equivalent: boolean;
};

function checkoutTree(root: string, baseline: Baseline, tree: string, published: Tree) {
  const entries = headEntries({ ...baseline.repository, worktree: root }, tree);
  for (const { path, mode } of entries) {
    checkPath(path);
    if (!isRegular(mode) || privatePath(path) || findBaselineExclusion(baseline.workingTree.exclusions, path)?.review) {
      throw new ContributionError('CANDIDATE_UNSUPPORTED', 'The actual Git candidate contains an unsafe or unsupported scoped entry.');
    }
  }
  const blobs = readGitObjects(root, entries, baseline.repository.objectFormat, objectWriter(baseline.root));
  const all = new Map<string, BaseEntry>();
  for (const { path, mode, oid } of entries) {
    const data = blobs.get(oid);
    if (!data) throw new ContributionError('CANDIDATE_UNSUPPORTED', 'The actual Git candidate contains a withheld scoped blob.');
    all.set(path, { path, mode, ...data });
    for (let parent = parentOf(path); parent && !all.has(parent); parent = parentOf(parent)) {
      all.set(parent, { path: parent, mode: directoryMode, object: null, size: 0 });
    }
  }
  const checkout = overlayTree([], [...all.values()].sort(order));
  let equivalent = checkout.size === published.size;
  if (equivalent) for (const entry of checkout.values()) {
    const input = published.get(entry.path);
    if (input?.object !== entry.object || input.mode !== entry.mode) { equivalent = false; break; }
  }
  return { checkout, equivalent };
}

/** Build P + proven team changes with a private repository/index. Never create an object in the original Git directory. */
export function buildGitCandidate(baseline: Baseline, input: GitFreezeInput, published: Tree, files: readonly FileDelta[],
  physical: ReadonlyMap<string, { afterIdentity: string | null; parentIdentity: string }>,
  externalUserImages?: ReadonlyMap<string, ExternalUserImage>,
  delivery?: { entries?: DeliveryEntry[]; approval?: string }): GitCandidate {
  const scratch = mkdtempSync(join(tmpdir(), 'omp-freeze-'));
  const output = delivery?.entries;
  const selection = output && { output, entries: [] as DeliveryEntry[], overlaps: [] as StagedOverlap[] };
  const repo = baseline.repository;
  const format = repo.objectFormat;
  const zero = '0'.repeat(format === 'sha1' ? 40 : 64);
  const options = input.core.flatMap((value, n) => value === undefined ? [] : ['-c', `${coreOptions[n]}=${value}`]);
  const run = (args: string[], data?: string | Buffer) => git(scratch, [...options, ...args], { input: data });
  try {
    run(['init', '--template=', `--object-format=${format}`]).check();
    const gitDir = run(['rev-parse', '--absolute-git-dir']).text();
    mkdirSync(join(gitDir, 'objects', 'info'), { recursive: true });
    writeFileSync(join(gitDir, 'objects', 'info', 'alternates'), `${join(repo.commonDir, 'objects').replaceAll('\\', '/')}\n`);
    run(['read-tree', input.parent]).check();
    mkdirSync(join(gitDir, 'info'), { recursive: true });
    const info = join(gitDir, 'info', 'attributes');
    const original = overlayTree(baseline.entries, []);
    const objects = contributionObjects(baseline.root);
    const p = new Map(input.parentEntries.map(entry => [entry.path, entry]));
    const i = new Map(input.indexEntries.map(entry => [entry.path, entry]));
    const teamPaths = new Set(files.map(file => file.path));
    const pAndI = [...p.values(), ...i.values()];
    const indexed = new Map(baseline.index.entries.map(entry => [entry.oid, entry.object]));
    const hidden = (path: string) => findBaselineExclusion(input.exclusions, path) || findBaselineExclusion(baseline.workingTree.exclusions, path);
    const fullPath = (path: string) => repo.scope ? `${repo.scope}/${path}` : path;
    const originalGit = (entry?: GitEntry): Contents => entry ? { mode: entry.mode, bytes: run(['cat-file', 'blob', entry.oid]).check() } : null;
    const alt = new Map<string, GitEntry | null>();
    const stagedPaths = new Set(input.stagedPaths);
    const unstagedPaths = new Set<string>();
    const untrackedPaths = new Set<string>();
    const unverifiedUserPaths = new Set<string>();
    const teamAttributes = new Map<string, string[]>();
    const unknownIndex = input.indexEntries.filter(entry => !teamPaths.has(entry.path) && !hidden(entry.path) &&
      input.work.get(entry.path)?.object && !indexed.has(entry.oid));
    const blobs = readGitObjects(scratch, unknownIndex, format, objectWriter(baseline.root));
    for (const [oid, blob] of blobs) indexed.set(oid, blob.object);
    for (const entry of asFiles(input.work.values())) if (!i.has(entry.path)) untrackedPaths.add(entry.path);
    let previousRules: string | undefined;
    const clean = (path: string, content: Contents): Contents => {
      if (!content) return null;
      const policy = input.attr.get(path)!;
      if (policy.slice(3).some(value => value !== 'unspecified' && value !== 'unset') ||
        policy.slice(0, 3).some((value, n) => !Object.hasOwn(conversionValues[n]!, value))) {
        throw new ContributionError('GIT_ATTRIBUTES_UNVERIFIED', `Unsupported Git conversion at ${path}.`, { path });
      }
      const [text, crlf, eol] = policy;
      if (text === 'unset' || (text === 'unspecified' && crlf === 'unspecified' && eol === 'unspecified' &&
          (input.core[0] === undefined || input.core[0] === 'false'))) return content;
      // The effective policy was captured from the real repository, but external filters never run here.
      const rules = `* ${policy.slice(0, 3).map((value, n) => value === 'unspecified' ? `!${attributes[n]}` : value === 'unset' ?
        `-${attributes[n]}` : value === 'set' ? attributes[n] : `${attributes[n]}=${value}`).join(' ')} -filter -ident -working-tree-encoding\n`;
      if (rules !== previousRules) { writeFileSync(info, rules); previousRules = rules; }
      const rawOid = createHash(format).update(`blob ${content.bytes.length}\0`).update(content.bytes).digest('hex');
      const oid = run(['hash-object', '-w', `--path=${path}`, '--stdin'], content.bytes).text();
      return oid === rawOid ? content : { mode: content.mode, bytes: run(['cat-file', 'blob', oid]).check() };
    };
    const actual = (entry: BaseEntry): Contents => {
      const disk = join(baseline.root, entry.path);
      const info = stat(disk);
      if (!info?.isFile() || identity(info) !== input.identities.get(entry.path)) {
        throw new ContributionError('TEAM_WORKTREE_DRIFT', `The original file identity changed: ${entry.path}.`, { path: entry.path });
      }
      const bytes = readStable(disk, info);
      if (digest(bytes) !== entry.object) throw new ContributionError('STALE_GIT_INPUT', `Working input changed: ${entry.path}.`);
      return { mode: entry.mode, bytes };
    };
    for (const entry of i.values()) {
      const path = entry.path;
      if (teamPaths.has(path) || hidden(path)) continue;
      const work = input.work.get(path);
      if (!work?.object || work.mode !== entry.mode) { unstagedPaths.add(path); continue; }
      const indexedObject = indexed.get(entry.oid);
      if (work.object === indexedObject) continue;
      if (!indexedObject) { unverifiedUserPaths.add(path); continue; }
      try {
        if (digest(clean(fullPath(path), actual(work))!.bytes) !== indexedObject) unstagedPaths.add(path);
      } catch (error) {
        if (!(error instanceof ContributionError) || error.code !== 'GIT_ATTRIBUTES_UNVERIFIED') throw error;
        unverifiedUserPaths.add(path);
      }
    }
    for (const { path, before, after } of files) {
      if (before && after && isRegular(before.mode) !== isRegular(after.mode)) {
        throw new ContributionError('CANDIDATE_SCOPE_UNKNOWN', `Cannot prove a file and directory replacement at ${path}.`, { path });
      }
      if (!isRegular(after?.mode ?? before?.mode ?? 0)) continue;
      const receipt = physical.get(path);
      const work = input.work.get(path);
      const from = original.get(path);
      const integrated = published.get(path);
      if (!receipt || hidden(path) || (work && !isRegular(work.mode)) ||
          (work ? input.identities.get(path) !== receipt.afterIdentity : receipt.afterIdentity !== null) ||
          (parentOf(path) ? input.identities.get(parentOf(path)) : baseline.rootIdentity) !== receipt.parentIdentity) {
        throw new ContributionError('TEAM_WORKTREE_DRIFT', `Cannot confirm the published worktree identity at ${path}.`, { path });
      }
      const candidatePath = fullPath(path);
      teamAttributes.set(candidatePath, input.attr.get(candidatePath)!);
      const committed = p.get(path), staged = i.get(path);
      const interfering = pAndI.find(entry => entry.path !== path && relatedPaths(path, entry.path));
      if (interfering || (staged && (staged.flag !== 'H' || staged.stage !== 0 || staged.oid === zero || (!committed && !stagedPaths.has(path))))) {
        throw new ContributionError('GIT_INDEX_UNVERIFIED', `An index path, flag or type prevents selecting ${path}.`, { path });
      }
      const baseRaw = from ? { mode: from.mode, bytes: objects.read(from) } : null;
      const teamRaw = after ? { mode: after.mode, bytes: objects.read(after) } : null;
      const integratedRaw = integrated?.object === after?.object && integrated?.mode === after?.mode ? teamRaw :
        integrated?.object ? { mode: integrated.mode, bytes: objects.read(integrated) } : null;
      const workRaw = work && work.object === integrated?.object && work.mode === integrated.mode ? integratedRaw : work ? actual(work) : null;
      // First recover the integrated no-team image, then check later disk changes against the protected effect.
      // Comparing the disk directly with the team-only image can conflate adjacent external and team ranges.
      const retained = externalUserImages?.get(path);
      if (!same(integratedRaw, workRaw)) {
        const userBase = retained ? { mode: retained.entry.mode, bytes: objects.read(retained.entry) } :
          compose(path, teamRaw, baseRaw, integratedRaw, 'adopted external edits');
        compose(path, integratedRaw, userBase, workRaw, 'later changes to the published worktree', false, { ours: retained?.withoutTeam });
      }
      const parent = originalGit(committed), index = matchEntry(committed, staged) ? parent : originalGit(staged);
      const base = clean(candidatePath, baseRaw);
      const team = same(baseRaw, teamRaw) ? base : clean(candidatePath, teamRaw);
      const working = same(workRaw, teamRaw) ? team : clean(candidatePath, workRaw);
      const candidate = compose(path, base, team, parent, 'the actual parent commit', true);
      // Prove both post-commit layers by commuting only the selected team contribution.
      const futureIndex = selection ? selectIndex(candidatePath, parent, candidate, index, selection.overlaps) :
        compose(path, parent, candidate, index, 'the current user index');
      let userWork: Contents;
      let unstaged: readonly Span[] | undefined;
      const integratedClean = retained && (same(workRaw, integratedRaw) ? working : clean(candidatePath, integratedRaw));
      const sparse = retained && futureIndex && team && integratedClean && working && teamRaw && integratedRaw &&
        retainedUnstagedSpans(futureIndex, team, integratedClean, working, teamRaw, integratedRaw, retained);
      if (sparse && futureIndex && index && working && index.mode === futureIndex.mode &&
          !same(index, futureIndex) && !same(working, futureIndex)) {
        const subtract = mergeContent(futureIndex.bytes, working.bytes, index.bytes, { ours: sparse });
        if (same(working, index) || subtract.conflicts || subtract.equivalent.length ||
            !provenSpans(index.bytes, subtract.bytes, subtract.spans)) {
          throw new ContributionError('USER_LAYER_OVERLAP', `Cannot preserve the unstaged layer at ${path}.`, { path });
        }
        userWork = { mode: working.mode, bytes: subtract.bytes };
        unstaged = subtract.spans;
      } else {
        userWork = compose(path, futureIndex, index, working, 'the current unstaged changes');
      }
      if (!same(compose(path, index, futureIndex, userWork, 'the current unstaged changes', false, { theirs: unstaged }), working)) {
        throw new ContributionError('USER_LAYER_OVERLAP', `Cannot preserve the unstaged layer at ${path}.`, { path });
      }
      if (!same(index, userWork)) {
        if (!staged && userWork) untrackedPaths.add(path);
        else unstagedPaths.add(path);
      } else { unstagedPaths.delete(path); untrackedPaths.delete(path); }
      if (same(parent, candidate)) continue;
      if (!same(clean(candidatePath, candidate), candidate)) {
        throw new ContributionError('GIT_ATTRIBUTES_UNVERIFIED', `The isolated index would renormalize the proposed content at ${path}.`, { path });
      }
      const mode = candidate?.mode ?? 0;
      const oid = candidate ? run(['hash-object', '-w', '--no-filters', '--stdin'], candidate.bytes).text() : zero;
      alt.set(candidatePath, candidate ? { path: candidatePath, mode, oid } : null);
      if (selection) {
        selection.entries.push({ path: candidatePath, commit: candidate, index: futureIndex });
        if (same(candidate, futureIndex)) stagedPaths.delete(path);
      }
    }
    if (alt.size) run(['update-index', '-z', '--index-info'], nul([...alt].map(([path, entry]) =>
      `${entry?.mode.toString(8) ?? '0'} ${entry?.oid ?? zero}\t${path}`))).check();
    const tree = run(['write-tree']).text();
    const changed = records(run(['diff-tree', '--name-only', '--no-renames', '-r', '-z', input.parentTree, tree]).check()).sort();
    if (!isDeepStrictEqual(changed, [...alt.keys()].sort())) {
      throw new ContributionError('CANDIDATE_SCOPE_UNKNOWN', 'The actual Git tree contains unapproved changes.');
    }
    const stagedTree = headEntries({ ...repo, worktree: scratch, scope: '' }, tree);
    const entries = new Map(stagedTree.map(entry => [entry.path, entry]));
    for (const [path, target] of alt) {
      if (!matchEntry(entries.get(path), target ?? undefined)) throw new ContributionError('CANDIDATE_SCOPE_UNKNOWN', `Unexpected Git tree entry: ${path}.`);
    }
    rmSync(info, { force: true });
    if (input.infoAttributes) writeFileSync(info, input.infoAttributes);
    const finalAttributes = readAttributes(scratch, [...teamAttributes.keys()], true, options);
    if (!isDeepStrictEqual(finalAttributes, teamAttributes)) {
      throw new ContributionError('GIT_ATTRIBUTES_UNVERIFIED', 'The real candidate and the working tree have different conversion attributes.');
    }
    const checkout = checkoutTree(scratch, baseline, tree, published);
    if (selection?.overlaps.length) {
      const ranges = selection.overlaps.sort(order);
      const approval = digest(JSON.stringify(['p2-staged-overlap-v1', baseline.rootIdentity, repo, baseline.targetRef,
        baseline.head, baseline.tree, baseline.index.fingerprint, baseline.workingTree.tree, gitFreezeBinding(input), tree, ranges]));
      if (delivery?.approval !== approval) {
        const path = ranges[0]!.path;
        throw new ContributionError('USER_LAYER_OVERLAP',
          interpolate(guidance.reviewOverlap, { path: String(path) }),
          { path, approval, ranges });
      }
    } else if (selection && delivery?.approval !== undefined) {
      throw new ContributionError('STALE_GIT_INPUT', guidance.refreshOverlap);
    }
    if (selection) for (const entry of selection.entries) selection.output.push(entry);
    return { tree, paths: changed.map(path => repo.scope ? path.slice(repo.scope.length + 1) : path),
      stagedPaths: [...stagedPaths].filter(path => !hidden(path)).sort(), unstagedPaths: [...unstagedPaths].sort(), untrackedPaths: [...untrackedPaths].sort(),
      unverifiedUserPaths: [...unverifiedUserPaths].sort(), ...checkout };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
