import type { Board } from '../src/planning/model.ts';
import { beginNativeAttempt } from '../src/planning/plan.ts';

export function beginExecution(board: Board, input: { name: string; parentSid: string; parentMember?: string; role?: string;
  member?: string; callId?: string; spawnKey?: string }) {
  const workspace = board.workspace;
  const { name, parentSid, parentMember = workspace?.coordinatorMember ?? 'main.Coordinator', role = 'task', member,
    callId = crypto.randomUUID(), spawnKey = crypto.randomUUID() } = input;
  if (workspace && workspace.coordinator?.session === parentSid) workspace.coordinatorMember ??= parentMember;
  return beginNativeAttempt(board, { name, parentSid, parentMember, role, member, callId, spawnKey });
}
