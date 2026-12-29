import { Database } from 'bun:sqlite';
import { firstContentObjectsFormat, firstVersionGraphFormat, controlGoal, readControlBoard, controlLocation } from '../storage/control-db.ts';
import { stageVersionBaseline } from '../storage/version-store.ts';
import type { WorkspaceReceipt } from '../storage/workspace-store.ts';
import { serveBackground } from '../workspace/background.ts';
import { baselineSummary, type CaptureRequest, type CaptureResult, type StagedReview } from './baseline-capture.ts';
import type { CaptureControl } from './baseline-files.ts';
import { directoryIdentity, identity, inspectRepository, stat } from './baseline-git.ts';
import { initializationJournal } from './baseline-legacy.ts';
import { captureWorkerBaseline, type Baseline } from './baseline.ts';

serveBackground<CaptureRequest, CaptureResult>(async ({ authority, legacyDigest }, { signal, progress }) => {
  const { root, rootIdentity, goalId, runEpoch, session, database, databaseIdentity, coordinatorPid, recoveryToken, id, revision, intent } = authority;
  function assertRoot() {
    const info = stat(database);
    if (directoryIdentity(root) !== rootIdentity || controlLocation(root).file !== database ||
        !info?.isFile() || identity(info) !== databaseIdentity) throw new Error('Workspace or control database identity changed.');
  }
  assertRoot();
  const db = new Database(database, { readwrite: true, strict: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const request = JSON.stringify(authority);
    let metadata: string | null = null;
    function assertAuthority() {
      signal.throwIfAborted();
      assertRoot();
      const row = controlGoal(db, goalId);
      const board = row && readControlBoard(row);
      const ws = board && board.workspace;
      if (!ws || !row || board.closed || ws.goalId !== goalId || ws.runEpoch !== runEpoch || ws.goalRev !== revision ||
          ws.root !== root || ws.rootIdentity !== rootIdentity || ws.head !== authority.head || ws.realRev !== authority.realRev ||
          ws.baselineId || ws.coordinator?.session !== session || ws.coordinator.pid !== coordinatorPid ||
          (recoveryToken ? ws.recovery?.owner?.token !== recoveryToken || ws.recovery.owner.pid !== process.pid : !!ws.recovery) ||
          !db.query('SELECT 1 FROM workspace_baseline_captures WHERE id=? AND goal_id=? AND authority=? AND metadata IS ?')
            .get(id, goalId, request, metadata)) {
        throw new Error('Baseline capture authorization or reservation changed.');
      }
      if (legacyDigest !== undefined) {
        if (!recoveryToken || !intent || intent.goalId !== goalId) throw new Error('Legacy baseline recovery requires its stopped intent.');
        const receipt = db.query<{ payload: string }, [string, string, string]>(
          'SELECT payload FROM workspace_receipts WHERE goal_id=? AND attempt_id=? AND key=?'
        ).get(intent.goalId, intent.attemptId, intent.opKey);
        const saved = receipt && JSON.parse(receipt.payload) as WorkspaceReceipt;
        if (!saved || saved.legacy || saved.state !== 'pending' || saved.kind !== 'initialization' ||
            saved.actorSid !== intent.actorSid || saved.runEpoch !== intent.runEpoch || saved.expectedRevision !== intent.expectedRevision ||
            (saved.payload as { digest?: string } | undefined)?.digest !== legacyDigest) {
          throw new Error('Legacy baseline recovery intent changed.');
        }
      } else if (intent || row.format < firstContentObjectsFormat) {
        throw new Error('This legacy workspace requires stopped recovery before baseline capture.');
      }
      return row.format;
    }
    const format = assertAuthority();
    const legacyLooseObjects = format < firstContentObjectsFormat ? true : undefined;
    let stage = 'reading-baseline-inputs', files = 0, bytes = 0, batches = 0;
    let sentFiles = 0, sentBytes = 0;
    function report(errors = 0) {
      sentFiles = files;
      sentBytes = bytes;
      progress({ stage, files, bytes, batches, errors });
    }
    function batch() {
      if (files - sentFiles >= 256 || bytes - sentBytes >= 4 * 1024 * 1024) {
        batches++;
        report();
      }
    }
    function setStage(next: string) {
      if (files !== sentFiles || bytes !== sentBytes) {
        batches++;
        report();
      }
      stage = next;
      report();
    }
    report();
    let proof: string | undefined;
    const control = { signal, assertAuthority, legacyLooseObjects, verified: stamp => { proof = stamp; }, scan(name) {
      setStage(name);
      return { onEntry() { files++; batch(); }, onBytes(count) { bytes += count; batch(); } };
    } } satisfies CaptureControl;
    function stageResult(encoded: string, review: Extract<StagedReview, { kind: 'baseline' }>): CaptureResult {
      db.transaction(() => {
        assertAuthority();
        const metadata = JSON.stringify(review);
        if (format >= firstVersionGraphFormat) {
          db.run('INSERT INTO workspace_baseline_payloads (id,goal_id,payload) VALUES (?,?,?)', [id, goalId, encoded]);
          db.run('UPDATE workspace_baseline_captures SET metadata=? WHERE id=?', [metadata, id]);
        } else {
          db.run('UPDATE workspace_baseline_captures SET payload=?,metadata=? WHERE id=?', [encoded, metadata, id]);
        }
      }).immediate();
      setStage('baseline-staged');
      return { state: 'staged', id };
    }
    async function stageBaseline(baseline: Baseline, confirmWindow: () => Promise<void>, catalogIdentity?: string): Promise<CaptureResult> {
      const gitStamp = proof;
      if (!gitStamp || baseline.root !== root || baseline.rootIdentity !== rootIdentity) throw new Error('Baseline root or Git proof changed.');
      setStage('staging-baseline');
      let version: Extract<StagedReview, { kind: 'baseline' }>['version'];
      if (format >= firstVersionGraphFormat) {
        const marker = JSON.stringify({ kind: 'version-stage', tree: baseline.tree } satisfies StagedReview);
        db.transaction(() => {
          assertAuthority();
          db.run('UPDATE workspace_baseline_captures SET metadata=? WHERE id=?', [marker, id]);
        }).immediate();
        metadata = marker;
        version = stageVersionBaseline(db, baseline, goalId, signal, assertAuthority);
      }
      const encoded = JSON.stringify(baseline);
      const review: StagedReview = { kind: 'baseline', summary: baselineSummary(baseline), catalogIdentity,
        ...(version?.proof && { version }), baseline: {
          root: baseline.root, rootIdentity, targetRef: baseline.targetRef, head: baseline.head, tree: baseline.tree,
          repository: baseline.repository, initialization: baseline.initialization, headTree: baseline.headTree.tree, gitStamp,
        } };
      await confirmWindow();
      return stageResult(encoded, review);
    }
    try {
      const repository = inspectRepository(root);
      if (legacyDigest === undefined) return await captureWorkerBaseline(repository, control, id, stageBaseline);
      const journal = initializationJournal(repository);
      if (!journal) return { state: 'no-journal' };
      const { receipt, candidate } = journal;
      if (!receipt || !candidate || journal.plan.digest !== legacyDigest || receipt.plan !== legacyDigest ||
          repository.kind !== 'existing' || repository.repository.gitIdentity !== journal.gitIdentity ||
          receipt.targetRef !== repository.targetRef || receipt.head !== repository.head ||
          receipt.head !== candidate.head || receipt.tree !== candidate.tree) return { state: 'unsealed' };
      return await captureWorkerBaseline(repository, control, id, (baseline, confirmWindow, catalogIdentity) => {
        if (baseline.index.fingerprint !== candidate.index || baseline.headTree.tree !== receipt.tree) {
          throw new Error('The sealed Git initialization index or tree no longer matches its receipt.');
        }
        baseline.initialization = receipt;
        return stageBaseline(baseline, confirmWindow, catalogIdentity);
      });
    } catch (error) {
      report(1);
      throw error;
    }
  } finally { db.close(); }
});
