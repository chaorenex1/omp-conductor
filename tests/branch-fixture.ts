import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { digest, git } from '../src/baseline/baseline-git.ts';
import { revisionEntry } from '../src/workspace/branch-state.ts';
import { ledgerTransaction, recordCheckpoint } from '../src/workspace/checkpoints.ts';
import { readContent, writeContent } from '../src/storage/content-objects.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { WorkspaceError, workspaceBackend, type Workspace, type WorkspaceCheckpoint, type WorkspaceEntry } from '../src/workspace/workspace.ts';

export function branchFixture(mockMount = true) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-branches-'));
  git(root, ['init', '-b', 'fixture']).check();
  const initial = 'left=0; center=0; right=0\n';
  mkdirSync(join(root, 'src'));
  for (const path of ['src/x.txt', 'notes.txt', 'later.txt']) writeFileSync(join(root, path), initial);
  git(root, ['add', '.']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'base']).check();
  const baseline = prepareBaseline(root);
  const store = openWorkspaceStore(root);
  store.start('Virtual branches');
  const lease = store.claimCoordinator('Coordinator');
  store.setBaseline(baseline, lease);
  const instance = 'fixture';
  const points = new Map<string, WorkspaceCheckpoint>();
  const roots = new Map<string, { cwd: string; rootIdentity: string; generation: number }>();
  const writers = new Map<string, string>();
  let afterCapture: (() => void) | undefined;
  let afterSwitch: (() => void) | undefined;
  const ids = new Map(baseline.entries.map((entry, i) => [entry.path, String(i + 2)]));
  function seed(groupId: string, kind: 'main' | 'branch' = 'branch') {
    const cwd = join(root, `.view-${groupId}`);
    const rootIdentity = `${instance}:${groupId}`;
    const generation = 1;
    roots.set(groupId, { cwd, rootIdentity, generation });
    const point: WorkspaceCheckpoint = { id: digest(groupId), seq: 0, changes: [], revisions: [] };
    points.set(groupId, point);
    store.mutate((board, db) => {
      const head = board.workspace!.head!;
      (board.groups ??= []).push({ groupId, name: groupId, kind, fork: kind === 'branch' ? head : undefined,
        head, syncedRev: head, source: { branch: 'fixture', head }, charterRev: 1, planRev: 1, workRev: 0,
        mountGeneration: generation, state: 'active', members: [], view: { cwd, rootIdentity, generation, epoch: lease.runEpoch } });
      recordCheckpoint(ledgerTransaction(board, db, groupId), point, false, []);
    }, lease);
  }
  function replace(groupId: string, changes: WorkspaceEntry[]) {
    const seq = points.get(groupId)!.seq + 1;
    const point = { id: digest(JSON.stringify([groupId, seq, changes])), seq, changes,
      revisions: changes.map(entry => ({ path: entry.path, revision: entry.revision })) };
    points.set(groupId, point);
    return point;
  }
  function edit(groupId: string, path: string, text: string, id?: string) {
    const point = points.get(groupId)!;
    const bytes = Buffer.from(text);
    const baseFileId = ids.get(path);
    const entry = { path, revision: String(point.seq + 1), fileId: id ?? baseFileId ?? String(10000 + point.seq),
      ...(baseFileId && { baseFileId }), object: writeContent(root, bytes), size: bytes.length, mode: 0o100644 };
    replace(groupId, [...point.changes.filter(entry => entry.path !== path), entry]);
  }
  const checkpoint: Workspace['checkpoint'] = async (groupId, paths) => {
    const writer = writers.get(groupId);
    if (writer && (!paths || paths.some(path => path === writer || writer.startsWith(`${path}/`) || path.startsWith(`${writer}/`)))) {
      throw new WorkspaceError('WRITERS_PENDING', writer);
    }
    const point = points.get(groupId)!;
    if (afterCapture) { const action = afterCapture; afterCapture = undefined; action(); }
    return point;
  };
  const workspace: Workspace = {
    async status() {
      return { instance, epoch: lease.runEpoch, pid: process.pid, backend: workspaceBackend!, mountRoot: root, rootIdentity: instance,
        views: Object.fromEntries([...roots].map(([groupId, view]) => {
          const point = points.get(groupId)!;
          return [groupId, { ...view, seq: point.seq, writableHandles: Number(writers.has(groupId)),
            checkpoint: { seq: point.seq, checkpointId: point.id, dirty: false, uncertain: false } }];
        })) };
    },
    checkpoint, capture: checkpoint,
    async switchView(groupId, generation, seq, changes) {
      if (generation !== roots.get(groupId)?.generation || seq !== points.get(groupId)?.seq) throw new WorkspaceError('STALE', groupId);
      if (!Array.isArray(changes)) throw new Error('Expected directly encoded entries.');
      const installed = replace(groupId, changes.map(({ path, object, mode, size, fileId }): WorkspaceEntry => {
        const baseFileId = ids.get(path);
        return { path, object, mode, size, fileId: fileId ?? baseFileId!, revision: String(seq + 1),
          ...(baseFileId && { baseFileId }) };
      }));
      if (afterSwitch) { const action = afterSwitch; afterSwitch = undefined; action(); }
      return installed;
    },
    async openView(groupId) { return roots.get(groupId)!; },
    async inspect() { throw new Error('Unexpected inspect'); },
    async snapshot() { throw new Error('Unexpected snapshot'); },
    async close() {},
  };
  if (mockMount) seed('main', 'main');
  function committed(groupId: string, path: string) {
    const entry = store.read((board, db) => revisionEntry(db, baseline,
      board.groups!.find(group => group.groupId === groupId)!.head, path, lease.goalId));
    return entry?.object && readContent(root, entry.object, entry.size).toString();
  }
  function working(groupId: string, path: string) {
    const entry = points.get(groupId)!.changes.find(entry => entry.path === path) ?? baseline.entries.find(entry => entry.path === path);
    return entry?.object && readContent(root, entry.object, entry.size).toString();
  }
  return { root, store, lease, workspace, baseline, initial, seed, edit, committed, working, writers, points,
    duringCapture(action: () => void) { afterCapture = action; }, afterSwitch(action: () => void) { afterSwitch = action; },
    close() { store.close(); rmSync(root, { force: true, recursive: true }); } };
}
