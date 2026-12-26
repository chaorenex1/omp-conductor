import guidance from '../../prompts/guidance.json';
import type { AgentToolResult } from '@oh-my-pi/pi-agent-core';
import type { WriteToolDetails } from '@oh-my-pi/pi-coding-agent/tools/details/write';
import { receiveFeedback, reportFeedback } from '../planning/control.ts';
import type { Board } from '../planning/model.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

declare module '../planning/model.ts' {
  interface Board { hostMainSid?: string }
}

export function submitUserFeedback(store: WorkspaceStore, sid: string, text: string,
  intent?: 'direction' | 'pause' | 'stop' | 'resume', supersedes?: number) {
  return store.mutate(board => {
    if (board.hostMainSid !== sid || !board.workspace?.coordinator) throw new Error('Only the current Main session can record user feedback.');
    return receiveFeedback(board, { text, intent, supersedes });
  });
}

export function feedbackArguments(args: string) {
  const source = args.trim();
  const match = /^(direction|pause|stop|resume)(?:\s+|$)/.exec(source);
  const intent = match?.[1] as 'direction' | 'pause' | 'stop' | 'resume' | undefined;
  const rest = match ? source.slice(match[0].length) : source;
  const replaces = /^--supersedes=(\d+)(?:\s+|$)/.exec(rest);
  const supersedes = replaces ? Number(replaces[1]) : undefined;
  const text = replaces ? rest.slice(replaces[0].length) : rest;
  if (!text && (!intent || intent === 'direction')) throw new Error(guidance.feedbackUsage);
  return { intent, supersedes, text: text || source };
}

export async function deliverFeedbackProgress(store: WorkspaceStore, lease: WorkspaceLease, board: Board, member: string,
  request: { feedbackIds: readonly number[]; text: string }, send: () => Promise<AgentToolResult>) {
  const preview = reportFeedback(board, request);
  const sent = new Map(preview.map(row => [row.feedbackId, { decisionRevision: row.decisions.at(-1)!.revision, executed: row.executed }]));
  const result = await send();
  if (deliveredWrite(result, member)) store.mutate(state => {
    for (const [id, proof] of sent) {
      if (state.control?.feedback.find(row => row.feedbackId === id)?.decisions.at(-1)?.revision !== proof.decisionRevision) return;
    }
    reportFeedback(state, request, sent);
  }, lease);
  return result;
}

export function deliveredWrite(result: AgentToolResult, member: string) {
  if (result.isError) return false;
  const message = (result.details as WriteToolDetails | undefined)?.message;
  return message?.op === 'send' && !!message.receipts?.some(receipt => receipt.to === member &&
    (receipt.outcome === 'injected' || receipt.outcome === 'woken'));
}
