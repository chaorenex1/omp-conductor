import { expect, test } from 'bun:test';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deliverTeam, readTeamDelivery } from '../src/publication/team-delivery.ts';
import { saveBranch } from '../src/workspace/branch-state.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { mountWorkspace } from '../src/workspace/workspace.ts';
import { deliveryTeam } from './fixtures/team-delivery.ts';
import { posixP2 } from './p2-recovery-fixture.ts';
import { enumerate, pathIndexRepository } from './path-index-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || (process.platform !== 'win32' && !posixP2));

live('mounted delivery detects a same-path replacement and preserves both versions', async () => {
  const teamOnly = 'src/team-only.ts', interleaved = 'src/interleaved.ts';
  const original = 'export const values = [0, 0];\n';
  const first = 'export const values = [1, 0];\n';
  const next = 'export const values = [2, 0];\n';
  const user = 'export const values = [1, 1];\n';
  const paths = [interleaved, teamOnly];
  using repo = pathIndexRepository({ [teamOnly]: original, [interleaved]: original });
  const { root } = repo;
  const { store, lease, baseline } = deliveryTeam(root, 'IndexCoordinator');
  try {
    const workspace = await mountWorkspace(baseline, lease.runEpoch, { instance: crypto.randomUUID(), teamId: lease.goalId, onSpawn() {} });
    try {
      const { cwd } = await recoverGroup(store, workspace, 'main');
      for (const path of paths) writeFileSync(join(cwd, path), first);
      expect(await saveBranch(store, workspace, lease, 'main', 'IndexCoordinator', paths, 'save-first'))
        .toMatchObject({ state: 'saved', paths });
      for (const path of paths) expect(readFileSync(join(root, path), 'utf8')).toBe(original);
      const initial = await deliverTeam(store, lease, paths, 'deliver-first');
      expect(initial).toMatchObject({ state: 'delivered', written: paths, accepted: paths });
      const landed = enumerate(root, { bytes: true });
      for (const path of paths) expect(landed.paths.get(path)?.bytes?.toString()).toBe(first);

      // Same-length replacement is an identity conflict even when the byte edits are disjoint.
      const replacement = '.omp/conductor/operator-replacement';
      repo.write(replacement, user);
      renameSync(join(root, replacement), join(root, interleaved));
      expect(enumerate(root).paths.get(interleaved)?.identity).not.toBe(landed.paths.get(interleaved)?.identity);
      writeFileSync(join(cwd, interleaved), next);
      expect(await saveBranch(store, workspace, lease, 'main', 'IndexCoordinator', [interleaved], 'save-next'))
        .toMatchObject({ state: 'saved', paths: [interleaved] });
      const delivered = await deliverTeam(store, lease, [interleaved], 'deliver-next');
      expect(delivered).toMatchObject({ state: 'conflict', written: [], accepted: [], remaining: [interleaved],
        conflicts: [{ kind: 'identity', paths: [interleaved] }] });
      expect(store.read((_board, db) => readTeamDelivery(db, lease.goalId, 'deliver-next'))).toEqual(delivered);
      expect(await deliverTeam(store, lease, [interleaved], 'deliver-next')).toEqual(delivered);
      expect(readFileSync(join(root, interleaved), 'utf8')).toBe(user);
      expect(readFileSync(join(root, teamOnly), 'utf8')).toBe(first);
      expect(readFileSync(join(cwd, interleaved), 'utf8')).toBe(next);
      repo.checkGit();
    } finally { await workspace.close(); }
    store.releaseCoordinator(lease);
  } finally { store.close(); }
}, 25_000);
