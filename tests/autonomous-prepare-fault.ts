// Test-only barrier at the installed provider's private pipe. Hold the real open reply byte-for-byte.
import { strict as assert } from 'node:assert';
import { ChildProcess } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { threadId } from 'node:worker_threads';
import { observeDiscoveryPipe } from './team-faults-observer.ts';

const target = process.env.CONDUCTOR_ACCEPTANCE_PREPARE_PROVIDER;
const receipt = process.env.CONDUCTOR_ACCEPTANCE_PREPARE_RECEIPT;
const gate = process.env.CONDUCTOR_ACCEPTANCE_PREPARE_GATE;
const { CONDUCTOR_ACCEPTANCE_DISCOVERY_ROOT: discoveryRoot, CONDUCTOR_ACCEPTANCE_DISCOVERY_ARM: arm,
  CONDUCTOR_ACCEPTANCE_DISCOVERY_TRACE: trace } = process.env;
const observer = discoveryRoot && arm && trace ? { root: realpathSync.native(discoveryRoot), arm, trace } : undefined;
assert(target && ((receipt && gate && !observer) || (!receipt && !gate && observer)));
const expectedProvider = realpathSync.native(target);
const openCommand = 2;
const envelopeEnd = 21;

function text(frame: Buffer, offset: number) {
  assert(offset + 4 <= frame.length, 'Provider frame is missing a string length');
  const end = offset + 4 + frame.readUInt32LE(offset);
  assert(end <= frame.length, 'Provider frame is missing string bytes');
  return { value: frame.toString('utf8', offset + 4, end), end };
}

function holdOpenReplies(child: ChildProcess, receipt: string, gate: string) {
  const { stdin, stdout, pid } = child;
  assert(stdin && stdout && pid, 'Expected the disposable provider to have live control pipes');
  appendFileSync(`${receipt}.attached`, JSON.stringify({ providerPid: pid, hostPid: process.pid, threadId }) + '\n');
  let pending: { groupId: string; generation: number; restore: string; token: string;
    protocol: number; sequence: number; epoch: bigint; frame: Buffer } | undefined;
  stdin.write = new Proxy(stdin.write, { apply(write, stream, args) {
    const frame: unknown = args[0];
    if (Buffer.isBuffer(frame) && frame.length >= envelopeEnd && frame[20] === openCommand) {
      assert.equal(frame.readUInt32LE(0), frame.length - 4);
      assert(!pending, 'Provider control interleaved two native opens');
      const group = text(frame, envelopeEnd);
      const generation = Number(frame.readBigUInt64LE(group.end));
      const restore = text(frame, group.end + 8);
      assert(frame.readUInt8(restore.end) <= 1, 'Unexpected native open recovery flag');
      const token = text(frame, restore.end + 1);
      assert.equal(token.end, frame.length);
      pending = { groupId: group.value, generation, restore: restore.value, token: token.value, protocol: frame.readUInt32LE(4),
        sequence: frame.readUInt32LE(8), epoch: frame.readBigUInt64LE(12), frame: Buffer.alloc(0) };
    }
    return Reflect.apply(write, stream, args);
  } });
  stdout.emit = new Proxy(stdout.emit, { apply(emit, stream, args) {
    if (args[0] !== 'data' || !pending) return Reflect.apply(emit, stream, args);
    assert(Buffer.isBuffer(args[1]), 'Expected provider bytes, not a text stream');
    pending.frame = pending.frame.length ? Buffer.concat([pending.frame, args[1]]) : args[1];
    assert(pending.frame.length <= 65_536, 'The open response for this small fixture exceeds its limit');
    if (pending.frame.length < 4 || pending.frame.length < pending.frame.readUInt32LE(0) + 4) return true;
    const { frame, groupId, generation, restore, token, protocol, sequence, epoch } = pending;
    pending = undefined;
    assert.equal(frame.length, frame.readUInt32LE(0) + 4);
    assert.equal(frame.readUInt32LE(4), protocol);
    assert.equal(frame.readUInt32LE(8), sequence);
    assert.equal(frame.readBigUInt64LE(12), epoch);
    if (frame[20] !== 0) return Reflect.apply(emit, stream, ['data', frame]);
    const cwd = text(frame, envelopeEnd);
    const rootIdentity = text(frame, cwd.end);
    const attested = frame.readUInt8(rootIdentity.end);
    if (attested === 1) {
      // Protocol 10 appends an optional mapping proof. Hold that exact trailer
      // along with the root so the installed host verifies it after release.
      const instance = text(frame, rootIdentity.end + 1);
      const volume = text(frame, instance.end);
      const mountIdentity = text(frame, volume.end);
      const group = text(frame, mountIdentity.end);
      assert.equal(dirname(cwd.value), volume.value);
      assert(rootIdentity.value.startsWith(`${instance.value}:`) && mountIdentity.value.startsWith(`${instance.value}:`));
      assert.equal(group.value, groupId);
      assert.equal(frame.readBigUInt64LE(group.end), BigInt(generation));
      if (!restore) assert.equal(frame.readBigUInt64LE(group.end + 8), 0n);
      const reservation = text(frame, group.end + 16);
      const checkpoint = text(frame, reservation.end);
      const mapping = text(frame, checkpoint.end);
      const allocations = text(frame, mapping.end);
      assert(token && reservation.value === token, 'Native open returned a different restore reservation');
      if (restore) assert.equal(checkpoint.value, restore);
      for (const field of [checkpoint, mapping, allocations]) assert.match(field.value, /^[a-f0-9]{64}$/);
      assert.equal(allocations.end, frame.length);
    } else {
      assert.equal(attested, 0, 'Unexpected native open attestation flag');
      assert.equal(rootIdentity.end + 1, frame.length);
    }
    appendFileSync(receipt, JSON.stringify({ groupId, generation, cwd: cwd.value, rootIdentity: rootIdentity.value, sequence,
      epoch: Number(epoch), responseBytes: frame.length, attested: attested === 1, providerPid: pid, hostPid: process.pid, threadId }) + '\n');
    const barrier = new URL(gate);
    barrier.searchParams.set('pid', String(process.pid));
    void fetch(barrier).then(async released => {
      await released.arrayBuffer();
      assert(released.ok, 'The disposable native open response was not released');
      Reflect.apply(emit, stream, ['data', frame]);
    }).catch(error => { Reflect.apply(emit, stream, ['error', error]); });
    return true;
  } });
}

// Both the preloaded runtime and trusted extension share the native child process prototype.
// Do not match arbitrary child processes, and do not replace or wrap the installed executable.
const prototype = ChildProcess.prototype as ChildProcess & { spawn(options: unknown): unknown };
prototype.spawn = new Proxy(prototype.spawn, { apply(spawn, child: ChildProcess, args) {
  const result = Reflect.apply(spawn, child, args);
  if (child.spawnfile && basename(child.spawnfile) === basename(expectedProvider) &&
      realpathSync.native(child.spawnfile) === expectedProvider) {
    if (observer && child.spawnargs.length === 2 && child.spawnargs[1] === '--discover') observeDiscoveryPipe(child, observer);
    else if (receipt && gate && child.spawnargs.length === 1) holdOpenReplies(child, receipt, gate);
  }
  return result;
} });
