// OMP_CONDUCTOR_LIVE=1 bun tests/event-wake-benchmark.ts [both|local|isolated] [idle-ms=1500]
import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceOwner } from '../src/host/dispatch.ts';
import { consumerWake } from '../src/host/wakes.ts';
import type { FeedbackRecord } from '../src/planning/control.ts';
import { processStopped } from '../src/storage/process-identity.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { branch, initialize, originalText, startOwner, tracked } from './p2-restore-fixture.ts';

const [, , selection = 'local', duration = '1500'] = process.argv;
const idleMs = Number(duration);
assert(process.env.OMP_CONDUCTOR_LIVE === '1', 'Set OMP_CONDUCTOR_LIVE=1 to use the real native workspace provider.');
assert(selection === 'local' || selection === 'isolated' || selection === 'both', 'Expected both, local or isolated');
assert(Number.isInteger(idleMs) && idleMs >= 1250 && idleMs <= 10_000, 'Expected idle-ms between 1250 and 10000');
const modes: readonly ('local' | 'isolated')[] = selection === 'both' ? ['local', 'isolated'] : [selection];
const main = 'benchmark-main';
const ctx = { getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
const pollMs = 150;
const latestBoard = 'SELECT id, format, snapshot FROM goals ORDER BY id DESC LIMIT 1';

function meter() {
  const query = Database.prototype.query;
  const parse = JSON.parse;
  let fetched: string | undefined;
  const totals = { boardReads: 0, boardRows: 0, decodes: 0, decodedBytes: 0, decodeMs: 0, dataVersionReads: 0, signalReads: 0 };
  // Bun's fast SQLite accessors are statement instance methods, not prototype methods.
  Database.prototype.query = function (this: Database, sql: string) {
    const stmt = query.call(this, sql);
    const board = sql.trim() === latestBoard;
    const version = /^PRAGMA data_version$/i.test(sql.trim());
    const signals = /\bFROM workspace_signals\b/i.test(sql);
    if (!board && !version && !signals) return stmt;
    return new Proxy(Object.create(Object.getPrototypeOf(stmt)) as typeof stmt, {
      get(_target, key) {
        const method: unknown = Reflect.get(stmt, key);
        if (typeof method !== 'function') return method;
        if (key !== 'get' && key !== 'all') return method.bind(stmt);
        return (...args: unknown[]) => {
          const result: unknown = Reflect.apply(method, stmt, args);
          if (board && key === 'get') {
            totals.boardReads++;
            fetched = (result as { snapshot: string } | null)?.snapshot;
            if (fetched !== undefined) totals.boardRows++;
          } else if (version) totals.dataVersionReads++;
          else if (signals) totals.signalReads++;
          return result;
        };
      },
    });
  } as typeof Database.prototype.query;
  JSON.parse = (text, reviver) => {
    if (fetched === undefined || text !== fetched) return parse(text, reviver);
    fetched = undefined;
    totals.decodes++;
    totals.decodedBytes += Buffer.byteLength(text);
    const started = performance.now();
    try { return parse(text, reviver); }
    finally { totals.decodeMs += performance.now() - started; }
  };
  return {
    start(nativeStatusCount: () => number) {
      const counts = { ...totals };
      const statuses = nativeStatusCount();
      const cpu = process.cpuUsage();
      const started = performance.now();
      return () => {
        const used = process.cpuUsage(cpu);
        return { wallMs: performance.now() - started, userCpuUs: used.user, systemCpuUs: used.system,
          boardReads: totals.boardReads - counts.boardReads, boardRows: totals.boardRows - counts.boardRows,
          decodes: totals.decodes - counts.decodes, decodedBytes: totals.decodedBytes - counts.decodedBytes,
          decodeMs: totals.decodeMs - counts.decodeMs, dataVersionReads: totals.dataVersionReads - counts.dataVersionReads,
          signalReads: totals.signalReads - counts.signalReads, nativeStatusReads: nativeStatusCount() - statuses };
      };
    },
    [Symbol.dispose]() { Database.prototype.query = query; JSON.parse = parse; },
  };
}

async function measure(mode: 'local' | 'isolated', strategy: 'owner-observe' | 'controlled-150ms') {
  using counters = meter();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-event-bench-')));
  let db: WorkspaceStore | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let owner: WorkspaceOwner | undefined;
  try {
    initialize(root);
    const store = db = openWorkspaceStore(root, mode);
    store.start('Benchmark a quiet workspace and real Main feedback');
    owner = startOwner(store, root, 'benchmark-owner');
    const { lease } = owner;
    store.mutate(board => { board.hostMainSid = main; }, lease);
    const provider = await owner.ensureProvider();
    const mounted = await recoverGroup(store, provider, branch);
    const file = join(mounted.cwd, tracked);
    assert.equal(readFileSync(file, 'utf8'), originalText);
    const registration = store.view().workspace!.provider!;
    const { backend } = await provider.status();
    const status = provider.status.bind(provider);
    let nativeStatusReads = 0;
    provider.status = () => { nativeStatusReads++; return status(); };
    const readNativeCount = () => nativeStatusReads;
    const sqlite = store.read((_board, sql) => ({
      version: sql.query('SELECT sqlite_version() AS version').get(),
      journal: sql.query('PRAGMA journal_mode').get(),
      pageSize: sql.query('PRAGMA page_size').get(),
    }), lease);
    const initial = Promise.withResolvers<void>();
    let pollingCursor = 0;
    let ticks = 0;
    let pending: { text: string; resolve: (visible: { record: FeedbackRecord; at: number }) => void } | undefined;
    const deliver = (record: FeedbackRecord) => {
      if (pending && record.text === pending.text) pending.resolve({ record, at: performance.now() });
    };
    const lifecycle = counters.start(readNativeCount);
    if (strategy === 'owner-observe') {
      owner.observe(ctx, deliver, () => initial.resolve());
      await waitFor(initial.promise, 'initial owner projection');
      await owner.subscribeRealInputs().flush();
      // Isolate warm idle from the initial file scan's last committed progress wake.
      await Bun.sleep(75);
    } else {
      // Checked-in dispatch.ts at 6423a0d read the board before and after
      // reconciliation, then ran consumerWake (another snapshot decode) each 150 ms
      // with no children, notice overlay or sync backlog. Replay just that idle
      // projection on the same storage format, not the old bundled implementation.
      store.view();
      const pulse = () => {
        ticks++;
        store.view();
        const board = store.view();
        for (const record of board.control?.feedback ?? []) if (record.feedbackId > pollingCursor) {
          if (!record.delivered) deliver(record);
          pollingCursor = record.feedbackId;
        }
        consumerWake(store, lease);
      };
      timer = setInterval(pulse, pollMs);
      pulse();
    }

    const takeIdle = counters.start(readNativeCount);
    const firstIdleTick = ticks;
    await Bun.sleep(idleMs);
    const idle = takeIdle();
    const idleTicks = ticks - firstIdleTick;
    if (strategy === 'owner-observe') {
      assert.equal(idle.boardReads, 0, 'Quiescent owner decoded control snapshots');
      assert.equal(idle.decodedBytes, 0);
      assert.equal(idle.nativeStatusReads, 0, 'Quiescent owner polled the native provider without a waiting branch');
      assert(idle.dataVersionReads > 0, 'Measurement did not see a live lightweight SQLite repair poll');
    } else {
      assert(idleTicks > 0, 'The polling control did not run');
      assert.equal(idle.boardReads, idleTicks * 3);
      assert.equal(idle.boardReads, idle.decodes, 'The measurement missed a control snapshot decode');
      assert(idle.decodedBytes > 0);
    }

    const events = [];
    for (let sample = 0; sample !== 3; sample++) {
      const notice = Promise.withResolvers<{ record: FeedbackRecord; at: number }>();
      const text = `Main benchmark change ${sample + 1}`;
      pending = { text, resolve: notice.resolve };
      const started = performance.now();
      const committed = submitUserFeedback(store, main, text, 'direction');
      const committedBy = performance.now();
      const observed = await waitFor(notice.promise, `feedback #${committed.feedbackId}`);
      assert.equal(observed.record.feedbackId, committed.feedbackId);
      events.push({ feedbackId: committed.feedbackId, writeToVisibleMs: observed.at - started,
        commitReturnedToVisibleMs: observed.at - committedBy });
    }
    clearInterval(timer);
    await owner.drain(ctx);
    const total = lifecycle();
    assert(processStopped(registration.pid!, registration.identity!), 'The measured provider did not exit');
    assert(!existsSync(file), 'The measured mount is still readable');
    const saved = store.view().workspace!;
    assert.equal(saved.provider, undefined);
    assert.equal(saved.coordinator, undefined);
    assert.equal(saved.cleanupProgress?.stage, 'released');
    let afterClose: ReturnType<typeof lifecycle> | undefined;
    if (strategy === 'owner-observe') {
      const takeAfterClose = counters.start(readNativeCount);
      // Any surviving repair or native probe timer has a real opportunity to fire.
      await Bun.sleep(1_100);
      afterClose = takeAfterClose();
      assert.equal(afterClose.boardReads + afterClose.dataVersionReads + afterClose.signalReads + afterClose.nativeStatusReads, 0,
        'The retired owner still reads the control database or native provider');
    }
    console.log(JSON.stringify({ type: 'event-wake-sample', mode, strategy, backend, sqlite,
      blueprint: 'real SQLite, one mounted group, three Main feedback commits',
      pollMs: strategy === 'controlled-150ms' ? pollMs : undefined, idleTicks, idle, lifecycle: total, afterClose, events }));
    owner = undefined;
  } finally {
    clearInterval(timer);
    try { await owner?.drain(ctx); }
    finally { db?.close(); rmSync(root, { recursive: true, force: true }); }
  }
}

async function waitFor<T>(result: Promise<T>, label: string): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timeout = setTimeout(() => expired.reject(Error(`No observed ${label}`)), 5_000);
  try { return await Promise.race([result, expired.promise]); }
  finally { clearTimeout(timeout); }
}

const pkg = JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
console.log(JSON.stringify({ type: 'event-wake-environment', bun: Bun.version, os: process.platform, release: release(), arch: process.arch,
  cpu: cpus()[0]?.model, memoryBytes: totalmem(), omp: pkg.dependencies['@oh-my-pi/pi-coding-agent'], idleMs,
  note: 'CPU includes measurement hooks and this Bun process’s workers, not the native provider process.' }));
for (const mode of modes) {
  const order = mode === 'local' ? ['controlled-150ms', 'owner-observe'] as const : ['owner-observe', 'controlled-150ms'] as const;
  for (const strategy of order) await measure(mode, strategy);
}
