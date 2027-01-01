import assert from 'node:assert/strict';
import { existsSync, lstatSync, statfsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceStats } from '../../src/workspace/workspace.ts';
import { artifacts, compactArtifacts, objectInventory, stateDb } from './git-baseline-storage.ts';
import type { ProviderObservation } from './vfs-omp-observe.ts';
import { assertBudget } from './vfs-scale.ts';

const minimumBytes = 1024 ** 3;

export function volume(path: string) {
  const stat = statfsSync(path, { bigint: true });
  const available = stat.bavail * stat.bsize;
  const device = statSync(path, { bigint: true }).dev;
  return { path, availableBytes: Number(available), device: String(device),
    filesystem: String(stat.type), blockBytes: Number(stat.bsize) };
}

export function assertReserve(path: string) {
  const observed = volume(path);
  assert(observed.availableBytes >= minimumBytes,
    `Disposable input, package caches and output need at least ${minimumBytes} available bytes on ${path}`);
  return { ...observed, reserveBytes: minimumBytes };
}

export function externalStorage(paths: readonly string[]) {
  return paths.map(path => ({ path, present: lstatSync(path, { throwIfNoEntry: false }) !== undefined,
    ...compactArtifacts(artifacts(path)) }));
}

export function installedStorage(root: string, caches: readonly string[]) {
  const ctl = join(root, '.omp', 'conductor');
  const statePath = join(ctl, 'state.db');
  let state = null;
  if (existsSync(statePath)) {
    using db = stateDb(root);
    const pragma = (name: string) => Number(db.query(`PRAGMA ${name}`).values()[0]![0]);
    const pageSize = pragma('page_size'), pages = pragma('page_count'), freePages = pragma('freelist_count');
    state = { pageSize, pages, freePages, usedBytes: pageSize * (pages - freePages), fileBytes: statSync(statePath).size,
      walBytes: statSync(`${statePath}-wal`, { throwIfNoEntry: false })?.size ?? 0 };
  }
  const catalog = objectInventory(root);
  const loose = join(ctl, 'objects');
  return { state, catalog: catalog.pages, catalogBodies: catalog.cas, loose: compactArtifacts(artifacts(loose)),
    caches: externalStorage(caches) };
}

type Body = { path: string; bytes: number; sha256: string };
type SharedBody = { bytes: number; sha256: string; locations: { index: number; path: string }[] };
export type ManifestTotals = { logicalBytes: number; uniqueBytes: number; registeredBodies: number; bodies: SharedBody[] };

export function manifestTotals(groups: readonly { index: number; files: readonly Body[] }[]): ManifestTotals {
  const byBody = new Map<string, SharedBody>();
  let logicalBytes = 0;
  for (const { index, files } of groups) for (const { path, bytes, sha256 } of files) {
    assert(Number.isSafeInteger(bytes) && bytes >= 0);
    assert.match(sha256, /^[0-9a-f]{64}$/);
    logicalBytes += bytes;
    const key = `${bytes}:${sha256}`;
    let body = byBody.get(key);
    if (!body) byBody.set(key, body = { bytes, sha256, locations: [] });
    body.locations.push({ index, path });
  }
  const bodies = [...byBody.values()].sort((a, b) => a.bytes - b.bytes || a.sha256.localeCompare(b.sha256));
  const uniqueBytes = bodies.reduce((total, body) => total + body.bytes, 0);
  const registeredBodies = bodies.filter(body => body.bytes !== 0).length;
  return { logicalBytes, uniqueBytes, registeredBodies, bodies };
}

export function verifyFanoutBudget(observation: ProviderObservation, initial: ProviderObservation) {
  const { stats, status } = observation;
  assert.deepEqual([status.pid, status.instance, status.epoch, status.rootIdentity, status.backend],
    [initial.status.pid, initial.status.instance, initial.status.epoch, initial.status.rootIdentity, initial.status.backend]);
  for (const [name, view] of Object.entries(status.views)) {
    assert(!view.ioFault && !view.checkpoint.uncertain, `Native I/O or checkpoint failure for ${name}`);
  }
  assert(stats.budget.peak.sequence >= initial.stats.budget.peak.sequence);
  return assertBudget(stats, initial.stats.budget.limitBytes);
}

export type FanoutIdleBudget = { gitGrantPinnedBytes: number; controlCompletionBytes: number };

export function quiescent({ status, stats }: ProviderObservation, idle: FanoutIdleBudget) {
  const { current, queuedRequests } = stats.budget;
  // A mounted provider's Git delta grant retains a reclaimable-class pin for
  // its lifetime. Accept only the original pin in that class, never I/O pins
  // or extra pins introduced by installations, reads, or checkpoint work.
  return Object.values(status.views).every(view => !view.writableHandles && !view.checkpoint.dirty && view.checkpoint.seq === view.seq) &&
    current.pinnedBytes === idle.gitGrantPinnedBytes && current.byClass.reclaimable.pinnedBytes === idle.gitGrantPinnedBytes &&
    current.completionBytes === idle.controlCompletionBytes && !current.reservedBytes && !queuedRequests &&
    !stats.dedupPending && !stats.dedupInFlight && !stats.privateBufferBytes && !stats.temporaryPendingBytes &&
    !stats.temporaryPendingExtents && stats.privateResidentBytes + stats.temporaryUsedBytes === stats.privatePayloadBytes &&
    current.byClass.privatePayload.usedBytes === stats.privateResidentBytes;
}

export function matchingManifest(stats: WorkspaceStats, base: WorkspaceStats, manifest: ManifestTotals) {
  return BigInt(stats.dedupUniqueBytes) - BigInt(base.dedupUniqueBytes) === BigInt(manifest.uniqueBytes) &&
    stats.dedupUniqueBodies - base.dedupUniqueBodies === manifest.registeredBodies &&
    stats.dedupIndexEntries === stats.dedupUniqueBodies &&
    stats.privatePayloadBytes - base.privatePayloadBytes === manifest.uniqueBytes;
}
