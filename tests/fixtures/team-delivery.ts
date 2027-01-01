import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../../src/baseline/baseline.ts';
import { fileMode } from '../../src/baseline/baseline-files.ts';
import { contributionObjects } from '../../src/collaboration/contribution-replay.ts';
import { ensureMainBranch } from '../../src/planning/plan.ts';
import { advanceVersionRefs, readVersionRefs } from '../../src/storage/version-refs.ts';
import { insertRevision, prepareRevisionDelta, revisionEntry } from '../../src/storage/version-store.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../../src/storage/workspace-store.ts';
import { prepareStartupBaseline } from '../../src/tools/project.ts';

export function deliveryRepository(files: Record<string, string>, configure?: (root: string) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'conductor-explicit-delivery-')));
  try {
    git(root, ['init', '-b', 'fixture', '--template=']).check();
    git(root, ['config', 'core.autocrlf', 'false']).check();
    git(root, ['config', 'core.hooksPath', '.git/empty-hooks']).check();
    for (const [path, value] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), value);
    }
    git(root, ['add', '.']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture']).check();
    configure?.(root);
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export type DeliveryTeam = { store: WorkspaceStore; lease: WorkspaceLease; baseline: Baseline };
export function deliveryTeam(root: string, name: string): DeliveryTeam {
  const baseline = prepareBaseline(root, { legacyCapture: true });
  const store = openWorkspaceStore(root);
  try {
    store.start(name, 'Integrate independent team work');
    const lease = store.claimCoordinator(name);
    store.setBaseline(baseline, lease);
    store.mutate(ensureMainBranch, lease);
    return { store, baseline, lease };
  } catch (error) { store.close(); throw error; }
}

/** Use the production startup capture for tests of current-format delivery. */
export async function gitDeliveryTeam(root: string, name: string): Promise<DeliveryTeam> {
  const store = openWorkspaceStore(root);
  try {
    store.start(name, 'Integrate independent team work');
    const lease = store.claimCoordinator(name);
    await prepareStartupBaseline({ root, store, lease });
    store.mutate(ensureMainBranch, lease);
    return { store, baseline: store.baseline(), lease };
  } catch (error) { store.close(); throw error; }
}

/** Publish fixture versions without starting a mounted provider; mount coverage uses saveBranch instead. */
export function saveMainline({ store, lease, baseline }: DeliveryTeam, values: Record<string, string | null>) {
  const objects = contributionObjects(baseline.root);
  const { refs, files } = store.read((board, db) => {
    const refs = readVersionRefs(db, board);
    const files = Object.entries(values).map(([path, value]) => {
      const before = revisionEntry(db, baseline, refs.shared.revision, path, lease.goalId) ?? null;
      const bytes = value === null ? null : Buffer.from(value);
      return { path, before, after: bytes && { ...before, path, mode: before?.mode ?? fileMode, object: objects.write(bytes), size: bytes.length } };
    });
    return { refs, files };
  }, lease);
  const revision = crypto.randomUUID();
  store.mutate((board, db) => {
    insertRevision(db, prepareRevisionDelta(db, baseline, revision, files,
      { goalId: lease.goalId, parent: refs.shared.revision, source: { kind: 'fixture', id: revision } }));
    advanceVersionRefs(db, board, refs, { shared: revision });
    const main = ensureMainBranch(board);
    main.head = main.syncedRev = revision;
  }, lease);
  return revision;
}