import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../src/baseline/baseline-git.ts';
import type { Report } from '../src/planning/model.ts';
import { bindAttempt, closeAttempt, createPlanGroup, startAttempt } from '../src/planning/plan.ts';
import { todoOwner } from '../src/planning/team-todo.ts';
import { controlLocation } from '../src/storage/control-db.ts';
import { readExecutionReport } from '../src/storage/execution-reports.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { beginExecution } from './execution-fixture.ts';

test('medium reports share a hot-board budget and leave plans independent of cold bodies', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-execution-reports-'));
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Keep report originals without inflating the active board');
    const lease = store.claimCoordinator('coordinator');
    const actor = { ...lease, actorSid: lease.session };
    const names = Array.from({ length: 20 }, (_, i) => `Writer${i + 1}`);
    store.mutate(board => {
      board.workspace!.head = 'base';
      board.workspace!.coordinatorMember = 'Coordinator';
      createPlanGroup(board, 'writers', { memberNames: names });
    }, lease);
    const originals = new Map<string, Report>();
    for (const name of names) {
      const attempt = store.mutate(board => {
        const pending = beginExecution(board, { name, parentSid: lease.session });
        return bindAttempt(board, startAttempt(board, pending, 'writers-mount', 'writers-root'), `expert-${name}`);
      }, lease);
      const report: Report = { outcome: 'blocked', summary: `${name} filed a blocker`,
        evidence: ['x'.repeat(14 * 1024), `原件 ${name} 🧪 \\ \n last line`] };
      originals.set(attempt.id, report);
      store.applyHandoff({ ...lease, actorSid: attempt.sid!, kind: 'handoff', attemptId: attempt.attemptId,
        opKey: `report-${name}`, expectedRevision: store.view().workspace!.goalRev, authRev: attempt.authRev,
        mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity }, report, board => {
        closeAttempt(board, attempt, report.outcome, report.summary, report.evidence);
        return { outcome: report.outcome };
      });
    }

    using db = new Database(controlLocation(root).file, { strict: true });
    const size = db.query<{ bytes: number }, []>('SELECT length(CAST(snapshot AS BLOB)) AS bytes FROM goals').get()!.bytes;
    expect(size).toBeLessThan(256 * 1024);
    store.read((board, connection) => {
      const executions = board.executions!;
      expect(executions[0].history[0].report?.detail).toBeUndefined();
      expect(executions.at(-1)!.history[0].report?.detail?.digest)
        .toBe(digest(JSON.stringify(originals.get(executions.at(-1)!.id))));
      for (const { id, history: [attempt] } of executions) {
        expect(JSON.stringify(readExecutionReport(connection, board, id, attempt))).toBe(JSON.stringify(originals.get(id)));
      }
    });

    // Hide the cold table to exercise the plan path without report storage access.
    db.exec('ALTER TABLE workspace_execution_reports RENAME TO test_cold_execution_reports');
    try {
      store.applyTodo(actor, 'plan', { op: 'init', list: [{ phase: 'Respond', items: ['Review blockers'] }] }, board => todoOwner(board, actor));
      expect(store.view().todos?.[0].list[0].items[0].task).toBe('Review blockers');
    } finally {
      db.exec('ALTER TABLE test_cold_execution_reports RENAME TO workspace_execution_reports');
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
