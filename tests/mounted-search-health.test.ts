import { expect, test } from 'bun:test';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { registerMountedSearchHealth } from '../src/tools/mounted-search.ts';
import type { WorkspaceStatus } from '../src/workspace/workspace.ts';
import { alpha, alternate, beta, joinNativeTasks, mainScript, peer, startExperts, team, VfsOmp, work } from './fixtures/vfs-omp.ts';
import { faultMarker, healthyFile, sources, unreadableFile } from './fixtures/vfs-tools-sources.ts';
import { call, type Step, type ToolResult } from './p0-driver.ts';
import { arrived, native, rejected, run } from './p1-live-driver.ts';
import { installedPackage } from './team-acceptance-install.ts';
import { reportHandoff } from './team-installed-scenario.ts';

const launcher = process.env.OMP_CONDUCTOR_SEARCH_LAUNCHER;
// The pinned native grep silently skips unreadable input on this FUSE path.
const installed = test.skipIf(process.platform !== 'linux' || process.env.OMP_CONDUCTOR_LIVE !== '1' || !launcher);
const incomplete = /WORKSPACE_IO_FAULT:[^\r\n]*\bincomplete\b/i;
const healthNotice = /WORKSPACE_(?:IO_FAULT|RESOURCE|SEARCH_UNVERIFIED)/;
const readableMatch = `${faultMarker} healthy known match`;
const missingMatch = `${faultMarker} unreadable known match`;
const grep = (path: string, label: string, pattern = faultMarker) => call('grep', { path, pattern, gitignore: false }, label);

function complete(text: string, expected: string) {
  expect(text).toContain(expected);
  expect(text).not.toMatch(healthNotice);
}

test('a fresh mounted read refusal marks partial search incomplete, but does not poison a retry', async () => {
  type Event = { toolName: 'grep'; toolCallId: string; isError: boolean; content: { type: 'text'; text: string }[] };
  type Handler = (event: Event, ctx: ExtensionContext) => Promise<Pick<Event, 'isError' | 'content'> | undefined>;
  const hooks = new Map<string, Handler>();
  const pi = { on(name: string, handler: Handler) { hooks.set(name, handler); } } as unknown as ExtensionAPI;
  const view: WorkspaceStatus['views'][string] = {
    cwd: '/view', rootIdentity: 'branch', generation: 1, seq: 0, writableHandles: 0,
    checkpoint: { seq: 0, checkpointId: '', dirty: false, uncertain: false },
  };
  registerMountedSearchHealth(pi, async () => view);
  const ctx = {} as ExtensionContext;
  const partial = { type: 'text' as const, text: 'one matching line' };
  const grepResult: Event = { toolName: 'grep', toolCallId: 'first', isError: false, content: [partial] };
  await hooks.get('tool_call_final')!(grepResult, ctx);
  view.readRefusals = 1;
  const incomplete = await hooks.get('tool_result')!(grepResult, ctx);
  expect(incomplete?.isError).toBe(true);
  expect(incomplete?.content[0]?.text).toMatch(/WORKSPACE_RESOURCE:[^\n]+incomplete/);
  expect(incomplete?.content[1]).toEqual(partial);

  const retry = { ...grepResult, toolCallId: 'retry' };
  await hooks.get('tool_call_final')!(retry, ctx);
  expect(await hooks.get('tool_result')!(retry, ctx)).toBeUndefined();
});

installed('mounted grep qualifies empty and partial results only for fresh same-view read faults', async () => {
  const install = installedPackage(launcher!);
  const out = mkdtempSync(join(tmpdir(), 'conductor-search-health-'));
  const h = new VfsOmp(out, install, 'mounted-search-health');
  const failures: unknown[] = [];
  let objectPath: string | undefined;
  const withdrawn = join(h.fixture.dir, 'withdrawn-grep-blob');
  let fault: WorkspaceStatus | undefined;

  function* report(label: string, summary: string): Generator<Step, void, ToolResult> {
    const receipt = yield* run(reportHandoff(label, summary));
    expect(receipt.state).toBe('succeeded');
  }

  function restoreSource() {
    if (!objectPath) return;
    renameSync(withdrawn, objectPath);
    objectPath = undefined;
  }

  async function* faultedSearch(group: string, path: string, label: string, blob: string): AsyncGenerator<Step, string, ToolResult> {
    const before = await h.observe(`${label}-before`, group, [unreadableFile]);
    expect(before.status.views[group]!.ioFault).toBeUndefined();
    const unreadable = before.files?.[0];
    if (!unreadable) throw new Error(`${label}: no provider entry for ${unreadableFile}`);
    renameSync(blob, withdrawn);
    objectPath = blob;
    try {
      const result = yield grep(path, label);
      // Status is sampled before any direct read can manufacture the receipt.
      const after = (await h.observe(`${label}-after`, group)).status;
      const observed = after.views[group]!.ioFault;
      if (observed?.operation === 'read' && observed.fileId === unreadable.fileId) fault = after;
      expect(observed).toMatchObject({ operation: 'read', fileId: unreadable.fileId });
      expect(observed!.status).not.toBe(0);
      rejected(result, incomplete);
      const { text } = result;
      expect(text).not.toContain('WORKSPACE_SEARCH_UNVERIFIED');
      expect(text).not.toContain(missingMatch);
      return text;
    } finally { restoreSource(); }
  }

  try {
    h.seed({ 'vfs-probe.cjs': sources['vfs-probe.cjs']!, [healthyFile]: `${readableMatch}\n`, [unreadableFile]: `${missingMatch}\n` });
    h.commitSeed();
    const oid = h.fixture.git('rev-parse', `HEAD:${unreadableFile}`).trim();
    expect(oid).toMatch(/^[a-f0-9]{40,64}$/);
    const blob = join(h.fixture.cwd, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
    await h.run({
      Main: () => mainScript(h, async function* () {
        await arrived(h.driver, 'faulted-view-readable');
        complete(yield* native(grep(unreadableFile, 'unrouted-readable')), missingMatch);
        complete(yield* native(grep(unreadableFile, 'unrouted-empty', 'ABSENT_SEARCH_HEALTH_TOKEN')), 'No matches found');
      }),
      async *[team]() {
        yield* h.route(team);
        const spawned = yield* startExperts();
        yield* joinNativeTasks(h, spawned, [alpha, peer, beta], 'join-search-experts');
      },
      async *[alpha]() {
        yield* h.route(alpha);
        complete(yield* native(grep(healthyFile, 'mounted-healthy-complete')), readableMatch);
        complete(yield* native(grep(healthyFile, 'mounted-healthy-empty', 'ABSENT_SEARCH_HEALTH_TOKEN')), 'No matches found');
        await arrived(h.driver, 'faulted-view-readable');
        complete(yield* native(grep(healthyFile, 'unaffected-sibling')), readableMatch);
        await arrived(h.driver, 'unrouted-empty');
        const partial = yield* faultedSearch(work, 'fault', 'faulted-partial', blob);
        expect(partial).toContain('healthy.txt');
        expect(partial).toContain(readableMatch);
        yield* report('alpha-search-complete', 'Checked healthy results and preserved readable results alongside a fault.');
      },
      async *[peer]() {
        yield* h.route(peer);
        yield* report('peer-search-complete', 'Confirmed the existing same-branch route.');
      },
      async *[beta]() {
        yield* h.route(beta);
        await arrived(h.driver, `${peer}-directory`);
        await arrived(h.driver, 'mounted-healthy-empty');
        const empty = yield* faultedSearch(alternate, unreadableFile, 'faulted-empty', blob);
        expect(empty).toContain('No matches found');
        expect(empty).not.toContain(readableMatch);
        complete(yield* native(grep(healthyFile, 'faulted-view-readable')), readableMatch);
        const invalid = yield grep(healthyFile, 'native-validation-error', ' ');
        rejected(invalid, /Pattern must not be empty/);
        expect(invalid.text).not.toMatch(healthNotice);
        yield* report('beta-search-complete', 'Checked faulted, later readable, and invalid searches in the same view.');
      },
    }, 45_000);
  } catch (error) { failures.push(error); }
  try { restoreSource(); }
  catch (error) { failures.push(error); }
  try { await h.dispose(fault ? { fault } : undefined); }
  catch (error) { failures.push(error); }
  if (failures.length) throw new AggregateError(failures, `Mounted search regression evidence: ${h.evidence.dir}`);
  rmSync(out, { recursive: true, force: true });
}, 85_000);
