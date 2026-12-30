// OMP_CONDUCTOR_LIVE=1 bun tests/supervision.live.ts <absolute-installed-launcher> <external-evidence-root> [case]
import { strict as assert } from 'node:assert';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { currentGoalFormat } from '../src/storage/control-db.ts';
import { InstalledFixture, LiveEvidence } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { call, original, read, write, x, type Driver, type Json, type Step, type ToolResult, type Turn } from './p0-driver.ts';
import {
  arrived, assertFiles, board, execution, finished, group, marked, native, object, project,
  rejected, result, rows, run, scripted, snapshot, string, ticket, unchangedGit, wait,
} from './p1-live-driver.ts';
import { checkout, emptyEvidenceDir, inside, installedPackage } from './team-acceptance-install.ts';
import { fileHandoff, installedLateWriter, nativeTasks, teamBoards } from './team-installed-scenario.ts';

const adviser = 'SurveyLead';
const checker = 'CheckSurvey';
const auditGroup = 'Survey';
const plannedValue = 'request=survey-verified\nresponse=old\n';
const prompt = 'P0-fixture-command: check the survey and deliver only its verified update without changing Git.';

const summary = (label: string, text: string, evidence: string) =>
  call('supervise', { action: 'report', summary: text, evidence: [evidence], next: 'Continue the checked fixture work.' }, label);
const inspect = (label: string, teamName: string, reportId: number) => call('supervise', { action: 'inspect', teamName, reportId }, label);
const advise = (label: string, teamName: string, reportId: number, text: string, evidence: string) =>
  call('supervise', { action: 'feedback', teamName, reportId, decision: 'adjust', summary: text, evidence: [evidence] }, label);
const reportId = (report: Json) => {
  assert(typeof report.id === 'number' && report.id > 0);
  return report.id;
};
function reports(state: Json) {
  const supervision = object(state.supervision);
  return [...rows(supervision.history), ...(supervision.current ? [object(supervision.current)] : [])];
}
function modelInputs(e: LiveEvidence, monitor: (turn: Turn) => void) {
  return (turn: Turn) => {
    const role = turn.actor === 'Main' ? 'Main' : turn.actor === adviser ? 'Coordinator' : 'Expert';
    e.model({ role, actor: turn.actor, turn: turn.index,
      placement: role === 'Main' ? 'main' : 'direct', source: 'scripted', system: turn.wire.instructions,
      userAndAsides: turn.text, tools: turn.wire.functions, precedingTool: turn.previous?.label });
    assert.equal(turn.tools.includes('supervise'), role !== 'Expert');
    if (role === 'Coordinator') monitor(turn);
    else assert.doesNotMatch(turn.text, /Supervision report #\d+ was recorded or has new Main advice/);
  };
}

function surveyTeam(f: InstalledFixture) {
  return object(teamBoards(f).find(state => state.workspace && object(state.workspace).teamName === adviser));
}

function stoppedSupervisionBoard(f: InstalledFixture) {
  const state = surveyTeam(f);
  assert.equal(state.format, currentGoalFormat);
  const ws = object(state.workspace);
  assert.equal(ws.mode, undefined);
  assert.equal(ws.coordinator, undefined, 'Coordinator was still bound after native exit');
  assert.equal(ws.provider, undefined, 'Provider was still bound after native exit');
  assert.deepEqual(state.control ? object(state.control).feedback ?? [] : [], []);
  assert.equal(object(object(state.supervision).current).feedback, undefined);
  f.evidence.snapshot('board', { label: 'read-only-persistence-after-exit', ...state });
}

function* feedbackReply(f: InstalledFixture, step: Step, id: number, ...expectedSummaries: string[]) {
  const applied = yield* snapshot(f, step);
  assert.equal(applied.teamName, step.args.teamName);
  const report = object(applied.report);
  assert.equal(report.id, id);
  const opinions = rows(report.feedback);
  assert.deepEqual(opinions.map(r => r.summary), expectedSummaries);
  assert(opinions.every(r => r.source === 'main' && r.decision === 'adjust'));
}

function noUserFeedback(data: Json) {
  assert.deepEqual(data.feedback ?? [], [], 'Advice became user feedback');
}

async function exercise(f: InstalledFixture, e: LiveEvidence, advice: boolean) {
  const before = f.gitState('before-survey-work');
  f.env.OMP_CONDUCTOR_REPORT_SECONDS = advice ? '180' : '6';
  const oldSuggestion = 'Consider replacing the first survey expert.';
  const lateSuggestion = 'Late suggestion for the first report: ask a replacement expert to cross-check.';
  const retain = 'The original expert recovered; retain the same assignment and check its independent result.';
  const permitWork = Promise.withResolvers<void>();
  const notices = new Map<number, number>();
  const seen = new Map<number, number>();
  let initial: number;
  let later: number;
  let start: number;
  const d: Driver = scripted(f, {
    async *Main() {
      let openTeam: string | undefined;
      start = Date.now();
      e.note('before-real-coordinator-launch', { monotonicMs: performance.now(), wallMs: start });
      yield* native(nativeTasks([[adviser, 'Verify the separate survey branch, deliver the checked file, and leave Git untouched.']], 'launch-survey'));
      if (advice) {
        await arrived(d, 'first-report');
        openTeam = string(object(surveyTeam(f).workspace).teamName);
        const active = yield* snapshot(f, board('main-reads-report-team', { teamName: openTeam }));
        assert.equal(active.teamName, adviser);
        const firstReport = result(d, 'first-report');
        assert.equal(firstReport.teamName, openTeam);
        const firstId = reportId(object(firstReport.report));
        const first = yield* snapshot(f, inspect('inspect-first', openTeam, firstId));
        assert.equal(first.teamName, openTeam);
        assert.equal(object(first.report).coordinator, adviser);
        assert(rows(first.tickets).some(t => t.name === 'AlternateSurvey' && t.recordStatus === 'pending'));
        assert(!rows(first.executions).some(t => t.name === 'AlternateSurvey'));
        yield* feedbackReply(f, advise('initial-advice', openTeam, firstId, oldSuggestion, 'An alternate expert was noted but not dispatched.'), firstId, oldSuggestion);
        await arrived(d, 'retained-assignment');
        const nextReport = result(d, 'retained-assignment');
        assert.equal(nextReport.teamName, openTeam);
        const nextId = reportId(object(nextReport.report));
        assert(nextId > firstId);
        yield* feedbackReply(f, advise('late-old-advice', openTeam, firstId, lateSuggestion, 'This addresses the first report only.'), firstId, oldSuggestion, lateSuggestion);
        const next = yield* snapshot(f, inspect('unchanged-new-report', openTeam, nextId));
        assert.equal(next.teamName, openTeam);
        assert.equal(object(next.report).feedback, undefined);
      }
      await finished(d, adviser);
      yield* native(wait('await-native-coordinator-exit'));
      const teamName = string(object(surveyTeam(f).workspace).teamName);
      if (openTeam) assert.equal(teamName, openTeam);
      const state = yield* snapshot(f, board('main-observes-goal-and-report-history', { teamName }));
      assert.equal(object(state.completion).revision, 1);
      const final = object(state.reportedGit);
      assert.equal(final.coordinator, adviser);
      assert.equal(final.state, 'not_committed');
      assert.equal(final.source, 'coordinator_report');
      assert.equal(final.commit, undefined);
      const afterExit = yield* snapshot(f, inspect('read-old-after-exit', teamName, initial));
      assert.equal(afterExit.teamName, teamName);
      const archived = object(afterExit.report);
      assert(reports(state).some(r => r.id === initial));
      if (advice) {
        assert(rows(state.tickets).some(row => row.name === 'AlternateSurvey' && row.recordStatus === 'pending'));
        assert(!rows(state.executions).some(row => row.name === 'AlternateSurvey'));
        rejected(yield advise('post-exit-write-rejected', teamName, initial, 'This must not be recorded.', 'The coordinator exited.'), /current open coordinator run|coordinator has stopped/i);
        const untouched = yield* snapshot(f, inspect('read-old-after-refusal', teamName, initial));
        assert.equal(untouched.teamName, teamName);
        const reread = object(untouched.report);
        assert.deepEqual(reread, archived);
        assert.deepEqual(rows(reread.feedback).map(item => item.summary), [oldSuggestion, lateSuggestion]);
      } else {
        assert(reports(state).some(item => reportId(item) > initial && item.reason === 'milestone'));
        assert(rows(object(state.supervision).history).some(item => item.id === initial && item.reason === 'interval'));
        assert(reports(state).every(item => item.feedback === undefined));
      }
      noUserFeedback(state);
    },
    async *[adviser]() {
      yield* run(project('create', { text: prompt, source: 'startup', constraints: ['Verify the actual survey file before delivery.'] }));
      if (advice) {
        yield* run(group(auditGroup));
        yield* run(ticket('Alternate', 'AlternateSurvey', auditGroup));
      }
      yield* native(nativeTasks([[checker, 'Read the actual survey input and submit the verified result to the team mainline.']], 'explicit-original-dispatch'));
      await arrived(d, 'read-survey');
      const provider = object(object(surveyTeam(f).workspace).provider);
      assert.equal(provider.state, 'mounted');
      e.note('provider-mount-observed', { label: 'mounted-survey-provider', provider });
      const admitted = execution(yield* snapshot(f, board('mounted-survey-execution')), checker);
      const attemptId = object(admitted.active).attemptId;
      if (advice) {
        initial = reportId(object((yield* snapshot(f, summary('first-report', 'The original survey expert is on the mounted work.',
          'The explicit launch and original input read succeeded.'))).report));
        const firstNotice = () => (notices.get(initial) ?? 0) >= 1;
        yield* waitForNotice('initial-advice', firstNotice);
        const first = yield* snapshot(f, board('coordinator-reads-initial-advice'));
        const advised = object(reports(first).find(r => r.id === initial));
        assert.deepEqual(rows(advised.feedback).map(r => r.summary), [oldSuggestion]);
        const replied = object((yield* snapshot(f, summary('retained-assignment', retain, 'The missing optional file did not invalidate the actual input.'))).report);
        later = reportId(replied);
        yield* waitForNotice('late-advice', () => (notices.get(initial) ?? 0) >= 2);
        const state = yield* snapshot(f, board('coordinator-observes-late-old-advice'));
        noUserFeedback(state);
        assert.equal(reports(state).find(r => r.id === later)?.feedback, undefined);
        assert.deepEqual(rows(reports(state).find(r => r.id === initial)?.feedback).map(r => r.summary), [oldSuggestion, lateSuggestion]);
        assert(rows(state.tickets).some(row => row.name === 'AlternateSurvey' && row.recordStatus === 'pending'));
        assert(!rows(state.executions).some(row => row.name === 'AlternateSurvey'));
        assert.equal(object(execution(state, checker).active).attemptId, attemptId);
      } else {
        let timer: Json | undefined;
        for (let n = 0; !timer && n < 16; n++) {
          await delay(600);
          const state = yield* snapshot(f, board(`read-unanswered-interval-${n}`));
          timer = reports(state).find(r => r.reason === 'interval' && notices.has(reportId(r)));
        }
        assert(timer, 'Real report interval yielded no coordinator model notice');
        initial = reportId(timer);
        assert(typeof timer.at === 'number' && timer.at - start >= 6000);
        assert.equal(timer.feedback, undefined);
      }
      permitWork.resolve();
      await finished(d, checker);
      yield* native(wait('await-survey-job-exit'));
      if (!advice) {
        yield* waitForNotice('milestone-report', () => [...notices.keys()].some(id => id > initial));
        const state = yield* snapshot(f, board('read-unanswered-mainline-milestone'));
        assert(reports(state).some(r => r.reason === 'milestone' && reportId(r) > initial && notices.has(reportId(r))));
      }
      assertFiles(f, 'submitted-survey-does-not-write-back', f.cwd, { [x]: original });
      unchangedGit(f, 'handoff-does-not-stage-or-commit', before);
      assert.match(yield* native(marked(read(x), 'verify-team-mainline-survey')), /request=survey-verified/);
      const delivery = yield* snapshot(f, project('deliver', { paths: [x], opKey: 'survey-delivery' }, 'survey-delivery'));
      assert.equal(delivery.state, 'delivered');
      assert.deepEqual(delivery.written, [x]);
      assertFiles(f, 'explicitly-delivered-survey', f.cwd, { [x]: plannedValue });
      unchangedGit(f, 'delivery-does-not-stage-or-commit', before);
      yield* snapshot(f, call('supervise', { action: 'report', summary: 'The survey result was delivered without a Git commit.',
        evidence: ['The delivered survey file matched the checked team mainline.'], next: 'Retain the verified result.',
        git: { state: 'not_committed' } }, 'survey-git-report'));
      yield* snapshot(f, project('complete', { revision: 1 }, 'survey-goal-complete'));
    },
    async *[checker]() {
      if (advice) rejected(yield marked(read('src/missing-optional-survey.txt'), 'recoverable-native-read-error'), /no such file|not found|does not exist/i);
      assert.match(yield* native(marked(read(x), 'read-survey')), /request=old/);
      await permitWork.promise;
      yield* native(marked(write(x, plannedValue), 'write-survey'));
      const receipt = yield* snapshot(f, fileHandoff('submit-checked-survey', 'submit', [x]));
      assert.equal(receipt.state, 'succeeded');
      assert.equal(receipt.disposition, 'merged');
      assert.deepEqual(receipt.paths, [x]);
    },
  }, modelInputs(e, turn => {
    const counts = new Map<number, number>();
    for (const match of turn.text.matchAll(/Supervision report #(\d+) was recorded or has new Main advice/g)) {
      const id = Number(match[1]);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    for (const [id, count] of counts) {
      if (count <= (seen.get(id) ?? 0)) continue;
      notices.set(id, count);
      seen.set(id, count);
      e.note('actual-coordinator-report-input', { id, count, turn: turn.index, monotonicMs: performance.now() });
    }
  }));
  assertFiles(f, 'original-survey', f.cwd, { [x]: original });
  try {
    await liveRpc(f, e, prompt, { deadline: 70_000 });
    if (d.failure) throw d.failure;
    assert(d.completed.has('Main'));
    const launched = [...d.calls.values()].filter(item => item.actor === adviser && item.step.name === 'task');
    assert.deepEqual(launched.map(item => rows(item.step.args.tasks).map(task => task.name)), [[checker]]);
    assert(!d.entered.has('AlternateSurvey'), 'An advice suggestion or ticket record dispatched the alternate expert');
    stoppedSupervisionBoard(f);
    unchangedGit(f, 'after-coordinator-exit', before);
    if (!advice) {
      assert(![...d.calls.values()].some(item => item.actor === 'Main' && (item.step.name === 'write' || item.step.args.action === 'feedback')));
    }
  } finally {
    permitWork.resolve();
    d.stop();
  }
}

function* waitForNotice(label: string, received: () => boolean): Generator<Step, void, ToolResult> {
  for (let i = 0; i < 4 && !received(); i++) yield* native(wait(`${label}-${i}`));
  assert(received(), `${label}: no matching report appeared in the coordinator's real model input`);
}

if (import.meta.main) {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Opt in with OMP_CONDUCTOR_LIVE=1');
  const [, , launcherArg, rootArg, selection] = process.argv;
  assert(launcherArg && rootArg && isAbsolute(launcherArg) && isAbsolute(rootArg), 'Pass absolute launcher and evidence paths');
  const cases = [
    { id: 'T-A16-T-A75-silent-main', run: (f: InstalledFixture, e: LiveEvidence) => exercise(f, e, false) },
    { id: 'T-A17-T-A75-main-advice', run: (f: InstalledFixture, e: LiveEvidence) => exercise(f, e, true) },
    { id: 'late-writer-cancellation', run: installedLateWriter },
  ];
  const selected = selection ? cases.filter(c => c.id === selection) : cases;
  assert(selected.length, `Unknown supervision scenario: ${selection}`);
  const { launcher, pkgDir, pkgEvidence } = installedPackage(launcherArg);
  const root = emptyEvidenceDir(rootArg, [checkout, pkgDir]);
  const errors: Error[] = [];
  for (const { id, run: test } of selected) {
    const e = new LiveEvidence(root, id, launcher);
    const f = new InstalledFixture(e);
    f.env.OMP_DAEMON_DIR = join(f.dir, 'daemon');
    if (process.env.PI_NATIVES_DIR) f.env.PI_NATIVES_DIR = process.env.PI_NATIVES_DIR;
    e.note('installed-package', { ...pkgEvidence, arch: process.arch, source: 'scripted' });
    try {
      try {
        assert(inside(resolve(pkgDir, '..', '..'), f.installedCli) && !inside(checkout, f.installedCli), 'OMP must resolve from the installation');
        await test(f, e);
      } finally { f.clean(); }
      e.saveStatus('observed');
      console.log(`Observed ${id}: ${e.dir}`);
    } catch (error) {
      const failure = error instanceof Error ? error : Error(String(error));
      e.saveStatus('failed', failure.stack ?? failure.message);
      errors.push(failure);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Installed supervision cases failed');
}