import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { InstalledFixture } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { json, original, shell, x, type ToolResult } from './p0-driver.ts';
import { assertFiles, finished, marked, native, run, scripted, string, wait } from './p1-live-driver.ts';
import { cwd, nativeTasks, reportHandoff } from './team-installed-scenario.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const origins = [
  { ticket: 'T6', message: 1, evidence: 0, contentSha256: 'ee90ebe1653131af95e944eb4842d7304ab9b78c0324ad5d4931d9baed238165',
    provenanceSha256: 'e45100034d27ff8207f0225fa2df21858cbc8c0c4814e443dd6008ae8621ab96' },
  { ticket: 'T7', message: 0, evidence: 1, contentSha256: '6f7b709b90bff0a65b5cea703abb210f592eacb201df67e118b3c97f728da0b1',
    provenanceSha256: '3554b761780c0c9b837528b6c6823c86e02edbf2c6edb122db7a28f34d503b03' },
] as const;

function archivedInputs(f: InstalledFixture, input: string) {
  assert(isAbsolute(input), 'Set OMP_CONDUCTOR_TEAM_ORIGINS to the absolute path of the external archive.messages export');
  let archive: unknown;
  try {
    const path = realpathSync.native(input);
    for (const root of [resolve(import.meta.dir, '..'), f.packageRoot, f.dir]) {
      const from = relative(realpathSync.native(root), path);
      assert(from === '..' || from.startsWith(`..${sep}`) || isAbsolute(from));
    }
    archive = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw Error('Cannot read the historical archive.messages export as JSON outside the checkout, installation and fixture');
  }
  assert(Array.isArray(archive) && archive.length === 2, 'Expected the two historical archive.messages rows');
  return origins.map(origin => {
    const { session, agent, entry, callId, args, receipt } = archive[origin.message] ?? {};
    assert(args?.outcome === 'submit' && receipt?.outcome === 'submit' && receipt.disposition === 'sealed' && receipt.state === 'succeeded',
      `${origin.ticket}: expected a succeeded, sealed submit`);
    const provenance = [session, agent, entry, callId, receipt.attemptId];
    assert(provenance.every(value => typeof value === 'string' && value.length), `${origin.ticket}: missing original provenance`);
    assert(sha(JSON.stringify(provenance)) === origin.provenanceSha256 && receipt.opKey === callId,
      `${origin.ticket}: archive source, execution attempt or operation key does not match`);
    assert(Array.isArray(args.evidence), `${origin.ticket}: no evidence array`);
    const code: unknown = args.evidence[origin.evidence];
    assert(typeof code === 'string' && sha(code) === origin.contentSha256, `${origin.ticket}: historical evidence digest does not match`);
    return { code, reference: { ...origin, agent, entry, callId, attemptId: receipt.attemptId, opKey: receipt.opKey,
      outcome: receipt.outcome, disposition: receipt.disposition, state: receipt.state } };
  });
}

function faultyTieOrder(source: string) {
  const replaceOnce = (code: string, from: string, to: string) => {
    assert.equal(code.split(from).length, 2, 'Expected one mutation anchor in the original T6 source');
    return code.replace(from, to);
  };
  // Observe the intermediate peak with joins applied before simultaneous departures.
  let broken = replaceOnce(source, 'const deltas = new Map();', 'const deltas = new Map();\n  const departures = new Map();');
  broken = replaceOnce(broken, 'add(leftSeq, -1);', 'add(leftSeq, -1);\n      departures.set(leftSeq, (departures.get(leftSeq) ?? 0) + 1);');
  return replaceOnce(broken, 'if (concurrent > peak) peak = concurrent;',
    'const joinsFirst = concurrent + (departures.get(seq) ?? 0);\n    if (joinsFirst > peak) peak = joinsFirst;');
}

const nodeProgram = `
const [source, checks] = JSON.parse(Buffer.from(process.argv[1], 'base64').toString('utf8'));
const { createHash } = require('node:crypto');
const { realpathSync, statSync } = require('node:fs');
const strict = require('node:assert/strict');
const { dev, ino } = statSync('.', { bigint: true });
const sha = text => createHash('sha256').update(text).digest('hex');
console.log('TEAM_ORIGINAL_INPUT ' + JSON.stringify({ source: sha(source), checks: sha(checks), cwd: realpathSync('.'),
  volume: String(dev), inode: String(ino), pid: process.pid }));
let count = 0;
const counted = {
  deepStrictEqual(...args) { strict.deepStrictEqual(...args); count++; },
  throws(...args) { strict.throws(...args); count++; },
};
try {
  new Function('require', source + '\\n' + checks)(name => {
    strict.equal(name, 'node:assert/strict');
    return counted;
  });
} catch (error) {
  console.error('TEAM_ORIGINAL_FAILURE ' + JSON.stringify({ name: error.name, code: error.code, operator: error.operator,
    actual: error.actual, expected: error.expected }));
  throw error;
} finally {
  console.log('TEAM_ORIGINAL_COUNT ' + count);
}
`;

const nodeLauncher = `
const { spawnSync } = require('node:child_process');
const child = spawnSync(process.execPath, ['--eval', ${JSON.stringify(nodeProgram)}, process.argv[2]]);
if (child.error) throw child.error;
const { stdout, stderr } = child;
console.log('TEAM_ORIGINAL_PROCESS ' + JSON.stringify({ status: child.status, signal: child.signal,
  stdoutBytes: stdout.length, stderrBytes: stderr.length }));
// Native Bash truncates long output lines. Bound each frame without losing the original stream bytes.
for (const [stream, bytes] of [['STDOUT', stdout], ['STDERR', stderr]]) {
  for (let offset = 0; offset < bytes.length; offset += 384) {
    console.log('TEAM_ORIGINAL_' + stream + ' ' + bytes.subarray(offset, offset + 384).toString('base64'));
  }
}
process.exitCode = child.status ?? 125;
`;
const encodedLauncher = Buffer.from(nodeLauncher, 'utf8').toString('base64');

function verifyRun(answer: ToolResult, cwd: string, source: string, checks: string, faulty: boolean) {
  const lines = answer.text.split(/\r?\n/);
  const prefix = 'TEAM_ORIGINAL_PROCESS ';
  const receipts = lines.filter(line => line.startsWith(prefix));
  assert.equal(receipts.length, 1, `Expected exactly one mounted Node process result: ${answer.text}`);
  const processResult = json(receipts[0]!.slice(prefix.length));
  const readStream = (stream: 'STDOUT' | 'STDERR', expectedBytes: unknown) => {
    const marker = `TEAM_ORIGINAL_${stream} `;
    const chunks = lines.filter(line => line.startsWith(marker)).map(line => {
      const encoded = line.slice(marker.length);
      const bytes = Buffer.from(encoded, 'base64');
      assert(bytes.length > 0 && bytes.toString('base64') === encoded, `Invalid Node ${stream} frame`);
      return bytes;
    });
    const bytes = Buffer.concat(chunks);
    assert.equal(bytes.length, expectedBytes, `Truncated Node ${stream} evidence`);
    return bytes.toString('utf8');
  };
  const stdout = readStream('STDOUT', processResult.stdoutBytes);
  const stderr = readStream('STDERR', processResult.stderrBytes);
  const mount = /^TEAM_ORIGINAL_INPUT (\{.*\})\s*$/m.exec(stdout);
  assert(mount, stdout);
  const inputs = json(mount[1]!);
  assert.equal(relative(cwd, string(inputs.cwd)), '', 'Node did not execute in the admitted mounted view');
  assert(Number.isSafeInteger(inputs.pid) && Number(inputs.pid) > 0);
  assert.equal(inputs.source, sha(source));
  assert.equal(inputs.checks, sha(checks));
  const exitCode = faulty ? 1 : 0;
  assert.equal(processResult.status, exitCode, answer.text);
  assert.equal(processResult.signal, null);
  assert.deepEqual([...stdout.matchAll(/^TEAM_ORIGINAL_COUNT (\d+)\s*$/gm)].map(row => Number(row[1])), [faulty ? 2 : 30]);
  if (faulty) {
    assert.equal(answer.error, true, answer.text);
    assert.doesNotMatch(stdout, /^TEAM_SUMMARY_OK/m);
    const failure = /^TEAM_ORIGINAL_FAILURE (\{.*\})\s*$/m.exec(stderr);
    assert(failure, answer.text);
    assert.deepEqual(json(failure[1]!), { name: 'AssertionError', code: 'ERR_ASSERTION', operator: 'deepStrictEqual',
      actual: { peak: 2, active: 0, finished: 2 }, expected: { peak: 1, active: 0, finished: 2 } });
  } else {
    assert.notEqual(answer.error, true, answer.text);
    assert.equal(stderr, '');
    assert.deepEqual([...stdout.matchAll(/^TEAM_SUMMARY_OK (\d+)\s*$/gm)].map(row => Number(row[1])), [30]);
  }
  return { inputs, ...processResult, stdout, stderr };
}

export async function teamOriginal(f: InstalledFixture, input: string) {
  const [implementation, assertions] = archivedInputs(f, input);
  const source = implementation!.code, checks = assertions!.code;
  const broken = faultyTieOrder(source);
  const references = [implementation!.reference, assertions!.reference];
  const before = f.gitState('before-original-historical-scenario');
  const goal = 'P0-fixture-command: Verify two archived originals in a mounted expert branch without changing real files or Git.';
  f.evidence.note('validated-historical-handoff-references', { references });
  const d = scripted(f, {
    async *Main() {
      yield* native(nativeTasks([['HistoricalReview', 'Verify original algorithm evidence.']], 'historical-coordinator'));
      await finished(d, 'HistoricalReview');
      yield* native(wait('join-historical-coordinator'));
    },
    async *HistoricalReview() {
      yield* native(nativeTasks([['OriginalVerifier', 'Run the exact historic implementation and tests in memory.']], 'historical-expert'));
      await finished(d, 'OriginalVerifier');
      yield* native(wait('join-historical-expert'));
    },
    async *OriginalVerifier() {
      const mounted = yield* cwd(f, 'historical-mounted-cwd');
      assert.notEqual(relative(f.cwd, mounted), '');
      assertFiles(f, 'historical mounted baseline', mounted, { [x]: original });
      let mountIdentity: string[] | undefined;
      for (const [phase, impl] of [['original', source], ['faulty-tie-order', broken], ['restored', source]] as const) {
        const encoded = Buffer.from(JSON.stringify([impl, checks]), 'utf8').toString('base64');
        const command = `node -e "eval(Buffer.from(process.argv[1],'base64').toString('utf8'))" ${encodedLauncher} ${encoded}`;
        const answer = yield marked(shell(command), `historical-node-${phase}`);
        const observed = verifyRun(answer, mounted, impl, checks, phase === 'faulty-tie-order');
        const identity = [string(observed.inputs.volume), string(observed.inputs.inode)];
        mountIdentity ??= identity;
        assert.deepEqual(identity, mountIdentity);
        f.evidence.note('historical-mounted-node', { phase, toolCallId: answer.id, ...observed });
      }
      const receipt = yield* run(reportHandoff('original-mounted-results', 'Thirty original assertions passed before and after the tie-order mutation.',
        references.map(ref => `${ref.ticket} sealed attempt ${ref.attemptId}, op key ${ref.opKey}, SHA-256 ${ref.contentSha256}.`)));
      assert.equal(receipt.state, 'succeeded');
      assert.equal(receipt.disposition, 'report');
      assert.deepEqual(receipt.paths, []);
    },
  });
  try {
    await liveRpc(f, f.evidence, goal, { deadline: 40_000 });
    if (d.failure) throw d.failure;
    assert(d.completed.has('OriginalVerifier'));
  } finally { d.stop(); }
  assert.deepEqual(f.gitState('after-original-historical-scenario'), before);
}
