import assert from 'node:assert/strict';
import { relative } from 'node:path';
import { processIdentity, processOwnerState } from '../../src/storage/process-identity.ts';
import type { FanoutPhase } from './vfs-install-work.ts';
import type { ProcessOwner } from './vfs-measure.ts';

type Held = { index: number; phase: FanoutPhase; cwd: string; npm: ProcessOwner; lifecycle: ProcessOwner;
  enteredMs: number; releasedMs?: number };

/** Each live npm process waits in its own lifecycle child, never in a shared installation. */
export function fanoutGate(onChange: (event: Held) => void, onError: (cause: unknown) => void) {
  const expected = new Map<string, string>();
  const held = new Map<string, Held>();
  const path = `/${crypto.randomUUID()}`;
  const key = (index: number, phase: FanoutPhase) => `${index}:${phase}`;
  const assertActive = (owner: ProcessOwner) => {
    assert.equal(processOwnerState(owner.pid, owner.identity), 'active', `Lost exact lifecycle owner PID ${owner.pid}`);
  };
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const input = new URL(request.url);
    if (request.method !== 'GET' || input.pathname !== path) return new Response(null, { status: 404 });
    try {
      const value = input.searchParams.get('index');
      assert(value && /^[0-9]$/.test(value), 'Missing npm branch index');
      const index = Number(value);
      const phase = input.searchParams.get('phase');
      const cwd = input.searchParams.get('cwd');
      const pid = Number(input.searchParams.get('pid'));
      const npmPid = Number(input.searchParams.get('npmPid'));
      assert(phase === 'initial' || phase === 'reinstall');
      const id = key(index, phase);
      const root = expected.get(id);
      assert(root && cwd && relative(root, cwd) === '', `Install ${id} did not originate at its verified branch root`);
      assert(Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(npmPid) && npmPid > 0 && pid !== npmPid);
      const previous = held.get(id);
      if (previous) {
        assert.equal(previous.lifecycle.pid, pid);
        assert.equal(previous.npm.pid, npmPid);
        assertActive(previous.lifecycle);
        assertActive(previous.npm);
        return new Response(null, { status: previous.releasedMs === undefined ? 202 : 200 });
      }
      const row: Held = { index, phase, cwd, npm: { pid: npmPid, identity: processIdentity(npmPid) },
        lifecycle: { pid, identity: processIdentity(pid) }, enteredMs: performance.now() };
      const owners = [row.npm, row.lifecycle];
      for (const other of held.values()) for (const seen of [other.npm, other.lifecycle]) {
        assert(owners.every(owner => owner.pid !== seen.pid || owner.identity !== seen.identity), 'Two installs reused one live process');
      }
      held.set(id, row);
      onChange(row);
      return new Response(null, { status: 202 });
    } catch (cause) {
      onError(cause);
      return new Response(null, { status: 409 });
    }
  } });
  return {
    url: new URL(path, server.url),
    expect(index: number, phase: FanoutPhase, cwd: string) {
      const id = key(index, phase);
      assert(!expected.has(id), `Duplicate native install request ${id}`);
      expected.set(id, cwd);
    },
    get(index: number, phase: FanoutPhase) { return held.get(key(index, phase)); },
    active(indexes: readonly number[], phase: FanoutPhase) {
      return indexes.map(index => {
        const row = held.get(key(index, phase));
        assert(row && row.releasedMs === undefined, `Install ${index}:${phase} is not held`);
        assertActive(row.npm);
        assertActive(row.lifecycle);
        return row;
      });
    },
    release(indexes: readonly number[], phase: FanoutPhase) {
      const at = performance.now();
      for (const index of indexes) {
        const row = held.get(key(index, phase));
        assert(row && row.releasedMs === undefined);
        row.releasedMs = at;
      }
    },
    stop() { return server.stop(true); },
  };
}
