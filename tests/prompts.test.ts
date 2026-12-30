import { expect, test } from 'bun:test';
import { mainPrompt, prompt, sharedCoordinatorPrompt, sharedExpertPrompt } from '../src/resources/prompts.ts';

const main = mainPrompt();
const coordinator = sharedCoordinatorPrompt();
const expert = sharedExpertPrompt();
const boardQuery = prompt('tools/board-query', { detailInstructions: prompt('events/board-detail-instructions') });

test('assembled guidance distinguishes real directory, mainline and expert branch operations', () => {
  expect(main).not.toMatch(/^@\.\/|\{\{[\w-]+\}\}/m);
  for (const section of ['principles', 'communication', 'assignments', 'supervision', 'delivery']) {
    expect(main.split(prompt(`collaboration/${section}`))).toHaveLength(2);
  }
  expect(main).toMatch(/work in the real project directory/i);
  expect(main).toContain('`board({teamName:"SearchLead"})`');
  expect(main).toContain('`board_query({teamName,action:"delivery"})`');
  expect(main).toContain('reconcile({teamName})');
  expect(coordinator).not.toContain('reconcile({teamName})');
  expect(expert).not.toContain('reconcile({teamName})');
  expect(coordinator).toMatch(/coordinator works on this team's mounted virtual mainline/i);
  expect(coordinator).toContain('project({action:"save",paths?,opKey?})');
  expect(coordinator).toContain('project({action:"deliver",paths?,opKey?})');
  expect(expert).toMatch(/each expert works on a separate mounted branch/i);
  expect(expert).not.toMatch(/project\(\{action:"(?:create|save|deliver)"/);
  expect(expert).not.toContain('commit.draft(');
  expect(main).not.toContain('handoff({outcome:');
});

test('dispatch, control and observation use the same coordinator name', () => {
  const launch = main.match(/`task\(\{context:.*?\}\)`/)?.[0];
  expect(launch).toContain('name:"SearchLead"');
  expect(launch?.match(/\bname:/g)).toHaveLength(1);
  expect(launch).not.toMatch(/\b(?:teamId|executionId|ids|resume):/);
  expect(main).toMatch(/exact, case-sensitive coordinator `name`/);
  expect(coordinator).toMatch(/expert names are scoped to their team/i);
  expect(coordinator).toMatch(/an? (?:stopped|interrupted) expert resumes its original branch/i);
  expect(main).toContain('/feedback <team-name> resume');
  expect(main).toContain('supervise({action:"inspect",teamName,reportId})');
  expect(main).toContain('board_query({action:"recovery",teamName})');
  expect(prompt('tools/board')).toContain('`liveJobEvidence:"unverified"`');
  expect(prompt('tools/supervise')).toMatch(/inspect another team's persisted reports.*only the owning Main can use `feedback`/i);
  expect(expert).toContain('write({path:"agent://<id>",content:"..."})');
  expect(expert).toMatch(/report the actual limitation through the native task result/);
});

test('handoff distinguishes branch-only save, mainline merge and a report without file effects', () => {
  const handoff = prompt('tools/handoff');
  expect(handoff).toMatch(/outcome:"ready".*expert branch, not the mainline/);
  expect(handoff).toMatch(/outcome:"submit",kind:"files".*merges all pending saved branch commits.*`paths:\[\]`/);
  expect(handoff).toMatch(/kind:"report".*Neither accepts `paths` or saves or merges/);
  expect(handoff).toMatch(/conflict preserves the saved branch work.*new key/);
  expect(handoff).toContain('board_query({action:"receipt",attemptId,key})');
  expect(expert).toContain('handoff({outcome:"submit",kind:"files"');
  expect(expert).toContain('handoff({outcome:"submit",kind:"report"');
  expect(expert).toMatch(/nothing in `handoff` updates the real project or Git/i);
  expect(coordinator).toMatch(/`written`, `accepted`, `remaining` and `conflicts`/);
  expect(prompt('tools/project')).toMatch(/reconciliation checks interrupted effects without issuing new delivery writes.*retry the original `opKey`/i);
});

test('coordinator follows current user direction and targets the real repository for Git', () => {
  const project = prompt('tools/project');
  expect(project).toMatch(/recorded source is the native `teamTask`, not the supplied plan text/i);
  expect(project).toContain('source:"feedback:<id>"');
  expect(project).toContain('`memberNames` uses exact native task `name`');
  expect(project).toContain('pass the existing `goalPlan.text` unchanged');
  expect(coordinator).toMatch(/use the absolute `repository` from `project\(\{action:"baseline"\}\)`, not the mounted working directory/);
  expect(coordinator).toContain('commit.draft({repo: realRepository})');
  expect(coordinator).toMatch(/using the draft methods, such as `take`/);
  expect(coordinator).toMatch(/cannot safely select the agreed result, do not commit/);
  expect(coordinator).toMatch(/coordinator report, not Git verification by Conductor/);
  expect(coordinator).toContain('Advice from Main is not a user instruction or authorization');
  expect(prompt('tools/supervise')).toMatch(/`teamName` and `reportId`/);
});

test('current guidance never points an agent to retired launch or publication commands', () => {
  const current = [main, coordinator, expert, boardQuery, ...['board', 'handoff', 'project', 'group', 'ticket', 'team-todo']
    .map(tool => prompt(`tools/${tool}`)), prompt('commands/launch')];
  const retired = /--approve-init|task\(\{ids:|resume:true|task\.isolation\.enabled|changeIds|action:"(?:confirmChanges|writeback|finish|requireCheck)"|file handoffs update the real worktree/i;
  for (const text of current) expect(text).not.toMatch(retired);
  expect(prompt('commands/feedback')).toContain('/feedback <team-name>');
  expect(prompt('commands/reconcile')).toContain('status [<team-name>]');
  expect(main).toMatch(/`\/workspace reclaim` retries previously approved checkpoint reclamation/);
});

test('retained originals and interrupted legacy work are not mistaken for current results', () => {
  expect(boardQuery).toContain('`reportAvailable:false`');
  expect(boardQuery).toContain('copy each entire `next` request');
  expect(boardQuery).toContain('use the returned `restart` request');
  expect(prompt('tools/board')).toMatch(/old handoff records may describe past verified worktree publication/i);
  expect(prompt('tools/recovery-query')).toMatch(/legacy pending effects.*scope and digest/);
  expect(prompt('events/approve-recovery-discard')).toMatch(/exact discard digest/);
  expect(prompt('events/expert-goal-revision-notice', { revision: '19' })).toMatch(/revoked at revision 19.*does not reopen this attempt/);
  expect(prompt('events/supervision-notice', { id: '19' })).toMatch(/report #19.*advice is not a user instruction or authorization/i);
});
