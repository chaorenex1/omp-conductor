import guidance from '../../prompts/guidance.json';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { inspectRepository } from '../baseline/baseline-git.ts';
import { initializationJournal } from '../baseline/baseline-init.ts';
import { captureSealedInitialization } from '../baseline/baseline.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { archivedGoals, exportDelivery, legacyGoalHistory } from '../delivery/delivery-archive.ts';
import { epochRecoveryStatus, initializationReceiptDigest, reconcileEpoch } from '../storage/epoch-recovery.ts';
import { prompt } from '../resources/prompts.ts';
import { clean } from '../ui/text.ts';
import { reconcilePublication, type PublicationRecoveryResult } from '../publication/publication-recovery.ts';
import { currentGoalFormat, latestControlGoal } from '../storage/control-db.ts';
import { collectWorkspaceObjects } from '../storage/workspace-collection.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

type Decision = { kind: 'abort' | 'discard'; digest: string };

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
      const root = current.workspace!.root;
      const journal = initializationJournal(inspectRepository(root));
      if (!journal) {
        store.abortInitialization(intent, { reason: 'Stopped before Git initialization issued any effect.' });
        return { state: 'aborted', initialization: digest };
      }
      if (!journal.receipt || journal.receipt.plan !== digest) {
        const format = store.read((_board, db) => latestControlGoal(db).get()!.format);
        const action = format < currentGoalFormat ? `Use /reconcile under its original format ${format}.` :
          `Restart with --approve-init=${digest} only if the original plan is still authorized.`;
        throw new ContributionError('RECOVERY_REQUIRED', `Git initialization ${digest} has an unsettled on-disk journal. ${action}`);
      }
      // Only a sealed on-disk receipt can be bound here; no Git initialization is started.
      const baseline = captureSealedInitialization(root, digest);
      store.setBaseline(baseline, lease, intent);
      return { state: 'prepared', initialization: baseline.initialization };
    }
    if (current.workspace!.baselineId) return reconcilePublication(store, lease, decision?.kind === 'abort' ? decision.digest : undefined);
    return { state: 'clear' };
  }, decision?.kind === 'discard' ? decision.digest : undefined);
}

function recoverySummary(status: ReturnType<typeof epochRecoveryStatus>) {
  if (!status) return '';
  const gaps = status.branches.filter(branch => branch.gap);
  return [
    `格式 ${status.format} · 第 ${status.runEpoch} 轮 · ${status.closed ? '已关闭' : status.recovering ? '恢复中' : '未关闭'} · ${status.branches.length} 组 · ${status.attempts.length} 个活动尝试`,
    !status.coordinator && !status.blockers.length && !status.restorationBlockers.length && !gaps.length &&
      (status.closed ? '目标已关闭，无需恢复。' :
        `没有需要接管的协调者。请告诉主会话“继续上次未完成的目标”。${status.format < currentGoalFormat ? '新协调者接手时会升级旧数据。' : ''}`),
    ...[...status.blockers, ...status.restorationBlockers].map(reason => `阻塞：${clean(reason)}`),
    ...(gaps.length ? [`待核实分组：${gaps.map(branch => clean(branch.groupId)).join('、')}`] : []),
    status.initialization && `初始化：${status.initialization.state}`,
    status.publication && `工作树批次：${status.publication.batchId} · ${status.publication.state}`,
    status.delivery && (status.delivery.state === 'not_committed' ? 'Git：未提交' :
      `Git：${status.delivery.state} · ${clean(status.delivery.target ?? '')} · ${status.delivery.commit ?? status.delivery.stage ?? ''}`),
    status.discardApproval && `放弃未确认尾部需核对范围：/reconcile discard ${status.discardApproval}`,
  ].filter(Boolean).join('\n');
}

function recoveryOutcome(value: unknown) {
  const { state, runEpoch, result, epoch } = value as {
    state: string; runEpoch?: number; epoch?: ReturnType<typeof epochRecoveryStatus>;
    result?: { state?: string; reason?: string; batchId?: string; approval?: string; commit?: string };
  };
  return [
    state !== 'not_needed' && `恢复：${state}${runEpoch ? ` · 第 ${runEpoch} 轮` : ''}`,
    result && [result.state, result.batchId, result.commit, result.reason && clean(result.reason)].filter(Boolean).join(' · '),
    result?.approval && `终止批次前需核对范围：/reconcile abort ${result.approval}`,
    recoverySummary(epoch),
  ].filter(Boolean).join('\n');
}

export function registerRecoveryCommands(pi: ExtensionAPI, main: (ctx: ExtensionContext) => WorkspaceStore) {
  let proposal: PublicationRecoveryResult | undefined;
  pi.registerCommand('collect-team', {
    description: prompt('commands/collect-team'),
    async handler(args, ctx) {
      try {
        if (args.trim()) throw new Error(guidance.collectUsage);
        const store = main(ctx);
        const preview = collectWorkspaceObjects(store);
        if (!preview.candidates || !ctx.hasUI) {
          ctx.ui.notify(`可清理对象：${preview.candidates} 个 · ${preview.bytes} 字节`, 'info');
          return;
        }
        if (await ctx.ui.confirm(guidance.collectObjects,
            prompt('commands/collect-confirmation', { count: String(preview.candidates), bytes: String(preview.bytes) })) !== true) return;
        if (main(ctx) !== store) throw new Error('The workspace changed while awaiting confirmation.');
        const result = collectWorkspaceObjects(store, preview.approval);
        ctx.ui.notify(`已清理 ${result.collected} 个对象`, 'info');
      } catch (error) { ctx.ui.notify(`Collection refused: ${String(error)}`, 'warning'); }
    },
  });
  pi.registerCommand('reconcile', {
    description: prompt('commands/reconcile'),
    async handler(args, ctx) {
      try {
        const store = main(ctx);
        const board = store.view();
        if (!board.workspace) throw new Error('No workspace to reconcile.');
        const command = args.trim();
        const choice = /^(abort|discard) ([a-f0-9]{64})$/.exec(command);
        if (command && command !== 'status' && !choice) throw new Error(guidance.reconcileUsage);
        if (command === 'status') {
          ctx.ui.notify(`Workspace recovery status\n${recoverySummary(epochRecoveryStatus(store))}`, 'info');
          return;
        }
        const kind = choice?.[1];
        const digest = choice?.[2];
        let decision: Decision | undefined;
        if ((kind === 'abort' || kind === 'discard') && digest) {
          const title = kind === 'abort' ? guidance.terminateBatch : guidance.discardTail;
          const status = kind === 'discard' ? epochRecoveryStatus(store) : undefined;
          const scope = kind === 'abort' ? proposal : status;
          if (kind === 'abort' ? proposal?.approval !== digest || proposal.batchId !== board.publicationPending?.batchId :
              status?.discardApproval !== digest) throw new Error(guidance.inspectScope);
          if (!ctx.hasUI || await ctx.ui.confirm(title, `${digest}\n${JSON.stringify(scope, null, 2)}`) !== true) return;
          decision = { kind, digest };
        }
        if (main(ctx) !== store) throw new Error('The workspace changed while awaiting confirmation.');
        const result = await reconcileWorkspace(store, decision);
        const resolved = (result as { result?: PublicationRecoveryResult }).result;
        proposal = resolved?.state === 'approval_required' ? resolved : undefined;
        ctx.ui.notify(recoveryOutcome(result), 'info');
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const scope = error instanceof ContributionError && error.code === 'UNCONFIRMED_TAIL'
          ? `\n${recoverySummary(error.evidence as ReturnType<typeof epochRecoveryStatus>)}` : '';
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
