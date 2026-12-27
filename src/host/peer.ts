import { AgentRegistry, type AgentRef } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import { AgentLifecycleManager, type AgentLifecycleApi } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import { readSessionHeaderIdSync } from '@oh-my-pi/pi-coding-agent/session/session-header-id';
import { attemptSuperseded } from '../planning/control.ts';
import type { Assignment, Board } from '../planning/model.ts';
import { executions, requireActiveAttempt, type SharedAssignment } from '../planning/plan.ts';
import type { DelegatedPeer } from './route.ts';

export function currentExpertAttempt(board: Board, claim: Assignment, sid: string, parent: string): SharedAssignment {
  const ws = board.workspace;
  if (!ws || board.closed || ws.recovery || board.delivery?.state === 'pending' ||
      ws.coordinator?.session !== claim.parentSid || ws.coordinatorMember !== parent || ws.runEpoch !== claim.runEpoch ||
      board.control?.mode === 'stopped' || board.control?.mode === 'stopping' || attemptSuperseded(board, { id: claim.id }, claim)) {
    throw new Error('The expert is no longer authorized for communication in this workspace run.');
  }
  return requireActiveAttempt(board, claim, sid);
}

export function exactNativeRef(member: string, sid: string, cwd: string, parent?: string, generation?: number): AgentRef | undefined {
  const ref = AgentRegistry.global().get(member);
  if (!ref || ref.status === 'aborted' || ref.runsElsewhere || ref.kind !== (parent ? 'sub' : 'main') ||
      ref.parentId !== parent || (generation !== undefined && ref.generation !== generation)) return;
  if (ref.session) {
    if (ref.session.sessionManager.getSessionId() !== sid || ref.session.sessionManager.getCwd() !== cwd) return;
  } else if (ref.status !== 'parked' || !ref.sessionFile ||
      generation === undefined && readSessionHeaderIdSync(ref.sessionFile) !== sid) return;
  return ref;
}

export function delegatedNativeRef(peer: DelegatedPeer | undefined, expertSid: string, cwd: string, outerCallId?: string) {
  if (!peer || peer.expertSid !== expertSid || peer.cwd !== cwd ||
      outerCallId !== undefined && peer.outerCallId !== outerCallId) return;
  const ref = exactNativeRef(peer.member, peer.sid, cwd, peer.parent, peer.generation);
  if (ref?.session && ref.status !== 'parked') return ref;
}

export function hasExpertWakePath(ref: AgentRef) {
  if (!ref.sessionFile) return false;
  const lifecycle: AgentLifecycleApi & { hasConductorWarmReviver?(id: string, expected: AgentRef): boolean } =
    AgentLifecycleManager.global();
  return lifecycle.hasConductorWarmReviver?.(ref.id, ref) === true;
}

export function nativePeerContext(permitted: boolean, hasWrite: boolean) {
  if (!hasWrite) return 'Native team IRC is unavailable: OMP did not enable write for this session.';
  return permitted
    ? 'Native team IRC is available through write to exact current teammates listed on the board.'
    : 'Native team IRC is unavailable under the host peer-messaging policy for this session.';
}

export function workspacePeer(board: Board, root: string, member: string): AgentRef | undefined {
  const ws = board.workspace;
  if (!ws?.coordinator || board.closed || ws.recovery || board.delivery?.state === 'pending') return;
  const coordinator = ws.coordinatorMember;
  if (member === coordinator) {
    const ref = AgentRegistry.global().get(member);
    return ref?.parentId && exactNativeRef(member, ws.coordinator.session, root, ref.parentId) || undefined;
  }
  const claim = executions(board).find(execution => execution.active?.member === member)?.active;
  if (!claim?.sid || !claim.cwd || !coordinator || ws.provider?.state !== 'mounted') return;
  currentExpertAttempt(board, claim, claim.sid, coordinator);
  const ref = exactNativeRef(member, claim.sid, claim.cwd, coordinator);
  return ref?.status === 'parked' && !hasExpertWakePath(ref) ? undefined : ref;
}

