import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Settings.init is process-wide. Give this process its own global store, including agent.db.
test.each([[true, 3], [false, -1], [undefined, 1]] as const)('global isolation %s and depth %s ignore project settings', (enabled, depth) => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-settings-test-'));
  try {
    const agent = join(root, 'agent');
    mkdirSync(agent);
    const flag = enabled === undefined ? '' : `    enabled: ${enabled}\n`;
    writeFileSync(join(agent, 'config.yml'),
      `task:\n  maxConcurrency: 13\n  maxRecursionDepth: ${depth}\n  peerMessaging: false\n  isolation:\n    apply: true\n${flag}`);
    for (const dir of ['first', 'next']) {
      const project = join(root, dir, '.omp');
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, 'config.yml'), `task:\n  maxConcurrency: 17\n  isolation:\n    enabled: ${!enabled}\n`);
      writeFileSync(join(project, 'settings.json'), '{"task":{"maxIdleAgents":5}}');
    }
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import assert from 'node:assert/strict';
      import { join } from 'node:path';
      import { writeFileSync } from 'node:fs';
      import { cfgTaskMaxConcurrency, cfgTaskMaxIdleAgents, cfgTaskPendingJobs, cfgTaskIsolationEnabled,
        cfgTaskMaxRecursionDepth, cfgTaskPeerMessaging } from '@oh-my-pi/pi-coding-agent/task/settings';
      import { globalSession } from './bin/session.ts';
      const root = process.env.TEST_ROOT;
      const { settings, close, isolated } = await globalSession(join(root, 'first'));
      const expected = ${enabled ?? 'cfgTaskIsolationEnabled.definition.default'};
      assert.equal(isolated, expected);
      assert.equal(cfgTaskIsolationEnabled.get(settings), false);
      assert.equal(cfgTaskMaxRecursionDepth.get(settings), ${depth === 1 ? 2 : depth});
      assert.equal(cfgTaskPeerMessaging.get(settings), false);
      assert.equal(settings.getCwd(), join(root, 'first'));
      assert.equal(cfgTaskMaxConcurrency.get(settings), 13);
      assert.equal(settings.getProvenance(cfgTaskMaxIdleAgents), 'default');
      assert.equal(cfgTaskPendingJobs.get(settings), 'block');
      const child = settings.overlay({}, { derived: true });
      writeFileSync(join(root, 'agent', 'config.yml'), 'task:\\n  maxConcurrency: 19\\n  isolation:\\n    apply: true\\n    enabled: ' + !expected + '\\n');
      await settings.reloadFromDisk({ includeParents: true });
      const next = join(root, 'next');
      const clone = await settings.cloneForCwd(next);
      assert.equal(clone.getCwd(), next);
      assert.equal(cfgTaskMaxConcurrency.get(clone), 19);
      assert.equal(cfgTaskPeerMessaging.get(clone), cfgTaskPeerMessaging.definition.default);
      assert.equal(clone.getProvenance(cfgTaskMaxIdleAgents), 'default');
      assert.equal(cfgTaskIsolationEnabled.get(clone), false);
      assert.equal(cfgTaskPendingJobs.get(clone), 'block');
      const nested = await child.cloneForCwd(next);
      assert.equal(cfgTaskMaxConcurrency.get(nested), 19);
      await settings.reloadForCwd(next);
      assert.equal(cfgTaskMaxConcurrency.get(settings), 19);
      assert.equal(cfgTaskMaxRecursionDepth.get(settings), 2);
      assert.equal(cfgTaskMaxConcurrency.get(child), 19);
      assert.equal(settings.getProvenance(cfgTaskMaxIdleAgents), 'default');
      assert.equal(cfgTaskIsolationEnabled.get(child), false);
      assert.equal(cfgTaskPendingJobs.get(child), 'block');
      close();
    `], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, PI_CODING_AGENT_DIR: agent, OMP_PROFILE: '', PI_PROFILE: '',
        PI_CONFIG_FILES: join(root, 'first', '.omp', 'config.yml'), TEST_ROOT: root },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
