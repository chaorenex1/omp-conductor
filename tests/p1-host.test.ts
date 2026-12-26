import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import { AsyncJobManager } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import * as zod from '@oh-my-pi/omptype/zod';
import { prepareBaseline } from '../src/baseline.ts';
import { directoryIdentity } from '../src/baseline-git.ts';
import { revisionTree, saveRevision } from '../src/branch-state.ts';
import { getCall, ledgerTransaction, recoverGroup } from '../src/checkpoints.ts';
import { saveCollaboration } from '../src/collaboration.ts';
import { beginOperation, endOperation } from '../src/contributions.ts';
import { contributionObjects, treeDeltas } from '../src/contribution-replay.ts';
import { acquireBranchSlot } from '../src/operation-queue.ts';
import { bindAttempt, createPlanGroup, createPlanTicket, reservePlan, startAttempt } from '../src/plan.ts';
import { feedbackArguments, submitUserFeedback } from '../src/shared-feedback.ts';
import { registerHandoff, SharedExpert } from '../src/shared-expert.ts';
import { NativeJobAudit, reconcileBashJobs } from '../src/shared-jobs.ts';
import { runPinnedCheck } from '../src/shared-review.ts';
import { consumerWake } from '../src/shared-wakes.ts';
import { syncConsumers, syncStatus } from '../src/sync.ts';
import { mountWorkspace, workspaceBackend, type Workspace, type WorkspaceStatus } from '../src/workspace.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceStore } from '../src/workspace-store.ts';

function handoffTool(expert: SharedExpert) {
  type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
  const tools = new Map<string, Tool>();
  registerHandoff({ zod, registerTool(tool: Tool) { tools.set(tool.name, tool); } } as unknown as ExtensionAPI, () => expert, true);
  return tools.get('handoff')!;
}

async function p1Project<T>(run: (root: string) => T | Promise<T>) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-host-'));
  const previous = process.env.OMP_CONDUCTOR_P1;
  process.env.OMP_CONDUCTOR_P1 = '1';
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(root, 'source.txt'), 'input\n');
    git('add', 'source.txt');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial');
    return await run(root);
  } finally {
    if (previous === undefined) delete process.env.OMP_CONDUCTOR_P1;
    else process.env.OMP_CONDUCTOR_P1 = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

test('registered P1 handoff survives a released run without reacquiring native authority', () => p1Project(async root => {
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Inspect the verified file');
    const lease = store.claimCoordinator('coordinator');
    store.setBaseline(prepareBaseline(root), lease);
    const roles = { builder: 'Builder' };
    const rootIdentity = directoryIdentity(root);
    const attempt = store.mutate((board, db) => {
      createPlanGroup(board, 'inspection');
      const ticket = createPlanTicket(board, { group: 'inspection', title: 'Inspect file', brief: 'Read the input', role: 'builder', reviewer: '',
        taskSummary: 'Input', reviewSummary: 'VerifyInput', depends: [], access: 'inspect', criteria: ['Read source'], resources: [] }, roles);
      const [reserved] = reservePlan(board, db, [ticket.id], lease.session, roles);
      return bindAttempt(board, startAttempt(board, reserved!, root, rootIdentity), 'expert');
    }, lease);
    const ctx = { cwd: root, agent: { id: attempt.member, kind: 'sub', depth: 2, name: attempt.role, parentId: 'Coordinator' },
      sessionManager: { getSessionId: () => 'expert' } } as unknown as ExtensionContext;
    let running = true;
    const workspace = { async status() {
      if (!running) throw new Error('The native view has already closed.');
      return { instance: 'inspect', epoch: lease.runEpoch, pid: process.pid, backend: workspaceBackend!,
        mountRoot: root, rootIdentity, views: { [attempt.group]: { cwd: root, rootIdentity, generation: attempt.generation!, seq: 0, writableHandles: 0 } } };
    } } satisfies Pick<Workspace, 'status'>;
    const expert = new SharedExpert(store, workspace as Workspace, attempt, ctx, rootIdentity);
    const handoff = handoffTool(expert);
    const input = { outcome: 'submit', summary: 'Read source.txt', evidence: ['source.txt'], opKey: 'same-receipt' };
    const run = (body = input, context = ctx) => handoff.execute('native-call', body, undefined, undefined, context);
    const original = await run();
    expect(original.details).toMatchObject({ state: 'succeeded', disposition: 'sealed', attemptId: attempt.attemptId, opKey: input.opKey });
    store.mutate(board => { board.closed = true; }, lease);
    store.releaseCoordinator(lease);
    running = false;
    expect(await run()).toEqual(original);
    await expect(run({ ...input, summary: 'Different input' })).rejects.toThrow('KEY_REUSED');
    await expect(run({ ...input, opKey: 'new-write' })).rejects.toThrow(/stale|closed/i);
    const other = { ...ctx, sessionManager: { getSessionId: () => 'different-session' } } as unknown as ExtensionContext;
    await expect(run(input, other)).rejects.toThrow(/identity/);
    expect(store.view().tickets[0]!.history).toHaveLength(1);
  } finally { store.close(); }
}));

test('the original pending key is replayed even when it appears during native admission', () => p1Project(async root => {
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Publish one contribution');
    const lease = store.claimCoordinator('coordinator');
    store.setBaseline(prepareBaseline(root), lease);
    const rootIdentity = directoryIdentity(root);
    const roles = { builder: 'Builder' };
    const attempt = store.mutate((board, db) => {
      createPlanGroup(board, 'source');
      const ticket = createPlanTicket(board, { group: 'source', title: 'Produce file', brief: 'Update source', role: 'builder', reviewer: '',
        taskSummary: 'Input', reviewSummary: 'VerifyInput', depends: [], access: 'produce', criteria: ['Update source'], resources: ['source.txt'] }, roles);
      const [reserved] = reservePlan(board, db, [ticket.id], lease.session, roles);
      return bindAttempt(board, startAttempt(board, reserved!, root, rootIdentity), 'expert');
    }, lease);
    const ctx = { cwd: root, agent: { id: attempt.member, kind: 'sub', depth: 2, name: attempt.role, parentId: 'Coordinator' },
      sessionManager: { getSessionId: () => 'expert' } } as unknown as ExtensionContext;
    const opKey = 'pending-key';
    const payload = { outcome: 'submit', summary: 'Update source', evidence: ['source.txt'], paths: ['source.txt'] };
    const intent: WorkspaceIntent = { actorSid: 'expert', goalId: lease.goalId, runEpoch: lease.runEpoch, attemptId: attempt.attemptId, opKey,
      kind: 'contribution', expectedRevision: store.view().workspace!.goalRev, authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity };
    let healthChecks = 0;
    const workspace = {
      async status(): Promise<WorkspaceStatus> {
        if (healthChecks++) throw new Error('Pending replay incorrectly contacted the native provider again.');
        expect(store.beginIntent(intent, payload).created).toBe(true);
        throw new Error('The losing caller did not reach native admission.');
      },
    } satisfies Pick<Workspace, 'status'>;
    const handoff = handoffTool(new SharedExpert(store, workspace as Workspace, attempt, ctx, rootIdentity));
    const run = (summary = payload.summary) => handoff.execute('native-call', { ...payload, summary, opKey }, undefined, undefined, ctx);
    const pending = await run();
    expect(pending.details).toMatchObject({ state: 'pending', attemptId: intent.attemptId, opKey });
    expect(await run()).toEqual(pending);
    await expect(run('Another change')).rejects.toThrow('KEY_REUSED');
    expect(healthChecks).toBe(1);
    expect(store.receipt(intent, intent.attemptId, opKey)?.result).toBeUndefined();
  } finally { store.close(); }
}));

test('only the currently bound Main can persist a stop or superseding user direction', () => p1Project(root => {
  const owner = openWorkspaceStore(root, 'local');
  try {
    owner.start('Control the work');
    const lease = owner.claimCoordinator('coordinator');
    owner.mutate(board => { board.hostMainSid = 'authorized-main'; }, lease);
    const main = openWorkspaceStore(root, 'local');
    try {
      expect(() => submitUserFeedback(main, 'other-main', 'Stop', 'stop')).toThrow(/current Main/);
      expect(owner.view().paused).toBe(false);
      const parsed = feedbackArguments('stop Stop before the next write');
      const stopped = submitUserFeedback(main, 'authorized-main', parsed.text, parsed.intent);
      expect(stopped.intent).toBe('stop');
      expect(owner.view().control?.mode).toBe('stopping');
      expect(() => submitUserFeedback(main, 'authorized-main', 'Resume', 'resume', stopped.feedbackId)).toThrow(/settled/);
      expect(owner.view().control?.feedback.map(row => row.text)).toEqual(['Stop before the next write']);
    } finally { main.close(); }
  } finally { owner.close(); }
}));

test('a durable BUSY consumer wakes on branch release, without a second publication', () => p1Project(async root => {
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Consume a published revision');
    const lease = store.claimCoordinator('coordinator');
    const baseline = prepareBaseline(root);
    store.setBaseline(baseline, lease);
    const head = 'next-main';
    const bytes = Buffer.from('published input\n');
    writeFileSync(join(root, 'source.txt'), bytes);
    store.mutate((board, db) => {
      createPlanGroup(board, 'consumer');
      const before = revisionTree(db, baseline, baseline.tree);
      const current = revisionTree(db, baseline, baseline.tree);
      current.set('source.txt', { ...current.get('source.txt')!, object: contributionObjects(root).write(bytes), size: bytes.length });
      saveRevision(db, baseline, head, current);
      // Isolate the consumer wake: this fixture supplies the preceding publication journal.
      board.publications = [{ batchId: head, sourceGroup: 'source', previousRev: baseline.tree, publishedRev: head,
        treeRef: head, paths: ['source.txt'], attemptIds: [], files: treeDeltas(before, current), fragments: [], diskReceipts: [] }];
      board.workspace!.head = head;
    }, lease);
    const acquired = await acquireBranchSlot(store, 'consumer', { lease });
    expect(acquired).toBeDefined();
    const unexpected = () => { throw new Error('An unmounted consumer has no native view to inspect.'); };
    const workspace: Workspace = { status: unexpected, openView: unexpected, inspect: unexpected,
      checkpoint: unexpected, capture: unexpected, snapshot: unexpected, close: unexpected };
    try {
      await syncConsumers(store, workspace, { lease });
      expect(syncStatus(store, 'consumer', lease)).toMatchObject({ status: 'pending', reason: 'BUSY' });
      expect(consumerWake(store, lease)?.available).toEqual([]);
    } finally { acquired?.(); }
    expect(consumerWake(store, lease)?.available).toMatchObject([{ groupId: 'consumer', version: 1 }]);
    await syncConsumers(store, workspace, { lease });
    expect(syncStatus(store, 'consumer', lease)).toMatchObject({ status: 'current', head, targetRev: head });
    expect(consumerWake(store, lease)).toBeUndefined();
  } finally { store.close(); }
}));

const nativeTest = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_P1 !== '1');

async function mountedWriters(run: (store: WorkspaceStore, workspace: Workspace, left: SharedExpert, right: SharedExpert) => Promise<void>) {
  await p1Project(async root => {
    const store = openWorkspaceStore(root, 'local');
    let workspace: Workspace | undefined;
    try {
      store.start('Durably attribute concurrent native saves');
      const lease = store.claimCoordinator('coordinator');
      const baseline = prepareBaseline(root);
      store.setBaseline(baseline, lease);
      const roles = { builder: 'Builder' };
      const ids = store.mutate(board => {
        createPlanGroup(board, 'source');
        return ['Left', 'Right'].map(side => createPlanTicket(board, { group: 'source', title: side, brief: `Save ${side}`,
          role: 'builder', reviewer: '', taskSummary: side, reviewSummary: `Verify${side}`, depends: [], access: 'produce',
          criteria: ['Save scoped bytes'], resources: [`${side.toLowerCase()}.txt`] }, roles).id);
      }, lease);
      workspace = await mountWorkspace(baseline, lease.runEpoch);
      const { cwd, rootIdentity } = await recoverGroup(store, workspace, 'source');
      const attempts = store.mutate((board, db) => reservePlan(board, db, ids, lease.session, roles).map(attempt =>
        bindAttempt(board, startAttempt(board, attempt, cwd, rootIdentity), `expert-${attempt.id}`)), lease);
      const diskIdentity = directoryIdentity(cwd);
      const experts = attempts.map(attempt => {
        const ctx = { cwd, agent: { id: attempt.member, kind: 'sub', depth: 2, name: attempt.role, parentId: 'Coordinator' },
          sessionManager: { getSessionId: () => attempt.sid } } as unknown as ExtensionContext;
        return new SharedExpert(store, workspace!, attempt, ctx, diskIdentity);
      });
      await run(store, workspace, experts[0]!, experts[1]!);
    } finally {
      try { await workspace?.close(); }
      finally { store.close(); }
    }
  });
}

nativeTest('each disjoint foreground save returns its own durable same-call notice', () => mountedWriters(async (store, _workspace, left, right) => {
  const enteredLeft = Promise.withResolvers<void>(), enteredRight = Promise.withResolvers<void>();
  const finishLeft = Promise.withResolvers<void>(), finishRight = Promise.withResolvers<void>();
  const saved = (expert: SharedExpert, side: string, entered: typeof enteredLeft, finish: typeof finishLeft) => {
    const path = `${side}.txt`;
    const cwd = expert.attempt.cwd!;
    return expert.execute('write', cwd, async () => {
      entered.resolve();
      await finish.promise;
      writeFileSync(join(cwd, path), side, { flag: 'wx' });
      return { content: [{ type: 'text', text: `Native wrote ${path}` }], details: { path } };
    }, [`save-${side}`, { path, content: side }]);
  };
  const leftTerminal = Promise.withResolvers<void>();
  const mutate = store.mutate;
  store.mutate = (change, lease) => {
    const result = mutate(change, lease);
    if (store.read((board, db) => getCall(ledgerTransaction(board, db, 'source'), left.attempt.attemptId, 'save-left')?.phase) === 'terminal') {
      store.mutate = mutate;
      leftTerminal.resolve();
    }
    return result;
  };
  let leftReturned = false;
  const first = saved(left, 'left', enteredLeft, finishLeft).finally(() => { leftReturned = true; });
  const second = saved(right, 'right', enteredRight, finishRight);
  const calls = Promise.all([first, second]);
  try {
    await Promise.race([Promise.all([enteredLeft.promise, enteredRight.promise]), calls]);
    finishLeft.resolve();
    await Promise.race([leftTerminal.promise, first]);
    // Drain the commit's immediate continuations while the other native callback is still blocked.
    const turn = Promise.withResolvers<void>();
    setImmediate(turn.resolve);
    await turn.promise;
    expect(leftReturned).toBe(false);
    finishRight.resolve();
    const results = await calls;
    for (const [index, side] of ['left', 'right'].entries()) {
      const result = results[index]!;
      const path = `${side}.txt`;
      expect(result.isError).toBeFalsy();
      expect(result.content[0]).toEqual({ type: 'text', text: `Native wrote ${path}` });
      expect(result.details).toMatchObject({ path, conductorCollaboration: { callId: `save-${side}`,
        events: [{ kind: 'saved', callId: `save-${side}`, paths: [path] }] } });
    }
  } finally {
    store.mutate = mutate;
    finishLeft.resolve();
    finishRight.resolve();
    await Promise.allSettled([first, second]);
  }
}));

nativeTest('a held background writer leaves a foreground save explicitly pending until actual job settlement', () =>
  mountedWriters(async (store, workspace, left, right) => {
    const manager = new AsyncJobManager({});
    const audit = new NativeJobAudit(manager, right.attempt.member);
    const finish = Promise.withResolvers<void>();
    try {
      await beginOperation(store, workspace, right.attempt, 'held-right', ['right.txt']);
      const jobId = manager.register('bash', 'Scoped fixture writer', async () => {
        await finish.promise;
        writeFileSync(join(right.attempt.cwd!, 'right.txt'), 'background', { flag: 'wx' });
        return 'done';
      }, { ownerId: right.attempt.member, toolCallId: 'held-right', origin: 'command' });
      const job = manager.getJob(jobId)!;
      await endOperation(store, workspace, right.attempt, 'held-right', true, true,
        audit.bashEvidence('held-right', { ids: [jobId], foregroundSuccess: true }));
      const cwd = left.attempt.cwd!;
      const result = await left.execute('write', cwd, async () => {
        writeFileSync(join(cwd, 'left.txt'), 'foreground', { flag: 'wx' });
        return { content: [{ type: 'text', text: 'Native wrote left.txt' }], details: { path: 'left.txt' } };
      }, ['one-foreground-save', { path: 'left.txt', content: 'foreground' }]);
      expect(result.isError).toBeTrue();
      expect(result.details).toMatchObject({ path: 'left.txt', workspaceOperation: { status: 'pending' } });
      expect(result.content[0]).toEqual({ type: 'text', text: 'Native wrote left.txt' });
      expect(saveCollaboration(store, left.attempt, 'one-foreground-save')).toEqual([]);
      finish.resolve();
      await job.promise;
      await reconcileBashJobs(store, workspace, right.attempt, audit);
      expect(saveCollaboration(store, left.attempt, 'one-foreground-save')).toMatchObject([
        { kind: 'saved', callId: 'one-foreground-save', paths: ['left.txt'] },
      ]);
    } finally {
      finish.resolve();
      audit.close();
      await manager.dispose();
    }
  }));

test('pinned checker uses the supplied candidate root, captures a real failed exit, and cleans only its scratch', () => p1Project(async root => {
  const { exitCode, output } = await runPinnedCheck([process.execPath, '-e', `
    const fs = require('node:fs');
    const path = require('node:path');
    console.log(fs.readFileSync('source.txt', 'utf8').trim());
    const trial = path.join(process.env.TEMP, 'trial');
    fs.writeFileSync(trial, 'test');
    console.error(trial);
    process.exitCode = 7;
  `], root);
  expect(exitCode).toBe(7);
  const [input, scratch] = output.trim().split(/\r?\n+/);
  expect(input).toBe('input');
  expect(scratch).toEndWith('trial');
  expect(existsSync(scratch!)).toBe(false);
  expect(existsSync(join(root, 'source.txt'))).toBe(true);
}));
