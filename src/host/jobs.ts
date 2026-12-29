import type { AsyncJob, AsyncJobManagerApi } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { ledger, unfinished, type OperationJob } from '../workspace/checkpoints.ts';
import { endOperation } from '../collaboration/contributions.ts';
import type { Assignment } from '../planning/model.ts';
import { shellJobKey, shellJobParent, type ShellJobParent } from './boundary.ts';
import type { Workspace } from '../workspace/workspace.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';
import type { PreparationJob } from './preparations.ts';

type JobIdentity = Pick<AsyncJob, 'id' | 'ownerId' | 'generation' | 'type' | 'status' | 'endTime' | 'agentId' | 'toolCallId' | 'origin'> &
  { settled?: true };
type JobFeed = AsyncJobManagerApi & { onConductorJobChanged?: (ownerId: string, listener: (job: JobIdentity) => void) => () => void };

interface JobFact {
  id: string;
  ownerId: string;
  generation: number;
  type: AsyncJob['type'];
  status: AsyncJob['status'];
  endTime?: number;
  agentId?: string;
  toolCallId?: string;
  parent?: ShellJobParent;
  seen: number;
}

// Remember exact lifecycle facts before OMP's delivery or eviction can remove
// a generation. The Worker feed carries the fact, not a hint to query rows later.
export class NativeJobAudit {
  private readonly facts = new Map<string, JobFact>();
  private readonly latestGeneration = new Map<string, number>();
  private readonly reusedIds = new Set<string>();
  private readonly nestedCalls = new Map<string, Set<string>>();
  private readonly nestedJobs = new Map<string, Map<string, number | undefined>>();
  private readonly watched = new Map<string, (fact: JobFact) => void>();
  private readonly listeners = new Set<(fact: JobFact) => void>();
  private readonly cancelling = new Set<number>();
  private readonly unsubscribe: () => void;
  private sequence = 0;
  private closed = false;

  constructor(readonly manager: JobFeed, readonly owner: string) {
    this.unsubscribe = manager.onConductorJobChanged?.(owner, row => this.record(row)) ??
      manager.onJobsChanged((id?: string) => {
        if (id === undefined) this.refresh();
        else {
          const row = manager.getJob(id);
          if (row && !row.foreground) this.observe(row);
        }
      });
    this.refresh();
  }

  private record(row: JobIdentity, settled = row.settled === true) {
    if (this.closed || row.ownerId !== this.owner) return;
    const key = shellJobKey(row.id, row.generation);
    const latest = this.latestGeneration.get(row.id);
    if (latest !== undefined && latest !== row.generation) this.reusedIds.add(row.id);
    if (latest === undefined || latest < row.generation) this.latestGeneration.set(row.id, row.generation);
    const previous = this.facts.get(key);
    // Shell process exit may set endTime before its native runner finishes.
    const endTime = row.status === 'running' || row.status === 'cancelled' && !settled ? undefined : row.endTime;
    // An explicit read can see the terminal before an older queued Worker event.
    if (previous && (previous.status !== 'running' && row.status === 'running' ||
        previous.endTime !== undefined ||
        previous.endTime === endTime && previous.status === row.status)) return;
    const fact = { id: row.id, ownerId: this.owner, generation: row.generation, type: row.type, status: row.status,
      endTime, agentId: row.agentId, toolCallId: row.toolCallId,
      parent: row.origin === 'shellChild' ? shellJobParent(row.toolCallId) : undefined,
      seen: previous?.seen ?? ++this.sequence };
    this.facts.set(key, fact);
    this.watched.get(key)?.(fact);
    for (const listener of this.listeners) listener(fact);
  }

  private observe(row: AsyncJob) {
    if (this.closed || row.ownerId !== this.owner) return;
    this.record(row);
    if (row.status !== 'cancelled' || this.manager.onConductorJobChanged || this.settledGeneration(row.id, row.generation) ||
        this.cancelling.has(row.generation)) return;
    this.cancelling.add(row.generation);
    void row.promise.then(() => {
      this.cancelling.delete(row.generation);
      this.record(row, true);
    });
  }

  refresh() {
    for (const row of this.manager.getAllJobs({ ownerId: this.owner })) this.observe(row);
  }

  onChange(listener: (fact: JobFact) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  mark() { this.refresh(); return this.sequence; }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.watched.clear();
    this.listeners.clear();
    this.cancelling.clear();
  }

  watchTask(job: AsyncJob, update: (fact: JobFact) => void) {
    const current = this.manager.getJob(job.id);
    if (job.type !== 'task' || job.ownerId !== this.owner || current?.generation !== job.generation ||
        current.ownerId !== job.ownerId || current.type !== job.type || current.toolCallId !== job.toolCallId || current.agentId !== job.agentId) {
      throw new Error('The original native task registration no longer matches its owner and generation.');
    }
    const key = shellJobKey(job.id, job.generation);
    if (this.watched.has(key)) throw new Error('The native task generation already has a preparation.');
    this.watched.set(key, update);
    return () => { if (this.watched.get(key) === update) this.watched.delete(key); };
  }

  async taskSettlement(job: AsyncJob): Promise<PreparationJob | undefined> {
    const manager = this.manager as AsyncJobManagerApi & {
      observeConductorSettlement?: (id: string, generation: number, ownerId: string) => Promise<PreparationJob | undefined>;
    };
    if (job.ownerId !== this.owner) throw new Error('Cannot observe the terminal result of an unowned native task.');
    if (manager.observeConductorSettlement) return manager.observeConductorSettlement(job.id, job.generation, this.owner);
    await job.promise;
    this.refresh();
    const observed = this.facts.get(shellJobKey(job.id, job.generation));
    const result = observed?.endTime !== undefined && observed.status !== 'running' ? observed : job;
    if (result.endTime === undefined || result.status === 'running') return;
    return { id: job.id, ownerId: this.owner, generation: job.generation, status: result.status, endTime: result.endTime };
  }

  settledGeneration(id: string, generation: number) {
    const fact = this.facts.get(shellJobKey(id, generation));
    return fact?.endTime !== undefined && fact.status !== 'running';
  }

  isTransferred(fact: JobFact, generations: ReadonlyMap<string, number>) {
    let job = fact;
    for (;;) {
      if (generations.get(job.id) === job.generation) return true;
      const parent = job.parent && this.facts.get(job.parent.key);
      if (!parent || parent.generation >= job.generation) return false;
      job = parent;
    }
  }

  bindNestedCall(parent: string, callId: string) {
    let children = this.nestedCalls.get(parent);
    if (!children) this.nestedCalls.set(parent, children = new Set());
    children.add(callId);
  }

  reportNestedJobs(callId: string, ids: readonly string[]): void {
    this.refresh();
    let jobs = this.nestedJobs.get(callId);
    if (!jobs) this.nestedJobs.set(callId, jobs = new Map());
    const calls = this.nestedCalls.get(callId);
    for (const id of ids) if (!jobs.has(id)) {
      let generation: number | undefined;
      for (const fact of this.facts.values()) {
        if (fact.id !== id) continue;
        const foreground = fact.parent?.foreground;
        const toolCallId = foreground?.ownerId === this.owner ? foreground.callId : fact.toolCallId;
        if (!toolCallId || toolCallId !== callId && !calls?.has(toolCallId)) continue;
        if (generation !== undefined) { generation = undefined; break; }
        generation = fact.generation;
      }
      jobs.set(id, generation);
    }
  }

  finishOperation(callId: string) {
    this.nestedCalls.delete(callId);
    this.nestedJobs.delete(callId);
  }

  taskForCall(member: string, callId: string) {
    for (const fact of this.facts.values()) {
      if (fact.type === 'task' && fact.agentId === member && fact.toolCallId === callId) return fact;
    }
  }

  operationEvidence(callId: string, known: OperationJob, options: { after?: number; transferred?: ReadonlySet<string> } = {}): OperationJob {
    const ids = new Set(known.ids);
    const generations = { ...known.generations };
    const reported = options.transferred ? undefined : this.nestedJobs.get(callId);
    if (reported) for (const [id, generation] of reported) {
      ids.add(id);
      if (generation !== undefined && !Object.hasOwn(generations, id)) generations[id] = generation;
    }
    const terminal = new Map((known.terminal ?? []).map(fact => [fact.id, fact]));
    let discovered = false;
    let children: Map<string, JobFact[]> | undefined;
    const nativeCalls = this.nestedCalls.get(callId);
    const bornHere = (fact: JobFact) => options.after !== undefined && fact.seen > options.after &&
      fact.toolCallId !== undefined && (fact.toolCallId === callId || nativeCalls?.has(fact.toolCallId));
    // A later, unrelated job can reuse a preferred ID before a Worker reads
    // its original terminal. Resolve the exact operation window before using
    // the current generation as an unscoped hint.
    const scoped = new Map<string, number | undefined>();
    if (options.after !== undefined) for (const fact of this.facts.values()) {
      if (!bornHere(fact) || Object.hasOwn(generations, fact.id)) continue;
      if (scoped.has(fact.id)) {
        scoped.set(fact.id, undefined);
        ids.add(fact.id);
      } else scoped.set(fact.id, fact.generation);
    }
    const eligible = (fact: JobFact) => fact.generation === (Object.hasOwn(generations, fact.id)
      ? generations[fact.id] : scoped.has(fact.id) ? scoped.get(fact.id) : this.latestGeneration.get(fact.id));
    const admit = (fact: JobFact) => {
      discovered = true;
      ids.add(fact.id);
      generations[fact.id] = fact.generation;
      if (fact.endTime !== undefined && fact.status !== 'running' && !terminal.has(fact.id)) {
        terminal.set(fact.id, { id: fact.id, owner: this.owner, status: fact.status, endTime: fact.endTime });
      }
    };
    for (const fact of this.facts.values()) {
      if (!eligible(fact)) continue;
      // An operation-window mark, exact generation, or unambiguous owned
      // declaration can carry attribution. An unproven nested receipt cannot.
      const exact = Object.hasOwn(generations, fact.id);
      const declared = ids.has(fact.id) && (exact || !options.transferred && !reported?.has(fact.id) &&
        (options.after !== undefined ? fact.seen > options.after : !this.reusedIds.has(fact.id)));
      if (declared || bornHere(fact)) admit(fact);
      else if (fact.parent) {
        children ??= new Map();
        const list = children.get(fact.parent.key);
        if (list) list.push(fact);
        else children.set(fact.parent.key, [fact]);
      }
    }
    // Set iteration visits added descendants, including when a child was
    // observed before its transferred parent. Every edge checks generation.
    if (children) for (const id of ids) {
      if (!Object.hasOwn(generations, id)) continue;
      const key = shellJobKey(id, generations[id]!);
      for (const child of children.get(key) ?? []) if (eligible(child)) admit(child);
    }
    return { ...known, owner: discovered || options.transferred?.size ? this.owner : known.owner,
      ids: [...ids], generations, terminal: [...terminal.values()] };
  }
}

export function operationJobResult({ ids, terminal, foregroundSuccess }: OperationJob): boolean | undefined {
  if (!terminal || !ids.length || !ids.every(id => terminal.some(fact => fact.id === id))) return;
  return foregroundSuccess === true && terminal.every(fact => fact.status === 'completed');
}

export async function reconcileNativeJobs(store: WorkspaceStore, workspace: Workspace, attempt: Assignment,
  audit: NativeJobAudit, options: { marks?: ReadonlyMap<string, number>; transferred?: ReadonlySet<string> } = {}) {
  const calls = ledger(store, attempt.group!, tx => unfinished(tx).filter(call => call.phase === 'held' && call.job &&
    call.attempt.attemptId === attempt.attemptId && call.attempt.sid === attempt.sid));
  const unresolved = new Set<string>();
  for (const call of calls) {
    const old = call.job!;
    const transferred = options.transferred;
    // A transfer receipt names jobs but carries no generation. Retain unresolved IDs without borrowing a later owner row.
    const known = transferred ? { ...old, ids: old.ids.filter(id => old.generations?.[id] !== undefined) } : old;
    const acquired = audit.operationEvidence(call.callId, known, { after: options.marks?.get(call.callId), transferred });
    const missing = transferred ? [...new Set(calls.length === 1 ? [...old.ids, ...transferred] : old.ids)]
      .filter(id => !acquired.ids.includes(id)) : [];
    const next = missing.length ? { ...acquired, ids: [...acquired.ids, ...missing] } : acquired;
    const success = operationJobResult(next);
    if (success !== undefined) {
      await endOperation(store, workspace, call.attempt, call.callId, success, false, next);
      audit.finishOperation(call.callId);
    } else {
      unresolved.add(call.callId);
      if (!Bun.deepEquals(old, next)) await endOperation(store, workspace, call.attempt, call.callId, false, true, next);
    }
  }
  return unresolved;
}