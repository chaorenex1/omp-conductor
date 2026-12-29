// OMP_CONDUCTOR_LIVE=1 bun tests/supervision.live.ts <absolute-installed-launcher> <external-evidence-root> <local|isolated>
import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isolateDaemonForSmokeTest } from '@oh-my-pi/pi-coding-agent/daemon/client';
import { cancelNativePreparation } from './autonomous-drain.live.ts';
import { InstalledFixture, LiveEvidence } from './autonomous-team-evidence.ts';
import { currentGoalFormat } from '../src/storage/control-db.ts';
import { call, json, original, read, rpc, shell, write, x, type Driver, type Json, type Step, type ToolResult, type Turn } from './p0-driver.ts';
import {
  arrived, assertFiles, board, dispatch, execution, finished, group, handoff, launch, marked, native, object, project, prompt,
  publication, rejected, result, rows, run, scripted, snapshot, string, ticket, unchangedGit, wait, workspaceProvider,
} from './p1-live-driver.ts';
import { assertCommitted, commitWorktree, quote } from './p2-live-git.ts';

export const summary = (label: string, text: string, evidence: string) =>
  call('supervise', { action: 'report', summary: text, evidence: [evidence], next: 'Continue the checked fixture work.' }, label);
export const inspect = (label: string, goalId: string, reportId: number) => call('supervise', { action: 'inspect', goalId, reportId }, label);
export const advise = (label: string, goalId: string, reportId: number, text: string, evidence: string, decision: 'adjust' | 'confirm' = 'adjust') =>
  call('supervise', { action: 'feedback', goalId, reportId, decision, summary: text, evidence: [evidence] }, label);
export const reportId = (report: Json) => {
  assert(typeof report.id === 'number' && report.id > 0);
  return report.id;
};
export function reports(state: Json) {
  const supervision = object(state.supervision);
  return [...rows(supervision.history), ...(supervision.current ? [object(supervision.current)] : [])];
}
export function modelInputs(e: LiveEvidence, extra?: (turn: Turn) => void) {
  return (turn: Turn) => {
    e.model({ role: turn.actor === 'A' ? 'Expert' : turn.actor, actor: turn.actor, turn: turn.index,
      placement: turn.actor === 'Main' ? 'main' : 'direct', source: 'scripted', system: turn.wire.instructions,
      userAndAsides: turn.text, tools: turn.wire.functions, precedingTool: turn.previous?.label });
    assert.equal(turn.tools.includes('supervise'), turn.actor === 'Main' || turn.actor === 'Coordinator');
    if (turn.actor !== 'Coordinator') {
      assert.doesNotMatch(turn.text, /Supervision report #\d+ was recorded or has new Main advice/);
    }
    extra?.(turn);
  };
}

function inTree(parent: string, candidate: string) {
  const rel = relative(parent, candidate);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

type Exercise = (f: InstalledFixture, e: LiveEvidence) => Promise<void>;
type SupervisionCase = { id: string; run: Exercise; verify?: (state: Json) => void };
export async function supervisionCases(cases: readonly SupervisionCase[]) {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Opt in with OMP_CONDUCTOR_LIVE=1');
  const [, , launcherArg, rootArg, mode, selection] = process.argv;
  assert(launcherArg && rootArg && isAbsolute(launcherArg) && isAbsolute(rootArg), 'Pass absolute launcher and evidence paths');
  assert(mode === 'local' || mode === 'isolated', 'Pass local or isolated');
  const selected = selection ? cases.filter(c => c.id === selection) : cases;
  assert(selected.length, `Unknown supervision scenario: ${selection}`);
  const checkout = realpathSync.native(resolve(import.meta.dir, '..'));
  const launcher = realpathSync.native(launcherArg);
  assert(basename(launcher) === 'omp-conductor.mjs' && !inTree(checkout, launcher), 'Use the installed launcher, not the source checkout');
  const pkgDir = dirname(dirname(launcher));
  const pkg = json(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@chaorenex1/omp-conductor');
  assert.deepEqual(pkg.bin, { 'omp-conductor': 'bin/omp-conductor.mjs' });
  const component = json(readFileSync(join(pkgDir, 'native', 'workspace', 'dist', `${process.platform}-${process.arch}`, 'manifest.json'), 'utf8'));
  const outside = (path: string) => assert(!inTree(checkout, path) && !inTree(pkgDir, path), 'Keep evidence outside the checkout and package');
  outside(resolve(rootArg));
  mkdirSync(rootArg, { recursive: true });
  const root = realpathSync.native(rootArg);
  outside(root);

  const errors: Error[] = [];
  for (const { id, run: test, verify } of selected) {
    const e: LiveEvidence = new LiveEvidence(join(root, 'R2'), id, mode, launcher);
    e.note('installed-package', { version: pkg.version, arch: process.arch, component,
      launcherSha256: createHash('sha256').update(readFileSync(launcher)).digest('hex'), source: 'scripted' });
    console.log(`${mode} ${id}: ${e.dir}`);
    try {
      const stopDaemon = await isolateDaemonForSmokeTest();
      let f: InstalledFixture | undefined;
      try {
        // Use the installed fixture's default Git history, as the native-prepare suite does.
        f = new InstalledFixture(e, { isolated: mode === 'isolated', dirty: false });
        assert(inTree(resolve(pkgDir, '..', '..'), f.installedCli) && !inTree(checkout, f.installedCli), 'OMP must resolve from the installation');
        f.env.OMP_DAEMON_DIR = process.env.OMP_DAEMON_DIR!;
        await test(f, e);
        const durable = stoppedSupervisionBoard(f);
        verify?.(durable);
      } finally {
        try { await stopDaemon(); }
        finally { f?.clean(); }
      }
      e.saveStatus('observed');
      console.log(`Observed ${id}`);
    } catch (error) {
      const failure = error instanceof Error ? error : Error(String(error));
      e.saveStatus('failed', failure.stack ?? failure.message);
      errors.push(failure);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Installed supervision cases failed');
}

function stoppedSupervisionBoard(f: InstalledFixture) {
  using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true });
  const saved = db.query<{ format: number; snapshot: string }, []>('SELECT format, snapshot FROM goals ORDER BY id DESC LIMIT 1').get();
  assert(saved);
  assert.equal(saved.format, currentGoalFormat);
  const state = object(json(saved.snapshot).board);
  const ws = object(state.workspace);
  assert.equal(ws.mode, f.evidence.mode);
  assert.equal(ws.coordinator, undefined, 'Coordinator was still bound after native exit');
  assert.equal(ws.provider, undefined, 'Provider was still bound after native exit');
  f.evidence.snapshot('board', { label: 'read-only-persistence-after-exit', format: saved.format, goalPlan: state.goalPlan,
    goalCompletions: state.goalCompletions, control: state.control, workspace: ws, supervision: state.supervision });
  return state;
}

export function* waitForNativeExit(member: string, label: string, status: 'completed' | 'cancelled' = 'completed') {
  const expected = `<task-result id="${member}" agent="task" status="${status}"`;
  for (let i = 0; i < 5; i++) {
    const output = yield* native(wait(`${label}-${i}`));
    if (output.includes(expected)) return;
  }
  assert.fail(`No native wait result for ${member} (${status})`);
}


const adviser = 'SurveyLead';
const auditGroup = 'Survey';
const plannedValue = 'request=survey-verified\nresponse=old\n';
const message = 'Deliver the verified survey result';

function* feedbackReply(f: InstalledFixture, step: Step, id: number, ...expectedSummaries: string[]) {
  const applied = yield* snapshot(f, step);
  assert.equal(applied.goalId, step.args.goalId);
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
  const check = [f.node, '-e', `require('node:assert/strict').equal(require('node:fs').readFileSync(${JSON.stringify(x)}, 'utf8'), ${JSON.stringify(plannedValue)})`]
    .map(quote).join(' ');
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
      let openGoal: string | undefined;
      start = Date.now();
      e.note('before-real-coordinator-launch', { monotonicMs: performance.now(), wallMs: start });
      yield* native(launch(adviser, 'Check the landed fixture result and create one verified local commit.'));
      if (advice) {
        await arrived(d, 'first-report');
        const active = yield* snapshot(f, board('main-reads-report-goal'));
        openGoal = string(object(active.workspace).goalId);
        const firstReport = result(d, 'first-report');
        assert.equal(firstReport.goalId, openGoal);
        const firstId = reportId(object(firstReport.report));
        const first = yield* snapshot(f, inspect('inspect-first', openGoal, firstId));
        assert.equal(first.goalId, openGoal);
        assert.equal(object(first.report).coordinator, adviser);
        assert(rows(first.tickets).some(t => t.name === 'AlternateSurvey' && t.recordStatus === 'pending'));
        assert(!rows(first.executions).some(t => t.name === 'AlternateSurvey'));
        yield* feedbackReply(f, advise('initial-advice', openGoal, firstId, oldSuggestion, 'An alternate expert was noted but not dispatched.'), firstId, oldSuggestion);
        await arrived(d, 'retained-assignment');
        const nextReport = result(d, 'retained-assignment');
        assert.equal(nextReport.goalId, openGoal);
        const nextId = reportId(object(nextReport.report));
        assert(nextId > firstId);
        yield* feedbackReply(f, advise('late-old-advice', openGoal, firstId, lateSuggestion, 'This addresses the first report only.'), firstId, oldSuggestion, lateSuggestion);
        const next = yield* snapshot(f, inspect('unchanged-new-report', openGoal, nextId));
        assert.equal(next.goalId, openGoal);
        assert.equal(object(next.report).feedback, undefined);
      }
      await finished(d, 'Coordinator');
      yield* waitForNativeExit(adviser, 'await-native-coordinator-exit');
      const state = yield* snapshot(f, board('main-observes-goal-and-report-history'));
      assert.equal(object(state.completion).revision, 1);
      const final = object(state.reportedGit);
      assert.equal(final.coordinator, adviser);
      assert.equal(final.state, 'committed');
      assert.equal(final.commit, f.gitState('main-reads-verified-delivery').head);
      const goalId = string(object(state.workspace).goalId);
      if (openGoal) assert.equal(goalId, openGoal);
      const afterExit = yield* snapshot(f, inspect('read-old-after-exit', goalId, initial));
      assert.equal(afterExit.goalId, goalId);
      const archived = object(afterExit.report);
      assert(reports(state).some(r => r.id === initial));
      if (advice) {
        assert(rows(state.tickets).some(row => row.name === 'AlternateSurvey' && row.recordStatus === 'pending'));
        assert(!rows(state.executions).some(row => row.name === 'AlternateSurvey'));
        rejected(yield advise('post-exit-write-rejected', goalId, initial, 'This must not be recorded.', 'The coordinator exited.'), /current open coordinator run|coordinator has stopped/i);
        const untouched = yield* snapshot(f, inspect('read-old-after-refusal', goalId, initial));
        assert.equal(untouched.goalId, goalId);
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
    async *Coordinator() {
      yield* run(project('create', { text: prompt, source: 'startup', constraints: ['Verify the actual survey file before committing.'] }));
      yield* run(group(auditGroup, { memberNames: ['CheckSurvey'] }));
      if (advice) yield* run(ticket('B', 'AlternateSurvey', auditGroup));
      yield* native(dispatch('explicit-original-dispatch', [
        { actor: 'A', name: 'CheckSurvey', task: 'Read the actual survey input and publish the verified result.' },
      ]));
      await arrived(d, 'read-survey');
      workspaceProvider(f, 'mounted-survey-provider');
      const admitted = execution(yield* snapshot(f, board('mounted-survey-execution')), 'CheckSurvey');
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
        assert.equal(object(execution(state, 'CheckSurvey').active).attemptId, attemptId);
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
      await finished(d, 'A');
      yield* waitForNativeExit(`${adviser}.CheckSurvey`, 'await-survey-job-exit');
      if (!advice) {
        yield* waitForNotice('milestone-report', () => [...notices.keys()].some(id => id > initial));
        const state = yield* snapshot(f, board('read-unanswered-publication-milestone'));
        assert(reports(state).some(r => r.reason === 'milestone' && reportId(r) > initial && notices.has(reportId(r))));
      }
      assertFiles(f, 'landed-survey-before-commit', f.cwd, { [x]: plannedValue });
      unchangedGit(f, 'handoff-is-not-a-commit', before);
      yield* native(marked(shell(check), 'verify-real-survey-before-git'));
      const delivered = yield* commitWorktree(message, 'native-delivery-without-main-approval');
      assertCommitted(f, delivered, before, delivered.tree, message, { [x]: plannedValue });
      yield* snapshot(f, call('supervise', { action: 'report', summary: 'The survey commit was independently verified.',
        evidence: ['The required survey check passed on real worktree bytes.'], next: 'Retain the verified result.',
        git: { state: 'committed', commit: delivered.commit } }, 'survey-git-report'));
      yield* snapshot(f, project('complete', { revision: 1 }, 'survey-goal-complete'));
    },
    async *A() {
      if (advice) rejected(yield marked(read('src/missing-optional-survey.txt'), 'recoverable-native-read-error'), /no such file|not found|does not exist/i);
      assert.match(yield* native(marked(read(x), 'read-survey')), /request=old/);
      await permitWork.promise;
      yield* native(marked(write(x, plannedValue), 'write-survey'));
      publication(yield* snapshot(f, handoff('publish-checked-survey', 'submit', { paths: [x] })), [x], true);
    },
  }, modelInputs(e, turn => {
    if (turn.actor !== 'Coordinator') return;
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
    await rpc(d, prompt);
    const launched = [...d.calls.values()].filter(item => item.actor === 'Coordinator' && item.step.name === 'task');
    assert.deepEqual(launched.map(item => rows(item.step.args.tasks).map(task => task.name)), [['CheckSurvey']]);
    assert(!d.entered.has('B'), 'An advice suggestion or ticket record dispatched the alternate expert');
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

function noDurableUserFeedback(state: Json) {
  assert.deepEqual(state.control ? object(state.control).feedback ?? [] : [], []);
}

if (import.meta.main) await supervisionCases([
  { id: 'T-A16-T-A75-silent-main', run: (f, e) => exercise(f, e, false), verify: noDurableUserFeedback },
  { id: 'T-A17-T-A75-main-advice', run: (f, e) => exercise(f, e, true), verify: noDurableUserFeedback },
  { id: 'step8-cancel-shared-waiter', run: f => cancelNativePreparation(f, false) },
  { id: 'step8-cancel-last-waiter', run: f => cancelNativePreparation(f, true) },
]);