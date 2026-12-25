import { expect, test } from 'bun:test';
import { coordinatorPrompt, prompt, specialistPrompt } from '../src/prompts.ts';

test('interpolation leaves inserted text literal and does not change later renders', () => {
  const scope = '检查关键路径\n{{scope}} $&';
  expect(prompt('templates/work', { scope })).toContain(scope);
  expect(prompt('templates/work', { scope: 'Read only' })).not.toContain(scope);
  expect(prompt('templates/work', {})).toContain('{{scope}}');
});

test('main relays feedback to the current coordinator without adopting its lifecycle', () => {
  const main = prompt('main');
  const coordinator = coordinatorPrompt();
  expect(main).toContain('task({resume:true})');
  expect(main).toContain('write({path:"agent://<coordinator>",content:"..."})');
  expect(main).not.toContain('project({action:"finish"})');
  expect(coordinator).toContain('complete your own `team_todo` before calling `project({action:"finish"})`');
  expect(coordinator).toContain('kind:"question"');
  expect(coordinator).not.toContain('task({resume:true})');
});

test('work prompts preserve write scope and add the branch protocol only in LayerFS', () => {
  const inspection = specialistPrompt('work', 'inspect', false);
  expect(inspection).toContain('Do not write files');
  expect(inspection).not.toContain('shares a live branch');
  const production = specialistPrompt('work', 'produce', true);
  expect(production).toContain('Make changes only within the listed resources');
  expect(production).toContain('On a conflict, re-read the latest file');
  expect(production).toContain('Use `submit`');
});

test('production ticket reviewers stay read-only and validators check the merged candidate', () => {
  const review = specialistPrompt('review', 'produce', false);
  expect(review).toContain('Do not make changes');
  expect(review).not.toContain('Make changes only within');
  expect(review).not.toContain('one verdict for the entire group');
  const groupReview = specialistPrompt('review', 'produce', true);
  const verification = specialistPrompt('verify', 'produce', true);
  expect(verification).toContain('Verify the exact merged candidate');
  expect(verification).toContain('Integration verification mounts discard all changes');
  for (const assignment of [groupReview, verification]) {
    expect(assignment).toContain('one verdict for the entire group');
    expect(assignment).toContain('Complete your `team_todo` before a nonblocked handoff');
  }
});
