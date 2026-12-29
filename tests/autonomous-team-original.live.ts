import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { stoppedBoard, type InstalledFixture } from './autonomous-team-evidence.ts';
import { actorInput, finishPlan, fixturePrompt, initializeGoal, initPlan, inspectNative, lead, makeGroup, nativeBatch, report } from './autonomous-team-scripted.ts';
import { json, original, rpc, shell, x, type ToolResult } from './p0-driver.ts';
import { arrived, board, branches, execution, finished, handoff, marked, native, object, project, reportOnly,
  result, rows, run, scripted, snapshot, string, wait } from './p1-live-driver.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const origins = [
  { ticket: 'T6', message: 1, evidence: 0, contentSha256: 'ee90ebe1653131af95e944eb4842d7304ab9b78c0324ad5d4931d9baed238165',
    provenanceSha256: 'e45100034d27ff8207f0225fa2df21858cbc8c0c4814e443dd6008ae8621ab96' },
  { ticket: 'T7', message: 0, evidence: 1, contentSha256: '6f7b709b90bff0a65b5cea703abb210f592eacb201df67e118b3c97f728da0b1',
    provenanceSha256: '3554b761780c0c9b837528b6c6823c86e02edbf2c6edb122db7a28f34d503b03' },
] as const;

function archivedInputs(f: InstalledFixture) {
  const input = process.env.OMP_CONDUCTOR_TEAM_ORIGINS;
  assert(input && isAbsolute(input), 'Set OMP_CONDUCTOR_TEAM_ORIGINS to the absolute path of the external archive.messages export');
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

export async function teamOriginal(f: InstalledFixture) {
  const [implementation, assertions] = archivedInputs(f);
  const source = implementation!.code, checks = assertions!.code;
  const broken = faultyTieOrder(source);
  const references = [implementation!.reference, assertions!.reference];
  const before = f.gitState('before-original-historical-scenario');
  const restrictions = ['Do not write project files in any view.', 'Do not change Git.'];
  const goal = fixturePrompt(`Independently reproduce historical T6 and T7 in memory in your mounted view. ${restrictions.join(' ')}`);
  const opKey = 'original-mounted-results';
  const terminal = new Map<string, string>();
  const admission = Promise.withResolvers<{
    id: string; generation: unknown; executionId: string; attemptId: string; cwd: string; runEpoch: unknown;
  }>();
  const observe = (actor: string, text: string) => {
    for (const match of text.matchAll(/<task-result id="([^"]+)"[^>\r\n]*\bstatus="([^"]+)"/g)) terminal.set(`${actor}/${match[1]}`, match[2]!);
  };
  const accepted = (output: string) => {
    const jobs = [...output.matchAll(/`([^`]+)` \(job `([^`]+)`\)/g)];
    assert.equal(jobs.length, 1, output);
    return string(jobs[0]?.[2]);
  };
  function* confirmTerminal(actor: string, id: string) {
    const key = `${actor}/${id}`;
    for (let i = 0; i < 5 && !terminal.has(key); i++) observe(actor, yield* native(wait(`${actor}-original-wait-${i}`)));
    assert.equal(terminal.get(key), 'completed', `Missing successful native terminal result for ${id}`);
    f.evidence.note('historical-native-terminal', { actor, nativeJobId: id, status: terminal.get(key) });
  }
  f.evidence.note('validated-historical-handoff-references', { references });
  const d = scripted(f, {
    async *Main() {
      const id = accepted(yield* native(lead()));
      await finished(d, 'Coordinator');
      yield* confirmTerminal('Main', id);
    },
    async *Coordinator() {
      const plan = yield* initPlan('historical-coordinator', 'Verify the original handoffs with a mounted expert and preserve the project and Git.');
      const { revision } = yield* initializeGoal(f, goal, restrictions);
      yield* run(makeGroup('OriginalReview', ['VerifyOriginal']));
      const id = accepted(yield* native(nativeBatch('historical-native-expert', [
        ['VerifyOriginal', 'Run the exact historical implementation and tests in memory without writing files or changing Git.'],
      ])));
      await arrived(d, 'historical-mounted-fixture-read');
      const active = yield* snapshot(f, board('historical-admission'));
      const exec = execution(active, 'VerifyOriginal');
      const attempt = object(exec.active);
      const job = object(rows(object(active.jobActivity).items).find(row => row.name === 'VerifyOriginal'));
      const { id: nativeJobId, generation } = object(job.native);
      assert.equal(nativeJobId, id);
      assert(Number.isSafeInteger(generation));
      assert.equal(job.phase, 'admitted');
      assert.equal(job.executionId, exec.executionId);
      assert.equal(job.attemptId, attempt.attemptId);
      const workspace = object(active.workspace);
      assert.equal(job.runEpoch, workspace.runEpoch);
      assert.equal(workspace.mode, f.evidence.mode);
      const groupId = string(exec.groupId), cwd = string(attempt.cwd);
      const view = branches(active, groupId);
      assert.equal(view.cwd, cwd);
      assert.equal(view.mountGeneration, attempt.generation);
      assert.equal(view.head, view.syncedRev);
      assert.notEqual(relative(f.cwd, cwd), '');
      const admitted = { id, generation, executionId: string(exec.executionId), attemptId: string(attempt.attemptId), cwd, runEpoch: job.runEpoch };
      f.evidence.note('historical-native-admission', { ...admitted, groupId, mountGeneration: view.mountGeneration, mode: f.evidence.mode });
      admission.resolve(admitted);
      await finished(d, 'VerifyOriginal');
      yield* confirmTerminal('Coordinator', id);
      const after = yield* snapshot(f, board('historical-after-handoff'));
      const receipt = result(d, opKey);
      assert.equal(receipt.attemptId, admitted.attemptId);
      assert.equal(receipt.opKey, opKey);
      assert.equal(receipt.mainRev, view.syncedRev);
      const finalView = branches(after, groupId);
      assert.equal(finalView.mountGeneration, view.mountGeneration);
      assert.equal(finalView.head, view.head, 'A historical in-memory check left a mounted draft');
      yield* finishPlan('historical-coordinator', plan);
      yield* run(project('complete', { revision }));
      yield* run(report('not_committed'));
    },
    async *VerifyOriginal() {
      const plan = yield* initPlan('historical-expert', 'Run the sealed original, isolated tie-order mutation, and the restored original.');
      yield* inspectNative(x, 'historical-mounted-fixture-read', original);
      const admitted = await admission.promise;
      const originalInput = Buffer.from(JSON.stringify([source, checks]), 'utf8').toString('base64');
      const faultyInput = Buffer.from(JSON.stringify([broken, checks]), 'utf8').toString('base64');
      let mountIdentity: string[] | undefined;
      for (const [phase, impl, input] of [['original', source, originalInput], ['faulty-tie-order', broken, faultyInput],
        ['restored', source, originalInput]] as const) {
        const command = `node -e "eval(Buffer.from(process.argv[1],'base64').toString('utf8'))" ${encodedLauncher} ${input}`;
        const actual = yield marked(shell(command), `historical-node-${phase}`);
        const processResult = verifyRun(actual, admitted.cwd, impl, checks, phase === 'faulty-tie-order');
        const identity = [string(processResult.inputs.volume), string(processResult.inputs.inode)];
        mountIdentity ??= identity;
        assert.deepEqual(identity, mountIdentity, 'Historical trials used different physical mount identities');
        f.evidence.note('historical-mounted-node', { ...admitted, phase, toolCallId: actual.id, ...processResult });
      }
      yield* finishPlan('historical-expert', plan);
      reportOnly(yield* run(handoff(opKey, 'submit', { paths: [], evidence: [
        ...references.map(ref => `${ref.ticket} sealed attempt ${ref.attemptId}, op key ${ref.opKey}, SHA-256 ${ref.contentSha256}.`),
        'Exact T7 assertions: 30 passed; tie mutation failed at the third assertion (peak 2 instead of 1); restored T6 passed all 30.',
      ] })));
    },
  }, turn => { actorInput(f, turn); observe(turn.actor, turn.text); });
  try { await rpc(d, goal); } finally { d.stop(); }
  assert.deepEqual(f.gitState('after-original-historical-scenario'), before);
  const saved = stoppedBoard(f, 'historical-mounted-results-after-exit');
  const admitted = await admission.promise;
  const job = object(rows(saved.board.preparations).find(row => row.attemptId === admitted.attemptId));
  const nativeJob = object(job.native);
  const cleanup = object(saved.workspace.cleanupProgress);
  f.evidence.note('historical-native-cleanup', { job, cleanup });
  assert.equal(job.executionId, admitted.executionId);
  assert.equal(job.phase, 'settled');
  assert.deepEqual(job.outstanding, []);
  assert.equal(nativeJob.id, admitted.id);
  assert.equal(nativeJob.generation, admitted.generation);
  assert.equal(nativeJob.status, 'completed');
  assert(Number.isFinite(nativeJob.endTime));
  assert.equal(saved.workspace.coordinator, undefined);
  assert.equal(saved.workspace.provider, undefined);
  assert.equal(cleanup.stage, 'released');
  assert.equal(existsSync(admitted.cwd), false, 'The historical mount remained accessible after cleanup');
  assert.deepEqual(saved.executions.map(exec => [exec.id, exec.attempts.map(attempt => attempt.attemptId)]), [
    [admitted.executionId, [admitted.attemptId]],
  ]);
  const recorded = saved.receipts.filter(row => row.attemptId === admitted.attemptId && row.opKey === opKey);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.state, 'succeeded');
  const receipt = result(d, opKey);
  assert.equal(object(recorded[0]?.result).batchId, receipt.batchId);
  assert.deepEqual(rows(saved.board.sealedBatches).map(batch =>
    [batch.batchId, batch.producerAttemptId, batch.receiptKey, batch.outcome, batch.paths]),
  [[receipt.batchId, admitted.attemptId, opKey, 'submit', []]]);
  assert.deepEqual(saved.board.publications ?? [], [], 'The historical report must not publish a file batch');
}
