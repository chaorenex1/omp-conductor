import { expect, test } from 'bun:test';
import { closeSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { directoryIdentity } from '../src/baseline/baseline-git.ts';
import { planExecution } from '../src/planning/plan.ts';
import { registerHandoff, SharedExpert } from '../src/tools/expert.ts';
import { protectSavedBranch, pushBranch } from '../src/workspace/branch-state.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { connectProvider, serveProvider } from '../src/workspace/provider.ts';
import { WorkspaceTransportError } from '../src/workspace/workspace.ts';
import { handoffTool, mounted, withHandoffFixture } from './handoff-fixture.ts';

const seed = { 'first.txt': 'base first\n', 'second.txt': 'base second\n', 'carry.txt': 'base carry\n' };
const ready = { outcome: 'ready', summary: 'Save selected changes' };
const files = { outcome: 'submit', kind: 'files', summary: 'Submit file changes' };
const report = { outcome: 'submit', kind: 'report', summary: 'Investigation complete', evidence: ['Found cause in first.txt'] };
const blocked = { outcome: 'blocked', summary: 'Need upstream data' };

test('handoff schema distinguishes branch selection from report intent', () => {
  type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
  let parameters!: Tool['parameters'];
  registerHandoff({ zod, registerTool(tool: Tool) { parameters = tool.parameters; } } as unknown as ExtensionAPI,
    () => { throw new Error('Schema checks do not enter workspace authority.'); });
  for (const request of [ready, { ...ready, paths: ['first.txt'] }, files, { ...files, paths: [] }, report, blocked]) {
    expect(parameters.parse(request)).toEqual(request);
  }
  for (const request of [{ outcome: 'submit', summary: 'Ambiguous' }, { ...report, paths: [] }, { ...blocked, paths: [] },
    { ...blocked, kind: 'report' }, { ...ready, changeIds: ['legacy'] }, { ...files, batchId: 'legacy' }, { ...ready, summary: '   ' }]) {
    expect(() => parameters.parse(request)).toThrow();
  }
});

mounted('partial ready, multiple saves, restart, and empty selection push only previously saved files', () => withHandoffFixture(seed, async fixture => {
  const git = fixture.gitSnapshot();
  const main = fixture.head();
  const expert = await fixture.start('Author');
  expert.edit('first.txt', 'saved first\n');
  expert.edit('second.txt', 'saved second\n');
  expert.edit('carry.txt', 'unsaved carry\n');
  const request = { ...ready, paths: ['first.txt'] };
  const staged = await expert.handoff('part-1', request);
  expect(staged).toMatchObject({ state: 'succeeded', disposition: 'saved', paths: ['first.txt'],
    save: { commitId: expect.any(String), state: 'saved' } });
  expect(staged).not.toHaveProperty('push');
  expect(expert.read('second.txt')).toBe('saved second\n');
  expect(fixture.head()).toBe(main);
  expect(readFileSync(join(fixture.main, 'first.txt'), 'utf8')).toBe(seed['first.txt']);
  expert.edit('first.txt', 'late first draft\n');
  expect(await expert.handoff('part-1', request)).toEqual(staged);
  expect(await expert.handoff('part-2', { ...ready, paths: ['second.txt'] })).toMatchObject({ disposition: 'saved', paths: ['second.txt'] });
  const branchHead = fixture.head(expert.attempt.group);
  await fixture.restart(expert.attempt);
  const resumed = await fixture.start('Author');
  expect(resumed.attempt.id).toBe(expert.attempt.id);
  expect(resumed.attempt.group).toBe(expert.attempt.group);
  expect(resumed.read('first.txt')).toBe('late first draft\n');
  expect(resumed.read('carry.txt')).toBe('unsaved carry\n');
  expect(fixture.head()).toBe(main);
  const result = await resumed.handoff('submit-saved', { ...files, paths: [] });
  expect(result).toMatchObject({ state: 'succeeded', disposition: 'merged', paths: ['first.txt', 'second.txt'],
    save: { state: 'no_change', head: branchHead, paths: [] }, push: { state: 'merged' } });
  expect(fixture.head(resumed.attempt.group)).toBe(branchHead);
  expect(readFileSync(join(fixture.main, 'first.txt'), 'utf8')).toBe('saved first\n');
  expect(readFileSync(join(fixture.main, 'second.txt'), 'utf8')).toBe('saved second\n');
  expect(readFileSync(join(fixture.main, 'carry.txt'), 'utf8')).toBe(seed['carry.txt']);
  expect(resumed.read('carry.txt')).toBe('unsaved carry\n');
  const merged = fixture.head();
  expect(await resumed.handoff('submit-saved', { ...files, paths: [] })).toEqual(result);
  expect(fixture.head()).toBe(merged);
  expect(readFileSync(join(fixture.root, 'first.txt'), 'utf8')).toBe(seed['first.txt']);
  expect(fixture.gitSnapshot()).toEqual(git);
}), 15_000);

mounted('direct submit saves actual subprocess writes and leaves existing forks and Git unchanged', () => withHandoffFixture(seed, async fixture => {
  const before = fixture.gitSnapshot();
  const author = await fixture.start('Author');
  const peer = await fixture.start('Peer');
  // No Conductor read/write wrapper observes the failed tool or attributes its writes.
  const run = Bun.spawnSync([process.execPath, '-e', `const fs = require('node:fs');
    fs.writeFileSync('first.txt', 'formatter output\\n'); fs.writeFileSync('second.txt', 'wrote before failure\\n'); process.exit(7);`],
  { cwd: author.ctx.cwd, stdout: 'pipe', stderr: 'pipe' });
  expect(run.exitCode).toBe(7);
  expect(await author.handoff('direct', files)).toMatchObject({ state: 'succeeded', disposition: 'merged',
    save: { state: 'saved', paths: ['first.txt', 'second.txt'] }, push: { state: 'merged', paths: ['first.txt', 'second.txt'] } });
  expect(readFileSync(join(fixture.main, 'first.txt'), 'utf8')).toBe('formatter output\n');
  expect(peer.read('second.txt')).toBe(seed['second.txt']);
  const later = await fixture.start('Later');
  expect(later.read('second.txt')).toBe('wrote before failure\n');
  const merged = fixture.head();
  expect(await later.handoff('no-net-changes', files)).toMatchObject({ state: 'succeeded', disposition: 'no_change',
    paths: [], save: { state: 'no_change', head: merged }, push: { state: 'no_change', head: merged } });
  expect(fixture.head()).toBe(merged);
  expect(readFileSync(join(fixture.root, 'second.txt'), 'utf8')).toBe(seed['second.txt']);
  expect(fixture.gitSnapshot()).toEqual(before);
}), 12_000);

mounted('report and blocker leave saved commits and drafts recoverable without touching mainline or Git', () => withHandoffFixture(seed, async fixture => {
  const git = fixture.gitSnapshot();
  const main = fixture.head();
  const branches = new Map<string, string>();
  for (const [name, input, disposition] of [['Reporter', report, 'report'], ['Blocked', blocked, 'blocked']] as const) {
    const expert = await fixture.start(name);
    expert.edit('first.txt', 'previously saved\n');
    expect(await expert.handoff('save', ready)).toMatchObject({ disposition: 'saved' });
    const branch = fixture.head(expert.attempt.group);
    expert.edit('second.txt', 'unsubmitted work\n');
    const result = await expert.handoff('report', input);
    expect(result).toMatchObject({ state: 'succeeded', disposition, paths: [], summary: input.summary });
    expect(result).not.toHaveProperty('save');
    expect(result).not.toHaveProperty('push');
    expect(await expert.handoff('report', input)).toEqual(result);
    await expect(expert.handoff('report', { ...input, summary: 'different' })).rejects.toThrow('KEY_REUSED');
    expect(planExecution(fixture.store.view(), expert.attempt.id).history.at(-1)?.report).toMatchObject({ summary: input.summary });
    expect(fixture.head(expert.attempt.group)).toBe(branch);
    expect(expert.read('second.txt')).toBe('unsubmitted work\n');
    expect(fixture.head()).toBe(main);
    branches.set(expert.attempt.group, branch);
  }
  await fixture.restart();
  for (const [group, head] of branches) {
    const restored = await recoverGroup(fixture.store, fixture.workspace, group);
    expect(fixture.head(group)).toBe(head);
    expect(readFileSync(join(restored.cwd, 'first.txt'), 'utf8')).toBe('previously saved\n');
    expect(readFileSync(join(restored.cwd, 'second.txt'), 'utf8')).toBe('unsubmitted work\n');
  }
  expect(fixture.head()).toBe(main);
  expect(readFileSync(join(fixture.main, 'first.txt'), 'utf8')).toBe(seed['first.txt']);
  expect(readFileSync(join(fixture.root, 'first.txt'), 'utf8')).toBe(seed['first.txt']);
  expect(fixture.gitSnapshot()).toEqual(git);
}), 12_000);

mounted('interrupted push and lost response replay the saved submit through the scoped provider without taking late edits',
  () => withHandoffFixture(seed, async fixture => {
    const before = fixture.gitSnapshot();
    const main = fixture.head();
    const expert = await fixture.start('Author');
    expert.edit('first.txt', 'first saved\n');
    let request = 0;
    const relay = serveProvider(fixture.workspace, expert.attempt.group, () => {}, {
      protectSave: key => protectSavedBranch(fixture.store, fixture.workspace, fixture.lease, expert.attempt.group, key),
      async push(key, signal) {
        request++;
        if (request === 1) throw new WorkspaceTransportError('fault before installing the merge');
        const result = await pushBranch(fixture.store, fixture.workspace, fixture.lease, expert.attempt.group, key, signal);
        if (request === 2) throw new WorkspaceTransportError('fault after installing the merge');
        return result;
      },
    });
    const remote = connectProvider(relay.capability, expert.attempt.group);
    try {
      const handoff = expert.connect(remote);
      const actor = { goalId: fixture.lease.goalId, runEpoch: fixture.lease.runEpoch, actorSid: expert.attempt.sid! };
      const first = await handoff('retry', files);
      expect(first).toMatchObject({ state: 'pending', disposition: 'pending', code: 'PROVIDER_LOST',
        save: { state: 'saved', paths: ['first.txt'] } });
      expect(fixture.store.receipt(actor, expert.attempt.attemptId, 'retry')).toMatchObject({ state: 'pending',
        result: { disposition: 'pending', save: { state: 'saved', paths: ['first.txt'] } } });
      expect(fixture.head()).toBe(main);
      const branch = fixture.head(expert.attempt.group);
      expert.edit('first.txt', 'later draft\n');
      expert.edit('second.txt', 'unrelated draft\n');
      await expect(handoff('retry', { ...files, paths: ['second.txt'] })).rejects.toThrow('KEY_REUSED');
      const lost = await expert.connect(remote)('retry', files);
      expect(lost).toMatchObject({ state: 'pending', code: 'PROVIDER_LOST', save: { head: branch } });
      const merged = fixture.head();
      expect(merged).not.toBe(main);
      const replay = await expert.connect(remote)('retry', files);
      expect(replay).toMatchObject({ state: 'succeeded', disposition: 'merged', paths: ['first.txt'], save: { head: branch },
        push: { head: merged } });
      expect(await handoff('retry', files)).toEqual(replay);
      expect(fixture.head()).toBe(merged);
      expect(fixture.head(expert.attempt.group)).toBe(branch);
      expect(readFileSync(join(fixture.main, 'first.txt'), 'utf8')).toBe('first saved\n');
      expect(readFileSync(join(fixture.main, 'second.txt'), 'utf8')).toBe(seed['second.txt']);
      expect(expert.read('first.txt')).toBe('later draft\n');
      expect(fixture.gitSnapshot()).toEqual(before);
    } finally { await remote.close(); relay.close(); }
  }), 12_000);

mounted('an unrelated open writer does not block a selected save; scoped writer release unblocks retry',
  () => withHandoffFixture(seed, async fixture => {
    const expert = await fixture.start('Author');
    const relay = serveProvider(fixture.workspace, expert.attempt.group, () => {}, {
      protectSave: key => protectSavedBranch(fixture.store, fixture.workspace, fixture.lease, expert.attempt.group, key),
      push: (key, signal) => pushBranch(fixture.store, fixture.workspace, fixture.lease, expert.attempt.group, key, signal),
    });
    const remote = connectProvider(relay.capability, expert.attempt.group);
    const handoff = expert.connect(remote);
    const released = Promise.withResolvers<void>();
    const detach = remote.onWritersReleased!(event => {
      if (event.groupId === expert.attempt.group && event.generation === expert.attempt.generation) released.resolve();
    });
    try {
      const descriptor = openSync(join(expert.ctx.cwd, 'carry.txt'), 'w');
      try {
        expert.edit('first.txt', 'selected text\n');
        writeSync(descriptor, 'first background write\n');
        const selected = { ...ready, paths: ['first.txt'] };
        expect(await handoff('selected', selected)).toMatchObject({ disposition: 'saved', paths: ['first.txt'] });
        const pending = await handoff('writer', { ...ready, paths: ['carry.txt'] });
        expect(pending).toMatchObject({ state: 'pending', code: 'WRITERS_PENDING' });
        expect(pending).not.toHaveProperty('save');
        writeSync(descriptor, 'late background write\n');
        writeFileSync(join(expert.ctx.cwd, 'first.txt'), 'edited after ready\n');
        expect(await handoff('selected', selected)).toMatchObject({ disposition: 'saved', paths: ['first.txt'] });
        expect(expert.read('first.txt')).toBe('edited after ready\n');
      } finally { closeSync(descriptor); }
      await released.promise;
      expect(await handoff('writer', { ...ready, paths: ['carry.txt'] })).toMatchObject({ disposition: 'saved' });
      expect(await handoff('submit-saved', { ...files, paths: [] })).toMatchObject({ disposition: 'merged' });
      expect(readFileSync(join(fixture.main, 'first.txt'), 'utf8')).toBe('selected text\n');
      expect(readFileSync(join(fixture.main, 'carry.txt'), 'utf8')).toBe('first background write\nlate background write\n');
    } finally { detach(); await remote.close(); relay.close(); }
  }), 12_000);

mounted('wrong expert identity and cancellation cannot reserve or advance branch work', () => withHandoffFixture(seed, async fixture => {
  const author = await fixture.start('Author');
  const peer = await fixture.start('Peer');
  const session = new SharedExpert(fixture.store, fixture.workspace, author.attempt, author.ctx, directoryIdentity(author.ctx.cwd));
  const invoke = handoffTool(session);
  const actor = { goalId: fixture.lease.goalId, runEpoch: fixture.lease.runEpoch, actorSid: author.attempt.sid! };
  author.edit('first.txt', 'author draft\n');
  const head = fixture.head(author.attempt.group);
  await expect(invoke('select', ready, peer.ctx)).rejects.toThrow(/bound workspace identity/);
  const cancelled = AbortSignal.abort(new Error('Cancelled handoff'));
  await expect(invoke('select', ready, author.ctx, cancelled)).rejects.toThrow('Cancelled handoff');
  expect(fixture.store.receipt(actor, author.attempt.attemptId, 'select')).toBeNull();
  expect(fixture.head(author.attempt.group)).toBe(head);
  const saved = await invoke('select', ready, author.ctx);
  expect(saved).toMatchObject({ disposition: 'saved', paths: ['first.txt'] });
  await expect(invoke('select', ready, peer.ctx)).rejects.toThrow(/bound workspace identity/);
  expect(await invoke('select', ready, author.ctx)).toEqual(saved);
  expect(readFileSync(join(fixture.main, 'first.txt'), 'utf8')).toBe(seed['first.txt']);
}), 12_000);
