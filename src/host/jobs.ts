import type { AsyncJob, AsyncJobManagerApi } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { ledger, unfinished, type OperationJob } from '../workspace/checkpoints.ts';
import { endOperation } from '../collaboration/contributions.ts';
import type { Assignment } from '../planning/model.ts';
import { shellJobKey } from './boundary.ts';
import type { Workspace } from '../workspace/workspace.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

interface JobFact {
  id: string;
  generation: number;
  type: AsyncJob['type'];
  status: AsyncJob['status'];
  endTime?: number;
  agentId?: string;
  toolCallId?: string;
  origin?: AsyncJob['origin'];
  seen: number;
}

// A manager change supplies the authoritative rows, not the short recent
// slice emitted for rendering. Remember each terminal generation before OMP
// acknowledges its delivery and evicts the row.
export class NativeJobAudit {
  private readonly facts = new Map<string, JobFact>();
  private readonly latestGeneration = new Map<string, number>();
  private readonly nestedCalls = new Map<string, Set<string>>();
  private readonly nestedJobs = new Map<string, Map<string, number | undefined>>();
  private unsubscribe: () => void;
  private sequence = 0;

  constructor(readonly manager: AsyncJobManagerApi, readonly owner: string) {
    this.unsubscribe = manager.onJobsChanged(() => this.refresh());
    this.refresh();
  }

  refresh() {
    for (const row of this.manager.getAllJobs({ ownerId: this.owner })) {
      if (row.ownerId !== this.owner) continue;
      const key = `${row.id}/${row.generation}`;
      const latest = this.latestGeneration.get(row.id);
      if (latest === undefined || latest < row.generation) this.latestGeneration.set(row.id, row.generation);
      const previous = this.facts.get(key);
      if (previous?.endTime !== undefined && previous.status !== 'running') continue;
      this.facts.set(key, { id: row.id, generation: row.generation, type: row.type, status: row.status,
        endTime: row.endTime, agentId: row.agentId, toolCallId: row.toolCallId, origin: row.origin,
        seen: previous?.seen ?? ++this.sequence });
    }
  }

  mark() { this.refresh(); return this.sequence; }
  close() { this.unsubscribe(); }

  bindNestedCall(parent: string, callId: string) {
    let children = this.nestedCalls.get(parent);
    if (!children) this.nestedCalls.set(parent, children = new Set());
    children.add(callId);
  }

  reportNestedJobs(callId: string, ids: readonly string[]): void {
    this.refresh();
    let jobs = this.nestedJobs.get(callId);
    if (!jobs) this.nestedJobs.set(callId, jobs = new Map());
    for (const id of ids) if (!jobs.has(id)) jobs.set(id, this.latestGeneration.get(id));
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
    const eligible = (fact: JobFact) => fact.generation === (Object.hasOwn(generations, fact.id)
      ? generations[fact.id] : this.latestGeneration.get(fact.id));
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
      const declared = ids.has(fact.id) &&
        (!options.transferred || options.transferred.has(fact.id) || Object.hasOwn(generations, fact.id));
      // A call ID is only meaningful in the original expert's own session.
      const bornHere = options.after !== undefined && fact.seen > options.after && fact.toolCallId !== undefined &&
        (fact.toolCallId === callId || nativeCalls?.has(fact.toolCallId));
      if (declared || bornHere) admit(fact);
      else if (fact.origin === 'shellChild' && fact.toolCallId?.startsWith('conductor-shell-parent:')) {
        children ??= new Map();
        const list = children.get(fact.toolCallId);
        if (list) list.push(fact);
        else children.set(fact.toolCallId, [fact]);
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
  audit.refresh();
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