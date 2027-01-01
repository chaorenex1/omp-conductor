import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { WorkspaceStatus } from '../workspace/workspace.ts';

export function registerMountedSearchHealth(pi: ExtensionAPI,
  // undefined: not the routed caller. null: routed caller, but the sample could not be verified.
  observe: (ctx: ExtensionContext) => Promise<WorkspaceStatus['views'][string] | null | undefined>) {
  const searches = { grep: true, ast_grep: true, glob: true, find: true };
  const pending = new Map<string, { name: string; parent?: string; faultSeq: number | null; readRefusals: number }>();

  // The native wrapper emits this only after rewrites and approval. Do not
  // re-run the search or probe any of its input paths.
  pi.on('tool_call_final', async (event, ctx) => {
    const { toolName, toolCallId } = event;
    if (!Object.hasOwn(searches, toolName)) return;
    const view = await observe(ctx);
    if (view !== undefined) pending.set(toolCallId, { name: toolName, parent: event.parentToolCallId,
      faultSeq: view === null ? null : view.ioFault?.seq ?? 0, readRefusals: view?.readRefusals ?? 0 });
  });
  pi.on('tool_result', async (event, ctx) => {
    if (!Object.hasOwn(searches, event.toolName)) return;
    const before = pending.get(event.toolCallId);
    if (before && (event.toolName !== before.name || event.parentToolCallId !== before.parent)) return;
    if (before) pending.delete(event.toolCallId);
    if (event.isError) return;

    const view = await observe(ctx);
    if (view === undefined) return;
    let diagnostic: string;
    if (!before || before.faultSeq === null || view === null) {
      diagnostic = 'WORKSPACE_SEARCH_UNVERIFIED: The mounted view could not be verified at both search boundaries.';
    } else {
      const fault = view.ioFault;
      const freshFault = fault && fault.seq > before.faultSeq;
      if (freshFault && fault.operation === 'read') {
        diagnostic = 'WORKSPACE_IO_FAULT: The mounted view reported a read I/O fault during the search. ' +
          'The provider cannot attribute the fault to a specific call.';
      } else if ((view.readRefusals ?? 0) > before.readRefusals) {
        diagnostic = 'WORKSPACE_RESOURCE: The mounted view refused a read or directory query during the search.';
      } else if (freshFault && fault.seq > before.faultSeq + 1) {
        // Only the latest branch fault is available; an earlier one may have been a read.
        diagnostic = 'WORKSPACE_SEARCH_UNVERIFIED: The mounted view reported multiple I/O faults during the search. ' +
          'The provider reports only the latest, so read coverage could not be verified.';
      } else return;
    }
    const text = `${diagnostic} Results may be incomplete; an empty result does not establish absence.\n`;
    // Cursor's structured grep success cannot carry diagnostic prose.
    return { isError: true, content: [{ type: 'text', text }, ...event.content] };
  });
  // A later final-call hook can veto a search before any result event exists.
  // Nested searches can outlive the turn when their parent is backgrounded.
  pi.on('turn_end', () => {
    for (const [id, call] of pending) if (call.parent === undefined) pending.delete(id);
  });
  pi.on('session_shutdown', () => { pending.clear(); });
}
