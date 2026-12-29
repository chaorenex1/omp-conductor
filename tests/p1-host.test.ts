import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import { AsyncJobManager } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { ReadTool } from '@oh-my-pi/pi-coding-agent/tools/read';
import * as zod from '@oh-my-pi/omptype/zod';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { directoryIdentity } from '../src/baseline/baseline-git.ts';
import { insertRevision, prepareRevision, revisionTree } from '../src/workspace/branch-state.ts';
import { advanceVersionRefs, readVersionRefs } from '../src/storage/version-refs.ts';
import { getCall, ledgerTransaction, recoverGroup } from '../src/workspace/checkpoints.ts';
import { saveCollaboration } from '../src/collaboration/collaboration.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { contributionObjects, treeDeltas } from '../src/collaboration/contribution-replay.ts';
import { acquireBranchSlot } from '../src/workspace/operation-queue.ts';
import { bindAttempt, closeAttempt, createPlanGroup, executions, startAttempt } from '../src/planning/plan.ts';
import { beginExecution } from './execution-fixture.ts';
import { feedbackArguments, submitUserFeedback } from '../src/tools/feedback.ts';
import { registerHandoff, SharedExpert } from '../src/tools/expert.ts';
import { NativeJobAudit, reconcileNativeJobs } from '../src/host/jobs.ts';
import { bindPreparedExpert, WorkspaceOwner } from '../src/host/dispatch.ts';
import { addHold, preparationClock, Preparations } from '../src/host/preparations.ts';
import { connectProvider } from '../src/workspace/provider.ts';
import { consumerWake } from '../src/host/wakes.ts';
import { syncConsumers, syncStatus } from '../src/collaboration/sync.ts';
import { mountWorkspace, workspaceBackend, WorkspaceError, type Workspace, type WorkspaceStatus } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceStore } from '../src/storage/workspace-store.ts';

function handoffTool(expert: SharedExpert) {
  type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
  const tools = new Map<string, Tool>();
  registerHandoff({ zod, registerTool(tool: Tool) { tools.set(tool.name, tool); } } as unknown as ExtensionAPI, () => expert);
  return tools.get('handoff')!;
}

async function p1Project<T>(run: (root: string) => T | Promise<T>) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-host-'));
  let failure: unknown;
  let retained = false;
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(root, 'source.txt'), 'input\n');
    git('add', 'source.txt');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial');
    return await run(root);
  } catch (error) {
    // A live provider owns this tree until its handles are released. Keep the
    // repo for diagnosis instead of partially deleting it and replacing the failure.
    if (error instanceof WorkspaceError && error.code === 'VIEWS_BUSY') {
      retained = true;
      throw new Error(`${error.message} Mounted fixture retained at ${root}`, { cause: error });
    }
    failure = error;
    throw error;
  } finally {
    if (!retained) {
      try { await rm(root, { recursive: true, force: true }); }
      catch (error) {
        if (failure !== undefined) throw new AggregateError([failure, error], `Host fixture failed before directory cleanup: ${String(failure)}`);
        throw error;
      }
    }
  }
}

test('native skill instructions stay inside the active expert and its local OMP skill registry', () => p1Project(root => {
  const preload = fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url));
  execFileSync(process.execPath, ['--no-env-file', '--no-install', '--preload', preload, '--eval', `
    import assert from 'node:assert/strict';
    import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
    import { setActiveSkills } from '@oh-my-pi/pi-coding-agent/extensibility/skills';
    import { ReadTool } from '@oh-my-pi/pi-coding-agent/tools/read';
    import { prepareBaseline } from './src/baseline/baseline.ts';
    import { guardTool, installToolGate } from './src/host/boundary.ts';
    import { bindAttempt, closeAttempt, createPlanGroup, startAttempt } from './src/planning/plan.ts';
    import { openWorkspaceStore } from './src/storage/workspace-store.ts';
    import { SharedExpert } from './src/tools/expert.ts';
    import { workspaceBackend } from './src/workspace/workspace.ts';
    import { beginExecution } from './tests/execution-fixture.ts';

    const cwd = ${JSON.stringify(root)};
    const baseDir = mkdtempSync(join(tmpdir(), 'conductor-native-skill-'));
    const store = openWorkspaceStore(cwd, 'local');
    try {
      const name = 'verification-before-completion';
      const path = 'skill://' + name;
      const instructionsPath = path + '/SKILL.md';
      const filePath = join(baseDir, 'SKILL.md');
      const body = '# Local fixture instructions';
      writeFileSync(filePath, body + '\\n');
      const skill = { name, baseDir, filePath, description: 'Fixture', source: 'user' };
      const unknown = 'skill://other-session-skill';
      setActiveSkills([skill, { ...skill, name: 'other-session-skill' }]);
      let foundMcpResource = false;
      let rediscovered = false;
      let skills = [skill];
      const reader = new ReadTool({ cwd, settings: Settings.isolated(), hasUI: false, getSessionFile: () => null,
        getSessionSpawns: () => '*', get skills() { return skills; },
        skillRediscoveryHost: () => ({ skills, rediscoverForUnknownName: async () => { rediscovered = true; return skills; } }),
        mcpManager: {
          getConnectedServers: () => ['fixture'],
          getServerResources: () => ({ resources: [{ uri: unknown }, { uri: unknown + '/SKILL.md' }], templates: [] }),
          readServerResource: async () => { foundMcpResource = true; return { contents: [{ text: 'Remote resource' }] }; },
        },
      });
      store.start('Read local host instructions without treating them as workspace evidence.');
      const lease = store.claimCoordinator('fixture-coordinator');
      const baseline = prepareBaseline(cwd);
      store.setBaseline(baseline, lease);
      const { rootIdentity } = baseline;
      const attempt = store.mutate(board => {
        board.workspace.coordinatorMember = 'FixtureLead';
        createPlanGroup(board, 'inspection', { memberNames: ['Inspect'] });
        const reserved = beginExecution(board, { name: 'Inspect', parentSid: lease.session });
        return bindAttempt(board, startAttempt(board, reserved, cwd, rootIdentity), 'fixture-expert');
      }, lease);
      const agent = { id: attempt.member, kind: 'sub', depth: 2, name: attempt.role, parentId: 'FixtureLead' };
      const ctx = { cwd, agent, sessionManager: { getSessionId: () => attempt.sid } };
      const workspace = { async status() {
        return { instance: 'inspect', epoch: attempt.runEpoch, backend: workspaceBackend,
          views: { [attempt.group]: { cwd, rootIdentity, generation: attempt.generation, seq: 0, writableHandles: 1 } } };
      } };
      const expert = new SharedExpert(store, workspace, attempt, ctx, rootIdentity);
      const release = installToolGate(attempt.sid, agent, (name, root, execute, args, mode, _outer, opaque) =>
        expert.execute(name, root, execute, args, mode, opaque));
      try {
        const native = guardTool(reader, { cwd, sessionId: attempt.sid }, agent);
        const read = (args) => native.execute(crypto.randomUUID(), args);
        const text = (result) => result.content.map(part => part.text).join('\\n');
        for (const target of [path, instructionsPath]) {
          const instructions = await read({ path: target });
          assert.ok(!instructions.isError);
          assert.ok(text(instructions).includes(body));
        }
        const local = await read({ path: 'source.txt' });
        assert.equal(local.isError, true);
        assert.match(text(local), /unverified workspace revision/);

        for (const invalid of [path + '/', path + '/notes.md', path + '/skill.md', path + '/..', 'skill://plugin/' + name,
          path + '/folder/../SKILL.md', path + '/%53KILL.md', instructionsPath + '/', instructionsPath + ':raw',
          instructionsPath + ':1', instructionsPath + '?raw', instructionsPath + '#fragment',
          path + ':raw', path + ':1', path + '?raw', path + '#fragment', path + ';source.txt', path + '\\n',
          'skill://%76' + name.slice(1), 'skill://' + name.toUpperCase(), 'https://example.invalid/']) {
          await assert.rejects(read({ path: invalid }), /verified local workspace paths/);
        }
        await assert.rejects(read({ path, limit: 1 }), /verified local workspace paths/);
        await assert.rejects(read({ path: instructionsPath, raw: true }), /verified local workspace paths/);
        await assert.rejects(read({ path: unknown }), /exact skill loaded by this OMP session/);
        await assert.rejects(read({ path: unknown + '/SKILL.md' }), /exact skill loaded by this OMP session/);
        assert.equal(foundMcpResource, false);
        assert.equal(rediscovered, false);
        skills = [{ ...skill, filePath: baseDir }];
        await assert.rejects(read({ path }), /readable instruction file/);
        skills = [skill];
        store.mutate(board => closeAttempt(board, attempt, 'interrupt'), lease);
        await assert.rejects(read({ path: instructionsPath }), /attempt|bound session|active duty/i);
      } finally { release(); }
    } finally {
      store.close();
      rmSync(baseDir, { recursive: true, force: true });
    }
  `], { stdio: 'pipe' });
}));

test('registered handoff survives a released run without reacquiring native authority', () => p1Project(async root => {
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Inspect the verified file');
    const lease = store.claimCoordinator('coordinator');
    store.setBaseline(prepareBaseline(root), lease);
    const rootIdentity = directoryIdentity(root);
    const attempt = store.mutate(board => {
      board.workspace!.coordinatorMember = 'DeliveryLead';
      createPlanGroup(board, 'inspection', { memberNames: ['InspectInput'] });
      const reserved = beginExecution(board, { name: 'InspectInput', parentSid: lease.session });
      return bindAttempt(board, startAttempt(board, reserved, root, rootIdentity), 'expert');
    }, lease);
    const ctx = { cwd: root, agent: { id: attempt.member, kind: 'sub', depth: 2, name: attempt.role, parentId: 'DeliveryLead' },
      sessionManager: { getSessionId: () => 'expert' } } as unknown as ExtensionContext;
    let running = true;
    const workspace = { async status() {
      if (!running) throw new Error('The native view has already closed.');
      return { instance: 'inspect', epoch: lease.runEpoch, pid: process.pid, backend: workspaceBackend!,
        mountRoot: root, rootIdentity, views: { [attempt.group]: { cwd: root, rootIdentity, generation: attempt.generation!, seq: 0, writableHandles: 0 } } };
    } } satisfies Pick<Workspace, 'status'>;
    const expert = new SharedExpert(store, workspace as Workspace, attempt, ctx, rootIdentity);
    const handoff = handoffTool(expert);
    const input = { outcome: 'blocked', summary: 'Source unavailable during investigation', evidence: ['source.txt'], opKey: 'same-receipt' };
    const run = (body = input, context = ctx) => handoff.execute('native-call', body, undefined, undefined, context);
    const original = await run();
    expect(original.details).toMatchObject({ state: 'succeeded', disposition: 'blocked', attemptId: attempt.attemptId, opKey: input.opKey });
    store.mutate(board => { board.closed = true; }, lease);
    store.releaseCoordinator(lease);
    running = false;
    expect(await run()).toEqual(original);
    await expect(run({ ...input, summary: 'Different input' })).rejects.toThrow('KEY_REUSED');
    await expect(run({ ...input, opKey: 'new-write' })).rejects.toThrow(/stale|closed/i);
    const other = { ...ctx, sessionManager: { getSessionId: () => 'different-session' } } as unknown as ExtensionContext;
    await expect(run(input, other)).rejects.toThrow(/identity/);
    expect(executions(store.view())[0]!.history).toHaveLength(1);
  } finally { store.close(); }
}));

test('recorded cancellation blocks delegated writes and fresh handoffs before native abort but preserves cleanup and receipt replay', () => p1Project(async root => {
  const store = openWorkspaceStore(root, 'local');
  try {
    const lead = 'DeliveryLead';
    const sid = 'expert-before-abort';
    store.start('Preserve verified project files while the native actor unwinds.');
    const lease = store.claimCoordinator('coordinator');
    store.setBaseline(prepareBaseline(root), lease);
    const rootIdentity = directoryIdentity(root);
    const attempt = store.mutate(board => {
      board.workspace!.coordinatorMember = lead;
      createPlanGroup(board, 'source', { memberNames: ['Writer'] });
      return bindAttempt(board, startAttempt(board, beginExecution(board, { name: 'Writer', parentSid: lease.session }), root, rootIdentity), sid);
    }, lease);
    const ctx = { cwd: root, agent: { id: attempt.member, kind: 'sub', depth: 2, name: attempt.role, parentId: lead },
      sessionManager: { getSessionId: () => sid } } as unknown as ExtensionContext;
    const empty = { id: 'a'.repeat(64), seq: 0, changes: [], revisions: [] };
    const workspace: Workspace = {
      async status() {
        return { instance: 'delegated-cancel', epoch: lease.runEpoch, pid: process.pid, backend: workspaceBackend!,
          mountRoot: root, rootIdentity, views: { [attempt.group]: { cwd: root, rootIdentity,
            generation: attempt.generation!, seq: 0, writableHandles: 0 } } };
      },
      async checkpoint() { return empty; },
      async capture() { return empty; },
      async inspect(_group, paths) { return paths.map(() => null); },
      async openView() { throw new Error('This fixture already has a bound view.'); },
      async snapshot() { throw new Error('Cancelled work must not create a snapshot.'); },
      async close() {},
    };
    const expert = new SharedExpert(store, workspace, attempt, ctx, rootIdentity);
    const handoff = handoffTool(expert);
    const outer = 'active-native-eval';
    const prior = { outcome: 'ready', summary: 'Retain this in-flight receipt', evidence: ['source.txt'], paths: ['source.txt'] };
    const intent: WorkspaceIntent = { kind: 'contribution', goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: sid,
      attemptId: attempt.attemptId, opKey: 'prior-receipt', expectedRevision: store.view().workspace!.goalRev,
      authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity };
    expect(store.beginIntent(intent, prior).created).toBe(true);
    const receipt = await handoff.execute('prior', { ...prior, opKey: intent.opKey }, undefined, undefined, ctx);
    expect(receipt.details).toMatchObject({ opKey: intent.opKey, state: 'pending' });

    await beginOperation(store, workspace, attempt, outer, null);
    const preparations = new Preparations(store, lease, lead, preparationClock, () => {}, error => { throw error; });
    const row = preparations.request({ callId: 'original-native-job', member: attempt.member, itemIndex: 0, name: 'Writer', role: attempt.role }, false);
    preparations.advance(row, record => {
      record.phase = 'admitted';
      record.stage = 'admitted';
      record.attemptId = attempt.attemptId;
      record.executionId = attempt.id;
      record.admittedAt = Date.now();
      addHold(record, 'child');
    });
    preparations.cancel(row, new Error('coordinator committed cancellation'));
    const native = new AbortController();
    const path = 'new-from-stale-worker.txt';
    const writeInput = { path, content: 'unauthorized new bytes' };
    const delegated = await expert.executeDelegated(outer, 'write', root, async () => {
      writeFileSync(join(root, path), writeInput.content);
      return { content: [], details: {} };
    }, ['nested-write', writeInput, native.signal]).catch(error => error);
    expect(delegated).toBeInstanceOf(Error);
    expect((delegated as Error).message).toContain('CANCELLED_WORK');
    expect(native.signal.aborted).toBe(false);
    expect(existsSync(join(root, path))).toBe(false);
    expect(store.read((board, db) => getCall(ledgerTransaction(board, db, attempt.group), attempt.attemptId, outer)?.phase)).toBe('running');

    for (const outcome of ['ready', 'submit'] as const) {
      const input = { ...prior, outcome, opKey: `fresh-${outcome}` };
      const rejected = await handoff.execute(input.opKey, input, native.signal, undefined, ctx).catch(error => error);
      expect(rejected).toBeInstanceOf(Error);
      expect((rejected as Error).message).toContain('CANCELLED_WORK');
      expect(store.receipt(intent, attempt.attemptId, input.opKey)).toBeNull();
    }
    expect(await handoff.execute('replay', { ...prior, opKey: intent.opKey }, native.signal, undefined, ctx)).toEqual(receipt);
    expect(store.view().publications ?? []).toEqual([]);
    expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('input\n');
    const settled = await endOperation(store, workspace, attempt, outer, true);
    expect(settled.status).toBe('succeeded');
    const blocked = await handoff.execute('blocked', { outcome: 'blocked', summary: 'Clean up after cancellation', opKey: 'blocked' },
      native.signal, undefined, ctx);
    expect(blocked.details).toMatchObject({ state: 'succeeded', disposition: 'blocked' });
  } finally { store.close(); }
}));

test('the original pending key is replayed even when it appears during native admission', () => p1Project(async root => {
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Publish one contribution');
    const lease = store.claimCoordinator('coordinator');
    store.setBaseline(prepareBaseline(root), lease);
    const rootIdentity = directoryIdentity(root);
    const attempt = store.mutate(board => {
      board.workspace!.coordinatorMember = 'DeliveryLead';
      createPlanGroup(board, 'source', { memberNames: ['UpdateSource'] });
      const reserved = beginExecution(board, { name: 'UpdateSource', parentSid: lease.session });
      return bindAttempt(board, startAttempt(board, reserved, root, rootIdentity), 'expert');
    }, lease);
    const ctx = { cwd: root, agent: { id: attempt.member, kind: 'sub', depth: 2, name: attempt.role, parentId: 'DeliveryLead' },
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

test('an issued handoff keeps the original author when a blocked report or shutdown tries to retire it', () => p1Project(async root => {
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Keep authority for an issued write');
    const lease = store.claimCoordinator('coordinator');
    store.setBaseline(prepareBaseline(root), lease);
    const rootIdentity = directoryIdentity(root);
    const attempt = store.mutate(board => {
      createPlanGroup(board, 'source', { memberNames: ['Writer'] });
      const reserved = beginExecution(board, { name: 'Writer', parentSid: lease.session });
      return bindAttempt(board, startAttempt(board, reserved, root, rootIdentity), 'expert');
    }, lease);
    const ctx = { cwd: root, agent: { id: attempt.member, kind: 'sub', depth: 2, name: attempt.role, parentId: 'main.Coordinator' },
      sessionManager: { getSessionId: () => 'expert' } } as unknown as ExtensionContext;
    const workspace = { async status(): Promise<WorkspaceStatus> {
      return { instance: 'fixture', epoch: lease.runEpoch, pid: process.pid, backend: workspaceBackend!,
        mountRoot: root, rootIdentity, views: { [attempt.group]: { cwd: root, rootIdentity, generation: attempt.generation!, seq: 0, writableHandles: 0 } } };
    } } satisfies Pick<Workspace, 'status'>;
    let departures = 0;
    const expert = new SharedExpert(store, workspace as Workspace, attempt, ctx, rootIdentity, undefined, async () => { departures++; });
    store.mutate(board => {
      board.publicationPending = { batchId: 'issued', sourceGroup: attempt.group, mainRev: board.workspace!.head!,
        state: 'recovery_required', issuedAttemptIds: [attempt.attemptId] };
    }, lease);
    const payload = { outcome: 'blocked', summary: 'Report after the issued write', opKey: 'try-close' };
    const actor = { actorSid: attempt.sid!, goalId: lease.goalId, runEpoch: lease.runEpoch };
    const handoff = handoffTool(expert);
    await expect(handoff.execute('blocked-call', payload, undefined, undefined, ctx)).rejects.toMatchObject({ code: 'WORKSPACE_BUSY' });
    expect(store.receipt(actor, attempt.attemptId, payload.opKey)).toBeNull();
    await expert.shutdown();
    expect(departures).toBe(1);
    expect(executions(store.view())[0]).toMatchObject({ active: { attemptId: attempt.attemptId }, history: [] });
    expect(store.view().publicationPending).toMatchObject({ batchId: 'issued', issuedAttemptIds: [attempt.attemptId] });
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
    const object = contributionObjects(root).write(bytes);
    store.mutate((board, db) => {
      createPlanGroup(board, 'consumer');
      const before = revisionTree(db, baseline, baseline.tree, lease.goalId);
      const current = new Map(before);
      current.set('source.txt', { ...current.get('source.txt')!, object, size: bytes.length });
      insertRevision(db, prepareRevision(baseline, head, current,
        { goalId: lease.goalId, parent: baseline.tree, before, source: { kind: 'fixture', id: head } }));
      // Isolate the consumer wake: this fixture supplies the preceding publication journal.
      board.publications = [{ batchId: head, sourceGroup: 'source', previousRev: baseline.tree, publishedRev: head,
        treeRef: head, paths: ['source.txt'], attemptIds: [], files: treeDeltas(before, current), fragments: [], diskReceipts: [] }];
      advanceVersionRefs(db, board, readVersionRefs(db, board), { shared: head });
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

const nativeTest = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1');

nativeTest('handoff waits for clean siblings and a notification during an older pass gets a fresh pass', () => p1Project(async root => {
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Publish the selected change');
    const lease = store.claimCoordinator('coordinator');
    const member = 'DeliveryLead';
    store.setBaseline(prepareBaseline(root), lease);
    store.mutate(board => {
      board.workspace!.coordinatorMember = member;
      createPlanGroup(board, 'source', { memberNames: ['Author'] });
      createPlanGroup(board, 'clean', { memberNames: ['CleanSibling'] });
      createPlanGroup(board, 'busy', { memberNames: ['BusySibling'] });
      createPlanGroup(board, 'late', { memberNames: ['LateSibling'] });
    }, lease);
    const owner = new WorkspaceOwner(store, root, lease, member, 'Main');
    const context = { getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
    const permits: Awaited<ReturnType<WorkspaceOwner['prepareExpert']>>[] = [];
    const switchEntered = Promise.withResolvers<void>();
    const switchReleased = Promise.withResolvers<void>();
    let remote: ReturnType<typeof connectProvider> | undefined;
    let releaseBusy: (() => void) | undefined;
    let releaseLate: (() => void) | undefined;
    let publication: Promise<unknown> | undefined;
    let laterPass: Promise<unknown> | undefined;
    let unwatchLate: (() => void) | undefined;
    let failure: unknown;
    try {
      for (const [itemIndex, name] of ['Author', 'CleanSibling', 'BusySibling', 'LateSibling'].entries()) {
        permits.push(await owner.prepareExpert({ member: `${member}.${name}`, name, role: 'task', callId: 'native-batch', itemIndex }));
      }
      const [source, clean, busy, late] = permits;
      const { route } = source!;
      const attempt = store.mutate(board => bindPreparedExpert(board, route, 'author-session'), lease);
      route.attempt = attempt;
      const sid = attempt.sid!;
      const ctx = { cwd: route.cwd, agent: { id: route.member, kind: 'sub', depth: 2, parentId: member, name: route.role },
        sessionManager: { getSessionId: () => sid } } as unknown as ExtensionContext;
      remote = connectProvider(route.provider, 'source');
      const expert = new SharedExpert(store, remote, attempt, ctx, directoryIdentity(route.cwd));
      const reader = new ReadTool({ cwd: route.cwd, settings: Settings.isolated(), hasUI: false,
        getSessionFile: () => null, getSessionSpawns: () => '*' });
      const original = { path: 'source.txt' };
      const read = await expert.execute('read', route.cwd, () => reader.execute('read-source', original), ['read-source', original]);
      expect(read.isError).toBeFalsy();
      expect(read.content.find(part => part.type === 'text')?.text).toContain('input');

      for (const [path, bytes] of [['source.txt', 'published\n'], ['private.txt', 'private draft\n']] as const) {
        await expert.execute('write', route.cwd, async () => {
          writeFileSync(join(route.cwd, path), bytes);
          return { content: [{ type: 'text', text: path }], details: { path } };
        }, [`save-${path}`, { path, content: bytes }]);
      }

      releaseBusy = await acquireBranchSlot(store, 'busy', { lease });
      releaseLate = await acquireBranchSlot(store, 'late', { lease });
      if (!releaseBusy || !releaseLate) throw new Error('Could not hold the busy sibling views.');
      const workspace = owner.provider!;
      const originalSwitch = workspace.switchView!.bind(workspace);
      workspace.switchView = async (group, ...args) => {
        if (group === 'clean') {
          switchEntered.resolve();
          await switchReleased.promise;
        }
        return originalSwitch(group, ...args);
      };
      let returned = false;
      const handoff = handoffTool(expert).execute('ready-call', {
        outcome: 'ready', summary: 'Share only the selected file', evidence: ['Read source.txt'], paths: ['source.txt'], opKey: 'publish',
      }, undefined, undefined, ctx).finally(() => { returned = true; });
      publication = handoff;
      await Promise.race([switchEntered.promise, handoff.then(() => { throw new Error('Handoff replied before entering clean sibling sync.'); })]);
      await remote.status();
      expect(returned).toBe(false);
      expect(syncStatus(store, 'late', lease)).toMatchObject({ status: 'pending', reason: 'BUSY' });
      const lateReady = Promise.withResolvers<void>();
      unwatchLate = store.watchSignals(() => {
        const board = store.view();
        if (board.groups?.find(group => group.groupId === 'late')?.syncedRev === board.workspace?.head) lateReady.resolve();
      });
      releaseLate();
      releaseLate = undefined;
      laterPass = remote.notifyPublished!();
      await Promise.race([lateReady.promise, laterPass.then(() => {
        if (syncStatus(store, 'late', lease).status !== 'current') throw new Error('The new pass did not install the available sibling.');
      })]);
      expect(returned).toBe(false);
      expect(readFileSync(join(late!.route.cwd, 'source.txt'), 'utf8')).toBe('published\n');
      switchReleased.resolve();
      expect((await handoff).details).toMatchObject({ state: 'succeeded', disposition: 'published', paths: ['source.txt'] });
      expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('published\n');
      expect(readFileSync(join(clean!.route.cwd, 'source.txt'), 'utf8')).toBe('published\n');
      await laterPass;
      expect(readFileSync(join(late!.route.cwd, 'source.txt'), 'utf8')).toBe('published\n');
      expect(readFileSync(join(busy!.route.cwd, 'source.txt'), 'utf8')).toBe('input\n');
      expect(syncStatus(store, 'busy', lease)).toMatchObject({ status: 'pending', reason: 'BUSY' });
      expect(existsSync(join(root, 'private.txt'))).toBe(false);
      expect(existsSync(join(clean!.route.cwd, 'private.txt'))).toBe(false);
      expect(readFileSync(join(route.cwd, 'private.txt'), 'utf8')).toBe('private draft\n');
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      switchReleased.resolve();
      unwatchLate?.();
      releaseBusy?.();
      releaseLate?.();
      await Promise.allSettled([publication, laterPass]);
      await remote?.close();
      for (const permit of permits) {
        store.mutate(board => {
          const active = executions(board).find(execution => execution.id === permit.route.attempt.id)?.active;
          if (active?.sid) closeAttempt(board, active, 'interrupt');
        }, lease);
        permit.terminal(undefined, false);
      }
      try { await owner.drain(context); }
      catch (error) {
        if (failure !== undefined) throw new AggregateError([failure, error], `Sibling-view assertion failed before coordinator teardown: ${String(failure)}`);
        throw error;
      }
    }
  } finally { store.close(); }
}), 15000);

async function mountedWriters(run: (store: WorkspaceStore, workspace: Workspace, left: SharedExpert, right: SharedExpert) => Promise<void>) {
  await p1Project(async root => {
    const store = openWorkspaceStore(root, 'local');
    let workspace: Workspace | undefined;
    try {
      store.start('Durably attribute concurrent native saves');
      const lease = store.claimCoordinator('coordinator');
      const baseline = prepareBaseline(root);
      store.setBaseline(baseline, lease);
      const names = ['SaveLeft', 'SaveRight'];
      store.mutate(board => {
        board.workspace!.coordinatorMember = 'DeliveryLead';
        createPlanGroup(board, 'source', { memberNames: names });
      }, lease);
      workspace = await mountWorkspace(baseline, lease.runEpoch);
      const { cwd, rootIdentity } = await recoverGroup(store, workspace, 'source');
      const attempts = store.mutate(board => names.map(name => {
        const attempt = beginExecution(board, { name, parentSid: lease.session });
        return bindAttempt(board, startAttempt(board, attempt, cwd, rootIdentity), `expert-${name}`);
      }), lease);
      const diskIdentity = directoryIdentity(cwd);
      const experts = attempts.map(attempt => {
        const ctx = { cwd, agent: { id: attempt.member, kind: 'sub', depth: 2, name: attempt.role, parentId: 'DeliveryLead' },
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

nativeTest('registered handoff retries incomplete synchronization without a second disk write after the author closes', () =>
  mountedWriters(async (store, workspace, expert) => {
    store.mutate(board => { createPlanGroup(board, 'consumer'); });
    const consumer = await recoverGroup(store, workspace, 'consumer');
    const { attempt } = expert;
    const ctx = { cwd: attempt.cwd, agent: { id: attempt.member, kind: 'sub', depth: 2, name: attempt.role, parentId: 'DeliveryLead' },
      sessionManager: { getSessionId: () => attempt.sid } } as unknown as ExtensionContext;
    const real = join(store.view().workspace!.root, 'source.txt');
    await beginOperation(store, workspace, attempt, 'edit-source', ['source.txt']);
    writeFileSync(join(attempt.cwd!, 'source.txt'), 'landed content\n');
    await endOperation(store, workspace, attempt, 'edit-source', true);
    let notifications = 0;
    workspace.notifyPublished = async () => {
      if (++notifications === 1) throw new Error('First wake rejected');
      await syncConsumers(store, workspace);
    };
    const handoff = handoffTool(expert);
    const payload = { outcome: 'submit', summary: 'Publish source', evidence: ['Verified fixture'], opKey: 'submit-once' };
    const run = () => handoff.execute('publish-call', payload, undefined, undefined, ctx);

    const published = await run();
    expect(published.details).toMatchObject({ disposition: 'published', state: 'succeeded', synchronization: { status: 'failed' } });
    const { batchId } = published.details as { batchId: string };
    expect(executions(store.view()).find(row => row.id === attempt.id)?.active).toBeUndefined();
    expect(readFileSync(real, 'utf8')).toBe('landed content\n');
    expect(readFileSync(join(consumer.cwd, 'source.txt'), 'utf8')).toBe('input\n');

    expect((await run()).details).toMatchObject({ disposition: 'published', batchId, state: 'succeeded',
      synchronization: { status: 'synchronized' } });
    expect(readFileSync(join(consumer.cwd, 'source.txt'), 'utf8')).toBe('landed content\n');
    expect(store.view().publications!.map(batch => batch.batchId)).toEqual([batchId]);
    expect(readFileSync(real, 'utf8')).toBe('landed content\n');
  }), 15_000);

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
      expect(result.details).not.toHaveProperty('conductorCollaboration.inbox');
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
        audit.operationEvidence('held-right', { ids: [jobId], foregroundSuccess: true }));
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
      await reconcileNativeJobs(store, workspace, right.attempt, audit);
      expect(saveCollaboration(store, left.attempt, 'one-foreground-save')).toMatchObject([
        { kind: 'saved', callId: 'one-foreground-save', paths: ['left.txt'] },
      ]);
    } finally {
      finish.resolve();
      audit.close();
      await manager.dispose();
    }
  }));

test('handoff rejects retired reviewer arguments before admitting a submission', async () => {
  type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
  let registered: Tool | undefined;
  registerHandoff({ zod, registerTool(tool: Tool) { registered = tool; } } as unknown as ExtensionAPI, () => {
    throw new Error('An invalid request reached the expert.');
  });
  const handoff = registered!;
  const ctx = {} as ExtensionContext;
  await expect(handoff.execute('old-verdict', { outcome: 'pass', summary: 'Old verdict' },
    undefined, undefined, ctx)).rejects.toThrow(/ready|submit|blocked/);
  const retired = { outcome: 'blocked', summary: 'Old result', results: [] };
  expect(() => handoff.parameters.parse(retired)).toThrow(/results/);
  await expect(handoff.execute('old-results', retired, undefined, undefined, ctx)).rejects.toThrow(/results/);
});
