import { expect } from 'bun:test';
import { chmodSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { contributionObjects } from '../src/collaboration/contribution-replay.ts';
import { DiscoveryFlag, type DiscoveryCandidate, type DiscoveryEvents, type DiscoveryLoss,
  type DiscoveryReady, type DiscoveryRequest, type startDiscovery } from '../src/host/discovery-wire.ts';
import { watchRealInputs } from '../src/host/real-watch.ts';
import { currentRealTree } from '../src/publication/external-input.ts';
import { externalInputs, realInputs } from '../src/storage/input-history.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { assertProjection, enumerate, pathIndexRepository } from './path-index-fixture.ts';

export function discoveryFeed(ready: (request: DiscoveryRequest) =>
  Partial<Pick<DiscoveryReady, 'gap' | 'from' | 'cursor' | 'candidates'>> = () => ({ gap: 'initial-coverage' })) {
  let connection: { send(message: DiscoveryEvents | DiscoveryLoss): void; source: DiscoveryReady['source']; tail: string } | undefined;
  const requests: DiscoveryRequest[] = [];
  const discover: typeof startDiscovery = (request, send) => {
    requests.push(request);
    const source = { instance: String(requests.length), rootIdentity: request.rootIdentity!, volume: 'fixture-volume',
      journal: 'fixture-journal', rules: 1 as const };
    const opened: DiscoveryReady = { type: 'ready', source, gap: '', from: request.cursor ?? '',
      cursor: request.cursor ?? '100', candidates: [], ...ready(request) };
    const current = connection = { source, tail: opened.cursor, send };
    return {
      ready: Promise.resolve(opened),
      async fence() {
        if (connection !== current) throw new Error('Fixture discovery is closed.');
        return { type: 'fence', source, gap: 'fixture-has-no-native-fence' };
      },
      async close() { if (connection === current) connection = undefined; },
    };
  };
  return { discover, requests, events(candidates: DiscoveryCandidate[], cursor = '') {
    const current = connection!;
    const from = cursor ? current.tail : '';
    if (cursor) current.tail = cursor;
    current.send({ type: 'events', source: current.source, from, cursor, candidates });
  }, loss(reason: string) {
    const { source, send } = connection!;
    send({ type: 'loss', source, reason });
  } };
}

export const named = (path: string, flags = 0): DiscoveryCandidate => ({ path, fileId: '', parentId: '', flags });

export async function verifyScopedWatcher(scenario: 'late-rename' | 'deep-retry') {
  const from = 'left/from.txt', to = 'left/to.txt', incoming = 'right/source.txt';
  const deep = 'dir/sub/file.txt', destination = 'destination/saved.txt', temp = 'other/.tmp';
  using repo = pathIndexRepository(scenario === 'late-rename'
    ? { [from]: 'superseded bytes\n', [incoming]: 'latest bytes\n' }
    : { [deep]: 'indexed bytes\n', [destination]: 'destination before\n', 'other/kept': 'settled sibling\n' });
  const { root, write } = repo;
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Reconcile queued watcher input');
    const lease = store.claimCoordinator('test');
    const baseline = prepareBaseline(root);
    store.setBaseline(baseline, lease);
    let beforeConfirm: (() => void) | undefined;
    const intercepted: WorkspaceStore = { ...store, mutate(change, owner, options) {
      const callback = beforeConfirm;
      beforeConfirm = undefined;
      callback?.();
      return store.mutate(change, owner, options);
    } };
    const feed = discoveryFeed();
    const watcher = watchRealInputs(intercepted, lease, { wake() {}, discover: feed.discover });
    try {
      await watcher.flush();
      if (scenario === 'late-rename') {
        renameSync(join(root, from), join(root, to));
        feed.events([named(from), named(to)]);
        beforeConfirm = () => {
          renameSync(join(root, incoming), join(root, to));
          feed.events([named(incoming, DiscoveryFlag.uncertainMembership)]); // No other endpoint was reported.
        };
        await watcher.flush();
        store.read((board, db) => {
          for (const steps of [realInputs(db, board), externalInputs(db, board)]) {
            expect(steps.map(step => step.files.map(file => file.path).sort())).toEqual([[from, to, incoming]]);
          }
        });
      } else {
        write(deep, 'deep edit awaiting retry\n');
        feed.events([named(deep)]);
        write(temp, 'destination after\n');
        renameSync(join(root, temp), join(root, destination));
        feed.events([named(temp, DiscoveryFlag.uncertainMembership)]);
        const directory = join(root, 'dir');
        chmodSync(directory, 0o111); // Traversal still works; listing the widened namespace is denied.
        try {
          const blocked = await watcher.flush().catch(error => error);
          expect(blocked).toMatchObject({ code: 'UNCONFIRMED_REAL_INPUT', evidence: {
            issues: expect.arrayContaining([expect.objectContaining({ path: 'dir', retry: true })]),
          } });
          const entry = store.read((board, db) => currentRealTree(db, board, baseline).get(deep)!);
          expect(contributionObjects(root).read(entry).toString()).toBe('indexed bytes\n');
        } finally { chmodSync(directory, 0o755); }
        // No new filesystem event is delivered after recovery; only the retained ranges can prove the edit.
        await watcher.flush();
        store.read((board, db) => {
          for (const steps of [realInputs(db, board), externalInputs(db, board)]) {
            expect(steps.flatMap(step => step.files.map(file => file.path)).sort()).toEqual([destination, deep]);
          }
        });
      }
      assertProjection(root, store, enumerate(root, { bytes: true }));
      repo.checkGit();
    } finally { await watcher.close(); }
  } finally { store.close(); }
}
