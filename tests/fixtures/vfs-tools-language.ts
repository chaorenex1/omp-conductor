import { strict as assert } from 'node:assert';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { call, type Step, type ToolResult } from '../p0-driver.ts';
import { arrived, native, run, string } from '../p1-live-driver.ts';
import { inside } from '../team-acceptance-install.ts';
import { fileHandoff, reportHandoff } from '../team-installed-scenario.ts';
import { alpha, bash, beta, experts, joinNativeTasks, mainScript, markedJson, peer, startExperts, team, wireEdit, wireRead, wireWrite, work, type VfsOmp } from './vfs-omp.ts';
import { goDependencyInstall, goOriginal, goUse, markerPath } from './vfs-tools-sources.ts';
import { prepareVfsInstall } from './vfs-tools-install.ts';

const alphaDef = 'vfs_alpha.go';
const betaDef = 'vfs_beta.go';
const alphaRef = 'vfs_alpha_ref.go';
const betaRef = 'vfs_beta_ref.go';
const dependencyDef = /(?:vendor[\\/])?example\.invalid[\\/]ompfixturedep[\\/]signal\.go/;
const clean = /(?:^OK\r?$|no (?:diagnostics|errors|issues)|\b0 errors?\b)/im;
const unavailable = /no (?:configured|available|active|running) (?:language |LSP )?servers?|no diagnostics report|not available yet|incomplete|failed to start|timed out|not supported/i;

const lsp = (action: 'definition' | 'references' | 'diagnostics', label: string, symbol = 'VfsSignal') =>
  call('lsp', { action, file: goUse, ...(action === 'diagnostics' ? { timeout: 12 } : { line: 5, symbol }) }, label);

function* definition(file: string | RegExp, label: string, symbol?: string) {
  const answer = yield* native(lsp('definition', label, symbol));
  assert.doesNotMatch(answer, unavailable, label);
  if (typeof file === 'string') assert(answer.includes(file), `${label}: ${answer}`);
  else assert.match(answer, file, label);
  return answer;
}

function* references(file: string, label: string) {
  const answer = yield* native(lsp('references', label));
  assert.doesNotMatch(answer, unavailable, label);
  assert(answer.includes(goUse) && answer.includes(file), `${label}: incomplete branch references to VfsSignal: ${answer}`);
  assert(!answer.includes(file === alphaRef ? betaRef : alphaRef), `${label}: different branch's reference leaked`);
  return answer;
}

function* diagnostics(expected: RegExp, label: string) {
  const answer = yield* native(lsp('diagnostics', label));
  assert.doesNotMatch(answer, unavailable, label);
  assert.match(answer, expected, label);
  return answer;
}

function packageFailure(action: string, output: string) {
  const prefix = 'VFS_TOOL_PREPARATION ';
  if (output.split(/\r?\n/).some(line => line.startsWith(prefix))) {
    const preparation = markedJson(output, prefix);
    assert.equal(preparation.action, action);
    assert(preparation.state === 'unavailable' || preparation.state === 'prepare-error');
    return { status: preparation.state, detail: string(preparation.detail) };
  }
  return { status: /\b(?:ERR_PNPM_ENOTSUP|ENOTSUP|EOPNOTSUPP)\b/.test(output) ? 'unsupported' : 'error' };
}

export async function languageAndInstall(h: VfsOmp) {
  const f = h.fixture;
  const scratch = join(f.dir, 'offline-inputs');
  mkdirSync(scratch);
  const install = await prepareVfsInstall({ root: scratch, cwd: f.cwd, env: f.env });
  h.evidence.note('offline-installed-inputs', { input: install.evidence,
    go: f.execute('go', ['version']).trim(), languageServer: f.execute('gopls', ['version']).trim() });
  assert.deepEqual(install.commands.map(item => item.id).sort(), ['bun', 'capabilities', 'npm', 'pnpm']);
  h.seed({ 'vfs_signal_test.go': 'package ompvfs\n\nimport "testing"\n\nfunc TestInstalledDependency(t *testing.T) {\n if VfsUse != VfsSignal + "installed-local-go-dependency" { t.Fatalf("wrong dependency output: %s", VfsUse) }\n t.Log(VfsUse)\n}\n' });
  f.git('check-ignore', '--no-index', 'vendor/example.invalid/ompfixturedep/signal.go');
  h.commitSeed();
  const failures: string[] = [];
  const caches = new Set<string>();
  const mainlineRebased = Promise.withResolvers<void>();
  const inBranch = (marker: string, file: string) => `package ompvfs\n\n// ${file} is an installed acceptance input.\nconst VfsSignal = ${JSON.stringify(marker)}\n`;
  let pressureBytes = 0;
  await h.run({
    Main: () => mainScript(h),
    async *VfsTeam() {
      yield* h.route(team);
      const { stats } = await h.observe('before-lsp-workload');
      const budget = stats.privateResidentBudgetBytes;
      const block = 256 * 1024;
      assert(Number.isSafeInteger(budget) && budget > 0 && budget <= 512 * 1024 * 1024);
      pressureBytes = (Math.ceil(budget / block) + 8) * block;
      // The mainline's private vendor install is not in the saved fork that
      // the experts receive. Their first diagnostic must still fail.
      yield* native(bash(goDependencyInstall, 'mainline-local-go-install'));
      yield* definition(goOriginal, 'mainline-before-merge-definition');
      const spawned = yield* startExperts();
      await h.driver.until('language branch merge', () => h.driver.get('lsp-alpha-submit'), 180_000);
      assert.match(yield* native(wireRead(alphaDef, 'mainline-merged-definition-bytes')), /const VfsSignal = "alpha"/);
      assert.match(yield* native(wireRead(alphaRef, 'mainline-merged-reference-bytes')), /const VfsOtherRef = VfsSignal/);
      assert.match(yield* native(wireRead(goOriginal, 'mainline-merged-original-bytes')), /const VfsOriginal = "original"/);
      yield* definition(alphaDef, 'mainline-after-merge-lsp');
      mainlineRebased.resolve();
      yield* references(alphaRef, 'mainline-after-merge-references');
      yield* diagnostics(clean, 'mainline-after-merge-diagnostics');
      yield* definition(dependencyDef, 'mainline-installed-dependency-definition', 'VfsDependency');
      yield* joinNativeTasks(h, spawned, experts, 'join-native-experts');
    },
    async *AlphaExpert() {
      const cwd = string((yield* h.route(alpha)).cwd);
      await arrived(h.driver, 'peer-first-definition');
      yield* diagnostics(/(?:could not import|no required module|missing.*(?:dependency|module)|cannot find package|unresolved import)/i, 'alpha-before-install-diagnostics');
      yield* changeDefinition('alpha', alphaDef, alphaRef);
      yield* installations(cwd, 'alpha');
      yield* definition(alphaDef, 'alpha-after-install-definition');
      yield* definition(dependencyDef, 'alpha-installed-dependency-definition', 'VfsDependency');
      yield* diagnostics(clean, 'alpha-after-install-diagnostics');
      const timestamp = statSync(join(cwd, alphaDef), { bigint: true }).mtimeNs;
      const before = await h.observe('alpha-before-other-branch-spill', work, [alphaDef, goUse]);
      yield* references(alphaRef, 'alpha-before-spill-references');
      await h.driver.until('other branch pressure completed', () => h.driver.get('beta-language-pressure'), 100_000);
      const after = await h.observe('alpha-after-other-branch-spill', work, [alphaDef, goUse]);
      assert(after.stats.temporaryWriteBytes > before.stats.temporaryWriteBytes,
        'The other branch did not spill while the language branch was idle');
      assert.deepEqual(after.files, before.files, 'Pressure changed a file revision or identity in the idle language branch');
      assert.equal(after.status.views[work]?.seq, before.status.views[work]?.seq, 'Pressure caused a logical edit in the idle language branch');
      assert.equal(statSync(join(cwd, alphaDef), { bigint: true }).mtimeNs, timestamp);
      yield* definition(alphaDef, 'alpha-after-spill-definition');
      yield* references(alphaRef, 'alpha-after-spill-references');
      yield* diagnostics(clean, 'alpha-after-spill-diagnostics');
      await arrived(h.driver, 'peer-after-alpha-diagnostics');
      const changes = [alphaDef, alphaRef, goOriginal];
      const saved = yield* run(fileHandoff('lsp-alpha-submit', 'submit', changes));
      assert.equal(saved.state, 'succeeded');
      assert.equal(saved.disposition, 'merged');
      assert.deepEqual((saved.paths as string[]).slice().sort(), changes);
    },
    async *PeerExpert() {
      const cwd = string((yield* h.route(peer)).cwd);
      const writer = markedJson((await arrived(h.driver, `${alpha}-directory`)).text, 'VFS_ROOT ');
      assert.equal(relative(cwd, string(writer.cwd)), '');
      yield* definition(goOriginal, 'peer-first-definition');
      await h.driver.until('language installation on peer branch', () => h.driver.get('alpha-after-install-diagnostics'), 160_000);
      yield* definition(alphaDef, 'peer-after-alpha-definition');
      yield* definition(dependencyDef, 'peer-after-alpha-dependency', 'VfsDependency');
      yield* references(alphaRef, 'peer-after-alpha-references');
      yield* diagnostics(clean, 'peer-after-alpha-diagnostics');
      yield* run(reportHandoff('lsp-peer-complete', 'Same-group language service resolved the native edit and installed dependency.'));
    },
    async *BetaExpert() {
      const cwd = string((yield* h.route(beta)).cwd);
      const writer = markedJson((await arrived(h.driver, `${alpha}-directory`)).text, 'VFS_ROOT ');
      assert.notEqual(relative(cwd, string(writer.cwd)), '', 'The different branch shares a language root');
      yield* definition(goOriginal, 'beta-first-definition');
      yield* changeDefinition('beta', betaDef, betaRef);
      yield* installations(cwd, 'beta');
      yield* definition(betaDef, 'beta-local-definition');
      yield* references(betaRef, 'beta-local-references');
      yield* diagnostics(clean, 'beta-local-diagnostics');
      await h.driver.until('idle language view observed before spill', () => h.driver.get('alpha-before-spill-references'), 155_000);
      const pressure = markedJson(yield* native(bash(`node vfs-probe.cjs pressure ${pressureBytes} beta`, 'beta-language-pressure', 65)), 'VFS_PRESSURE ');
      assert.equal(pressure.size, pressureBytes);
      await mainlineRebased.promise;
      yield* definition(betaDef, 'beta-still-independent-after-merge');
      yield* run(reportHandoff('lsp-beta-complete', 'Different group did not see mixed language state after merge.'));
    },
  }, 300_000);
  assert.deepEqual(failures, [], 'Unavailable or failed native package manager/capability chains');

  function* changeDefinition(marker: string, file: string, reference: string) {
    yield* native(wireWrite(markerPath, `${marker}\n`, `${marker}-install-marker`));
    assert.match(yield* native(wireRead(goOriginal, `${marker}-baseline-definition-source`)), /const VfsSignal = "original"/);
    yield* native(wireEdit(goOriginal, 'const VfsSignal = "original"', 'const VfsOriginal = "original"', `${marker}-replace-definition`));
    yield* native(wireWrite(file, inBranch(marker, file), `${marker}-new-language-definition`));
    yield* native(wireWrite(reference, 'package ompvfs\n\nconst VfsOtherRef = VfsSignal\n', `${marker}-new-language-reference`));
  }

  function* installations(cwd: string, marker: string): Generator<Step, void, ToolResult> {
    for (const { id, command, expected } of install.commands) {
      const response = yield bash(command, `${marker}-${id}-native-bash`, 45);
      if (response.error === true || !expected(marker).test(response.text)) {
        const failure = packageFailure(id, response.text);
        failures.push(`${marker}/${id} (${failure.status}): ${response.text}`);
        h.evidence.note('mounted-package-chain-failure', { marker, manager: id, ...failure, output: response.text });
        continue;
      }
      if (id === 'capabilities') {
        const capabilities = markedJson(response.text, 'VFS_CAPABILITIES ');
        h.evidence.note('mounted-capabilities', { marker, capabilities });
        continue;
      }
      const prepared = install.evidence.managers[id];
      const actual = markedJson(response.text, 'VFS_INSTALL ');
      assert(prepared, `${id} had no verified offline inputs`);
      assert.equal(actual.manager, id);
      assert.equal(actual.version, prepared.cli.version);
      assert.equal(actual.lockSha256, prepared.lockSha256);
      assert.equal(actual.payloadSha256, install.evidence.payloadSha256);
      assert.equal(actual.artifact, `installed-offline-v1:${marker}`);
      assert.equal(relative(cwd, string(actual.cwd)), '');
      const app = string(actual.app), cache = string(actual.cache), artifact = string(actual.artifactPath);
      assert(inside(cwd, app) && inside(app, artifact) && inside(app, string(actual.installed)));
      assert(inside(scratch, cache) && !inside(cwd, cache) && !caches.has(cache));
      assert.notEqual(relative(app, dirname(artifact)), '');
      caches.add(cache);
      h.evidence.note('mounted-package-artifact', actual);
    }
    yield* native(bash(goDependencyInstall, `${marker}-go-local-install`));
    const test = yield* native(bash('go test -count=1 -v ./...', `${marker}-go-test`, 45));
    assert.match(test, new RegExp(`\\b${marker}installed-local-go-dependency\\b`));
    assert.match(test, /--- PASS: TestInstalledDependency/);
  }
}
