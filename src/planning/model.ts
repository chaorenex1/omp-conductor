import type { PinnedInput } from './agreements.ts';
import type { TeamControl } from './control.ts';
import type { AttemptState, GoalPlan, LogicalGroup, MilestoneRef, PlanArtifact, PlanEdge, PlanOutput, PlanReview } from './plan.ts';
import type { WorkspaceState } from '../storage/workspace-store.ts';

export type Status = 'pending' | 'ready' | 'running' | 'blocked' | 'submitted' | 'reviewing' | 'approved' | 'verifying' | 'rework' | 'escalated' | 'done' | 'cancelled';
// Only the fields needed to export a completed format-1 goal.
export interface NativeGoal {
  backend: 'native';
  project: string;
  published?: string;
  repo: string;
  root: string;
}
export interface Spec {
  group?: string;
  title: string;
  taskSummary: string;
  reviewSummary: string;
  brief: string;
  role: string;
  reviewer: string;
  access: 'inspect' | 'produce';
  criteria: string[];
  resources: string[];
  depends: string[];
  roleSource?: 'catalog' | 'temporary';
  roleLabel?: string;
  covers?: string[];
  inputs?: MilestoneRef[];
  outputs?: PlanOutput[];
  generated?: string[];
  edges?: PlanEdge[];
  sharedResources?: string[];
  integrator?: string;
  priority?: number;
  required?: boolean;
  decisionRefs?: string[];
  blockedByDecisions?: string[];
  phase?: Assignment['phase'];
  successorOf?: string;
  submissionCheck?: string;
}
export interface Assignment {
  id: string;
  member: string;
  role: string;
  session: string;
  phase: 'work' | 'review' | 'verify';
  group?: string;
  sid?: string;
  cwd?: string;
  generation?: number;
  version: number;
  attemptId?: string;
  authRev?: number;
  runEpoch?: number;
  parentSid?: string;
  rootIdentity?: string;
  state?: AttemptState;
  roleSource?: Spec['roleSource'];
  roleLabel?: string;
  conditionRevisions?: Record<string, number>;
  inputVersions?: PinnedInput[];
  controlRevision?: number;
  review?: PlanReview;
  reservedUntil?: number;
}
export interface Report {
  outcome: 'submit' | 'pass' | 'reject' | 'blocked';
  summary: string;
  evidence: string[];
}
export interface RecordEntry extends Assignment {
  report?: Report;
  reason?: string;
}
export interface Ticket extends Spec {
  id: string;
  status: Status;
  version: number;
  failures: number;
  reason?: string;
  active?: Assignment;
  history: RecordEntry[];
  groupId?: string;
  readySeq?: number;
  pendingCancellation?: string;
  planArtifacts?: Record<string, PlanArtifact>;
  review?: PlanReview;
  submissionCheckDigest?: string;
}
export interface Coordinator {
  member: string;
  session: string;
  parent: string;
  childSession?: string;
  state: 'starting' | 'running' | 'stopped';
}
export interface TeamPhase {
  phase: string;
  items: {
    task: string;
    status: 'pending' | 'in_progress' | 'completed' | 'blocked' | 'abandoned';
    reason?: string;
  }[];
}
export interface TeamPlan {
  member: string;
  ticket?: string;
  group?: string;
  phase: 'coordinator' | Assignment['phase'];
  updatedAt: number;
  list: TeamPhase[];
}
export interface Board {
  coordinator?: Coordinator;
  todos?: TeamPlan[];
  native?: NativeGoal;
  groups?: LogicalGroup[];
  goalPlan?: GoalPlan;
  planSeq?: number;
  control?: TeamControl;
  workspace?: WorkspaceState;
  goal: string;
  paused: boolean;
  closed: boolean;
  decisions: string[];
  tickets: Ticket[];
}
