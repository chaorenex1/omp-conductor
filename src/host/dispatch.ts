import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { TaskPendingJobs } from '@oh-my-pi/pi-coding-agent/task/settings';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { AgentLifecycleManager } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import { ContributionError, ledgerTransaction, recoverGroup, unfinished } from '../workspace/checkpoints.ts';
import { assertAttemptDrained, assertSelectionSnapshot, flushOperations, reconcileTerminalOperations } from '../collaboration/contributions.ts';
import { attemptSuperseded, confirmControlStopped, type FeedbackRecord } from '../planning/control.ts';
import type { Assignment, Board, Execution } from '../planning/model.ts';
import { beginNativeAttempt, closeAttempt, currentGoalContext, executions, logicalGroup, nativeAttemptGroup, planExecution, requireActiveAttempt,
  startAttempt, type SharedAssignment } from '../planning/plan.ts';
import { reconcileNativeJobs, type NativeJobAudit } from './jobs.ts';
import { assertHealthyView, serveProvider } from '../workspace/provider.ts';
import type { ExpertRoute, NativeTask } from './route.ts';
import { consumerWake, pendingBranches } from './wakes.ts';
import { watchRealInputs, type RealWatcher } from './real-watch.ts';
import { syncConsumers, syncGroup } from '../collaboration/sync.ts';
import { coordinatorNotices } from '../collaboration/collaboration.ts';
import { exactNativeRef, hasExpertWakePath } from './peer.ts';
import { mountWorkspace, WorkspaceError, type Workspace } from '../workspace/workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

type MountedView = { cwd: string; rootIdentity: string };

interface DispatchedChild {
  attempt: SharedAssignment;
  relay: { close(): void };
  callId: string;
  terminal?: true;
  returnedUnknown?: true;
  transferred?: ReadonlySet<string>;
  cancelRequested?: boolean;
  nativeGeneration?: number;
}

function handedOffAttempt(execution: Execution, child: DispatchedChild) {
  const bound = execution.active?.attemptId === child.attempt.attemptId ? execution.active
    : execution.history.findLast(attempt => attempt.attemptId === child.attempt.attemptId);
  if (bound?.sid && bound.runEpoch === child.attempt.runEpoch && bound.authRev === child.attempt.authRev &&
    bound.generation === child.attempt.generation && bound.group === child.attempt.group && bound.parentSid === child.attempt.parentSid) return bound;
}

export class WorkspaceOwner {
  provider?: Workspace;
  private mounting?: Promise<Workspace>;
  private readonly views = new Map<string, Promise<MountedView>>();
  private readonly children = new Map<string, DispatchedChild>();
  private closing = false;
  private watch?: { ctx: ExtensionContext; timer: ReturnType<ExtensionContext['setInterval']>;
    feedback?: (record: FeedbackRecord) => void; monitor?: (board: Board) => void;
    notice?: (text: string) => void | Promise<void> };
  private realWatcher?: RealWatcher;
  private realCursor?: number;
  private nativeSyncWake?: string;
  private feedbackCursor = 0;
  private goalRevision?: number;
  private noticeCursor?: number;
  private serviceIssue?: string;
  private reconciling?: Promise<void>;
  private pulse?: Promise<void>;
  private queuedPulse = false;
  private consumerPass?: Promise<void>;
  private queuedConsumerPass?: Promise<void>;
  private unwatchJobs?: () => void;
  private syncCursor?: string;
  private readonly syncWakes = new Map<string, number>();
  private preparing = 0;

  constructor(readonly store: WorkspaceStore, readonly root: string, readonly lease: WorkspaceLease,
    readonly member: string, readonly parent: string, readonly approval?: string, private readonly jobMode: TaskPendingJobs = 'block',
    private readonly jobs?: NativeJobAudit) {}

  private async openProvider() {
    const instance = crypto.randomUUID();
    this.store.mutate(board => { board.workspace!.provider = { state: 'starting', instance }; }, this.lease);
    let provider: Workspace;
    try {
      provider = await mountWorkspace(this.store.baseline(), this.lease.runEpoch, {
        instance,
        onSpawn: process => this.store.mutate(board => {
          board.workspace!.provider = { state: 'starting', instance, ...process };
        }, this.lease),
      });
    } catch (error) {
      this.store.clearProvider(this.lease, instance);
      throw error;
    }
    this.provider = provider;
    const status = await provider.status();
    this.store.mutate(board => {
      const registered = board.workspace!.provider;
      if (registered?.pid !== status.pid || registered.instance !== status.instance) {
        throw new WorkspaceError('PROVIDER_LOST', 'Mounted workspace does not match the registered child process.');
      }
      board.workspace!.provider = { state: 'mounted', pid: status.pid, instance: status.instance,
        identity: registered.identity, mountRoot: status.mountRoot, rootIdentity: status.rootIdentity };
    }, this.lease);
    return provider;
  }

  ensureProvider() {
    this.store.assertProduction(this.lease);
    if (this.closing) throw new Error('The workspace owner is draining.');
    this.mounting ??= this.openProvider().catch(error => {
      if (!this.provider) this.mounting = undefined;
      throw error;
    });
    return this.mounting;
  }

  observe(ctx: ExtensionContext, feedback?: (record: FeedbackRecord) => void, monitor?: (board: Board) => void,
    notice?: (text: string) => void | Promise<void>) {
    if (this.watch) return;
    const board = this.store.view();
    this.realCursor = board.realInputs?.length ?? 0;
    this.goalRevision = board.goalPlan?.revision;
    if (notice) {
      try { this.noticeCursor = coordinatorNotices(this.store).nextCursor; }
      catch { /* An unavailable notice stream must not stop supervision. */ }
    }
    this.watch = { ctx, timer: ctx.setInterval(() => {
      if (!this.pulse) this.kick();
    }, 150), feedback, monitor, notice };
    const unwatchJobs = this.jobs?.manager.onJobsChanged(() => this.kick());
    const unwatchAgents = AgentRegistry.global().onChange(event => {
      if (this.children.has(event.ref.id)) this.kick();
    });
    this.unwatchJobs = () => { unwatchJobs?.(); unwatchAgents(); };
    this.kick();
  }

  kick() {
    const ctx = this.watch?.ctx;
    if (!ctx || this.closing) return;
    if (this.pulse) { this.queuedPulse = true; return; }
    this.pulse = this.service(ctx).then(() => { this.serviceIssue = undefined; }, error => {
      const issue = String(error);
      if (issue !== this.serviceIssue) this.notice(`Workspace supervision failed: ${issue}`);
      this.serviceIssue = issue;
    }).finally(() => {
      this.pulse = undefined;
      if (this.queuedPulse) {
        this.queuedPulse = false;
        this.kick();
      }
    });
  }

  private notice(text: string) {
    const handler = this.watch?.notice;
    if (handler) void Promise.resolve().then(() => { if (!this.closing) return handler(text); }).catch(() => {});
  }

  private observeRealInputs(board: Board) {
    if (!board.closed && board.workspace?.baselineId && this.watch) {
      this.realWatcher ??= watchRealInputs(this.store, this.lease,
        { wake: () => this.kick(), notice: this.watch.notice }, this.realCursor);
      this.realWatcher.refresh(board);
    }
  }

  private async service(ctx: ExtensionContext) {
    const beforeDrain = this.store.view();
    if (beforeDrain.delivery?.state === 'pending' || beforeDrain.workspace?.recovery) return;
    const revision = beforeDrain.goalPlan?.revision;
    if (revision !== undefined && revision !== this.goalRevision) {
      this.goalRevision = revision;
      const affected = executions(beforeDrain).flatMap(execution =>
        execution.active && attemptSuperseded(beforeDrain, execution, execution.active) ? [execution.name] : []);
      this.notice(`The current goal is now revision ${revision}. Read project view for effective requirements.` +
        (affected.length ? ` Stale expert attempts are draining: ${affected.join(', ')}.` : ''));
    }
    this.observeRealInputs(beforeDrain);
    if (!beforeDrain.closed && this.jobs) this.cancelRevokedTransfers(ctx, beforeDrain);
    await this.reconcile();
    const board = this.store.view();
    if (this.closing || board.closed || board.delivery?.state === 'pending') return;
    this.watch?.monitor?.(board);
    if (this.watch?.notice) {
      try {
        const { items, nextCursor } = coordinatorNotices(this.store, this.noticeCursor);
        this.noticeCursor = nextCursor;
        if (items.length) this.notice(items.map(item =>
          `${item.groupId}: ${item.summary}`).join('\n'));
      } catch { /* The read-only notification projection does not gate sync or dispatch. */ }
    }
    const notify = this.watch?.feedback;
    if (notify) for (const record of board.control?.feedback ?? []) {
      if (record.feedbackId <= this.feedbackCursor) continue;
      if (!record.delivered) notify(record);
      this.feedbackCursor = record.feedbackId;
    }
    if (executions(board).some(execution => execution.active && attemptSuperseded(board, execution, execution.active)) ||
        board.control?.mode === 'stopping') {
      await this.stopRevoked(ctx, board.control?.mode === 'stopping');
    }
    const wake = consumerWake(this.store, this.lease);
    const changed = wake?.key !== this.syncCursor;
    this.syncCursor = wake?.key;
    if (!wake) {
      this.syncWakes.clear();
      this.nativeSyncWake = undefined;
      return;
    }
    // A native handle may drain without a tool or ledger release. Only
    // observe affected views; a stable busy snapshot does not spin the sync pass.
    const live = wake.waiting.length && this.provider ? (await this.provider.status()).views : undefined;
    const native = live && JSON.stringify(wake.waiting.flatMap(({ groupId }) => {
      const view = live[groupId];
      return view ? [[groupId, view.generation, view.seq, Boolean(view.writableHandles)]] : [];
    }));
    const nativeReleased = native !== this.nativeSyncWake && live && wake.waiting.some(({ groupId }) =>
      live[groupId]?.writableHandles === 0);
    this.nativeSyncWake = native;
    if (changed || nativeReleased || wake.available.some(item => item.version > (this.syncWakes.get(item.groupId) ?? 0))) {
      for (const item of wake.available) this.syncWakes.set(item.groupId, item.version);
      await this.syncConsumerViews();
    }
  }

  private syncConsumerViews(): Promise<void> {
    // Only share a pass that has not read its inputs yet. Publications must
    // observe a new pass even if an older one is inside a provider operation.
    if (this.closing) return Promise.resolve();
    if (this.queuedConsumerPass) return this.queuedConsumerPass;
    const pass = Promise.resolve(this.consumerPass).catch(() => {}).then(async () => {
      this.queuedConsumerPass = undefined;
      if (!this.closing) await syncConsumers(this.store, this.provider, { lease: this.lease, waitForSafePoint: false });
    }).finally(() => {
      if (this.consumerPass === pass) this.consumerPass = undefined;
    });
    return this.consumerPass = this.queuedConsumerPass = pass;
  }

  private cancelTransferred(ctx: ExtensionContext, attempt: Assignment, transferred: ReadonlySet<string>) {
    const audit = this.jobs!;
    const calls = this.store.read((board, db) =>
      unfinished(ledgerTransaction(board, db, attempt.group!), attempt.attemptId)
        .filter(call => call.phase === 'held' && call.attempt.sid === attempt.sid && call.job));
    for (const call of calls) {
      const known = call.job!;
      // The task result identifies transferred IDs; the original ledger window proves which job generation wrote.
      const evidence = audit.operationEvidence(call.callId, { ...known,
        ids: known.ids.filter(id => known.generations?.[id] !== undefined) }, { transferred });
      for (const id of evidence.ids) {
        const job = audit.manager.getJob(id);
        if (job?.status === 'running' && job.ownerId === this.member &&
            evidence.generations?.[id] === job.generation) ctx.cancelAsyncJob(id);
      }
    }
  }

  private cancelRevokedTransfers(ctx: ExtensionContext, board: Board) {
    for (const child of this.children.values()) {
      if (!child.transferred) continue;
      const execution = planExecution(board, child.attempt.id);
      const bound = handedOffAttempt(execution, child);
      if (!bound || board.control?.mode !== 'stopping' && !attemptSuperseded(board, execution, bound)) continue;
      this.store.assertLease(this.lease);
      this.cancelTransferred(ctx, bound, child.transferred);
    }
  }

  private async stopRevoked(ctx: ExtensionContext, stopping: boolean) {
    const jobs = this.jobs;
    this.store.assertLease(this.lease);
    const status = await this.provider?.status();
    const current = this.store.view();
    for (const [member, child] of this.children) {
      const execution = planExecution(current, child.attempt.id);
      const active = execution.active;
      if (active?.attemptId !== child.attempt.attemptId || child.cancelRequested ||
          current.publicationPending?.sourceGroup === active.group ||
          (!stopping && !attemptSuperseded(current, execution, active))) continue;
      const fact = jobs?.taskForCall(member, child.callId);
      const job = fact && jobs?.manager.getJob(fact.id);
      const mayCancel = job?.status === 'running' && job.generation === fact?.generation;
      const ref = active.sid && active.cwd && this.childRef(child, active);
      if (!mayCancel && !ref) continue;
      if (active.sid) {
        const view = status?.views[active.group!];
        if (!view || view.writableHandles || view.ioFault) continue;
        try { assertAttemptDrained(this.store, active); }
        catch (error) {
          if (error instanceof ContributionError && error.code === 'WRITERS_PENDING') continue;
          throw error;
        }
      }
      if (mayCancel) child.cancelRequested = ctx.cancelAsyncJob(job!.id);
      else if (ref) child.cancelRequested = await AgentLifecycleManager.global().release(member, ref, { tombstone: true });
    }
    if (!stopping || current.publicationPending ||
        this.children.size || this.preparing || jobs?.manager.getAllJobs({ ownerId: this.member }).some(job => job.endTime === undefined) ||
        ctx.getAsyncJobSnapshot()?.running.length ||
        Object.values(status?.views ?? {}).some(view => view.writableHandles || view.ioFault) || pendingBranches(this.store)) return;
    this.store.mutate(state => { confirmControlStopped(state); }, this.lease);
  }


  private getView(provider: Workspace, group: string) {
    let view = this.views.get(group);
    if (!view) {
      this.observeRealInputs(this.store.view());
      this.realWatcher?.flush();
      view = recoverGroup(this.store, provider, group).then(async mounted => {
        const result = await syncGroup(this.store, provider, group, { lease: this.lease });
        if (result.status === 'pending') throw new ContributionError(result.reason ?? 'SYNC_PENDING',
          'The restored branch cannot yet apply its latest inputs.', result);
        return mounted;
      }).catch(error => {
        this.views.delete(group);
        throw error;
      });
      this.views.set(group, view);
    }
    return view;
  }

  private refuse(attempt: SharedAssignment) {
    const closed = this.store.mutate(board => {
      const bound = planExecution(board, attempt.id).active;
      if (bound?.attemptId !== attempt.attemptId || bound.sid) return false;
      closeAttempt(board, attempt, 'refused');
      return true;
    }, this.lease);
    if (closed) this.forget(attempt.member);
  }

  private rememberJob(attempt: SharedAssignment, job: NonNullable<Assignment['nativeJob']>) {
    const { active, history } = planExecution(this.store.view(), attempt.id);
    const bound = active?.attemptId === attempt.attemptId ? active : history.find(entry => entry.attemptId === attempt.attemptId);
    if (!bound || bound.nativeJob?.id === job.id && bound.nativeJob.generation === job.generation) return;
    this.store.mutate(board => {
      const execution = planExecution(board, attempt.id);
      const claim = execution.active?.attemptId === attempt.attemptId ? execution.active
        : execution.history.find(entry => entry.attemptId === attempt.attemptId);
      if (claim) claim.nativeJob = job;
    }, this.lease);
  }

  private forget(member: string) {
    const child = this.children.get(member);
    if (!child) return;
    child.relay.close();
    this.children.delete(member);
  }

  private childRef(child: DispatchedChild, bound: Assignment) {
    if (!bound.sid || !bound.cwd) return;
    const ref = exactNativeRef(bound.member, bound.sid, bound.cwd, this.member, child.nativeGeneration);
    if (ref) child.nativeGeneration = ref.generation;
    return ref;
  }

  private finish(attempt: SharedAssignment, result: SingleResult | undefined, invoked: boolean) {
    const member = attempt.member;
    const child = this.children.get(member);
    if (!child || child.attempt.attemptId !== attempt.attemptId || result && result.id !== member) return;
    if (result || !invoked) child.terminal = true;
    else child.returnedUnknown = true;
    if (result?.handedOffJobs?.length) child.transferred = new Set(result.handedOffJobs.map(job => job.id));
    this.kick();
  }

  reconcile() {
    if (!this.children.size || !this.provider) return Promise.resolve();
    this.reconciling ??= this.reconcileChildren(this.provider).finally(() => {
      this.reconciling = undefined;
    });
    return this.reconciling;
  }

  private async reconcileChildren(provider: Workspace) {
    if (!this.store.view().closed) await reconcileTerminalOperations(this.store, provider, this.lease);
    this.jobs?.refresh();
    for (const [member, child] of this.children) {
      const board = this.store.view();
      const execution = planExecution(board, child.attempt.id);
      const active = execution.active?.attemptId === child.attempt.attemptId ? execution.active : undefined;
      const native = this.jobs?.taskForCall(member, child.callId);
      if (native && !board.closed) this.rememberJob(child.attempt, { id: native.id, generation: native.generation });
      const terminal = native ? native.endTime !== undefined && (child.terminal || child.returnedUnknown) : child.terminal;
      if (active && !active.sid) {
        if (terminal) this.refuse(child.attempt);
        else if (child.returnedUnknown && !native && active.state === 'starting') {
          this.store.mutate(current => {
            const pending = planExecution(current, child.attempt.id).active;
            if (pending?.attemptId === active.attemptId && pending.state === 'starting' && !pending.sid) {
              closeAttempt(current, child.attempt, 'unknown');
            }
          }, this.lease);
        }
        continue;
      }
      if (!terminal) continue;
      const attempt = active ? requireActiveAttempt(board, active, active.sid!) : handedOffAttempt(execution, child);
      if (!attempt) { this.forget(member); continue; }
      const ref = this.childRef(child, attempt);
      // An idle or parked expert keeps its duty only while OMP can wake this
      // exact native generation. Adoption alone does not prove it can resume.
      const retiring = !active || this.closing || child.cancelRequested || attemptSuperseded(board, execution, active) || !ref || !hasExpertWakePath(ref);
      if (!retiring && !child.transferred) continue;
      if (ref?.status === 'running' && retiring && (active || !this.closing && !board.closed) &&
          AgentRegistry.global().isRunning(ref)) continue;
      try {
        if (!board.closed) {
          if (this.jobs) await reconcileNativeJobs(this.store, provider, attempt, this.jobs, { transferred: child.transferred });
          if (!this.store.view().closed) await flushOperations(this.store, provider, attempt);
        }
        // A final delivery may archive the board before a kept-alive native
        // ref is released. Retire only its host resources, not its board.
        if (this.store.view().closed && this.store.read((current, db) =>
          unfinished(ledgerTransaction(current, db, child.attempt.group), child.attempt.attemptId).length > 0)) continue;
        assertHealthyView(await provider.status(), child.attempt.group);
        if (child.transferred && this.jobs && [...child.transferred].some(id => {
          const job = this.jobs!.manager.getJob(id);
          return job?.ownerId === this.member && job.type === 'bash' && job.endTime === undefined;
        })) continue;
        child.transferred = undefined;
        if (!retiring) continue;
        if (ref) await AgentLifecycleManager.global().release(member, ref);
        if (active) this.store.mutate(current => {
          // Recovery needs the live issuer identity, not a live native child.
          if (planExecution(current, attempt.id).active?.attemptId === attempt.attemptId &&
              !current.publicationPending?.issuedAttemptIds?.includes(child.attempt.attemptId)) {
            closeAttempt(current, attempt, 'missing-handoff');
          }
        }, this.lease);
        this.forget(member);
      } catch (error) {
        if ((error instanceof ContributionError || error instanceof WorkspaceError) &&
            ['WRITERS_PENDING', 'WORKSPACE_BUSY', 'WORKSPACE_IO_FAULT', 'AUDIT_UNKNOWN', 'PROVIDER_LOST'].includes(error.code)) continue;
        throw error;
      }
    }
  }

  async prepareExpert(task: NativeTask) {
    const { member, name, role, roleSource, callId, itemIndex, signal } = task;
    if (this.closing || this.children.has(member)) throw new Error('The native expert cannot enter this workspace.');
    this.preparing++;
    try {
      this.store.assertProduction(this.lease);
      this.store.assertTarget(this.lease);
      const spawnKey = String(itemIndex);
      const group = this.store.mutate(board => {
        if (executions(board).some(({ spawn }) => spawn?.parentSid === this.lease.session && spawn.callId === callId && spawn.key === spawnKey)) {
          throw new Error('The native spawn was already used.');
        }
        return nativeAttemptGroup(board, name).groupId;
      }, this.lease);
      const provider = await this.ensureProvider();
      const view = await this.getView(provider, group);
      const status = await provider.status();
      const native = status.views[group];
      assertHealthyView(status, group);
      signal?.throwIfAborted();
      this.store.assertTarget(this.lease);
      if (this.closing || this.children.has(member)) throw new Error('The native expert cannot enter this workspace.');
      const { attempt, goalContext } = this.store.mutate(board => {
        const reservation = beginNativeAttempt(board, {
          name, member, parentSid: this.lease.session, parentMember: this.member, role, roleSource, callId, spawnKey,
        });
        if (reservation.state !== 'reserved' || reservation.group !== group || !native || native.generation !== reservation.generation ||
            native.cwd !== view.cwd || native.rootIdentity !== view.rootIdentity) {
          throw new Error('The native spawn was already used or its mounted branch changed.');
        }
        const started = startAttempt(board, reservation, view.cwd, view.rootIdentity);
        const job = this.jobs?.taskForCall(member, callId);
        if (job) {
          const nativeJob = { id: job.id, generation: job.generation };
          planExecution(board, started.id).active!.nativeJob = started.nativeJob = nativeJob;
        }
        return { attempt: started, goalContext: currentGoalContext(board) };
      }, this.lease);
      try {
        const validate = () => {
          this.store.assertLease(this.lease);
          const board = this.store.view();
          const active = planExecution(board, attempt.id).active;
          if (this.closing || board.closed || board.delivery?.state === 'pending' || board.workspace?.recovery ||
              board.workspace?.coordinator?.session !== this.lease.session || board.workspace.provider?.instance !== status.instance ||
              active?.attemptId !== attempt.attemptId || active.authRev !== attempt.authRev ||
              active.runEpoch !== attempt.runEpoch || active.generation !== attempt.generation) {
            throw new Error('The provider relay no longer owns this workspace attempt.');
          }
        };
        const relay = serveProvider(provider, group, validate, () => this.kick(),
          () => this.syncConsumerViews().finally(() => this.kick()),
          (id, changes) => assertSelectionSnapshot(this.store, group, attempt.attemptId, id, changes), () => {
            this.store.assertLease(this.lease);
            const execution = planExecution(this.store.view(), attempt.id);
            if (![execution.active, ...execution.history].some(entry => entry?.attemptId === attempt.attemptId &&
                entry.runEpoch === attempt.runEpoch && entry.authRev === attempt.authRev && entry.member === member && entry.sid)) {
              throw new Error('The provider notification does not belong to an admitted attempt.');
            }
          });
        this.children.set(member, { attempt, relay, callId });
        const route: ExpertRoute = { kind: 'expert', member, parent: this.member, parentSid: this.lease.session,
          parentCwd: this.root, role, cwd: view.cwd, attempt, goalContext, provider: relay.capability, jobMode: this.jobMode, callId, itemIndex };
        return { route, terminal: (result: SingleResult | undefined, invoked: boolean) => this.finish(attempt, result, invoked), revalidate: () => {
          validate();
          this.store.assertProduction(this.lease);
          const board = this.store.view();
          const execution = planExecution(board, attempt.id);
          if (!execution.active || board.paused || logicalGroup(board, group).state !== 'active' || attemptSuperseded(board, execution, execution.active)) {
            throw new Error('The workspace or group changed before native execution.');
          }
          if ((board.goalPlan?.revision ?? 0) !== attempt.goalRevision) {
            // Unrelated goal changes do not reject a launch, but it still receives current context.
            const current = this.store.mutate(state => {
              const execution = planExecution(state, attempt.id);
              const active = execution.active;
              if (active?.attemptId !== attempt.attemptId || active.state !== 'starting' || state.paused ||
                  logicalGroup(state, group).state !== 'active' || attemptSuperseded(state, execution, active)) {
                throw new Error('The native expert authorization changed before launch.');
              }
              active.goalRevision = state.goalPlan?.revision ?? 0;
              return { revision: active.goalRevision, context: currentGoalContext(state) };
            }, this.lease);
            attempt.goalRevision = current.revision;
            route.goalContext = current.context;
          }
        } };
      } catch (error) {
        this.refuse(attempt);
        throw error;
      }
    } finally {
      this.preparing--;
      this.kick();
    }
  }

  async drain(ctx: ExtensionContext) {
    this.closing = true;
    this.realWatcher?.close();
    if (this.watch) { this.watch.ctx.clearTimer(this.watch.timer); this.watch = undefined; }
    this.unwatchJobs?.();
    try {
      await this.pulse;
      await this.consumerPass?.catch(() => {});
      await this.reconcile();
    } finally { this.jobs?.close(); }
    const board = this.store.view();
    const issuers = board.publicationPending?.issuedAttemptIds;
    if (ctx.getAsyncJobSnapshot()?.running.length || executions(board).some(execution =>
      execution.active && !issuers?.includes(execution.active.attemptId)) ||
        this.preparing || this.children.size || pendingBranches(this.store, true)) {
      throw new Error('Workspace still owns a live or unresolved attempt or job; its lease was not released.');
    }
    if (this.mounting && !this.provider) await this.mounting;
    if (this.provider) {
      const status = await this.provider.status();
      if (Object.values(status.views).some(view => view.writableHandles)) throw new Error('Workspace still owns writable handles.');
      await this.provider.close();
      this.store.clearProvider(this.lease, status.instance);
    }
    // Preserve the old lease and exact author until recovery settles the issued write.
    if (!issuers?.length) this.store.releaseCoordinator(this.lease);
  }
}