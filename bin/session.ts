import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { cfgModelRoleStorage } from '@oh-my-pi/pi-coding-agent/config/model-settings';
import { cfgWorkspaceAdditionalDirectories } from '@oh-my-pi/pi-coding-agent/session/context-settings';
import {
  cfgTaskBatch, cfgTaskCrossInstance, cfgTaskIsolationEnabled,
  cfgTaskMaxRecursionDepth, cfgTaskSpeculativeLaunch, cfgTaskPendingJobs,
  cfgTaskSteps,
} from '@oh-my-pi/pi-coding-agent/task/settings';
import { setExpertJobMode } from '../src/host/route.ts';

export async function globalSession(cwd: string, mode?: string) {
  // A persisted Settings reads .omp/config.yml and settings.json at its own cwd
  // even on reload. Give discovery an unused namespace, never the tool directory.
  // No directory, config copy or fallback file is created.
  delete process.env.PI_CONFIG_FILES;
  const scope = join(tmpdir(), `conductor-settings-${crypto.randomUUID()}`);
  const global = await Settings.init({ cwd: scope });
  if (global.getCwd() !== scope) throw new Error('OMP 设置已在其他作用域初始化，拒绝继承项目配置。');

  // cloneForCwd walks up every overlay to its root. A persisted root would
  // import the destination's project settings even in a non-ACP session.
  // Keep the parent live for global reloads, but clone only its memory projection.
  const parent = Settings.mirror({
    storage: global.getStorage(),
    cloneForCwd: target => global.grantAuthority().cloneForCwd(target),
    write() { throw new Error('全局配置镜像只读，请在会话层修改设置。'); },
    async refresh(request) {
      if (request.op === 'reloadForCwd') throw new Error('全局配置镜像不能切换到项目目录。');
      if (request.op === 'flush') await global.flush();
      else await global.reloadFromDisk();
      return global.mirrorState();
    },
  }, global.mirrorState());
  const settings = parent.overlay();
  const applyTaskDepth = () => {
    const depth = cfgTaskMaxRecursionDepth.get(global);
    cfgTaskMaxRecursionDepth.override(settings, depth < 0 ? depth : Math.max(2, depth));
  };
  const detach = global.onLayersChange(() => {
    parent.applyMirrorState(global.mirrorState());
    applyTaskDepth();
  });
  await settings.reloadForCwd(cwd);

  // Conductor owns both view modes. Do not let OMP create a second workspace for a child.
  const isolated = cfgTaskIsolationEnabled.get(global);
  cfgTaskIsolationEnabled.override(settings, false);
  cfgTaskBatch.override(settings, true);
  cfgTaskSteps.override(settings, false);
  // Main and the coordinator need two levels. Above that minimum, OMP's
  // configured recursion depth still applies to delegated native work.
  applyTaskDepth();
  cfgTaskSpeculativeLaunch.override(settings, false);
  cfgTaskCrossInstance.override(settings, false);
  cfgWorkspaceAdditionalDirectories.override(settings, []);
  setExpertJobMode(cfgTaskPendingJobs.get(global));
  cfgTaskPendingJobs.override(settings, 'block');
  if (cfgModelRoleStorage.get(settings) === 'project') cfgModelRoleStorage.override(settings, 'session');
  if (mode === 'rpc' || mode === 'rpc-ui' || (!mode && process.stdin.isTTY)) global.startWatching();
  return { settings, isolated, close() { detach(); global.stopWatching(); } };
}
