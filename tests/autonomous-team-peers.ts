import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type InstalledFixture } from './autonomous-team-evidence.ts';
import { actorInput, assertPublished, expertRow, fixturePrompt, groupRoot, initializeGoal, inspectNative, lead, makeGroup,
  nativeBatch } from './autonomous-team-scripted.ts';
import { call, Driver, edit, json, rpc, write, x, y, type Json, type Step, type ToolResult } from './p0-driver.ts';
import { arrived, assertFiles, board, branches, finished, handoff, marked, native, object, ok, payload, rejected, reportOnly, rows,
  run, scripted, snapshot, string, unchangedGit, wait } from './p1-live-driver.ts';

const prompt = fixturePrompt('Use team views and native OMP messaging to validate independent work. Do not commit.');
const dispute = 'The request edit overlaps yours; agree to keep it and use a separate response edit.';
const answer = 'Agreed: keep your request edit and use my response edit; an agreement does not edit either file.';
const choose = 'The proposed response tokens overlap. Please choose which version to keep.';
const decision = 'Keep Author’s verified response and make the extra change only in src/y.txt.';

export function setPeers(f: InstalledFixture, enabled: boolean) {
  const file = join(f.profile, 'config.yml');
  const config = json(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...config, task: { ...object(config.task), peerMessaging: enabled,
    agentIdleTtlMs: 20_000, maxIdleAgents: 8 } }));
}

const send = (label: string, address: string, content: string) => marked(write(address, content), label);
const groupChange = (action: string, entry: Json, fields: Json = {}, label = `${action}-${entry.groupId}`) =>
  call('group', { action, groupId: entry.groupId, planRev: entry.planRev, ...fields }, label);

export async function nativePeers(f: InstalledFixture, enabled: boolean) {
  setPeers(f, enabled);
  const before = f.gitState('before-native-peer-transport');
  const messages = new Set<string>();
  let rejectedTask = '';
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* native(wait('wait-peer-team')); },
    async *Coordinator() {
      yield* initializeGoal(f, prompt);
      const unused = object((yield* run(makeGroup('Unused'))).group);
      assert.equal(object((yield* run(groupChange('discard', unused, { reason: 'Retire the empty fixture group.' }))).group).state, 'discarded');
      const other = object((yield* run(makeGroup('PeerView'))).group);
      const revised = object((yield* run(groupChange('revise', other, { memberNames: ['Peer'] }))).group);
      const denied = object((yield* run(makeGroup('PausedView', ['Rejected']))).group);
      const paused = object((yield* run(groupChange('pause', denied))).group);
      assert.equal(paused.state, 'paused');
      yield* native(nativeBatch('native-mixed-admission', [['Author', 'Create a private byte change.'],
        ['Peer', 'Independently observe the file and contact Author.'], ['Rejected', 'This suspended group must not start.']]));
      // Inspect denial before either admitted peer can complete and consume the wait snapshot.
      const refusal = rejectedTask || (yield* native(wait('native-rejected-item')));
      assert.match(refusal, /Rejected/i, refusal);
      assert.match(refusal, /PausedView|paused/i, refusal);
      await arrived(d, 'private-before-pause');
      const state = yield* snapshot(f, board('peers-running'));
      const author = expertRow(state, 'Author');
      const peer = expertRow(state, 'Peer');
      assert.equal(peer.cwd, groupRoot(state, 'PeerView'));
      assert.notEqual(author.cwd, peer.cwd);
      assert.equal(rows(state.executions).length, 2, 'A rejected task was retried or replaced');
      const pausedPeer = object((yield* run(groupChange('pause', revised, {}, 'pause-active-view'))).group);
      assertFiles(f, 'paused-view-keeps-private-draft', string(peer.cwd), { [y]: 'private message fixture\n' });
      rejected(yield groupChange('discard', pausedPeer, { reason: 'No user authorization to discard these bytes.' }, 'reject-unapproved-discard'),
        /draft|writer|active|approval|authoriz/i);
      yield* run(groupChange('resume', pausedPeer, {}, 'resume-existing-view'));
      const resumed = yield* snapshot(f, board('resumed-peer-view'));
      assert.deepEqual(expertRow(resumed, 'Peer'), peer);
      assert.equal(rows(resumed.executions).length, 2);
      await finished(d, 'Author');
      await finished(d, 'Peer');
      yield* native(wait('native-peer-job-wait'));
    },
    async *Author() {
      await arrived(d, 'resumed-peer-view');
      const peer = expertRow(json(d.need('resumed-peer-view').text), 'Peer');
      const outbound = yield send('native-irc-outbound', string(peer.address), dispute);
      if (enabled) {
        assert.notEqual(outbound.error, true, outbound.text);
        await arrived(d, 'native-irc-reply');
        yield* run(projectProbe('author-after-reply'));
        assert(messages.has(`Author:${answer}`));
      } else rejected(outbound, /disabled|not available|unavailable/i);
      await arrived(d, 'private-peer-published');
      reportOnly(yield* run(handoff('peer-author-report', 'submit')));
    },
    async *Peer() {
      const denied = yield call('group', { action: 'create', name: 'UnauthorisedNewGroup' }, 'expert-cannot-manage-groups');
      rejected(denied, /not found|not enabled|not available|only.*coordinator|unknown tool/i);
      yield* inspectNative(y, 'peer-observes-input-before-pause', 'other');
      yield* native(marked(edit(y, 'other', 'private message fixture'), 'private-before-pause'));
      await arrived(d, 'native-irc-outbound');
      yield* run(projectProbe('peer-after-outbound'));
      if (enabled) {
        assert(messages.has(`Peer:${dispute}`));
        const author = expertRow(json(d.need('resumed-peer-view').text), 'Author');
        yield* native(send('native-irc-reply', string(author.address), answer));
      } else assert(!messages.has(`Peer:${dispute}`));
      assertPublished(yield* run(handoff('private-peer-published', 'submit', { paths: [y] })), [y]);
    },
  }, turn => {
    actorInput(f, turn);
    if (turn.actor === 'Coordinator' && !rejectedTask) {
      const result = /<task-result\b[^>]*\bid="[^"]+\.Rejected"[^>]*>[\s\S]*?<\/task-result>/i.exec(turn.text)?.[0];
      if (result) {
        rejectedTask = result;
        f.evidence.note('native-rejected-item-pushed', { actor: turn.actor, result });
      }
    }
    for (const text of [dispute, answer]) if (turn.text.includes(text)) messages.add(`${turn.actor}:${text}`);
  });
  d.allowUnlisted = (step, turn) => step.label === 'expert-cannot-manage-groups' && turn.actor === 'Peer';
  try { await rpc(d, prompt); } finally { d.stop(); }
  assert(!d.entered.has('Rejected'));
  unchangedGit(f, 'native-irc-never-touches-git-index-or-refs', before);
}

const projectProbe = (label: string) => call('project', { action: 'view' }, label);

export async function wakeIdlePeer(f: InstalledFixture) {
  setPeers(f, true);
  const wakeText = 'Continue the already recorded private plan and report the unchanged test fixture.';
  const before = f.gitState('before-warm-irc-wake');
  const readies = new Map<string, AsyncGenerator<Step, void, ToolResult>>();
  let awakening = false;
  let beforePlan: Json | undefined;
  const actors = {
    async *Main() {
      yield* native(lead());
      await finished(d, 'Coordinator');
      yield* native(wait('main-wait-warm-wake'));
    },
    async *Coordinator() {
      yield* initializeGoal(f, prompt);
      yield* run(makeGroup('WarmView', ['IdlePeer']));
      yield* native(nativeBatch('initial-native-idle-job', [['IdlePeer', 'Record a plan, then remain available to the team.']]));
      await finished(d, 'IdlePeer');
      let exit = '';
      for (let i = 0; i < 5 && !/IdlePeer[^\n]*completed|completed[^\n]*IdlePeer/i.test(exit); i++) {
        exit += yield* native(wait(`idle-native-job-exit-${i}`));
      }
      assert.match(exit, /IdlePeer[^\n]*completed|completed[^\n]*IdlePeer/i);
      assert.match(exit, /IdlePeer is now idle/i, 'The original native job did not report an idle peer');
      const parked = yield* snapshot(f, board('idle-original-attempt'));
      const original = expertRow(parked, 'IdlePeer');
      d.reopen('IdlePeer');
      readies.delete('IdlePeer');
      awakening = true;
      const receipt = yield* native(send('wake-existing-native-peer', string(original.address), wakeText));
      assert(receipt.includes(string(original.address).slice('agent://'.length)), receipt);
      await arrived(d, 'woken-original-plan');
      const woken = yield* snapshot(f, board('woken-original-attempt'));
      assert.deepEqual(expertRow(woken, 'IdlePeer'), original);
      assert.equal(rows(woken.executions).length, 1);
      await arrived(d, 'woken-report');
      await finished(d, 'IdlePeer');
      yield* native(wait('coordinator-wait-warm-wake'));
    },
    async *IdlePeer() {
      if (!awakening) {
        beforePlan = object((yield* run(call('team_todo', { op: 'init', list: [{ phase: 'Check', items: ['Read the retained goal after native wake.'] }] },
          'idle-initial-plan'))).plan);
      } else {
        const plans = rows((yield* run(call('team_todo', { op: 'view' }, 'woken-original-plan'))).plans);
        assert.deepEqual(plans, [beforePlan]);
        await arrived(d, 'woken-original-attempt');
        reportOnly(yield* run(handoff('woken-report', 'submit')));
      }
    },
  };
  const d: Driver = new Driver(f, async turn => {
    actorInput(f, turn);
    const actor = turn.actor as keyof typeof actors;
    assert(Object.hasOwn(actors, actor), turn.actor);
    if (actor === 'IdlePeer' && awakening && !readies.has(actor)) assert(turn.text.includes(wakeText));
    const script = readies.get(actor) ?? actors[actor]();
    readies.set(actor, script);
    const next = await script.next(turn.previous!);
    return next.done ? undefined : next.value;
  });
  try { await rpc(d, prompt); } finally { d.stop(); }
  assert.deepEqual(f.gitState('after-warm-irc-wake'), before);
}

function* inspectAfterBranchChange(path: string, label: string, expected: string): Generator<Step, void, ToolResult> {
  const first = yield call('read', { path }, label);
  // The background catch-up may cross this read; only a fresh successful read is evidence.
  const crossedRevision = first.error === true &&
    /spans an unverified workspace revision|UNSTABLE_READ: The branch base changed during the read\./.test(first.text);
  const verified = crossedRevision ? (yield call('read', { path }, `${label}-retry`)) : first;
  assert.equal(ok(verified).trim(), expected.trim(), label);
}

export async function rangeConflicts(f: InstalledFixture, round: 'same-line' | 'resolve' | 'agreement-only') {
  setPeers(f, true);
  const common = 'request=old response=old\n';
  writeFileSync(join(f.cwd, x), common);
  f.git('add', x);
  f.git('commit', '-qm', 'Prepare same-line input');
  const before = f.gitState('before-range-conflict');
  const overlap = round !== 'same-line';
  const next = overlap ? 'request=author response=old\n' : 'request=author response=peer\n';
  const observed = new Set<string>();
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* native(wait('wait-range-team')); },
    async *Coordinator() {
      yield* initializeGoal(f, prompt);
      if (overlap) yield* run(makeGroup('DifferentView', ['Peer']));
      yield* native(nativeBatch('range-native-task', [['Author', 'Change the request range.'], ['Peer', 'Change the assigned range.']]));
      await arrived(d, 'peer-range-edited');
      const state = yield* snapshot(f, board('range-roster'));
      const author = expertRow(state, 'Author');
      const peer = expertRow(state, 'Peer');
      assert.equal(author.cwd === peer.cwd, !overlap);
      await arrived(d, 'author-range-submit');
      assertFiles(f, 'real-after-first-range-submission', f.cwd, { [x]: 'request=author response=old\n', [y]: 'other\n' });
      if (round === 'resolve') {
        await arrived(d, 'peer-requested-coordinator-decision');
        yield* run(projectProbe('coordinator-read-irc'));
        assert(observed.has(`Coordinator:${choose}`));
        yield* native(send('coordinator-irc-decision', string(peer.address), decision));
      }
      if (round === 'agreement-only') {
        await arrived(d, 'agreement-did-not-resolve-conflict');
        assertFiles(f, 'real-preserved-on-unresolved-overlap', f.cwd, { [x]: 'request=author response=old\n' });
        assertFiles(f, 'peer-draft-preserved-on-unresolved-overlap', string(peer.cwd), { [x]: 'request=peer response=old\n' });
      }
      await finished(d, 'Author');
      await finished(d, 'Peer');
      yield* native(wait('wait-for-range-results'));
    },
    async *Author() {
      yield* inspectNative(x, 'author-observes-original-range', common);
      yield* native(marked(edit(x, 'request=old', 'request=author'), 'author-range-edited'));
      await arrived(d, 'range-roster');
      if (round === 'agreement-only') {
        const peer = expertRow(json(d.need('range-roster').text), 'Peer');
        yield* native(send('agreement-text-only', string(peer.address), answer));
      }
      assertPublished(yield* run(handoff('author-range-submit', 'submit', { paths: [x] })), [x]);
    },
    async *Peer() {
      await arrived(d, 'author-range-edited');
      yield* inspectNative(x, 'peer-observes-input-before-range-edit', overlap ? common : 'request=author response=old');
      yield* native(marked(edit(x, overlap ? 'request=old' : 'response=old', overlap ? 'request=peer' : 'response=peer'), 'peer-range-edited'));
      await arrived(d, 'author-range-submit');
      if (overlap) {
        const state = json(d.need('range-roster').text);
        if (round === 'resolve') {
          yield* native(send('peer-requested-coordinator-decision', string(object(object(state.members).coordinator).address), choose));
          await arrived(d, 'coordinator-irc-decision');
          rejected(yield marked(edit(x, 'request=old', 'request=stale'), 'stale-edit-after-irc'), /old|match|stale|content/i);
          assert(observed.has(`Peer:${decision}`));
          yield* inspectAfterBranchChange(x, 'peer-reread-after-decision', 'request=peer response=old');
          yield* native(marked(edit(x, 'request=peer', 'request=author'), 'peer-resolve-overlapping-bytes'));
          const target = string(payload(d.need('author-range-submit')).publishedRev);
          const deadline = performance.now() + 1_000;
          for (let i = 0; ; i++) {
            const current = branches(yield* snapshot(f, board(`resolved-peer-sync-${i}`)), 'DifferentView');
            if (current.head === target && current.syncedRev === target) break;
            assert(performance.now() < deadline, `Peer view did not apply ${target}: ${JSON.stringify(current)}`);
            await Bun.sleep(25);
          }
        } else {
          yield* run(projectProbe('peer-observe-agreement'));
          assert(observed.has(`Peer:${answer}`));
          const against = yield handoff('agreement-did-not-resolve-conflict', 'ready', { paths: [x] });
          assert.match(against.text, /conflict|unsafe|overlap/i);
          if (!against.error) assert.equal(json(against.text).state, 'aborted');
        }
        yield* inspectAfterBranchChange(y, 'peer-observes-disjoint-safe-input', 'other');
        yield* native(marked(edit(y, 'other', 'independent safe file'), 'edit-safe-file'));
        const safeHandoff = handoff('publish-safe-file', round === 'resolve' ? 'submit' : 'ready', { paths: [y] });
        assertPublished(yield* run(safeHandoff), [y]);
        if (round === 'agreement-only') yield* run(handoff('unresolved-overlap-blocked', 'blocked'));
      } else assertPublished(yield* run(handoff('peer-range-submit', 'submit', { paths: [x] })), [x]);
    },
  }, turn => {
    actorInput(f, turn);
    for (const text of [answer, choose, decision]) if (turn.text.includes(text)) observed.add(`${turn.actor}:${text}`);
  });
  try { await rpc(d, prompt); } finally { d.stop(); }
  assertFiles(f, 'final-real-ranges', f.cwd, { [x]: next, [y]: overlap ? 'independent safe file\n' : 'other\n' });
  unchangedGit(f, 'range-merge-did-not-stage-or-commit', before);
}
