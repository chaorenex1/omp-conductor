import guidance from '../../prompts/guidance.json';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

declare module '../planning/model.ts' {
  interface Board { hostMainSid?: string }
}

export function submitUserFeedback(store: WorkspaceStore, sid: string, text: string,
  intent?: 'direction' | 'pause' | 'stop' | 'resume', supersedes?: number) {
  return store.updateControl(sid, { text, intent, supersedes });
}

export function feedbackArguments(args: string) {
  const source = args.trimStart();
  const match = /^(direction|pause|stop|resume)(?:\s+|$)/.exec(source);
  const intent = match?.[1] as 'direction' | 'pause' | 'stop' | 'resume' | undefined;
  const rest = match ? source.slice(match[0].length) : source;
  const replaces = /^--supersedes=(\d+)(?:\s+|$)/.exec(rest);
  const supersedes = replaces ? Number(replaces[1]) : undefined;
  const text = replaces ? rest.slice(replaces[0].length) : match ? rest : args;
  const hasText = /\S/.test(text);
  if (!hasText && (!intent || intent === 'direction')) throw new Error(guidance.feedbackUsage);
  return { intent, supersedes, text: hasText ? text : source };
}
