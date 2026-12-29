// Source checkout smoke; installed evidence is collected by team-acceptance.ts instead.
import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkoutLauncher, runInstalledTeamCase } from './autonomous-team.live.ts';
import { readModelRoute } from './autonomous-team-model.ts';
import { teamAcceptanceCases, type AcceptanceCase } from './team-acceptance-plan.ts';

export async function live(cases: readonly AcceptanceCase['id'][], root = resolve(join(tmpdir(), 'omp-conductor-live-evidence'))) {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Set OMP_CONDUCTOR_LIVE=1 after building the native component.');
  for (const id of cases) {
    const scenario = teamAcceptanceCases.find(item => item.id === id);
    assert(scenario && !('format' in scenario) && scenario.id !== 'team-original', `Use team-acceptance.ts for ${id}.`);
    const route = scenario.source === 'real-model' ? readModelRoute() : undefined;
    if (scenario.source === 'real-model' && !route) {
      console.log(`SKIPPED ${id}: supply OMP_CONDUCTOR_MODEL_URL and OMP_CONDUCTOR_MODEL_ID explicitly.`);
      continue;
    }
    const proof = await runInstalledTeamCase(root, { launcher: checkoutLauncher }, scenario, { route });
    console.log(`${proof.status.toUpperCase()} ${id}: ${proof.evidence}`);
    if (proof.status === 'failed') {
      console.error(proof.reason);
      process.exitCode = 1;
    }
  }
}

if (import.meta.main) await live(['named-multiteam-restart-cleanup', 'real-input-merge', 'no-git-baseline']);
