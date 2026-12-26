import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { AsyncJobManager } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { SingleResult, TaskItem, TaskToolDetails } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { requestGroupReview } from '../src/agreements.ts';
import { prepareBaseline } from '../src/baseline.ts';
import { getCall, ledgerTransaction, recoverGroup } from '../src/checkpoints.ts';
import { beginOperation, endOperation } from '../src/contributions.ts';
import { confirmControlStopped, decideFeedback, feedbackStatus, receiveFeedback } from '../src/control.ts';
import { bindAttempt, createPlanGroup, createPlanTicket, logicalGroup, reservePlan, startAttempt, type SharedAssignment } from '../src/plan.ts';
import { publishContribution } from '../src/publication.ts';
import { WorkspaceOwner } from '../src/shared-dispatch.ts';
import { deliverFeedbackProgress } from '../src/shared-feedback.ts';
import { NativeJobAudit } from '../src/shared-jobs.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/workspace-store.ts';

const native = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_P1 !== '1');
const roles = { builder: 'Builder' };
const member = 'Coordinator';

async function fixture(run: (store: WorkspaceStore, lease: WorkspaceLease) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-host-review-'));
  const previous = process.env.OMP_CONDUCTOR_P1;
  process.env.OMP_CONDUCTOR_P1 = '1';
  let store: WorkspaceStore | undefined;
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(root, 'input.txt'), 'input\n');
    git('add', 'input.txt');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial');
    store = openWorkspaceStore(root, 'local');
    store.start('Host control boundary');
    const lease = store.claimCoordinator('coordinator');
    store.setBaseline(prepareBaseline(root), lease);
    await run(store, lease);
  } finally {
    store?.close();
    if (previous === undefined) delete process.env.OMP_CONDUCTOR_P1;
    else process.env.OMP_CONDUCTOR_P1 = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

function duties(store: WorkspaceStore, lease: WorkspaceLease, ...titles: string[]) {
  return store.mutate(board => {
    createPlanGroup(board, 'source');
    return titles.map((title, i) => createPlanTicket(board, { group: 'source', title, brief: title, role: 'builder', reviewer: '',
      taskSummary: title, reviewSummary: title, depends: [], access: 'produce', criteria: ['Write only scoped input'],
      priority: titles.length - i, resources: [`${title.toLowerCase()}.txt`] }, roles).id);
  }, lease);
}

function coordinatorContext(invoke: (tasks: TaskItem[]) => Promise<TaskToolDetails>, jobs?: AsyncJobManager) {
  return { async invokeTool(params: { tasks: TaskItem[] }) { return { content: [], details: await invoke(params.tasks) }; },
    setInterval, clearTimer: clearInterval, getAsyncJobSnapshot: () => null,
    cancelAsyncJob: (id: string) => !!jobs?.cancel(id, { ownerId: member }),
    ui: { notify(message: string) { throw new Error(message); } },
  } as unknown as ExtensionContext;
}

native('a refused high-priority duty does not hide the next duty from one-slot refill', () => fixture(async (store, lease) => {
  duties(store, lease, 'First', 'Next');
  const owner = new WorkspaceOwner(store, store.baseline().root, lease, member, 'Main');
  const invoked = new Array<string>();
  const refilled = Promise.withResolvers<void>();
  const ctx = coordinatorContext(async tasks => {
    expect(tasks).toHaveLength(1);
    invoked.push(tasks[0]!.solutionSpace!);
    if (tasks[0]!.solutionSpace === 'Next') refilled.resolve();
    return { results: [], projectAgentsDir: null, totalDurationMs: 0 };
  });
  try {
    await owner.startScheduling(ctx, undefined, roles, () => 1, undefined);
    await refilled.promise;
  } finally { await owner.drain(ctx); }
  expect(invoked).toEqual(['First', 'Next']);
}));

native('stop requests cancellation of the proven transferred writer before awaiting its checkpoint', () => fixture(async (store, lease) => {
  const [ticketId] = duties(store, lease, 'First');
  const jobs = new AsyncJobManager({});
  const ownerAudit = new NativeJobAudit(jobs, member);
  const owner = new WorkspaceOwner(store, store.baseline().root, lease, member, 'Main', undefined, 'handoff', ownerAudit);
  const finishWriter = Promise.withResolvers<void>();
  const finishOther = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const otherId = jobs.register('bash', 'Unrelated owner work', () => finishOther.promise.then(() => 'done'), { ownerId: member });
  const other = jobs.getJob(otherId)!;
  let attempt: SharedAssignment | undefined;
  const callId = 'transferred-write';
  const ctx = coordinatorContext(async () => {
    const bound = store.mutate(board => bindAttempt(board, board.tickets[0]!.active!, 'writer'), lease);
    attempt = bound;
    const workspace = owner.provider!;
    await beginOperation(store, workspace, bound, callId, ['first.txt']);
    writeFileSync(join(bound.cwd!, 'first.txt'), 'a real mounted edit', { flag: 'wx' });
    const writerAudit = new NativeJobAudit(jobs, bound.member);
    try {
      const jobId = jobs.register('bash', 'Transferred branch writer', () => finishWriter.promise.then(() => 'done'),
        { ownerId: bound.member, origin: 'command', toolCallId: callId });
      jobs.getJob(jobId)!.abortController.signal.addEventListener('abort', () => requested.resolve(), { once: true });
      await endOperation(store, workspace, bound, callId, true, true,
        writerAudit.bashEvidence(callId, { ids: [jobId], foregroundSuccess: true }));
      const handedOffJobs = jobs.transferJobs(bound.member, member).map(job => ({ id: job.id, label: job.label }));
      return { results: [{ id: bound.member, exitCode: 0, handedOffJobs } as SingleResult], projectAgentsDir: null, totalDurationMs: 0 };
    } finally { writerAudit.close(); }
  }, jobs);
  const mutate = store.mutate;
  store.mutate = (change, lease) => {
    const result = mutate(change, lease);
    if (store.view().control?.mode === 'stopped') stopped.resolve();
    return result;
  };
  try {
    await owner.startScheduling(ctx, [ticketId!], roles, () => 1, undefined);
    store.mutate(board => { receiveFeedback(board, { intent: 'stop', text: 'Stop the team' }); });
    owner.kick();
    await requested.promise;
    expect(other.status).toBe('running');
    expect(store.view().control?.mode).toBe('stopping');
    expect(store.read((board, db) => getCall(ledgerTransaction(board, db, 'source'), attempt!.attemptId, callId)?.phase)).toBe('held');
    finishWriter.resolve();
    finishOther.resolve();
    await stopped.promise;
    const settled = store.read((board, db) => getCall(ledgerTransaction(board, db, 'source'), attempt!.attemptId, callId));
    expect(settled).toMatchObject({ phase: 'settled', result: { status: 'failed' } });
    expect(store.view().tickets[0]?.active).toBeUndefined();
  } finally {
    finishWriter.resolve();
    finishOther.resolve();
    try { await owner.drain(ctx); }
    finally { store.mutate = mutate; await jobs.dispose(); }
  }
}));

native('the pinned native review assignment discloses the authorized owner by criterion', () => fixture(async (store, lease) => {
  const [producerId] = duties(store, lease, 'First');
  const criterion = 'Write only scoped input';
  const reviewer = store.mutate(board => {
    createPlanGroup(board, 'reviewers');
    return createPlanTicket(board, { group: 'reviewers', title: 'Review', brief: 'Check the immutable candidate',
      taskSummary: 'Review', reviewSummary: 'Inspect', role: 'builder', reviewer: '', access: 'inspect',
      phase: 'review', criteria: [criterion], resources: [], depends: [] }, roles).id;
  }, lease);
  const owner = new WorkspaceOwner(store, store.baseline().root, lease, member, 'Main');
  let assignment: TaskItem | undefined;
  const ctx = coordinatorContext(async tasks => {
    assignment = tasks[0];
    return { results: [], projectAgentsDir: null, totalDurationMs: 0 };
  });
  const previous = process.env.OMP_CONDUCTOR_P0_CHECKS;
  process.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ fixture: [process.execPath, '--version'] });
  try {
    const workspace = await owner.ensureProvider();
    const root = await recoverGroup(store, workspace, 'source');
    const producer = store.mutate((board, db) => {
      const [reserved] = reservePlan(board, db, [producerId!], lease.session, roles);
      return bindAttempt(board, startAttempt(board, reserved!, root.cwd, root.rootIdentity), 'producer');
    }, lease);
    await beginOperation(store, workspace, producer, 'author-save', ['first.txt']);
    writeFileSync(join(root.cwd, 'first.txt'), 'published candidate', { flag: 'wx' });
    await endOperation(store, workspace, producer, 'author-save', true);
    const publication = await publishContribution(store, workspace, producer, {
      ...lease, actorSid: producer.sid!, attemptId: producer.attemptId, opKey: 'publish',
      kind: 'contribution', expectedRevision: store.view().workspace!.goalRev, authRev: producer.authRev,
      mountGeneration: producer.generation, rootIdentity: producer.rootIdentity,
    }, { outcome: 'submit', summary: 'Publish the candidate', evidence: ['first.txt'] });
    expect(publication.state).toBe('succeeded');
    requestGroupReview(store, { ...lease, actorSid: lease.session }, 'request-independent-check', {
      groupId: 'source', planRev: logicalGroup(store.view(), 'source').planRev, ticketId: reviewer,
      producerTicketIds: [producerId!], criteria: [criterion], checks: [{ criterion, check: 'fixture' }],
    });
    await owner.dispatch(ctx, [reviewer], roles, undefined, 1);
    const packet = JSON.parse(assignment!.task!.split('\n').at(-1)!);
    expect(packet.review.proof).toEqual({ criteria: [criterion], checks: [{ criterion, check: 'fixture' }],
      repairOwners: { [criterion]: [producerId] } });
  } finally {
    if (previous === undefined) delete process.env.OMP_CONDUCTOR_P0_CHECKS;
    else process.env.OMP_CONDUCTOR_P0_CHECKS = previous;
    await owner.drain(ctx);
  }
}));

test('native progress sent before stop settlement cannot count as an executed reply', () => fixture(async (store, lease) => {
  const feedbackId = store.mutate(board => {
    const feedback = receiveFeedback(board, { intent: 'stop', text: 'Stop the team' });
    decideFeedback(board, { feedbackIds: [feedback.feedbackId], disposition: 'accept', reason: 'User requested stopping', expectedGoalRev: 0 });
    return feedback.feedbackId;
  }, lease);
  const delivery = Promise.withResolvers<void>();
  const nativeReply = { content: [{ type: 'text' as const, text: 'Delivered' }],
    details: { message: { op: 'send', receipts: [{ to: 'Main', outcome: 'injected' }] } } };
  const earlier = deliverFeedbackProgress(store, lease, store.view(), 'Main', { feedbackIds: [feedbackId], text: 'Draining' }, async () => {
    await delivery.promise;
    return nativeReply;
  });
  store.mutate(board => { confirmControlStopped(board); }, lease);
  delivery.resolve();
  expect(await earlier).toEqual(nativeReply);
  expect(feedbackStatus(store.view())[0]).toMatchObject({ replied: false, replies: [{ text: 'Draining', executed: false }] });
  await deliverFeedbackProgress(store, lease, store.view(), 'Main', { feedbackIds: [feedbackId], text: 'Stopped' }, async () => nativeReply);
  expect(feedbackStatus(store.view())[0]).toMatchObject({ replied: true });
}));
