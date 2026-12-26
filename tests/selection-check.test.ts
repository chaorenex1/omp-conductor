import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSubmissionChecks, submissionCheckDefinition } from '../src/collaboration/submission-check.ts';

const candidateTree = 'a'.repeat(64);
const originals = new Map<string, string | undefined>();
const roots: string[] = [];

afterEach(() => {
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
  env('OMP_CONDUCTOR_P0_CHECKS', JSON.stringify({ typecheck: [process.execPath, '--no-env-file', '--eval', script] }));
  const submissionCheckDigest = submissionCheckDefinition('typecheck')!.digest;
  return { cwd, ticket: { submissionCheck: 'typecheck', submissionCheckDigest } };
}

test('selection check sees the candidate cwd without launcher registry or ambient credentials', async () => {
  env('OMP_CONDUCTOR_CONTROL', 'private-control');
  env('CONDUCTOR_CHECK_PRIVATE_TEST', 'private-credential');
  const { cwd, ticket } = configureCheck(`
    const source = require('node:fs').readFileSync('chosen.txt', 'utf8');
    if (source !== 'selected input' || process.env.OMP_CONDUCTOR_P0_CHECKS ||
        process.env.OMP_CONDUCTOR_CONTROL || process.env.CONDUCTOR_CHECK_PRIVATE_TEST) process.exit(1);
  `);
  writeFileSync(join(cwd, 'chosen.txt'), 'selected input');
  expect(await runSubmissionChecks([ticket], cwd, candidateTree)).toEqual([{ name: 'typecheck', candidateTree, outcome: 'passed' }]);
});

test('selection check refuses changed and missing definitions and suppresses untrusted diagnostics', async () => {
  const { cwd, ticket } = configureCheck(`console.error('private diagnostic'); process.exit(7);`);
  const error = await runSubmissionChecks([ticket], cwd, candidateTree).catch(error => error);
  expect(error).toMatchObject({ code: 'CHECK_FAILED', message: 'CHECK_FAILED: Submission check typecheck exited with status 7.' });
  env('OMP_CONDUCTOR_P0_CHECKS', JSON.stringify({ typecheck: [process.execPath, '--eval', 'process.exit(0)'] }));
  await expect(runSubmissionChecks([ticket], cwd, candidateTree)).rejects.toThrow(/CHECK_FAILED.*differs/);
  env('OMP_CONDUCTOR_P0_CHECKS');
  await expect(runSubmissionChecks([ticket], cwd, candidateTree)).rejects.toThrow(/CHECK_FAILED.*unavailable/);
});

test('selection check cancels a running process without accepting a result', async () => {
  const { cwd, ticket } = configureCheck('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);');
  const stop = new AbortController();
  const running = runSubmissionChecks([ticket], cwd, candidateTree, stop.signal);
  stop.abort();
  await expect(running).rejects.toThrow(/CHECK_FAILED.*cancelled/);
});
