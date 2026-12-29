import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { Readable } from 'node:stream';
import { clearTimeout, setTimeout } from 'node:timers';
import { discoveryFenceProtocol, providerPath } from '../../bin/workspace-component.mjs';

export type DiscoveryRequest = { root: string; rootIdentity?: string; volume?: string; journal?: string; cursor?: string };
export type DiscoverySource = Readonly<{ instance: string; rootIdentity: string; volume: string; journal: string; rules: 1 }>;
export const DiscoveryFlag = { subtree: 1, directory: 2, unclosed: 4, uncertainMembership: 8 } as const;
export type DiscoveryCandidate = { path: string; fileId: string; parentId: string; flags: number };
type DiscoveryBatch = { source: DiscoverySource; from: string; cursor: string; candidates: DiscoveryCandidate[] };
export type DiscoveryReady = DiscoveryBatch & { type: 'ready'; gap: string };
export type DiscoveryEvents = DiscoveryBatch & { type: 'events' };
export type DiscoveryLoss = { type: 'loss'; source: DiscoverySource; reason: string };
export type DiscoveryMessage = DiscoveryReady | DiscoveryEvents | DiscoveryLoss;
export type DiscoveryFence = { type: 'fence'; source: DiscoverySource; gap: string };
export type DiscoverySession = { ready: Promise<DiscoveryReady>; fence(): Promise<DiscoveryFence>; close(): Promise<void> };
type WireMessage = DiscoveryMessage | (DiscoveryFence & { id: number });

const maxFrame = 1024 * 1024;
const maxCandidates = 4096;
const maxFenceId = 0xffffffff;
const utf8 = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });

function invalid(detail: string): never {
  throw new Error(`Invalid workspace discovery ${detail}.`);
}

function requestLine(request: DiscoveryRequest, instance: string) {
  const { root, rootIdentity = '', volume = '', journal = '', cursor = '' } = request;
  if (!isAbsolute(root) || ((volume || journal || cursor) && !(rootIdentity && volume && journal && cursor))) invalid('request');
  const fields = [instance, root, rootIdentity, volume, journal, cursor];
  const header = 'OMP-DISCOVERY\t1';
  if (header.length + 1 + fields.reduce((size, field) => size + 1 + 2 * Buffer.byteLength(field), 0) > maxFrame)
    invalid('request size');
  return `${header}\t${fields.map(field => {
    const bytes = Buffer.from(field);
    if (field.includes('\0') || utf8.decode(bytes) !== field) invalid('request text');
    return bytes.toString('hex');
  }).join('\t')}\n`;
}

function text(field: string) {
  if (field.length % 2 || /[^0-9a-f]/.test(field)) invalid('text field');
  const result = utf8.decode(Buffer.from(field, 'hex'));
  if (result.includes('\0')) invalid('text field');
  return result;
}

function number(field: string, limit: number) {
  const n = Number(field);
  if (!Number.isInteger(n) || n < 0 || n > limit || String(n) !== field) invalid('numeric field');
  return n;
}

function decode(line: Buffer, instance: string): WireMessage {
  const fields = line.toString('latin1').split('\t', 11 + 4 * maxCandidates);
  if (fields.length < 7 || text(fields[1]) !== instance || fields[2] !== '1') invalid('message source');
  const source: DiscoverySource = {
    instance, rules: 1, rootIdentity: text(fields[3]), volume: text(fields[4]), journal: text(fields[5]),
  };
  const type = fields[0];
  if (type === 'loss') {
    if (fields.length !== 7 || !fields[6]) invalid('loss report');
    return { type, source, reason: text(fields[6]) };
  }
  if (type === 'fence') {
    if (fields.length !== 8) invalid('fence response');
    const id = number(fields[6], maxFenceId);
    if (!id) invalid('fence identifier');
    return { type, source, id, gap: text(fields[7]) };
  }
  if (type !== 'ready' && type !== 'events') invalid('message type');
  const offset = type === 'ready' ? 10 : 9;
  if (fields.length < offset || !source.rootIdentity || !source.volume) invalid('batch header');
  const from = text(fields[6]), cursor = text(fields[7]);
  const gap = type === 'ready' ? text(fields[8]) : '';
  if (((from || cursor) && !source.journal) ||
      (type === 'events' && Boolean(from) !== Boolean(cursor)) ||
      (type === 'ready' && !gap && !(from && cursor))) invalid('batch coverage');
  const count = number(fields[offset - 1], maxCandidates);
  if (fields.length !== offset + 4 * count) invalid('candidate count');
  const candidates: DiscoveryCandidate[] = [];
  for (let at = offset; at < fields.length; at += 4) {
    const path = text(fields[at]), fileId = text(fields[at + 1]), parentId = text(fields[at + 2]);
    const flags = number(fields[at + 3], 15);
    if (path ? /(?:^|\/)\.{1,2}(?:\/|$)|^\/|\/$|\/\//.test(path) ||
        (process.platform === 'win32' && /\\|:/.test(path)) :
      !(fileId || parentId || (flags & DiscoveryFlag.subtree))) invalid('candidate path');
    candidates.push({ path, fileId, parentId, flags });
  }
  return type === 'ready' ? { type, source, from, cursor, gap, candidates } : { type, source, from, cursor, candidates };
}

async function* frames(output: Readable) {
  let partial: Buffer | undefined;
  let received = 0;
  for await (const chunk of output as AsyncIterable<Buffer>) {
    for (let at = 0; at < chunk.length;) {
      const newline = chunk.indexOf(10, at);
      const end = newline < 0 ? chunk.length : newline;
      const total = received + end - at;
      if (total >= maxFrame) invalid('frame size');
      if (!received && newline >= 0) {
        yield chunk.subarray(at, end);
      } else {
        if (!partial || partial.length < total) {
          const buffer = Buffer.allocUnsafe(Math.max(total, Math.min(maxFrame, (partial?.length ?? 512) * 2)));
          if (received) partial!.copy(buffer, 0, 0, received);
          partial = buffer;
        }
        chunk.copy(partial, received, at, end);
        received = total;
        if (newline >= 0) {
          yield partial.subarray(0, received);
          received = 0;
        }
      }
      at = end + 1;
    }
  }
  if (received) invalid('truncated frame');
}

/** Spawn the provider without probing/mounting. The caller owns the session until close settles. */
export function startDiscovery(request: DiscoveryRequest, onLive: (message: DiscoveryEvents | DiscoveryLoss) => void): DiscoverySession {
  const start = Promise.withResolvers<DiscoveryReady>();
  void start.promise.catch(() => {});
  const instance = crypto.randomUUID();
  let child: ChildProcessWithoutNullStreams;
  let requestFrame: string;
  try {
    requestFrame = requestLine(request, instance);
    child = spawn(providerPath(), ['--discover'], {
      env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      stdio: 'pipe', windowsHide: true,
    });
  } catch (error) {
    start.reject(error);
    return { ready: start.promise, fence: () => Promise.reject(error), close: () => Promise.resolve() };
  }

  let source: DiscoverySource | undefined;
  let closing: Promise<void> | undefined;
  let closeError: Error | undefined;
  let fenceId = 0;
  let pendingFence: { id: number; reply: PromiseWithResolvers<DiscoveryFence>; timeout: NodeJS.Timeout } | undefined;
  let diagnostic = '';
  const exited = Promise.withResolvers<void>();
  child.once('close', () => exited.resolve());
  const startup = setTimeout(() => disconnected('Workspace discovery did not become ready.'), 30_000);
  function close(reason = 'Workspace discovery was closed.') {
    if (!closing) {
      clearTimeout(startup);
      closeError = new Error(reason);
      if (!source) start.reject(closeError);
      if (pendingFence) {
        clearTimeout(pendingFence.timeout);
        pendingFence.reply.reject(closeError);
        pendingFence = undefined;
      }
      const stop = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 1000);
      closing = exited.promise.finally(() => clearTimeout(stop));
      child.stdin.end();
    }
    return closing;
  }
  async function fence(): Promise<DiscoveryFence> {
    const { source } = await start.promise;
    if (closeError) throw closeError;
    if (!discoveryFenceProtocol) return { type: 'fence', source, gap: 'fsevents-write-coverage-unavailable' };
    if (pendingFence || fenceId === maxFenceId) invalid('fence request sequence');
    const id = ++fenceId;
    const reply = Promise.withResolvers<DiscoveryFence>();
    const timeout = setTimeout(() => disconnected('Workspace discovery did not complete its fence.'), 30_000);
    pendingFence = { id, reply, timeout };
    const command = Buffer.allocUnsafe(5);
    command[0] = 0x46; // F
    command.writeUInt32LE(id, 1);
    child.stdin.write(command);
    return reply.promise;
  }
  function disconnected(reason: string) {
    if (closing) return;
    void close(reason);
    if (source) onLive({ type: 'loss', source, reason });
  }
  child.once('error', error => disconnected(error.message));
  child.stdin.on('error', error => disconnected(error.message));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { diagnostic = (diagnostic + chunk).slice(-2048); });

  async function receive() {
    for await (const line of frames(child.stdout)) {
      if (closing) break;
      const message = decode(line, instance);
      if (message.type === 'loss') {
        disconnected(message.reason);
        return;
      }
      if (!source) {
        if (message.type !== 'ready') invalid('events before readiness');
        source = message.source;
        clearTimeout(startup);
        start.resolve(message);
      } else {
        if (message.type === 'ready' || source.rootIdentity !== message.source.rootIdentity ||
            source.volume !== message.source.volume || source.journal !== message.source.journal) invalid('source change');
        if (message.type === 'fence') {
          if (!pendingFence || pendingFence.id !== message.id) invalid('unexpected fence response');
          clearTimeout(pendingFence.timeout);
          pendingFence.reply.resolve({ type: 'fence', source, gap: message.gap });
          pendingFence = undefined;
        } else {
          onLive(message);
        }
      }
    }
    if (!closing) disconnected(diagnostic.trim() || 'Workspace discovery closed its observation stream.');
  }
  void receive().catch(error => disconnected(error instanceof Error ? error.message : String(error)));
  child.stdin.write(requestFrame);
  return { ready: start.promise, fence, close };
}
