import type { PinnedInput } from './agreements.ts';
import type { TeamControl } from './control.ts';
import type { AttemptState, GoalPlan, LogicalGroup, MilestoneRef, PlanArtifact, PlanEdge, PlanOutput, PlanReview } from './plan.ts';
import type { WorkspaceState } from './workspace-store.ts';

export type Status = 'pending' | 'ready' | 'running' | 'blocked' | 'submitted' | 'reviewing' | 'approved' | 'verifying' | 'rework' | 'escalated' | 'done' | 'cancelled';
export interface NativeGoal {
  backend: 'native';
  groups?: WorkGroup[];
  project: string;
  main: string; // Expected publication at project start.
  branch: string;
  head: string; // Last integration that passed verification.
  publishing?: boolean;
  published?: string;
  conflictingMain?: string;
  isolation?: {
    configuredBackend: string;
    parent: 'project' | 'seed';
    seedReason?: string;
  };
  repo: string;
  root: string;
}
export interface Revision {
  branch: string;
  base: string;
  head: string;
}
export interface IsolationReceipt {
  requestedBackend: string;
  actualBackend: string;
  fellBack: boolean;
  fallbackReason: string | null;
}
export interface GroupLease {
  member: string;
  owner: string;
  generation: number;
  phase: Assignment['phase'];
  state: 'granted' | 'active' | 'closed';
  sid?: string;
  cwd?: string;
  pid?: number;
  isolation?: IsolationReceipt;
  dispatched?: boolean;
}
export interface WorkGroup {
  name: string;
  status: 'open' | 'reviewing' | 'approved' | 'verifying' | 'blocked' | 'done' | 'discarded';
  source?: { branch: string; head: string };
  revision?: Revision;
  frozen?: Revision;
  candidate?: Revision;
  inputs?: string[];
  reason?: string;
  lease?: GroupLease;
  previousLeases?: GroupLease[];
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
  id: string; // ticket
  member: string; // Unique AgentName-TaskSummary[-N] handle sent to omp.
  role: string;
  session: string;
  phase: 'work' | 'review' | 'verify';
  revision?: Revision;
  start?: string;
  commits?: string[];
  group?: string;
  sid?: string;
  cwd?: string;
  isolation?: IsolationReceipt;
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
export interface TeamMessage {
  from: string;
  to: string;
  text: string;
  at: number;
  kind: 'peer' | 'feedback' | 'question' | 'progress';
  feedbackId?: number; // One-based position in the append-only project message log.
  decision?: number; // Index in this goal's decisions, for feedback only.
  followUp?: number; // Index of the subsequent coordinator progress message.
}
export interface TeamReport {
  at: number;
  text: string;
  key: string;
  urgent: boolean;
}
export interface Board {
  coordinator?: Coordinator;
  todos?: TeamPlan[];
  messages?: TeamMessage[];
  reports?: TeamReport[];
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
export interface Store {
  view(): Board; // empty goal if not initialized
  revision(): number;
  claimCoordinator(session: string, parent: string): Coordinator;
  connectCoordinator(member: string, childSession: string): void;
  stopCoordinator(member: string, reason: string): void;
  updateTodo(member: string, change: (plan: TeamPlan) => void): TeamPlan;
  addReport(report: TeamReport, member: string): boolean;
  message(message: TeamMessage, feedbackIds?: number[]): void;
  start(goal: string, native?: NativeGoal): void;
  pause(paused: boolean): void;
  decide(note: string, feedbackIds?: number[]): void;
  group(name: string, from?: string, at?: string): void;
  discard(name: string, reason: string): void;
  create(spec: Spec): string;
  revise(id: string, spec: Spec): void;
  reserve(ids: string[], session: string): Assignment[];
  attachGroup(member: string, parent: string, sid: string, cwd: string, pid: number, isolation?: IsolationReceipt): GroupLease;
  startBatch(member: string, sid: string): Assignment[];
  bindExpert(member: string, parent: string, sid: string, cwd: string, isolation?: IsolationReceipt): void;
  bind(member: string, revision: Revision): void;
  checkpoint(member: string, sid: string, expected: string, head: string): void;
  report(member: string, result: Report, expected?: string, sid?: string, finalHead?: string): void;
  interrupt(member: string, reason: string, conflict?: boolean): void;
  unblock(id: string, reason: string): void;
  cancel(id: string, reason: string): void;
  beginPublish(): NativeGoal;
  archiveConflict(firstTicket: string, currentMain: string, reason: string): void;
  finish(published?: string): void;
  close(): void; // release db handle
}
