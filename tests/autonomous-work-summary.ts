export const summarySource = 'src/team-summary.cjs';
export const summaryTests = 'src/team-summary-spec.cjs';
export const summaryRunner = 'run-team-summary.cjs';

export const summaryImplementation = `function summarizeTeam(rows) {
  const events = new Map();
  function event(seq) {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError('Invalid sequence');
    if (!events.has(seq)) events.set(seq, { joins: 0, leaves: 0 });
    return events.get(seq);
  }
  let finished = 0;
  for (const row of rows) {
    event(row.joinedSeq).joins++;
    if (Object.hasOwn(row, 'leftSeq')) {
      const end = event(row.leftSeq);
      if (row.leftSeq <= row.joinedSeq) throw new RangeError('Invalid interval');
      end.leaves++;
      finished++;
    }
  }
  let active = 0;
  let peak = 0;
  for (const seq of [...events.keys()].sort((a, b) => a - b)) {
    const { joins, leaves } = events.get(seq);
    active -= leaves;
    active += joins;
    peak = Math.max(peak, active);
  }
  return { peak, active, finished };
}
module.exports = { summarizeTeam };
`;

export const halfOpen = '    active -= leaves;\n    active += joins;\n    peak = Math.max(peak, active);';
export const joinedFirst = '    active += joins;\n    peak = Math.max(peak, active);\n    active -= leaves;';

// This file knows the public interval contract, not the implementation algorithm.
export const summaryAssertions = `const assert = require('node:assert/strict');
const { summarizeTeam } = require('./team-summary.cjs');
function check(label, verify) {
  try {
    verify();
    console.log('TEAM_ASSERT_PASS ' + label);
  } catch (error) {
    console.error('TEAM_ASSERT_FAIL ' + label + ' ' + JSON.stringify({ actual: error.actual, expected: error.expected }));
    throw error;
  }
}
const row = (ticketId, joinedSeq, leftSeq) => leftSeq === undefined ? { ticketId, joinedSeq } : { ticketId, joinedSeq, leftSeq };
const result = (label, rows, peak, active, finished) => check(label, () =>
  assert.deepEqual(summarizeTeam(rows), { peak, active, finished }));
result('empty', [], 0, 0, 0);
result('single-active', [row('T1', 2)], 1, 1, 0);
result('same-sequence-handoff', [row('T1', 0, 2), row('T2', 2, 3)], 1, 0, 2);
result('unsorted-T4-T5', [row('T5', 10, 11), row('T4', 9, 12)], 2, 0, 2);
result('repeat-ticket', [row('T1', 1, 4), row('T1', 2), row('T1', 3, 5)], 3, 1, 2);
const max = Number.MAX_SAFE_INTEGER;
result('safe-integer-boundary', [row('T1', max - 2, max - 1), row('T2', max - 1, max)], 1, 0, 2);
result('frozen-input', Object.freeze([Object.freeze(row('T2', 3)), Object.freeze(row('T1', 1, 4))]), 2, 1, 1);
for (const [label, endpoint] of [
  ['negative', -1], ['fraction', 0.5], ['nan', NaN], ['infinity', Infinity], ['too-large', max + 1],
  ['string', '2'], ['null', null], ['explicit-undefined', undefined], ['boolean', false], ['bigint', 2n],
]) {
  check(label + '-start', () => assert.throws(() => summarizeTeam([{ ticketId: 'T', joinedSeq: endpoint, leftSeq: 12 }]), RangeError));
  check(label + '-end', () => assert.throws(() => summarizeTeam([{ ticketId: 'T', joinedSeq: 0, leftSeq: endpoint }]), RangeError));
}
check('missing-start', () => assert.throws(() => summarizeTeam([{ ticketId: 'T', leftSeq: 12 }]), RangeError));
check('zero-length', () => assert.throws(() => summarizeTeam([row('T', 2, 2)]), RangeError));
check('reverse-order', () => assert.throws(() => summarizeTeam([row('T', 3, 2)]), RangeError));
`;

export const summaryHarness = `const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { createHash } = require('node:crypto');

async function author(actor, path, encoded, url) {
  const bytes = Buffer.from(encoded, 'base64');
  const split = bytes.length - 1;
  const fd = fs.openSync(path, 'w');
  try {
    // Both halves belong to one real write operation on the same open handle.
    assert.equal(fs.writeSync(fd, bytes, 0, split), split);
    const { dev, ino } = fs.statSync('.', { bigint: true });
    const gate = new URL(url);
    for (const [key, value] of Object.entries({ actor, path, pid: process.pid, volume: dev, inode: ino, prefixBytes: split })) {
      gate.searchParams.set(key, String(value));
    }
    assert.equal((await fetch(gate)).status, 204);
    assert.equal(fs.writeSync(fd, bytes, split, bytes.length - split), bytes.length - split);
  } finally {
    fs.closeSync(fd);
  }
  console.log('TEAM_AUTHORED ' + JSON.stringify({ actor, path, pid: process.pid, bytes: bytes.length,
    sha256: createHash('sha256').update(fs.readFileSync(path)).digest('hex') }));
}

if (process.argv[2] === 'author') {
  author(...process.argv.slice(3)).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  // Execute a fresh child for every specimen, retaining its actual status even on failure.
  for (const path of ${JSON.stringify([summarySource, summaryTests])}) {
    console.log('TEAM_INPUT ' + path + ' ' + createHash('sha256').update(fs.readFileSync(path)).digest('hex'));
  }
  const child = spawnSync(process.execPath, [${JSON.stringify(summaryTests)}], { stdio: 'inherit' });
  if (child.error) throw child.error;
  console.log('TEAM_NODE_EXIT ' + child.status);
  process.exitCode = child.status ?? 125;
}
`;
