import { addAbortListener } from 'node:events';
import { DiscoveryFlag, startDiscovery, type DiscoveryCandidate, type DiscoveryEvents, type DiscoveryLoss,
  type DiscoverySource } from '../host/discovery-wire.ts';
import { sameDiscoveryRoot } from '../storage/real-discovery-cursor.ts';

const candidateLimit = 4096;
const candidateBytes = 512 * 1024;
const position = /^(?:0|[1-9]\d{0,19})$/;

export type BaselineWindow = {
  fence(): Promise<BaselineChanges>;
  close(): Promise<void>;
};

export type BaselineChanges = {
  gap: boolean;
  degraded?: string;
  reconnect?: true;
  candidates: readonly DiscoveryCandidate[];
  unknownWriter: boolean;
};

async function cancellable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  const stopped = Promise.withResolvers<never>();
  using cancel = addAbortListener(signal, () => stopped.reject(signal.reason));
  return await Promise.race([work, stopped.promise]);
}

/** Subscription readiness comes before the first sample; only an ordered fence can prove a quiet interval. */
export async function openBaselineWindow(root: string, rootIdentity: string, signal?: AbortSignal): Promise<BaselineWindow> {
  signal?.throwIfAborted();
  let source: DiscoverySource | undefined;
  let tail = '', persistentGap: string | undefined;
  let gap = false, lost = false, unknownWriter = false, bytes = 0;
  const early: DiscoveryEvents[] = [];
  const pending = new Map<string, DiscoveryCandidate>();
  const outstanding = new Set<string>();
  function enqueue(candidate: DiscoveryCandidate, writerSnapshot = false) {
    const key = JSON.stringify([candidate.path, candidate.fileId, candidate.parentId]);
    const previous = pending.get(key);
    const weight = previous ? 0 : Buffer.byteLength(key);
    if (pending.size + (previous ? 0 : 1) > candidateLimit || bytes + weight > candidateBytes) {
      gap = true;
      unknownWriter ||= !!(candidate.flags & DiscoveryFlag.unclosed);
      return;
    }
    bytes += weight;
    if (writerSnapshot) outstanding.add(key);
    pending.set(key, { ...candidate, flags: candidate.flags | ((previous?.flags ?? 0) & ~DiscoveryFlag.unclosed) });
  }
  function receive(message: DiscoveryEvents | DiscoveryLoss) {
    if (message.type === 'loss') { lost = true; return; }
    if (!source) {
      if (early.length < 8) early.push(message);
      else lost = true;
      return;
    }
    if (message.source.instance !== source.instance || message.source.rootIdentity !== source.rootIdentity ||
        message.source.volume !== source.volume || message.source.journal !== source.journal || message.source.rules !== source.rules) {
      lost = true;
      return;
    }
    const writerSnapshot = !!message.cursor && message.cursor === tail;
    if (message.cursor) {
      if (!tail || message.from !== tail || !position.test(message.cursor) || BigInt(message.cursor) < BigInt(tail) ||
          BigInt(message.cursor) > 0xffff_ffff_ffff_ffffn || writerSnapshot &&
          message.candidates.some(candidate => !(candidate.flags & DiscoveryFlag.unclosed))) {
        lost = true;
        return;
      }
      tail = message.cursor;
    }
    for (const candidate of message.candidates) enqueue(candidate, writerSnapshot);
  }
  const session = startDiscovery({ root, rootIdentity }, receive);
  try {
    const ready = await cancellable(session.ready, signal);
    source = ready.source;
    if (!sameDiscoveryRoot(rootIdentity, source.rootIdentity)) {
      throw new Error('Baseline observation belongs to a different worktree root.');
    }
    if (ready.cursor) {
      if (!position.test(ready.cursor) || BigInt(ready.cursor) > 0xffff_ffff_ffff_ffffn) lost = true;
      else tail = ready.cursor;
    } else if (ready.gap.startsWith('inotify-degraded:') || process.platform === 'win32') persistentGap = ready.gap;
    if (process.platform === 'darwin') persistentGap = 'fsevents-write-coverage-unavailable';
    for (const candidate of ready.candidates) if (candidate.flags & DiscoveryFlag.unclosed) enqueue(candidate);
    for (const message of early) receive(message);
    early.length = 0;
  } catch (error) {
    await session.close();
    signal?.throwIfAborted();
    if (source) throw error;
    persistentGap = 'discovery-unavailable';
    lost = true;
  }
  return {
    async fence(): Promise<BaselineChanges> {
      signal?.throwIfAborted();
      let degraded: string | undefined;
      if (!lost) {
        try {
          const fenced = await cancellable(session.fence(), signal);
          if (!gap && fenced.gap && fenced.gap === persistentGap) degraded = persistentGap;
          gap ||= !!fenced.gap;
        } catch { signal?.throwIfAborted(); lost = true; }
      }
      if (lost) degraded = source ? undefined : persistentGap;
      const complete = !gap && !lost && process.platform === 'win32' && !!source?.journal;
      const candidates: DiscoveryCandidate[] = [];
      for (const [key, candidate] of pending) {
        // Earlier observations of an open writer are only definitive until the
        // next bounded Windows fence reports its complete outstanding set.
        candidates.push(complete && !outstanding.has(key) && candidate.flags & DiscoveryFlag.unclosed
          ? { ...candidate, flags: candidate.flags & ~DiscoveryFlag.unclosed } : candidate);
      }
      const result: BaselineChanges = { gap: gap || lost, degraded,
        ...(lost && source && { reconnect: true }), candidates, unknownWriter };
      gap = unknownWriter = false;
      bytes = 0;
      pending.clear();
      outstanding.clear();
      return result;
    },
    close: session.close,
  };
}
