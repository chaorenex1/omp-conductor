import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { Board } from '../planning/model.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import { inspectReport, issueReport, recordFeedback, type NativeTaskRow } from '../supervision/reports.ts';
import { prompt } from '../resources/prompts.ts';
import { toolDisplay } from '../ui/tool-renderer.ts';
import { response } from './response.ts';

type Authority = { store: WorkspaceStore; sid: string; lease?: WorkspaceLease };
type SupervisionAction = 'inspect' | 'feedback' | 'report';

export function registerSupervision(pi: ExtensionAPI, authority: (ctx: ExtensionContext, action: SupervisionAction) => Authority,
  nativeTasks?: (ctx: ExtensionContext, board: Board) => readonly NativeTaskRow[] | undefined) {
  const z = pi.zod;
  const target = { goalId: z.string().min(1), reportId: z.number().int().positive() };
  const text = z.string().trim().min(1).max(500);
  const evidence = z.array(z.string().trim().min(1).max(300)).min(1).max(6);
  const decision = z.enum(['confirm', 'adjust']);
  const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  const git = z.union([
    z.object({ state: z.literal('committed'), commit: oid }).strict(),
    z.object({ state: z.enum(['no_change', 'not_committed', 'blocked']) }).strict(),
  ]);
  const statement = { summary: text, evidence, next: text, git: git.optional() };
  const action = z.union([
    z.object({ action: z.literal('inspect'), ...target }).strict(),
    z.object({ action: z.literal('feedback'), ...target, decision, summary: text, evidence }).strict(),
    z.object({ action: z.literal('report'), ...statement }).strict(),
  ]);
  const parameters = z.object({ action: z.enum(['inspect', 'feedback', 'report']), goalId: target.goalId.optional(), reportId: target.reportId.optional(),
    summary: text.optional(), next: text.optional(), evidence: evidence.optional(), decision: decision.optional(), git: git.optional() }).strict();
  pi.registerTool<typeof parameters>({
    name: 'supervise', label: 'Supervision', loadMode: 'essential', approval: 'write', strict: false, parameters,
    description: prompt('tools/supervise'), ...toolDisplay('supervise'),
    async execute(_call, args, _signal, _update, ctx) {
      const input = action.parse(args);
      const { store, sid, lease } = authority(ctx, input.action);
      if (input.action === 'inspect') {
        if (lease) throw new Error('Only Main investigates coordinator reports.');
        // Main can retain its read connection across runs; bind the lookup to the requested goal, not that connection's old epoch.
        const inspection = store.readRecovery(board => {
          if (board.hostMainSid !== sid) throw new Error('Not the current Main session. Read board for binding or recovery guidance.');
          return inspectReport(board, input, nativeTasks?.(ctx, board));
        });
        if (!inspection) throw new Error('There is no coordinator report to inspect yet. Read board for launch and recovery guidance.');
        return response(inspection);
      }
      if (input.action === 'feedback') {
        if (lease) throw new Error('Only Main can give supervision feedback.');
        const { goalId, decision, summary, evidence } = input;
        const report = store.updateSupervision(sid, board => recordFeedback(board, input, { decision, summary, evidence }));
        return response({ goalId, report });
      }
      if (!lease) throw new Error('Only the active coordinator can report.');
      const { summary, evidence, next, git } = input;
      const report = store.updateSupervision(lease, board => issueReport(board, 'manual', { summary, evidence, next, ...(git && { git }) },
        Date.now(), nativeTasks?.(ctx, board)));
      return response({ goalId: lease.goalId, report });
    },
  });
}
