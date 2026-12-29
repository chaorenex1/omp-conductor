import { expect, test } from 'bun:test';
import { addAbortListener } from 'node:events';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { syncConsumers } from '../src/collaboration/sync.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { watchRealInputs } from '../src/host/real-watch.ts';
import { bindAttempt, closeAttempt, createPlanGroup, startAttempt } from '../src/planning/plan.ts';
import { publishContribution } from '../src/publication/publication.ts';
import { realInputs } from '../src/storage/input-history.ts';
import { realIndexPaths } from '../src/storage/real-index.ts';
import { openWorkspaceStore, type WorkspaceIntent } from '../src/storage/workspace-store.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { type Workspace } from '../src/workspace/workspace.ts';
import { beginExecution } from './execution-fixture.ts';
import { posixP2, waitForReleasedWriters } from './p2-recovery-fixture.ts';
import { assertProjection, enumerate, pathIndexRepository } from './path-index-fixture.ts';
import { confirmed } from './scan-background-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || (process.platform !== 'win32' && !posixP2));
const mode = process.env.OMP_CONDUCTOR_TEST_MODE === 'local' ? 'local' : 'isolated';

live('real mounted publication is silent while a following same-path user replacement is announced', async () => {
  const teamOnly = 'src/team-only.ts', interleaved = 'src/interleaved.ts';
  const original = 'export const x = 0;\n';
  const team = 'export const x = 1;\n';
  using repo = pathIndexRepository({ [teamOnly]: original, [interleaved]: original });
  const { root } = repo;
  const store = openWorkspaceStore(root, mode);
  let workspace: Workspace | undefined;
  try {
    store.start('Preserve publication provenance in the real path index');
    const lease = store.claimCoordinator('mounted-notice-proof');
    store.setBaseline(prepareBaseline(root), lease);
    const assigned = store.mutate(board => {
      createPlanGroup(board, 'source', { memberNames: ['Publisher'] });
      createPlanGroup(board, 'observer').state = 'active';
      return beginExecution(board, { name: 'Publisher', parentSid: lease.session });
    }, lease);
    workspace = await new WorkspaceOwner(store, root, lease, 'IndexCoordinator', 'Main').ensureProvider();
    const mounted = await recoverGroup(store, workspace, 'source');
    const observer = await recoverGroup(store, workspace, 'observer');
    const attempt = store.mutate(board => bindAttempt(board,
      startAttempt(board, assigned, mounted.cwd, mounted.rootIdentity), 'proof-publisher'), lease);
    expect(new Set([root, mounted.cwd, observer.cwd]).size).toBe(3);

    let ready = true;
    const notices: string[] = [];
    const following = Promise.withResolvers<void>();
    const watcher = watchRealInputs(store, lease, { wake() {}, ready: () => ready, notice(text) {
      notices.push(text);
      if (text.startsWith('文件有变化：')) following.resolve();
    } });
    try {
      await watcher.flush();
      const before = confirmed(root);
      assertProjection(root, store, enumerate(root, { bytes: true }));
      const paths = [interleaved, teamOnly];
      const call = crypto.randomUUID();
      await beginOperation(store, workspace, attempt, call, paths);
      for (const path of paths) writeFileSync(join(mounted.cwd, path), team);
      await waitForReleasedWriters(workspace, attempt.group);
      expect((await endOperation(store, workspace, attempt, call, true)).status).toBe('succeeded');
      for (const path of paths) expect(readFileSync(join(root, path), 'utf8')).toBe(original);

      ready = false;
      const intent = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: attempt.sid!, kind: 'contribution',
        expectedRevision: store.view().workspace!.goalRev, attemptId: attempt.attemptId, opKey: crypto.randomUUID(),
        authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity } satisfies WorkspaceIntent;
      const result = await publishContribution(store, workspace, attempt, intent,
        { outcome: 'ready', summary: 'Landed two real files', evidence: ['Mounted files read after saving'], paths });
      expect(result).toMatchObject({ state: 'succeeded', result: { disposition: 'published', paths } });
      const publication = store.view().publications?.at(-1)!;
      const landed = enumerate(root, { bytes: true });
      assertProjection(root, store, landed, { receiptPaths: paths, reverseIdentities: true });
      const indexed = store.read((board, db) => realIndexPaths(db, board, paths));
      for (const path of paths) {
        const receiptImage = publication.files.find(file => file.path === path)!.after!;
        const indexImage = indexed.find(row => row.path === path)!.entry!;
        expect(receiptImage.fileId).toBeDefined();
        expect([indexImage.fileId, indexImage.baseFileId, indexImage.revision])
          .toEqual([receiptImage.fileId, receiptImage.baseFileId, receiptImage.revision]);
        expect(landed.paths.get(path)?.bytes?.toString()).toBe(team);
        expect(publication.diskReceipts.find(receipt => receipt.path === path)?.afterIdentity).toBe(landed.paths.get(path)?.identity!);
        expect(readFileSync(join(observer.cwd, path), 'utf8')).toBe(team);
      }
      expect(notices).toEqual([]);

      // Both the verified writeback and this write are queued before the watcher runs.
      // Matching historical bytes must not hide a new real identity and external content.
      const source = '.omp/conductor/operator-replacement';
      repo.write(source, original);
      renameSync(join(root, source), join(root, interleaved));
      ready = true;
      watcher.refresh(store.view());
      const deadline = AbortSignal.timeout(6000);
      using timeout = addAbortListener(deadline, () => following.reject(new Error('No real external notice arrived after publication.')));
      await Promise.all([watcher.flush(deadline), following.promise]);
      await syncConsumers(store, workspace, { lease });
      const verified = enumerate(root, { bytes: true });
      assertProjection(root, store, verified, { reverseIdentities: true });
      expect(verified.paths.get(interleaved)?.identity).not.toBe(landed.paths.get(interleaved)?.identity);
      expect(notices).toEqual([`文件有变化：${interleaved}`]);
      const steps = store.read((board, db) => realInputs(db, board, before.realSteps));
      expect(steps.map(step => ({ source: step.writebackId, files: step.files.map(file => file.path).sort() })))
        .toEqual([{ source: publication.batchId, files: paths }, { source: undefined, files: [interleaved] }]);
      expect(steps[1]?.previousRev).toBe(publication.batchId);
      expect(confirmed(root).externalSteps).toBe(before.externalSteps + 1);
      for (const view of [mounted, observer]) {
        expect(readFileSync(join(view.cwd, teamOnly), 'utf8')).toBe(team);
        expect(readFileSync(join(view.cwd, interleaved), 'utf8')).toBe(original);
      }
      repo.checkGit();
    } finally { await watcher.close(); }
    store.mutate(board => { closeAttempt(board, attempt, 'interrupt', 'Fixture stopped after the verified ready handoff.'); }, lease);
    const { instance } = await workspace.status();
    await workspace.close();
    workspace = undefined;
    store.clearProvider(lease, instance);
    store.releaseCoordinator(lease);
    expect(confirmed(root).owner).toBeUndefined();
  } finally {
    try { await workspace?.close(); } finally { store.close(); }
  }
}, 25_000);
