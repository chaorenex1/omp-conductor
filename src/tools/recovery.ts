import guidance from '../../prompts/guidance.json';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { Database } from 'bun:sqlite';
import { captureLegacyBaseline } from '../baseline/baseline-capture.ts';
import { preparationOwnerState, projectPreparations } from '../host/preparations.ts';
import type { Board } from '../planning/model.ts';
import type { SharedAssignment } from '../planning/plan.ts';
import { ContributionError, readLedger, type LedgerTransaction } from '../workspace/checkpoints.ts';
import { archivedGoals, exportDelivery, legacyGoalHistory } from '../delivery/delivery-archive.ts';
import { epochRecoveryStatus, initializationReceiptDigest, publicRecoveryStatus, reconcileEpoch,
  type EpochRecoveryStatus } from '../storage/epoch-recovery.ts';
import { prompt } from '../resources/prompts.ts';
import { clean } from '../ui/text.ts';
import { reconcilePublication, type PublicationRecoveryResult } from '../publication/publication-recovery.ts';
import { controlGoal, currentGoalFormat } from '../storage/control-db.ts';
import { collectWorkspaceObjects, reclaimWorkspaceCheckpoints, workspaceControlSpace } from '../storage/workspace-collection.ts';
import { previewWorkspaceCleanup, removeWorkspaces, type CleanupSelection } from '../storage/workspace-management.ts';
import { listTeams, teamByName, teamNameOf, type WorkspaceStore } from '../storage/workspace-store.ts';
import { reconcileTeamDelivery } from '../publication/team-delivery.ts';
import { response } from './response.ts';

type Decision = { kind: 'abort' | 'discard'; digest: string };

const localEvidencePath = '.omp/conductor/state.db';
const recoveryQuery = { action: 'recovery' } as const;

export function mainStartup(board?: Board, starting = false, diagnostics = false) {
  const ws = board?.workspace;
  const retained = !!(ws?.coordinator || ws?.provider || ws?.recovery || board?.publicationPending || board?.teamDeliveryPending || board?.delivery?.state === 'pending');
  const teamName = board && teamNameOf(board);
  return {
    state: 'main_unbound',
    stage: starting ? 'awaiting_coordinator_binding'
      : !ws || board?.closed && !retained ? 'awaiting_goal_launch' : 'awaiting_authorized_resume',
    runEpoch: ws?.runEpoch,
    recoveryQuery: teamName ? { ...recoveryQuery, teamName } : undefined,
    teamName,
    ...(diagnostics && ws && {
      evidence: { path: localEvidencePath, runEpoch: ws.runEpoch },
      lastProgressAt: null,
      blocker: retained ? { category: 'OWNER_RETAINED', reason: 'An owner or recovery protection remains recorded; liveness is not established by this view.' } : null,
    }),
    nextStep: starting ? 'Wait for the original native coordinator task to claim this team; do not launch it again.'
      : retained ? 'Inspect recovery for this team before trying to resume it. Do not take over an active team.'
      : !ws || board?.closed ? 'Start a new team with native task. Omit the coordinator name or choose an unused name.'
      : teamName ? `If recovery status is clear and the user wants to resume, use coordinator name ${quoteScope(teamName)} in native task.`
      : 'This historical team has no verified coordinator short name. Inspect its original recovery evidence before attempting to resume.',
  };
}

export function diagnosticReportState(available: boolean) {
  return { available, sent: false, message: available
    ? 'No report was sent by this query.'
    : 'report_issue is unavailable in this session. No report was sent.' };
}

export function localDiagnostics(board: Board, db: Database, available: boolean, groupId?: string, attempt?: SharedAssignment, recordedOnly = false) {
  const ws = board.workspace!;
  const evidence = { path: localEvidencePath, goalId: ws.goalId, runEpoch: ws.runEpoch };
  const owner = recordedOnly ? 'unknown' : preparationOwnerState(board);
  const scope = attempt ? 'attempt' : groupId ? 'group' : 'goal';
  const inspect = 'Recheck board_query({action:"diagnostics"}) when the recorded state changes.';
  const askMain = 'Ask Main to check board_query({action:"recovery"}); do not clear the protection or retry blindly.';
  const jobs = projectPreparations(board, owner, row => !board.closed && row.goalId === ws.goalId && row.runEpoch === ws.runEpoch &&
    row.phase !== 'settled' && (!groupId || row.group === groupId) && (!attempt || row.attemptId === attempt.attemptId));
  const groups = (board.groups ?? []).filter(group => !groupId || group.groupId === groupId).map(group => {
    const { groupId, mountGeneration, checkpointId, state, syncedRev, head } = group;
    let ledger: LedgerTransaction | undefined;
    let failure: { category: string; reason: string } | undefined;
    try { ledger = readLedger(board, db, groupId); }
    catch (error) {
      if (!(error instanceof ContributionError || error instanceof SyntaxError)) throw error;
      failure = { category: 'CHECKPOINT_UNVERIFIED', reason: 'The persisted checkpoint or operation ledger could not be verified.' };
    }
    const fence = ledger?.state.fence;
    const saved = ledger?.state.restoreProgress;
    const progress = saved?.epoch === ws.runEpoch ? saved : undefined;
    const restoring = progress && fence?.kind === 'restore' && fence.epoch === ws.runEpoch && progress.generation === fence.generation
      ? progress : undefined;
    const pending = !board.closed && state !== 'discarded' && !!ws.head && (syncedRev !== ws.head || head !== ws.head);
    const blocker = failure ?? (restoring?.failure ? { category: restoring.failure.code,
      reason: restoring.failure.effect === 'unknown' ? 'The native restore effect is unknown.' : 'Restore stopped before a native effect was issued.' }
      : ledger?.state.issue ? { category: 'UNATTRIBUTED_DRAFT', reason: 'Unattributed draft changes are retained.' }
      : fence && !restoring ? { category: 'RETAINED_RESERVATION', reason: `A ${fence.kind} reservation from run ${fence.epoch} is retained.` }
      : null);
    return { groupId, mountGeneration, checkpointId: ledger?.state.checkpoint?.id ?? checkpointId,
      stage: board.closed || state === 'discarded' ? 'inactive' : restoring ? restoring.phase
        : blocker ? 'protected' : pending ? 'sync_pending' : checkpointId ? 'checkpoint_recorded' : 'no_checkpoint_recorded',
      lastProgressAt: progress?.lastProgressAt ?? null,
      progress: progress && { generation: progress.generation, phase: progress.phase, verifiedObjects: progress.verifiedObjects,
        verifiedPaths: progress.verifiedPaths, verifiedObjectBytes: progress.verifiedObjectBytes, verifiedPathBytes: progress.verifiedPathBytes },
      blocker, nextStep: blocker ? askMain : restoring || pending ? inspect : 'Use the recorded checkpoint and execution evidence; no native status was sampled here.',
    };
  });
  const activeCleanup = ws.cleanupProgress?.goalId === ws.goalId && ws.cleanupProgress.runEpoch === ws.runEpoch &&
    (ws.coordinator ? ws.cleanupProgress.coordinatorSession === ws.coordinator.session : ws.cleanupProgress.completed.includes('released'));
  const scan = ws.realScanProgress;
  const realScan = !attempt && !groupId && scan?.goalId === ws.goalId && scan.runEpoch === ws.runEpoch && scan.session === ws.coordinator?.session
    ? { stage: scan.stage, files: scan.files, bytes: scan.bytes, batches: scan.batches, errors: scan.errors, updatedAt: scan.updatedAt } : undefined;
  const cleanup = !attempt && !groupId && activeCleanup ? ws.cleanupProgress : undefined;
  const prep = jobs.items.at(-1);
  const group = scope !== 'goal' ? groups[0] : groups.find(item => item.blocker);
  const groupWork = group?.progress || group?.blocker ? group : undefined;
  const jobBlocker = jobs.blockers.at(-1);
  const blocker = cleanup?.blockers[0] ? { category: 'CLEANUP', reason: cleanup.blockers[0].reason }
    : ws.recovery ? { category: 'RECOVERY_REQUIRED', reason: 'Epoch recovery protection is retained.' }
    : jobBlocker ? { category: jobBlocker.needsVerification ? 'JOB_UNVERIFIED' : jobBlocker.blocker?.kind ?? 'PREPARATION',
      reason: jobBlocker.blocker?.reason ?? 'Native job and resource settlement need verification.' }
    : group?.blocker ?? null;
  const nextStep = cleanup?.blockers[0]?.next ?? (ws.recovery ? askMain : jobBlocker?.next ?? groupWork?.nextStep ?? prep?.next ?? group?.nextStep ??
    (board.closed ? 'Inspect the recorded read-only evidence for this archived goal.'
      : owner === 'stopped' || owner === 'unknown' ? askMain : inspect));
  return {
    state: 'local_diagnostics', scope, runEpoch: ws.runEpoch, mountGeneration: group?.mountGeneration,
    stage: cleanup?.stage ?? (ws.recovery ? 'epoch_recovery' : groupWork?.stage ?? prep?.stage ?? group?.stage ??
      (board.closed ? 'archived' : !ws.baselineId && realScan ? realScan.stage : owner === 'none' ? 'coordinator_unassigned' : 'owner_recorded')),
    lastProgressAt: cleanup?.updatedAt ?? groupWork?.lastProgressAt ?? prep?.progressAt ?? realScan?.updatedAt ?? null,
    owner, blocker, nextStep, evidence, reportIssue: diagnosticReportState(available), groups,
    ...(recordedOnly && { liveJobEvidence: 'unverified' as const }),
    jobs: jobs.items.map(job => ({ id: job.id, groupId: job.group, stage: job.stage, phase: job.phase,
      native: job.native && { id: job.native.id, generation: job.native.generation, status: job.native.status },
      lastProgressAt: job.progressAt, waitMs: job.waitMs, blocker: job.blocker, nextStep: job.next })),
    realScan,
    cleanup: cleanup && { stage: cleanup.stage, updatedAt: cleanup.updatedAt, completed: cleanup.completed, blockers: cleanup.blockers },
  };
}

/** Run only under the old, stopped epoch. No replacement producer is admitted by this path. */
export async function reconcileWorkspace(store: WorkspaceStore, decision?: Decision) {
  const board = store.view();
  if (!board.workspace) throw new Error('No workspace to reconcile.');
  const resolved = await reconcileEpoch(store, async lease => {
    const current = store.view();
    if (current.closed) return { state: 'archived' };
    if (decision?.kind === 'abort' && !current.publicationPending) throw new Error('No unresolved publication to terminate.');
    const intent = store.pendingInitialization({ goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session });
    if (intent) {
      const digest = initializationReceiptDigest(intent);
      if (!digest) throw new Error('Missing exact initialization approval.');
      // Inspect and capture only sealed on-disk proof; do not start Git initialization.
      const baseline = await captureLegacyBaseline(store, lease, digest, intent);
      if (baseline.state === 'no-journal') {
        store.abortInitialization(intent, { reason: 'Stopped before Git initialization issued any effect.' });
        return { state: 'aborted', initialization: digest };
      }
      if (baseline.state === 'unsealed') {
        const format = store.read((_board, db) => controlGoal(db, lease.goalId)!.format);
        throw new ContributionError('RECOVERY_REQUIRED', `Git initialization ${digest} has an unsettled on-disk journal. Inspect its original format ${format} and approval; this command will not issue Git effects.`);
      }
      if (baseline.state !== 'prepared') throw new Error('Sealed Git initialization did not produce a baseline.');
      return { state: 'prepared', initialization: baseline.initialization };
    }
    if (current.teamDeliveryPending && current.teamDeliveryPending.state !== 'resume') {
      return await reconcileTeamDelivery(store, lease) ??
        { state: 'recovery_required', reason: 'The original team delivery journal could not be verified.' };
    }
    if (current.workspace!.baselineId) return reconcilePublication(store, lease, decision?.kind === 'abort' ? decision.digest : undefined);
    return { state: 'clear' };
  }, decision?.kind === 'discard' ? decision.digest : undefined);
  const original = board.workspace.coordinatorLaunch;
  if (!decision && !board.workspace.coordinator && original?.runEpoch === board.workspace.runEpoch &&
      original.phase !== 'settled' && resolved && typeof resolved === 'object' && 'state' in resolved && resolved.state === 'not_needed') {
    const current = store.view(), ws = current.workspace;
    const status = epochRecoveryStatus(store);
    // A retired coordinator lease already proves provider/attempt cleanup. Settle only
    // the exact launch bookkeeping of a positively stopped original controller.
    if (ws?.goalId === board.workspace.goalId && ws.runEpoch === original.runEpoch &&
        !ws.coordinator && !ws.provider && !ws.recovery && status?.orphanedLaunch?.id === original.id &&
        status.orphanedLaunch.state === 'stopped' && !status.blockers.length && !status.restorationBlockers.length &&
        current.hostMainSid && current.hostMainSid === board.hostMainSid) {
      store.settleCoordinatorLaunch(current.hostMainSid, original.id, original.runEpoch, 'Original controller stopped after releasing the team.');
      const launch = store.view().workspace?.coordinatorLaunch;
      if (launch?.id === original.id && launch.phase === 'settled') return { state: 'launch_settled', epoch: epochRecoveryStatus(store) };
    }
  }
  return resolved;
}

function quoteScope(value: string) {
  // Show the exact path/ID, including embedded spaces, without terminal control
  // sequences, line breaks, or characters that can reorder the confirmation.
  return JSON.stringify(value).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function recoverySummary(status: EpochRecoveryStatus | undefined, board: Board, showDiscardProposal = false) {
  const report = publicRecoveryStatus(status);
  if (report.goalId === undefined) return `尚无已记录的目标。${report.nextStep}`;
  const { branches, cleanup, delivery, initialization, publication, teamDelivery, orphanedLaunch, realScan } = report;
  const teamName = teamNameOf(board);
  return [
    `${teamName ? `Team ${quoteScope(teamName)}` : 'Historical team without a verified short name'} · workspace ${quoteScope(report.goalId)}`,
    `格式 ${report.format} · 第 ${report.runEpoch} 轮 · ${report.state} · ${branches.length} 组 · ${report.activeAttempts} 个活动尝试`,
    `所有者：协调者 ${report.owner.state} · Provider ${report.providerOwner.state}${report.providerOwner.retained ? ` (${report.providerOwner.retained})` : ''} · 恢复 ${report.recoveryOwner.state} · 采样 ${new Date(report.sampledAt).toISOString()}`,
    orphanedLaunch && `Unsettled native coordinator launch: original controller ${orphanedLaunch.state}.`,
    report.state === 'ready_to_resume' &&
      `${teamName ? `Resume with coordinator name ${quoteScope(teamName)} in native task.` : 'Inspect the original team evidence; no coordinator short name is verified.'}${report.format < currentGoalFormat ? ' The next coordinator will upgrade the old data.' : ''}`,
    report.state === 'closed' && '目标已关闭，无需恢复。',
    ...[...report.blockers, ...report.restorationBlockers].map(reason => `阻塞：${clean(reason)}`),
    ...branches.flatMap(({ groupId, generation, viewEpoch, phase, confirmed, checkpointId, pending, lastRestore, native,
      lastProgressAt, protection, settlement, requiresDiscardReview, resources, nextStep }) => [
      `${clean(groupId)}：${phase} · 挂载代数 ${generation}${viewEpoch === undefined ? '' : `（第 ${viewEpoch} 轮）`}${lastRestore ? ` · 上次恢复 ${lastRestore.phase}（第 ${lastRestore.epoch} 轮 / 代数 ${lastRestore.generation}）` : ''}`,
      `  SQLite 确认：${confirmed ? `${clean(confirmed.id)} #${confirmed.seq}` : '未知'}${!confirmed && checkpointId ? ` · 恢复源 ${clean(checkpointId)}` : ''}`,
      pending && `  恢复：第 ${pending.epoch} 轮 / 代数 ${pending.generation}${pending.previous ? ` · 起点 ${clean(pending.previous.id)} #${pending.previous.seq}` : ''}${pending.opened ? ` · 已观察打开${pending.opened.seq === undefined ? '' : ` #${pending.opened.seq}`}` : ''}`,
      pending?.candidate && `  待确认检查点：${clean(pending.candidate.id)} #${pending.candidate.seq}`,
      pending?.installed && `  已观察安装：${clean(pending.installed.id)} #${pending.installed.seq}`,
      pending && (pending.verifiedObjects !== undefined || pending.verifiedPaths !== undefined) &&
        `  已核验：对象 ${pending.verifiedObjects ?? '未知'} · 路径 ${pending.verifiedPaths ?? '未知'}`,
      lastRestore?.failure && `  上次恢复结果：${lastRestore.failure.reason}`,
      lastRestore?.settled === 'unchanged' && '  上次恢复结果：已核实无原生变化',
      pending?.pendingSync && '  待同步',
      lastRestore?.pendingSync && '  上次确认时待同步',
      `  原生尾部：${native.state}${native.tail ? ` · ${clean(native.tail.id)} #${native.tail.seq} / 代数 ${native.tail.generation}${native.tail.dirty ? ' · 有未确认变化' : ''}` : ''}`,
      `  本轮最近进展：${lastProgressAt === null ? '未知' : new Date(lastProgressAt).toISOString()} · 恢复等待者：${resources.restoreWaiters ?? '未知'} · 操作未结 ${resources.unsettledOperations} · 写预留等待 ${resources.waitingWriteReservations} / 持有 ${resources.heldWriteReservations}`,
      settlement && `  停止后的候选证据：${settlement}（尚未确认）`,
      requiresDiscardReview && '  需明确核对本组未确认尾部的丢弃范围',
      ...protection.map(reason => `  保护：${clean(reason)}`),
      `  下一步：${clean(nextStep)}`,
    ]),
    ...(status?.discardScopes.flatMap(({ groupId, head, workRev, paths, unknown, operations }) => [
      `丢弃范围：${quoteScope(groupId)} · 共享版本 ${quoteScope(head)} · 工作版本 ${workRev}`,
      `  已记录路径：${paths.length ? paths.map(quoteScope).join(', ') : '无'}`,
      unknown && '  完整路径范围未知（unknown）；不能将上面的路径当作全部影响范围。',
      ...operations.map(op => `  操作 ${quoteScope(op.callId)}${op.attemptId ? ` / ${quoteScope(op.attemptId)}` : ''} · ${clean(op.phase)} · ${op.paths === null ? '路径范围未知（unknown）' : op.paths.length ? op.paths.map(quoteScope).join(', ') : '无记录路径'}`),
    ]) ?? []),
    cleanup && `清理：${cleanup.stage} · ${new Date(cleanup.updatedAt).toISOString()}${cleanup.completed.length ? ` · 已确认 ${cleanup.completed.join(', ')}` : ''}`,
    ...(cleanup?.blockers.map(({ resource, reason, next }) => `清理阻塞：${clean(resource)} · ${clean(reason)} · ${clean(next)}`) ?? []),
    realScan && `工作树扫描：${clean(realScan.stage)} · 已采样路径 ${realScan.files} / ${realScan.bytes} 字节 · 批次 ${realScan.batches} · 错误 ${realScan.errors} · 监听水位 ${realScan.watermark} · ${new Date(realScan.updatedAt).toISOString()}`,
    initialization && `初始化：${initialization.state}`,
    publication && `工作树批次：${publication.state}`,
    teamDelivery && `Team delivery ${clean(teamDelivery.id)}: ${teamDelivery.state}${teamDelivery.state === 'resume' ? ' (retry the original delivery key explicitly)' : ''}`,
    delivery && (delivery.state === 'not_committed' ? 'Git：未提交' : `历史 Git 交付：${delivery.state}${delivery.stage ? ` · ${clean(delivery.stage)}` : ''}`),
    report.state !== 'ready_to_resume' && `下一步：${report.nextStep}`,
    report.state === 'ready_to_reconcile' && teamName && `To settle this workspace: /reconcile recover ${teamName}`,
    showDiscardProposal && status?.discardApproval && `仅在核对上述标记分组并决定放弃未确认尾部后：/reconcile discard ${status.discardApproval} ${teamName ?? ''}`.trimEnd(),
  ].filter(Boolean).join('\n');
}

function recoveryOutcome(value: unknown, board: Board) {
  const { state, runEpoch, result, epoch } = value as {
    state: string; runEpoch?: number; epoch?: EpochRecoveryStatus;
    result?: { state?: string; reason?: string; batchId?: string; approval?: string; commit?: string; opKey?: string; remaining?: string[] };
  };
  return [
    state !== 'not_needed' && `恢复：${state}${runEpoch ? ` · 第 ${runEpoch} 轮` : ''}`,
    result && [result.state, result.batchId, result.commit, result.reason && clean(result.reason)].filter(Boolean).join(' · '),
    result?.opKey && `Original delivery key: ${quoteScope(result.opKey)}; retry explicitly only after recovery permits it.`,
    result?.remaining?.length && `Remaining delivery paths: ${result.remaining.map(quoteScope).join(', ')}`,
    result?.approval && `终止批次前需核对范围：/reconcile abort ${result.approval} ${teamNameOf(board) ?? ''}`.trimEnd(),
    epoch && recoverySummary(epoch, board),
  ].filter(Boolean).join('\n');
}

function workspaceSelection(cwd: string, input: string): CleanupSelection {
  if (input === 'clean --closed') return { closed: true };
  const time = /^clean --before (\S+)$/.exec(input)?.[1];
  const date = time && /^(\d{4})-(\d\d)-(\d\d)(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.exec(time);
  if (date) {
    const year = Number(date[1]), month = Number(date[2]), day = Number(date[3]);
    const before = Date.parse(time!);
    if (year > 99 && month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate() &&
        Number.isFinite(before)) return { before };
  }
  const name = /^clean ([^\s-]\S*)$/.exec(input)?.[1];
  if (name) return { id: teamByName(listTeams(cwd), name).workspace!.goalId };
  throw new Error('Usage: /workspace [list|clean <team-name>|clean --closed|clean --before <ISO timestamp>|reclaim]');
}

function workspaceCollectionResult(cwd: string, before = workspaceControlSpace(cwd)) {
  const checkpoints = reclaimWorkspaceCheckpoints(cwd);
  const lines = checkpoints.pending.map(item => `${quoteScope(item.id)}: reclamation pending — ${clean(item.reason)}`);
  let released = checkpoints.released, deferred = checkpoints.pending.length > 0;
  if (checkpoints.released) lines.push(`Native checkpoint storage released: ${checkpoints.released} bytes.`);
  if (before.hasCatalogue) try {
    const preview = collectWorkspaceObjects(cwd);
    const result = collectWorkspaceObjects(cwd, preview.approval);
    released += result.releasedFileBytes.total;
    const { delta, git } = result.byKind;
    lines.push(`Collected ${result.collected} objects (${result.bytes} stored payload bytes, including ${delta.candidates} delta descriptors / ${delta.bytes} bytes; ` +
      `${git.candidates} Git-only records, no Git blob bytes), ${result.merklePages.candidates} Merkle pages (${result.merklePages.bytes} logical bytes), ` +
      `and ${result.inputDeltaSets.candidates} input delta sets (${result.inputDeltaSets.bytes} logical bytes).`,
      `Object SQLite space reusable: ${result.reusableBytes} bytes; measured catalogue/WAL/loose file reduction: ${result.releasedFileBytes.total} bytes.`);
    if (delta.candidates || preview.recovering) {
      deferred = true;
      lines.push('Repeat /workspace reclaim to check for newly unreferenced sources, fragments and private Git refs.');
    } else if (Math.max(result.collected, result.merklePages.candidates, result.inputDeltaSets.candidates) >= 128) {
      deferred = true;
      lines.push('More unreferenced data may remain; repeat /workspace reclaim or /collect-team.');
    }
  } catch (error) {
    deferred = true;
    lines.push(`Shared object reclamation pending: ${clean(error instanceof Error ? error.message : String(error))} Use /workspace reclaim after settling the protection.`);
  }
  const after = workspaceControlSpace(cwd);
  const controlReleased = before.databaseBytes + before.walBytes - after.databaseBytes - after.walBytes;
  lines.push(`Control SQLite space reusable: ${after.reusableBytes} bytes; measured control database and WAL reduction: ${controlReleased} bytes.`,
    `Measured total storage size reduction: ${released + controlReleased} bytes (negative means growth).`);
  return { lines, deferred };
}

export function registerRecoveryCommands(pi: ExtensionAPI, main: (ctx: ExtensionContext, teamId?: string) => WorkspaceStore,
  retryUnmount?: (ctx: ExtensionContext, teamId: string) => Promise<boolean>) {
  const proposals = new Map<string, PublicationRecoveryResult>();

  async function recover(ctx: ExtensionContext, store: WorkspaceStore, teamId: string, decision?: Decision, signal?: AbortSignal) {
    const board = store.view();
    if (board.workspace?.goalId !== teamId) throw new Error('The selected workspace changed.');
    const epoch = board.workspace.runEpoch;
    if (decision) {
      const { kind, digest } = decision;
      const status = kind === 'discard' ? epochRecoveryStatus(store) : undefined;
      const proposal = proposals.get(teamId);
      if (kind === 'abort' ? proposal?.approval !== digest || proposal.batchId !== board.publicationPending?.batchId :
          status?.discardApproval !== digest) throw new ContributionError('RECOVERY_REQUIRED', guidance.inspectScope);
      const title = kind === 'abort' ? guidance.terminateBatch : guidance.discardTail;
      const scope = kind === 'abort' ? JSON.stringify(proposal, null, 2) : recoverySummary(status, board);
      if (!ctx.hasUI || await ctx.ui.confirm(title, `${digest}\n${scope}`) !== true) return;
    }
    signal?.throwIfAborted();
    if (main(ctx, teamId) !== store || store.view().workspace?.runEpoch !== epoch) {
      throw new Error('The workspace changed while awaiting confirmation.');
    }
    if (!decision && retryUnmount && await retryUnmount(ctx, teamId)) return { state: 'released', epoch: epochRecoveryStatus(store) };
    const result = await reconcileWorkspace(store, decision);
    const resolved = 'result' in result ? result.result : undefined;
    if (resolved?.state === 'approval_required' && 'approval' in resolved) proposals.set(teamId, resolved);
    else proposals.delete(teamId);
    return result;
  }
  pi.registerCommand('workspace', {
    description: 'List team workspaces, preview or confirm cleanup, and reclaim unreferenced storage',
    async handler(args, ctx) {
      try {
        main(ctx);
        const command = args.trim();
        if (command === 'reclaim') {
          const notice = 'Retry approved cleanup of native checkpoints and private Git refs, and sweep unreferenced project storage. This does not remove any team workspace.';
          ctx.ui.notify(notice, 'info');
          if (!ctx.hasUI || await ctx.ui.confirm('Reclaim unreferenced workspace storage?', notice) !== true) return;
          ctx.ui.notify(workspaceCollectionResult(ctx.cwd).lines.join('\n'), 'info');
          return;
        }
        const listing = !command || command === 'list';
        const preview = previewWorkspaceCleanup(ctx.cwd, listing ? undefined : workspaceSelection(ctx.cwd, command));
        const views = preview.workspaces.map(item => [
          `${item.name ? `team ${quoteScope(item.name)}` : 'historical team without a verified short name'} · ${quoteScope(item.id)} · ${item.state} · ${
            item.updatedAt === undefined ? 'last activity unknown' : new Date(item.updatedAt).toISOString()} · ${clean(item.goal)}`,
          `  Referenced disk data: ${item.privateBytes} private + ${item.sharedBytes} shared payload bytes; ${item.checkpointBytes} native checkpoint bytes included.`,
          item.deltaTargetBytes && `  ${item.deltaTargetBytes} logical delta bytes use ${item.descriptorBytes} descriptor bytes and ${item.fragmentBytes} unique fragment bytes plus their bases.`,
          item.gitBytes && `  Git owns ${item.gitBytes} source bytes, excluded from reclaim estimates.`,
          ...item.losses.map(loss => `  Undelivered: ${clean(loss)}`),
          ...item.blockers.map(reason => `  Skipped: ${clean(reason)}`),
          !listing && `  Recovery removed: ${item.branches.length ? item.branches.map(branch =>
            `${quoteScope(branch.id)} @ ${quoteScope(branch.revision)}${branch.checkpoint ? ` checkpoint ${quoteScope(branch.checkpoint)}` : ''}`).join(', ')
            : 'no saved mainline or branches'}. Archived reports and delivery receipts are kept. Project files, HEAD, user branches and the Git index are unchanged; private Git refs used to keep the team’s baseline available may be released.`,
        ].filter(Boolean).join('\n'));
        if (preview.pendingCheckpoints.length) views.push(`Reclamation pending for ${preview.pendingCheckpoints.map(quoteScope).join(', ')}; use /workspace reclaim.`);
        if (!preview.workspaces.length) { ctx.ui.notify(['No matching team workspace.', ...views].join('\n'), 'info'); return; }
        const scope = [...views, !listing && `Estimated releasable storage: ${preview.estimatedBytes} logical bytes across this selection; shared objects are counted once.`,
          !listing && 'Object reclamation is separate and only runs when safe; reusable SQLite pages are not freed file bytes.'].filter(Boolean).join('\n');
        ctx.ui.notify(scope, 'info');
        if (listing || !ctx.hasUI || !preview.approvals.size || await ctx.ui.confirm('Clean selected workspaces?', scope) !== true) return;
        const confirmed = new Set(preview.approvals.keys()), discard = new Set<string>();
        for (const item of preview.workspaces) if (confirmed.has(item.id) && item.losses.length &&
          await ctx.ui.confirm('Discard undelivered workspace data?', `${quoteScope(item.id)}${item.name ? ` · ${quoteScope(item.name)}` : ''}
${item.losses.map(quoteScope).join('\n')}`) === true) discard.add(item.id);
        main(ctx);
        const before = workspaceControlSpace(ctx.cwd);
        const result = removeWorkspaces(preview, confirmed, discard);
        const labels = new Map(preview.workspaces.map(item => [item.id, quoteScope(item.name ?? item.id)]));
        const lines = result.map(item => `${labels.get(item.id)}: ${item.state}${item.reason ? ` — ${clean(item.reason)}` : ''}${
          item.logicalBytes === undefined ? '' : `; ${item.logicalBytes} logical state bytes removed`}.`);
        if (result.some(item => item.state === 'removed')) {
          const collection = workspaceCollectionResult(ctx.cwd, before);
          lines.push(...collection.lines);
          if (collection.deferred) for (const item of result) if (item.state === 'removed') {
            lines.push(`${labels.get(item.id)}: up to ${item.pendingBytes ?? 0} private logical bytes may still await physical reclamation.`);
          }
        }
        ctx.ui.notify(lines.join('\n'), 'info');
      } catch (error) { ctx.ui.notify(`Workspace management: ${String(error)}`, 'warning'); }
    },
  });
  pi.registerCommand('collect-team', {
    description: prompt('commands/collect-team'),
    async handler(args, ctx) {
      try {
        if (args.trim()) throw new Error(guidance.collectUsage);
        main(ctx);
        const preview = collectWorkspaceObjects(ctx.cwd);
        const { blob, loose, retained, delta, git } = preview.byKind;
        const scope = `BLOB ${blob.candidates} 个 / ${blob.bytes} 字节，散文件 ${loose.candidates} 个 / ${loose.bytes} 字节，` +
          `保留来源 ${retained.candidates} 个 / ${retained.bytes} 字节，仅 Git 来源的记录 ${git.candidates} 个（不删除 Git 对象），` +
          `增量描述 ${delta.candidates} 个 / ${delta.bytes} 字节（目标 ${delta.targetBytes} 字节不计入可回收量）`;
        const pages = `Merkle 页 ${preview.merklePages.candidates} 个 / ${preview.merklePages.bytes} 字节；` +
          `input deltas ${preview.inputDeltaSets.candidates} / ${preview.inputDeltaSets.bytes} bytes`;
        const cutovers = preview.abandonedMerkleCutovers ? `；已归档目标的未完成迁移 ${preview.abandonedMerkleCutovers} 个` : '';
        const resume = preview.recovering ? '上次回收未结清；只处理原记录中的对象、页和未完成迁移，不删除替换件。\n' : '';
        if ((!preview.candidates && !preview.merklePages.candidates && !preview.inputDeltaSets.candidates &&
            !preview.abandonedMerkleCutovers && !preview.recovering) || !ctx.hasUI) {
          ctx.ui.notify(`${resume}可清理对象：${preview.candidates} 个（逻辑大小：${scope}）；${pages}${cutovers}`, 'info');
          return;
        }
        if (await ctx.ui.confirm(guidance.collectObjects,
            `${resume}${prompt('commands/collect-confirmation', { count: String(preview.candidates), bytes: String(preview.bytes) })}\n逻辑大小：${scope}；${pages}${cutovers}`) !== true) return;
        main(ctx);
        const result = collectWorkspaceObjects(ctx.cwd, preview.approval);
        const released = result.releasedFileBytes;
        ctx.ui.notify(`已清理 ${result.collected} 个对象：BLOB ${result.byKind.blob.candidates} 个，散文件 ${result.byKind.loose.candidates} 个，` +
          `保留来源 ${result.byKind.retained.candidates} 个，仅 Git 来源的记录 ${result.byKind.git.candidates} 个，` +
          `增量描述 ${result.byKind.delta.candidates} 个（${result.byKind.delta.bytes} 字节）。` +
          (result.byKind.delta.candidates || preview.recovering ? '请另行执行 /workspace reclaim 复查不再引用的基础、片段和私有 Git 引用。' : '') +
          `对象逻辑数据 ${result.bytes} 字节。另已清理 Merkle 页 ${result.merklePages.candidates} 个（${result.merklePages.bytes} 字节）。` +
          `Input delta sets collected: ${result.inputDeltaSets.candidates} (${result.inputDeltaSets.bytes} logical bytes). ` +
          (result.abandonedMerkleCutovers ? `已清理 ${result.abandonedMerkleCutovers} 个已归档目标的未完成迁移，保留原始历史和备份。` : '') +
          `对象库 SQLite 可复用 ${result.reusablePages} 页（${result.reusableBytes} 字节）。` +
          `实测文件大小净减少 ${released.total} 字节（数据库 ${released.database}，WAL ${released.wal}，散文件 ${released.loose}；负数表示增长）。`, 'info');
      } catch (error) { ctx.ui.notify(`Collection refused: ${String(error)}`, 'warning'); }
    },
  });
  pi.registerCommand('reconcile', {
    description: prompt('commands/reconcile'),
    async handler(args, ctx) {
      let store: WorkspaceStore | undefined;
      try {
        main(ctx);
        const [action = '', arg, selector, ...extra] = args.trim().split(/\s+/);
        const statusOnly = action === 'status';
        const kind = action === 'abort' || action === 'discard' ? action : undefined;
        const recoverNamed = action === 'recover';
        if (extra.length || (kind ? !/^[a-f0-9]{64}$/.test(arg ?? '') : statusOnly || recoverNamed ? selector !== undefined : arg !== undefined)
            || (recoverNamed && !arg)) throw new Error(prompt('commands/reconcile'));
        const explicit = kind ? selector : statusOnly || recoverNamed ? arg : action || undefined;
        const teams = listTeams(ctx.cwd);
        const selected = explicit ? [teamByName(teams, explicit)] : teams;
        if (statusOnly) {
          const lines = selected.map(board => {
            const id = board.workspace!.goalId;
            try { return recoverySummary(epochRecoveryStatus(main(ctx, id)), board, true); }
            catch (error) { return `${quoteScope(teamNameOf(board) ?? id)}: could not inspect recovery evidence — ${clean(String(error))}`; }
          });
          ctx.ui.notify(`Workspace recovery status\n${lines.join('\n\n') || 'No recorded workspace.'}`, 'info');
          return;
        }
        if (selected.length !== 1) throw new Error(selected.length
          ? 'Select a team name for /reconcile. Use /workspace or /reconcile status to list them.' : 'No workspace to reconcile.');
        const selectedId = selected[0]!.workspace!.goalId;
        store = main(ctx, selectedId);
        const result = await recover(ctx, store, selectedId, kind && arg ? { kind, digest: arg } : undefined);
        if (result) ctx.ui.notify(recoveryOutcome(result, store.view()), 'info');
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        let scope = '';
        if (store && error instanceof ContributionError && (error.code === 'UNCONFIRMED_TAIL' || error.code === 'RECOVERY_REQUIRED')) {
          try {
            scope = `\n${recoverySummary(epochRecoveryStatus(store), store.view(), true)}`;
          } catch (statusError) {
            scope = `\nCould not read recovery status: ${statusError instanceof Error ? statusError.message : String(statusError)}`;
          }
        }
        ctx.ui.notify(`Reconciliation:\n${detail}${scope}`, 'warning');
      }
    },
  });
  pi.registerCommand('team-history', {
    description: prompt('commands/team-history'),
    async handler(args, ctx) {
      try {
        main(ctx);
        const command = args.trim();
        const legacy = /^legacy(?:\s+([1-9]\d*)(?:\s+(\d+)(?:\s+(\d+))?)?)?$/.exec(command);
        if (legacy) {
          const id = legacy[1] === undefined ? undefined : Number(legacy[1]);
          const cursor = Number(legacy[2] ?? 0), offset = Number(legacy[3] ?? 0);
          if ((id !== undefined && !Number.isSafeInteger(id)) || !Number.isSafeInteger(cursor) || !Number.isSafeInteger(offset)) {
            throw new Error(guidance.historyUsage);
          }
          const lines = legacyGoalHistory(ctx.cwd, id, cursor, offset);
          ctx.ui.notify(lines.length ? lines.join('\n') : 'No matching legacy migration archive.', 'info');
          return;
        }
        const before = command ? Number(command) : Number.MAX_SAFE_INTEGER;
        if (!Number.isSafeInteger(before) || before < 1) throw new Error(guidance.historyUsage);
        const rows = archivedGoals(ctx.cwd, before);
        ctx.ui.notify(rows.length ? rows.map(row => {
          const note = row.reportedGit;
          const git = note
            ? `Coordinator reported Git: ${note.state.replaceAll('_', ' ')}${note.state === 'committed' ? ` ${note.commit}` : ''} (not independently recorded)`
            : row.commitId ? clean(row.commitId) : 'Git outcome not independently recorded';
          return `#${row.id} ${git} · ${clean(row.goal)}`;
        }).join('\n') : 'No archived goals.', 'info');
      } catch (error) { ctx.ui.notify(String(error), 'warning'); }
    },
  });
  pi.registerCommand('export-team', {
    description: prompt('commands/export-team'),
    async handler(args, ctx) {
      try {
        main(ctx);
        const match = /^(?:--goal=([1-9]\d*)\s+)?(.+)$/.exec(args.trim());
        if (!match) throw new Error(guidance.exportUsage);
        const result = await exportDelivery(ctx.cwd, match[2]!, match[1] ? Number(match[1]) : undefined);
        ctx.ui.notify(`Exported ${result.file_count} files from the verified Git tree.`, 'info');
      } catch (error) { ctx.ui.notify(`Export refused: ${String(error)}`, 'warning'); }
    },
  });

  return function registerReconcile() {
    const z = pi.zod;
    const parameters = z.object({ teamName: z.string().trim().min(1), action: z.enum(['recover', 'abort', 'discard']).optional(),
      digest: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict();
    pi.registerTool<typeof parameters>({
      name: 'reconcile', label: 'Reconcile workspace', loadMode: 'essential', approval: 'write', strict: false, parameters,
      description: prompt('tools/reconcile'),
      async execute(_call, args, signal, _update, ctx) {
        const { teamName, action = 'recover', digest } = parameters.parse(args);
        signal?.throwIfAborted();
        main(ctx);
        const teamId = teamByName(listTeams(ctx.cwd), teamName).workspace!.goalId;
        const store = main(ctx, teamId);
        let outcome: { state: string; result?: unknown } | undefined;
        let blocker: ContributionError | undefined;
        try {
          let decision: Decision | undefined;
          if (action !== 'recover') {
            if (!digest) throw new ContributionError('RECOVERY_REQUIRED', guidance.inspectScope);
            decision = { kind: action, digest };
          } else if (digest) throw new ContributionError('RECOVERY_REQUIRED', guidance.inspectScope);
          outcome = await recover(ctx, store, teamId, decision, signal);
        } catch (error) {
          if (!(error instanceof ContributionError)) throw error;
          blocker = error;
        }
        const status = epochRecoveryStatus(store);
        const { branches, ...recovery } = publicRecoveryStatus(status);
        const result = outcome?.result;
        const data = { teamName, teamId, state: blocker ? 'blocked' : outcome?.state ?? 'not_confirmed',
          code: blocker?.code, message: blocker?.message,
          result: result && typeof result === 'object' && 'receipt' in result ? { ...result, receipt: undefined } : result,
          recovery, branchCount: branches.length, discardApproval: status?.discardApproval, discardScopes: status?.discardScopes };
        return blocker ? { ...response(data), isError: true } : response(data);
      },
    });
  };
}
