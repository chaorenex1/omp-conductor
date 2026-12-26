import guidance from '../../prompts/guidance.json';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { prepareBaseline } from '../baseline/baseline.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { approveStagedOverlap, clearDeliveryGuard, deliveryStatus, reconcileDelivery } from '../delivery/delivery.ts';
import { archivedGoals, exportDelivery } from '../delivery/delivery-archive.ts';
import { epochRecoveryStatus, reconcileEpoch } from '../storage/epoch-recovery.ts';
import { prompt } from '../resources/prompts.ts';
import { reconcilePublication, type PublicationRecoveryResult } from '../publication/publication-recovery.ts';
import { collectWorkspaceObjects } from '../storage/workspace-collection.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

type Decision = { kind: 'abort' | 'discard'; digest: string };

/** Run only under the old, stopped epoch. No replacement producer is admitted by this path. */
export async function reconcileWorkspace(store: WorkspaceStore, decision?: Decision) {
  const board = store.view();
  if (!board.workspace) throw new Error('No workspace to reconcile.');
  return reconcileEpoch(store, async lease => {
    const current = store.view();
    if (current.closed) {
      await clearDeliveryGuard(store);
      return deliveryStatus(current);
    }
    if (decision?.kind === 'abort' && !current.publicationPending) throw new Error('No unresolved publication to terminate.');
    const intent = store.pendingInitialization({ goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session });
    if (intent) {
      if (current.paused || (current.control && current.control.mode !== 'running')) throw new Error('Initialization is paused.');
      const { payload } = intent;
      const digest = payload && typeof payload === 'object' && 'digest' in payload ? payload.digest : undefined;
      if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest) || intent.opKey !== `initialize:${digest}`) {
        throw new Error('Missing exact initialization approval.');
      }
      const baseline = prepareBaseline(current.workspace!.root, digest);
      store.setBaseline(baseline, lease, intent);
      return { state: 'prepared', initialization: baseline.initialization };
    }
    if (current.delivery?.state === 'pending') return reconcileDelivery(store, lease);
    if (current.workspace!.baselineId) return reconcilePublication(store, lease, decision?.kind === 'abort' ? decision.digest : undefined);
    return { state: 'clear' };
  }, decision?.kind === 'discard' ? decision.digest : undefined);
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
        if (!preview.candidates || !ctx.hasUI) { ctx.ui.notify(JSON.stringify(preview), 'info'); return; }
        if (await ctx.ui.confirm(guidance.collectObjects,
            prompt('commands/collect-confirmation', { count: String(preview.candidates), bytes: String(preview.bytes) })) !== true) return;
        if (main(ctx) !== store) throw new Error('The workspace changed while awaiting confirmation.');
        ctx.ui.notify(JSON.stringify(collectWorkspaceObjects(store, preview.approval)), 'info');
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
        const choice = /^(stage|abort|discard) ([a-f0-9]{64})$/.exec(command);
        if (command && command !== 'status' && !choice) throw new Error(guidance.reconcileUsage);
        const status = epochRecoveryStatus(store);
        const context = { epoch: status, delivery: deliveryStatus(board), publication: board.publicationPending,
          overlap: board.freeze?.failure?.approval && { digest: board.freeze.failure.approval, ranges: board.freeze.failure.ranges } };
        if (command === 'status') { ctx.ui.notify(`Workspace recovery status\n${JSON.stringify(context, null, 2)}`, 'info'); return; }
        const kind = choice?.[1];
        const digest = choice?.[2];
        if (kind === 'stage' && digest) {
          if (context.overlap && context.overlap.digest === digest && ctx.hasUI &&
              await ctx.ui.confirm(guidance.includeStage,
                `${board.workspace.targetRef}\n${JSON.stringify(context.overlap, null, 2)}`) === true) {
            approveStagedOverlap(main(ctx), ctx.sessionManager.getSessionId(), digest);
            ctx.ui.notify(guidance.verifyApproved, 'info');
          } else ctx.ui.notify('No staged changes were authorized.', 'warning');
          return;
        }
        let decision: Decision | undefined;
        if ((kind === 'abort' || kind === 'discard') && digest) {
          const title = kind === 'abort' ? guidance.terminateBatch : guidance.discardTail;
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
        ctx.ui.notify(JSON.stringify(result, null, 2), 'info');
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const scope = error instanceof ContributionError && error.code === 'UNCONFIRMED_TAIL'
          ? `\n${JSON.stringify(error.evidence, null, 2)}` : '';
        ctx.ui.notify(`Reconciliation:\n${detail}${scope}`, 'warning');
      }
    },
  });
  pi.registerCommand('team-history', {
    description: prompt('commands/team-history'),
    async handler(args, ctx) {
      try {
        main(ctx);
        const before = args.trim() ? Number(args.trim()) : Number.MAX_SAFE_INTEGER;
        if (!Number.isSafeInteger(before) || before < 1) throw new Error(guidance.historyUsage);
        const rows = archivedGoals(ctx.cwd, before);
        ctx.ui.notify(rows.length ? rows.map(row => `#${row.id} ${row.commitId ?? 'No Git delivery'} · ${row.goal}`).join('\n') : 'No archived goals.', 'info');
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
