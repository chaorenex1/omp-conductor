import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Baseline } from '../../src/baseline/baseline.ts';
import { processIdentity, processOwnerState } from '../../src/storage/process-identity.ts';
import { mountWorkspace, type Workspace, type WorkspaceStats } from '../../src/workspace/workspace.ts';
import { commit, file, git, gitText, repository } from './git-baseline.ts';
import type { VfsCaseContext } from './vfs-evidence.ts';
import { latencySummary, observe, processMeter, type ProcessOwner } from './vfs-measure.ts';
import { adviseColdRead, storageStats, withStorageFixture } from './vfs-storage.ts';

const literal = 'OMP_VFS_SEARCH_SENTINEL';
const lineBytes = 128;
const hotBytes = 8 * 1024;
const scanBytes = 64 * 1024;
const streamingBytes = 512 * 1024; // Above the provider's 256 KiB whole-blob cache limit.
const streamingFiles = 24;
const hotFiles = 12;
const seed = 0x57ab14c9;
const resultsAt = [2, 33];
const counters = ['gitProcessLaunches', 'gitProcessRestarts', 'gitRequests', 'gitResponses', 'gitReadBytes',
  'gitHotHits', 'gitHotHitBytes', 'gitHotMisses', 'gitHotEvictions', 'gitSharedWaits', 'gitWindowHits'] as const;

type Match = { path: string; line: number; offset: number; bytesHex: string; start: number; end: number };
type Sample = { path: string; bytes: number; sha256: string; matches: Match[] };
type Read = { path: string; start: number; end: number; elapsedMs: number; bytes: number };
type SourceStamp = { inode: string; size: string; ctimeNs: string };
type GitDelta = Record<(typeof counters)[number], number>;
type Recorder = Pick<VfsCaseContext, 'record'>;
type SourceFaultInput = { baseline: Baseline; epoch: number; teamId: string; oid: string; substituteOid: string; row: Sample };

function makeSample(path: string, bytes: number, ordinal: number, hasMatches: boolean) {
  let word = (seed + ordinal) >>> 0;
  const body = Buffer.allocUnsafe(bytes);
  const matches: Match[] = [];
  for (let offset = 0, line = 1; offset < bytes; offset += lineBytes, ++line) {
    const hasMatch = hasMatches && resultsAt.includes(line);
    const prefix = `${ordinal}:${line}:${hasMatch ? `${literal}:` : ''}`;
    body.write(prefix, offset, 'ascii');
    for (let i = offset + prefix.length; i < offset + lineBytes - 1; ++i) {
      word ^= word << 13;
      word ^= word >>> 17;
      word ^= word << 5;
      body[i] = 97 + (word & 15);
    }
    body[offset + lineBytes - 1] = 10;
    if (hasMatch) {
      const start = `${ordinal}:${line}:`.length;
      matches.push({ path, line, offset, bytesHex: body.toString('hex', offset, offset + lineBytes), start, end: start + literal.length });
    }
  }
  const sample: Sample = { path, bytes, sha256: createHash('sha256').update(body).digest('hex'), matches };
  return { body, sample };
}

function difference(before: WorkspaceStats, after: WorkspaceStats): GitDelta {
  const delta = Object.fromEntries(counters.map(key => {
    assert(Number.isSafeInteger(before[key]) && Number.isSafeInteger(after[key]) && after[key] >= before[key],
      `Invalid cumulative provider counter ${key}`);
    return [key, after[key] - before[key]];
  })) as GitDelta;
  assert.equal(after.cleanBudgetBytes, before.cleanBudgetBytes, 'effective clean allocation changed during the workload');
  return delta;
}

function totalBytes(rows: readonly Sample[]) { return rows.reduce((sum, row) => sum + row.bytes, 0); }
function throughput(bytes: number, elapsedMs: number) { return 1000 * bytes / elapsedMs; }

async function readSample(cwd: string, row: Sample, buffer: Buffer, bypassOsCache = false): Promise<Read> {
  const start = performance.now();
  const handle = await open(join(cwd, row.path), 'r');
  let at = 0;
  try {
    if (bypassOsCache) adviseColdRead(handle.fd);
    while (at < row.bytes) {
      const { bytesRead } = await handle.read(buffer, at, row.bytes - at, at);
      assert(bytesRead > 0, `premature EOF from mounted ${row.path} at ${at}`);
      at += bytesRead;
    }
    assert.equal((await handle.read(buffer, row.bytes, 1, row.bytes)).bytesRead, 0, `trailing bytes in mounted ${row.path}`);
  } finally { await handle.close(); }
  const end = performance.now();
  assert.equal(createHash('sha256').update(buffer.subarray(0, at)).digest('hex'), row.sha256, `mounted ${row.path} changed bytes`);
  return { path: row.path, start, end, elapsedMs: end - start, bytes: at };
}

async function probe(ctx: Recorder, name: string, workspace: Workspace, cwd: string, rows: readonly Sample[], hits: boolean) {
  const before = await storageStats(workspace);
  const buffer = Buffer.allocUnsafe(hotBytes + 1);
  const start = performance.now();
  const reads: Read[] = [];
  for (const row of rows) reads.push(await readSample(cwd, row, buffer));
  const elapsedMs = performance.now() - start;
  const after = await storageStats(workspace);
  const delta = difference(before, after);
  const bytes = totalBytes(rows);
  ctx.record(name, { cwd, reads, bytes, elapsedMs, bytesPerSecond: throughput(bytes, elapsedMs),
    latency: latencySummary(reads.map(read => read.elapsedMs)), before, after, delta });
  if (hits) {
    assert(delta.gitHotHits >= rows.length && delta.gitHotHitBytes >= bytes, `${name}: hot bytes did not traverse the verified provider cache`);
    assert.equal(delta.gitRequests + delta.gitReadBytes + delta.gitResponses, 0, `${name}: isolated probe reread the Git source`);
    assert.equal(delta.gitWindowHits + delta.gitSharedWaits, 0, `${name}: isolated probe did not exclusively use hot pages`);
  }
  return delta;
}

async function* jsonLines(source: ReadableStream<Uint8Array>) {
  const reader = source.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let start = 0;
      for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n', start)) {
        yield JSON.parse(pending.slice(start, end));
        start = end + 1;
      }
      pending = pending.slice(start);
      assert(pending.length <= 4096, 'overlong ripgrep event');
    }
    assert.equal(pending + decoder.decode(), '', 'truncated ripgrep event');
  } finally { reader.releaseLock(); }
}

type SearchStats = { searches: number; searches_with_match: number; bytes_searched: number; matched_lines: number; matches: number };
type ConcurrentRead = Read & { completedBefore: number; completedAfter: number };
type AttributedRead = ConcurrentRead & { observedAt: number; delta: GitDelta };

async function searchRound(ctx: VfsCaseContext, name: string, workspace: Workspace, cwd: string, hotCwd: string,
  attributionCwd: string, rows: readonly Sample[], contenders: readonly Sample[], cold: boolean) {
  const expected = new Map(rows.filter(row => row.matches.length).map(row => [row.path, row]));
  const argv = ['rg', '--no-config', '--no-ignore', '--hidden', '--text', '--sort', 'path', '--fixed-strings',
    ...(process.platform === 'win32' ? [] : ['--no-mmap']), '--line-buffered', '--json', '--', literal, '.'];
  const before = await storageStats(workspace);
  const started = performance.now();
  const child = Bun.spawn(argv, { cwd, windowsHide: true, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    signal: AbortSignal.timeout(120_000) });
  const stderr = new Response(child.stderr).text();
  const matches: Match[] = [];
  const searched = new Map<string, number>();
  const completionIntervals: { path: string; elapsedMs: number }[] = [];
  const hotReads: ConcurrentRead[] = [];
  const attributedReads: AttributedRead[] = [];
  let streamingTail = false;
  let attributionBefore: WorkspaceStats | undefined;
  let attributionAfter: WorkspaceStats | undefined;
  let activeFile: string | undefined;
  let lastCompletedAt = started;
  let summary: SearchStats | undefined;
  let scanning = true;
  let scanEndedAt = 0;
  let contend: Promise<void> | undefined;
  async function readHot() {
    const buffer = Buffer.allocUnsafe(hotBytes + 1);
    for (let i = 0; scanning && !streamingTail; ++i) {
      const completedBefore = searched.size;
      const read = await readSample(hotCwd, contenders[i % contenders.length]!, buffer, true);
      hotReads.push({ ...read, completedBefore, completedAfter: searched.size });
    }
    if (!scanning) return;
    // Only this reader can now make Git hot hits: rg has finished every cacheable file.
    // One read per fresh inode and a snapshot after each identify every contender's provider traffic.
    attributionBefore = await storageStats(workspace);
    let previous = attributionBefore;
    for (const row of contenders) {
      if (!scanning) break;
      const completedBefore = searched.size;
      const read = await readSample(attributionCwd, row, buffer);
      const current = await storageStats(workspace);
      attributedReads.push({ ...read, completedBefore, completedAfter: searched.size,
        observedAt: performance.now(), delta: difference(previous, current) });
      previous = current;
    }
    attributionAfter = previous;
  }
  try {
    for await (const event of jsonLines(child.stdout)) {
      if (event.type === 'summary') {
        assert(!summary && !activeFile, 'ripgrep finished with an incomplete file or duplicate summary');
        summary = event.data.stats;
        scanEndedAt = performance.now();
        scanning = false;
        continue;
      }
      assert(!summary, 'ripgrep returned result events after the summary');
      const path = event.data.path.text?.replaceAll('\\', '/').replace(/^\.\//, '');
      assert(typeof path === 'string' && expected.has(path), `unexpected matching path ${path}`);
      if (event.type === 'begin') {
        assert(!activeFile && !searched.has(path), `duplicate/interleaved search for ${path}`);
        assert(!(contend && path.startsWith('00-hot/')), 'search unexpectedly re-heated a guarded file after cold traversal started');
        assert(!(streamingTail && !path.startsWith('20-stream/')), 'search re-entered cacheable paths during attribution');
        activeFile = path;
      } else if (event.type === 'match') {
        assert.equal(activeFile, path);
        const { line_number: line, absolute_offset: offset, submatches, lines } = event.data;
        assert(typeof lines.text === 'string' && submatches.length === 1 && submatches[0].match.text === literal,
          `unexpected match bytes in ${path}:${line}`);
        matches.push({ path, line, offset, bytesHex: Buffer.from(lines.text, 'utf8').toString('hex'),
          start: submatches[0].start, end: submatches[0].end });
      } else if (event.type === 'end') {
        assert.equal(activeFile, path, `missing begin event for ${path}`);
        searched.set(path, event.data.stats.bytes_searched);
        const completedAt = performance.now();
        completionIntervals.push({ path, elapsedMs: completedAt - lastCompletedAt });
        lastCompletedAt = completedAt;
        activeFile = undefined;
        // All hot files sort first. The second reader never touches the reserved hot probes during the scan.
        if (!contend && path.startsWith('10-scan/')) {
          assert.equal(searched.size, hotFiles + 1, 'the search did not finish the hot prefix before cold contention');
          contend = readHot();
          void contend.catch(() => child.kill());
        }
        if (!streamingTail && path.startsWith('20-stream/')) {
          assert.equal(searched.size, expected.size - streamingFiles + 1, 'attribution began before the cacheable scan completed');
          streamingTail = true;
        }
      } else assert.fail(`unexpected ripgrep event ${event.type}`);
    }
  } finally {
    scanning = false;
    if (!summary && child.exitCode === null) child.kill();
    await Promise.allSettled([child.exited, stderr, contend]);
  }
  await contend;
  const exitCode = await child.exited;
  const diagnostics = await stderr;
  const after = await storageStats(workspace);
  const delta = difference(before, after);
  const bytes = totalBytes(rows);
  const elapsedMs = scanEndedAt - started;
  const compare = (a: Match, b: Match) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line;
  matches.sort(compare);
  const expectedMatches = rows.flatMap(row => row.matches).sort(compare);
  const attribution = attributionBefore && attributionAfter ? difference(attributionBefore, attributionAfter) : undefined;
  // Only the two cacheable sizes generate gitHotMisses. The remaining verified
  // responses are tail blobs; neither they nor the 8 KiB reads count toward pressure.
  const streamingResponses = delta.gitResponses - delta.gitHotMisses;
  const smallScanResponses = (delta.gitReadBytes - streamingResponses * streamingBytes - delta.gitHotMisses * hotBytes) /
    (scanBytes - hotBytes);
  const pressureEnd = expected.size - streamingFiles;
  const pressureStart = hotReads.findIndex((first, index) => {
    const last = hotReads[index + contenders.length - 1];
    return last && last.completedAfter > first.completedBefore && last.completedAfter <= pressureEnd;
  });
  const pressureRotation = pressureStart === -1 ? [] : hotReads.slice(pressureStart, pressureStart + contenders.length);
  const heatReads = [...hotReads, ...attributedReads];
  const hotReadBytes = heatReads.reduce((sum, read) => sum + read.bytes, 0);
  const heatElapsedMs = heatReads.length ? heatReads.at(-1)!.end - heatReads[0]!.start : 0;
  ctx.record(name, { argv, cwd, hotCwd, attributionCwd, pid: child.pid, exitCode, diagnostics, summary, matches, bytes, elapsedMs,
    bytesPerSecond: elapsedMs > 0 ? throughput(bytes, elapsedMs) : null,
    matchingFileCompletionInterval: latencySummary(completionIntervals.map(file => file.elapsedMs)), completionIntervals,
    hotReads, pressureRotation, attributedReads, attributionBefore, attributionAfter, attribution,
    hotLatency: latencySummary(heatReads.map(read => read.elapsedMs)),
    hotReadBytes, hotBytesPerSecond: heatElapsedMs > 0 ? throughput(hotReadBytes, heatElapsedMs) : null,
    smallScanResponses, streamingResponses, before, after, delta });
  assert.equal(exitCode, 0, diagnostics);
  assert.equal(diagnostics, '', 'search reported a read or traversal issue');
  assert(summary, 'search did not report totals');
  assert.equal(summary.searches, rows.length, 'full-repository search omitted files (including nonmatching files)');
  assert.equal(summary.bytes_searched, bytes, 'full-repository search omitted bytes');
  assert.equal(summary.searches_with_match, expected.size);
  assert.equal(summary.matched_lines, expectedMatches.length);
  assert.equal(summary.matches, expectedMatches.length);
  assert.deepEqual(matches, expectedMatches);
  assert.equal(searched.size, expected.size);
  for (const [path, searchedBytes] of searched) assert.equal(searchedBytes, expected.get(path)!.bytes, path);
  assert.deepEqual(new Set(pressureRotation.map(read => read.path)), new Set(contenders.map(row => row.path)),
    'no complete hot rotation overlapped cacheable search progress before the streaming tail');
  assert.deepEqual(attributedReads.map(read => read.path), contenders.map(row => row.path),
    'the streaming scan did not overlap an entire provider-attributed hot rotation');
  for (const read of attributedReads) {
    assert(read.observedAt < scanEndedAt && read.delta.gitHotHits > 0 && read.delta.gitHotHitBytes >= read.bytes &&
      read.delta.gitHotMisses === 0,
      `${read.path}: no complete provider-hot read proved during streaming search`);
  }
  assert(attribution && attribution.gitResponses > 0 && attribution.gitReadBytes >= streamingBytes,
    'no real provider streaming search progress occurred during the measured hot rotation');
  assert.equal(delta.gitRequests, delta.gitResponses, 'healthy scan experienced a failed/retried Git request');
  assert(Number.isSafeInteger(smallScanResponses) && smallScanResponses >= 0 && smallScanResponses <= delta.gitHotMisses,
    'Git byte/response totals do not reconcile across all three blob sizes');
  const smallScanBytes = bytes - hotFiles * hotBytes - streamingFiles * streamingBytes;
  const coldBytes = smallScanBytes - (cold ? 0 : before.cleanBudgetBytes);
  assert(smallScanResponses * scanBytes >= coldBytes && streamingResponses >= streamingFiles,
    'search did not read the required small and streaming Git corpus through the provider');
  assert.equal(delta.gitProcessLaunches, 0, 'healthy scan did not reuse the preexisting Git batch child');
}

function providerGitChild(parent: number) {
  let children: { pid: number; argv: string }[];
  if (process.platform === 'win32') {
    const script = `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ` +
      `$children = @(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${parent}' | ` +
      `ForEach-Object { @{pid = $_.ProcessId; argv = $_.CommandLine} }); ConvertTo-Json -InputObject $children -Compress`;
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 10_000, windowsHide: true });
    children = JSON.parse(output);
  } else {
    const listing = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000 });
    const pids = listing.trim().split('\n').map(line => line.trim().split(/\s+/))
      .filter(([, ppid]) => Number(ppid) === parent).map(([pid]) => pid!);
    children = pids.length ? execFileSync('ps', ['-ww', '-p', pids.join(','), '-o', 'pid=,args='], { encoding: 'utf8', timeout: 5000 })
      .trim().split('\n').flatMap(line => {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line);
        return match ? [{ pid: Number(match[1]), argv: match[2]! }] : [];
      }) : [];
  }
  const batch = children.filter(child => /\bcat-file --batch(?:\s|$)/.test(child.argv));
  assert.equal(batch.length, 1, 'expected exactly one running cat-file batch child of the healthy provider');
  return batch[0]!;
}

async function staleSource(ctx: Recorder, workspace: Workspace, root: string, oid: string, substituteOid: string, row: Sample) {
  const objectPath = (id: string) => join(root, '.git', 'objects', id.slice(0, 2), id.slice(2));
  const source = objectPath(oid);
  const saved = `${source}.fixture-original`;
  const stamp = (): SourceStamp => {
    const stat = statSync(source, { bigint: true });
    return { inode: String(stat.ino), size: String(stat.size), ctimeNs: String(stat.ctimeNs) };
  };
  const original = stamp();
  const group = 'replaced-source';
  const { cwd } = await workspace.openView(group, 1);
  const [entry] = await workspace.inspect(group, [row.path]);
  assert(entry && !(await workspace.status()).views[group]?.ioFault, 'source view was not healthy before injection');
  const before = await storageStats(workspace);
  renameSync(source, saved);
  let replacement: SourceStamp;
  let error: unknown;
  try {
    copyFileSync(objectPath(substituteOid), source);
    replacement = stamp();
    assert.notEqual(replacement.inode, original.inode, 'failed to substitute the actual loose Git source');
    // Read without comparing to the oracle inside this catch: even an incorrect successful read must fail the test.
    const handle = await open(join(cwd, row.path), 'r');
    try { await handle.read(Buffer.allocUnsafe(row.bytes), 0, row.bytes, 0); }
    catch (readError) { error = readError; }
    finally { await handle.close(); }
  } finally {
    if (statSync(source, { throwIfNoEntry: false })) renameSync(source, `${source}.fixture-replacement`);
    renameSync(saved, source);
  }
  const restored = stamp();
  assert.equal(restored.inode, original.inode, 'the original Git source inode was not restored');
  const after = await storageStats(workspace);
  const delta = difference(before, after);
  const fault = (await workspace.status()).views[group]?.ioFault;
  ctx.record('replaced-source', { path: row.path, oid, substituteOid, original, replacement,
    error: error instanceof Error ? { message: error.message, code: (error as NodeJS.ErrnoException).code } : null,
    fault, before, after, delta });
  assert(error instanceof Error && fault?.operation === 'read' && fault.fileId === entry.fileId && fault.length > 0,
    'replacement of an already-warm Git source did not produce an explicit mounted read fault');
  assert.equal(delta.gitHotHitBytes, 0, 'replaced source returned stale hot bytes');
  const recovered = await workspace.openView('restored-source', 1);
  const read = await readSample(recovered.cwd, row, Buffer.allocUnsafe(hotBytes + 1));
  assert.equal((await workspace.status()).views['restored-source']?.ioFault, undefined);
  ctx.record('restored-source', { read, restored, stats: await storageStats(workspace) });
  return fault;
}

async function faultWorker(inputPath: string) {
  const ctx: Recorder = {
    record(name, value) {
      const line = Buffer.from(`${JSON.stringify({ name, value })}\n`);
      assert.equal(writeSync(1, line), line.length);
    },
  };
  const input = JSON.parse(readFileSync(inputPath, 'utf8')) as SourceFaultInput;
  const { baseline, epoch, teamId, oid, substituteOid, row } = input;
  const workspace = await mountWorkspace(baseline, epoch, {
    instance: crypto.randomUUID(), teamId, onSpawn: identity => ctx.record('fault-provider-started', identity),
  });
  const { pid, mountRoot, rootIdentity, instance, backend } = await workspace.status();
  ctx.record('fault-mount', { pid, mountRoot, rootIdentity, instance, backend });

  for (const [i, name] of ['source-first-touch', 'source-second-touch', 'source-hot-control'].entries()) {
    const { cwd } = await workspace.openView(name, 1);
    await probe(ctx, name, workspace, cwd, [row], i === 2);
  }
  const fault = await staleSource(ctx, workspace, baseline.root, oid, substituteOid, row);
  const status = await workspace.status();
  assert.deepEqual(status.views['replaced-source']?.ioFault, fault, 'restoration must not clear the old read-fault latch');
  assert(Object.values(status.views).every(view => view.writableHandles === 0));
  const batch = providerGitChild(pid);
  ctx.record('fault-final-batch', { pid: batch.pid, identity: processIdentity(batch.pid) });

  if (backend === 'winfsp') {
    // WinFsp gates close on flush/writeback, not on an isolated read fault.
    await workspace.close();
    ctx.record('fault-normal-close', { backend, closed: true });
  } else {
    let refusal: unknown;
    try { await workspace.close(); }
    catch (error) { refusal = error; }
    const code = (refusal as { code?: string } | undefined)?.code;
    ctx.record('fault-normal-close', { backend, closed: !refusal, code, message: String(refusal ?? '') });
    assert.equal(code, 'WORKSPACE_IO_FAULT', 'FUSE normal close must preserve the read-fault latch');
  }
}

async function sourceFault(ctx: VfsCaseContext, inputPath: string, input: SourceFaultInput) {
  writeFileSync(inputPath, JSON.stringify(input), { flag: 'wx' });
  const child = await ctx.run('isolated-source-fault', [process.execPath, import.meta.path, inputPath], { timeoutMs: 30_000 });
  const observations = new Map<string, unknown>();
  for (const line of child.stdout.toString().trimEnd().split('\n').filter(Boolean)) {
    const { name, value } = JSON.parse(line);
    ctx.record(name, value);
    observations.set(name, value);
  }
  const owner = observations.get('fault-provider-started') as ProcessOwner | undefined;
  const batch = observations.get('fault-final-batch') as ProcessOwner | undefined;
  const mount = observations.get('fault-mount') as { pid: number; mountRoot: string } | undefined;
  if (owner) {
    if (mount) assert.equal(mount.pid, owner.pid);
    // A disposable owner exits with its control pipe; native teardown, not a forced mount reset, follows.
    await observe('fault fixture provider survived control EOF', () => processOwnerState(owner.pid, owner.identity) === 'stopped' || undefined, 5000);
    if (batch) assert.equal(processOwnerState(batch.pid, batch.identity), 'stopped');
    if (mount) assert.equal(lstatSync(mount.mountRoot, { throwIfNoEntry: false }), undefined, 'fault fixture mount survived control EOF');
    ctx.record('fault-after-owner-exit', { owner, batch, mount, providerStopped: true });
  }
  assert.equal(child.exitCode, 0, child.stderr.toString());
  assert(owner && mount && batch, 'incomplete fault-provider ownership and teardown evidence');
}

export async function case12(ctx: VfsCaseContext) {
  const rg = await ctx.run('ripgrep-version', ['rg', '--version']);
  assert(rg.exitCode === 0 && /^ripgrep \d+/m.test(rg.stdout.toString()), 'T-A12 requires ripgrep');
  const cleanBudgetBytes = await withStorageFixture(root => repository(root, { 'sample.txt': 'budget calibration\n' }), async fixture => {
    const workspace = await fixture.mount();
    const stats = await storageStats(workspace);
    ctx.record('clean-allocation', { identity: fixture.identity(workspace), stats });
    assert(Number.isSafeInteger(stats.cleanBudgetBytes) && stats.cleanBudgetBytes > 4 * hotFiles * hotBytes);
    await fixture.close(workspace);
    return stats.cleanBudgetBytes;
  });
  const scanFiles = Math.ceil(1.25 * cleanBudgetBytes / scanBytes);
  assert(scanFiles * scanBytes > cleanBudgetBytes);
  const rows: Sample[] = [];
  let head: string;
  let tree: Map<string, string>;
  await withStorageFixture(root => {
    repository(root);
    for (let i = 0; i < hotFiles + scanFiles + streamingFiles; ++i) {
      const isHot = i < hotFiles;
      const isStreaming = i >= hotFiles + scanFiles;
      const directory = isHot ? '00-hot' : isStreaming ? '20-stream' : `10-scan/shard-${i % 7}`;
      const path = `${directory}/input-${String(i).padStart(6, '0')}.txt`;
      const size = isHot ? hotBytes : isStreaming ? streamingBytes : scanBytes;
      const { body, sample } = makeSample(path, size, i + 1, isStreaming || isHot || i % 5 !== 0);
      file(root, path, body);
      rows.push(sample);
    }
    git(root, 'add', '--force', '.');
    head = commit(root);
    tree = new Map(gitText(root, 'ls-tree', '-r', '-z', head).split('\0').filter(Boolean).map(entry => {
      const match = /^100644 blob ([a-f0-9]+)\t(.+)$/.exec(entry);
      assert(match, `unexpected fixture Git entry ${entry}`);
      return [match[2]!, match[1]!];
    }));
    assert.equal(tree.size, rows.length);
    assert.equal(new Set(tree.values()).size, tree.size, 'scan objects must be distinct');
    const sources = rows.map(row => {
      const oid = tree.get(row.path);
      assert(oid, `untracked fixture path ${row.path}`);
      return { ...row, oid };
    });
    ctx.record('expected', { head, cleanBudgetBytes, seed, lineBytes, hotFiles, scanFiles, streamingFiles,
      logicalHotBytes: hotFiles * hotBytes, logicalScanBytes: scanFiles * scanBytes,
      logicalStreamingBytes: streamingFiles * streamingBytes, literal, sources });
  }, async fixture => {
    assert.equal(fixture.baseline.head, head);
    const workspace = await fixture.mount();
    const identity = fixture.identity(workspace);
    const initial = await storageStats(workspace);
    assert.equal(initial.cleanBudgetBytes, cleanBudgetBytes);
    assert.equal(initial.gitRequests + initial.gitProcessLaunches + initial.gitHotBytes, 0, 'new provider was not cold');
    const hot = rows.slice(0, hotFiles);
    const guarded = hot.slice(0, hotFiles / 2);
    const contenders = hot.slice(hotFiles / 2);
    // A separate mounted group gives every isolated probe and search a fresh OS inode/cache domain.
    const newView = async (group: string) => (await workspace.openView(group, 1)).cwd;
    const first = await probe(ctx, 'hot-first-touch', workspace, await newView('hot-first'), hot, false);
    assert.equal(first.gitProcessLaunches, 1, 'cold mounted content did not launch exactly one real Git batch process');
    assert(first.gitResponses >= hotFiles && first.gitReadBytes >= totalBytes(hot), 'batch child did not read multiple distinct Git objects');
    assert.equal(first.gitRequests, first.gitResponses);
    using meter = processMeter();
    const batch = providerGitChild(identity.pid);
    const started = meter.sample(batch.pid);
    assert(started, 'could not establish the running Git batch child identity');
    ctx.record('batch-started', { batch, process: started, provider: meter.sample(identity.pid, identity),
      systemCache: meter.systemCache() });
    await probe(ctx, 'hot-second-touch', workspace, await newView('hot-second'), hot, false);
    await probe(ctx, 'unscanned-hot-control', workspace, await newView('hot-control'), guarded, true);
    for (const [name, cold] of [['cold', true], ['warm', false]] as const) {
      await searchRound(ctx, `${name}-full-search`, workspace, await newView(`${name}-search`), await newView(`${name}-contenders`),
        await newView(`${name}-attribution`), rows, contenders, cold);
      await probe(ctx, `${name}-postscan-hot`, workspace, await newView(`${name}-probe`), guarded, true);
    }
    const healthy = await workspace.status();
    assert.equal(healthy.pid, identity.pid);
    for (const view of Object.values(healthy.views)) assert.equal(view.ioFault, undefined, 'healthy search/probe recorded an I/O fault');
    const final = await storageStats(workspace);
    assert.equal(final.gitProcessLaunches, 1);
    assert.equal(final.gitProcessRestarts, 0);
    const stillRunning = providerGitChild(identity.pid);
    assert.deepEqual(stillRunning, batch, 'healthy searches replaced the OS batch child');
    const finished = meter.sample(batch.pid, started);
    assert(finished, 'healthy Git batch child changed its process creation identity');
    ctx.record('healthy-batch-lifetime', { identity, status: healthy, initial, final, delta: difference(initial, final),
      batch: stillRunning, process: finished, provider: meter.sample(identity.pid, identity), systemCache: meter.systemCache() });
    await fixture.close(workspace);
    const providerState = processOwnerState(identity.pid, identity.identity);
    const batchState = processOwnerState(started.pid, started.identity);
    ctx.record('after-unmount', { identity, providerState, batch: started, batchState, systemCache: meter.systemCache() });
    assert.equal(providerState, 'stopped');
    assert.equal(batchState, 'stopped');
    const [target, substitute] = guarded;
    await sourceFault(ctx, join(fixture.folder, 'source-fault-input.json'), { baseline: fixture.baseline, epoch: healthy.epoch + 1,
      teamId: fixture.teamId, oid: tree.get(target!.path)!, substituteOid: tree.get(substitute!.path)!, row: target! });
  });
}

if (import.meta.main) {
  try {
    assert(process.argv[2], 'expected an isolated source fault input');
    await faultWorker(process.argv[2]);
    process.exit(0); // Close the disposable control owner after a deliberate, verified read fault.
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
