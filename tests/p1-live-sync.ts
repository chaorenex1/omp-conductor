import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { call, edit, json, optional, original, outside, read, rpc, shell, variant, x, y, type Driver, type Fixture, type Json } from './p0-driver.ts';
import {
  arrived, assertFiles, board, dispatch, finished, group, handoff, ids, marked, native, object, project, prompt,
  publication, rejected, result, rows, run, scripted, snapshot, string, ticket, unchangedGit, wait, winfsp,
} from './p1-live-driver.ts';

const update = (value: string) => `request=${value}\nresponse=old\n`;
const remote = update('source'), local = update('consumer');
const firstBatch = 'outside=first-publication\n', latestBatch = 'outside=latest-publication\n';
const oldOutside = 'outside-unchanged\n', peer = 'peer-only\n';
const oldVariant = 'export const branchValue = "baseline-p0";\n', ownVariant = 'export const branchValue = "independent";\n';
const resolve = (resolution: string, fields: Json, label: string) => call('group', { action: 'resolve', resolution, ...fields }, label);

async function observedValue(root: string, path: string, value: string) {
  const fullPath = join(root, path);
  const until = performance.now() + 4000;
  do {
    if (optional(fullPath)?.toString() === value) return;
    await delay(45);
  } while (performance.now() < until);
  assert.equal(optional(fullPath)?.toString(), value, `No real mount switch for ${path} at ${root}`);
}

// Actual provider and native shell barrier: T-A112/113/114/119/128 representative boundary.
export async function crossGroupSync(f: Fixture) {
  const before = f.gitState('sync-before');
  const held = Promise.withResolvers<number>(), resume = Promise.withResolvers<void>();
  const roots = Promise.withResolvers<{ source: string; consumer: string; other: string }>();
  const observeReal = (label: string, xx: string, yy: string, o: string, v = oldVariant) =>
    assertFiles(f, label, f.cwd, { [x]: xx, [y]: yy, [outside]: o, [variant]: v });
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { name: 'BranchSyncLead', goal: 'Verify automatic cross-group sync and scoped conflict resolution.' }, 'launch'));
      await finished(d, 'Coordinator');
    },
    async *Coordinator() {
      yield* run(project('prepare'));
      for (const name of ['source', 'consumer', 'other']) yield* run(group(name));
      yield* run(ticket('A', 'PublishUpstreamRequest', 'source', [x, outside]));
      yield* run(ticket('B', 'ResolveConsumerDrift', 'consumer', [x, y]));
      yield* run(ticket('C', 'PublishConsumerResponse', 'consumer', [y]));
      yield* run(ticket('D', 'PublishIndependentVariant', 'other', [variant]));
      yield* native(dispatch(d, 'dispatch-three-groups', 'A', 'B', 'C', 'D'));
      await arrived(d, 'D-draft');
      await arrived(d, 'cross-group-risk');
      const status = winfsp(yield* snapshot(f, project('status', {}, 'sync-provider')));
      const mounted = object(status.views);
      const known = { source: string(object(mounted.source).cwd), consumer: string(object(mounted.consumer).cwd),
        other: string(object(mounted.other).cwd) };
      assert.equal(new Set([f.cwd, ...Object.values(known)]).size, 4);
      roots.resolve(known);
      await held.promise;
      await arrived(d, 'other-sync-observed');
      // A BUSY receipt is emitted after the bounded safe point; the other branch may switch first.
      const target = result(d, 'source-first').publishedRev;
      let deferred = false;
      for (let i = 0; i < 12 && !deferred; i++) {
        const pending = yield* run(board(`busy-consumer-inputs-${i}`, { groupId: 'consumer', view: 'inputs', cursor: 0 }));
        deferred = rows(pending.items).some(row => row.kind === 'pending' && row.targetRev === target && row.summary === 'BUSY');
        if (deferred) f.evidence.snapshot('board', { label: 'busy-consumer-inputs', ...pending });
        else await delay(75);
      }
      assert(deferred, 'Held native shell did not produce a durable pending consumer notice');
      assertFiles(f, 'held-consumer-preserves-full-old-batch', known.consumer, { [x]: local, [y]: peer, [outside]: oldOutside });
      observeReal('first-batch-independent-original', remote, 'other\n', firstBatch);
      resume.resolve();
      await finished(d, 'A');
      await finished(d, 'B');
      await finished(d, 'C');
      await finished(d, 'D');
      yield* native(wait('sync-native-jobs-terminal'));
      yield* snapshot(f, board('sync-final-board'));
    },
    async *A() {
      yield* native(marked(read(x), 'source-read-x'));
      yield* native(marked(edit(x, 'request=old', 'request=source'), 'source-draft-x'));
      yield* native(marked(read(outside), 'source-read-outside'));
      yield* native(marked(edit(outside, 'outside-unchanged', 'outside=first-publication'), 'source-draft-outside'));
      await arrived(d, 'B-draft');
      const risk = yield* snapshot(f, board('cross-group-risk', { view: 'changes', cursor: 0, limit: 50 }));
      assert(rows(risk.items).some(item => item.risk === 'overlap' || item.risk === 'comparison-needed'), JSON.stringify(risk));
      assert(!JSON.stringify(risk).includes('request=consumer'), 'Peer branch draft body crossed a tool boundary');
      await held.promise;
      observeReal('only-drafts-before-source', original, 'other\n', oldOutside);
      publication(yield* snapshot(f, handoff('source-first', 'ready', { paths: [x, outside] })), [x, outside]);
      await arrived(d, 'consumer-first-conflict');
      yield* native(marked(read(outside), 'source-read-followup'));
      yield* native(marked(edit(outside, 'outside=first-publication', 'outside=latest-publication'), 'source-followup-draft'));
      publication(yield* snapshot(f, handoff('source-followup', 'submit', { paths: [outside] })), [outside], true);
    },
    async *B() {
      yield* native(marked(read(y), 'B-stale-y-read'));
      await arrived(d, 'C-peer-draft');
      const stale = yield marked(edit(y, 'other', 'B losing overwrite'), 'B-rejected-stale-edit');
      rejected(stale, /stale|conflict|changed|overlap/i);
      const attached = /^.*(\{"conductorCollaboration":.*\})$/m.exec(stale.text);
      assert(attached, `No same-call collaboration event on rejected native write: ${stale.text}`);
      const event = object(json(attached[1]!).conductorCollaboration);
      assert.equal(event.callId, stale.id);
      assert(rows(event.events).some(row => object(row.dispute).operation === 'save'));
      yield* native(marked(read(x), 'consumer-read-x'));
      yield* native(marked(edit(x, 'request=old', 'request=consumer'), 'B-draft'));
      const { consumer } = await roots.promise;
      // An unknown-write shell validates all the caller's read witnesses before entry.
      yield* native(marked(read(x), 'consumer-refresh-own-x'));
      yield* native(marked(read(y), 'consumer-refresh-peer-y'));
      yield* native(marked(shell(`node probe.cjs hold '${d.server.url}hold'`), 'consumer-shell-terminates'));
      const base = result(d, 'source-first').previousRev;
      const firstTarget = result(d, 'source-first').publishedRev;
      const dispute = async function* (target: unknown, prefix: string) {
        for (let i = 0; i < 14; i++) {
          const page = yield* run(board(`${prefix}-${i}`, { view: 'disputes', cursor: 0, limit: 50 }));
          const found = rows(page.items).flatMap(item => item.dispute ? [object(item.dispute)] : [])
            .find(row => row.operation === 'sync' && row.status === 'open' && row.targetRev === target);
          if (found) return found;
          await delay(75);
        }
        throw Error(`No durable sync dispute for ${target}`);
      };
      const first = yield* dispute(firstTarget, 'await-first-sync-dispute');
      assert.equal(first.baseRev, base);
      assert(rows(first.contributors).some(row => row.groupId === 'source' || row.attemptId === result(d, 'source-first').attemptId));
      const conflict = yield* snapshot(f, handoff('consumer-first-conflict', 'submit', { paths: [x] }));
      assert.equal(conflict.state, 'aborted');
      assert(rows(conflict.conflicts).some(row => row.conflictId === first.conflictId), JSON.stringify(conflict));
      assertFiles(f, 'actual-conflict-keeps-old-consumer-view', consumer, { [x]: local, [y]: peer, [outside]: oldOutside });
      await arrived(d, 'source-followup');
      const latest = result(d, 'source-followup').publishedRev;
      const current = yield* dispute(latest, 'await-latest-sync-dispute');
      assert.notEqual(current.conflictId, first.conflictId);
      const proposed = yield* snapshot(f, resolve('propose', { conflictId: current.conflictId, choice: 'local' }, 'keep-local-decision'));
      const decisionId = string(proposed.id);
      const localAuthor = rows(current.contributors).find(row => row.ticketId === ids(d, 'B')[0]);
      assert.deepEqual(proposed.authors, [string(localAuthor?.attemptId)]);
      const apply = resolve('apply', { decisionId }, 'actual-sync-apply');
      const applied = yield* snapshot(f, apply);
      assert.equal(applied.status, 'synced');
      assert.equal(applied.head, latest);
      assert.deepEqual(yield* run(marked(apply, 'replay-sync-apply')), applied);
      observeReal('sync-resolution-did-not-publish', remote, 'other\n', latestBatch);
      assertFiles(f, 'resolved-view-preserves-local-and-peer', consumer, { [x]: local, [y]: peer, [outside]: latestBatch });
      publication(yield* snapshot(f, handoff('consumer-later-publication', 'submit', { paths: [x] })), [x], true);
    },
    async *C() {
      await arrived(d, 'B-stale-y-read');
      yield* native(marked(read(y), 'C-read-y'));
      yield* native(marked(edit(y, 'other', 'peer-only'), 'C-peer-draft'));
      await arrived(d, 'consumer-later-publication');
      publication(yield* snapshot(f, handoff('peer-y-publication', 'submit', { paths: [y] })), [y], true);
    },
    async *D() {
      yield* native(marked(read(variant), 'D-read-variant'));
      yield* native(marked(edit(variant, 'baseline-p0', 'independent'), 'D-draft'));
      const { other } = await roots.promise;
      await arrived(d, 'source-first');
      await observedValue(other, outside, firstBatch);
      assertFiles(f, 'independent-view-advances-as-batch', other, { [x]: remote, [outside]: firstBatch, [variant]: ownVariant });
      assert.match(yield* native(marked(read(outside), 'other-sync-observed')), /first-publication/);
      await arrived(d, 'peer-y-publication');
      publication(yield* snapshot(f, handoff('other-own-draft-publication', 'submit', { paths: [variant] })), [variant], true);
    },
  });
  d.hold = async pid => {
    f.evidence.note('native-busy-barrier-arrived', { pid });
    held.resolve(pid);
    await resume.promise;
    f.evidence.note('native-busy-barrier-released', { pid });
    return new Response('release');
  };
  try { await rpc(d, prompt); }
  finally { resume.resolve(); d.stop(); }
  observeReal('all-independent-batches-post-launch', local, peer, latestBatch, ownVariant);
  unchangedGit(f, 'sync-git-after', before);
}
