import guidance from '../../prompts/guidance.json';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { Database } from 'bun:sqlite';
import { captureProject } from '../baseline/baseline-capture.ts';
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
import { currentGoalFormat, latestControlGoal } from '../storage/control-db.ts';
import { collectWorkspaceObjects } from '../storage/workspace-collection.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

type Decision = { kind: 'abort' | 'discard'; digest: string };

const localEvidencePath = '.omp/conductor/state.db';
const recoveryQuery = { action: 'recovery' } as const;

export function mainStartup(board?: Board, starting = false, diagnostics = false) {
  const ws = board?.workspace;
  const retained = !!(ws?.coordinator || ws?.provider || ws?.recovery || board?.publicationPending || board?.delivery?.state === 'pending');
  return {
    state: 'main_unbound',
    stage: starting ? 'awaiting_coordinator_binding'
      : !ws || board?.closed && !retained ? 'awaiting_goal_launch' : 'awaiting_authorized_resume',
    runEpoch: ws?.runEpoch,
    recoveryQuery,
    ...(diagnostics && ws && {
      evidence: { path: localEvidencePath, runEpoch: ws.runEpoch },
      lastProgressAt: null,
      blocker: retained ? { category: 'OWNER_RETAINED', reason: 'An owner or recovery protection remains recorded; liveness is not established by this view.' } : null,
    }),
    nextStep: starting ? 'Wait for this Main’s original native coordinator task to claim the goal; do not launch a second task.'
      : retained ? 'Use board_query({action:"recovery"}) to check retained ownership. Continue in the original Main if it is still active; do not take over.'
      : !ws || board?.closed ? 'With an original user request, launch exactly one coordinator through native task.'
      : 'Use board_query({action:"recovery"}) first. If the existing goal is safe to resume and the user wants to continue it, launch one native coordinator task to resume it.',
  };
}

export function diagnosticReportState(available: boolean) {
  return { available, sent: false, message: available
    ? 'No report was sent by this query.'
    : 'report_issue is unavailable in this session. No report was sent.' };
}

export function localDiagnostics(board: Board, db: Database, available: boolean, groupId?: string, attempt?: SharedAssignment) {
  const ws = board.workspace!;
  const evidence = { path: localEvidencePath, goalId: ws.goalId, runEpoch: ws.runEpoch };
  const owner = preparationOwnerState(board);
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
  return reconcileEpoch(store, async lease => {
    const current = store.view();
    if (current.closed) return { state: 'archived' };
    if (decision?.kind === 'abort' && !current.publicationPending) throw new Error('No unresolved publication to terminate.');
    const intent = store.pendingInitialization({ goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session });
    if (intent) {
      const digest = initializationReceiptDigest(intent);
      if (!digest) throw new Error('Missing exact initialization approval.');
      // Inspect and capture only sealed on-disk proof; do not start Git initialization.
      const baseline = await captureProject(store, lease, { kind: 'sealed', approval: digest }, undefined, intent);
      if (baseline.state === 'no-journal') {
        store.abortInitialization(intent, { reason: 'Stopped before Git initialization issued any effect.' });
        return { state: 'aborted', initialization: digest };
      }
      if (baseline.state === 'unsealed') {
        const format = store.read((_board, db) => latestControlGoal(db).get()!.format);
        const action = format < currentGoalFormat ? `Use /reconcile under its original format ${format}.` :
          `Restart with --approve-init=${digest} only if the original plan is still authorized.`;
        throw new ContributionError('RECOVERY_REQUIRED', `Git initialization ${digest} has an unsettled on-disk journal. ${action}`);
      }
      if (baseline.state !== 'prepared') throw new Error('Sealed Git initialization did not produce a baseline.');
      return { state: 'prepared', initialization: baseline.initialization };
    }
    if (current.workspace!.baselineId) return reconcilePublication(store, lease, decision?.kind === 'abort' ? decision.digest : undefined);
    return { state: 'clear' };
  }, decision?.kind === 'discard' ? decision.digest : undefined);
}

function quoteScope(value: string) {
  // Show the exact path/ID, including embedded spaces, without terminal control
  // sequences, line breaks, or characters that can reorder the confirmation.
  return JSON.stringify(value).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function recoverySummary(status: EpochRecoveryStatus | undefined, showDiscardProposal = false) {
  const report = publicRecoveryStatus(status);
  if (report.state === 'no_goal') return `尚无已记录的目标。${report.nextStep}`;
  const { branches, cleanup, delivery, initialization, publication, realScan } = report;
  return [
    `格式 ${report.format} · 第 ${report.runEpoch} 轮 · ${report.state} · ${branches.length} 组 · ${report.activeAttempts} 个活动尝试`,
    `所有者：协调者 ${report.owner.state} · Provider ${report.providerOwner.state}${report.providerOwner.retained ? ` (${report.providerOwner.retained})` : ''} · 恢复 ${report.recoveryOwner.state} · 采样 ${new Date(report.sampledAt).toISOString()}`,
    report.state === 'ready_to_resume' &&
      `没有需要接管的协调者。请告诉主会话“继续上次未完成的目标”。${report.format < currentGoalFormat ? '新协调者接手时会升级旧数据。' : ''}`,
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
    delivery && (delivery.state === 'not_committed' ? 'Git：未提交' : `历史 Git 交付：${delivery.state}${delivery.stage ? ` · ${clean(delivery.stage)}` : ''}`),
    `下一步：${report.nextStep}`,
    showDiscardProposal && status?.discardApproval && `仅在核对上述标记分组并决定放弃未确认尾部后：/reconcile discard ${status.discardApproval}`,
  ].filter(Boolean).join('\n');
}

function recoveryOutcome(value: unknown) {
  const { state, runEpoch, result, epoch } = value as {
    state: string; runEpoch?: number; epoch?: EpochRecoveryStatus;
    result?: { state?: string; reason?: string; batchId?: string; approval?: string; commit?: string };
  };
  return [
    state !== 'not_needed' && `恢复：${state}${runEpoch ? ` · 第 ${runEpoch} 轮` : ''}`,
    result && [result.state, result.batchId, result.commit, result.reason && clean(result.reason)].filter(Boolean).join(' · '),
    result?.approval && `终止批次前需核对范围：/reconcile abort ${result.approval}`,
    epoch && recoverySummary(epoch),
  ].filter(Boolean).join('\n');
}

export function registerRecoveryCommands(pi: ExtensionAPI, main: (ctx: ExtensionContext) => WorkspaceStore, recoveryStore = main) {
  let proposal: PublicationRecoveryResult | undefined;
  pi.registerCommand('collect-team', {
    description: prompt('commands/collect-team'),
    async handler(args, ctx) {
      try {
        if (args.trim()) throw new Error(guidance.collectUsage);
        const store = main(ctx);
        const preview = collectWorkspaceObjects(store);
        const { blob, loose, retained } = preview.byKind;
        const scope = `BLOB ${blob.candidates} 个 / ${blob.bytes} 字节，散文件 ${loose.candidates} 个 / ${loose.bytes} 字节，` +
          `保留来源 ${retained.candidates} 个 / ${retained.bytes} 字节`;
        const pages = `Merkle 页 ${preview.merklePages.candidates} 个 / ${preview.merklePages.bytes} 字节`;
        const cutovers = preview.abandonedMerkleCutovers ? `；已归档目标的未完成迁移 ${preview.abandonedMerkleCutovers} 个` : '';
        const resume = preview.recovering ? '上次回收未结清；只处理原记录中的对象、页和未完成迁移，不删除替换件。\n' : '';
        if ((!preview.candidates && !preview.merklePages.candidates && !preview.abandonedMerkleCutovers && !preview.recovering) || !ctx.hasUI) {
          ctx.ui.notify(`${resume}可清理对象：${preview.candidates} 个（逻辑大小：${scope}）；${pages}${cutovers}`, 'info');
          return;
        }
        if (await ctx.ui.confirm(guidance.collectObjects,
            `${resume}${prompt('commands/collect-confirmation', { count: String(preview.candidates), bytes: String(preview.bytes) })}\n逻辑大小：${scope}；${pages}${cutovers}`) !== true) return;
        if (main(ctx) !== store) throw new Error('The workspace changed while awaiting confirmation.');
        const result = collectWorkspaceObjects(store, preview.approval);
        const released = result.releasedFileBytes;
        ctx.ui.notify(`已清理 ${result.collected} 个对象：BLOB ${result.byKind.blob.candidates} 个，散文件 ${result.byKind.loose.candidates} 个，` +
          `保留来源 ${result.byKind.retained.candidates} 个。` +
          `对象逻辑数据 ${result.bytes} 字节。另已清理 Merkle 页 ${result.merklePages.candidates} 个（${result.merklePages.bytes} 字节）。` +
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
        const command = args.trim();
        const choice = /^(abort|discard) ([a-f0-9]{64})$/.exec(command);
        if (command && command !== 'status' && !choice) throw new Error(guidance.reconcileUsage);
        if (command === 'status') {
          ctx.ui.notify(`Workspace recovery status\n${recoverySummary(epochRecoveryStatus(recoveryStore(ctx)), true)}`, 'info');
          return;
        }
        store = main(ctx);
        const board = store.view();
        if (!board.workspace) throw new Error('No workspace to reconcile.');
        const kind = choice?.[1];
        const digest = choice?.[2];
        let decision: Decision | undefined;
        if ((kind === 'abort' || kind === 'discard') && digest) {
          const title = kind === 'abort' ? guidance.terminateBatch : guidance.discardTail;
          const status = kind === 'discard' ? epochRecoveryStatus(store) : undefined;
          if (kind === 'abort' ? proposal?.approval !== digest || proposal.batchId !== board.publicationPending?.batchId :
              status?.discardApproval !== digest) throw new Error(guidance.inspectScope);
          const scope = kind === 'abort' ? JSON.stringify(proposal, null, 2) : recoverySummary(status);
          if (!ctx.hasUI || await ctx.ui.confirm(title, `${digest}\n${scope}`) !== true) return;
          decision = { kind, digest };
        }
        if (main(ctx) !== store) throw new Error('The workspace changed while awaiting confirmation.');
        const result = await reconcileWorkspace(store, decision);
        const resolved = (result as { result?: PublicationRecoveryResult }).result;
        proposal = resolved?.state === 'approval_required' ? resolved : undefined;
        ctx.ui.notify(recoveryOutcome(result), 'info');
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        let scope = '';
        if (store && error instanceof ContributionError && (error.code === 'UNCONFIRMED_TAIL' || error.code === 'RECOVERY_REQUIRED')) {
          try {
            scope = `\n${recoverySummary(epochRecoveryStatus(store), true)}`;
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
}
