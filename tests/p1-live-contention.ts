import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { call, edit, json, original, outside, read, rpc, variant, x, y, type Driver, type Fixture, type Json } from './p0-driver.ts';
import {
  arrived, assertFiles, board, branches, dispatch, duty, finished, group, handoff, ids, marked, native, object, project, prompt,
  publication, receipt, result, rows, run, scripted, snapshot, string, ticket, unchangedGit, wait, winfsp,
} from './p1-live-driver.ts';

const value = (request: string) => `request=${request}\nresponse=old\n`;
const winner = value('first-writer'), loser = value('contending-writer'), later = value('successor');
const originalOutside = 'outside-unchanged\n', firstOutside = 'outside=published\n';
const originalVariant = 'export const branchValue = "baseline-p0";\n';
const losingVariant = 'export const branchValue = "contending-draft";\n';
const saves = ['draft-one', 'draft-two', 'draft-three'];
const checkNames = ['firstWriter', 'contendingWriter'] as const;
const digest = (contents: string) => createHash('sha256').update(contents).digest('hex');

export async function contention(f: Fixture) {
  const before = f.gitState('contention-original');
  const checker = join(f.dir, 'contention-check.cjs'), log = join(f.dir, 'contention-checks.jsonl');
  const first = handoff('first-publication', 'submit', { paths: [x, outside] });
  const competing = handoff('competing-publication', 'submit', { paths: [x, variant] });
  const blocks = { firstWriter: Promise.withResolvers<void>(), contendingWriter: Promise.withResolvers<void>() };
  const entered = new Set<string>();
  const modelReply = Promise.withResolvers<void>();
  let firstReplyHeld = false;
  let hotRoot: string, competingRoot: string, base: string;
  const disk = (label: string, xx: string, o = originalOutside) =>
    assertFiles(f, label, f.cwd, { [x]: xx, [y]: 'other\n', [outside]: o, [variant]: originalVariant });
  const expectWarning = (page: Json) => {
    assert(rows(page.items).some(row => row.kind === 'risk' && row.baseRev === base &&
      (row.risk === 'overlap' || row.risk === 'comparison-needed') && Array.isArray(row.paths) && row.paths.includes(x)), JSON.stringify(page));
    assert(!JSON.stringify(page).includes('request='), 'Draft bytes leaked through cross-group warning');
  };
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { name: 'ContentionLead', goal: 'Observe real candidate check contention and historical publication receipts.' }, 'contention-launch'));
      await finished(d, 'Coordinator');
    },
    async *Coordinator() {
      yield* run(project('prepare'));
      for (const name of ['hot', 'competing']) yield* run(group(name));
      yield* run(ticket('A', 'PublishCheckedRequest', 'hot', [x, outside], { submissionCheck: checkNames[0] }));
      yield* run(ticket('B', 'DraftSharedResponse', 'hot', [y, x]));
      yield* run(ticket('C', 'PublishCompetingRequest', 'competing', [x, variant], { submissionCheck: checkNames[1] }));
      yield* native(dispatch(d, 'dispatch-contention', 'A', 'B', 'C'));
      await arrived(d, 'A-outside-draft');
      await arrived(d, 'C-variant-draft');
      const provider = winfsp(yield* snapshot(f, project('status', {}, 'contention-provider')));
      const views = object(provider.views);
      hotRoot = string(object(views.hot).cwd);
      competingRoot = string(object(views.competing).cwd);
      assert.equal(new Set([f.cwd, hotRoot, competingRoot]).size, 3);
      const overview = yield* snapshot(f, board('same-base-before-checks'));
      assert.equal(object(overview.workspace).head, base);
      const attemptA = string(object(duty(overview, ids(d, 'A')[0]!).active).attemptId);
      const attemptB = string(object(duty(overview, ids(d, 'B')[0]!).active).attemptId);
      const attemptC = string(object(duty(overview, ids(d, 'C')[0]!).active).attemptId);
      for (const name of ['hot', 'competing']) assert.equal(branches(overview, name).syncedRev, base);
      await d.until('both independent Node preflights reached', () => entered.size === 2 || undefined);
      await arrived(d, `B-${saves.at(-1)}`);
      for (const [attempt, step] of [[attemptA, first], [attemptC, competing]] as const) {
        const key = string(step.args.opKey);
        const pending = yield* snapshot(f, receipt(attempt, key, `pending-${key}`));
        assert.equal(object(pending.receipt).state, 'pending');
      }
      const during = yield* snapshot(f, board('same-base-with-churn'));
      assert.equal(object(during.workspace).head, base);
      const hot = branches(during, 'hot');
      assert.equal(hot.syncedRev, base);
      assert.equal(branches(during, 'competing').syncedRev, base);
      assert(Number(hot.workRev) > Number(branches(overview, 'hot').workRev));
      const events = yield* snapshot(f, board('churn-author-events', { groupId: 'hot', view: 'changes', cursor: 0 }));
      for (const saved of saves) {
        const call = d.need(`B-${saved}`);
        const attached = object(json(call.text.split('\n').at(-1)!).conductorCollaboration);
        assert.equal(attached.callId, call.id);
        const save = rows(attached.events).find(row => row.kind === 'saved');
        const event = rows(events.items).find(row => row.eventId === save?.eventId);
        assert(event, `Missing durable change for ${saved}`);
        assert.deepEqual(event.paths, [y]);
        assert(rows(event.contributors).some(who => who.attemptId === attemptB && who.origin === 'draft'));
      }
      disk('both-checks-held-original', original);
      assertFiles(f, 'hot-drafts-while-check-held', hotRoot, { [x]: winner, [y]: 'draft-three\n', [outside]: firstOutside });
      f.evidence.note('release-candidate-check', { check: checkNames[0], expectedMain: base });
      blocks.firstWriter.resolve();
      await d.until('A next model reply is held after genuine handoff receipt', () => firstReplyHeld || undefined);
      const historical = object((yield* snapshot(f, receipt(attemptA, 'first-publication', 'A-receipt-before-successor'))).receipt);
      assert.equal(historical.state, 'succeeded');
      const a = result(d, 'first-publication');
      assert.equal(object(historical.result).treeRef, a.publishedRev);
      f.evidence.note('release-candidate-check', { check: checkNames[1], expectedMain: base, actualMain: a.publishedRev });
      blocks.contendingWriter.resolve();
      await arrived(d, 'B-successor');
      const head = result(d, 'B-successor').publishedRev;
      assert.notEqual(head, a.publishedRev);
      assert.equal(object((yield* snapshot(f, board('head-while-A-reply-is-held'))).workspace).head, head);
      assert.deepEqual(object((yield* snapshot(f, receipt(attemptA, 'first-publication', 'A-receipt-after-successor'))).receipt), historical);
      const history = yield* snapshot(f, board('published-after-images', { groupId: 'hot', view: 'diff', cursor: 0 }));
      const batches = rows(history.items).filter(row => row.kind === 'published');
      assert.deepEqual(batches.map(batch => batch.batchId), [a.batchId, result(d, 'B-successor').batchId]);
      for (const [batch, bytes] of [[batches[0]!, winner], [batches[1]!, later]] as const) {
        const delta = rows(batch.diff).find(file => file.path === x);
        assert.equal(object(delta?.after).object, digest(bytes));
      }
      disk('successor-before-A-model-reply', later, firstOutside);
      f.evidence.note('release-model-reply', { actor: 'A', original: a.publishedRev, current: head });
      modelReply.resolve();
      await finished(d, 'A');
      await finished(d, 'B');
      yield* native(wait('contention-jobs-terminal'));
      assert.equal(object((yield* snapshot(f, board('contention-final'))).workspace).head, head);
    },
    async *A() {
      yield* native(read(x));
      yield* native(marked(edit(x, 'request=old', 'request=first-writer'), 'A-x-draft'));
      yield* native(read(outside));
      yield* native(marked(edit(outside, 'outside-unchanged', 'outside=published'), 'A-outside-draft'));
      await arrived(d, 'same-base-before-checks');
      expectWarning(yield* snapshot(f, board('A-cross-group-warning', { view: 'changes', cursor: 0 })));
      const published = publication(yield* snapshot(f, first), [x, outside], true);
      assert.equal(published.previousRev, base);
      assert.deepEqual(rows(published.checks).map(check => check.name), [checkNames[0]]);
      disk('A-verified-batch-before-successor', winner, firstOutside);
      assertFiles(f, 'B-draft-retained-by-A-publication', hotRoot, { [y]: 'draft-three\n' });
      // The provider has received the real tool result; only its next assistant reply is held.
      firstReplyHeld = true;
      f.evidence.note('hold-model-reply', { actor: 'A', callId: d.need('first-publication').id,
        batch: published.batchId, version: published.publishedRev, treeRef: published.treeRef });
      d.signal();
      await modelReply.promise;
      assert.deepEqual(yield* snapshot(f, marked(first, 'A-exact-key-replay')), published);
      disk('historical-replay-does-not-overwrite-B', later, firstOutside);
    },
    async *B() {
      await d.until('Node checks hold both candidate roots', () => entered.size === 2 || undefined);
      let old = 'other';
      for (const saved of saves) {
        yield* native(read(y));
        yield* native(marked(edit(y, old, saved), `B-${saved}`));
        old = saved;
      }
      await finished(d, 'C');
      assert.match(yield* native(marked(read(x), 'B-rereads-A-postimage')), /request=first-writer/);
      yield* native(marked(edit(x, 'request=first-writer', 'request=successor'), 'B-superseding-write'));
      const successor = publication(yield* snapshot(f, handoff('B-successor', 'ready', { paths: [x] })), [x]);
      assert.equal(successor.previousRev, result(d, 'first-publication').publishedRev);
      assertFiles(f, 'B-private-draft-after-successor', hotRoot, { [x]: later, [y]: 'draft-three\n' });
    },
    async *C() {
      const overview = yield* snapshot(f, board('C-original-base'));
      base = string(object(overview.workspace).head);
      yield* native(read(x));
      yield* native(marked(edit(x, 'request=old', 'request=contending-writer'), 'C-x-draft'));
      yield* native(read(variant));
      yield* native(marked(edit(variant, 'baseline-p0', 'contending-draft'), 'C-variant-draft'));
      await arrived(d, 'same-base-before-checks');
      expectWarning(yield* snapshot(f, board('C-cross-group-warning', { view: 'changes', cursor: 0 })));
      const aborted = yield* snapshot(f, competing);
      assert.equal(aborted.state, 'aborted', JSON.stringify(aborted));
      assert.equal(aborted.code, 'NEEDS_SYNC', JSON.stringify(aborted));
      const published = result(d, 'first-publication');
      const conflict = rows(aborted.conflicts).find(row => row.baseRev === base && row.targetRev === published.publishedRev &&
        Array.isArray(row.paths) && row.paths.includes(x));
      assert(conflict, JSON.stringify(aborted));
      assert(rows(conflict.contributors).some(who => who.attemptId === published.attemptId && who.origin === 'published'));
      assertFiles(f, 'loser-keeps-both-drafts', competingRoot, { [x]: loser, [variant]: losingVariant });
      disk('losing-batch-did-not-land', winner, firstOutside);
    },
  });
  writeFileSync(checker, `const fs = require('node:fs');
const http = require('node:http');
const [url, log, check] = process.argv.slice(2);
function record(stage) {
  const files = Object.fromEntries(${JSON.stringify([x, y, outside, variant])}.map(path => [path, fs.readFileSync(path, 'utf8')]));
  fs.appendFileSync(log, JSON.stringify({ check, stage, cwd: process.cwd(), pid: process.pid, files }) + '\\n');
}
record('entered');
const route = new URL(url);
route.searchParams.set('pid', process.pid);
route.searchParams.set('check', check);
http.get(route, response => {
  response.resume();
  response.on('end', () => {
    if (response.statusCode !== 200) process.exitCode = 1;
    else record('released');
  });
}).on('error', error => { console.error(error.message); process.exitCode = 1; });
`);
  f.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify(Object.fromEntries(checkNames.map(name => [name, [f.node, checker, `${d.server.url}hold`, log, name]])));
  d.hold = async (pid, request) => {
    const name = new URL(request.url).searchParams.get('check');
    assert(name === 'firstWriter' || name === 'contendingWriter');
    assert(!entered.has(name), `Candidate check unexpectedly repeated: ${name}`);
    entered.add(name);
    f.evidence.note('node-candidate-check-entered', { check: name, pid });
    d.signal();
    await blocks[name].promise;
    return new Response(null, { status: 200 });
  };
  try { await rpc(d, prompt); }
  finally {
    for (const block of Object.values(blocks)) block.resolve();
    modelReply.resolve();
    d.stop();
  }
  const runs = readFileSync(log, 'utf8').trim().split('\n').map(json);
  for (const check of checkNames) {
    const match = runs.filter(entry => entry.check === check);
    const expected = check === checkNames[0] ? { [x]: winner, [y]: 'other\n', [outside]: firstOutside, [variant]: originalVariant }
      : { [x]: loser, [y]: 'other\n', [outside]: originalOutside, [variant]: losingVariant };
    assert.deepEqual(match.map(entry => entry.stage), ['entered', 'released']);
    assert.notEqual(match[0]!.cwd, f.cwd);
    assert.deepEqual(match[1], { ...match[0], stage: 'released' });
    assert.deepEqual(match[0]!.files, expected);
    f.evidence.snapshot('files', { label: 'configured-node-check', check, runs: match });
  }
  disk('original-after-contention', later, firstOutside);
  unchangedGit(f, 'contention-git-layers-unchanged', before);
}
