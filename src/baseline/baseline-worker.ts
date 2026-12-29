import { Database } from 'bun:sqlite';
import { firstContentObjectsFormat, firstVersionGraphFormat, latestControlGoal, readControlBoard, controlLocation } from '../storage/control-db.ts';
import { stageVersionBaseline } from '../storage/version-store.ts';
import type { WorkspaceReceipt } from '../storage/workspace-store.ts';
import { serveBackground } from '../workspace/background.ts';
import { baselineSummary, initializationSummary, type CaptureRequest, type CaptureResult, type StagedReview } from './baseline-capture.ts';
import type { CaptureControl } from './baseline-files.ts';
import { directoryIdentity, identity, inspectRepository, stat } from './baseline-git.ts';
import { initializationJournal } from './baseline-init.ts';
import { analyzeProject, captureWorkerBaseline, type Baseline } from './baseline.ts';

serveBackground<CaptureRequest, CaptureResult>(async ({ authority, operation }, { signal, progress }) => {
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
    const latest = latestControlGoal(db);
    const request = JSON.stringify(authority);
    let metadata: string | null = null;
    function assertAuthority() {
      signal.throwIfAborted();
      assertRoot();
      const row = latest.get();
      const board = row && readControlBoard(row);
      const ws = board && board.workspace;
      if (!ws || !row || board.closed || ws.goalId !== goalId || ws.runEpoch !== runEpoch || ws.goalRev !== revision ||
          ws.root !== root || ws.rootIdentity !== rootIdentity || ws.head !== authority.head || ws.realRev !== authority.realRev ||
          ws.baselineId || ws.coordinator?.session !== session || ws.coordinator.pid !== coordinatorPid ||
          (recoveryToken ? ws.recovery?.owner?.token !== recoveryToken || ws.recovery.owner.pid !== process.pid : !!ws.recovery) ||
          !db.query('SELECT 1 FROM workspace_baseline_captures WHERE id=? AND authority=? AND metadata IS ?').get(id, request, metadata)) {
        throw new Error('Baseline capture authorization or reservation changed.');
      }
      if (row.format < firstContentObjectsFormat) {
        if (!recoveryToken || operation.kind === 'startup') throw new Error('Legacy object writes require authorized stopped startup recovery.');
      }
      if (operation.kind !== 'startup') {
        if (!intent) throw new Error('Git initialization requires its recorded intent.');
        const receipt = db.query<{ payload: string }, [string, string, string]>(
          'SELECT payload FROM workspace_receipts WHERE goal_id=? AND attempt_id=? AND key=?'
        ).get(intent.goalId, intent.attemptId, intent.opKey);
        const saved = receipt && JSON.parse(receipt.payload) as WorkspaceReceipt;
        if (!saved || saved.legacy || saved.state !== 'pending' || saved.kind !== 'initialization' ||
            saved.actorSid !== intent.actorSid || saved.runEpoch !== intent.runEpoch || saved.expectedRevision !== intent.expectedRevision ||
            (saved.payload as { digest?: string } | undefined)?.digest !== operation.approval ||
            (operation.kind === 'initialize' && (board.paused || (board.control && board.control.mode !== 'running')))) {
          throw new Error('Git initialization intent or approval changed.');
        }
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
    function stageResult(encoded: string, review: Exclude<StagedReview, { kind: 'version-stage' }>): CaptureResult {
      db.transaction(() => {
        assertAuthority();
        const metadata = JSON.stringify(review);
        if (review.kind === 'baseline' && format >= firstVersionGraphFormat) {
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
      if (operation.kind === 'startup') {
        const analysis = analyzeProject(root, control);
        if (analysis.recovering) throw new Error('Reconcile the interrupted Git initialization before starting a coordinator.');
        if (analysis.initialization) {
          setStage('staging-baseline');
          return stageResult(JSON.stringify(analysis.initialization), { kind: 'proposal', summary: initializationSummary(analysis.initialization) });
        }
        if (!operation.captureExisting) return { state: 'existing' };
        return await captureWorkerBaseline(root, { kind: 'existing', state: analysis }, control, id, stageBaseline);
      }
      if (operation.kind === 'initialize') {
        return await captureWorkerBaseline(root, { kind: 'initialize', approval: operation.approval }, control, id, stageBaseline);
      }
      const repository = inspectRepository(root);
      const journal = initializationJournal(repository);
      if (!journal) return { state: 'no-journal' };
      if (!journal.receipt || journal.receipt.plan !== operation.approval) return { state: 'unsealed' };
      return await captureWorkerBaseline(root, { kind: 'sealed', approval: operation.approval, state: repository, journal }, control, id, stageBaseline);
    } catch (error) {
      report(1);
      throw error;
    }
  } finally { db.close(); }
});
