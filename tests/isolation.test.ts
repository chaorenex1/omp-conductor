import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Test the genuine native policy resolver in a fresh VM, without modifying the global profile.
test('native task uses directory routing while unrelated host isolation remains available', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'conductor-isolation-test-'));
  try {
    const root = join(import.meta.dir, '..');
    const run = Bun.spawnSync([process.execPath, '--no-env-file', '--preload', join(root, 'bin/shared-hooks.ts'), '-e', `
      import assert from 'node:assert/strict';
      import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
      import { cfgTaskBatch, cfgTaskSteps, cfgTaskIsolationEnabled, cfgTaskMaxRecursionDepth } from '@oh-my-pi/pi-coding-agent/task/settings';
      import { TaskTool } from '@oh-my-pi/pi-coding-agent/task';
      import { getBundledAgent } from '@oh-my-pi/pi-coding-agent/task/agents';
      import { resolveEffectiveSubagentPolicy } from '@oh-my-pi/pi-coding-agent/task/structured-subagent';
      import { registerNativeParent } from './src/host/route.ts';
      const cwd = process.env.TEST_CWD;
      const settings = Settings.isolated();
      cfgTaskIsolationEnabled.override(settings, true);
      cfgTaskMaxRecursionDepth.override(settings, -1);
      const agent = getBundledAgent('task');
      const params = { invocationKind: 'task', assignment: 'Read a fixture file', agent: 'task', isolation: { requested: true } };
      for (const [sid, depth] of [['native', -1], ['main', 0], ['coordinator', 1]]) {
        const sessionManager = { getSessionId: () => sid };
        const session = { settings, cwd, sessionManager, taskDepth: Math.max(depth, 0), getSessionSpawns: () => '*' };
        const release = depth < 0 ? undefined : registerNativeParent({ cwd, sessionManager, agent: { id: sid, depth } }, () => {
          throw new Error('Preflight should not prepare a mount');
        });
        try {
          const tool = TaskTool.withAgents(session, [agent]);
          for (const batch of [false, true]) {
            for (const steps of [false, true]) {
              cfgTaskBatch.override(settings, batch);
              cfgTaskSteps.override(settings, steps);
              const item = { solutionSpace: 'Any', isolated: true,
                ...(steps ? { steps: ['First step', 'Second step'] } : { task: 'Read a fixture file' }) };
              const shape = item => batch ? { context: 'Fixture', tasks: [item] } : item;
              const anonymous = tool.parameters.assert(shape(item));
              assert.equal((batch ? anonymous.tasks[0] : anonymous).name, undefined);
              const parsed = tool.parameters.assert(shape({ ...item, name: 'Exact Recovery Name' }));
              const spawn = batch ? parsed.tasks[0] : parsed;
              assert.equal(spawn.name, 'Exact Recovery Name');
              assert.equal(spawn.isolated, depth < 0 ? true : undefined);
            }
          }
          assert.equal((await resolveEffectiveSubagentPolicy({ ...params, session })).isIsolated, depth < 0);
          assert.equal((await resolveEffectiveSubagentPolicy({ ...params, session, invocationKind: 'eval' })).isIsolated, depth < 1);
        } finally { release?.(); }
      }
      assert.equal(cfgTaskIsolationEnabled.get(settings), true);
    `], { cwd: root, env: { ...process.env, TEST_CWD: cwd, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' } });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 10000);
