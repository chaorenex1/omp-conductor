import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicRequiredChecks, runSubmissionChecks, submissionCheckDefinition, type CheckRequirement } from '../src/collaboration/submission-check.ts';
import { checkRegistry } from '../src/collaboration/check-registry.ts';
import type { Board, Execution, RecordEntry } from '../src/planning/model.ts';
import { revokeChangedGoalInputs } from '../src/planning/control.ts';

const candidateTree = 'a'.repeat(64);
const initialChecks = checkRegistry.current;
const originals = new Map<string, string | undefined>();
const roots: string[] = [];

afterEach(() => {
  checkRegistry.current = initialChecks;
  for (const [key, original] of originals) {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
  originals.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function env(key: string, value?: string) {
  if (!originals.has(key)) originals.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function configureCheck(script: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'conductor-check-'));
  roots.push(cwd);
  checkRegistry.current = { typecheck: [process.execPath, '--no-env-file', '--eval', script] };
  const requirement = { name: 'typecheck', definitionDigest: submissionCheckDefinition('typecheck')!.digest, scope: 'candidate' } satisfies CheckRequirement;
  return { cwd, requirement };
}

test('selection check sees the candidate cwd without launcher registry or ambient credentials', async () => {
  env('OMP_CONDUCTOR_CONTROL', 'private-control');
  env('CONDUCTOR_CHECK_PRIVATE_TEST', 'private-credential');
  const { cwd, requirement } = configureCheck(`
    const source = require('node:fs').readFileSync('chosen.txt', 'utf8');
    if (source !== 'selected input' || Object.values(process.env).some(value => value.includes('selected input')) ||
        process.env.OMP_CONDUCTOR_CONTROL || process.env.CONDUCTOR_CHECK_PRIVATE_TEST) process.exit(1);
  `);
  writeFileSync(join(cwd, 'chosen.txt'), 'selected input');
  expect(await runSubmissionChecks([requirement], cwd, candidateTree)).toEqual([
    { name: 'typecheck', definitionDigest: requirement.definitionDigest, candidateTree, outcome: 'passed' },
  ]);
});

test('selection check refuses changed and missing definitions and suppresses untrusted diagnostics', async () => {
  const { cwd, requirement } = configureCheck(`console.error('private diagnostic'); process.exit(7);`);
  const error = await runSubmissionChecks([requirement], cwd, candidateTree).catch(error => error);
  expect(error).toMatchObject({ code: 'CHECK_FAILED', message: 'CHECK_FAILED: Submission check typecheck exited with status 7.' });
  checkRegistry.current = { typecheck: [process.execPath, '--eval', 'process.exit(0)'] };
  await expect(runSubmissionChecks([requirement], cwd, candidateTree)).rejects.toThrow(/CHECK_FAILED.*differs/);
  checkRegistry.current = undefined;
  await expect(runSubmissionChecks([requirement], cwd, candidateTree)).rejects.toThrow(/CHECK_FAILED.*unavailable/);
});

test('only check evidence with current condition pins is treated as current', () => {
  const definitionDigest = 'b'.repeat(64);
  const issuers = ['Alpha', 'Beta', 'Legacy'].map(name => {
    const id = `${name}-execution`;
    const origin: RecordEntry = { id, attemptId: `${name}-attempt`, member: `team.${name}`, role: 'task',
      session: name, phase: 'work', version: 1, state: 'sealed',
      ...(name !== 'Legacy' && { goalRevision: 1, conditionRevisions: { [name]: 1 } }) };
    return { id, name, groupId: 'team', status: 'done', version: 1, history: [origin] } satisfies Execution;
  });
  const board: Board = {
    goal: 'Complete the requirements', paused: false, closed: false, decisions: [], tickets: [], executions: issuers,
    goalPlan: { text: 'Current requirements', revision: 1,
      conditions: issuers.map(({ name }) => ({ id: name, text: `Verify ${name}`, memberNames: [name], revision: 1 })) },
    requiredChecks: issuers.map(({ id, name }) => ({ name, definitionDigest, ticketId: id, scope: 'development' })),
    sealedBatches: issuers.map(({ id, name, history: [origin] }) => ({
      batchId: `${name}-batch`, sourceGroup: 'team', previousRev: 'base', baseRev: 'base', treeRef: candidateTree,
      paths: [], files: [], fragments: [], attemptIds: [origin!.attemptId!],
      checks: [{ name, definitionDigest, candidateTree, outcome: 'passed' }],
      outcome: 'submit', producerAttemptId: origin!.attemptId!, goalRevision: origin!.goalRevision,
      conditionRevisions: origin!.conditionRevisions, ticketId: id, ticketVersion: 1, receiptKey: `${name}-receipt`,
    })),
  };
  expect(publicRequiredChecks(board).map(check => check.status))
    .toEqual(['evidence_recorded', 'evidence_recorded', 'historical_evidence_only']);
  board.goalPlan!.revision = 2;
  board.goalPlan!.conditions = board.goalPlan!.conditions.map(condition => condition.id === 'Beta' ? condition :
    { ...condition, text: `Verify revised ${condition.id}`, revision: 2 });
  revokeChangedGoalInputs(board, 2);
  expect(publicRequiredChecks(board)).toMatchObject([
    { name: 'Alpha', status: 'historical_evidence_only', evidence: [{ batchId: 'Alpha-batch', candidateTree, historical: true }] },
    { name: 'Beta', status: 'evidence_recorded', evidence: [{ batchId: 'Beta-batch', candidateTree, historical: false }] },
    { name: 'Legacy', status: 'historical_evidence_only', evidence: [{ batchId: 'Legacy-batch', candidateTree, historical: true }] },
  ]);
});

test('selection check cancels a running process without accepting a result', async () => {
  const { cwd, requirement } = configureCheck('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);');
  const stop = new AbortController();
  const running = runSubmissionChecks([requirement], cwd, candidateTree, stop.signal);
  stop.abort();
  await expect(running).rejects.toThrow(/CHECK_FAILED.*cancelled/);
});
