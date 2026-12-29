import type { Database } from 'bun:sqlite';
import { digest } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { overlayTree, proveReplay, type Tree } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import type { ExternalInput, RealInput } from '../publication/external-input.ts';
import { recoveredSourceSeed, type Publication, type PublicationPlan } from '../publication/publication-state.ts';
import { insertRevision, prepareRevision } from '../workspace/branch-state.ts';
import { ContributionError, fragmentHistory, readLedger } from '../workspace/checkpoints.ts';
import { auditedJson, imageDigests, type VersionSource } from './version-codec.ts';
import { legacyRevisionTree } from './version-legacy.ts';
import { realVersionId } from './version-refs.ts';
import { assertVersionRoot, importedVersionTree, initializeVersionBaseline, prepareVersionStart } from './version-store.ts';

export interface VersionCutover {
  stored(revision: string): Tree;
  real(step: RealInput, before: Tree, after: Tree): void;
  shared(step: Publication | ExternalInput, before: Tree, after: Tree): void;
  finish(ordinals: ReadonlyMap<string, number>, real: ReadonlyMap<string, RealInput | undefined>): void;
}

/** Certify original history and references. Only predecessors without a graph need new revision records. */
export function prepareVersionCutover(db: Database, source: Database, board: Board, baseline: Baseline, existing: boolean,
  readObject: (object: string, size: number) => Buffer): VersionCutover {
  const ws = board.workspace!;
  const { goalId } = ws;
  const baselineTree = baseline.tree;
  function invalid(detail: string): never { throw new ContributionError('AUDIT_UNKNOWN', `Goal ${goalId}: ${detail}`); }
  if (ws.baselineId !== baselineTree || baseline.root !== ws.root || baseline.rootIdentity !== ws.rootIdentity) {
    invalid('The version graph does not identify the original baseline and workspace root.');
  }
  if (!existing) initializeVersionBaseline(db, baseline, goalId);
  const hasTable = source.query('SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=?');
  const stored = (revision: string) => existing
    ? importedVersionTree(db, baseline, revision, goalId)
    : legacyRevisionTree(source, baseline, revision);
  const installed = (revision: string) => importedVersionTree(db, baseline, revision, goalId);
  if (existing && imageDigests(stored(baselineTree)).image !== imageDigests(overlayTree(baseline.entries, [])).image) {
    invalid('The original graph baseline differs from the captured baseline.');
  }
  function originalSource(revision: string, parent: string): VersionSource {
    const recorded = source.query<{ parent: string | null; source: string }, [string, string]>(
      'SELECT parent,source FROM workspace_versions WHERE goal_id=? AND revision=?').get(goalId, revision);
    if (recorded?.parent !== parent) return invalid(`Revision ${revision} does not preserve original predecessor ${parent}.`);
    return auditedJson<VersionSource>(recorded.source, revision);
  }
  const shared = new Set([baselineTree]);
  const verifiedReal = new Map<string, VersionSource | undefined>([[baselineTree, undefined]]);
  let realHead: Tree | undefined;
  const sameImage = (a: Tree, b: Tree) => imageDigests(a).image === imageDigests(b).image;

  function start(revision: string, origin: string): void {
    if (shared.has(revision)) return;
    if (verifiedReal.has(revision)) invalid(`Shared revision ${revision} collides with a real version identifier.`);
    if (existing) assertVersionRoot(db, baseline, revision, goalId);
    else insertRevision(db, prepareVersionStart(baseline, revision, stored(revision), goalId, { kind: 'legacy-origin', id: origin }));
    shared.add(revision);
  }

  return {
    stored,
    real(step: RealInput, before: Tree, after: Tree): void {
      const revision = realVersionId(baselineTree, step.revision);
      const parent = realVersionId(baselineTree, step.previousRev);
      if (!verifiedReal.has(parent) || verifiedReal.has(revision) || shared.has(revision)) {
        invalid(`Real revision ${step.revision} cannot follow ${step.previousRev} in the version graph.`);
      }
      let proof: VersionSource | undefined;
      if (existing) {
        proof = originalSource(revision, parent);
        const { kind, id } = proof;
        const valid = step.writebackId !== undefined ? id === step.writebackId &&
          (kind === 'real-writeback' || kind === 'handoff' || kind === 'partial-recovery') :
          kind === 'real-input' ? id === step.revision :
            kind === 'real-scan' ? `${id}:real` === step.revision :
              kind === 'partial-recovery' && `${id}:partial` === step.revision;
        if (!valid) invalid(`Real revision ${step.revision} does not preserve its original physical source.`);
        const original = stored(revision);
        if (original.size !== after.size) invalid(`Revision ${revision} disagrees with the original disk path count.`);
        for (const [path, entry] of original) {
          const image = after.get(path);
          if (!image || entry.mode !== image.mode || entry.object !== image.object || entry.size !== image.size) {
            invalid(`Revision ${revision} disagrees with its original disk input at ${path}.`);
          }
        }
      } else insertRevision(db, prepareRevision(baseline, revision, after, { goalId, parent, before, exactOrigins: true,
        source: { kind: step.writebackId ? 'real-writeback' : 'real-input', id: step.writebackId ?? step.revision } }));
      verifiedReal.set(revision, proof);
      realHead = after;
    },
    shared(step: Publication | ExternalInput, before: Tree, after: Tree): void {
      const revision = 'batchId' in step ? step.publishedRev : step.revision;
      const parent = step.previousRev;
      if (!shared.has(parent) || shared.has(revision) || verifiedReal.has(revision)) {
        invalid(`Shared revision ${revision} cannot follow ${parent} in the version graph.`);
      }
      if (existing) {
        const { kind, id } = originalSource(revision, parent);
        if ('batchId' in step) {
          if ((kind !== 'publication' && kind !== 'handoff') || id !== step.batchId) {
            invalid(`Publication ${step.batchId} does not preserve its original version source.`);
          }
          const physical = verifiedReal.get(realVersionId(baselineTree, step.batchId));
          // Older writebacks can use the published revision as their physical ID.
          const legacy = kind === 'publication' ? verifiedReal.get(realVersionId(baselineTree, step.publishedRev)) ?? physical : undefined;
          const needsReceipts = kind === 'handoff' || legacy?.kind === 'real-writeback' && legacy.id === id;
          if ((kind === 'handoff' && (physical?.kind !== 'handoff' || physical.id !== id)) ||
              (needsReceipts && !step.diskReceipts.length)) {
            invalid(`Publication ${step.batchId} does not preserve its original physical handoff receipts.`);
          }
        } else {
          const physical = step.realRevision === undefined ? undefined : verifiedReal.get(realVersionId(baselineTree, step.realRevision));
          if (kind === 'external') {
            if (id !== revision || physical?.kind !== 'real-scan' || physical.id !== id ||
                step.cutover !== undefined || step.recovery !== undefined || step.writeback !== undefined) {
              invalid(`Shared revision ${revision} does not identify its original physical scan.`);
            }
          } else if (kind === 'partial-recovery') {
            if (id !== step.recovery?.batchId || step.cutover !== undefined || step.writeback !== undefined ||
                (step.realRevision !== undefined && (physical?.kind !== 'partial-recovery' || physical.id !== id))) {
              invalid(`Shared recovery revision ${revision} does not preserve its original physical source.`);
            }
          } else if (kind === 'legacy-cutover') {
            if (id !== revision || step.cutover !== true || step.realRevision !== undefined ||
                step.recovery !== undefined || step.writeback !== undefined) {
              invalid(`Shared revision ${revision} does not preserve its neutral legacy cutover.`);
            }
          } else if (id !== revision || kind !== 'external-input' || step.cutover !== undefined) {
            invalid(`Shared revision ${revision} does not preserve its original version source.`);
          }
          if (step.realRevision !== undefined && !physical) invalid(`Shared revision ${revision} has no original physical input step.`);
        }
      } else insertRevision(db, prepareRevision(baseline, revision, after, { goalId, parent, before, exactOrigins: true, source: 'batchId' in step
        ? { kind: 'publication', id: step.batchId } : { kind: step.cutover ? 'legacy-cutover' : 'external-input', id: revision } }));
      shared.add(revision);
    },
    finish(ordinals: ReadonlyMap<string, number>, real: ReadonlyMap<string, RealInput | undefined>): void {
      function reference(revision: string | undefined, origin: string): void {
        if (revision !== undefined) start(revision, origin);
      }
      function realReference(revision: string | undefined, origin: string): void {
        if (revision !== undefined && !real.has(revision)) invalid(`${origin} refers to missing real revision ${revision}.`);
      }
      function boundary(revision: string, origin: string): number {
        const ordinal = ordinals.get(revision);
        return ordinal ?? invalid(`${origin} refers to non-mainline revision ${revision}.`);
      }
      for (const publication of board.publications ?? []) reference(publication.treeRef, publication.batchId);
      for (const batch of board.sealedBatches ?? []) {
        for (const revision of [batch.previousRev, batch.baseRev, batch.treeRef, batch.sharedRev]) reference(revision, batch.batchId);
        realReference(batch.realRev, batch.batchId);
      }
      for (const writeback of board.worktreeWritebacks ?? []) {
        realReference(writeback.previousRealRev, writeback.id);
        realReference(writeback.realRev, writeback.id);
      }
      if (hasTable.get('workspace_publication_plans')) {
        for (const { payload } of source.query<{ payload: string }, [string]>(
          'SELECT payload FROM workspace_publication_plans WHERE goal_id=?').iterate(goalId)) {
          const plan = JSON.parse(payload) as PublicationPlan;
          for (const revision of [plan.expectedMain, plan.sourceHead, plan.sourceTreeRef, plan.settlementRev,
            plan.recovery?.seal?.previousRev, plan.recovery?.seal?.revision, plan.versionRefs?.shared.revision]) reference(revision, plan.id);
          if (plan.versionRefs && (plan.versionRefs.goalId !== goalId || plan.versionRefs.baselineTree !== baselineTree ||
            plan.versionRefs.rootIdentity !== ws.rootIdentity)) invalid(`Publication ${plan.id} belongs to a different version graph.`);
          realReference(plan.versionRefs?.real.revision, plan.id);
          realReference(plan.realRev, plan.id);
          realReference(plan.writeback?.realRev, plan.id);
          // A terminal abort may retain an unissued candidate ID, not a version.
          const candidate = existing
            ? source.query('SELECT 1 FROM workspace_versions WHERE goal_id=? AND revision=?').get(goalId, plan.treeRef)
            : hasTable.get('workspace_main_revisions') && source.query(`SELECT 1 FROM workspace_main_revisions
              WHERE revision=? AND baseline_tree=? AND working_tree=? AND root_identity=?`)
              .get(plan.treeRef, baselineTree, baseline.workingTree.tree, baseline.rootIdentity);
          if (candidate || plan.state === 'published') reference(plan.treeRef, plan.id);
        }
      }
      for (const table of ['workspace_proof_bindings', 'workspace_proof_checkpoints', 'workspace_publication_recovery_source']) {
        if (!hasTable.get(table)) continue;
        for (const { group_id, payload } of source.query<{ group_id: string; payload: string }, [string]>(
          `SELECT group_id,payload FROM ${table} WHERE goal_id=?`).iterate(goalId)) {
          const point: unknown = JSON.parse(payload);
          if (typeof point !== 'object' || !point || !('head' in point) || typeof point.head !== 'string') {
            invalid(`Group ${group_id} has an invalid retained checkpoint or recovery source binding.`);
          }
          reference(point.head, group_id);
        }
      }
      const expectedReal = ws.realRev ?? baselineTree;
      realReference(expectedReal, 'The real head');
      if (!existing && realHead && !sameImage(installed(realVersionId(baselineTree, expectedReal)), realHead)) {
        invalid(`Migrated real head ${expectedReal} disagrees with its original replay.`);
      }
      const expectedShared = ws.head!;
      boundary(expectedShared, 'The shared head');
      if (!existing && !sameImage(installed(expectedShared), stored(expectedShared))) {
        invalid(`Migrated shared head ${expectedShared} disagrees with its original tree.`);
      }
      for (const group of board.groups ?? []) {
        const groupId = group.groupId;
        for (const revision of [group.head, group.syncedRev, group.source.head, ws.epochDiscards?.[groupId]?.head]) reference(revision, groupId);
        const ledger = readLedger(board, source, groupId);
        if (!ledger) continue;
        const { state } = ledger;
        for (const revision of [state.checkpoint?.head, state.restoreProgress?.head, state.restoreIntent?.prior.head,
          state.restoreIntent?.prior.syncedRev, state.restoreIntent?.prior.realThrough ?? undefined]) reference(revision, groupId);
        if (state.realThrough !== undefined && boundary(group.syncedRev, groupId) > boundary(state.realThrough, groupId)) {
          invalid(`Group ${groupId} has an invalid partial input boundary ${group.syncedRev} → ${state.realThrough}.`);
        }
        if (group.state === 'discarded') continue;
        const recovered = recoveredSourceSeed(board, source, groupId);
        // A restoreCheckpointId may be the previous view's rollback anchor,
        // not a working projection of the currently installed group input.
        const changes = state.checkpoint?.changes ?? recovered?.changes;
        const drafts = fragmentHistory(ledger);
        if (!changes && drafts.length) invalid(`Group ${groupId} has drafts without a durable work projection.`);
        if (changes) {
          const original = stored(group.head);
          const input = existing ? original : installed(group.head);
          if (!existing && !sameImage(input, original)) invalid(`Group ${groupId} has a different installed input after migration.`);
          // Replay is read-only: any composed bytes can be identified without publishing them.
          const objects = { read: (entry: { object: string | null; size: number }) => readObject(entry.object!, entry.size), write: digest };
          const working = overlayTree(baseline.entries, changes, original);
          if (!existing && !sameImage(working, overlayTree(baseline.entries, changes, input))) {
            invalid(`Group ${groupId} has a different durable work tree after migration.`);
          }
          try { proveReplay(input, working, drafts, new Set(), objects); }
          catch (error) { invalid(`Group ${groupId} cannot replay its original drafts: ${String(error)}`); }
        }
      }
    },
  };
}
