import { expect, test } from 'bun:test';
import { dlopen, ptr } from 'bun:ffi';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { readTeamDelivery } from '../src/publication/team-delivery.ts';
import { readContent } from '../src/storage/content-objects.ts';
import { revisionEntry } from '../src/storage/version-store.ts';
import { reclaimWorkspaceCheckpoints } from '../src/storage/workspace-collection.ts';
import { previewWorkspaceCleanup, removeWorkspaces } from '../src/storage/workspace-management.ts';
import { openNamedTeam, openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { prepareStartupBaseline } from '../src/tools/project.ts';
import { reconcileWorkspace } from '../src/tools/recovery.ts';
import type { BackgroundProgress } from '../src/workspace/background.ts';
import { contentBytes, contentDigest } from './content-interoperability-fixture.ts';
import { rejectedOperation } from './p2-recovery-fixture.ts';
import { assertMount, bytes, commit, control, dispatch, file, git, gitStatus, gitText, gitTree, indexImage, item, mountedFiles,
  privateRefs, readBaseline, repository, sandbox, stopped, team, text, until, withEnvironment, withMain, type Host } from './fixtures/git-baseline.ts';
import { captureAccessTripwire } from './fixtures/git-baseline-access.ts';
import { addedPages, artifacts, assertNoSentinel, compactArtifacts, growth, newlyStored, objectInventory, stateDb } from './fixtures/git-baseline-storage.ts';
import { writeLegacyLifecycle } from './fixtures/legacy-baseline.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' ||
  !(process.platform === 'win32' ? process.arch === 'x64' :
    ['linux', 'darwin'].includes(process.platform) && ['x64', 'arm64'].includes(process.arch)));
const timeout = 90_000;
const mounted = (child: Host) => child.ctx.cwd;
const noEntry = async () => { throw new Error('Unexpected admission of a rejected baseline.'); };
const diagnostic = (caseId: string, data: unknown) => console.log(JSON.stringify({ caseId, platform: process.platform, data }));

async function capture(root: string, name: string, inspect?: (update: BackgroundProgress, store: WorkspaceStore, lease: WorkspaceLease) => void,
  signal?: AbortSignal) {
  const store = openNamedTeam(root, name, 'Observe real startup capture before mounting');
  const lease = store.claimCoordinator(`capture-${name}`);
  const progress: BackgroundProgress[] = [];
  try {
    await prepareStartupBaseline({ root, store, lease }, { signal, onProgress(update) {
      progress.push(update);
      inspect?.(update, store, lease);
    } });
    return { baseline: store.baseline(), progress };
  } finally {
    try { store.releaseCoordinator(lease); }
    finally { store.close(); }
  }
}

function diskStatus(root: string) {
  return git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.', ':(exclude).omp');
}

function assertCaptureReads(progress: BackgroundProgress[], expected: ReadonlyMap<string, { oid: string; bytes: Buffer }>,
  mode: 'cold' | 'cached' = 'cold') {
  const reads = progress.filter(event => event.stage === 'capturing-git-objects');
  expect(reads.length).toBeGreaterThan(0);
  expect(progress.filter(event => /working-tree|native-tree|tree-scan/i.test(event.stage))).toEqual([]);
  const unique = new Map([...expected.values()].map(image => [image.oid, image.bytes.length]));
  const gitBytes = reads.at(-1)!.bytes - reads[0]!.bytes;
  expect(gitBytes).toBe(mode === 'cold' ? [...unique.values()].reduce((sum, size) => sum + size, 0) : 0);
  expect(reads.at(-1)!.files - reads[0]!.files).toBe(expected.size);
  return gitBytes;
}

live('T-A01 head input separation', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { 'a': 'base', 'b': 'tracked', 'executable.sh': '#!/bin/sh\nexit 0\n' });
  git(root, 'update-index', '--chmod=+x', 'executable.sh');
  const head = commit(root);
  const expected = gitTree(root, head);
  const rules = Buffer.from('b\ndist/\n');
  file(root, 'a', 'index');
  file(root, 'staged.txt', 'staged input only');
  git(root, 'add', 'a', 'staged.txt');
  file(root, 'a', 'disk');
  rmSync(join(root, 'b'));
  file(root, '.gitignore', rules);
  file(root, 'ordinary.txt', 'working tree only');
  file(root, 'dist/nested/sentinel', 'do not read the build tree');
  const state = { branch: gitText(root, 'symbolic-ref', 'HEAD'), index: indexImage(root), status: diskStatus(root) };
  using access = captureAccessTripwire(root, ['dist', 'dist/nested', 'dist/nested/sentinel', 'ordinary.txt', 'staged.txt']);
  await withMain(root, async main => {
    await dispatch(main, [item('InputsTeam')], async child => {
      expect(mounted(child)).not.toBe(root);
      assertMount(mounted(child), new Map([...expected, ['.gitignore', { bytes: rules, mode: 0o100644, oid: '' }]]));
      const report = await child.execute('project', { action: 'baseline' });
      expect(report).toMatchObject({ state: 'prepared', head, headTree: gitText(root, 'rev-parse', `${head}^{tree}`) });
      const initial = readBaseline(root, 'InputsTeam');
      expect(initial.entries.find(entry => entry.path === 'executable.sh')?.mode).toBe(0o100755);
      expect(initial.entries.filter(entry => entry.object).map(entry => entry.path).sort()).toEqual(['.gitignore', 'a', 'b', 'executable.sh']);
      if (process.platform !== 'win32') expect(statSync(join(mounted(child), 'executable.sh')).mode & 0o111).not.toBe(0);
    })[0]!;
    await stopped(root, 'InputsTeam');
  });
  const { progress } = await capture(root, 'ObservedTeam');
  const gitBytes = assertCaptureReads(progress, expected, 'cached');
  const accessEvidence = access.finish();
  expect(indexImage(root)).toEqual(state.index);
  expect(diskStatus(root)).toEqual(state.status);
  expect(gitText(root, 'symbolic-ref', 'HEAD')).toBe(state.branch);
  expect(gitText(root, 'rev-parse', 'HEAD')).toBe(head);
  expect(gitText(root, 'show', ':a')).toBe('index');
  expect(text(root, 'a')).toBe('disk');
  expect(existsSync(join(root, 'b'))).toBe(false);
  expect(text(root, 'dist/nested/sentinel')).toBe('do not read the build tree');
  diagnostic('T-A01', { committedPaths: [...expected.keys()], localOverlay: ['.gitignore'], cachedCapture: { gitBytes, progress }, accessEvidence });
}, timeout);

live('T-A02 commit boundary and resume', async () => {
  using fixture = sandbox();
  const unborn = fixture.folder('unborn');
  await withMain(unborn, async main => {
    const failure = await rejectedOperation(dispatch(main, [item('RejectedTeam')], noEntry)[0]!);
    expect(failure.message).toMatch(/No Git baseline|not inside an existing Git worktree/i);
    expect(existsSync(join(unborn, '.git'))).toBe(false);
    repository(unborn);
    file(unborn, '.gitignore', 'local-rules\n');
    file(unborn, 'added.txt', 'staged with no commit');
    git(unborn, 'add', 'added.txt');
    const index = indexImage(unborn);
    await dispatch(main, [item('UnbornTeam')], async child => {
      assertMount(mounted(child), new Map([['.gitignore', { bytes: Buffer.from('local-rules\n') }]]));
      expect(await child.execute('project', { action: 'baseline' })).toMatchObject({ head: null, headTree: null, targetRef: 'refs/heads/fixture' });
    })[0]!;
    await stopped(unborn, 'UnbornTeam');
    expect(indexImage(unborn)).toEqual(index);
    expect(gitStatus(unborn, 'rev-parse', '--verify', 'HEAD')).not.toBe(0);
    expect(gitText(unborn, 'for-each-ref')).toBe('');
  });

  const root = fixture.folder();
  repository(root, { 'outside.txt': 'outside project', 'sub/inside.txt': 'old commit', 'sub/removed.txt': 'only old' });
  const older = gitText(root, 'rev-parse', 'HEAD');
  git(root, 'remote', 'add', 'origin', fixture.folder('empty-remote'));
  git(root, 'config', 'protocol.file.allow', 'never');
  git(root, 'config', 'branch.fixture.remote', 'origin');
  git(root, 'config', 'branch.fixture.merge', 'refs/heads/fixture');
  git(root, 'branch', 'linked');
  const linked = join(fixture.dir, 'linked');
  git(root, 'worktree', 'add', '-q', linked, 'linked');
  const scope = join(linked, 'sub');
  await withMain(scope, async main => {
    await dispatch(main, [item('ScopedTeam')], async child => {
      assertMount(mounted(child), gitTree(root, `${older}:sub`));
      expect(await child.execute('project', { action: 'baseline' })).toMatchObject({ scope: 'sub', head: older });
    })[0]!;
    await stopped(scope, 'ScopedTeam');
  });

  await withMain(root, async main => {
    await dispatch(main, [item('OriginalTeam')], async child => {
      assertMount(mounted(child), gitTree(root, older));
      file(mounted(child), 'team-draft.txt', 'retained draft');
      expect(await child.execute('project', { action: 'save', opKey: 'draft' })).toMatchObject({ state: 'saved', paths: ['team-draft.txt'] });
    })[0]!;
    await stopped(root, 'OriginalTeam');
  });
  git(root, 'switch', '-qc', 'other');
  rmSync(join(root, 'sub/removed.txt'));
  file(root, 'sub/inside.txt', 'new commit');
  file(root, 'sub/added.txt', 'only new');
  git(root, 'add', '-A', 'sub');
  const newer = commit(root);
  git(root, 'switch', '-q', 'fixture');
  let enumeration = 0;
  try {
    const baseline = prepareBaseline(root, { scan(stage) {
      if (stage === 'capturing-git-objects' && enumeration++ === 0) git(root, 'switch', '-q', 'other');
      return { onEntry() {}, onBytes() {} };
    } });
    expect(baseline.head).toBe(newer);
    expect(baseline.headTree.entries.map(entry => entry.path).sort()).toEqual([...gitTree(root, newer).keys()].sort());
  } catch (error) {
    if (!(error instanceof Error) || !/changed|unstable/i.test(error.message)) throw error;
  }
  expect(enumeration).toBeGreaterThan(0);
  expect(gitText(root, 'rev-parse', 'HEAD')).toBe(newer);

  git(root, 'switch', '-q', 'fixture');
  let staged = false;
  const race = await capture(root, 'RacedTeam', progress => {
    if (progress.stage === 'baseline-staged' && !staged) {
      staged = true;
      git(root, 'switch', '-q', 'other');
    }
  }).then(result => ({ result }), error => ({ error: error as Error }));
  expect(staged).toBe(true);
  if ('error' in race) {
    expect(race.error.message).toMatch(/changed|unstable/i);
    expect(team(root, 'RacedTeam').workspace?.baselineId).toBeUndefined();
  } else {
    expect(race.result.baseline.head).toBe(newer);
    expect(race.result.baseline.headTree.entries.map(({ path, oid }) => [path, oid]).sort())
      .toEqual([...gitTree(root, newer)].map(([path, image]) => [path, image.oid]).sort());
  }

  await withMain(root, async main => {
    await Promise.all(dispatch(main, [item('OriginalTeam'), item('NewCommitTeam')], async (child, i) => {
      const expected = gitTree(root, i === 0 ? older : newer);
      if (i === 0) {
        assertMount(mounted(child), new Map<string, { bytes: Buffer }>([...expected, ['team-draft.txt', { bytes: Buffer.from('retained draft') }]]));
      } else assertMount(mounted(child), expected);
      expect(await child.execute('project', { action: 'baseline' })).toMatchObject({ head: i === 0 ? older : newer });
    }));
    await Promise.all([stopped(root, 'OriginalTeam'), stopped(root, 'NewCommitTeam')]);
  });
  expect(gitText(root, 'for-each-ref', 'refs/remotes/')).toBe('');
}, timeout);

live('T-A03 gitignore file only', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { '.gitignore': 'committed\n', 'nested/.gitignore': 'nested commit\n', 'tracked.txt': 'tracked' });
  const head = gitText(root, 'rev-parse', 'HEAD');
  file(root, '.gitignore', 'staged only\n');
  git(root, 'add', '.gitignore');
  const one = Buffer.from('cache/\r\n!cache/keep\r\n# no newline');
  const two = Buffer.from('tmp/\n!tmp/keep');
  file(root, '.gitignore', one);
  file(root, 'nested/.gitignore', 'nested disk\n');
  file(root, 'cache/sentinel', 'ignored build');
  file(root, 'cache/keep', 'negated but not committed');
  const assertRule = async (child: Host, expected: Buffer | undefined, template: string) => {
    const paths = new Map<string, { bytes: Buffer }>(gitTree(root, template));
    if (expected === undefined) paths.delete('.gitignore');
    else paths.set('.gitignore', { bytes: expected });
    assertMount(mounted(child), paths);
    expect(await child.execute('project', { action: 'deliver', opKey: 'clean-start' })).toMatchObject({ state: 'no_change', written: [] });
  };
  await withMain(root, async main => {
    await dispatch(main, [item('RulesOneTeam')], child => assertRule(child, one, head))[0]!;
    await stopped(root, 'RulesOneTeam');
    file(root, '.gitignore', two);
    await dispatch(main, [item('RulesTwoTeam')], child => assertRule(child, two, head))[0]!;
    await stopped(root, 'RulesTwoTeam');
    expect(bytes(root, '.gitignore')).toEqual(two);
    await dispatch(main, [item('RulesOneTeam')], child => assertRule(child, one, head))[0]!;
    await stopped(root, 'RulesOneTeam');
    const empty = Buffer.alloc(0);
    file(root, '.gitignore', empty);
    await dispatch(main, [item('EmptyRulesTeam')], child => assertRule(child, empty, head))[0]!;
    await stopped(root, 'EmptyRulesTeam');
    rmSync(join(root, '.gitignore'));
    await dispatch(main, [item('HeadRulesTeam')], child => assertRule(child, Buffer.from('committed\n'), head))[0]!;
    await stopped(root, 'HeadRulesTeam');
    git(root, 'add', '-u', '.gitignore');
    const without = commit(root);
    await dispatch(main, [item('NoRulesTeam')], child => assertRule(child, undefined, without))[0]!;
    await stopped(root, 'NoRulesTeam');
    file(root, '.gitignore', two);
    await dispatch(main, [item('LocalRulesTeam')], child => assertRule(child, two, without))[0]!;
    await stopped(root, 'LocalRulesTeam');
  });
}, timeout);

live('T-A04 gitignore unstable input', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { 'base.txt': 'commit', '.gitignore': 'head rules\n' });
  const outside = fixture.folder('outside');
  const secret = Buffer.from('outside target must never become an object');
  file(outside, 'external', secret);
  const rule = join(root, '.gitignore');
  const before = privateRefs(root);
  const expectDenied = async (main: Host, name: string, reason: RegExp) => {
    const error = await rejectedOperation(dispatch(main, [item(name)], noEntry)[0]!);
    expect(error.message).toContain('.gitignore');
    expect(error.message).toMatch(reason);
    expect(team(root, name).workspace?.baselineId).toBeUndefined();
    expect(privateRefs(root)).toEqual(before);
    expect(objectInventory(root).cas.some(row => row.digest === contentDigest(secret))).toBe(false);
  };
  await withMain(root, async main => {
    rmSync(rule);
    try { symlinkSync(join(outside, 'external'), rule, 'file'); }
    catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      symlinkSync(outside, rule, 'junction');
      diagnostic('T-A04', 'file symlink privilege unavailable: tested real external junction');
    }
    await expectDenied(main, 'LinkedRulesTeam', /link|reparse|regular|type/i);
    rmSync(rule);
    mkdirSync(rule);
    await expectDenied(main, 'DirectoryRulesTeam', /directory|regular|type/i);
    rmSync(rule, { recursive: true });
    file(root, '.gitignore', 'unreadable snapshot');
    if (process.platform === 'win32') {
      const kernel = dlopen('kernel32.dll', {
        CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
        CloseHandle: { args: ['u64'], returns: 'bool' },
      });
      try {
        const handle = kernel.symbols.CreateFileW(ptr(Buffer.from(`${rule}\0`, 'utf16le')), 0x80000000, 0, null, 3, 0, null);
        expect(handle).not.toBe(0xffffffffffffffffn);
        try { await expectDenied(main, 'UnreadableRulesTeam', /read|open|sharing|busy|permission|access/i); }
        finally { expect(kernel.symbols.CloseHandle(handle)).toBe(true); }
      } finally { kernel.close(); }
    } else {
      chmodSync(rule, 0);
      try {
        if (process.getuid?.() === 0) diagnostic('T-A04', 'mode-000 read denial not enforceable as root');
        else await expectDenied(main, 'UnreadableRulesTeam', /read|open|permission|access/i);
      } finally { chmodSync(rule, 0o600); }
    }
  });

  const initial = 'initial\r\n!before';
  const replacement = 'replacement\r\n!after';
  const replace = (value: string) => { file(root, 'rule-replacement', value); renameSync(join(root, 'rule-replacement'), rule); };
  const unstableRule = /^(?=.*\.gitignore)(?=.*(?:changed|unstable))/i;
  file(root, '.gitignore', initial);
  let edits = 0;
  const one = () => prepareBaseline(root, { scan(stage) {
    return { onEntry() { if (stage === 'capturing-gitignore' && edits++ === 0) replace(replacement); }, onBytes() {} };
  } });
  try {
    const entry = one().entries.find(row => row.path === '.gitignore');
    expect(entry?.object).toBe(contentDigest(Buffer.from(replacement)));
    expect(entry?.size).toBe(Buffer.byteLength(replacement));
  } catch (error) {
    if (!(error instanceof Error) || !unstableRule.test(error.message)) throw error;
  }
  expect(edits).toBeGreaterThan(0);
  let sequence = 0;
  expect(() => prepareBaseline(root, { scan(stage) {
    return { onEntry() { if (stage === 'capturing-gitignore') replace(`invalidated-${++sequence}`); }, onBytes() {} };
  } })).toThrow(unstableRule);
  expect(sequence).toBeGreaterThan(0);

  file(root, '.gitignore', initial);
  let staged = false;
  const race = await capture(root, 'OverlayRaceTeam', progress => {
    if (progress.stage === 'baseline-staged' && !staged) { staged = true; replace(replacement); }
  }).then(result => ({ result }), error => ({ error: error as Error }));
  expect(staged).toBe(true);
  if ('error' in race) {
    expect(race.error.message).toContain('.gitignore');
    expect(race.error.message).toMatch(/changed|unstable/i);
    expect(team(root, 'OverlayRaceTeam').workspace?.baselineId).toBeUndefined();
  } else expect(race.result.baseline.entries.find(row => row.path === '.gitignore')?.object).toBe(contentDigest(Buffer.from(replacement)));
  await withMain(root, async main => {
    await dispatch(main, [item('StableRulesTeam')], async child => expect(text(mounted(child), '.gitignore')).toBe(replacement))[0]!;
    await stopped(root, 'StableRulesTeam');
  });
  expect(bytes(outside, 'external')).toEqual(secret);
}, timeout);

live('T-A05 storage by source', async () => {
  using fixture = sandbox();
  const huge = contentBytes(2 * 1024 * 1024 + 17, 9137);
  const recognizable = Buffer.from('committed payload anchor: no persistent mirror outside Git');
  recognizable.copy(huge, 8193);
  const tracked = { '.gitignore': 'dist/\nnode_modules/\n', 'empty': '', 'large.bin': huge, 'src/small.txt': 'committed text\n' };
  const sentinels = ['dist/deep/dist.bin', 'node_modules/pkg/dependency.bin', 'local-package/payload.bin']
    .map((path, i) => ({ path, bytes: Buffer.from(`unique untracked source ${i}: 5407aba5316bc48bf4442c3e85a19a7e`) }));
  for (const format of ['loose', 'packed'] as const) {
    const prepared: { head: string; effective: string }[] = [];
    const checkpoints: { stateBytes: number; objectBytes: number; gitRows: number }[] = [];
    for (const extra of [false, true]) {
      const name = `${format}-${extra ? 'with' : 'without'}-artifacts`;
      const root = fixture.folder(name);
      const tmp = fixture.folder(`${name}-temps`);
      repository(root, tracked);
      const head = gitText(root, 'rev-parse', 'HEAD');
      const expected = gitTree(root, head);
      const largeOid = expected.get('large.bin')!.oid;
      const loose = join(root, '.git', 'objects', largeOid.slice(0, 2), largeOid.slice(2));
      if (format === 'packed') git(root, 'gc', '--prune=now');
      expect(existsSync(loose)).toBe(format === 'loose');
      const addArtifacts = (root: string) => {
        for (const sentinel of sentinels) file(root, sentinel.path, Buffer.concat([sentinel.bytes, huge.subarray(0, 512 * 1024)]));
        for (let i = 0; i < 180; i++) file(root, `dist/small/case-${i}.bin`, `not imported ${i}`);
      };
      if (extra) addArtifacts(root);
      const snapshot = (exclude?: string) => ({
        objects: objectInventory(root), project: artifacts(root, exclude ? new Set([exclude]) : undefined),
        temporary: artifacts(tmp, exclude ? new Set([exclude]) : undefined),
      });
      const before = snapshot();
      let afterMount!: ReturnType<typeof snapshot>;
      let afterRead!: ReturnType<typeof snapshot>;
      const forbidden = extra ? ['dist', 'dist/small', 'node_modules', 'local-package', ...sentinels.map(sentinel => sentinel.path)] : [];
      using access = captureAccessTripwire(root, forbidden);
      let accessEvidence: ReturnType<typeof access.finish> | undefined;
      await withEnvironment({ TMP: tmp, TEMP: tmp, TMPDIR: tmp }, async () => {
        await withMain(root, async main => {
          await dispatch(main, [item('StorageTeam')], async child => {
            accessEvidence = access.finish();
            afterMount = snapshot(mounted(child));
            assertMount(mounted(child), expected);
            afterRead = snapshot(mounted(child));
          })[0]!;
          await stopped(root, 'StorageTeam');
        });
      });
      const meter = fixture.folder(`${name}-cold-worker`);
      repository(meter, tracked);
      if (format === 'packed') git(meter, 'gc', '--prune=now');
      if (extra) addArtifacts(meter);
      expect(gitText(meter, 'rev-parse', 'HEAD')).toBe(head);
      using workerAccess = captureAccessTripwire(meter, forbidden);
      const { progress } = await capture(meter, 'MeterTeam');
      const workerEvidence = workerAccess.finish();
      const actualGitBytes = assertCaptureReads(progress, expected);
      const afterClose = snapshot();
      if (extra) for (const sentinel of sentinels) {
        expect(bytes(root, sentinel.path).equals(Buffer.concat([sentinel.bytes, huge.subarray(0, 512 * 1024)]))).toBe(true);
      }
      const baseline = readBaseline(root, 'StorageTeam');
      expect(baseline.entries.filter(row => row.object).map(row => row.path).sort()).toEqual([...expected.keys()].sort());
      prepared.push({ head, effective: baseline.tree });
      const sources = [...new Map([...expected.values()].map(row => [contentDigest(row.bytes), row])).entries()].sort(([a], [b]) => a.localeCompare(b));
      const objectFormat = gitText(root, 'rev-parse', '--show-object-format');
      for (const phase of [afterMount, afterRead, afterClose]) {
        expect(phase.objects.cas).toEqual([]);
        expect(phase.objects.retained).toEqual([]);
        expect(phase.objects.sources.map(({ digest, size, oid, object_format }) => ({ digest, size, oid, object_format })))
          .toEqual(sources.map(([digest, row]) => ({ digest, size: row.bytes.byteLength, oid: row.oid, object_format: objectFormat })));
      }
      expect(afterClose.temporary).toEqual(before.temporary);
      const changed = newlyStored(root, before.project, afterClose.project);
      const needles = [recognizable, ...sentinels.map(sentinel => sentinel.bytes)];
      assertNoSentinel(root, changed, needles);
      expect(changed.filter(row => row.path.includes('/objects/') && !row.path.startsWith('.git/objects/'))).toEqual([]);
      using db = stateDb(root);
      const sqlitePageSize = Number(db.query('PRAGMA page_size').values()[0]![0]);
      const stateBytes = (Number(db.query('PRAGMA page_count').values()[0]![0]) - Number(db.query('PRAGMA freelist_count').values()[0]![0])) * sqlitePageSize;
      const projectGrowth = changed.reduce((sum, entry) => sum + entry.bytes, 0);
      expect(projectGrowth).toBeLessThan(huge.byteLength);
      checkpoints.push({ stateBytes, objectBytes: afterClose.objects.pages!.usedBytes, gitRows: afterClose.objects.sources.length });
      const summary = (snapshot: typeof afterClose) => ({
        objects: snapshot.objects, project: compactArtifacts(snapshot.project), temporary: snapshot.temporary,
      });
      diagnostic('T-A05', { format, extra, baselinePaths: [...expected.keys()], accessEvidence,
        meteredColdWorker: { progress, actualGitBytes, accessEvidence: workerEvidence },
        logicalGitBytes: [...expected.values()].reduce((sum, row) => sum + row.bytes.byteLength, 0),
        before: summary(before), afterMount: summary(afterMount), afterRead: summary(afterRead), afterClose: summary(afterClose), changed });
    }
    expect(prepared[0]).toEqual(prepared[1]);
    expect(checkpoints[0]!.gitRows).toBe(checkpoints[1]!.gitRows);
    expect(checkpoints[0]!.objectBytes).toBe(checkpoints[1]!.objectBytes);
    expect(Math.abs(checkpoints[0]!.stateBytes - checkpoints[1]!.stateBytes)).toBeLessThanOrEqual(64 * 1024);
  }
}, timeout);

const branchSave = (child: Host, opKey: string) =>
  child.execute('handoff', { outcome: 'ready', summary: 'Preserve this branch checkpoint', opKey });

for (const size of [80, 800]) {
  live(`T-A06 shared manifest growth (${size} files)`, async () => {
    using fixture = sandbox();
    const probe = /retained-path-token-[0-9]{4}/g;
    const root = fixture.folder(`manifest-${size}`);
    const stable = Object.fromEntries(Array.from({ length: size }, (_, index) => [
      `sources/shard-${String(Math.floor(index / 20)).padStart(3, '0')}/retained-path-token-${String(index).padStart(4, '0')}-unmodified-source-entry.txt`, 'shared body\n',
    ]));
    const source = { ...stable, 'edit.txt': 'before edit', 'delete.txt': 'before deletion', 'rename.txt': 'before rename' };
    const single = fixture.folder(`manifest-control-${size}`);
    repository(single, source);
    await withMain(single, async main => {
      await dispatch(main, [item('SingleControlTeam')], async child => expect(text(mounted(child), 'edit.txt')).toBe('before edit'))[0]!;
      await stopped(single, 'SingleControlTeam');
    });
    const singleStorage = growth(single, probe);
    repository(root, source);
    const expected = gitTree(root, 'HEAD');
    const touched = [
      { team: 'ParallelOneTeam', expert: 'NoChangeExpert', group: 'Unchanged', operation: 'none', paths: [] },
      { team: 'ParallelTwoTeam', expert: 'EditExpert', group: 'EditWork', operation: 'edit', paths: ['edit.txt'] },
      { team: 'OverlayTeam', expert: 'DeleteExpert', group: 'DeleteWork', operation: 'delete', paths: ['delete.txt'] },
      { team: 'OverlayTeam', expert: 'RenameExpert', group: 'RenameWork', operation: 'rename', paths: ['rename.txt', 'renamed.txt'] },
    ] as const;
    type Change = typeof touched[number];
    const coexisting = [item('ParallelOneTeam'), item('ParallelTwoTeam')];
    let identical!: ReturnType<typeof growth>;
    const rules = Buffer.from('local-only coverage\n');
    await withMain(root, async main => {
      const entered = Promise.withResolvers<void>();
      let count = 0;
      const routes = dispatch(main, coexisting, async child => {
        expect(text(mounted(child), 'edit.txt')).toBe('before edit');
        if (++count === coexisting.length) entered.resolve();
        await entered.promise;
      });
      for (const route of routes) void route.catch(entered.reject);
      const settled = await Promise.allSettled(routes);
      for (const result of settled) if (result.status === 'rejected') throw result.reason;
      await Promise.all(coexisting.map(task => stopped(root, task.name)));
      identical = growth(root, probe);
      expect(identical.manifests).toHaveLength(1);
      expect(identical.bindings).toHaveLength(2);
      expect(identical.bindings.every(binding => binding.manifest === identical.manifests[0]!.id && binding.paths === 0)).toBe(true);
      expect(identical.manifests[0]!.paths).toBeGreaterThanOrEqual(size);
      const initialTree = readBaseline(root, 'ParallelOneTeam').tree;
      const roots = identical.mappings.filter(row => row.revision === initialTree);
      expect(roots).toHaveLength(2);
      expect(roots[0]!.mapping).toBe(roots[1]!.mapping);
      expect(roots[0]!.seal).not.toBe(roots[1]!.seal);
      expect(addedPages({ pages: [] }, identical)).toEqual(addedPages({ pages: [] }, singleStorage));
      expect(identical.versions.unchangedRows).toBe(0);
      expect(singleStorage.versions.unchangedRows).toBe(0);
      expect(identical.cas).toEqual([]);
      diagnostic('T-A06', { size, sharedInitialMapping: roots[0]!.mapping,
        singleTeam: { ...singleStorage.versions, state: singleStorage.stateDb, pages: singleStorage.pages.length },
        concurrentTeams: { ...identical.versions, state: identical.stateDb, pages: identical.pages.length } });

      file(root, '.gitignore', rules);
      await dispatch(main, [item('OverlayTeam')], async child => expect(bytes(mounted(child), '.gitignore')).toEqual(rules))[0]!;
      await stopped(root, 'OverlayTeam');
      const overlay = growth(root, probe);
      expect(overlay.manifests).toEqual(identical.manifests);
      expect(overlay.bindings).toHaveLength(3);
      expect(overlay.bindings.filter(binding => binding.overlay).map(binding => binding.overlay!.object)).toEqual([contentDigest(rules)]);
      expect(overlay.bindings.every(binding => binding.manifest === identical.manifests[0]!.id && binding.paths === 0)).toBe(true);
      const overlayGrowth = addedPages(identical, overlay);
      expect(overlayGrowth.paths).toBeLessThan(size);
      expect(overlay.versions.unchangedRows - identical.versions.unchangedRows).toBe(0);

      for (const name of ['ParallelOneTeam', 'ParallelTwoTeam', 'OverlayTeam']) {
        await dispatch(main, [item(name)], async child => {
          for (const change of touched.filter(operation => operation.team === name)) {
            const before = growth(root, probe);
            expect(await child.execute('group', { action: 'create', name: change.group, memberNames: [change.expert] }))
              .toMatchObject({ state: 'accepted' });
            await dispatch(child, [item(change.expert)], async expert => {
              const cwd = mounted(expert);
              if (change.operation === 'edit') file(cwd, 'edit.txt', 'after edit');
              if (change.operation === 'delete') rmSync(join(cwd, 'delete.txt'));
              if (change.operation === 'rename') renameSync(join(cwd, 'rename.txt'), join(cwd, 'renamed.txt'));
              expect(await branchSave(expert, 'save-growth')).toMatchObject({ state: 'succeeded',
                save: { state: change.operation === 'none' ? 'no_change' : 'saved', paths: [...change.paths] } });
            })[0]!;
            const after = growth(root, probe);
            const delta = addedPages(before, after);
            expect(after.manifests).toEqual(identical.manifests);
            expect(after.versions.unchangedRows).toBe(before.versions.unchangedRows);
            expect(delta.paths).toBeLessThan(size);
            expect(after.cas.filter(row => !before.cas.some(prior => prior.digest === row.digest)).map(row => row.digest))
              .toEqual(change.operation === 'edit' ? [contentDigest(Buffer.from('after edit'))] : []);
            diagnostic('T-A06', { size, operation: change.operation, delta,
              before: { state: before.stateDb, objects: before.objectsDb, version: before.versions, cas: before.cas, gitSources: before.sources },
              after: { state: after.stateDb, objects: after.objectsDb, version: after.versions, cas: after.cas, gitSources: after.sources },
              manifests: after.manifests, bindings: after.bindings });
          }
        })[0]!;
        await stopped(root, name);
      }
      diagnostic('T-A06', { size, overlayGrowth, manifests: overlay.manifests, objectSources: overlay.sources,
        initialVersions: identical.versions, initialState: identical.stateDb, overlayState: overlay.stateDb });
    });

    const withChanges = (change: Change) => {
      const branch = new Map<string, { bytes: Buffer }>(expected);
      if (change.team === 'OverlayTeam') branch.set('.gitignore', { bytes: rules });
      if (change.operation === 'edit') branch.set('edit.txt', { bytes: Buffer.from('after edit') });
      if (change.operation === 'delete') branch.delete('delete.txt');
      if (change.operation === 'rename') { branch.set('renamed.txt', branch.get('rename.txt')!); branch.delete('rename.txt'); }
      return branch;
    };
    await withMain(root, async main => {
      for (const name of ['ParallelOneTeam', 'ParallelTwoTeam', 'OverlayTeam']) {
        await dispatch(main, [item(name)], async child => {
          expect(text(mounted(child), 'edit.txt')).toBe('before edit');
          for (const change of touched.filter(operation => operation.team === name)) {
            await dispatch(child, [item(change.expert)], async expert => assertMount(mounted(expert), withChanges(change)))[0]!;
          }
        })[0]!;
        await stopped(root, name);
      }
    });
  }, timeout);
}

type CrashEvidence = { phase: string; goalId: string; id?: string; ref?: string; oid?: string; replacement?: string; error?: string };
async function interruptCapture(root: string, name: string, phase: string, replacement = ''): Promise<CrashEvidence> {
  const child = Bun.spawn([process.execPath, 'run', join(import.meta.dir, 'fixtures', 'git-baseline-crash.ts'), root, name, phase, replacement],
    { stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(20_000) });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 72) throw new Error(`Capture subprocess exited ${code} at ${phase}: ${stderr}\n${stdout}`);
  const proof = JSON.parse(stdout) as CrashEvidence;
  expect(proof.phase).toBe(phase);
  return proof;
}

async function restartMount(root: string, name: string, paths: string[]) {
  const child = Bun.spawn([process.execPath, 'run', join(import.meta.dir, 'fixtures', 'git-baseline-restart.ts'), root, name, ...paths],
    { stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(30_000) });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`Mount restart exited ${code} for ${name}: ${stderr}\n${stdout}`);
  return JSON.parse(stdout) as { contents: string[]; baseline: unknown; teamId: string; head: string };
}

function captureRows(root: string, goal: string) {
  using db = stateDb(root);
  return {
    staged: db.query('SELECT id FROM workspace_baseline_captures WHERE goal_id=?').values(goal),
    protection: db.query('SELECT id, phase FROM workspace_git_protections WHERE goal_id=?').values(goal),
    accepted: db.query('SELECT goal_id FROM workspace_baselines WHERE goal_id=?').values(goal),
  };
}

live('T-A11 retained commit lifecycle', async () => {
  using fixture = sandbox();
  const root = fixture.folder('retained');
  const retired = Buffer.from('blob from the retired commit, never read through a mount before GC\n');
  repository(root, { 'first.txt': 'original greeting', 'late.txt': retired });
  const original = gitText(root, 'rev-parse', 'HEAD');
  const oid = gitTree(root, original).get('late.txt')!.oid;
  await withMain(root, async main => {
    await Promise.all(dispatch(main, [item('DiscardTeam'), item('RetainedTeam')], async child => {
      expect(text(mounted(child), 'first.txt')).toBe('original greeting');
    }));
    await Promise.all([stopped(root, 'DiscardTeam'), stopped(root, 'RetainedTeam')]);
  });
  const pins = privateRefs(root);
  expect([...pins.values()]).toEqual([original, original]);
  git(root, 'switch', '-q', '--orphan', 'replacement');
  file(root, 'first.txt', 'replacement greeting');
  file(root, 'late.txt', 'wrong bytes from the real filesystem');
  git(root, 'add', 'first.txt', 'late.txt');
  const replacement = commit(root);
  git(root, 'branch', '-D', 'fixture');
  git(root, 'reflog', 'expire', '--all', '--expire=now', '--expire-unreachable=now');
  git(root, 'gc', '--prune=now');
  expect(gitStatus(root, 'cat-file', '-e', original)).toBe(0);
  expect(existsSync(join(root, '.git', 'objects', oid.slice(0, 2), oid.slice(2)))).toBe(false);
  const retained = await restartMount(root, 'RetainedTeam', ['late.txt']);
  expect(retained).toMatchObject({ contents: [retired.toString('base64')], baseline: { head: original },
    teamId: team(root, 'RetainedTeam').workspace!.goalId });

  const discardedId = team(root, 'DiscardTeam').workspace!.goalId;
  const survivingProtection = team(root, 'RetainedTeam').workspace!.gitProtection;
  const survivingRef = [...pins.keys()].find(ref => ref.endsWith(`/${survivingProtection}`));
  expect(survivingRef).toBeDefined();
  const preview = previewWorkspaceCleanup(root, { id: discardedId });
  expect(preview.approvals.has(discardedId)).toBe(true);
  expect(removeWorkspaces(preview, new Set([discardedId]), new Set([discardedId]))).toMatchObject([{ id: discardedId, state: 'removed' }]);
  expect(reclaimWorkspaceCheckpoints(root).pending).toEqual([]);
  expect([...privateRefs(root)]).toEqual([[survivingRef!, original]]);
  git(root, 'gc', '--prune=now');
  await withMain(root, async main => {
    await dispatch(main, [item('RetainedTeam')], async child => expect(bytes(mounted(child), 'late.txt')).toEqual(retired))[0]!;
    await stopped(root, 'RetainedTeam');
  });
  expect(gitText(root, 'rev-parse', 'HEAD')).toBe(replacement);

  for (const phase of ['before-pin', 'after-pin', 'revoke', 'replace-pin']) {
    const isolated = fixture.folder(phase);
    repository(isolated, { 'kept.txt': 'prior content' });
    const target = gitText(isolated, 'rev-parse', 'HEAD');
    git(isolated, 'switch', '-qc', 'other');
    file(isolated, 'kept.txt', 'replacement content');
    git(isolated, 'add', 'kept.txt');
    const other = commit(isolated);
    git(isolated, 'switch', '-q', 'fixture');
    const crash = await interruptCapture(isolated, 'InterruptedTeam', phase, other);
    expect(crash.oid === undefined || crash.oid === target).toBe(true);
    const abandoned = captureRows(isolated, crash.goalId);
    expect(abandoned.accepted).toEqual([]);
    if (phase === 'before-pin') {
      if (!crash.id) throw new Error('The subprocess did not identify the durable protection intent.');
      expect(abandoned.staged).toEqual([[crash.id]]);
      expect(abandoned.protection).toEqual([[crash.id, 'pending']]);
      expect(privateRefs(isolated).size).toBe(0);
    } else if (phase === 'after-pin' || phase === 'replace-pin') {
      expect(privateRefs(isolated).get(crash.ref!)).toBe(phase === 'replace-pin' ? other : target);
    } else expect(crash.error ?? '').toMatch(/authorization|reservation|lease|coordinator/i);

    const originalTeam = openWorkspaceStore(isolated, crash.goalId);
    try {
      const recovery = await reconcileWorkspace(originalTeam).catch(error => {
        if (phase !== 'replace-pin' || !(error instanceof Error)) throw error;
        expect(error.message).toMatch(/protect|reference|ref|changed/i);
        return { state: 'reported_replacement', message: error.message };
      });
      diagnostic('T-A11', { crash, abandoned, recovery });
      expect(originalTeam.view().workspace?.baselineId).toBeUndefined();
      expect(captureRows(isolated, crash.goalId).accepted).toEqual([]);
      if (phase === 'replace-pin') {
        expect(privateRefs(isolated).get(crash.ref!)).toBe(other);
      } else {
        expect(recovery).toMatchObject({ state: 'rotated' });
        expect(privateRefs(isolated).size).toBe(0);
        expect(captureRows(isolated, crash.goalId).staged).toEqual([]);
        expect(captureRows(isolated, crash.goalId).protection).toEqual([]);
      }
    } finally { originalTeam.close(); }
    if (phase === 'before-pin') {
      await withMain(isolated, async main => {
        await dispatch(main, [item('InterruptedTeam')], async child => expect(text(mounted(child), 'kept.txt')).toBe('prior content'))[0]!;
        expect((await stopped(isolated, 'InterruptedTeam')).goalId).toBe(crash.goalId);
      });
      expect(captureRows(isolated, crash.goalId).accepted).toEqual([[crash.goalId]]);
    }
  }

  const canceled = fixture.folder('cancel');
  repository(canceled, { 'cancel.txt': 'cancel before acceptance' });
  const abort = new AbortController();
  let sawPin = false;
  const cancellation = await rejectedOperation(capture(canceled, 'CanceledTeam', progress => {
    if (progress.stage === 'baseline-protected') {
      sawPin = privateRefs(canceled).size === 1;
      abort.abort(new Error('fixture canceled baseline preparation'));
    }
  }, abort.signal));
  expect(sawPin).toBe(true);
  expect(cancellation.message).toContain('fixture canceled baseline preparation');
  expect(privateRefs(canceled).size).toBe(0);
  expect(team(canceled, 'CanceledTeam').workspace?.baselineId).toBeUndefined();

  for (const damage of ['removed', 'corrupt'] as const) {
    const damaged = fixture.folder(damage);
    repository(damaged, { 'required.txt': 'correct source bytes, unavailable after damage' });
    const original = gitTree(damaged, 'HEAD').get('required.txt')!;
    await withMain(damaged, async main => {
      await dispatch(main, [item('DamagedTeam')], async child => expect(statSync(join(mounted(child), 'required.txt')).size).toBe(original.bytes.length))[0]!;
      await stopped(damaged, 'DamagedTeam');
    });
    const loose = join(damaged, '.git', 'objects', original.oid.slice(0, 2), original.oid.slice(2));
    expect(existsSync(loose)).toBe(true);
    rmSync(loose);
    if (damage === 'corrupt') file(damaged, `.git/objects/${original.oid.slice(0, 2)}/${original.oid.slice(2)}`, 'not a compressed Git blob');
    file(damaged, 'required.txt', 'same-name real worktree decoy');
    expect(() => readContent(damaged, contentDigest(original.bytes), original.bytes.length)).toThrow(/Git.*(?:blob|source|object|batch)|(?:blob|source|object).*Git/i);
    let entered = false;
    await withMain(damaged, async main => {
      const failure = await rejectedOperation(dispatch(main, [item('DamagedTeam')], async child => {
        entered = true;
        bytes(mounted(child), 'required.txt');
      })[0]!);
      expect(failure.message).toMatch(entered ? /EIO|I\/O|ENOENT|read|source/i : /Git|blob|source|object/i);
      diagnostic('T-A11', { damage, entered, diagnostic: failure.message });
    });
    expect(text(damaged, 'required.txt')).toBe('same-name real worktree decoy');
    expect(objectInventory(damaged).cas).toEqual([]);
  }
}, timeout);

live('T-A12 legacy and mounted isolation', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { 'base.txt': 'initial commit', 'shipped.txt': 'original delivery base' });
  file(root, 'base.txt', 'legacy working-tree input');
  file(root, 'local-only.txt', 'legacy-only file');
  const legacy = writeLegacyLifecycle(root, 'LegacyTeam');
  const receipt = () => {
    using db = stateDb(root);
    return readTeamDelivery(db, legacy.id, 'historical-delivery');
  };
  const previous = receipt();
  const legacyHead = legacy.head;
  expect(previous).toMatchObject({ id: legacy.receiptId, revision: legacyHead, state: 'delivered', written: ['shipped.txt'], opKey: 'historical-delivery' });
  expect(legacyHead).not.toBe(legacy.baseline.tree);
  {
    using db = stateDb(root);
    expect(revisionEntry(db, legacy.baseline, legacyHead, 'saved-draft.txt', legacy.id)?.object)
      .toBe(contentDigest(Buffer.from(legacy.saved['saved-draft.txt'])));
    expect(revisionEntry(db, legacy.baseline, legacyHead, 'checkpoint-only.txt', legacy.id)).toBeUndefined();
  }
  expect(team(root, 'LegacyTeam').groups?.find(group => group.kind === 'main')?.checkpointId).toBe(legacy.checkpoint.id);
  file(root, 'base.txt', 'new local commit');
  git(root, 'add', 'base.txt');
  const head = commit(root);
  const realShipped = 'operator edit after historical delivery';
  file(root, 'shipped.txt', realShipped);
  let warned: string | undefined;
  let released: string | undefined;
  const notify = (message: string, kind: string) => {
    if (kind === 'warning' && /VIEWS_BUSY/.test(message)) warned = message;
    if (kind === 'info' && /workspace unmounted/.test(message)) released = message;
  };
  const handle = { fd: -1, cwd: '' };
  try {
    await withMain(root, async main => {
      await dispatch(main, [item('LegacyTeam')], async child => {
        const cwd = mounted(child);
        expect(text(cwd, 'base.txt')).toBe('legacy working-tree input');
        expect(text(cwd, 'local-only.txt')).toBe('legacy-only file');
        for (const [path, expected] of Object.entries({ ...legacy.saved, ...legacy.unsaved })) expect(text(cwd, path)).toBe(expected);
        expect(team(root, 'LegacyTeam').workspace!.head).toBe(legacyHead);
        expect(receipt()).toEqual(previous);
        expect(await child.execute('project', { action: 'deliver', paths: ['shipped.txt'], opKey: 'historical-delivery' }))
          .toMatchObject({ id: legacy.receiptId, revision: legacyHead, written: ['shipped.txt'], state: 'delivered' });
        expect(text(root, 'shipped.txt')).toBe(realShipped);
        expect(readBaseline(root, 'LegacyTeam').gitBaseline).toBeUndefined();
      })[0]!;
      await stopped(root, 'LegacyTeam');
      try {
        const run = dispatch(main, [item('IsolatedTeam')], async child => {
          const cwd = mounted(child);
          assertMount(cwd, gitTree(root, head));
          expect(readBaseline(root, 'IsolatedTeam').gitBaseline).toMatchObject({ version: 1 });
          for (const [name, memberNames] of [['Collaborating', ['WriterExpert', 'PeerExpert']], ['Independent', ['ObserverExpert']]] as const) {
            expect(await child.execute('group', { action: 'create', name, memberNames: [...memberNames] })).toMatchObject({ state: 'accepted' });
          }
          await dispatch(child, [item('WriterExpert')], async writer => {
            file(mounted(writer), 'base.txt', 'same group sees live bytes');
            await Promise.all(dispatch(child, [item('PeerExpert'), item('ObserverExpert')], async (other, i) => {
              if (i === 0) expect(mounted(other)).toBe(mounted(writer));
              else expect(mounted(other)).not.toBe(mounted(writer));
              expect(text(mounted(other), 'base.txt')).toBe(i === 0 ? 'same group sees live bytes' : 'new local commit');
            }));
            expect(text(cwd, 'base.txt')).toBe('new local commit');
            expect(await branchSave(writer, 'confirmed-isolated')).toMatchObject({ state: 'succeeded', save: { state: 'saved', paths: ['base.txt'] } });
          })[0]!;
          file(cwd, 'confirmed.txt', 'rollback target is the last confirmed checkpoint');
          expect(await child.execute('project', { action: 'save', opKey: 'confirmed-before-busy' }))
            .toMatchObject({ state: 'saved', paths: ['confirmed.txt'] });
          handle.cwd = cwd;
          handle.fd = openSync(join(cwd, 'confirmed.txt'), 'r+');
        })[0]!;
        expect((await rejectedOperation(run)).message).toMatch(/open handles|active mappings|writable handles/i);
        expect(await until('The original Main did not report VIEWS_BUSY.', () => warned)).toContain('confirmed.txt');
        expect(team(root, 'IsolatedTeam').workspace?.provider?.state).toBe('mounted');
        expect(text(handle.cwd, 'confirmed.txt')).toBe('rollback target is the last confirmed checkpoint');
        closeSync(handle.fd);
        handle.fd = -1;
        expect(await until('The original Main did not report automatic unmount.', () => released)).toContain('IsolatedTeam');
        await stopped(root, 'IsolatedTeam');
        expect(existsSync(handle.cwd)).toBe(false);
      } finally {
        if (handle.fd !== -1) { closeSync(handle.fd); handle.fd = -1; }
      }
    }, notify);
  } catch (error) {
    console.error('T-A12 historical or isolated mount failed:', error);
    throw error;
  } finally {
    if (handle.fd !== -1) closeSync(handle.fd);
  }

  await withMain(root, async main => {
    await dispatch(main, [item('IsolatedTeam')], async child => {
      const cwd = mounted(child);
      expect(mountedFiles(cwd)).toEqual(['base.txt', 'confirmed.txt', 'shipped.txt']);
      expect(text(cwd, 'base.txt')).toBe('new local commit');
      expect(text(cwd, 'confirmed.txt')).toBe('rollback target is the last confirmed checkpoint');
      await Promise.all(dispatch(child, [item('WriterExpert'), item('ObserverExpert')], async (expert, i) => {
        expect(text(mounted(expert), 'base.txt')).toBe(i === 0 ? 'same group sees live bytes' : 'new local commit');
      }));
    })[0]!;
    await stopped(root, 'IsolatedTeam');
    await dispatch(main, [item('LegacyTeam')], async child => {
      expect(text(mounted(child), 'local-only.txt')).toBe('legacy-only file');
      for (const [path, expected] of Object.entries({ ...legacy.saved, ...legacy.unsaved })) expect(text(mounted(child), path)).toBe(expected);
      expect(receipt()).toEqual(previous);
      expect(team(root, 'LegacyTeam').workspace!.head).toBe(legacyHead);
    })[0]!;
    await stopped(root, 'LegacyTeam');
  });
  expect(await restartMount(root, 'LegacyTeam', ['local-only.txt', 'saved-draft.txt', 'checkpoint-only.txt'])).toMatchObject({
    teamId: legacy.id, head: legacyHead,
    contents: ['legacy-only file', legacy.saved['saved-draft.txt'], legacy.unsaved['checkpoint-only.txt']].map(value => Buffer.from(value).toString('base64')),
  });
  expect(receipt()).toEqual(previous);
  expect(existsSync(join(root, 'confirmed.txt'))).toBe(false);
  expect(existsSync(join(root, 'saved-draft.txt'))).toBe(false);
  expect(existsSync(join(root, 'checkpoint-only.txt'))).toBe(false);
  expect(text(root, 'shipped.txt')).toBe(realShipped);
  expect(gitText(root, 'rev-parse', 'HEAD')).toBe(head);
  diagnostic('T-A12', { legacyHead, legacyReceipt: previous, cleanup: await stopped(root, 'IsolatedTeam') });
}, timeout);
