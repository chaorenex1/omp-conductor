// OMP_CONDUCTOR_LIVE=1 bun tests/team-acceptance.ts --baseline <installed-launcher> --baseline-archive <actual.tgz>
//   --candidate <installed-launcher> --candidate-archive <actual.tgz> --out <empty-external-dir>
//   [--mode both|local|isolated] [--cases ID,ID] [--rounds N] [--source fixed|model|both]
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkout, emptyEvidenceDir, inside, installedPackage, requireOutside, sha256, verifyInstallation } from './team-acceptance-install.ts';
import { teamAcceptanceCases } from './team-acceptance-plan.ts';
import type { AcceptanceRun } from './team-acceptance-run.ts';

const usage = 'Usage: bun tests/team-acceptance.ts --baseline <installed-launcher> --baseline-archive <actual.tgz> ' +
  '--candidate <installed-launcher> --candidate-archive <actual.tgz> --out <empty-external-dir> ' +
  '[--mode both|local|isolated] [--cases ID,ID] [--rounds 1..5] [--source fixed|model|both]';

function options(args: string[]) {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!, value = args[i + 1];
    assert(['--baseline', '--baseline-archive', '--candidate', '--candidate-archive', '--out', '--mode', '--cases', '--rounds', '--source'].includes(key) &&
      !flags.has(key) && value && !value.startsWith('--'), usage);
    flags.set(key, value);
  }
  const baseline = flags.get('--baseline'), baselineArchive = flags.get('--baseline-archive');
  const candidate = flags.get('--candidate'), candidateArchive = flags.get('--candidate-archive'), out = flags.get('--out');
  const wantedMode = flags.get('--mode') ?? 'both', wantedSource = flags.get('--source') ?? 'fixed';
  const mode = (['both', 'local', 'isolated'] as const).find(choice => choice === wantedMode);
  const source = (['fixed', 'model', 'both'] as const).find(choice => choice === wantedSource);
  const rounds = flags.get('--rounds') ?? '1';
  assert(baseline && baselineArchive && candidate && candidateArchive && out && mode && source && /^[1-5]$/.test(rounds), usage);
  const cases = flags.get('--cases')?.split(',');
  assert(!cases || new Set(cases).size === cases.length && cases.every(id => teamAcceptanceCases.some(c => c.id === id)),
    `Unknown or repeated case. Valid IDs: ${teamAcceptanceCases.map(c => c.id).join(', ')}`);
  return { baseline, baselineArchive, candidate, candidateArchive, out, mode, rounds: Number(rounds), cases, source };
}

if (import.meta.main) {
  if (process.argv.length === 3 && process.argv[2] === '--help') {
    console.log(usage);
    console.log(`Cases: ${teamAcceptanceCases.map(c => c.id).join(', ')}`);
  } else {
    await main();
  }
}

async function main() {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Opt in with OMP_CONDUCTOR_LIVE=1');
  const config = options(process.argv.slice(2));
  const requested = teamAcceptanceCases.filter(c => (!config.cases || config.cases.includes(c.id)) &&
    (config.source === 'both' || (config.source === 'model') === (c.source === 'real-model'))).map(c => c.id);
  assert(requested.length && (!config.cases || requested.length === config.cases.length), 'Select fixed and model cases with the matching --source');
  const installs = { baseline: installedPackage(config.baseline), candidate: installedPackage(config.candidate) };
  const { baseline, candidate } = installs;
  assert(!inside(baseline.pkgDir, candidate.pkgDir) && !inside(candidate.pkgDir, baseline.pkgDir), 'Use two independent package installations');
  const protectedDirs = [checkout, dirname(dirname(baseline.pkgDir)), dirname(dirname(candidate.pkgDir))];
  const temp = requireOutside(tmpdir(), protectedDirs);
  const output = requireOutside(config.out, protectedDirs);
  if (existsSync(output)) assert.equal(readdirSync(output).length, 0, `Evidence directory must be empty: ${output}`);
  const originInput = requested.includes('team-original') && process.env.OMP_CONDUCTOR_TEAM_ORIGINS;
  const origins = originInput ? requireOutside(originInput, protectedDirs) : undefined;
  const originSha256 = origins && existsSync(origins) ? sha256(readFileSync(origins)) : undefined;
  const packages = {
    baseline: await verifyInstallation(baseline, config.baselineArchive, protectedDirs),
    candidate: await verifyInstallation(candidate, config.candidateArchive, protectedDirs),
  };
  assert.deepEqual(packages.baseline.dependencies, packages.candidate.dependencies, 'The paired installations use different host dependency builds');
  const root = emptyEvidenceDir(output, protectedDirs);
  // The Windows native loader stages and locks its addon for the life of the
  // driver process. Let the parent remove its private cache after that exit.
  const nativeCache = realpathSync.native(mkdtempSync(join(temp, 'conductor-team-natives-')));
  try {
    const run: AcceptanceRun = { root, nativeCache, origins, originSha256, installs, packages,
      mode: config.mode, source: config.source, rounds: config.rounds, requested, subset: config.cases !== undefined };
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(BUN_OPTIONS|NODE_OPTIONS|PI_NATIVES_DIR|PI_COMPILED)$/i.test(key)));
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', join(import.meta.dir, 'team-acceptance-run.ts')], {
      cwd: root, env: { ...env, PI_NATIVES_DIR: nativeCache }, stdin: new Blob([JSON.stringify(run)]), stdout: 'inherit', stderr: 'inherit',
    });
    process.exitCode = await child.exited;
  } finally {
    rmSync(nativeCache, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
  }
}
