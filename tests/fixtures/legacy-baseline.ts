import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InitializationJournal, InitializationPlan } from '../../src/baseline/baseline-legacy.ts';
import { digest, git, headEntries, identity, indexEntries, inspectRepository, optionalFile, stat } from '../../src/baseline/baseline-git.ts';
import type { BaseEntry, Baseline } from '../../src/baseline/baseline.ts';
import { worktreeCapabilities } from '../../src/publication/worktree-capabilities.ts';
import { initializeContentObjects, writeContent } from '../../src/storage/content-objects.ts';
import { openNamedTeam, openWorkspaceStore } from '../../src/storage/workspace-store.ts';
import { ledgerTransaction, type DurableCheckpoint } from '../../src/workspace/checkpoints.ts';
import { nativeWorkspaceGroup, type WorkspaceEntry } from '../../src/workspace/workspace.ts';
import { saveMainline } from './team-delivery.ts';

const subject = 'Initial project baseline';
const message = `${subject}\n\nRecord the approved starting files for this project.\n`;

/** Model a historical approval; the fixture arranges the checked-out Git state separately. */
export function legacyInitializationPlan(root: string, include: BaseEntry[] = []): InitializationPlan {
  const state = inspectRepository(root);
  const index = state.repository && optionalFile(state.repository.indexPath);
  const who = 'Baseline Fixture <fixture@example.invalid>';
  const plan: Omit<InitializationPlan, 'digest'> = {
    kind: state.kind === 'unmanaged' ? 'unmanaged' : 'unborn',
    root: state.root, rootIdentity: state.rootIdentity, gitIdentity: state.repository?.gitIdentity ?? null,
    targetRef: state.targetRef ?? 'refs/heads/main', author: who, committer: who, message,
    index: index ? digest(index) : null, include, exclude: [], blockers: [],
    ignore: { before: null, after: null, append: '', identity: null },
  };
  return { ...plan, digest: digest(JSON.stringify(plan)) };
}

export function writeLegacyInitialization(plan: InitializationPlan, { sealed = false } = {}): InitializationJournal {
  const state = inspectRepository(plan.root);
  const journal: InitializationJournal = { version: 1, plan, gitIdentity: state.repository?.gitIdentity };
  if (sealed) {
    if (state.kind !== 'existing') throw new Error('A sealed fixture requires an existing HEAD.');
    const { indexPath, worktree } = state.repository;
    const index = optionalFile(indexPath);
    if (!index) throw new Error('A sealed fixture requires a Git index.');
    const tree = git(worktree, ['rev-parse', `${state.head}^{tree}`]).text();
    journal.candidate = { head: state.head, tree, index: digest(index), indexIdentity: identity(stat(indexPath)!) };
    journal.postHook = 'done';
    journal.receipt = { plan: plan.digest, targetRef: state.targetRef, head: state.head, tree, subject };
  }
  const directory = join(state.root, '.omp', 'conductor');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'initialization.json'), JSON.stringify(journal));
  return journal;
}

/** Persist the expanded pre-Git-baseline format, even after prepareBaseline changes semantics. */
export function writeLegacyTeam(root: string, name: string, paths: readonly string[]) {
  const state = inspectRepository(root);
  if (state.kind !== 'existing') throw new Error('A legacy worktree fixture requires a commit.');
  const { repository, head, targetRef, rootIdentity } = state;
  const headTree = git(repository.worktree, ['rev-parse', `${head}^{tree}`]).text();
  const index = optionalFile(repository.indexPath);
  initializeContentObjects(root);
  const importBytes = (bytes: Buffer) => ({ object: writeContent(root, bytes), size: bytes.length });
  const readOid = <T extends { oid: string }>(entry: T) => ({
    ...entry, ...importBytes(git(repository.worktree, ['cat-file', 'blob', entry.oid]).check()),
  });
  const committed = headEntries(repository, headTree).map(readOid);
  const staged = indexEntries(repository.worktree, repository.scope).map(readOid);
  const entries = [...paths].sort().map(path => ({ path, mode: 0o100644, ...importBytes(readFileSync(join(root, path))) }));
  const byPath = new Map(staged.map(entry => [entry.path, entry]));
  const tree = digest(JSON.stringify(entries));
  const baseline: Baseline = {
    root: state.root, rootIdentity, targetRef, head, tree, entries, repository,
    headTree: { tree: headTree, entries: committed },
    index: { fingerprint: index ? digest(index) : null, entries: staged },
    workingTree: { tree, exclusions: [], origins: entries.map(({ path, object }) => ({
      path, staged: 'unchanged', unstaged: !byPath.has(path) ? 'added' : byPath.get(path)!.object === object ? 'unchanged' : 'modified',
    })) },
    worktreeCapabilities: worktreeCapabilities(root),
    diskIdentities: Object.fromEntries(paths.map(path => [path, identity(stat(join(root, path))!)])),
  };
  const store = openNamedTeam(root, name, 'Historical worktree inputs and draft');
  try {
    const lease = store.claimCoordinator('legacy-fixture');
    store.setBaseline(baseline, lease);
    store.releaseCoordinator(lease);
    return { id: lease.goalId, baseline };
  } finally { store.close(); }
}

export function writeLegacyLifecycle(root: string, name: string) {
  const legacy = writeLegacyTeam(root, name, ['base.txt', 'local-only.txt', 'shipped.txt']);
  const { id, baseline } = legacy;
  const saved = { 'saved-draft.txt': 'saved but not delivered', 'shipped.txt': 'historically delivered' };
  const unsaved = { 'checkpoint-only.txt': 'unsaved edit from the predecessor checkpoint' };
  const store = openWorkspaceStore(root, id);
  try {
    const lease = store.claimCoordinator('old-receipt-and-checkpoint');
    const head = saveMainline({ store, lease, baseline }, saved);
    writeFileSync(join(root, 'shipped.txt'), saved['shipped.txt']);

    const changes: WorkspaceEntry[] = Object.entries({ ...saved, ...unsaved }).sort(([a], [b]) => a.localeCompare(b)).map(([path, value], index) => {
      const body = Buffer.from(value);
      const base = baseline.entries.findIndex(entry => entry.path === path);
      const fileId = String(base >= 0 ? base + 2 : 10 + index);
      return { path, object: writeContent(root, body), size: body.length, mode: 0o100644,
        fileId, revision: '4', ...(base >= 0 && { baseFileId: fileId }) };
    });
    const u64 = (value: number) => { const body = Buffer.alloc(8); body.writeBigUInt64LE(BigInt(value)); return body; };
    const string = (value: string) => Buffer.concat([u64(Buffer.byteLength(value)), Buffer.from(value)]);
    const checkpoint = store.mutate((board, db) => {
      const main = board.groups!.find(group => group.kind === 'main')!;
      const tx = ledgerTransaction(board, db, main.groupId);
      const generation = main.mountGeneration;
      const group = nativeWorkspaceGroup(main.groupId, board.workspace!.nativeScope);
      const bytes = Buffer.concat([Buffer.from('OMPC02'), string(baseline.tree), string(group), u64(generation), u64(4), u64(16),
        u64(changes.length), ...changes.flatMap(change => [string(change.path), string(change.object!), u64(change.size),
          u64(change.mode), u64(Number(change.fileId)), u64(4), Buffer.of(1)]), u64(0)]);
      const id = digest(bytes);
      const archive = join(root, '.omp', 'conductor', 'checkpoints');
      const tail = Buffer.concat([Buffer.from('OMPT01'), u64(generation), u64(4), string(id), Buffer.of(0)]);
      mkdirSync(archive, { recursive: true });
      writeFileSync(join(archive, `${id}.checkpoint`), bytes);
      writeFileSync(join(archive, `${id}.receipt`), id);
      writeFileSync(join(archive, `${digest(`${baseline.tree}\0${group}`)}.tail`), Buffer.concat([tail, Buffer.from(digest(tail))]));
      const point: DurableCheckpoint = { id, seq: 4, changes, revisions: changes.map(({ path, revision }) => ({ path, revision })),
        epoch: lease.runEpoch, generation, head, workRev: 1, operationRefs: [] };
      // The predecessor's checkpoint was the sole binding; no checkpointRef row.
      db.run('INSERT INTO workspace_proof_checkpoints VALUES (?,?,?,?)', [tx.key.goalId, tx.key.groupId, id, JSON.stringify(point)]);
      db.run('INSERT INTO workspace_proof_state VALUES (?,?,?)', [tx.key.goalId, tx.key.groupId, JSON.stringify({ checkpointId: id })]);
      main.workRev = point.workRev;
      main.checkpointId = id;
      return point;
    }, lease);

    const path = 'shipped.txt';
    const change = changes.find(entry => entry.path === path)!;
    const journal = { id: crypto.randomUUID(), opKey: 'historical-delivery', teamId: id, revision: head, runEpoch: lease.runEpoch,
      input: JSON.stringify([path]), state: 'done', pending: [], written: [path], conflicts: [],
      landed: [{ path, team: change, disk: change, identity: identity(stat(join(root, path))!) }] };
    store.mutate((board, db) => {
      db.exec(`CREATE TABLE workspace_team_deliveries (
        goal_id TEXT NOT NULL, op_key TEXT NOT NULL, id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(goal_id,op_key)
      ) WITHOUT ROWID;`);
      db.run('INSERT INTO workspace_team_deliveries VALUES (?,?,?,?,?)', [id, journal.opKey, journal.id, journal.state, JSON.stringify(journal)]);
      board.teamDelivery = { id: journal.id, opKey: journal.opKey, teamId: id, revision: head, state: 'delivered',
        written: 1, accepted: 1, remaining: 0, conflicts: 0 };
    }, lease);
    store.releaseCoordinator(lease);
    return { ...legacy, head, checkpoint, saved, unsaved, receiptId: journal.id };
  } finally { store.close(); }
}
