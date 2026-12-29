import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { merklePageTable } from '../src/storage/merkle-pages.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import { contentCatalogPath } from './content-interoperability-fixture.ts';
import { countRows, inspectSqlite } from './scan-background-fixture.ts';

export type DurableCounts = { catalogObjects: number; immutablePages: number };
export type DurableDelta = { newCatalogObjects: number; newImmutablePages: number };

export function durableCounts(root: string) {
  using objects = new Database(contentCatalogPath(root), { readonly: true, strict: true });
  return { catalogObjects: countRows(objects, 'content_objects'),
    immutablePages: inspectSqlite(root, db => countRows(db, merklePageTable)) };
}

export function countDelta(before: DurableCounts, after: DurableCounts): DurableDelta {
  return { newCatalogObjects: after.catalogObjects - before.catalogObjects,
    newImmutablePages: after.immutablePages - before.immutablePages };
}

type Activity = { id: string; openedAt: number; readStartedAt: number; readReturnedAt: number; closedAt: number };

// Separate mounted file descriptors, with an actual read on each. The common
// window is measured at the caller boundary, not in the kernel/provider.
export async function mountedReaders(members: readonly { id: string; cwd: string }[], path: string, expected: string) {
  const opened = await Promise.allSettled(members.map(async member =>
    ({ ...member, fd: await open(join(member.cwd, path), 'r'), openedAt: performance.now() })));
  const readers = opened.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  const failed = opened.find(result => result.status === 'rejected');
  if (failed) {
    await Promise.allSettled(readers.map(reader => reader.fd.close()));
    throw failed.reason;
  }
  const finished: Activity[] = [];
  let closed = false;
  return {
    async read() {
      const results = await Promise.allSettled(readers.map(async ({ id, fd, openedAt }) => {
        const readStartedAt = performance.now();
        const bytes = await fd.readFile('utf8');
        const readReturnedAt = performance.now();
        assert.equal(bytes, expected, id);
        finished.push({ id, openedAt, readStartedAt, readReturnedAt, closedAt: 0 });
      }));
      const error = results.find(result => result.status === 'rejected');
      if (error) throw error.reason;
    },
    async close() {
      if (closed) return;
      closed = true;
      const byId = new Map(finished.map(activity => [activity.id, activity]));
      await Promise.all(readers.map(async ({ fd, id }) => {
        await fd.close();
        const activity = byId.get(id);
        if (activity) activity.closedAt = performance.now();
      }));
    },
    evidence() {
      assert(closed && finished.length === readers.length);
      const simultaneous = (start: 'openedAt' | 'readStartedAt', end: 'closedAt' | 'readReturnedAt') => {
        let live = 0, peak = 0;
        const points = finished.flatMap(activity => activity[end] > activity[start] ?
          [{ time: activity[start], delta: 1 }, { time: activity[end], delta: -1 }] : []);
        for (const { delta } of points.sort((a, b) => a.time - b.time || a.delta - b.delta)) peak = Math.max(peak, live += delta);
        return peak;
      };
      return { reads: finished, peakOpenReadHandles: simultaneous('openedAt', 'closedAt'),
        peakOutstandingReadRequests: simultaneous('readStartedAt', 'readReturnedAt'), providerParallelism: null };
    },
  };
}

// Observe calls to the actual provider, not a model of its behavior. A reply
// is separate from a durable group head and does not prove a successful install.
export function observeNative(workspace: Workspace) {
  const attempts: Array<{ command: string; group: string; startedAt: number; returnedAt?: number;
    rejectedAt?: number; checkpointId?: string; seq?: number }> = [];
  const switchView = workspace.switchView;
  const installRestoreView = workspace.installRestoreView;
  const capture = workspace.capture;
  const checkpoint = workspace.checkpoint;
  const inspect = workspace.inspect;
  let captures = 0, checkpoints = 0, inspections = 0;
  const call = async <T extends { id?: string; checkpointId?: string; seq: number }>(command: string, group: string, perform: () => Promise<T | undefined>) => {
    const event: (typeof attempts)[number] = { command, group, startedAt: performance.now() };
    attempts.push(event);
    try {
      const result = await perform();
      if (result) {
        event.returnedAt = performance.now();
        event.checkpointId = result.id ?? result.checkpointId;
        event.seq = result.seq;
      } else event.rejectedAt = performance.now();
      return result;
    } catch (error) {
      event.rejectedAt = performance.now();
      throw error;
    }
  };
  if (switchView) workspace.switchView = async (...args) => (await call('switchView', args[0], () => switchView.apply(workspace, args)))!;
  if (installRestoreView) workspace.installRestoreView = (...args) => call('installRestoreView', args[0], () => installRestoreView.apply(workspace, args));
  workspace.capture = (...args) => { captures++; return capture.apply(workspace, args); };
  workspace.checkpoint = (...args) => { checkpoints++; return checkpoint.apply(workspace, args); };
  workspace.inspect = (...args) => { inspections++; return inspect.apply(workspace, args); };
  return {
    evidence() { return { attempts: [...attempts], verificationCalls: { capture: captures, checkpoint: checkpoints, inspect: inspections } }; },
    [Symbol.dispose]() { Object.assign(workspace, { switchView, installRestoreView, capture, checkpoint, inspect }); },
  };
}
