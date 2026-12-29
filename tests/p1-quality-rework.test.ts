import { expect } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { planExecution } from '../src/planning/plan.ts';
import { saveBranch } from '../src/workspace/branch-state.ts';
import { mounted, withHandoffFixture } from './handoff-fixture.ts';

const submit = { outcome: 'submit', kind: 'files', summary: 'Checked selected branch changes' };
const inputs = { 'feature.txt': 'left middle right\n', 'helper.txt': 'base helper\n' };

mounted('conflict is atomic, preserves the branch, and allows same-expert rework on newer mainline', () =>
  withHandoffFixture(inputs, async fixture => {
    const git = fixture.gitSnapshot();
    const principal = await fixture.start('Feature');
    const prerequisite = await fixture.start('Prerequisite');
    principal.edit('feature.txt', 'author middle right\n');
    principal.edit('helper.txt', 'unrelated change must not partly merge\n');
    prerequisite.edit('feature.txt', 'other middle right\n');
    expect(await prerequisite.handoff('first', submit)).toMatchObject({ disposition: 'merged' });
    const main = fixture.head();
    const conflict = await principal.handoff('conflict', submit);
    expect(conflict).toMatchObject({ state: 'aborted', disposition: 'conflict', save: { state: 'saved' },
      push: { state: 'conflict', conflicts: [expect.objectContaining({ paths: ['feature.txt'] })] } });
    expect(planExecution(fixture.store.view(), principal.attempt.id).active?.attemptId).toBe(principal.attempt.attemptId);
    expect(fixture.head()).toBe(main);
    expect(readFileSync(join(fixture.main, 'helper.txt'), 'utf8')).toBe(inputs['helper.txt']);
    expect(principal.read('feature.txt')).toBe('author middle right\n');
    expect(principal.read('helper.txt')).toBe('unrelated change must not partly merge\n');

    writeFileSync(join(fixture.main, 'feature.txt'), 'other middle coordinator\n');
    expect(await saveBranch(fixture.store, fixture.workspace, fixture.lease, 'main', 'Main.HandoffLead',
      ['feature.txt'], 'advance-main')).toMatchObject({ state: 'saved' });
    principal.edit('feature.txt', 'other+author middle right\n');
    expect(await principal.handoff('conflict', submit)).toEqual(conflict);
    expect(await principal.handoff('resolved', submit)).toMatchObject({ state: 'succeeded', disposition: 'merged' });
    expect(readFileSync(join(fixture.main, 'feature.txt'), 'utf8')).toBe('other+author middle coordinator\n');
    expect(readFileSync(join(fixture.main, 'helper.txt'), 'utf8')).toBe('unrelated change must not partly merge\n');
    expect(planExecution(fixture.store.view(), principal.attempt.id).history.at(-1)?.state).toBe('sealed');
    expect(readFileSync(join(fixture.root, 'feature.txt'), 'utf8')).toBe(inputs['feature.txt']);
    expect(fixture.gitSnapshot()).toEqual(git);
  }), 12_000);

mounted('merge preserves coordinator drafts without letting a later fork inherit them', () =>
  withHandoffFixture(inputs, async fixture => {
    const first = await fixture.start('Feature');
    first.edit('feature.txt', 'author middle right\n');
    writeFileSync(join(fixture.main, 'feature.txt'), 'left middle coordinator\n');
    writeFileSync(join(fixture.main, 'helper.txt'), 'coordinator draft\n');
    expect(await first.handoff('with-main-draft', submit)).toMatchObject({ disposition: 'merged', paths: ['feature.txt'] });
    expect(readFileSync(join(fixture.main, 'feature.txt'), 'utf8')).toBe('author middle coordinator\n');
    expect(readFileSync(join(fixture.main, 'helper.txt'), 'utf8')).toBe('coordinator draft\n');
    const later = await fixture.start('Later');
    expect(later.read('feature.txt')).toBe('author middle right\n');
    expect(later.read('helper.txt')).toBe(inputs['helper.txt']);
  }), 12_000);
