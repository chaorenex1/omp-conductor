import { expect, test } from 'bun:test';
import { prompt, sharedCoordinatorPrompt, sharedExpertPrompt } from '../src/resources/prompts.ts';

const main = prompt('main').replace(/^@\.\/(.+)\.md$/gm, (_line, module: string) => prompt(module));
const coordinator = sharedCoordinatorPrompt();
const expert = sharedExpertPrompt();

test('team roles share guidance once, without deriving an expert role from a ticket', () => {
  for (const module of ['principles', 'communication']) {
    const shared = prompt(`collaboration/${module}`);
    for (const role of [main, coordinator, expert]) expect(role.split(shared)).toHaveLength(2);
  }
  for (const module of ['assignments', 'supervision', 'delivery']) {
    const shared = prompt(`collaboration/${module}`);
    for (const role of [main, coordinator]) expect(role.split(shared)).toHaveLength(2);
    expect(expert).not.toContain(shared);
  }
  for (const module of ['planning', 'coordination', 'conflicts', 'workspace', 'handoff']) {
    const shared = prompt(`collaboration/${module}`);
    for (const role of [coordinator, expert]) expect(role.split(shared)).toHaveLength(2);
    expect(main).not.toContain(shared);
  }
  expect(main).toContain('Use native `todo` only for your own work.');
  expect(expert).toContain('tools the host made available');
  expect(expert).toContain('these are your only project actions');
  expect(expert).not.toMatch(/ticket brief|listed resources|handoff.*share:true/);
  const tracking = prompt('collaboration/planning');
  expect(tracking).toContain('Before your first work call');
  expect(tracking).toContain('initialization alone does not start a step');
});

test('dispatch uses native task inputs, and restricted IRC is reported without a relay', () => {
  expect(main).toContain('task({context:');
  expect(main).toContain('tasks:[{name:"SearchLead",task:');
  expect(main).toContain('solutionSpace:');
  expect(coordinator).toContain('Give the recipient its own task, not a ticket ID');
  expect(coordinator).toContain('an unverified request is not acceptance');
  expect(coordinator).toContain('an accepted job preparing its view is not an admitted expert');
  expect(coordinator).toContain('Preparation does not create an execution attempt or grant workspace access');
  expect(coordinator).toContain('not resend it');
  expect(coordinator).toContain('Ticket status, dependencies and cancellation neither launch nor stop native jobs');
  expect(coordinator).toContain('Decide which to ignore, combine or pass on, to whom and when');
  expect(expert).toContain('When your session has native OMP IRC, use `write({path:"agent://<id>",content:"..."})`');
  expect(expert).toContain('report the actual limitation through the native task result');
  expect(expert).toContain('A failed send is not proof that IRC is disabled.');
  expect(expert).toContain('A message or decision is not permission to discard another author\'s work');
  const removed = /task\(\{ids:|resume:true|review_check|action:"(?:discuss|reportConflict|resolve|confirmChanges|withdraw|retireDrafts|finish|writeback|requireCheck)"/;
  for (const role of [main, coordinator, expert]) expect(role).not.toMatch(removed);
  for (const tool of ['board', 'board-query', 'handoff', 'project', 'group', 'ticket', 'team-todo']) expect(prompt(`tools/${tool}`)).not.toMatch(removed);
});

test('goal origin, file persistence, Git reporting and initialization are independent', () => {
  expect(coordinator).toContain('using the verbatim `original` field');
  expect(coordinator).toContain('source:"feedback:<id>"');
  expect(coordinator).toContain('Apply outstanding user directions from oldest to newest');
  expect(coordinator).toContain('recapture a later checkout');
  expect(coordinator).toContain('--approve-init=<digest>');
  expect(coordinator).toContain('do not initialize with a shell or reuse old approval');
  expect(expert).toContain('Successful three-way merges write the submitted changes to the real worktree immediately');
  expect(expert).toContain('They do not stage files or commit to Git');
  expect(coordinator).toContain('Unless the user explicitly says not to commit, make one local commit');
  expect(coordinator).toContain('host-enabled native OMP execution');
  expect(coordinator).toContain('leave out-of-scope index entries intact');
  expect(coordinator).toContain('verify the actual new commit ID, parent and tree contents directly in Git');
  expect(coordinator).toContain('Conductor does not independently verify it');
  expect(coordinator).toContain('records only completion of the current goal version');
  expect(prompt('tools/handoff')).toContain('choose `paths` or `changeIds`, not both');
  expect(prompt('tools/handoff')).toContain('with `batchId` and no file selectors');
  const boardQuery = prompt('tools/board-query', { detailInstructions: prompt('events/board-detail-instructions') });
  expect(boardQuery).toContain('No `detailVersion` is needed to start at offset 0');
  expect(boardQuery).toContain('The `action:"report"` selector is exact');
  expect(boardQuery).toContain('not execution or handoff report history');
  expect(boardQuery).toContain('copy each entire `next` request');
  expect(boardQuery).toContain('use the returned `restart` request');
});

test('role instructions and goal tool keep native member scopes separate from native capability', () => {
  expect(coordinator).toContain('Omit `agent` for a temporary expert.');
  expect(coordinator).toContain('board_query({action:"roles"})');
  expect(expert).toContain('A named OMP Agent keeps its host-resolved native tools; a temporary expert keeps the host\'s native task tools.');
  expect(expert).toContain('Expected paths are coordination hints, not permission lists');
  expect(expert).toContain('Use the current conditions for your native member `name` and those for all members.');
  const project = prompt('tools/project');
  expect(project).toContain('pass the existing `goalPlan.text` unchanged');
  expect(project).toContain('`memberNames` uses exact native task `name` values');
  expect(project).toContain('`removeConditions:[id]` only for explicitly superseded conditions');
  expect(project).toContain('`historicalOriginal` is superseded startup text');
  expect(coordinator).toContain('an earlier proposal to write no files is not a user restriction');
  expect(coordinator).toContain('Keep unaffected explicit user constraints');
  expect(coordinator).toContain('Re-read `project({action:"view"})` after applying a scope change');
  expect(coordinator).toContain('notify only affected live members');
  expect(expert).toContain('reading the new goal or receiving a notice does not reopen the attempt');
  expect(prompt('events/goal-revision-notice', { revision: '19' })).toContain('effective goal is now revision 19');
  expect(prompt('events/expert-goal-revision-notice', { revision: '19' })).toContain("attempt's goal inputs were revoked at revision 19");
});

test('Main can inspect a specific report without turning advice into an approval gate', () => {
  expect(main).toContain('supervise({action:"inspect",goalId,reportId})');
  expect(main).toContain('report you mean, not whichever report happens to be newest');
  expect(main).toContain('Feedback #<id>: <original text>');
  expect(coordinator).toContain('Advice from Main is not a user instruction or authorization');
  expect(coordinator).toContain('Neither an unread report nor advice requires a reply');
  expect(coordinator).toContain('Feedback progress #1,#2: ...');
  const notice = prompt('events/supervision-notice', { id: '19' });
  expect(notice).toContain('report #19');
  expect(notice).toContain('not a user instruction or authorization');
  expect(prompt('tools/supervise')).toContain('Feedback does not require a prior inspection.');
  expect(main).toContain('board_query({action:"diagnostics"})');
  expect(coordinator).toContain('If `report_issue` is not available, say no issue was reported');
});
