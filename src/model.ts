export type Status = 'pending' | 'ready' | 'running' | 'blocked' | 'submitted' | 'reviewing' | 'approved' | 'verifying' | 'rework' | 'escalated' | 'done' | 'cancelled';
export interface LayerGoal {
  groups?: WorkGroup[];
  project: string;
  main: string; // Expected publication at project start.
  branch: string;
  head: string; // Last integration that passed verification.
  publishing?: boolean;
  published?: string;
  conflictingMain?: string;
}
export interface Revision {
  branch: string;
  base: string;
  head: string;
}
export interface WorkGroup {
  name: string;
  status: 'open' | 'reviewing' | 'approved' | 'verifying' | 'blocked' | 'done' | 'discarded';
  source?: { branch: string; head: string };
  revision?: Revision;
  frozen?: Revision;
  candidate?: Revision;
  inputs?: string[];
  // Concurrent commits may return to different OMP sessions in reverse order.
  pending?: Record<string, string>;
  reason?: string;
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
  version: number;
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
  layer?: LayerGoal;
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
  start(goal: string, layer?: LayerGoal): void;
  pause(paused: boolean): void;
  decide(note: string, feedbackIds?: number[]): void;
  group(name: string, from?: string, at?: string): void;
  discard(name: string, reason: string): void;
  create(spec: Spec): string;
  revise(id: string, spec: Spec): void;
  reserve(ids: string[], session: string): Assignment[];
  bind(member: string, revision: Revision): void;
  advance(member: string, parent: string, head: string): void;
  report(member: string, result: Report, expected?: string): void;
  interrupt(member: string, reason: string, conflict?: boolean): void;
  unblock(id: string, reason: string): void;
  cancel(id: string, reason: string): void;
  beginPublish(): LayerGoal;
  archiveConflict(firstTicket: string, currentMain: string, reason: string): void;
  finish(published?: string): void;
  close(): void; // release db handle
}
