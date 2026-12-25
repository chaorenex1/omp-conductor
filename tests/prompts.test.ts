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
  const coordinator = coordinatorPrompt(false);
  expect(main).toContain('task({resume:true})');
  expect(main).toContain('write({path:"agent://<coordinator>",content:"..."})');
  expect(main).not.toContain('project({action:"finish"})');
  expect(main).toContain('`task.isolation.enabled`');
  expect(main).toContain('workers write directly to the original project directory');
  expect(coordinator).toContain('writes take effect immediately');
  expect(coordinator).toContain('complete your own `team_todo` before calling `project({action:"finish"})`');
  expect(coordinator).toContain('kind:"question"');
  expect(coordinator).not.toContain('task({resume:true})');
});

test('native coordinator dispatches and accepts by group without a manual TODO gate', () => {
  const coordinator = coordinatorPrompt(true);
  expect(coordinator).toContain('task({ids:["auth"]})');
  expect(coordinator).toContain('independently review the frozen group tree');
  expect(coordinator).toContain('independently verify the exact integration candidate');
  expect(coordinator).toContain('team_todo({op:"view"})');
  expect(coordinator).not.toContain('Maintain your own project-level');
  expect(coordinator).not.toContain('complete your own `team_todo`');
  expect(coordinator).not.toContain('writes take effect immediately');
  expect(coordinator).toContain('write({member:"...",message:"..."})');
});

test('local specialists preserve write scope and warn about direct changes', () => {
  const inspection = specialistPrompt('work', 'inspect', false);
  expect(inspection).toContain('Do not write files');
  const production = specialistPrompt('work', 'produce', false);
  expect(production).toContain('Make changes only within the listed resources');
  expect(production).toContain('writes take effect immediately');
  expect(production).toContain('not rolled back');
  expect(production).toContain('Use `submit`');
});

test('local reviewers stay read-only and complete their TODO before handing off', () => {
  const review = specialistPrompt('review', 'produce', false);
  expect(review).toContain('Do not make changes');
  expect(review).not.toContain('Make changes only within');
  expect(review).not.toContain('one verdict for the entire group');
  expect(review).toContain('Complete your `team_todo` before a nonblocked handoff');
});

test('native specialists keep ticket scope and hand off without initializing TODOs', () => {
  const inspection = specialistPrompt('work', 'inspect', true);
  const production = specialistPrompt('work', 'produce', true);
  expect(inspection).toContain('Do not write files or run commands');
  expect(production).toContain('Make changes only within the listed resources');
  expect(production).toContain('Workers share their current group\'s worktree');
  expect(production).toContain('Direct-write checks do not sandbox the shell');
  for (const assignment of [inspection, production]) {
    expect(assignment).toContain('handoff({outcome,summary,evidence})');
    expect(assignment).not.toContain('initialize it if absent');
    expect(assignment).not.toContain('Complete your `team_todo`');
    expect(assignment).not.toContain('writes take effect immediately');
  }
});

test('native acceptance stays read-only and binds a group verdict to the assigned revision', () => {
  const review = specialistPrompt('review', 'produce', true);
  const verification = specialistPrompt('verify', 'produce', true);
  expect(review).toContain('Do not make changes');
  expect(verification).toContain('Verify the exact merged candidate');
  for (const assignment of [review, verification]) {
    expect(assignment).toContain('independent checkouts of the assigned `revision`');
    expect(assignment).toContain('one verdict for the entire group');
    expect(assignment).toContain('handoff({outcome,summary,evidence})');
    expect(assignment).not.toContain('Complete your `team_todo`');
  }
});

test('native group proxy only launches preauthorized work and waits for its results', () => {
  const proxy = prompt('templates/native-group');
  expect(proxy).toContain('`task({})` once');
  expect(proxy).toContain('use `wait` for their results');
  expect(proxy).toContain('without submitting or approving anything');
  expect(prompt('tools/native-dispatch')).toContain('Takes no parameters');
});
