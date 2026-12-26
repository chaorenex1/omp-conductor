import type { Database } from 'bun:sqlite';
import { advanceBranch, revisionTree } from './branch-state.ts';
import { checkedCapture, ContributionError, fragmentHistory, ledger, ledgerTransaction, mountedRoot, unfinished,
  type LedgerTransaction,
} from './checkpoints.ts';
import { retireCollaborationDrafts } from './collaboration.ts';
import { contributionObjects, inheritBaselineIdentities, overlayTree, portableDelta, proveReplay, treeDeltas,
  type ContributionObjects, type Fragment, type ReplayProof, type Tree,
} from './contribution-replay.ts';
import { acquireBranchFence } from './contributions.ts';
import { assertFailedDraftRetirement, recordFailedDraftRetirement } from './control.ts';
import type { Ticket } from './model.ts';
import { assertPlanTicketCancellable, cancelPlanTicket, planTicket, refreshPlan } from './plan.ts';
import { WorkspaceError, type Workspace } from './workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from './workspace-store.ts';

interface Request { opKey: string; ticketId: string; version: number; reason: string; attemptId?: string }
interface DraftDisposition { state: 'cancelled' | 'retired'; ticketId: string; version: number; retiredChanges: string[]; checkpointId?: string }
interface SwitchIntent {
  state: 'switching'; checkpointId: string; seq: number; workRev: number; head: string; targetTree: string;
  fence: string; retiredChanges: string[];
}
interface Refused { state: 'blocked'; code: string; reason: string; evidence?: unknown }
type Outcome = DraftDisposition | SwitchIntent | Refused;
interface Receipt { ticketId: string; version: number; reason: string; attemptId?: string; outcome: Outcome }

function assertAttemptJobsSettled(tx: LedgerTransaction, ticket: Ticket, attemptId?: string) {
  const attempts = new Set(attemptId ? [attemptId] : ticket.history.flatMap(item => item.attemptId ?? []));
  if (unfinished(tx).some(call => call.attempt.attemptId && attempts.has(call.attempt.attemptId))) {
    throw new ContributionError('WRITERS_PENDING', 'Verify outstanding native writes before retiring the duty’s drafts.');
  }
}
function authorize(txBoard: LedgerTransaction['board'], request: Request) {
  return request.attemptId ? assertFailedDraftRetirement(txBoard, request.ticketId, request.version, request.attemptId).ticket
    : assertPlanTicketCancellable(txBoard, request.ticketId, request.version);
}
function finish(tx: LedgerTransaction, request: Request, retiredChanges: string[], checkpointId?: string): DraftDisposition {
  const { ticketId, version, reason, attemptId } = request;
  if (attemptId) {
    recordFailedDraftRetirement(tx.board, { ticketId, version, reason, attemptId, opKey: request.opKey, retiredChanges });
    return { state: 'retired', ticketId, version, retiredChanges, checkpointId };
  }
  for (const failure of tx.board.control?.failures ?? []) if (failure.ticketId === ticketId && failure.pendingDrafts?.length && !failure.retirement) {
    recordFailedDraftRetirement(tx.board, { ticketId, version, reason, attemptId: failure.attemptId, opKey: request.opKey,
      retiredChanges: retiredChanges.filter(id => failure.pendingDrafts!.includes(id)) });
  }
  return { state: 'cancelled', ticketId, version: cancelPlanTicket(tx.board, ticketId, version, reason).version, retiredChanges, checkpointId };
}
function initReceipts(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_draft_cancellations (
    goal_id TEXT NOT NULL, op_key TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (goal_id, op_key)
  )`);
}
function saveReceipt(db: Database, goalId: string, request: Request, outcome: Outcome) {
  const payload: Receipt = { ticketId: request.ticketId, version: request.version, reason: request.reason, attemptId: request.attemptId, outcome };
  db.run(`INSERT INTO workspace_draft_cancellations VALUES (?,?,?)
    ON CONFLICT(goal_id,op_key) DO UPDATE SET payload=excluded.payload`, [goalId, request.opKey, JSON.stringify(payload)]);
}
function readReceipt(db: Database, goalId: string, request: Request): DraftDisposition | undefined {
  const row = db.query<{ payload: string }, [string, string]>(`SELECT payload FROM workspace_draft_cancellations
    WHERE goal_id=? AND op_key=?`).get(goalId, request.opKey);
  if (!row) return;
  const receipt = JSON.parse(row.payload) as Receipt;
  if (receipt.ticketId !== request.ticketId || receipt.version !== request.version || receipt.reason !== request.reason ||
      receipt.attemptId !== request.attemptId) {
    throw new ContributionError('OPERATION_KEY_REUSED', 'The draft disposition key already belongs to a different request.');
  }
  const { outcome } = receipt;
  if (outcome.state === 'switching') throw new ContributionError('RECOVERY_REQUIRED',
    'The original retirement may have switched the mounted branch. Keep it fenced until its receipt is verified.', outcome);
  if (outcome.state === 'blocked') throw new ContributionError(outcome.code, outcome.reason, outcome.evidence);
  return outcome;
}

interface DraftRetirement { tree: Tree; pending: Fragment[]; retiredChanges: string[]; treeId: string }
function proveDraftRetirement(base: Tree, work: Tree, drafts: readonly Fragment[], request: Request, objects: ContributionObjects): DraftRetirement {
  const retiredIds = new Set(drafts.flatMap(fragment => ownsDraft(request, fragment) ? [fragment.id] : []));
  const retained = drafts.filter(fragment => !retiredIds.has(fragment.id));
  const dependent = retained.find(fragment => fragment.prerequisites.some(id => retiredIds.has(id)));
  if (dependent) throw new ContributionError('NEEDS_INPUT', `Retained change ${dependent.id} depends on a draft from ${request.ticketId}.`, {
    changeId: dependent.id, author: dependent.member, ticketId: dependent.ticketId,
    required: dependent.prerequisites.filter(id => retiredIds.has(id)),
  });
  if (drafts.some(fragment => fragment.status === 'unknown')) {
    throw new ContributionError('AUDIT_UNKNOWN', 'Unknown draft authorship prevents selecting a safe cancellation.');
  }
  let proof: ReplayProof;
  try { proof = proveReplay(base, work, drafts, new Set(retained.map(fragment => fragment.id)), objects, { retainSelected: true }); }
  catch (error) {
    if (error instanceof Error && error.message.startsWith('NEEDS_INPUT:')) {
      throw new ContributionError('NEEDS_INPUT', error.message, { retiredChanges: [...retiredIds] });
    }
    throw error;
  }
  const pending = retained.map((fragment, index) => ({ ...fragment, files: proof.selected![index]!.files }));
  const tree = overlayTree([...base.values()], proof.changes, base);
  inheritBaselineIdentities(tree, tree, work);
  return { tree, pending, retiredChanges: [...retiredIds], treeId: proof.candidateTree };
}

function ownsDraft(request: Request, fragment: Fragment) {
  return fragment.ticketId === request.ticketId && (request.attemptId === undefined || fragment.attemptId === request.attemptId);
}

/** Cancellation retires only the named ticket's drafts after proving retained authors' work. */
export function cancelTicketWithDrafts(store: WorkspaceStore, workspace: Workspace | undefined, lease: WorkspaceLease,
  { opKey, ticketId, version, reason }: Omit<Request, 'attemptId'>, signal?: AbortSignal) {
  return retireDrafts(store, workspace, lease, { opKey, ticketId, version, reason }, signal);
}

/** Explicitly retire a verified failed attempt's drafts without cancelling its repair ticket. */
export function retireFailedAttemptDrafts(store: WorkspaceStore, workspace: Workspace | undefined, lease: WorkspaceLease,
  input: Request & { attemptId: string }, signal?: AbortSignal) {
  if (!input.attemptId.trim()) throw new ContributionError('INVALID_CANCELLATION', 'Name the verified failed attempt to retire.');
  return retireDrafts(store, workspace, lease, input, signal);
}

async function retireDrafts(store: WorkspaceStore, workspace: Workspace | undefined, lease: WorkspaceLease,
  input: Request, signal?: AbortSignal): Promise<DraftDisposition> {
  const request = { ...input, reason: input.reason.trim() };
  const { opKey, ticketId, reason } = request;
  if (!opKey.trim() || !reason) throw new ContributionError('INVALID_CANCELLATION', 'Draft retirement requires an operation key and reason.');
  signal?.throwIfAborted();
  const initial = store.mutate((board, db) => {
    if (board.workspace?.phase !== 'P1') throw new ContributionError('STALE_WORKSPACE', 'Fenced draft retirement requires P1.');
    initReceipts(db);
    const receipt = readReceipt(db, lease.goalId, request);
    if (receipt) return receipt;
    const ticket = authorize(board, request);
    const tx = ledgerTransaction(board, db, ticket.groupId!);
    assertAttemptJobsSettled(tx, ticket, request.attemptId);
    if (fragmentHistory(tx).some(fragment => ownsDraft(request, fragment))) return { groupId: tx.key.groupId };
    const result = finish(tx, request, []);
    saveReceipt(db, lease.goalId, request, result);
    return result;
  }, lease);
  if ('state' in initial) return initial;
  if (!workspace?.switchView) throw new ContributionError('STALE_WORKSPACE', 'Restore the branch in the managed provider before retiring its drafts.');
  const { groupId } = initial;
  const baseline = store.baseline();
  const fence = await acquireBranchFence(store, workspace, groupId, { lease, signal });
  let keepFence = false;
  try {
    const previous = fence.checkpoint;
    if (!previous) throw new ContributionError('STALE_WORKSPACE', 'No current confirmed branch checkpoint is mounted.');
    const prepared = ledger(store, groupId, tx => {
      const receipt = readReceipt(tx.db, lease.goalId, request);
      if (receipt) return { receipt };
      const ticket = authorize(tx.board, request);
      if (tx.board.paused || tx.group.state === 'paused' || tx.board.publicationPending || tx.state.fence?.token !== fence.token ||
        tx.group.head !== fence.head || tx.group.workRev !== fence.workRev) {
        throw new ContributionError('BUSY', 'The branch cannot change at this safe point. Resume or reconcile before retrying.');
      }
      const root = mountedRoot(tx);
      const base = revisionTree(tx.db, baseline, fence.head);
      const work = overlayTree(baseline.entries, previous.changes, base);
      let proof: DraftRetirement;
      try { proof = proveDraftRetirement(base, work, fragmentHistory(tx), request, contributionObjects(baseline.root)); }
      catch (error) {
        if (!(error instanceof ContributionError) || error.code !== 'NEEDS_INPUT') throw error;
        saveReceipt(tx.db, lease.goalId, request, { state: 'blocked', code: error.code, reason: error.message, evidence: error.evidence });
        return { refusal: error };
      }
      const changes = portableDelta(overlayTree(baseline.entries, []), proof.tree);
      const intent: SwitchIntent = { state: 'switching', fence: fence.token, checkpointId: previous.id, seq: previous.seq,
        workRev: fence.workRev, head: fence.head, targetTree: proof.treeId, retiredChanges: proof.retiredChanges };
      signal?.throwIfAborted();
      ticket.pendingCancellation = opKey;
      refreshPlan(tx.board);
      saveReceipt(tx.db, lease.goalId, request, intent);
      return { root, changes, proof, base, intent, sameView: !treeDeltas(work, proof.tree).length };
    }, lease);
    if ('receipt' in prepared) return prepared.receipt!;
    if ('refusal' in prepared) throw prepared.refusal;
    const { root, changes, proof, base, intent } = prepared;
    keepFence = true;
    let point = previous;
    if (!prepared.sameView) {
      const issued = await workspace.switchView(groupId, root.generation, previous.seq, changes).catch(error => {
        if (!(error instanceof WorkspaceError) || !['STALE', 'STALE_GENERATION', 'WRITERS_PENDING'].includes(error.code)) {
          throw new ContributionError('RECOVERY_REQUIRED', 'The original retirement switch may have executed; verify the mounted branch before releasing it.', intent);
        }
        ledger(store, groupId, tx => {
          const ticket = planTicket(tx.board, ticketId);
          if (tx.state.fence?.token !== fence.token || ticket.pendingCancellation !== opKey) throw error;
          delete ticket.pendingCancellation;
          refreshPlan(tx.board);
          saveReceipt(tx.db, lease.goalId, request, { state: 'blocked', code: error.code, reason: error.message });
        }, lease);
        keepFence = false;
        throw error;
      });
      const captured = await checkedCapture(workspace, groupId, lease.runEpoch, { ...root, seq: issued.seq }, false)
        .catch(() => { throw new ContributionError('RECOVERY_REQUIRED', 'The issued retirement checkpoint could not be verified.', intent); });
      if (captured.seq !== previous.seq + 1 || captured.id !== issued.id ||
          treeDeltas(proof.tree, overlayTree(baseline.entries, captured.changes, base), captured.changes).length) {
        throw new ContributionError('RECOVERY_REQUIRED', 'The installed branch does not match the verified retained drafts.', intent);
      }
      point = { ...previous, ...captured };
    }
    const result = ledger(store, groupId, tx => {
      const ticket = planTicket(tx.board, ticketId);
      if (ticket.pendingCancellation !== opKey || tx.state.fence?.token !== fence.token || tx.group.head !== fence.head || tx.group.workRev !== fence.workRev) {
        throw new ContributionError('RECOVERY_REQUIRED', 'The verified switch no longer owns its durable retirement intent.', intent);
      }
      delete ticket.pendingCancellation;
      advanceBranch(tx, fence.head, point, proof.pending, []);
      const receipt = finish(tx, request, proof.retiredChanges, point.id);
      retireCollaborationDrafts(tx.board, tx.db, { groupId, changeIds: proof.retiredChanges,
        key: `retire:${opKey}`, targetRev: fence.head, summary: `Draft changes from duty ${ticketId} were retired; re-read affected branch inputs.` });
      saveReceipt(tx.db, lease.goalId, request, receipt);
      return receipt;
    }, lease);
    keepFence = false;
    return result;
  } finally {
    fence.release(keepFence);
  }
}
