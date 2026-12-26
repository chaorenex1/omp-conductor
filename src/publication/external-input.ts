import { ContributionError } from '../workspace/checkpoints.ts';
import { composeSpans, diffSpans, mergeContent, provenSpans, type ContributionObjects, type FileDelta, type Span, type Tree,
  type TreeEntry } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import type { PublicationGitInput } from './publication-input.ts';
import type { Publication } from './publication-state.ts';

/** Immutable non-team input verified in the protected original worktree. */
export interface ExternalInput {
  previousRev: string;
  revision: string;
  files: FileDelta[];
  identities: Record<string, string>;
  observed: PublicationGitInput;
  observedByGroup: string;
  /** A recovery revision is an observation, not a successful publication of its old key. */
  recovery?: Pick<Publication, 'batchId' | 'files' | 'fragments' | 'diskReceipts' | 'attemptIds'>;
}

export function externalFiles(step: ExternalInput): FileDelta[] {
  if (!step.recovery) return step.files;
  const team = new Set(step.recovery.files.map(file => file.path));
  return step.files.filter(file => !team.has(file.path));
}

declare module '../planning/model.ts' {
  interface Board {
    externalInputs?: ExternalInput[];
    externalSource?: { groupId: string; revision: string; runEpoch: number; attemptId: string; opKey: string };
  }
}

/** Return the exact forward lineage, including non-team revisions without assigning an author. */
export function mainlineSteps(board: Board, from: string, to: string): Array<Publication | ExternalInput> {
  if (from === to) return [];
  const next = new Map<string, { revision: string; step: Publication | ExternalInput }>();
  const known = new Set<string>();
  for (const steps of [board.publications ?? [], board.externalInputs ?? []]) for (const step of steps) {
    const revision = 'batchId' in step ? step.publishedRev : step.revision;
    if (revision === step.previousRev || next.has(step.previousRev) || known.has(revision)) {
      throw new ContributionError('AUDIT_UNKNOWN', 'Mainline revision history is ambiguous.');
    }
    known.add(revision);
    next.set(step.previousRev, { revision, step });
  }
  const result: Array<Publication | ExternalInput> = [];
  const visited = new Set<string>();
  for (let rev = from; rev !== to;) {
    if (visited.has(rev)) throw new ContributionError('AUDIT_UNKNOWN', 'Mainline revision history contains a cycle.');
    const step = next.get(rev);
    if (!step) throw new ContributionError('SYNC_GAP', 'No verified forward history reaches the requested mainline revision.');
    visited.add(rev);
    result.push(step.step);
    rev = step.revision;
  }
  return result;
}

function sameImage(a: TreeEntry | null, b: TreeEntry | null) {
  return a?.mode === b?.mode && a?.size === b?.size && a?.object === b?.object;
}

export type ExternalUserImage = { entry: TreeEntry; withoutTeam: readonly Span[]; withoutExternal: readonly Span[] };
type Ownership = {
  current: TreeEntry;
  user: TreeEntry;
  withoutExternal: readonly Span[];
  withoutTeam: readonly Span[];
};

function invertSpans(spans: readonly Span[]): Span[] {
  return spans.map(({ start, end, outputStart, outputEnd, ambiguous }) =>
    ({ start: outputStart, end: outputEnd, outputStart: start, outputEnd: end, ...(ambiguous ? { ambiguous } : {}) }));
}

function extendInverse(inverse: readonly Span[], forward: readonly Span[], projection: Buffer, after: Buffer): Span[] {
  // Keep boundaries from every verified operation instead of diffing the aggregate endpoint.
  const combined = inverse.length ? composeSpans(invertSpans(inverse), forward) : forward;
  const changed = combined.filter(span => !projection.subarray(span.start, span.end).equals(after.subarray(span.outputStart, span.outputEnd)));
  if (!provenSpans(projection, after, changed)) {
    throw new ContributionError('AUDIT_UNKNOWN', 'Composed ownership spans do not reproduce the integrated text.');
  }
  return invertSpans(changed);
}

/** Translates verified team and external changes through each other without dropping their individual byte spans. */
export class ExternalOwnership {
  readonly team: Tree;
  private readonly compared = new Map<string, Ownership | null>();

  constructor(private readonly baseline: Tree, private readonly objects: ContributionObjects) {
    this.team = new Map(baseline);
  }

  publish(files: readonly FileDelta[]) {
    for (const file of files) this.advance(file, false);
  }

  adopt(files: readonly FileDelta[]) {
    for (const file of files) this.advance(file, true);
  }

  userImage(path: string): ExternalUserImage | undefined {
    const ownership = this.compared.get(path);
    if (ownership?.withoutExternal.length) return { entry: ownership.user,
      withoutTeam: ownership.withoutTeam, withoutExternal: ownership.withoutExternal };
  }

  private advance({ path, before, after, spans }: FileDelta, external: boolean) {
    const original = this.baseline.get(path) ?? null;
    const team = this.team.get(path) ?? null;
    const previous = this.compared.get(path);
    const current = previous?.current ?? team;
    const retained = previous?.withoutExternal.length;
    const overlap = () => new ContributionError('USER_LAYER_OVERLAP', external ?
      `A retained external edit at ${path} touches previously published team content.` :
      `Cannot separate publication at ${path} from retained external edits.`, { path });
    if (!sameImage(current, before) || (current?.fileId && before?.fileId && current.fileId !== before.fileId)) {
      throw new ContributionError('AUDIT_UNKNOWN', `Ownership history does not match the publication preimage at ${path}.`, { path });
    }
    if (!before?.object || !after?.object || !team?.object || !original?.object || before.mode !== after.mode ||
        before.mode !== original.mode || (before.fileId && after.fileId && before.fileId !== after.fileId) || previous === null) {
      if (external || retained) throw overlap();
      if (after) this.team.set(path, after);
      else this.team.delete(path);
      if (sameImage(original, after)) this.compared.delete(path);
      else this.compared.set(path, null);
      return;
    }

    const base = this.objects.read(before);
    const edited = before.object === after.object ? base : this.objects.read(after);
    const forward = spans ?? diffSpans(base, edited);
    if (!Array.isArray(forward) || !provenSpans(base, edited, forward)) {
      if (external || retained) throw overlap();
      this.team.set(path, after);
      this.compared.set(path, null);
      return;
    }
    const user = previous?.user ?? original;
    const stationary = external ? team : user;
    const rebased = external ? user : team;
    const stationaryInverse = external ? previous?.withoutExternal ?? [] : previous?.withoutTeam ?? [];
    const rebasedInverse = external ? previous?.withoutTeam ?? [] : previous?.withoutExternal ?? [];
    const stationaryBytes = stationary.object === before.object ? base : this.objects.read(stationary);
    let next = after;
    let rebasedNext: readonly Span[] = [];
    if (rebasedInverse.length) {
      const rebasedBytes = rebased.object === stationary.object ? stationaryBytes : this.objects.read(rebased);
      if (edited.equals(rebasedBytes)) throw overlap();
      const merge = mergeContent(base, rebasedBytes, edited, { ours: rebasedInverse, theirs: forward });
      if (merge.conflicts || merge.equivalent.length || !provenSpans(edited, merge.bytes, merge.spans)) throw overlap();
      rebasedNext = merge.spans;
      next = { ...after, size: merge.bytes.length, object: this.objects.write(merge.bytes) };
    }
    const stationaryNext = extendInverse(stationaryInverse, forward, stationaryBytes, edited);
    if (!external) this.team.set(path, next);
    this.compared.set(path, external ?
      { current: after, user: next, withoutExternal: stationaryNext, withoutTeam: rebasedNext } :
      { current: after, user, withoutExternal: rebasedNext, withoutTeam: stationaryNext });
  }
}
