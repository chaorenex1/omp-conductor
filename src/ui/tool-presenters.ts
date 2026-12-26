import type { ToolPresenter, ToolResult, ToolViewState } from '@oh-my-pi/pi-coding-agent/ui/tools/contract';
import { registerToolPresenter, toolPresenter } from '@oh-my-pi/pi-coding-agent/ui/tools/registry';
import { jsx } from '@oh-my-pi/pi-tui/element';
import { currentTheme } from '@oh-my-pi/pi-tui/theme/runtime';
import { workspaceTools } from '../host/policy.ts';
import { teamToolNames, toolDisplay } from './tool-renderer.ts';

// Agent Hub and historical turn pickers resolve tools by name, without the
// extension hooks used in the live session. Reuse the same rows for both.
for (const name of teamToolNames) {
  const display = toolDisplay(name);
  const native = name === 'task' ? toolPresenter(name) : undefined;
  const nativeArgs = (args: unknown) => args && typeof args === 'object' && 'tasks' in args;
  const view = (args: unknown, state: ToolViewState, result?: ToolResult) => {
    const theme = currentTheme();
    const parts = [display.renderCall(args, state, theme)];
    if (result) parts.push(display.renderResult(result, state, theme));
    return {
      term: { look: 'legacy', boxed: true, parts },
      body: jsx('canvas', { paint: (width: number) => parts.flatMap(part => part.render(width)) }),
    };
  };
  registerToolPresenter(name, {
    merge: true,
    call: (args, state) => native && nativeArgs(args) ? native.call?.(args, state) : view(args, state),
    result: (result, state, args) => native && nativeArgs(args) ? native.result?.(result, state, args) : view(args, state, result),
  });
}

// The last block is the model's collaboration envelope, not file or command
// output. Never parse or replace a tool's own JSON, or mutate the stored result.
function noticeSummary(result: ToolResult) {
  const notices = (result.details as { conductorCollaboration?: { events: unknown[]; inbox: unknown[] } } | undefined)?.conductorCollaboration;
  if (!notices || !Array.isArray(notices.events) || !Array.isArray(notices.inbox)) return;
  const last = result.content.at(-1);
  if (last?.type !== 'text' || !last.text?.startsWith('{"conductorCollaboration":')) return;
  return `协作 · ${notices.events.length} 条变更 · ${notices.inbox.length} 条通知`;
}

for (const name of [...workspaceTools, 'wait']) {
  const native = toolPresenter(name);
  if (!native?.result) continue;
  const presenter: ToolPresenter = {
    ...native,
    result(result, state, args) {
      const text = noticeSummary(result);
      if (!text) return native.result!(result, state, args);
      const view = native.result!({ ...result, content: result.content.slice(0, -1) }, state, args);
      if (!view) return;
      const head = { ...view.head, meta: [...(view.head?.meta ?? []), text] };
      // The terminal read look paints code verbatim and draws notices separately.
      const warnings = view.term?.warnings;
      if (name === 'read' && Array.isArray(warnings)) {
        return { ...view, head, term: { ...view.term, warnings: [...warnings, { text, color: 'accent' }] } };
      }
      return { ...view, head };
    },
  };
  registerToolPresenter(name, presenter);
}
