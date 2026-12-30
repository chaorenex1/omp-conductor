import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InstalledFixture, LiveEvidence } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { Driver } from './p0-driver.ts';

// Settings.init is process-wide; use a disposable profile in each subprocess.
test.each([[true, 0], [false, -1]] as const)('native settings follow the project, overlays and live reload (isolation=%s, depth=%s)', (enabled, depth) => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-settings-test-'));
  try {
    const agent = join(root, 'agent');
    mkdirSync(agent);
    writeFileSync(join(agent, 'config.yml'), JSON.stringify({ task: {
      maxConcurrency: 13, maxRecursionDepth: depth, batch: false, steps: true, pendingJobs: 'handoff', isolation: { enabled },
    } }));
    const project = join(root, 'first', '.omp');
    mkdirSync(project, { recursive: true });
    mkdirSync(join(root, 'next'));
    writeFileSync(join(project, 'config.yml'), JSON.stringify({ task: { maxConcurrency: 17 } }));
    writeFileSync(join(root, 'overlay.yml'), '{"task":{"maxIdleAgents":5}}');
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '--preload', './bin/shared-hooks.ts', '-e', `
      import assert from 'node:assert/strict';
      import { join } from 'node:path';
      import { writeFileSync } from 'node:fs';
      import { cfgTaskBatch, cfgTaskSteps, cfgTaskMaxConcurrency, cfgTaskMaxIdleAgents, cfgTaskPendingJobs,
        cfgTaskIsolationEnabled, cfgTaskMaxRecursionDepth } from '@oh-my-pi/pi-coding-agent/task/settings';
      import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
      const root = process.env.TEST_ROOT;
      const settings = await Settings.init({ cwd: join(root, 'first') });
      assert.equal(settings.getCwd(), join(root, 'first'));
      assert.equal(cfgTaskIsolationEnabled.get(settings), ${enabled});
      assert.equal(cfgTaskMaxRecursionDepth.get(settings), ${depth});
      assert.equal(cfgTaskBatch.get(settings), false);
      assert.equal(cfgTaskSteps.get(settings), true);
      assert.equal(cfgTaskPendingJobs.get(settings), 'handoff');
      assert.equal(cfgTaskMaxConcurrency.get(settings), 17);
      assert.equal(cfgTaskMaxIdleAgents.get(settings), 5);
      const nested = settings.overlay({}, { derived: true });
      const next = join(root, 'next');
      const config = join(root, 'agent', 'config.yml');
      writeFileSync(config, JSON.stringify({ task: { maxConcurrency: 19, isolation: { enabled: ${!enabled} } } }));
      await settings.reloadFromDisk({ includeParents: true });
      for (const clone of [await settings.cloneForCwd(next), await nested.cloneForCwd(next)]) {
        assert.equal(clone.getCwd(), next);
        assert.equal(cfgTaskMaxConcurrency.get(clone), 19);
        assert.equal(cfgTaskIsolationEnabled.get(clone), ${!enabled});
        assert.equal(cfgTaskMaxRecursionDepth.get(clone), 2);
        assert.equal(cfgTaskMaxIdleAgents.get(clone), 5);
      }
      writeFileSync(config, JSON.stringify({ task: { maxRecursionDepth: 1 } }));
      await settings.reloadFromDisk({ includeParents: true });
      assert.equal(cfgTaskMaxRecursionDepth.get(settings), 1);
    `], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, PI_CODING_AGENT_DIR: agent, OMP_PROFILE: '', PI_PROFILE: '',
        PI_CONFIG_FILES: join(root, 'overlay.yml'), TEST_ROOT: root },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);

test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1')('installed plugins, project and CLI extensions share a native session with Conductor', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-extensions-'));
  const evidence = new LiveEvidence(root, 'extension-command');
  const fixture = new InstalledFixture(evidence, { persistent: true });
  const driver = new Driver(fixture, () => { throw new Error('A local extension command must not reach the model'); });
  try {
    fixture.env.OMP_DAEMON_DIR = join(fixture.dir, 'daemon');
    const plugins = join(fixture.dir, '.omp', 'plugins');
    const entry = join(plugins, 'node_modules', 'session-catalog');
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(plugins, 'omp-plugins.lock.json'), JSON.stringify({
      plugins: { 'session-catalog': { version: '1.0.0', enabled: true, enabledFeatures: null } }, settings: {},
    }));
    writeFileSync(join(entry, 'package.json'), JSON.stringify({
      name: 'session-catalog', version: '1.0.0', omp: { extensions: ['./catalog.ts'] },
    }));
    writeFileSync(join(entry, 'catalog.ts'), `
      export default function catalog(pi) {
        pi.registerCommand('session-catalog', { handler(args, ctx) {
          const names = pi.getCommands().filter(c => c.source === 'extension').map(c => c.name);
          ctx.ui.notify('Catalog: ' + names.join(',') + '; tools: ' + pi.getActiveTools().join(','), 'info');
        } });
      }
    `);
    const project = join(fixture.cwd, '.omp', 'extensions');
    mkdirSync(project, { recursive: true });
    const cli = join(fixture.dir, 'cli.ts');
    const hook = join(fixture.dir, 'hook.ts');
    const overlay = join(fixture.dir, 'overlay.yml');
    writeFileSync(overlay, JSON.stringify({ task: { maxRecursionDepth: 0 } }));
    for (const [path, name] of [[join(project, 'local.ts'), 'local-command'], [cli, 'cli-command'], [hook, 'hook-command']] as const) {
      writeFileSync(path, `export default pi => pi.registerCommand('${name}', { handler(_, ctx) { ctx.ui.notify('${name}', 'info'); } });`);
    }
    await liveRpc({ cwd: fixture.dir, env: fixture.env, args: () => [...fixture.args(), '--config', overlay,
      '-e', cli, '--hook', hook, '--agent-name', 'catalog', '--system-prompt', 'Session base', '--append-system-prompt', 'Session appendix'] },
    evidence, '/session-catalog status', { local: true, deadline: 10000 });
    const frames = evidence.trace.filter(row => row.event === 'rpc-frame').map(row => row.frame);
    const catalog = frames.find(frame => frame && typeof frame === 'object' && String(Reflect.get(frame, 'message')).startsWith('Catalog:'));
    if (!catalog || typeof catalog !== 'object') throw new Error(`Missing command output: ${JSON.stringify(frames)}`);
    const [commands, tools] = String(Reflect.get(catalog, 'message')).split('; tools: ');
    for (const name of ['local-command', 'cli-command', 'hook-command', 'team', 'workspace']) expect(commands!.split(/,|: /)).toContain(name);
    expect(tools!.split(',')).toContain('board');
    expect(tools!.split(',')).not.toContain('task');
  } finally {
    driver.stop();
    fixture.clean();
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
