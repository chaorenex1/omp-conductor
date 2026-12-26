// Exercise the actual native wait/aside path, with a disposable project and scripted model transport.
import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, Evidence, Fixture, read, rpc, x, type Driver } from './p0-driver.ts';
import { arrived, board, dispatch, finished, group, handoff, marked, native, object, project, prompt, rows, run, scripted, snapshot, ticket, wait } from './p1-live-driver.ts';

function* interrupted(label: string) {
  // The first native wait has a five-second idle window, then OMP uses its long wait.
  const first = yield* native(wait(label));
  const wake = first.includes('No job finished within') ? yield* native(wait(`${label}-long`)) : first;
  assert.match(wake, /interrupted by message/i);
}

async function exercise(f: Fixture) {
  f.env.OMP_CONDUCTOR_REPORT_SECONDS = '6';
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { name: 'SearchLead', goal: 'Investigate the input and plan verification of the empty case.' }, 'launch'));
      yield* interrupted('report-wake');
      await arrived(d, 'read-input');
      const first = yield* snapshot(f, call('supervise', { action: 'inspect', reportId: 1 }, 'inspect'));
      assert.equal(object(first.report).reason, 'interval');
      assert.equal(object(first.report).coordinator, 'SearchLead');
      assert.equal(rows(first.tickets)[0]?.name, 'ReadInput');
      assert.equal(rows(first.tickets)[0]?.group, 'SearchFlow');
      yield* run(call('supervise', { action: 'feedback', reportId: 1, decision: 'adjust',
        summary: 'Add the missing boundary case to the plan.', evidence: ['Only ReadInput is assigned.'] }, 'adjust'));
      yield* interrupted('recheck-wake');
      const next = yield* snapshot(f, call('supervise', { action: 'inspect', reportId: 2 }, 'recheck'));
      assert.equal(object(next.report).replyTo, 1);
      assert(rows(next.tickets).some(t => t.name === 'EmptyInput' && t.group === 'BoundaryCases'));
      yield* run(call('supervise', { action: 'feedback', reportId: 2, decision: 'confirm',
        summary: 'The revised plan covers both cases.', evidence: ['EmptyInput is assigned to BoundaryCases.'] }, 'confirm'));
      await finished(d, 'Coordinator');
      const last = yield* snapshot(f, board('final'));
      const reports = object(last.supervision);
      assert.equal(object(reports.current).status, 'confirmed');
      assert.equal(rows(reports.history)[0]?.status, 'answered');
    },
    async *Coordinator() {
      yield* run(project('prepare'));
      yield* run(group('SearchFlow'));
      yield* run(ticket('A', 'ReadInput', 'SearchFlow', [], { access: 'inspect' }));
      yield* native(dispatch(d, 'start-inspection', 'A'));
      yield* interrupted('adjustment-wake');
      const report = object(object((yield* run(board('review-adjustment'))).supervision).current);
      assert.equal(object(report.feedback).decision, 'adjust');
      yield* run(group('BoundaryCases'));
      yield* run(ticket('B', 'EmptyInput', 'BoundaryCases', [], { access: 'inspect', title: 'Verify clearing an empty query' }));
      await arrived(d, 'read-boundary');
      yield* run(call('supervise', { action: 'resolve', reportId: 1, summary: 'Added an independent boundary check.',
        evidence: ['BoundaryCases / EmptyInput'], next: 'Collect both findings.' }, 'answer'));
      await arrived(d, 'confirm');
      await Promise.all([finished(d, 'A'), finished(d, 'B')]);
      yield* native(wait('drain'));
    },
    async *A() {
      yield* native(marked(read(x), 'read-input'));
      await arrived(d, 'confirm');
      yield* run(handoff('seal-read', 'submit', { evidence: ['Read the original query input.'] }));
    },
    async *B() {
      const text = yield* native(marked(read(x), 'read-boundary'));
      assert.match(text, /request=old/);
      await arrived(d, 'confirm');
      yield* run(handoff('seal-boundary', 'submit', { evidence: ['The baseline request is nonempty.'] }));
    },
  }, turn => {
    assert.equal(turn.tools.includes('supervise'), turn.actor === 'Main' || turn.actor === 'Coordinator');
  });
  try { await rpc(d, prompt); assert(d.get('final') && d.get('seal-read') && d.get('seal-boundary')); }
  finally { d.stop(); }
}

if (import.meta.main) {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1');
  const mode = process.argv[2];
  assert(mode === 'local' || mode === 'isolated');
  const evidence = new Evidence(join(tmpdir(), 'conductor-live'), 'supervision', mode);
  console.log(`Supervision ${mode}: ${evidence.dir}`);
  const f = new Fixture(evidence, { isolated: mode === 'isolated', dirty: false });
  try { await exercise(f); evidence.saveStatus('observed'); }
  catch (error) { evidence.saveStatus('failed', String(error)); throw error; }
  finally { await f.clean(); }
}
