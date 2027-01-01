import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { build, componentManifest, filename, matchesWorkspaceProbe, providerPath, target } from '../bin/workspace-component.mjs';
import { case01, case02, case03 } from './fixtures/vfs-branch.ts';
import { case18 } from './fixtures/vfs-bulk.ts';
import { case14 } from './fixtures/vfs-delta.ts';
import { case17 } from './fixtures/vfs-delta-delivery.ts';
import { case15 } from './fixtures/vfs-delta-gc.ts';
import { case16 } from './fixtures/vfs-delta-upgrade.ts';
import { evidenceError, hostIdentity, launchToFiles, vfsEvidence, writeEvidence, type VfsCaseContext, type VfsInputs } from './fixtures/vfs-evidence.ts';
import { case19 } from './fixtures/vfs-fanout.ts';
import { case05, case06 } from './fixtures/vfs-fault.ts';
import { case12 } from './fixtures/vfs-hot.ts';
import { case20 } from './fixtures/vfs-restarts.ts';
import { case10 } from './fixtures/vfs-scale.ts';
import { case13 } from './fixtures/vfs-share.ts';
import { case04 } from './fixtures/vfs-storage.ts';
import { runVfsTools } from './fixtures/vfs-tools.ts';
import { case11 } from './fixtures/vfs-tree.ts';
import { checkout, emptyEvidenceDir, installedPackage, requireOutside, verifyInstallation } from './team-acceptance-install.ts';

type RunCase = (ctx: VfsCaseContext) => Promise<void>;
type CaseInputs = VfsInputs & { timeoutMs?: number };
type Summary = { caseId: string; status: string; observations: Record<string, string>; commands: Record<string, string> };
type InstalledToolCase = 'T-A07' | 'T-A08' | 'T-A09';
const scenarios: Partial<Record<string, RunCase>> = {
  'T-A01': case01,
  'T-A02': case02,
  'T-A03': case03,
  'T-A04': case04,
  'T-A05': case05,
  'T-A06': case06,
  'T-A07': ctx => runInstalledTools(ctx, 'T-A07'),
  'T-A08': ctx => runInstalledTools(ctx, 'T-A08'),
  'T-A09': ctx => runInstalledTools(ctx, 'T-A09'),
  'T-A10': case10,
  'T-A11': case11,
  'T-A12': case12,
  'T-A13': case13,
  'T-A14': case14,
  'T-A15': case15,
  'T-A16': case16,
  'T-A17': case17,
  'T-A18': case18,
  'T-A19': case19,
  'T-A20': case20,
};
const installedCases = ['T-A07', 'T-A08', 'T-A09', 'T-A16', 'T-A19', 'T-A20'];
const defaultTimeoutMinutes: Partial<Record<string, number>> = {
  'T-A14': 30, 'T-A15': 20, 'T-A16': 20, 'T-A17': 20, 'T-A18': 25, 'T-A19': 11, 'T-A20': 20,
};
const usage = `OMP_CONDUCTOR_LIVE=1 bun tests/versioned-vfs.live.ts --case T-Axx --out OUT [--timeout-ms MS]
  OUT must be an empty directory outside the checkout and installed packages.
  Installed cases (${installedCases.join(', ')}): add --candidate LAUNCHER --candidate-archive TGZ.
  Only T-A16 also requires --previous OLD. Installation input paths must be absolute.
  T-A14: use the OS temporary directory on the volume under test (16 GiB available).
  T-A18: writes 256 MiB of streamed ignored data and 4,096 small files (32 × 128) in a private test
    directory. No dedicated disk is required. Use a supported local filesystem (ext4 on Linux, NTFS on
    Windows, APFS/HFS+ on macOS). The fixture and pool volumes each need 1 GiB available, including a
    512 MiB reserve, and 8,192 free inodes where reported. The Windows native pool uses LocalAppData.
  T-A19 and T-A20: pack the same provider binary used by the source checkout; do not rebuild between staging and testing.
  Default watchdogs (minutes): ${Object.entries(defaultTimeoutMinutes).map(([id, minutes]) => `${id}=${minutes}`).join(', ')}.`;
const workerNonce = 'OMP_CONDUCTOR_VFS_EVIDENCE_NONCE';

function parse(args: string[]): CaseInputs {
  const flags = { '--case': true, '--out': true, '--candidate': true, '--candidate-archive': true, '--previous': true, '--timeout-ms': true };
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]!;
    const value = args[index + 1];
    assert(Object.hasOwn(flags, flag) && !values.has(flag) && value?.trim() && !value.startsWith('--'), `Invalid or duplicate option: ${flag}`);
    values.set(flag, value);
  }
  const caseId = values.get('--case');
  const out = values.get('--out');
  assert(caseId && Object.hasOwn(scenarios, caseId) && out, `Expected exactly one implemented case and one output directory.\n${usage}`);
  const candidate = values.get('--candidate');
  const candidateArchive = values.get('--candidate-archive');
  const previous = values.get('--previous');
  const installed = installedCases.includes(caseId);
  assert(installed ? candidate && candidateArchive : !candidate && !candidateArchive,
    `Case ${caseId} ${installed ? 'requires' : 'does not accept'} --candidate and --candidate-archive`);
  assert(caseId === 'T-A16' ? previous !== undefined : previous === undefined,
    `Case ${caseId} ${caseId === 'T-A16' ? 'requires' : 'does not accept'} --previous`);
  for (const path of [candidate, candidateArchive, previous]) assert(!path || isAbsolute(path), `Expected an absolute installed input path: ${path}`);
  const timeout = values.get('--timeout-ms');
  if (timeout !== undefined) assert(/^[1-9]\d*$/.test(timeout) && Number(timeout) <= 0x7fffffff, 'Expected a positive --timeout-ms below 2^31');
  const minutes = defaultTimeoutMinutes[caseId];
  const timeoutMs = timeout !== undefined ? Number(timeout) : minutes && minutes * 60_000;
  return { caseId, out, candidate, candidateArchive, previous, timeoutMs };
}

function protectedDirectories(input: VfsInputs) {
  const dirs = [checkout];
  for (const path of [input.candidate, input.previous]) {
    if (path) dirs.push(dirname(dirname(realpathSync.native(path))));
  }
  return dirs;
}

async function verifyCandidate(ctx: VfsCaseContext) {
  assert(ctx.candidate && ctx.candidateArchive);
  const install = installedPackage(ctx.candidate);
  const proof = await verifyInstallation(install, ctx.candidateArchive, protectedDirectories(ctx));
  ctx.record('candidate-installation', proof);
  return { install, proof };
}

async function runInstalledTools(ctx: VfsCaseContext, id: InstalledToolCase) {
  assert.equal(ctx.caseId, id);
  const { install, proof } = await verifyCandidate(ctx);
  const result = await runVfsTools(id, { out: join(ctx.out, 'tools'), install, proof });
  assert.equal(result.caseId, id);
  assert.equal(result.packageSha256, proof.archiveSha256);
  ctx.record('installed-tools-result', { ...result, evidence: join('tools', result.evidence) });
}

async function worker(input: CaseInputs) {
  const { ctx, observations, commands } = vfsEvidence(input);
  const started = new Date().toISOString();
  const start = performance.now();
  const host = hostIdentity();
  const result = await (async () => {
    assert(process.env.OMP_CONDUCTOR_LIVE === '1', 'Set OMP_CONDUCTOR_LIVE=1 to run a real mounted case');
    const run = scenarios[ctx.caseId];
    assert(run, `No implemented scenario registered for ${ctx.caseId}`);
    const git = await ctx.run('git-version', ['git', '--version']);
    assert(git.exitCode === 0 && /^git version /m.test(git.stdout.toString()), 'Git version probe failed');
    const node = await ctx.run('node-version', ['node', '--version']);
    assert(node.exitCode === 0 && /^v\d+\./.test(node.stdout.toString()), 'Node version probe failed');
    const executable = installedCases.includes(ctx.caseId) ? undefined : providerPath();
    const component = executable ? componentManifest(executable) : undefined;
    if (executable) {
      const probe = await ctx.run('provider-probe', [executable, '--probe'], { timeoutMs: 5000 });
      assert(probe.exitCode === 0 && matchesWorkspaceProbe(probe.stdout.toString()), 'The candidate did not pass its native mount probe');
      ctx.record('provider-probe', { executable, component, probe: probe.stdout.toString().trim() });
    }
    let installation: VfsCaseContext['installation'];
    if (ctx.caseId === 'T-A19' || ctx.caseId === 'T-A20') {
      const sourceComponent = componentManifest(build);
      ctx.record('source-provider', { executable: build, component: sourceComponent });
      installation = await verifyCandidate(ctx);
      assert.deepEqual(installation.proof.component, sourceComponent, 'Installed provider differs from the source-built provider');
    }
    const before = observations.size;
    await run(installation ? Object.freeze({ ...ctx, installation }) : ctx);
    assert(observations.size > before, 'The scenario produced no observations');
    if (executable) assert.deepEqual(componentManifest(executable), component, 'Native executable changed during acceptance');
    if (installation) {
      assert.deepEqual(componentManifest(join(installation.install.pkgDir, 'native', 'workspace', 'dist', target, filename)),
        installation.proof.component, 'Installed provider changed during acceptance');
    }
    return { status: 'passed' as const };
  })().catch(error => {
    console.error(error);
    return { status: 'failed' as const, error: evidenceError(error) };
  });
  writeEvidence(join(input.out, 'scenario.json'), { caseId: input.caseId, host, started, finished: new Date().toISOString(),
    elapsedMs: performance.now() - start, ...result, observations: Object.fromEntries(observations), commands: Object.fromEntries(commands) });
  if (result.status !== 'passed') process.exitCode = 1;
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(`${usage}\nImplemented cases: ${Object.keys(scenarios).join(', ')}`);
    return;
  }
  if (args[0] === '--worker' && args[1] && args[1] === process.env[workerNonce]) {
    await worker(parse(args.slice(2)));
    return;
  }
  const input = parse(args);
  const protectedDirs = protectedDirectories(input);
  requireOutside(realpathSync.native(tmpdir()), protectedDirs);
  const out = emptyEvidenceDir(input.out, protectedDirs);
  const stdout = 'stdout.log';
  const stderr = 'stderr.log';
  const scenario = 'scenario.json';
  const argv = args.slice();
  argv[argv.indexOf('--out') + 1] = out;
  const nonce = crypto.randomUUID();
  let status: { code: number; signal: string | null } | undefined;
  let result: Summary | undefined;
  let succeeded = false;
  let failure: unknown;
  const start = performance.now();
  try {
    status = await launchToFiles([process.execPath, import.meta.path, '--worker', nonce, ...argv], join(out, stdout), join(out, stderr), {
      env: { ...process.env, [workerNonce]: nonce }, timeoutMs: input.timeoutMs,
    });
    result = JSON.parse(readFileSync(join(out, scenario), 'utf8')) as Summary;
    assert(status.code === 0 && status.signal === null && result?.caseId === input.caseId && result.status === 'passed' &&
      Object.keys(result.observations).length > 0, `Scenario failed or produced incomplete evidence for ${input.caseId}`);
    succeeded = true;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') throw error;
    failure = error;
  }
  writeEvidence(join(out, 'result.json'), { ...input, out, host: hostIdentity(), argv, status: succeeded ? 'passed' : 'failed',
    elapsedMs: performance.now() - start, worker: status ?? null, stdout, stderr, scenario: result ? scenario : null,
    observations: result?.observations ?? {},
    commands: result?.commands ?? {}, ...(!succeeded ? { error: evidenceError(failure) } : {}) });
  if (!succeeded) throw new Error(`FAIL ${input.caseId}; see ${join(out, 'result.json')} and ${stderr}`, { cause: failure });
  console.log(`PASS ${input.caseId}`);
}

if (import.meta.main) await main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
