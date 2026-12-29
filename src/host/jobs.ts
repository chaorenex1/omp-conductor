import type { AsyncJob, AsyncJobManagerApi } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { PreparationJob } from './preparations.ts';

type JobFact = PreparationJob & Pick<AsyncJob, 'type' | 'agentId' | 'toolCallId'>;
type JobIdentity = Omit<JobFact, 'ownerId'> & { ownerId?: string; settled?: true };
type JobFeed = AsyncJobManagerApi & {
  onConductorJobChanged?: (ownerId: string, listener: (job: JobIdentity) => void) => () => void;
  observeConductorSettlement?: (id: string, generation: number, ownerId: string) => Promise<PreparationJob | undefined>;
};

const keyOf = (id: string, generation: number) => `${generation}:${id}`;

/** Remember exact lifecycle facts before native delivery or eviction removes their generation. */
export class NativeJobAudit {
  private readonly facts = new Map<string, JobFact>();
  private readonly watched = new Map<string, (fact: JobFact) => void>();
  private readonly listeners = new Set<(fact: JobFact) => void>();
  private readonly cancelling = new Set<string>();
  private readonly unsubscribe: () => void;
  private closed = false;

  constructor(readonly manager: JobFeed, readonly owner: string) {
    this.unsubscribe = manager.onConductorJobChanged?.(owner, row => this.record(row)) ??
      manager.onJobsChanged((id?: string) => {
        if (id === undefined) this.refresh();
        else {
          const row = manager.getJob(id);
          if (row) this.observe(row);
        }
      });
    this.refresh();
  }

  private record(row: JobIdentity, settled = row.settled === true) {
    if (this.closed || row.ownerId !== this.owner) return;
    const { id, generation, status, type, agentId, toolCallId } = row;
    const key = keyOf(id, generation);
    const previous = this.facts.get(key);
    // A cancel is a request until the original native runner stops; a later
    // event must not replace an exact terminal observation with older evidence.
    const endTime = status === 'running' || status === 'cancelled' && !settled ? undefined : row.endTime;
    if (previous && (previous.endTime !== undefined || previous.status !== 'running' && status === 'running' ||
        previous.endTime === endTime && previous.status === status)) return;
    const fact = { id, generation, status, type, ownerId: this.owner, agentId, toolCallId, endTime };
    this.facts.set(key, fact);
    this.watched.get(key)?.(fact);
    for (const listener of this.listeners) listener(fact);
  }

  private observe(row: AsyncJob) {
    if (this.closed || row.ownerId !== this.owner) return;
    this.record(row);
    if (row.status !== 'cancelled' || this.manager.onConductorJobChanged || this.settledGeneration(row.id, row.generation)) return;
    const key = keyOf(row.id, row.generation);
    if (this.cancelling.has(key)) return;
    this.cancelling.add(key);
    const settle = () => { this.cancelling.delete(key); this.record(row, true); };
    void row.promise.then(settle, settle);
  }

  private refresh() {
    for (const row of this.manager.getAllJobs({ ownerId: this.owner })) this.observe(row);
  }

  onChange(listener: (fact: JobFact) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.watched.clear();
    this.listeners.clear();
    this.cancelling.clear();
    this.facts.clear();
  }

  watchTask(job: AsyncJob, update: (fact: JobFact) => void) {
    const current = this.manager.getJob(job.id);
    if (job.type !== 'task' || job.ownerId !== this.owner || current?.generation !== job.generation ||
        current.ownerId !== job.ownerId || current.type !== job.type || current.toolCallId !== job.toolCallId || current.agentId !== job.agentId) {
      throw new Error('The original native task registration no longer matches its owner and generation.');
    }
    const key = keyOf(job.id, job.generation);
    if (this.watched.has(key)) throw new Error('The native task generation already has a preparation.');
    this.watched.set(key, update);
    return () => { if (this.watched.get(key) === update) this.watched.delete(key); };
  }

  async taskSettlement(job: AsyncJob): Promise<PreparationJob | undefined> {
    if (job.ownerId !== this.owner || job.type !== 'task') throw new Error('Cannot observe an unowned native task.');
    if (this.manager.observeConductorSettlement) return this.manager.observeConductorSettlement(job.id, job.generation, this.owner);
    await job.promise;
    this.record(job, true);
    const result = this.facts.get(keyOf(job.id, job.generation));
    if (!result || result.endTime === undefined || result.status === 'running') return;
    return { id: result.id, ownerId: this.owner, generation: result.generation, status: result.status, endTime: result.endTime };
  }

  settledGeneration(id: string, generation: number) {
    const fact = this.facts.get(keyOf(id, generation));
    return fact?.endTime !== undefined && fact.status !== 'running';
  }
}
