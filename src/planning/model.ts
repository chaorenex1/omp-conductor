import type { TeamControl } from './control.ts';
import type { AttemptState, GoalPlan, GoalVersion, LogicalGroup, MilestoneRef, PinnedInput, PlanArtifact, PlanEdge, PlanOutput,
  SharedAssignment } from './plan.ts';
import type { WorkspaceState } from '../storage/workspace-store.ts';
import type { SupervisionState } from '../supervision/reports.ts';

export type Status = 'pending' | 'ready' | 'running' | 'blocked' | 'submitted' | 'rework' | 'done' | 'cancelled';
export type TicketRecordStatus = 'pending' | 'in_progress' | 'blocked' | 'completed' | 'cancelled';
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
  name: string;
  title: string;
  brief: string;
  access: 'inspect' | 'produce';
  criteria: string[];
  resources: string[];
  depends: string[];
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
  successorOf?: string;
  submissionCheck?: string;
}
export interface Assignment {
  id: string;
  member: string;
  role: string;
  task?: string;
  context?: string;
  session: string;
  phase: 'work';
  group?: string;
  sid?: string;
  cwd?: string;
  generation?: number;
  version: number;
  roleSource?: { kind: 'task' | 'agent'; name: string; source?: string; digest?: string };
  goalRevision?: number;
  revokedByGoalRevision?: number;
  attemptId?: string;
  authRev?: number;
  runEpoch?: number;
  parentSid?: string;
  rootIdentity?: string;
  state?: AttemptState;
  conditionRevisions?: Record<string, number>;
  inputVersions?: PinnedInput[];
  controlRevision?: number;
  reservedUntil?: number;
  nativeJob?: { id: string; generation?: number };
}
export interface Report {
  outcome: 'submit' | 'blocked';
  summary: string;
  evidence: string[];
  /** When present, summary and evidence are bounded previews of an immutable report. */
  detail?: { digest: string };
}
export interface RecordEntry extends Assignment {
  report?: Report;
  reason?: string;
  batchId?: string;
  settledInputs?: true;
}
export interface Execution {
  id: string;
  name: string;
  groupId: string;
  planningGroupId?: string;
  status: Status;
  version: number;
  reason?: string;
  active?: SharedAssignment;
  history: RecordEntry[];
  spawn?: { parentSid: string; callId: string; key: string };
}
export interface TicketRecord {
  id: string;
  name: string;
  title: string;
  brief: string;
  groupId?: string;
  depends: string[];
  assignee?: string | null;
  progress?: string | null;
  executionIds?: string[];
  attemptIds?: string[];
  handoffIds?: string[];
  recordStatus?: TicketRecordStatus;
  recordRev?: number;
  recordBy?: string;
  recordEpoch?: number;
  reason?: string;
  migrationWarning?: string;
}
export interface Ticket extends Spec {
  id: string;
  status: Status;
  recordStatus?: TicketRecordStatus;
  recordRev?: number;
  recordBy?: string;
  version: number;
  reason?: string;
  active?: Assignment;
  history: RecordEntry[];
  groupId?: string;
  pendingCancellation?: string;
  planArtifacts?: Record<string, PlanArtifact>;
  outputGenerations?: Record<string, number>;
  submissionCheckDigest?: string;
}
export interface Coordinator {
  member: string;
  session: string;
  parent: string;
  childSession?: string;
  state: 'starting' | 'running' | 'stopped';
}
interface TeamItem {
  task: string;
  status: 'pending' | 'in_progress' | 'completed' | 'blocked' | 'abandoned';
  reason?: string;
}
export interface TeamPhase {
  phase: string;
  items: (TeamItem & { itemId: string })[];
}
export interface LegacyTeamPlan {
  member: string;
  ticket?: string;
  group?: string;
  phase: 'coordinator' | Assignment['phase'];
  updatedAt: number;
  runEpoch?: number;
  attemptId?: string;
  list: { phase: string; items: TeamItem[] }[];
}
export interface TeamPlan extends Omit<LegacyTeamPlan, 'list'> {
  executionId?: string;
  ownerKey: string;
  revision: number;
  runEpoch: number;
  legacy?: boolean;
  list: TeamPhase[];
}
export interface Board {
  coordinator?: Coordinator;
  todos?: (TeamPlan | LegacyTeamPlan)[];
  native?: NativeGoal;
  groups?: LogicalGroup[];
  goalPlan?: GoalPlan;
  goalHistory?: GoalVersion[];
  dispatchHistory?: {
    runEpoch: number; teamName?: string; teamTask: string; projectGoal: string; goalRevision?: number;
    snapshot?: {
      updatedAt?: number; head?: string; realRev?: string; coordinator?: string; role?: string; failure?: string;
      feedbackCount: number; tickets: TicketRecord[]; delivery?: Board['teamDelivery'];
      groups?: Pick<LogicalGroup, 'groupId' | 'name' | 'head' | 'kind' | 'purpose'>[];
    };
  }[];
  planSeq?: number;
  control?: TeamControl;
  supervision?: SupervisionState;
  workspace?: WorkspaceState;
  goal: string;
  projectGoal?: string;
  paused: boolean;
  closed: boolean;
  decisions: string[];
  tickets: TicketRecord[];
  executions?: Execution[];
}
