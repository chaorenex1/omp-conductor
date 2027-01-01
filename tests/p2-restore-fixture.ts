import { readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { contributionObjects, overlayTree, treeDeltas, type TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { createPlanGroup } from '../src/planning/plan.ts';
import { listTeams, openWorkspaceStore, teamNameOf, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { advanceBranch, insertRevision, prepareRevision, revisionTree } from '../src/workspace/branch-state.ts';
import { advanceVersionRefs, readVersionRefs } from '../src/storage/version-refs.ts';
import { ledger, recoverGroup, writeState, type OperationRecord } from '../src/workspace/checkpoints.ts';
import { WorkspaceError, WorkspaceTransportError } from '../src/workspace/workspace.ts';
import { looseDelta } from './fixtures/loose-delta.ts';
import { waitForReleasedWriters } from './p2-recovery-fixture.ts';

export const branch = 'team';
export const tracked = 'tracked.txt';
export const originalText = 'confirmed\n';
export const publishedText = 'published while offline\n';
export const publishedRevision = 'published-input';
export const earlierTailPath = (root: string) => join(root, '.omp', 'conductor', 'fixture-earlier-tail');
export type Interruption = 'draft' | 'installed' | 'installed-loose' | 'installed-unknown' | 'superseded' |
  'root-mismatch' | 'missing-source' | 'scoped-discard' | 'delta-draft';

export function initialize(root: string) {
  git(root, ['init', '--initial-branch=main', '--template=']).check();
  git(root, ['config', 'core.autocrlf', 'false']).check();
  writeFileSync(join(root, tracked), originalText);
  git(root, ['add', tracked]).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial']).check();
}

export function startOwner(store: WorkspaceStore, root: string, session: string, explicitBranch = false) {
  const lease = store.claimCoordinator(session);
  store.setBaseline(prepareBaseline(root), lease);
  store.mutate(board => { createPlanGroup(board, branch, explicitBranch ? { memberNames: [] } : {}).state = 'active'; }, lease);
  return new WorkspaceOwner(store, root, lease, teamNameOf(store.view()) ?? 'RecoveryLead', 'Main');
}

export function seedPublishedInput(store: WorkspaceStore, lease: WorkspaceLease, bytes: Buffer | null = Buffer.from(publishedText),
  entries: readonly TreeEntry[] = []) {
  const baseline = store.baseline();
  const file = bytes ? { ...baseline.entries.find(entry => entry.path === tracked)!,
    object: contributionObjects(baseline.root).write(bytes), size: bytes.length } : { path: tracked, object: null, size: 0, mode: 0 };
  ledger(store, branch, tx => {
    insertRevision(tx.db, prepareRevision(baseline, publishedRevision, overlayTree(baseline.entries, [file, ...entries]),
      { goalId: lease.goalId, parent: baseline.tree, before: revisionTree(tx.db, baseline, baseline.tree, lease.goalId),
        source: { kind: 'fixture', id: publishedRevision } }));
    advanceVersionRefs(tx.db, tx.board, readVersionRefs(tx.db, tx.board), { shared: publishedRevision });
    advanceBranch(tx, publishedRevision, undefined, [], []);
  }, lease);
}

export function tailPath(root: string) {
  const dir = join(root, '.omp', 'conductor', 'checkpoints');
  const tails = readdirSync(dir).filter(name => name.endsWith('.tail'));
  if (tails.length !== 1) throw new Error(`Expected one fixture branch tail; found ${tails.length}.`);
  return join(dir, tails[0]!);
}

if (import.meta.main) {
  const [, , root, scenario] = process.argv;
  if (!root ||
      (scenario !== 'draft' && scenario !== 'installed' && scenario !== 'installed-loose' && scenario !== 'installed-unknown' &&
        scenario !== 'superseded' && scenario !== 'root-mismatch' && scenario !== 'missing-source' &&
        scenario !== 'scoped-discard' && scenario !== 'delta-draft')) throw new Error('Invalid fixture arguments.');
  // This child is shared by single-team restore tests. Do not silently act on
  // a newer workspace if the fixture setup ever creates more than one.
  const teams = listTeams(root);
  if (teams.length !== 1) throw new Error(`Expected one restore workspace, found ${teams.length}.`);
  const store = openWorkspaceStore(root, teams[0]!.workspace!.goalId);
  try {
    const owner = startOwner(store, root, 'departed', scenario === 'delta-draft');
    const provider = await owner.ensureProvider();
    try {
      if (scenario === 'draft') {
        const view = await recoverGroup(store, provider, branch);
        writeFileSync(join(view.cwd, tracked), 'first unconfirmed change\n');
        await waitForReleasedWriters(provider, branch);
        await provider.checkpoint(branch);
        writeFileSync(earlierTailPath(root), readFileSync(tailPath(root)));
        writeFileSync(join(view.cwd, tracked), 'second unconfirmed change\n');
        await waitForReleasedWriters(provider, branch);
      } else if (scenario === 'delta-draft') {
        const delta = looseDelta(root, Buffer.alloc(768 * 1024, 0x61), 512 * 1024, Buffer.from('stopped fragment'));
        await recoverGroup(store, provider, branch);
        const current = (await provider.status()).views[branch]!;
        const [original] = await provider.inspect(branch, [tracked]);
        const installed = await provider.switchView!(branch, current.generation, current.seq, [{
          path: tracked, mode: 0o100644, size: delta.bytes.length, object: delta.object, fileId: original!.fileId,
        }]);
        console.log(JSON.stringify({ id: installed.id, object: delta.object, size: delta.bytes.length, fragment: delta.fragment }));
      } else if (scenario === 'missing-source') {
        seedPublishedInput(store, owner.lease);
        await recoverGroup(store, provider, branch);
        const checkpointId = store.view().groups![0]!.checkpointId!;
        const tail = tailPath(root);
        writeFileSync(earlierTailPath(root), readFileSync(tail));
        await owner.drain({ getAsyncJobSnapshot: () => null } as unknown as ExtensionContext);
        unlinkSync(join(dirname(tail), `${checkpointId}.checkpoint`));
        const lease = store.claimCoordinator('interrupted-reopen');
        const reopening = await new WorkspaceOwner(store, root, lease, owner.member, 'Main').ensureProvider();
        try {
          const result = await recoverGroup(store, reopening, branch).catch((error: unknown) => error);
          if (!(result instanceof Error) || !/manifest|checkpoint/i.test(result.message)) {
            throw new Error('The missing source manifest did not stop the fixture reopen.', { cause: result });
          }
          if (!readFileSync(tail).equals(readFileSync(earlierTailPath(root)))) throw new Error('The rejected reopen changed the native tail.');
          console.log(JSON.stringify({ checkpointId }));
        } finally { await reopening.close(); }
      } else if (scenario === 'scoped-discard') {
        const mounted = await recoverGroup(store, provider, branch);
        for (const name of ['unattributed-first.txt', 'unattributed-second.txt']) {
          writeFileSync(join(mounted.cwd, name), `${name}\n`);
        }
        await waitForReleasedWriters(provider, branch);
        const capture = await provider.checkpoint(branch);
        const baseline = store.baseline();
        const token = crypto.randomUUID();
        ledger(store, branch, tx => {
          const prior = tx.state.checkpoint!;
          const files = treeDeltas(overlayTree(baseline.entries, prior.changes),
            overlayTree(baseline.entries, capture.changes), capture.changes);
          tx.state.issue = { id: capture.id, seq: capture.seq, files,
            anomalies: files.map(({ path }) => ({ path, reason: 'unknown-author' })) };
          tx.state.fence = { token, kind: 'checkpoint', epoch: tx.epoch, generation: tx.group.mountGeneration };
          writeState(tx);
          for (const { callId, paths } of [
            { callId: 'scoped-writer', paths: ['scoped-operation.txt'] }, { callId: 'unknown-writer', paths: null },
          ]) {
            const call: OperationRecord = { callId, paths, start: { id: prior.id, seq: prior.seq }, phase: 'terminal',
              terminalSeq: capture.seq, success: true, attempt: {
                id: 'fixture-writer', member: 'FixtureWriter', role: 'task', session: owner.lease.session, phase: 'work',
                group: branch, attemptId: 'fixture-attempt', version: 1, runEpoch: tx.epoch,
              } };
            tx.db.run('INSERT INTO workspace_proof_calls VALUES (?,?,?,?,?,?)',
              [tx.key.goalId, branch, call.attempt.attemptId!, callId, call.phase, JSON.stringify(call)]);
          }
        }, owner.lease);
        console.log(JSON.stringify({ token }));
      } else {
        seedPublishedInput(store, owner.lease, scenario === 'installed-loose' ? Buffer.alloc(256 * 1024 + 1, 0x61) : undefined);
        const status = provider.status.bind(provider);
        const install = provider.installRestoreView!.bind(provider);
        let native: { id: string; seq: number } | undefined;
        let bytes: string | undefined;
        let confirming = false;
        let installs = 0;
        const missingReply = scenario === 'root-mismatch'
          ? new WorkspaceError('PROVIDER_LOST', 'Mounted workspace root identity changed.')
          : new WorkspaceTransportError('Fixture lost the installation or final status reply');
        async function interrupt(): Promise<never> {
          const view = (await status()).views[branch]!;
          bytes = readFileSync(join(view.cwd, tracked), 'utf8');
          if (scenario === 'superseded') store.mutate(board => { board.groups![0]!.workRev++; }, owner.lease);
          throw missingReply;
        }
        provider.installRestoreView = async (...args) => {
          installs++;
          if (scenario === 'superseded') writeFileSync(earlierTailPath(root), readFileSync(tailPath(root)));
          const proof = await install(...args);
          if (!proof) throw new Error('The native provider did not attest the fixture installation.');
          native = { id: proof.checkpointId, seq: proof.seq };
          if (scenario === 'installed-unknown') await interrupt();
          return proof;
        };
        provider.status = () => confirming ? interrupt() : status();
        try {
          await recoverGroup(store, provider, branch, { progress(stage) { if (stage === 'confirming') confirming = true; } });
          throw new Error('Restore settled even though installation or final status was interrupted.');
        } catch (error) {
          if (error !== missingReply) throw error;
        }
        if (scenario === 'installed-unknown') {
          const retry = await recoverGroup(store, provider, branch).catch((error: unknown) => error);
          if (!(retry instanceof Error) || !('code' in retry) || retry.code !== 'UNCONFIRMED_TAIL' || installs !== 1) {
            throw new Error('Restore did not retain an unknown installation effect.', { cause: retry });
          }
        }
        console.log(JSON.stringify({ native, bytes }));
      }
    } finally {
      // Let the real Provider close; retain its original registration and coordinator lease on disk.
      await provider.close();
    }
  } finally { store.close(); }
}
