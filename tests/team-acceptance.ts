// Verifies an already-installed candidate against the exact npm archive; does not install.
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkout, emptyEvidenceDir, installedPackage, requireOutside, sha256, verifyInstallation } from './team-acceptance-install.ts';
import { legacyFormats, teamAcceptanceCases } from './team-acceptance-plan.ts';
import type { AcceptanceRun } from './team-acceptance-run.ts';

const usage = 'Usage: bun tests/team-acceptance.ts --candidate <installed-launcher> --candidate-archive <actual.tgz> ' +
  '--out <empty-external-dir> [--cases ID,ID] [--rounds 1..5] [--source fixed|model|both]';

if (import.meta.main) await runAcceptance(process.argv.slice(2));

export async function runAcceptance(args: string[]) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    console.log(`Cases: ${teamAcceptanceCases.map(c => c.id).join(', ')}`);
    return;
  }
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Opt in with OMP_CONDUCTOR_LIVE=1');
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!, value = args[i + 1];
    assert(['--candidate', '--candidate-archive', '--out', '--cases', '--rounds', '--source'].includes(key) &&
      !flags.has(key) && value && !value.startsWith('--'), usage);
    flags.set(key, value);
  }
  const candidate = flags.get('--candidate'), archive = flags.get('--candidate-archive'), output = flags.get('--out');
  const source = flags.get('--source') ?? 'fixed', rounds = flags.get('--rounds') ?? '1';
  assert(candidate && archive && output && ['fixed', 'model', 'both'].includes(source) && /^[1-5]$/.test(rounds), usage);
  const selected = flags.get('--cases')?.split(',');
  const requested = teamAcceptanceCases.filter(c => (!selected || selected.includes(c.id)) &&
    (source === 'both' || (source === 'model') === (c.source === 'real-model'))).map(c => c.id);
  assert(requested.length && (!selected || requested.length === selected.length), 'Select unique known cases with the matching --source');
  const install = installedPackage(candidate);
  const legacy = Object.fromEntries(legacyFormats.flatMap(format => {
    if (!requested.includes(`upgrade-format-${format}`)) return [];
    const path = process.env[`OMP_CONDUCTOR_FORMAT${format}_LAUNCHER`];
    return path ? [[format, installedPackage(path)]] : [];
  }));
  const all = [install, ...Object.values(legacy)];
  assert.equal(new Set(all.map(p => p.launcher)).size, all.length, 'Supply distinct actual installations for legacy recovery');
  const protectedDirs = [checkout, ...all.map(p => dirname(dirname(p.pkgDir)))];
  const temp = requireOutside(tmpdir(), protectedDirs);
  const originInput = requested.includes('team-original') && process.env.OMP_CONDUCTOR_TEAM_ORIGINS;
  let origin: AcceptanceRun['origin'];
  if (originInput) {
    const path = requireOutside(originInput, protectedDirs);
    assert(existsSync(path), 'The supplied TEAM_ORIGINS archive does not exist');
    origin = { path, sha256: sha256(readFileSync(path)) };
  }
  const proof = await verifyInstallation(install, archive, protectedDirs);
  const root = emptyEvidenceDir(output, protectedDirs);
  // The Windows addon is locked until the worker exits; the parent owns this cache.
  const nativeCache = realpathSync.native(mkdtempSync(join(temp, 'conductor-team-natives-')));
  try {
    const input: AcceptanceRun = { root, nativeCache, origin, legacy, install, proof, rounds: Number(rounds), requested };
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(BUN_OPTIONS|NODE_OPTIONS|PI_NATIVES_DIR|PI_COMPILED)$/i.test(key)));
    const worker = Bun.spawn([process.execPath, '--no-env-file', '--no-install', join(import.meta.dir, 'team-acceptance-run.ts')], {
      cwd: root, env: { ...env, PI_NATIVES_DIR: nativeCache }, stdin: new Blob([JSON.stringify(input)]), stdout: 'inherit', stderr: 'inherit',
    });
    process.exitCode = await worker.exited;
  } finally {
    rmSync(nativeCache, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
  }
}
