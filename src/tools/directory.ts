import { exactNativeRef } from '../host/peer.ts';
import type { Board } from '../planning/model.ts';
import { executionMemberName, executions, executionStatus, teamMemberName } from '../planning/plan.ts';
import { teamNameOf } from '../storage/workspace-store.ts';

export interface DirectoryMember {
  member: string;
  role: string;
  task?: string;
  status: string;
  address?: string;
}

export interface DirectoryTeam {
  teamId: string;
  teamName?: string;
  goal: string;
  status: string;
  coordinator?: DirectoryMember;
  experts: DirectoryMember[];
}

// Persisted names outlive jobs and can be reused by a different Main. Only the
// current native session, in its admitted mount, is a message destination.
export function directoryTeam(board: Board, mainSid: string): DirectoryTeam {
  const ws = board.workspace!;
  const launch = ws.coordinatorLaunch;
  const owner = ws.coordinator;
  const member = ws.coordinatorMember ?? launch?.member;
  const control = board.control?.mode ?? (board.paused ? 'paused' : 'running');
  const status = board.closed ? 'closed' : control !== 'running' ? control
    : launch && launch.phase !== 'admitted' ? launch.phase : owner ? 'running' : 'offline';
  const lead = board.hostMainSid === mainSid && status === 'running' && !ws.recovery && owner && member &&
    launch?.phase === 'admitted' && launch.runEpoch === ws.runEpoch && launch.member === member && launch.cwd &&
    exactNativeRef(member, owner.session, launch.cwd, launch.parent);
  const teamName = teamNameOf(board);
  const coordinator = member ? { member: teamMemberName(member), role: launch?.role && launch.role !== 'task' ? launch.role : 'coordinator',
    task: board.goal, status, address: lead ? `agent://${member}` : undefined } : undefined;
  const experts: DirectoryMember[] = [];
  for (const execution of executions(board)) {
    const { active } = execution;
    const latest = active ?? execution.history.at(-1);
    if (latest?.runEpoch !== undefined && latest.runEpoch !== ws.runEpoch) continue;
    const state = executionStatus(execution, board);
    const ref = lead && active?.sid && active.cwd && active.state === 'active' && state === 'running' &&
      active.parentSid === owner?.session && active.runEpoch === ws.runEpoch &&
      exactNativeRef(active.member, active.sid, active.cwd, member);
    experts.push({ member: executionMemberName(execution), role: latest?.role ?? 'expert', task: latest?.task,
      status: ref ? ref.status : state, address: ref ? `agent://${ref.id}` : undefined });
  }
  return { teamId: ws.goalId, teamName, goal: board.goalPlan?.text ?? board.goal, status, coordinator, experts };
}
