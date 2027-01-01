import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import type { Route } from '../../src/host/route.ts';
import type { Board } from '../../src/planning/model.ts';
import type * as Control from '../../src/storage/control-db.ts';
import type * as Provider from '../../src/workspace/provider.ts';
import type { WorkspaceFileObservation, WorkspaceStats, WorkspaceStatus } from '../../src/workspace/workspace.ts';

export type ProviderObservation = { status: WorkspaceStatus; stats: WorkspaceStats;
  files?: (WorkspaceFileObservation | null)[]; observerPid: number };

type Delivery = { route: Route; used: boolean; refused?: boolean; admittedSid?: string };
type Routes = { starting: ReadonlyMap<string, Delivery> };
const routing = Symbol.for('omp-conductor.shared.routing');

// Explicitly loaded only by the disposable fixture. Use the shared routing
// state, which intentionally crosses the installed extension/preload module
// registries. Do not intercept module prototypes, consume or modify a route.
export default function observeInstalledOwner(pi: ExtensionAPI) {
  const { VFS_OBSERVE_MODULE: modulePath, VFS_OBSERVE_ROOT: root,
    VFS_OBSERVE_ENDPOINT: endpoint, VFS_OBSERVE_TOKEN: token } = process.env;
  if (!modulePath || !root || !endpoint || !token) return;
  let stop: (() => void) | undefined;
  pi.on('session_start', async (_event, ctx) => {
    if (ctx.agent.kind !== 'main' || relative(root, ctx.cwd) !== '') return;
    assert(process.env.OMP_CONDUCTOR_ROOT && relative(root, process.env.OMP_CONDUCTOR_ROOT) === '');
    const { connectCoordinatorProvider } = await import(pathToFileURL(modulePath).href) as typeof Provider;
    const { controlGoal } = await import(pathToFileURL(join(dirname(modulePath), '..', 'storage', 'control-db.ts')).href) as typeof Control;
    const parent = ctx.agent.id;
    const parentSid = ctx.sessionManager.getSessionId();
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      if (request.method !== 'POST' || new URL(request.url).pathname !== `/${token}`) return new Response(null, { status: 404 });
      const routes = Reflect.get(globalThis, routing) as Routes | undefined;
      const active = routes && [...routes.starting.values()].filter(({ route, used, admittedSid, refused }) =>
        route.kind === 'coordinator' && route.parent === parent && route.parentSid === parentSid &&
        relative(root, route.parentCwd) === '' && used && admittedSid && !refused);
      if (active?.length !== 1) return new Response('The fixture does not have exactly one admitted coordinator route', { status: 409 });
      const delivery = active[0]!;
      const { route, admittedSid } = delivery;
      assert(route.kind === 'coordinator' && admittedSid);
      try {
        const registration = () => {
          assert.equal(routes?.starting.get(route.member), delivery, 'The admitted native route has ended');
          assert(delivery.used && !delivery.refused && delivery.admittedSid === admittedSid);
          using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
          const record = controlGoal(db, route.goalId);
          assert(record, 'No persisted registration for the admitted route');
          const { board } = JSON.parse(record.snapshot) as { board: Board };
          const workspace = board.workspace;
          const launch = workspace?.coordinatorLaunch;
          assert(board.hostMainSid === parentSid && workspace?.goalId === route.goalId && workspace.runEpoch === route.lease.runEpoch &&
            workspace.coordinator?.session === admittedSid && !workspace.coordinator.preparing && workspace.coordinatorMember === route.member &&
            launch?.phase === 'admitted' && launch.parent === parent && launch.member === route.member && launch.callId === route.callId &&
            launch.itemIndex === route.itemIndex && launch.runEpoch === workspace.runEpoch && launch.cwd === route.cwd &&
            workspace.provider?.state === 'mounted', 'The provider registration no longer belongs to this native launch');
          const { instance, pid, mountRoot, rootIdentity } = workspace.provider;
          return { instance, pid, mountRoot, rootIdentity, epoch: workspace.runEpoch };
        };
        const { group, paths } = await request.json() as { group?: string; paths?: string[] };
        const expected = registration();
        const provider = connectCoordinatorProvider(route.provider);
        try {
          assert(provider.stats);
          const status = await provider.status();
          assert.deepEqual({ instance: status.instance, pid: status.pid, mountRoot: status.mountRoot,
            rootIdentity: status.rootIdentity, epoch: status.epoch }, expected);
          const stats = await provider.stats();
          assert(!paths || (group && Object.hasOwn(status.views, group) && paths.every(path =>
            /^(?:src\/vfs-delivery\.txt|scan\/(?:selected|ignored\/private)\.ts|fault\/unreadable\.txt|vfs_(?:alpha|use)\.go)$/.test(path))));
          const files = group && paths ? await provider.inspect(group, paths) : undefined;
          assert.deepEqual(registration(), expected);
          return Response.json({ status, stats, files, observerPid: process.pid } satisfies ProviderObservation);
        } finally { provider.disconnect(); }
      } catch (error) {
        return new Response(error instanceof Error ? error.message : String(error), { status: 500 });
      }
    } });
    server.unref();
    stop = () => { server.stop(true); };
    writeFileSync(endpoint, new URL(`/${token}`, server.url).href, { flag: 'wx', mode: 0o600 });
  });
  pi.on('session_shutdown', () => stop?.());
}
