import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import { inspectReport, issueReport, recordFeedback, type Inspection } from '../supervision/reports.ts';
import { prompt } from '../resources/prompts.ts';
import { toolDisplay } from '../ui/tool-renderer.ts';
import { response } from './response.ts';

type Authority = { store: WorkspaceStore; sid: string; lease?: WorkspaceLease };

export function registerSupervision(pi: ExtensionAPI, authority: (ctx: ExtensionContext) => Authority) {
  const z = pi.zod;
  const id = z.number().int().positive();
  const text = z.string().trim().min(1).max(500);
  const evidence = z.array(z.string().trim().min(1).max(300)).min(1).max(6);
  const decision = z.enum(['confirm', 'adjust']);
  const statement = { summary: text, evidence, next: text };
  const action = z.union([
    z.object({ action: z.literal('inspect'), reportId: id }).strict(),
    z.object({ action: z.literal('feedback'), reportId: id, decision, summary: text, evidence }).strict(),
    z.object({ action: z.literal('report'), ...statement }).strict(),
    z.object({ action: z.literal('resolve'), reportId: id, ...statement }).strict(),
  ]);
  const parameters = z.object({ action: z.enum(['inspect', 'feedback', 'report', 'resolve']), reportId: id.optional(),
    summary: text.optional(), next: text.optional(), evidence: evidence.optional(), decision: decision.optional() }).strict();
  let inspection: Inspection | undefined;
  pi.registerTool<typeof parameters>({
    name: 'supervise', label: 'Supervision', loadMode: 'essential', approval: 'write', strict: false, parameters,
    description: prompt('tools/supervise'), ...toolDisplay('supervise'),
    async execute(_call, args, _signal, _update, ctx) {
      const input = action.parse(args);
      const { store, sid, lease } = authority(ctx);
      if (input.action === 'inspect') {
        if (lease) throw new Error('Only Main investigates coordinator reports.');
        return store.read(board => {
          if (board.hostMainSid !== sid) throw new Error('Not the current Main session.');
          const proof = inspectReport(board, input.reportId);
          inspection = { goalId: board.workspace!.goalId, epoch: board.workspace!.runEpoch, reportId: input.reportId, revision: proof.revision };
          return response(proof);
        });
      }
      if (input.action === 'feedback') {
        if (lease) throw new Error('Only Main can give supervision feedback.');
        const { reportId, decision, summary, evidence } = input;
        const report = store.updateSupervision(sid, board => recordFeedback(board, reportId, inspection, { decision, summary, evidence }));
        inspection = undefined;
        return response({ report });
      }
      if (!lease) throw new Error('Only the active coordinator can report or answer a correction.');
      const { summary, evidence, next } = input;
      const report = store.updateSupervision(lease, board => issueReport(board, input.action === 'resolve' ? 'resolution' : 'manual',
        { summary, evidence, next }, Date.now(), input.action === 'resolve' ? input.reportId : undefined));
      return response({ report });
    },
  });
}
