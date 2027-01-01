import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Process } from '@oh-my-pi/pi-natives';
import { processIdentity, processOwnerState } from '../../src/storage/process-identity.ts';
import type { WorkspaceStatus } from '../../src/workspace/workspace.ts';
import { call } from '../p0-driver.ts';
import { arrived, board, content, native, object, project, rows, run, savedBoard, string } from '../p1-live-driver.ts';
import type { InstalledPackage, PackageProof } from '../team-acceptance-install.ts';
import { fileHandoff, reportHandoff } from '../team-installed-scenario.ts';
import { alpha, alternate, bash, beta, experts, joinNativeTasks, mainScript, markedJson, peer, startExperts, team, VfsOmp,
  wireEdit, wireRead, wireWrite, work } from './vfs-omp.ts';
import { ancestry, decoyFile, deliveryPath, faultMarker, healthyFile, ignoredFile, markerPath, sources, sourceFile, unreadableFile } from './vfs-tools-sources.ts';
import { languageAndInstall } from './vfs-tools-language.ts';

type CaseId = 'T-A07' | 'T-A08' | 'T-A09';
type ScenarioOptions = { out: string; install: InstalledPackage; proof: PackageProof };
const token = { [alpha]: 'OMP_VFS_ALPHA', [beta]: 'OMP_VFS_BETA' };
const body = (marker: string) => `mark("${marker}");\nconst untouched = 'mark("original")';\n`;

function searchPaths(text: string, kind: 'glob' | 'matches') {
  assert.doesNotMatch(text, /\b(incomplete|timed out|truncated|result limit reached|no matches found)\b/i);
  // Native search renders a compact directory tree: "# scan/", then file
  // headings ("## selected.ts#tag") or plain glob entry lines.
  const directories: string[] = [];
  const files: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd().replaceAll('\\', '/');
    if (!line) continue;
    const heading = /^(#+) (.+)$/.exec(line);
    if (heading) {
      const depth = heading[1]!.length - 1;
      const entry = heading[2]!;
      assert(depth <= directories.length, `Unexpected directory depth: ${line}`);
      directories.length = depth;
      if (entry.endsWith('/')) directories.push(entry.slice(0, -1));
      else {
        assert.equal(kind, 'matches', `Unexpected non-directory glob heading: ${line}`);
        files.push([...directories, entry.replace(/#[\w-]+$/, '')].join('/'));
      }
    } else if (kind === 'glob') {
      files.push([...directories, line].join('/'));
    }
  }
  return files.sort();
}

function* fileSuite(marker: string, stage: string) {
  // Keep the tool's walk at the worktree root, where the ignore file lives.
  const path = '**/scan/**/*.ts';
  const glob = (gitignore?: false) => call('glob', { path, ...(gitignore === false && { gitignore }) }, `${stage}-glob-${gitignore ?? 'default'}`);
  const grep = (gitignore?: false) => call('grep', { path, pattern: 'OMP_VFS_[A-Z]+', ...(gitignore === false && { gitignore }) }, `${stage}-grep-${gitignore ?? 'default'}`);
  assert.deepEqual(searchPaths(content(yield glob()), 'glob'), [decoyFile, sourceFile]);
  assert.deepEqual(searchPaths(content(yield glob(false)), 'glob'), [decoyFile, ignoredFile, sourceFile]);
  const normal = content(yield grep());
  const all = content(yield grep(false));
  assert.deepEqual(searchPaths(normal, 'matches'), [sourceFile]);
  assert.deepEqual(searchPaths(all, 'matches'), [ignoredFile, sourceFile]);
  for (const output of [normal, all]) assert.deepEqual([...new Set(output.match(/OMP_VFS_[A-Z]+/g))], [marker]);
  const ignored = yield* native(wireRead(ignoredFile, `${stage}-read-ignored`));
  assert.match(ignored, new RegExp(`\\b${marker}\\b`));
  const found = content(yield call('ast_grep', { path: 'scan', lang: 'typescript', pat: `mark("${marker}")` }, `${stage}-ast-find`));
  assert.deepEqual(searchPaths(found, 'matches'), [sourceFile]);
}

async function nativeFiles(h: VfsOmp, install: InstalledPackage, onFault: (status: WorkspaceStatus) => void) {
  const control = new VfsOmp(h.evidence.dir, install, 'ordinary-search');
  control.fixture.plain = true;
  try {
    control.seed(sources);
    control.commitSeed();
    await control.run({
      async *Main() {
        yield* control.route('Main');
        yield* native(wireWrite(sourceFile, body(token[alpha]), 'ordinary-visible-write'));
        yield* native(wireWrite(ignoredFile, `${token[alpha]}\n`, 'ordinary-ignored-write'));
        yield* fileSuite(token[alpha], 'ordinary-root');
      },
    }, 55_000);
    h.evidence.note('ordinary-native-search-control', { evidence: relative(h.evidence.dir, control.evidence.dir) });
  } finally { await control.dispose(); }
  const f = h.fixture;
  const id = f.git('rev-parse', `HEAD:${unreadableFile}`).trim();
  assert.match(id, /^[a-f0-9]{40,64}$/);
  const objectPath = join(f.cwd, '.git', 'objects', id.slice(0, 2), id.slice(2));
  assert(existsSync(objectPath), `Missing controlled loose Git source ${id}`);
  const hiddenObject = join(f.dir, 'read-fault-object');
  let faultStaged = false;
  let pressureBytes = 0;
  let alphaDigest = '';
  let alphaCwd: string, betaCwd: string;
  const quantum = 256 * 1024;
  try {
    await h.run({
      Main: () => mainScript(h),
      async *VfsTeam() {
        yield* h.route(team);
        const { stats } = await h.observe('before-tools-pressure');
        const budget = stats.privateResidentBudgetBytes;
        assert(Number.isSafeInteger(budget) && budget > 0 && budget <= 512 * 1024 * 1024, `Unexpected measured mounted budget: ${budget}`);
        pressureBytes = (Math.ceil(budget / quantum / 2) + 8) * quantum;
        assert(pressureBytes * 2 > budget);
        const spawned = yield* startExperts();
        yield* joinNativeTasks(h, spawned, experts, 'join-native-experts');
      },
      async *AlphaExpert() {
        alphaCwd = string((yield* h.route(alpha)).cwd);
        await Promise.all([arrived(h.driver, `${peer}-directory`), arrived(h.driver, `${beta}-directory`)]);
        yield* native(wireRead(sourceFile, 'alpha-basis'));
        yield* native(wireEdit(sourceFile, 'mark("original");', `mark("${token[alpha]}");`, 'alpha-edit'));
        yield* native(wireWrite(ignoredFile, `${token[alpha]}\n`, 'alpha-hidden-write'));
        yield* fileSuite(token[alpha], 'alpha-before');
        const preview = yield* native(call('ast_edit', { paths: [sourceFile, decoyFile],
          ops: [{ pat: `mark("${token[alpha]}")`, out: `mark("${token[alpha]}").valueOf()` }] }, 'alpha-ast-edit'));
        assert.match(preview, /selected\.ts/);
        yield* native(call('resolve', { reason: 'Apply only the structurally matched call in the disposable branch.' }, 'alpha-ast-resolve'));
        assert.equal(readFileSync(join(alphaCwd, sourceFile), 'utf8'), body(token[alpha]).replace(');', ').valueOf();'));
        assert.equal(readFileSync(join(alphaCwd, decoyFile), 'utf8'), sources[decoyFile]);
        await arrived(h.driver, 'beta-before-ast-find');
        const written = markedJson(yield* native(bash(`node vfs-probe.cjs pressure ${pressureBytes} alpha`, 'alpha-pressure', 65)), 'VFS_PRESSURE ');
        assert.equal(written.size, pressureBytes);
        alphaDigest = string(written.sha256);
        await h.driver.until('both pressure streams completed', () => alphaDigest && h.driver.get('beta-pressure'), 95_000);
        const peak = await h.observe('after-tools-spill', work, [sourceFile, ignoredFile]);
        assert(peak.stats.temporaryFileHighWaterBytes > 0 && peak.stats.temporaryWriteBytes > 0,
          'Pressure did not cause measured temporary spill');
        yield* fileSuite(token[alpha], 'alpha-after');
        const reread = markedJson(yield* native(bash(`node vfs-probe.cjs pressure-read ${pressureBytes} alpha`, 'alpha-pressure-reread', 65)), 'VFS_PRESSURE ');
        assert.equal(reread.sha256, alphaDigest);
        assert.equal(reread.size, pressureBytes);
        await h.driver.until('both mounted pressure readbacks completed', () => h.driver.get('beta-pressure-reread'), 80_000);
        const later = await h.observe('after-tools-readback', work, [sourceFile, ignoredFile]);
        assert.deepEqual(later.files, peak.files, 'Readback changed logical file identity or revision');
        assert(later.stats.temporaryReadBytes > peak.stats.temporaryReadBytes,
          'No genuine provider read from spilled bytes was observed');
        yield* run(reportHandoff('alpha-files-complete', 'File and AST observations recorded.'));
      },
      async *PeerExpert() {
        const cwd = string((yield* h.route(peer)).cwd);
        const writer = markedJson((await arrived(h.driver, `${alpha}-directory`)).text, 'VFS_ROOT ');
        assert.equal(relative(cwd, string(writer.cwd)), '', 'Same-group experts did not share the actual directory');
        await arrived(h.driver, 'alpha-ast-resolve');
        assert.match(yield* native(wireRead(sourceFile, 'peer-sees-alpha')), /OMP_VFS_ALPHA.*valueOf/);
        const control = yield* native(call('grep', { path: healthyFile, pattern: faultMarker }, 'fault-positive-control'));
        assert.match(control, /healthy known match/);
        yield* run(reportHandoff('peer-files-complete', 'Same-group file reads and healthy search recorded.'));
      },
      async *BetaExpert() {
        betaCwd = string((yield* h.route(beta)).cwd);
        const writer = markedJson((await arrived(h.driver, `${alpha}-directory`)).text, 'VFS_ROOT ');
        assert.notEqual(relative(betaCwd, string(writer.cwd)), '', 'Different groups entered the same native directory');
        yield* native(wireWrite(sourceFile, body(token[beta]), 'beta-write'));
        yield* native(wireWrite(ignoredFile, `${token[beta]}\n`, 'beta-hidden-write'));
        yield* fileSuite(token[beta], 'beta-before');
        await arrived(h.driver, 'alpha-ast-resolve');
        const written = markedJson(yield* native(bash(`node vfs-probe.cjs pressure ${pressureBytes} beta`, 'beta-pressure', 65)), 'VFS_PRESSURE ');
        assert.equal(written.size, pressureBytes);
        await arrived(h.driver, 'alpha-after-ast-find');
        yield* fileSuite(token[beta], 'beta-after');
        const reread = markedJson(yield* native(bash(`node vfs-probe.cjs pressure-read ${pressureBytes} beta`, 'beta-pressure-reread', 65)), 'VFS_PRESSURE ');
        assert.equal(reread.sha256, written.sha256);
        assert.notEqual(reread.sha256, alphaDigest);
        await arrived(h.driver, 'fault-positive-control');
        // Do not read the target blob before withdrawing its source.
        const before = await h.observe('before-cold-read-fault', alternate, [unreadableFile]);
        assert(before.files?.[0]);
        assert.equal(before.status.views[alternate]?.ioFault, undefined, 'The faulted branch was unhealthy before injection');
        renameSync(objectPath, hiddenObject);
        faultStaged = true;
        try {
          const search = yield call('grep', { path: unreadableFile, pattern: faultMarker }, 'cold-unreadable-grep');
          const afterSearch = await h.observe('after-cold-grep-before-read', alternate);
          const read = yield wireRead(unreadableFile, 'cold-unreadable-read');
          await h.observe('after-cold-read-fault', alternate);
          const failure = afterSearch.status.views[alternate]?.ioFault;
          assert(failure && failure.operation === 'read' && failure.fileId === before.files[0].fileId && failure.status !== 0,
            'Cold search did not encounter the injected I/O fault in the intended file');
          onFault(afterSearch.status);
          const diagnostic = /(?:I\/O|input\/output|cannot read|read failed|EIO|EUNKNOWN|ENOENT|ESTALE)/i;
          const qualified = /WORKSPACE_IO_FAULT:[^\n]*incomplete/i.test(search.text);
          const nativeFailure = diagnostic.test(search.text) && !/^\s*No matches found\s*$/im.test(search.text);
          assert(search.error === true && (qualified || nativeFailure), `Native grep misreported the fault: ${search.text}`);
          assert(read.error === true || diagnostic.test(read.text), `Native read misreported the fault: ${read.text}`);
          assert(!search.text.includes(`${faultMarker} unreadable known match`));
          assert(!read.text.includes(`${faultMarker} unreadable known match`));
        } finally {
          renameSync(hiddenObject, objectPath);
          faultStaged = false;
        }
        yield* run(reportHandoff('beta-files-complete', 'Branch searches and fault response recorded.'));
      },
    }, 240_000);
  } finally { if (faultStaged) renameSync(hiddenObject, objectPath); }
  assert.equal(readFileSync(join(f.cwd, sourceFile), 'utf8'), sources[sourceFile]);
  assert(!existsSync(join(f.cwd, ignoredFile)));
}

async function nativeDispatch(h: VfsOmp) {
  const f = h.fixture;
  const initial = f.gitState('before native dispatch');
  const canWrite = Promise.withResolvers<void>(), canClose = Promise.withResolvers<void>();
  const receivedWrite = Promise.withResolvers<number>(), receivedClose = Promise.withResolvers<number>(), acknowledged = Promise.withResolvers<number>();
  const log = `'${join(f.dir, 'native-writer.log').replaceAll('\\', '/').replaceAll("'", "'\\''")}'`;
  const output = 'post-tool-return\n';
  const op = 'native-writer-save';
  let actualAlpha: string;
  let attemptId = '';
  try {
    await h.run({
      Main: () => mainScript(h, async function* () {
        await arrived(h.driver, 'native-writer-deliver');
        const delivered = yield* run(board('main-observes-delivery', { action: 'delivery', teamName: team, key: 'native-writer-deliver' }));
        assert.equal(delivered.state, 'delivered');
        assert.deepEqual(delivered.accepted, [deliveryPath]);
        assert.match(yield* native(wireRead(deliveryPath, 'main-delivered-bytes')), /post-tool-return/);
      }),
      async *VfsTeam() {
        yield* h.route(team);
        const spawned = yield* startExperts();
        await arrived(h.driver, 'native-writer-submit');
        assert.equal(readFileSync(join(f.cwd, deliveryPath), 'utf8'), ancestry, 'Submit wrote real bytes before delivery');
        assert.match(yield* native(wireRead(deliveryPath, 'coordinator-after-merge')), /post-tool-return/);
        const receipt = yield* run(board('coordinator-writer-receipt', { action: 'receipt', attemptId, key: 'native-writer-submit' }));
        assert.equal(object(receipt.receipt).state, 'succeeded');
        const delivered = yield* run(project('deliver', { paths: [deliveryPath], opKey: 'native-writer-deliver' }, 'native-writer-deliver'));
        assert.equal(delivered.state, 'delivered');
        assert.deepEqual(delivered.written, [deliveryPath]);
        assert.deepEqual(delivered.conflicts, []);
        yield* joinNativeTasks(h, spawned, experts, 'join-native-experts');
      },
      async *AlphaExpert() {
        actualAlpha = string((yield* h.route(alpha)).cwd);
        attemptId = string(object(rows(savedBoard(f).executions).find(row => row.name === alpha)?.active).attemptId);
        yield* native(wireWrite(markerPath, 'alpha\n', 'alpha-dispatch-marker'));
        const result = markedJson(yield* native(bash('node vfs-probe.cjs worker', 'alpha-worker')), 'VFS_WORKER ');
        const child = object(result.child), worker = object(result.worker);
        assert.equal(relative(actualAlpha, string(child.cwd)), '');
        assert.equal(relative(actualAlpha, string(worker.cwd)), '');
        assert.equal(worker.pid, child.pid);
        assert(Number(worker.threadId) > 0);
        assert.equal(worker.marker, 'alpha\n');
        yield* evalReads(actualAlpha, 'alpha');
        const address = new URL('/hold', h.driver.server.url).href;
        // A real shell starts a child process in the mounted directory. It
        // returns before the child can reach the write or close gates.
        const started = markedJson(yield* native(bash(`node vfs-probe.cjs background ${address} ${log}`, 'native-writer-started')),
          'VFS_WRITER_STARTED ');
        assert.equal(relative(actualAlpha, string(started.cwd)), '');
        const pid = await receivedWrite.promise;
        assert.equal(started.writerPid, pid, 'The post-return writer is not the child launched by native Bash');
        const writerIdentity = processIdentity(pid);
        const active = await h.observe('writer-at-tool-return', work, [deliveryPath]);
        assert(Number(active.status.views[work]?.writableHandles) > 0);
        assert.match(yield* native(wireRead(deliveryPath, 'before-writer-released')), /vfs-original/);
        const attempt = yield* run({ ...fileHandoff(op, 'ready', [deliveryPath]), label: 'native-writer-busy' });
        assert.equal(attempt.state, 'pending');
        assert.equal(attempt.code, 'WRITERS_PENDING');
        canWrite.resolve();
        assert.equal(await receivedClose.promise, pid);
        const changed = await h.observe('writer-after-tool-return', work, [deliveryPath]);
        assert(Number(changed.status.views[work]?.writableHandles) > 0);
        assert.notDeepEqual(changed.files, active.files, 'Writer left no post-tool-return file revision');
        assert.match(yield* native(wireRead(deliveryPath, 'writer-post-return-read')), /post-tool-return/);
        canClose.resolve();
        assert.equal(await acknowledged.promise, pid);
        const until = performance.now() + 8_000;
        for (;;) {
          const released = await h.observe('writer-drain', work);
          if (released.status.views[work]?.writableHandles === 0) break;
          assert(performance.now() < until, 'Provider did not release the verified writer');
          await Bun.sleep(30);
        }
        const writer = Process.fromPid(pid);
        if (writer && processOwnerState(pid, writerIdentity) === 'active') await writer.waitForExit({ timeoutMs: 8_000 });
        assert.equal(processOwnerState(pid, writerIdentity), 'stopped', 'Background writer did not exit after releasing its handle');
        const writerLog = yield* native(bash(`node vfs-probe.cjs writer-log ${log}`, 'native-writer-terminal-log'));
        const reported = markedJson(writerLog, 'VFS_WRITER_READY ');
        assert.equal(reported.pid, pid, 'Writer log does not belong to the process that held the write handle');
        assert.equal(relative(actualAlpha, string(reported.cwd)), '');
        assert.match(writerLog, /VFS_WRITER_DONE/);
        const saved = yield* run(fileHandoff(op, 'ready', [deliveryPath]));
        assert.equal(saved.state, 'succeeded');
        assert.equal(saved.disposition, 'saved');
        const submitted = yield* run(fileHandoff('native-writer-submit', 'submit', []));
        assert.equal(submitted.state, 'succeeded');
        assert.equal(submitted.disposition, 'merged');
        assert.deepEqual(submitted.paths, [deliveryPath]);
      },
      async *PeerExpert() {
        const cwd = string((yield* h.route(peer)).cwd);
        await arrived(h.driver, 'alpha-dispatch-marker');
        assert.equal(relative(actualAlpha, cwd), '');
        yield* evalReads(cwd, 'alpha', 'peer');
        await arrived(h.driver, 'writer-post-return-read');
        assert.match(yield* native(wireRead(deliveryPath, 'peer-native-background-bytes')), /post-tool-return/);
        yield* run(reportHandoff('peer-native-cwd', 'Observed the same branch and post-return writer bytes.'));
      },
      async *BetaExpert() {
        const path = string((yield* h.route(beta)).cwd);
        await arrived(h.driver, 'alpha-dispatch-marker');
        assert.notEqual(relative(actualAlpha, path), '', 'Unrelated expert joined the same branch');
        yield* native(wireWrite(markerPath, 'beta\n', 'beta-dispatch-marker'));
        yield* evalReads(path, 'beta');
        await arrived(h.driver, 'native-writer-submit');
        assert.match(yield* native(wireRead(deliveryPath, 'beta-writer-isolation')), /vfs-original/);
        yield* run(reportHandoff('beta-native-cwd', 'Independent native view and unchanged writer path.'));
      },
    }, 130_000, configureHold);
  } finally {
    canWrite.resolve();
    canClose.resolve();
  }
  const after = f.gitState('after explicit delivery');
  for (const key of ['head', 'ref', 'indexBytes', 'index', 'staged'] as const) assert.deepEqual(after[key], initial[key], key);
  assert.equal(readFileSync(join(f.cwd, deliveryPath), 'utf8'), output);
  assert.equal(readFileSync(join(f.cwd, markerPath), 'utf8'), ancestry, 'Unselected marker reached the real project');

  function configureHold() {
    h.driver.hold = async (pid, request) => {
      const stage = new URL(request.url).searchParams.get('stage');
      h.evidence.note('native-background-gate', { stage, pid });
      switch (stage) {
        case 'write': receivedWrite.resolve(pid); await canWrite.promise; break;
        case 'close': receivedClose.resolve(pid); await canClose.promise; break;
        case 'ack': acknowledged.resolve(pid); break;
        default: throw Error('Unknown writer stage');
      }
      return new Response('ok');
    };
  }
}

function* evalReads(cwd: string, marker: string, label = marker) {
  const js = yield* native(call('eval', { language: 'js', code:
    `const fs = await import('node:fs'); print('VFS_EVAL ' + JSON.stringify({cwd:fs.realpathSync('.'),pid:process.pid,marker:fs.readFileSync(${JSON.stringify(markerPath)},'utf8')}));` }, `${label}-js-eval`));
  const py = yield* native(call('eval', { language: 'py', code:
    `import json, os\nfrom pathlib import Path\nprint('VFS_EVAL ' + json.dumps({'cwd': str(Path.cwd()), 'pid': os.getpid(), 'marker': Path(${JSON.stringify(markerPath)}).read_text()}))` }, `${label}-py-eval`));
  for (const value of [markedJson(js, 'VFS_EVAL '), markedJson(py, 'VFS_EVAL ')]) {
    assert.equal(relative(cwd, string(value.cwd)), '');
    assert.equal(value.marker, `${marker}\n`);
    assert(Number.isSafeInteger(value.pid) && Number(value.pid) > 0);
  }
}

export async function runVfsTools(caseId: CaseId, { out, install, proof }: ScenarioOptions) {
  assert.equal(install.launcher, proof.launcher);
  const h = new VfsOmp(out, install, caseId, caseId === 'T-A08');
  const evidence = relative(out, h.evidence.dir);
  const failures: unknown[] = [];
  let fault: WorkspaceStatus | undefined;
  try {
    h.seed(sources);
    if (caseId === 'T-A08') await languageAndInstall(h);
    else {
      h.commitSeed();
      if (caseId === 'T-A07') await nativeFiles(h, install, observed => { fault = observed; });
      else await nativeDispatch(h);
    }
  } catch (error) {
    failures.push(error);
    h.evidence.note('vfs-assertion-failure', { caseId, reason: error instanceof Error ? error.stack : String(error) });
  } finally {
    try { await h.dispose(fault && { fault }); }
    catch (error) {
      failures.push(error);
      h.evidence.note('vfs-disposal-failure', { fixture: h.fixture.dir, reason: String(error) });
    }
    h.evidence.saveStatus(failures.length ? 'failed' : 'passed');
  }
  if (failures.length) throw new AggregateError(failures, `${caseId} failed; see ${evidence}: ${failures.map(String).join('; ')}`);
  return { caseId, evidence, packageSha256: proof.archiveSha256 };
}
