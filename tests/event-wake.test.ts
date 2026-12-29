import { expect, test } from 'bun:test';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { readSyncStatus } from '../src/collaboration/sync.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { markFeedbackDelivered, type FeedbackRecord } from '../src/planning/control.ts';
import type { Board } from '../src/planning/model.ts';
import { processStopped } from '../src/storage/process-identity.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';
import { readLedger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { posixP2 } from './p2-recovery-fixture.ts';
import { branch, initialize, originalText, startOwner, tracked } from './p2-restore-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || (process.platform !== 'win32' && !posixP2));
const main = 'event-wake-main';
type Mode = 'local' | 'isolated';
const modes: Mode[] = ['local', 'isolated'];
const clock = () => performance.timeOrigin + performance.now();

async function until<T>(label: string, read: () => T | undefined): Promise<T> {
  const deadline = performance.now() + 6_000;
  do {
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(20);
  } while (performance.now() < deadline);
  throw Error(`No observed ${label}`);
}

async function peerFeedback(root: string, mode: Mode, text: string) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'event-wake-peer.ts'), root, mode, main, text],
    { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  const fact = JSON.parse(out) as { pid: number; feedbackId: number; startedAt: number; committedBy: number };
  expect(fact.pid).not.toBe(process.pid);
  return fact;
}

live.each(modes)('%s mounted owner observes committed changes, writer release and restart without a stale wake', async mode => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-event-wake-')));
  const ctx = { getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
  const initial = 'Use the verified mounted workspace.';
  const whileReading = 'Recheck the input that arrived during delivery.';
  const remote = 'Inspect the new requirements from Main.';
  const queuedAtExit = 'Keep the result available during coordinator shutdown.';
  const duringGap = 'Read the result after restarting supervision.';
  const modified = 'external input, not a team draft\n';
  const files = new Set<number>();
  const feedback = new Map<string, { record: FeedbackRecord; at: number }>();
  const snapshots: { board: Board; at: number }[] = [];
  const violations: string[] = [];
  let db: WorkspaceStore | undefined;
  let owner: WorkspaceOwner | undefined;
  let successor: WorkspaceOwner | undefined;
  let retired = false;
  let gapStartedAt = 0;
  try {
    initialize(root);
    const head = git(root, ['rev-parse', 'HEAD']).text();
    const index = readFileSync(join(root, '.git', 'index'));
    const store = db = openWorkspaceStore(root, mode);
    store.start('Observe real control commits and native writer release');
    owner = startOwner(store, root, 'first-wake-owner');
    const lease = owner.lease;
    store.mutate(board => { board.hostMainSid = main; }, lease);
    const provider = await owner.ensureProvider();
    const mount = await recoverGroup(store, provider, branch);
    const before = store.view().workspace!.head!;
    const registration = store.view().workspace!.provider!;
    expect(mount.cwd).not.toBe(root);
    const file = join(mount.cwd, tracked);
    expect(readFileSync(file, 'utf8')).toBe(originalText);
    expect(store.view().workspace!.mode).toBe(mode);

    owner.observe(ctx, record => {
      if (feedback.has(record.text)) violations.push(`Duplicate feedback #${record.feedbackId}`);
      feedback.set(record.text, { record, at: clock() });
      if (record.text === initial) {
        gapStartedAt = clock();
        // This real commit happens while the owner is using the previous board projection.
        submitUserFeedback(store, main, whileReading, 'direction');
      }
    }, board => snapshots.push({ board, at: clock() }));
    await until('initial owner projection', () => snapshots[0]);
    await owner.subscribeRealInputs().flush();

    const firstAt = clock();
    const first = submitUserFeedback(store, main, initial, 'direction');
    const delivered = await until('same-connection feedback', () => feedback.get(initial));
    expect(delivered.record.feedbackId).toBe(first.feedbackId);
    const gapped = await until('feedback committed inside delivery', () => feedback.get(whileReading));
    expect(gapped.record.feedbackId).toBe(first.feedbackId + 1);
    const cross = await peerFeedback(root, mode, remote);
    const received = await until('cross-process feedback', () => feedback.get(remote));
    expect(received.record.feedbackId).toBe(cross.feedbackId);

    files.add(openSync(file, 'r+'));
    files.add(openSync(file, 'r+'));
    expect((await provider.status()).views[branch]?.writableHandles).toBe(2);
    writeFileSync(join(root, tracked), modified);
    const busy = await until('BUSY sync proof on the mounted group', () => store.read((board, db) => {
      const tx = readLedger(board, db, branch);
      const state = tx && readSyncStatus(tx);
      return state?.reason === 'BUSY' && state.targetRev !== before ? state : undefined;
    }, lease));
    expect(busy.head).toBe(before);
    const closeOne = () => { const fd = files.values().next().value!; closeSync(fd); files.delete(fd); };
    closeOne();
    await untilStatus(() => provider.status(), status => status.views[branch]?.writableHandles === 1);
    expect(store.view().groups?.find(group => group.groupId === branch)?.syncedRev).toBe(before);
    expect(readFileSync(file, 'utf8')).toBe(originalText);

    const releasedAt = clock();
    closeOne();
    // No native status request, tool call or forced sync after the last close. Read the owner's result.
    const observed = await until('synchronized branch after final close', () => snapshots.find(({ board }) =>
      board.workspace?.head === busy.targetRev && board.groups?.find(group => group.groupId === branch)?.syncedRev === busy.targetRev));
    expect(readFileSync(file, 'utf8')).toBe(modified);

    files.add(openSync(file, 'r+'));
    const stop = submitUserFeedback(store, main, 'Stop the team without altering the user input.', 'stop');
    await until('stopping control with a live writer', () => snapshots.find(({ board }) => board.control?.mode === 'stopping'));
    expect(store.view().control?.mode).toBe('stopping');
    expect(store.view().control?.feedback.find(record => record.feedbackId === stop.feedbackId)?.appliedRevision).toBeUndefined();
    const stopReleasedAt = clock();
    closeOne();
    const stopped = await until('verified stopped control', () => snapshots.find(({ board }) => board.control?.mode === 'stopped'));
    expect(store.view().control?.feedback.find(record => record.feedbackId === stop.feedbackId)?.appliedRevision).toBeDefined();
    store.mutate(board => {
      for (const { record } of feedback.values()) markFeedbackDelivered(board, record.feedbackId);
    }, lease);
    const oldCalls = { feedback: feedback.size, snapshots: snapshots.length };
    const queued = submitUserFeedback(store, main, queuedAtExit, 'direction');
    await owner.drain(ctx);
    retired = true;
    expect(processStopped(registration.pid!, registration.identity!)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(store.view().workspace).toMatchObject({ cleanupProgress: { stage: 'released', blockers: [] } });
    expect(store.view().workspace!.coordinator).toBeUndefined();
    expect(store.view().workspace!.provider).toBeUndefined();

    const nextLease = store.claimCoordinator('successor-wake-owner');
    expect(nextLease.runEpoch).toBe(lease.runEpoch + 1);
    const missed = await peerFeedback(root, mode, duringGap);
    successor = new WorkspaceOwner(store, root, nextLease, 'RecoveryLead', 'Main');
    const nextProvider = await successor.ensureProvider();
    const nextMount = await recoverGroup(store, nextProvider, branch);
    expect(readFileSync(join(nextMount.cwd, tracked), 'utf8')).toBe(modified);
    const caughtUp: number[] = [];
    successor.observe(ctx, record => { caughtUp.push(record.feedbackId); });
    await until('durable feedback after the observation gap', () => caughtUp.includes(missed.feedbackId) ? true : undefined);
    // One real repair interval gives the old SQLite watcher a chance to fire if shutdown leaked it.
    await Bun.sleep(1_100);
    expect(caughtUp).toEqual([queued.feedbackId, missed.feedbackId]);
    expect({ feedback: feedback.size, snapshots: snapshots.length }).toEqual(oldCalls);
    expect(violations).toEqual([]);
    await successor.drain(ctx);
    expect(readFileSync(join(root, tracked), 'utf8')).toBe(modified);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
    expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
    console.log(JSON.stringify({ type: 'mounted-event-latency', mode,
      sameConnectionMs: delivered.at - firstAt, commitDuringDeliveryMs: gapped.at - gapStartedAt,
      crossProcessMs: { lowerBound: Math.max(0, received.at - cross.committedBy), upperBound: received.at - cross.startedAt },
      finalWritableCloseToSyncMs: observed.at - releasedAt, finalWritableCloseToStoppedMs: stopped.at - stopReleasedAt }));
  } finally {
    for (const fd of files) closeSync(fd);
    try {
      if (successor) await successor.drain(ctx);
      else if (!retired) await owner?.drain(ctx);
    } finally {
      db?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 25_000);

async function untilStatus<T>(sample: () => Promise<T>, matches: (sample: T) => boolean) {
  const deadline = performance.now() + 6_000;
  do {
    const fact = await sample();
    if (matches(fact)) return fact;
    await Bun.sleep(20);
  } while (performance.now() < deadline);
  throw Error('No observed native handle release');
}
