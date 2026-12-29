import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Settings.init is process-wide; use a disposable profile in each subprocess.
test.each([[true, 0], [false, -1]] as const)('global host settings survive cwd changes (isolation=%s, depth=%s)', (enabled, depth) => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-settings-test-'));
  try {
    const agent = join(root, 'agent');
    mkdirSync(agent);
    writeFileSync(join(agent, 'config.yml'), JSON.stringify({ task: {
      maxConcurrency: 13, maxRecursionDepth: depth, batch: false, steps: true, pendingJobs: 'handoff', isolation: { enabled },
    } }));
    for (const dir of ['first', 'next']) {
      const project = join(root, dir, '.omp');
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, 'config.yml'), JSON.stringify({ task: { maxConcurrency: 17, maxRecursionDepth: 9 } }));
      writeFileSync(join(project, 'settings.json'), '{"task":{"maxIdleAgents":5}}');
    }
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import assert from 'node:assert/strict';
      import { join } from 'node:path';
      import { writeFileSync } from 'node:fs';
      import { cfgTaskBatch, cfgTaskSteps, cfgTaskMaxConcurrency, cfgTaskMaxIdleAgents, cfgTaskPendingJobs,
        cfgTaskIsolationEnabled, cfgTaskMaxRecursionDepth } from '@oh-my-pi/pi-coding-agent/task/settings';
      import { globalSession } from './bin/session.ts';
      const root = process.env.TEST_ROOT;
      const entry = await globalSession(join(root, 'first'));
      const { settings, close } = entry;
      try {
        assert.equal(settings.getCwd(), join(root, 'first'));
        assert.equal(cfgTaskIsolationEnabled.get(settings), ${enabled});
        assert.equal(cfgTaskMaxRecursionDepth.get(settings), ${depth});
        assert.equal(cfgTaskBatch.get(settings), false);
        assert.equal(cfgTaskSteps.get(settings), true);
        assert.equal(cfgTaskPendingJobs.get(settings), 'handoff');
        assert.equal(cfgTaskMaxConcurrency.get(settings), 13);
        assert.equal(settings.getProvenance(cfgTaskMaxIdleAgents), 'default');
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
          assert.equal(clone.getProvenance(cfgTaskMaxIdleAgents), 'default');
        }
        writeFileSync(config, JSON.stringify({ task: { maxRecursionDepth: 1 } }));
        await settings.reloadFromDisk({ includeParents: true });
        assert.equal(cfgTaskMaxRecursionDepth.get(settings), 1);
      } finally { close(); }
    `], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, PI_CODING_AGENT_DIR: agent, OMP_PROFILE: '', PI_PROFILE: '',
        PI_CONFIG_FILES: join(root, 'first', '.omp', 'config.yml'), TEST_ROOT: root },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);
