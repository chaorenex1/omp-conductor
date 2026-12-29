import { expect, test } from 'bun:test';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { markFeedbackDelivered, type FeedbackRecord } from '../src/planning/control.ts';
import type { Board } from '../src/planning/model.ts';
import { processStopped } from '../src/storage/process-identity.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';
import { posixP2 } from './p2-recovery-fixture.ts';
import { initialize, originalText, tracked } from './p2-restore-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || (process.platform !== 'win32' && !posixP2));
const main = 'event-wake-main';
const member = 'EventCoordinator';

async function until<T>(label: string, read: () => T | undefined): Promise<T> {
  const deadline = performance.now() + 3_000;
  do {
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(20);
  } while (performance.now() < deadline);
  throw Error(`No observed ${label}`);
}

async function peerFeedback(root: string, teamId: string, text: string) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'event-wake-peer.ts'), root, teamId, main, text],
    { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  const fact = JSON.parse(out) as { pid: number; feedbackId: number };
  expect(fact.pid).not.toBe(process.pid);
  return fact.feedbackId;
}

live('owner wakes on committed feedback and final writer release without syncing real input', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-event-wake-'));
  initialize(root);
  const store = openWorkspaceStore(root);
  const ctx = { getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
  const first = 'Inspect the mounted workspace.';
  const reentrant = 'Keep the feedback committed during observation.';
  const remote = 'Represent cross-process Main feedback.';
  const gap = 'Resume observation after the original owner has stopped.';
  const external = 'external input, not a team draft\n';
  const draft = 'private coordinator draft\n';
  const files = new Set<number>();
  const feedback = new Map<string, FeedbackRecord>();
  const snapshots: Board[] = [];
  let owner: WorkspaceOwner | undefined;
  try {
    const head = git(root, ['rev-parse', 'HEAD']).text();
    const index = readFileSync(join(root, '.git', 'index'));
    store.start('Observe committed control changes and native writer release');
    const lease = store.claimCoordinator('first-owner', board => {
      board.hostMainSid = main;
      board.workspace!.coordinatorMember = member;
    });
    store.setBaseline(prepareBaseline(root), lease);
    owner = new WorkspaceOwner(store, root, lease, member, 'Main');
    const mount = await owner.prepareCoordinator();
    const provider = owner.provider!;
    const registration = store.view().workspace!.provider!;
    const file = join(mount.cwd, tracked);
    expect(readFileSync(file, 'utf8')).toBe(originalText);
    owner.observe(ctx, record => {
      expect(feedback.has(record.text)).toBe(false);
      feedback.set(record.text, record);
      if (record.text === first) submitUserFeedback(store, main, reentrant, 'direction');
    }, board => snapshots.push(board));
    await until('initial projection', () => snapshots[0]);
    const request = submitUserFeedback(store, main, first, 'direction');
    expect((await until('same-connection feedback', () => feedback.get(first))).feedbackId).toBe(request.feedbackId);
    expect((await until('reentrant committed feedback', () => feedback.get(reentrant))).feedbackId).toBe(request.feedbackId + 1);
    const peer = await peerFeedback(root, lease.goalId, remote);
    expect((await until('cross-process feedback', () => feedback.get(remote))).feedbackId).toBe(peer);

    const writer = openSync(file, 'r+');
    files.add(writer);
    ftruncateSync(writer, 0);
    writeFileSync(writer, draft);
    const lastWriter = openSync(file, 'r+');
    files.add(lastWriter);
    expect((await provider.status()).views.main?.writableHandles).toBe(2);
    writeFileSync(join(root, tracked), external);
    const stop = submitUserFeedback(store, main, 'Stop without altering the real worktree.', 'stop');
    await until('stopping with live writers', () => snapshots.find(board => board.control?.mode === 'stopping'));
    expect(readFileSync(file, 'utf8')).toBe(draft);
    closeSync(writer); files.delete(writer);
    expect((await provider.status()).views.main?.writableHandles).toBe(1);
    expect(store.view().control?.mode).toBe('stopping');
    closeSync(lastWriter); files.delete(lastWriter);
    // Do not drive provider status or a tool call after the final release.
    const stopped = await until('verified stopped control', () => snapshots.find(board => board.control?.mode === 'stopped'));
    expect(stopped.control?.feedback.find(record => record.feedbackId === stop.feedbackId)?.appliedRevision).toBeDefined();
    store.mutate(board => {
      for (const { feedbackId } of feedback.values()) markFeedbackDelivered(board, feedbackId);
    }, lease);
    await owner.drain(ctx);
    owner = undefined;
    expect(processStopped(registration.pid!, registration.identity!)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(store.view().workspace).toMatchObject({ cleanupProgress: { stage: 'released', blockers: [] } });

    const nextLease = store.claimCoordinator('successor-owner', board => { board.workspace!.coordinatorMember = member; });
    expect(nextLease.runEpoch).toBe(lease.runEpoch + 1);
    const missed = await peerFeedback(root, lease.goalId, gap);
    owner = new WorkspaceOwner(store, root, nextLease, member, 'Main');
    const nextMount = await owner.prepareCoordinator();
    expect(readFileSync(join(nextMount.cwd, tracked), 'utf8')).toBe(draft);
    const oldCount = snapshots.length;
    const caughtUp: number[] = [];
    owner.observe(ctx, record => { caughtUp.push(record.feedbackId); });
    await until('durable feedback after restart', () => caughtUp.includes(missed) ? true : undefined);
    expect(caughtUp).toEqual([missed]);
    expect(snapshots).toHaveLength(oldCount);
    await owner.drain(ctx);
    owner = undefined;
    expect(readFileSync(join(root, tracked), 'utf8')).toBe(external);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
    expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
  } finally {
    for (const fd of files) closeSync(fd);
    try { await owner?.drain(ctx); }
    finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 12_000);
