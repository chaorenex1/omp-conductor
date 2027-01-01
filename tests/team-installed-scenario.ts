import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { closeSync, existsSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { join, parse, relative } from 'node:path';
import { goalFormatColumn } from '../src/storage/control-db.ts';
import { type InstalledFixture, type LiveEvidence } from './autonomous-team-evidence.ts';
import { liveRpc, type UserCommand } from './autonomous-team-rpc.ts';
import { call, json, original, read, shell, write, x, y, type Driver, type Json } from './p0-driver.ts';
import { arrived, assertFiles, board, finished, group, marked, native, object, project, rows, run, scripted, string, wait } from './p1-live-driver.ts';

const alpha = 'RequestTeam', beta = 'ResponseTeam', author = 'RequestWriterExpert', draft = 'AlternativeExpert', verifier = 'ResponseWriterExpert';
const tasks = { [alpha]: 'Supervise both corrections and publish verification notes.', [beta]: 'Check the delivered response without edits.' };
const a = 'request=corrected\nresponse=old\n';
// Replace all original bytes in the request value so this overlaps the other
// edit even when the merge can align shared characters within the same line.
const competing = 'request=ZZZ\nresponse=old\n';
const b = 'response=corrected\n';
const notes = 'src/verification.txt';
const log = 'Checks verified in the team mainline.\n';
const user = { 'user.txt': 'user-unstaged\n', 'untracked.txt': 'user-untracked\n' };
const goal = 'P0-fixture-command: Correct the request and response independently and deliver verified changes in separate batches. Do not commit.';
const researchContext = 'Initial survey: report only, no file changes.';
const researchPlan = 'Report the original request bytes without editing.';
const developmentContext = 'Implement both corrections and deliver without committing.';
const developmentPlan = 'Correct the request and response on separate branches.';
const revisedPlan = 'Verify both corrections and deliver the request before the response.';
const assignment = `P0Actor_${alpha}: ${tasks[alpha]}`;
export const expectedFixtureFailure = 'Acceptance fault after actual coordinator mount admission.';

export function nativeTasks(items: readonly (readonly [name: string, text: string])[], label: string,
  context = 'Use the disposable project and preserve work outside this assignment.') {
  return call('task', { context,
    tasks: items.map(([name, text]) => ({ name, task: `P0Actor_${name}: ${text}`,
    solutionSpace: 'Use the native tools in the admitted directory; preserve unrelated changes.' })) }, label);
}

export function teamBoards(f: InstalledFixture) {
  using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
  return db.query<{ snapshot: string; format: number }, []>(
    `SELECT snapshot, ${goalFormatColumn(db)} AS format FROM goals ORDER BY id`).all()
    .map(({ snapshot, format }) => ({ ...object(json(snapshot).board), format } as Json));
}

function workspace(team: Json) { return object(team.workspace); }
function team(f: InstalledFixture, name: string) {
  const found = teamBoards(f).filter(row => row.workspace && workspace(row).teamName === name);
  assert.equal(found.length, 1, `Expected one workspace for ${name}`);
  return found[0]!;
}
function id(f: InstalledFixture, name: string) { return string(workspace(team(f, name)).goalId); }
function attempt(f: InstalledFixture, name: string, expert: string) {
  return object(rows(team(f, name).executions).find(row => row.name === expert));
}
function head(f: InstalledFixture, name: string) { return string(workspace(team(f, name)).head); }

export function fileHandoff(opKey: string, outcome: 'ready' | 'submit', paths?: string[]) {
  return call('handoff', { outcome, ...(outcome === 'submit' && { kind: 'files' }), paths,
    summary: `Verify ${opKey}.`, opKey }, opKey);
}
export function reportHandoff(opKey: string, summary: string, evidence?: string[]) {
  return call('handoff', { outcome: 'submit', kind: 'report', summary, evidence, opKey }, opKey);
}

export function* cwd(f: InstalledFixture, label: string) {
  const result = yield* native(marked(shell('node probe.cjs'), label));
  const match = /^P0_ROOT (\{[^\r\n]+\})/m.exec(result);
  assert(match, result);
  const path = string(json(match[1]!).cwd);
  f.evidence.note('actual-directory', { label, path });
  return path;
}

function viewPath(f: InstalledFixture, name: string, groupId = name.replace(/Team$/, 'Main')) {
  return string(object(object(rows(team(f, name).groups).find(group => group.groupId === groupId)).view).cwd);
}
function* mounted(f: InstalledFixture, name: string, expert?: string) {
  const path = yield* cwd(f, `${name}-${expert ?? 'mainline'}-cwd`);
  const group = expert ? string(attempt(f, name, expert).groupId) : name.replace(/Team$/, 'Main');
  assert.equal(relative(viewPath(f, name, group), path), '', 'Native cwd did not match its branch');
  assert.notEqual(relative(f.cwd, path), '', 'A child entered the real project');
  if (process.platform === 'win32') {
    assert.equal(parse(path).root.toLowerCase(), parse(f.cwd).root.toLowerCase(), 'The provider allocated a different drive instead of a directory mount');
  }
  return path;
}

function assertDevelopment(f: InstalledFixture, view: Json, effective: string) {
  assert.equal(view.teamId, id(f, alpha));
  assert.equal(view.teamTask, assignment);
  assert.equal(view.projectGoal, developmentContext);
  assert.equal(view.goal, effective);
}

function* developmentHistory(label: string) {
  const source = yield* run(project('history', {}, label));
  assert.equal(source.teamTask, assignment);
  assert.equal(source.projectGoal, developmentContext);
  assert.deepEqual(rows(source.history).map(entry => [object(entry.goalPlan).text, entry.source]), [
    [developmentPlan, { kind: 'startup', text: assignment }],
    [revisedPlan, { kind: 'feedback', feedbackId: 1, text: revisedPlan }],
  ]);
}

function overviewTeam(overview: Json, name: string) {
  return object(rows(overview.teams).find(item => item.teamName === name));
}

function checkDelivery(result: Json, key: string, paths: string[]) {
  assert.equal(result.state, 'delivered', JSON.stringify(result));
  assert.equal(result.opKey, key);
  assert.deepEqual(result.written, paths);
  assert.deepEqual(result.accepted, paths);
  assert.deepEqual(result.remaining, []);
  assert.deepEqual(result.conflicts, []);
  return result;
}

function* deliver(key: string, paths: string[]) {
  return checkDelivery(yield* run(project('deliver', { paths, opKey: key }, key)), key, paths);
}

function assertSubmit(receipt: Json, disposition: string, paths: string[]) {
  assert.equal(receipt.state, 'succeeded', JSON.stringify(receipt));
  assert.equal(receipt.disposition, disposition);
  assert.deepEqual(receipt.paths, paths);
}

function gitUnchanged(f: InstalledFixture, label: string, before: Json, worktree = false) {
  const seen: Json = f.gitState(label);
  for (const key of Object.keys(before)) {
    if (!worktree && key === 'unstaged') continue;
    if (!worktree && key === 'untracked') {
      assert.deepEqual((seen[key] as string[]).filter(path => path !== notes), before[key], `${label}: ${key}`);
      continue;
    }
    assert.deepEqual(seen[key], before[key], `${label}: ${key}`);
  }
}

function release(f: InstalledFixture, label: string, names: string[], paths: string[]) {
  const stopped = names.map(name => workspace(team(f, name)));
  f.evidence.snapshot('board', { label, stopped });
  for (const ws of stopped) {
    const cleanup = object(ws.cleanupProgress);
    assert(!ws.coordinator && !ws.provider && cleanup.stage === 'released',
      `Workspace ${ws.teamName} did not release during normal shutdown (${cleanup.stage}): ${JSON.stringify(cleanup.blockers ?? [])}`);
  }
  for (const path of paths) assert.equal(existsSync(path), false, `Released branch remains accessible: ${path}`);
}

function* direct(address: unknown, message: string, label: string) {
  const recipient = string(address);
  assert.match(recipient, /^agent:\/\//);
  const receipt = yield* native(marked(write(recipient, message), label));
  assert(receipt.includes(`Delivered to ${recipient.slice('agent://'.length)}.`), receipt);
}

function* notifyMain(message: string, label: string) {
  const { members } = yield* run(board(`${label}-contacts`));
  yield* direct(object(object(members).main).address, message, label);
}

function* announce(expected: string[], label: string) {
  const receipt = yield* native(marked(write('agent://all', `Notice: ${label}`), label));
  assert(receipt.includes(`Broadcast delivered to ${expected.length} of ${expected.length}`), receipt);
  for (const id of expected) assert(receipt.includes(`- ${id}: `), receipt);
}

export async function installedMultiteam(f: InstalledFixture, e: LiveEvidence) {
  const before = f.gitState('initial real repository');
  const seen: string[] = [];
  let command: UserCommand;
  let aStart: string, past: Json, delivered: Json;
  let d: Driver = scripted(f, {
    async *Main() {
      assert.equal(relative(f.cwd, yield* cwd(f, 'main-before-parallel-task')), '');
      yield* native(nativeTasks([['SurveyTeam', 'Inspect the request without editing.'], ['InventoryTeam', 'Identify the response input.']],
        'parallel-research', researchContext));
      await Promise.all([arrived(d, 'survey-plan'), arrived(d, 'inventory-view')]);
      const research = yield* run(board('research-overview'));
      assert(!Object.hasOwn(research, 'projectGoal'));
      for (const name of ['SurveyTeam', 'InventoryTeam']) {
        const row = overviewTeam(research, name);
        assert.equal(row.owned, true);
        assert.equal(object(row.coordinatorLaunch).phase, 'admitted');
      }
      assert.equal(overviewTeam(research, 'SurveyTeam').goal, researchPlan);
      assert.equal(overviewTeam(research, 'InventoryTeam').goal, 'P0Actor_InventoryTeam: Identify the response input.');
      yield* announce(['SurveyTeam', 'InventoryTeam'], 'research-announcement');
      await Promise.all([finished(d, 'SurveyTeam'), finished(d, 'InventoryTeam')]);
      yield* native(wait('join-research'));
      const launched = yield* native(nativeTasks([[alpha, tasks[alpha]]], 'start-development', developmentContext));
      assert.match(launched, /Request/);
      await arrived(d, 'development-plan');
      await command(`/feedback ${alpha} direction ${revisedPlan}`);
      yield* run(board('direction-recorded'));
      await arrived(d, 'expert-directory');
      assert.equal(f.git('worktree', 'list', '--porcelain').split(/\r?\n/).filter(line => line.startsWith('worktree ')).length, 1,
        'Coordinator admission must not create native Git worktrees');
      const overview = yield* run(board('two-logical-groups'));
      assert(!Object.hasOwn(overview, 'projectGoal'));
      assert.deepEqual(rows(overview.teams).map(item => item.teamName).sort(), ['InventoryTeam', alpha, 'SurveyTeam']);
      assert.equal(overviewTeam(overview, 'SurveyTeam').goal, researchPlan);
      assert.equal(overviewTeam(overview, alpha).goal, revisedPlan);
      const detail = yield* run(call('board', { teamName: alpha }, 'main-board'));
      assertDevelopment(f, detail, revisedPlan);
      assert.equal(detail.teamName, alpha);
      for (const expert of [author, verifier]) {
        const execution = attempt(f, alpha, expert);
        assert.equal(execution.groupId, 'RequestWorkBranch');
        assert.equal(execution.planningGroupId, execution.groupId);
      }
      assert.equal(attempt(f, alpha, draft).groupId, 'AlternativeBranch');
      assert.deepEqual(rows(team(f, alpha).groups).map(group => [group.groupId, group.name]), [
        ['RequestMain', 'RequestMain'], ['RequestWorkBranch', 'RequestWorkBranch'], ['AlternativeBranch', 'AlternativeBranch'],
      ]);
      const lead = object(object(detail.members).coordinator).address;
      yield* direct(lead, 'Verify the first batch separately.', 'main-leads');
      yield* announce([alpha, ...[author, draft, verifier].map(name => `${alpha}.${name}`)], 'main-everyone');
      await arrived(d, 'alpha-first');
      await command(`/feedback ${alpha} pause Pause between batches.`);
      assert.equal(overviewTeam(yield* run(board('paused')), alpha).controlMode, 'paused');
      await command(`/feedback ${alpha} resume Continue with the remaining batch.`);
      assert.equal(overviewTeam(yield* run(board('resumed')), alpha).controlMode, 'running');
      await arrived(d, 'response-report');
      const batch = yield* run(board('main-inspects-delivery', { action: 'delivery', teamName: alpha, key: 'response-batch' }));
      checkDelivery(batch, 'response-batch', [y]);
      yield* direct(lead, 'I verified the batch. Leave the remaining notes for the next assignment.', 'main-feedback');
      await finished(d, alpha);
      yield* native(wait('join-coordinator'));
    },
    async *SurveyTeam() {
      const plan = yield* run(project('create', { text: researchPlan, source: 'startup', constraints: [researchContext] }, 'survey-plan'));
      assert.equal(plan.projectGoal, researchContext);
      assert.equal(plan.teamTask, 'P0Actor_SurveyTeam: Inspect the request without editing.');
      await arrived(d, 'research-announcement');
      assert((yield* native(marked(read(x), 'survey-request'))).includes('request=old'));
      assert.equal((yield* run(project('complete', { revision: 1 }, 'survey-complete'))).state, 'completed');
    },
    async *InventoryTeam() {
      const initial = yield* run(project('view', {}, 'inventory-view'));
      assert.equal(initial.projectGoal, researchContext);
      assert.equal(initial.teamTask, 'P0Actor_InventoryTeam: Identify the response input.');
      await arrived(d, 'research-announcement');
      assert((yield* native(marked(read(y), 'inventory-response'))).includes('other'));
    },
    async *RequestTeam() {
      const main = yield* mounted(f, alpha); seen.push(main);
      assertDevelopment(f, yield* run(project('view', {}, 'new-development')), assignment);
      assertDevelopment(f, yield* run(project('create', { text: developmentPlan, source: 'startup' }, 'development-plan')), developmentPlan);
      await arrived(d, 'direction-recorded');
      assertDevelopment(f, yield* run(project('update', { revision: 1, source: 'feedback:1', text: revisedPlan }, 'apply-direction')), revisedPlan);
      aStart = head(f, alpha);
      yield* run(group('RequestWorkBranch', { memberNames: [author, verifier] }));
      yield* run(group('AlternativeBranch', { memberNames: [draft] }));
      yield* native(nativeTasks([[author, 'Correct the request.'], [draft, 'Try a different request correction.'],
        [verifier, 'Correct only the response.']], 'parallel-experts'));
      await arrived(d, 'main-everyone');
      const contacts = yield* run(call('board', { action: 'directory', teamName: alpha }, 'team-contacts'));
      const teams = rows(contacts.teams);
      assert.deepEqual(teams.map(team => team.teamName), [alpha]);
      const experts = rows(teams[0]!.experts);
      assert.deepEqual(experts.map(row => row.member).sort(), [author, draft, verifier].sort());
      for (const [index, expert] of experts.entries()) {
        yield* direct(expert.address, 'Keep edits on the assigned branch.', index === experts.length - 1 ? 'my-experts' : `expert-${index}`);
      }
      await Promise.all([finished(d, author), finished(d, draft), finished(d, verifier)]);
      yield* native(wait('join-experts'));
      assertFiles(f, 'two groups integrated on one mainline', main, { [x]: a, [y]: b, ...user });
      yield* native(marked(write(notes, log), 'coordinator-native-edit'));
      const saved = yield* run(project('save', { paths: [notes], opKey: 'save-notes' }, 'save-notes'));
      assert.equal(saved.state, 'saved');
      assert.deepEqual(saved.paths, [notes]);
      assertFiles(f, 'before-first-writeback', f.cwd, { [x]: original, [y]: 'other\n', [notes]: null, ...user });
      gitUnchanged(f, 'Git before first writeback', before, true);
      delivered = yield* deliver('alpha-first', [x]);
      await arrived(d, 'resumed');
      assertFiles(f, 'only first batch visible', f.cwd, { [x]: a, [y]: 'other\n', [notes]: null, ...user });
      yield* deliver('response-batch', [y]);
      yield* notifyMain('Response delivered in response-batch; Git unchanged.', 'response-report');
      await arrived(d, 'main-feedback');
      yield* native(marked(read(notes), 'verify-deferred-notes'));
      yield* notifyMain('Notes verified on the mainline and deferred as requested.', 'deferred-notes');
    },
    async *RequestWriterExpert() {
      const branch = yield* mounted(f, alpha, author); seen.push(branch);
      assertDevelopment(f, yield* run(project('view', {}, 'writer-goal')), revisedPlan);
      yield* developmentHistory('writer-history');
      await Promise.all([arrived(d, `${alpha}-${draft}-cwd`), arrived(d, `${alpha}-${verifier}-cwd`)]);
      const directory = yield* run(call('board', { action: 'directory' }, 'expert-directory'));
      const current = object(rows(directory.teams).find(row => row.teamName === alpha));
      const peer = object(rows(current.experts).find(row => row.member === verifier));
      assert.equal(peer.task, `P0Actor_${verifier}: Correct only the response.`);
      assert.equal(peer.address, `agent://${alpha}.${verifier}`);
      assert.equal(object(current.coordinator).address, `agent://${alpha}`);
      assert.doesNotMatch(JSON.stringify(directory), /\"(?:cwd|rootIdentity|sid|session|parentSid|provider)\":/);
      await arrived(d, 'my-experts');
      yield* native(marked(write(string(peer.address), 'Is the response change isolated to the response file?'), 'direct-question'));
      yield* native(marked(read(x), 'author-baseline'));
      yield* native(marked(write(x, a), 'author-edit'));
      await Promise.all([arrived(d, 'alternative-edit'), arrived(d, 'response-shared-edit')]);
      assertFiles(f, 'peer draft visible, alternative isolated', branch, { [x]: a, [y]: b });
      assertFiles(f, 'mainline before push', viewPath(f, alpha), { [x]: original, [y]: 'other\n' });
      assert.equal(head(f, alpha), aStart);
      assertSubmit(yield* run(fileHandoff('author-submit', 'submit', [x])), 'merged', [x]);
      assertFiles(f, 'mainline after push', viewPath(f, alpha), { [x]: a });
      assertFiles(f, 'file submit leaves real bytes alone', f.cwd, { [x]: original });
    },
    async *AlternativeExpert() {
      const branch = yield* mounted(f, alpha, draft); seen.push(branch);
      assertFiles(f, 'alternative fork', branch, { [x]: original });
      yield* native(marked(write(x, competing), 'alternative-edit'));
      await arrived(d, 'author-submit');
      assertFiles(f, 'existing branch after peer push', branch, { [x]: competing });
      assertSubmit(yield* run(fileHandoff('keep-alternative', 'ready', [x])), 'saved', [x]);
    },
    async *ResponseWriterExpert() {
      const branch = yield* mounted(f, alpha, verifier); seen.push(branch);
      await arrived(d, 'author-edit');
      assert.equal(branch, viewPath(f, alpha, 'RequestWorkBranch'));
      assertFiles(f, 'peer sees unsubmitted request edit', branch, { [x]: a });
      yield* native(marked(write(y, b), 'response-shared-edit'));
      await arrived(d, 'author-submit');
      assertFiles(f, 'first submission excludes peer draft', viewPath(f, alpha), { [x]: a, [y]: 'other\n' });
      assertSubmit(yield* run(fileHandoff('response-submit', 'submit', [y])), 'merged', [y]);
    },
  }, turn => {
    if (!turn.index && turn.actor !== 'Main') {
      const prompt = turn.wire.instructions.join('\n');
      if (turn.actor === 'SurveyTeam' || turn.actor === 'InventoryTeam') {
        assert(prompt.includes(researchContext));
      } else {
        assert(!prompt.includes(researchContext) && !prompt.includes(researchPlan), `${turn.actor} inherited the report-only survey`);
        assert(prompt.includes(turn.actor === alpha ? assignment : revisedPlan), `${turn.actor} did not receive its effective goal`);
      }
    }
    assert(!turn.tools.includes('team_broadcast') && !turn.tools.includes('supervise'));
  });
  try {
    await liveRpc(f, e, `P0-fixture-command: ${researchContext} After the survey, implement and deliver both corrections without committing.`,
      { deadline: 70_000, onStart: (_steer, send) => { command = send; } });
    if (d.failure) throw d.failure;
    assert(d.completed.has('Main'));
  } finally { d.stop(); }
  const controls = rows(object(team(f, alpha).control).feedback);
  assert.deepEqual(controls.map(row => [row.intent, row.delivered]), [['direction', true], ['pause', true], ['resume', true]]);
  assert.equal(team(f, alpha).supervision, undefined);
  assert.equal(new Set(seen).size, 3, 'Expected one coordinator root and two isolated group roots');
  assert.equal(f.git('worktree', 'list', '--porcelain').split(/\r?\n/).filter(line => line.startsWith('worktree ')).length, 1);
  assert.notEqual(head(f, alpha), aStart!);
  release(f, 'after first exit', ['SurveyTeam', 'InventoryTeam', alpha], seen);
  seen.length = 0;
  d = scripted(f, {
    async *Main() {
      yield* native(nativeTasks([[beta, tasks[beta]]], 'independent-main'));
      await finished(d, beta);
      yield* native(wait('join-independent-check'));
    },
    async *ResponseTeam() {
      const path = yield* mounted(f, beta); seen.push(path);
      assertFiles(f, 'independent session sees both delivered batches', path, { [x]: a, [y]: b, ...user });
    },
  });
  try {
    await liveRpc(f, e, 'P0-fixture-command: check the delivered response in an independent session.', { deadline: 50_000 });
    if (d.failure) throw d.failure;
    assert(d.completed.has(beta));
  } finally { d.stop(); }
  const firstId = id(f, alpha), secondId = id(f, beta);
  const firstEpoch = Number(workspace(team(f, alpha)).runEpoch);
  const betaSnapshot = team(f, beta);
  release(f, 'after independent inspection', [alpha, beta], seen);
  past = attempt(f, alpha, draft);
  assert.equal(object(rows(past.history).at(-1)).state, 'interrupted');
  gitUnchanged(f, 'after both first batches', before);
  assertFiles(f, 'first two retained deliveries', f.cwd, { [x]: a, [y]: b, [notes]: null, ...user });

  seen.length = 0;
  const nextTask = 'Resume the request team and deliver the remaining notes.';
  const nextAssignment = `P0Actor_${alpha}: ${nextTask}`;
  const nextContext = 'Finish notes without changing the delivered request.';
  d = scripted(f, {
    async *Main() {
      yield* native(nativeTasks([[alpha, nextTask]], 'same-name-reopen', nextContext));
      await arrived(d, 'alternative-conflict');
      const conflicts = yield* run(call('board_query', { action: 'conflicts', teamName: alpha,
        groupId: past!.groupId }, 'request-conflict-by-team'));
      assert.equal(conflicts.teamId, firstId);
      assert(rows(conflicts.conflicts).some(scope => scope.groupId === past!.groupId && rows(scope.conflicts)
        .some(item => (item.paths as string[]).includes(x))));
      await finished(d, alpha);
      yield* native(wait('join-resumed-request'));
      const detail = yield* run(call('board_query', { action: 'delivery', teamName: alpha, key: 'alpha-final' }, 'inspect-final-delivery'));
      checkDelivery(detail, 'alpha-final', [notes]);
    },
    async *RequestTeam() {
      assert.equal(id(f, alpha), firstId);
      assert(Number(workspace(team(f, alpha)).runEpoch) > firstEpoch);
      const path = yield* mounted(f, alpha); seen.push(path);
      assertFiles(f, 'reopened mainline', path, { [x]: a, [notes]: log });
      const current = yield* run(project('view'));
      assert.equal(current.teamId, firstId);
      assert.equal(current.teamTask, nextAssignment);
      assert.equal(current.projectGoal, nextContext);
      assert.equal(current.goal, nextAssignment);
      const history = yield* run(project('history', {}, 'resumed-history'));
      assert.deepEqual(rows(history.history).map(entry => object(entry.goalPlan).text), [developmentPlan, revisedPlan, nextAssignment]);
      assert.equal(rows(history.dispatchHistory)[0]!.projectGoal, developmentContext);
      yield* native(nativeTasks([[draft, 'Resume the same private alternative but do not merge it.']], 'same-name-expert-reopen'));
      await finished(d, draft);
      yield* native(wait('join-resumed-alternative'));
      const replay = yield* run(project('deliver', { paths: [x], opKey: 'alpha-first' }, 'replay-first-batch'));
      assert.deepEqual(replay, delivered!);
      yield* deliver('alpha-final', [notes]);
      yield* notifyMain('Request and notes delivered. Git unchanged; the unused alternative remains private.', 'alpha-report');
    },
    async *AlternativeExpert() {
      const path = yield* mounted(f, alpha, draft); seen.push(path);
      const execution = attempt(f, alpha, draft);
      assert.equal(execution.id, past!.id);
      assert.equal(execution.groupId, past!.groupId);
      assert.notEqual(object(execution.active).attemptId, object(rows(past!.history).at(-1)).attemptId);
      assertFiles(f, 'reopened private branch restored', path, { [x]: competing });
      const conflict = yield* run(fileHandoff('alternative-conflict', 'submit', []));
      assert.equal(conflict.disposition, 'conflict');
      assert.equal(conflict.state, 'aborted');
      assertFiles(f, 'conflict preserves private bytes', path, { [x]: competing });
      assertFiles(f, 'conflict preserves mainline bytes', viewPath(f, alpha), { [x]: a, [notes]: log });
      await arrived(d, 'request-conflict-by-team');
      const report = yield* run(reportHandoff('unused-alternative', 'Kept the conflicting proposal private; reported the evidence instead.'));
      assert.equal(report.disposition, 'report');
      assert.deepEqual(report.paths, []);
      assertFiles(f, 'report does not mutate mainline', viewPath(f, alpha), { [x]: a, [notes]: log });
    },
  }, turn => {
    if (turn.index || turn.actor === 'Main') return;
    const prompt = turn.wire.instructions.join('\n');
    assert(prompt.includes(nextAssignment), `${turn.actor} lost the current dispatch on resume`);
    assert(!prompt.includes(revisedPlan) && !prompt.includes(developmentPlan) && !prompt.includes(researchContext) && !prompt.includes(researchPlan));
  });
  try {
    await liveRpc(f, e, 'P0-fixture-command: resume Request by name and leave Response unchanged.', { deadline: 70_000 });
    if (d.failure) throw d.failure;
    assert(d.completed.has('Main'));
  } finally { d.stop(); }
  release(f, 'after reopened exit', [alpha, beta], seen);
  assert.deepEqual(team(f, beta), betaSnapshot, 'Reopening Request changed the non-selected team');
  assertFiles(f, 'three batches in real repository', f.cwd, { [x]: a, [y]: b, [notes]: log, ...user });
  gitUnchanged(f, 'after restart and final batch', before);

  const clean = `/workspace clean ${alpha}`;
  async function management(input: string, responses: boolean[] = []) {
    const confirmations: string[] = [];
    const start = e.trace.length;
    await liveRpc(f, e, input, { deadline: 20_000, local: true, confirm(title, message) {
      assert.match(message, new RegExp(firstId));
      confirmations.push(title);
      return responses[confirmations.length - 1];
    } });
    const notices = e.trace.slice(start).flatMap(entry => entry.event === 'rpc-frame' && object(entry.frame).method === 'notify'
      ? [String(object(entry.frame).message)] : []).join('\n');
    return { confirmations, notices };
  }
  const listing = await management('/workspace list');
  assert.deepEqual(listing.confirmations, []);
  assert(listing.notices.includes(firstId) && listing.notices.includes(secondId));
  const reconcile = await management(`/reconcile status ${beta}`);
  assert.deepEqual(reconcile.confirmations, []);
  assert(reconcile.notices.includes(secondId));
  const prior = team(f, alpha);
  const cancelled = await management(clean);
  assert.deepEqual(cancelled.confirmations, ['Clean selected workspaces?']);
  assert.deepEqual(team(f, alpha), prior);
  const refused = await management(clean, [true, false]);
  assert.deepEqual(refused.confirmations, ['Clean selected workspaces?', 'Discard undelivered workspace data?']);
  assert.match(refused.notices, /skipped/i);
  assert.deepEqual(team(f, alpha), prior);
  const accepted = await management(clean, [true, true]);
  assert.deepEqual(accepted.confirmations, refused.confirmations);
  assert.match(accepted.notices, /: removed\b/);
  const after = await management('/workspace list');
  assert(!after.notices.includes(firstId) && after.notices.includes(secondId));
  assert.deepEqual(team(f, beta), betaSnapshot);
  assertFiles(f, 'cleanup leaves landed files and other team intact', f.cwd, { [x]: a, [y]: b, [notes]: log, ...user });
  gitUnchanged(f, 'after confirmed cleanup', before);
  e.note('installed-cleanup-confirmed', { removedWorkspace: firstId, retainedWorkspace: secondId });
  seen.length = 0;
  d = scripted(f, {
    async *Main() {
      yield* native(nativeTasks([[beta, 'Reopen the retained response after cleaning the unrelated request workspace.']], 'retained-team-reopen'));
      await finished(d, beta);
      yield* native(wait('join-retained-team'));
    },
    async *ResponseTeam() {
      assert.equal(id(f, beta), secondId);
      assert(Number(workspace(team(f, beta)).runEpoch) > Number(workspace(betaSnapshot).runEpoch));
      const mountedResponse = yield* mounted(f, beta); seen.push(mountedResponse);
      assertFiles(f, 'the retained team restores shared and delivered content', mountedResponse, { [x]: a, [y]: b, ...user });
    },
  });
  try {
    await liveRpc(f, e, 'P0-fixture-command: reopen Response after the selected cleanup.', { deadline: 50_000 });
    if (d.failure) throw d.failure;
    assert(d.completed.has(beta));
  } finally { d.stop(); }
  release(f, 'retained workspace reopens and releases normally', [beta], seen);
  assertFiles(f, 'retained recovery does not replay writes', f.cwd, { [x]: a, [y]: b, [notes]: log, ...user });
  gitUnchanged(f, 'after restoring the surviving team', before);
}

export async function installedFailedFixture(f: InstalledFixture) {
  const before = f.gitState('before deliberately failed mounted fixture');
  const d = scripted(f, {
    async *Main() {
      yield* native(nativeTasks([[alpha, 'Open a mounted branch for a controlled driver failure.']], 'failure-after-mount'));
      await finished(d, alpha);
    },
    async *RequestTeam() {
      yield* mounted(f, alpha);
      throw Error(expectedFixtureFailure);
    },
  });
  try {
    await liveRpc(f, f.evidence, goal, { deadline: 40_000 });
    assert.fail('The deliberate mounted fixture failure did not reach the installed launcher.');
  } finally {
    d.stop();
    gitUnchanged(f, 'failed fixture left the real project and Git as they were', before, true);
  }
}

export async function installedNoGit(f: InstalledFixture) {
  const absent = f.gitState('no baseline before launch');
  assert.equal(absent.head, null);
  assert(!existsSync(join(f.cwd, '.git')));
  let denial = '';
  const d = scripted(f, {
    async *Main() {
      const response = yield nativeTasks([[alpha, 'Inspect the fixture but never create a Git baseline.']], 'missing-git-task');
      const terminal = yield wait('missing-git-result');
      denial += `${response.text}\n${terminal.text}`;
    },
  }, turn => {
    if (turn.actor === 'Main') denial = turn.text;
  });
  const e = f.evidence;
  try {
    await liveRpc(f, e, goal, { deadline: 30_000 });
    if (d.failure) throw d.failure;
    assert(!d.entered.has(alpha), 'A coordinator entered despite the missing Git baseline');
  } finally { d.stop(); }
  const db = join(f.cwd, '.omp', 'conductor', 'state.db');
  if (existsSync(db)) {
    for (const row of teamBoards(f)) if (row.workspace) {
      const launch = workspace(row).coordinatorLaunch;
      if (launch) denial += `\n${String(object(launch).failure ?? '')}`;
    }
  }
  assert.match(denial, /No Git baseline|not inside an existing Git worktree/i);
  assert(!existsSync(join(f.cwd, '.git')));
  assert.deepEqual(f.gitState('no synthetic initial commit'), absent);
}

export async function installedExternalWrite(f: InstalledFixture) {
  const before = f.gitState('before independent real write');
  const external = 'request=old\nresponse=operator\n';
  const combined = 'request=corrected\nresponse=operator\n';
  const realConflict = 'request=external-conflict\nresponse=operator\n';
  const localConflict = 'request=team-second-change\nresponse=old\n';
  const d = scripted(f, {
    async *Main() {
      yield* native(nativeTasks([[alpha, tasks[alpha]]], 'external-coordinator'));
      await arrived(d, 'external-save');
      writeFileSync(join(f.cwd, x), external);
      yield* run(board('real-edit-available'));
      await arrived(d, 'save-overlapping-change');
      assertFiles(f, 'disjoint real input merged into the earlier batch', f.cwd, { [x]: combined, ...user });
      writeFileSync(join(f.cwd, x), realConflict);
      yield* run(board('overlapping-real-edit-available'));
      await arrived(d, 'refuse-overlapping-delivery');
      const detail = yield* run(call('board_query', { action: 'delivery', teamName: alpha, key: 'refuse-overlapping-delivery' },
        'inspect-overlapping-delivery'));
      assert.deepEqual(detail.remaining, [x]);
      assert.equal(detail.state, 'conflict');
      await finished(d, alpha);
      yield* native(wait('join-external-coordinator'));
    },
    async *RequestTeam() {
      yield* native(marked(write(x, a), 'external-team-edit'));
      assert.equal((yield* run(project('save', { paths: [x], opKey: 'external-save' }, 'external-save'))).state, 'saved');
      await arrived(d, 'real-edit-available');
      assertFiles(f, 'real external edit before deliver', f.cwd, { [x]: external });
      yield* deliver('deliver-with-real-edit', [x]);
      const path = viewPath(f, alpha);
      yield* native(marked(write(x, localConflict), 'prepare-overlapping-mainline'));
      assert.equal((yield* run(project('save', { paths: [x], opKey: 'save-overlapping-change' }, 'save-overlapping-change'))).state, 'saved');
      await arrived(d, 'overlapping-real-edit-available');
      const result = yield* run(project('deliver', { paths: [x], opKey: 'refuse-overlapping-delivery' }, 'refuse-overlapping-delivery'));
      assert.equal(result.state, 'conflict');
      assert.deepEqual(result.written, []);
      assert.deepEqual(result.remaining, [x]);
      assert(rows(result.conflicts).some(conflict => (conflict.paths as string[]).includes(x)));
      assertFiles(f, 'overlap leaves the team side intact', path, { [x]: localConflict });
    },
  });
  try {
    await liveRpc(f, f.evidence, goal, { deadline: 35_000 });
    if (d.failure) throw d.failure;
  } finally { d.stop(); }
  assertFiles(f, 'real overlap is preserved after the earlier merge', f.cwd, { [x]: realConflict, ...user });
  gitUnchanged(f, 'no Git writes during three-way delivery', before);
}

export async function installedLateWriter(f: InstalledFixture) {
  const before = f.gitState('before cancellation');
  const gate = Promise.withResolvers<void>();
  const pending = 'request=late-private-tail\nresponse=old\n';
  let handle: number | undefined, path: string | undefined;
  const d = scripted(f, {
    async *Main() {
      yield* native(nativeTasks([[alpha, 'Cancel the specified expert; drain late writers without delivering.']], 'late-writer-coordinator'));
      await finished(d, alpha);
      yield* native(wait('join-after-cancel'));
    },
    async *RequestTeam() {
      yield* native(nativeTasks([[draft, 'Keep this private draft open until cancelled.']], 'start-late-writer'));
      await arrived(d, 'late-writer-first-read');
      const row = object(rows(team(f, alpha).preparations).find(p => p.name === draft));
      const job = object(row.native);
      const nativeId = string(job.id);
      path = viewPath(f, alpha, string(attempt(f, alpha, draft).groupId));
      handle = openSync(join(path, x), 'r+');
      const cancelled = yield* native(marked(write(`proc://${nativeId}/kill`, ''), 'cancel-late-expert'));
      assert.match(cancelled, /cancel/i);
      gate.resolve();
      yield* native(wait('wait-for-cancelled-native-job'));
      const deadline = performance.now() + 8_000;
      for (;;) {
        const current = object(rows(team(f, alpha).preparations).find(p => p.name === draft));
        const terminal = object(current.native);
        if (terminal.status === 'cancelled' && Number.isFinite(terminal.endTime) &&
            (current.outstanding as unknown[])?.includes('writable-handles')) {
          assert.equal(terminal.id, nativeId);
          assert.equal(terminal.generation, job.generation);
          assert.equal(current.phase, 'cleaning');
          f.evidence.note('late-writer-native-terminal-handle-retained', { job: nativeId, path, generation: terminal.generation });
          break;
        }
        assert(performance.now() < deadline, 'Native cancellation settled without the still-live writer being observed');
        await Bun.sleep(25);
      }
      const bytes = Buffer.from(pending);
      assert.equal(writeSync(handle, bytes, 0, bytes.length, 0), bytes.length);
      closeSync(handle);
      handle = undefined;
      f.evidence.note('late-writer-last-handle-released', { job: nativeId });
      assertFiles(f, 'late writer has no real effect', f.cwd, { [x]: original, ...user });
      assertFiles(f, 'late writer has no mainline effect', viewPath(f, alpha), { [x]: original });
    },
    async *AlternativeExpert() {
      yield* native(marked(read(x), 'late-writer-first-read'));
      await gate.promise;
    },
  });
  try {
    await liveRpc(f, f.evidence, goal, { deadline: 55_000 });
    if (d.failure) throw d.failure;
    assert(path);
    release(f, 'provider releases the cancelled branch after the last handle', [alpha], [path]);
    const execution = attempt(f, alpha, draft);
    assert.equal(execution.active, undefined);
    const preparation = object(rows(team(f, alpha).preparations).find(p => p.name === draft));
    assert.equal(preparation.phase, 'settled');
    assert.deepEqual(preparation.outstanding, []);
    gitUnchanged(f, 'cancelled executor and writer did not cross Git boundary', before, true);
  } finally {
    gate.resolve();
    if (handle !== undefined) closeSync(handle);
    d.stop();
  }
}

export async function installedNativeCommit(f: InstalledFixture) {
  const before = f.gitState('before batch and explicit native commit');
  let sha: string | undefined, coordinatorCwd: string | undefined;
  const d = scripted(f, {
    async *Main() {
      yield* native(nativeTasks([[alpha, 'Deliver the corrected request, then commit only that delivery in the real repo.']], 'commit-coordinator'));
      await finished(d, alpha);
      yield* native(wait('join-commit-coordinator'));
    },
    async *RequestTeam() {
      coordinatorCwd = viewPath(f, alpha);
      yield* native(marked(write(x, a), 'commit-mainline-edit'));
      assert.equal((yield* run(project('save', { paths: [x], opKey: 'commit-save' }, 'commit-save'))).state, 'saved');
      yield* deliver('commit-delivery', [x]);
      gitUnchanged(f, 'delivery has not committed or staged anything', before);
      const output = yield* native(call('eval', { language: 'js', code: `
const d = await commit.draft({ repo: ${JSON.stringify(f.cwd)} });
await d.only(${JSON.stringify(x)});
await d.take(${JSON.stringify(x)});
await d.diff();
const result = await d.commit('fixture: deliver corrected request');
print('T24_COMMIT ' + JSON.stringify({ sha: result.sha, paths: result.paths, parent: result.parent }));
` }, 'select-delivered-lines'));
      const match = /T24_COMMIT (\{[^\r\n]+\})/m.exec(output);
      assert(match, output);
      const reply = json(match[1]!);
      sha = string(reply.sha);
      assert.equal(reply.parent, before.head);
      assert.deepEqual(reply.paths, [x]);
      yield* notifyMain(`Committed only ${x} in the real repository: ${sha}.`, 'actual-git-report');
    },
  });
  try {
    await liveRpc(f, f.evidence, 'P0-fixture-command: authorize the explicit local Git commit of the delivered request only.', { deadline: 60_000 });
    if (d.failure) throw d.failure;
  } finally { d.stop(); }
  const after = f.gitState('independently verified native Git report');
  assert(sha);
  assert.equal(after.head, sha);
  assert.equal(after.ref, before.ref);
  assert.equal(after.refs, `${sha} ${before.ref}`);
  assert.equal(f.git('rev-parse', 'HEAD^').trim(), before.head);
  assert.equal(f.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').trim(), x);
  assert.equal(f.git('show', `HEAD:${x}`), a);
  assert.deepEqual(after.untracked, before.untracked);
  assert.equal(after.staged, before.staged);
  assertFiles(f, 'unrelated user state remains intact', f.cwd, { [x]: a, ...user });
  assert(coordinatorCwd, 'The committing coordinator never entered its mounted workspace.');
  release(f, 'Git commit coordinator released its workspace without reconciliation', [alpha], [coordinatorCwd]);
}
