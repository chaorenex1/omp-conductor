import { strict as assert } from 'node:assert';
import { existsSync, lstatSync, readFileSync, readdirSync, statfsSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { InstalledFixture } from './autonomous-team-evidence.ts';
import { inside, sha256 } from './team-acceptance-install.ts';

export type PairPosition = { role: 'baseline' | 'candidate'; archiveSha256: string; round: number; position: 1 | 2;
  historicalInputSha256?: string; expectedInputSha256?: string };

type FileInput = { path: string; size: number; mode: number; sha256: string };

export function pairedInput(f: InstalledFixture, pair: PairPosition, prompt: string) {
  const git = f.gitState('paired-prepared-git');
  const root = git.head ? f.git('rev-parse', '--show-toplevel').trim() : f.cwd;
  const scope = relative(root, f.cwd).split(sep).join('/') || '.';
  const inventory: FileInput[] = [];
  function file(path: string, label = relative(root, path).split(sep).join('/')) {
    const info = lstatSync(path);
    assert(info.isFile(), 'Unexpected non-file in paired fixture input');
    const bytes = readFileSync(path);
    inventory.push({ path: label, size: bytes.length, mode: info.mode & 0o777, sha256: sha256(bytes) });
  }
  function files(dir: string, label?: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const path = join(dir, entry.name);
      const name = label && `${label}/${entry.name}`;
      if (entry.isDirectory()) files(path, name);
      else file(path, name);
    }
  }
  files(f.cwd);
  const gitInput = git.head ? {
    ref: git.ref,
    tree: f.execute('git', ['rev-parse', 'HEAD^{tree}'], root).trim(),
    index: f.execute('git', ['ls-files', '--stage', '-z'], root).split('\0').filter(Boolean),
  } : null;
  if (gitInput && scope !== '.') {
    const tracked = new Set(f.execute('git', ['ls-files', '-z'], root).split('\0').filter(Boolean));
    for (const path of tracked) {
      const absolute = resolve(root, path);
      if (!inside(f.cwd, absolute) && existsSync(absolute)) file(absolute);
    }
  }
  if (gitInput) {
    const hooks = resolve(root, f.execute('git', ['rev-parse', '--git-path', 'hooks'], root).trim());
    if (existsSync(hooks)) files(hooks, 'git-hooks');
  }
  inventory.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const transientPaths = [
    [f.env.CONDUCTOR_TEAM_METRICS_OUT, '<evidence>'], [f.env.OMP_DAEMON_DIR, '<daemon>'],
    [f.installedCli, '<installed-host>'], [f.packageRoot, '<installed-package>'], [f.dir, '<fixture>'],
  ];
  function normalize(text: string) {
    for (const [path, token] of transientPaths) {
      if (path) text = text.replaceAll(path, token!).replaceAll(path.split(sep).join('/'), token!);
    }
    return text;
  }
  let fixtureOrigin: string | undefined;
  const profile = Object.fromEntries(['config.yml', 'models.yml', 'checks.json'].flatMap(name => {
    const path = join(f.profile, name);
    if (!existsSync(path)) return [];
    const contents = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (name === 'models.yml') {
      const modelConfig = contents as { providers: { p0: { baseUrl: string } } };
      const endpoint = new URL(modelConfig.providers.p0.baseUrl);
      assert.equal(endpoint.hostname, '127.0.0.1', 'The installed case must use its fixture loopback driver');
      fixtureOrigin = endpoint.origin;
      endpoint.port = '';
      modelConfig.providers.p0.baseUrl = endpoint.href;
    }
    return [[name, sha256(JSON.stringify(contents, (_key, value) => typeof value === 'string' ? normalize(value) : value))]];
  }));
  const env = Object.fromEntries(Object.entries(f.env).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]): [string, string] => {
      if (key === 'CONDUCTOR_TEAM_METRICS_RUN') {
        // This UUID correlates probe samples, not the scenario or installed host.
        assert(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value),
          'Expected the metrics probe’s per-run UUID');
        return [key, '<metrics-run>'];
      }
      if (key !== 'CONDUCTOR_ACCEPTANCE_PREPARE_GATE' && key !== 'CONDUCTOR_ACCEPTANCE_ROUTE_GATE') return [key, normalize(value)];
      const gate = new URL(value);
      assert.equal(gate.origin, fixtureOrigin, `Fault gate must target its disposable driver: ${key}`);
      gate.port = '';
      return [key, gate.href];
    }));
  const options = { model: f.model, initializationApproval: !!f.initializationApproval,
    plain: f.plain, structured: f.structured, keepSessions: f.keepSessions,
    stockPreload: f.stockPreload && normalize(f.stockPreload), launcherOverride: f.launcherOverride && normalize(f.launcherOverride) };
  const driver = { profile: sha256(JSON.stringify(profile)), environment: sha256(JSON.stringify(env)),
    options: sha256(JSON.stringify(options)) };
  const driverSha256 = sha256(JSON.stringify(driver));
  const promptSha256 = sha256(normalize(prompt));
  const indexSha256 = gitInput && sha256(JSON.stringify(gitInput.index));
  const componentDigests = { scope: sha256(scope), git: sha256(JSON.stringify(gitInput)), worktree: sha256(JSON.stringify(inventory)),
    driver: driverSha256, prompt: promptSha256, historicalArchive: pair.historicalInputSha256 ?? null };
  const inputSha256 = sha256(JSON.stringify(componentDigests));
  const environmentFields = Object.fromEntries(Object.entries(env)
    .filter(([key]) => !/(?:credential|token|secret|password|api[_-]?key|authorization)/i.test(key))
    .map(([key, value]) => [key, sha256(value)]));
  const logicalBytes = inventory.reduce((sum, entry) => sum + entry.size, 0);
  const distinctBytes = [...new Map(inventory.map(entry => [entry.sha256, entry.size])).values()].reduce((sum, size) => sum + size, 0);
  let filesystem: number | null = null;
  try { filesystem = statfsSync(f.cwd).type; } catch { /* Not available on every host. */ }
  f.evidence.note('paired-fixture-input', { inputSha256, componentDigests, driver, environmentFields,
    phase: 'before-first-launch', scope, tree: gitInput?.tree, indexSha256, driverSha256, profile, promptSha256, repository: root, filesystem,
    fileCount: inventory.length, logicalBytes, distinctBytes, duplicateBytes: logicalBytes - distinctBytes, files: inventory });
  return inputSha256;
}
