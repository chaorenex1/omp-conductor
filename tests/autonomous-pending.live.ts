import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { savedGoal, type InstalledFixture, type LiveEvidence } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { fixturePrompt, initializeGoal, inspectNative, installNativeFaultPreload, lead, nativeBatch, nativeDenial } from './autonomous-team-scripted.ts';
import type { PriorInstallation } from './autonomous-upgrade.live.ts';
import { call, json, original, rpc, terminal, write, x, type Driver, type Json } from './p0-driver.ts';
import { assertFiles, finished, group, handoff, marked, native, object, project, result, rows, run, scripted, snapshot, string, ticket, wait } from './p1-live-driver.ts';

const publishedBytes = 'request=login-corrected\nresponse=old\n';
const readJson = (file: string) => json(readFileSync(file, 'utf8'));
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function evidence(f: InstalledFixture, e: LiveEvidence, prior: PriorInstallation, format: 5 | 6, boundary: string) {
  const phases: Json[] = [];
  const record = (phase: string, fields: Json) => {
    const entry = { phase, ...fields };
    phases.push(entry);
    e.note('pending-effect-upgrade', entry);
    writeFileSync(join(e.dir, 'upgrade.json'), JSON.stringify(e.cleanValue({ scenario: 'T-A42', boundary,
      mode: e.mode, prior: prior.evidence, priorFormat: format, target: e.launcher, phases }), null, 2) + '\n');
  };
  const read = (phase: string) => {
    using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
    const goal = savedGoal(db, format);
    const workspace = object(goal.board.workspace);
    const goalId = string(workspace.goalId);
    const publications = db.query<{ batchId: string; payload: string }, [string]>(`SELECT batch_id AS batchId,payload
      FROM workspace_publication_plans WHERE goal_id=? ORDER BY batch_id`).all(goalId);
    const receipts = db.query<{ attemptId: string; key: string; payload: string }, [string]>(`SELECT attempt_id AS attemptId,key,payload
      FROM workspace_receipts WHERE goal_id=? ORDER BY attempt_id,key`).all(goalId);
    record(phase, { id: goal.id, format: goal.format, goalId, runEpoch: workspace.runEpoch, snapshotSha256: digest(goal.snapshot),
      closed: goal.board.closed, pendingPublication: goal.board.publicationPending, delivery: goal.board.delivery,
      publications: publications.map(({ batchId, payload }) => ({ batchId, journal: json(payload) })),
      receipts: receipts.map(({ attemptId, key, payload }) => ({ attemptId, key, sha256: digest(payload), state: json(payload).state })),
      owner: workspace.coordinator, provider: workspace.provider });
    return { ...goal, publications, receipts };
  };
  return { record, read };
}

function token(path: string) {
  const info = statSync(path, { bigint: true });
  return { device: String(info.dev), inode: String(info.ino), modified: String(info.mtimeNs) };
}

function physical(f: InstalledFixture, label: string) {
  assertFiles(f, label, f.cwd, { [x]: publishedBytes });
  const identity = token(join(f.cwd, x));
  f.evidence.snapshot('files', { label, path: x, physicalIdentity: identity });
  return identity;
}

async function refuseUpgrade(f: InstalledFixture, label: string, expected: string) {
  const denied = scripted(f, {
    async *Main() {
      const start = yield lead(label, 'PendingEffectReplacement');
      yield* nativeDenial(start.text, /\/reconcile under its original format [56]/, label);
    },
  });
  try {
    await rpc(denied, fixturePrompt('Do not take over unfinished operations from another installation.'));
    assert.deepEqual([...denied.entered], ['Main']);
    const returns = [denied.need(label).text, ...Array.from({ length: 5 }, (_, i) => denied.get(`${label}-wait-${i}`)?.text ?? '')];
    const refusal = returns.find(text => text.includes(expected));
    assert(refusal, `Expected the native admission refusal to name its exact original recovery scope: ${expected}\n${returns.join('\n')}`);
    return refusal;
  } finally { denied.stop(); }
}

async function reconcileOriginal(f: InstalledFixture, prior: PriorInstallation, label: string) {
  const done = Promise.withResolvers<void>();
  const reader = scripted(f, { async *Main() { await done.promise; } });
  f.launcherOverride = prior.launcher;
  try {
    await liveRpc(f, f.evidence, fixturePrompt(label), { deadline: 70_000, onStart(_steer, command) {
      void command('/reconcile').then(done.resolve, error => { done.reject(error); reader.fail(error); });
    } });
    if (reader.failure) throw reader.failure;
    assert(reader.completed.has('Main'));
  } finally {
    f.launcherOverride = undefined;
    reader.stop();
  }
}

export async function pendingPublicationUpgrade(f: InstalledFixture, e: LiveEvidence, prior: PriorInstallation) {
  const { read, record } = evidence(f, e, prior, 6, 'unwitnessed-physical-publication');
  const goal = fixturePrompt('Publish checked fixture bytes without creating a Git commit.');
  const before = f.gitState('before-format-six-physical-write');
  const marker = join(e.dir, 'publication-effect-gap.json');
  f.launcherOverride = prior.launcher;
  const restore = installNativeFaultPreload(f, join(import.meta.dir, 'autonomous-publication-fault.ts'));
  Object.assign(f.env, { CONDUCTOR_ACCEPTANCE_FAULT_FILE: join(f.cwd, x), CONDUCTOR_ACCEPTANCE_FAULT_MARKER: marker });
  const submission = 'old-publication-interrupted-before-witness';
  const initial: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(initial, 'Coordinator'); yield* native(wait('wait-old-publication')); },
    async *Coordinator() {
      yield* initializeGoal(f, goal);
      yield* native(nativeBatch('old-physical-publication-dispatch', [['Author', 'Update the fixture request without using Git.']]));
      await finished(initial, 'Author');
    },
    async *Author() {
      yield* inspectNative(x, 'old-author-before-physical-write', original);
      yield* native(marked(write(x, publishedBytes), 'old-author-native-write'));
      const response = yield handoff(submission, 'submit', { paths: [x] });
      assert.fail(`The installed publication returned before interruption: ${response.text}`);
    },
  });
  try { await assert.rejects(rpc(initial, goal), /\bOfficial launcher exited with code 86:/); }
  finally {
    initial.stop();
    restore();
    f.launcherOverride = undefined;
    delete f.env.CONDUCTOR_ACCEPTANCE_FAULT_FILE;
    delete f.env.CONDUCTOR_ACCEPTANCE_FAULT_MARKER;
  }
  assert.equal(initial.get(submission), undefined);
  const fault = readJson(marker);
  assert.equal(fault.pid, readJson(`${marker}.loaded`).pid);
  assert.equal(fault.boundary, 'physical-write-before-witness');
  const batchId = string(fault.batchId);
  const attemptId = string(fault.attemptId);
  record('installed-format-six-crash', fault);
  const issued = read('stopped-format-six-before-upgrade');
  assert.equal(issued.board.closed, false);
  assert.equal(object(issued.board.publicationPending).batchId, batchId);
  assert.equal(object(issued.board.publicationPending).state, 'applying');
  const journal = issued.publications.find(row => row.batchId === batchId);
  assert(journal);
  const plan = json(journal.payload);
  assert.equal(plan.inFlight, 0);
  assert.equal(object(plan.recovery).witness, undefined);
  assert.deepEqual(plan.receipts, []);
  const issuedReceipt = issued.receipts.find(row => row.attemptId === attemptId && row.key === submission);
  assert(issuedReceipt);
  assert.equal(json(issuedReceipt.payload).state, 'pending');
  const landed = physical(f, 'unwitnessed-write-already-on-real-disk');
  const gitAfterWrite = f.gitState('format-six-effect-before-upgrade');
  assert.equal(gitAfterWrite.head, before.head);
  assert.equal(gitAfterWrite.indexBytes, before.indexBytes);
  const refusal = `Settle worktree publication ${batchId} with /reconcile under its original format 6`;
  record('candidate-refused-unwitnessed-effect', { refusal: await refuseUpgrade(f, 'deny-format-six-publication', refusal) });
  assert.deepEqual(read('same-durable-format-six-after-refusal'), issued);
  assert.deepEqual(f.gitState('candidate-refusal-did-not-touch-git'), gitAfterWrite);
  assert.deepEqual(physical(f, 'candidate-refusal-did-not-replay-the-write'), landed);

  await reconcileOriginal(f, prior, 'Inspect the unwitnessed physical write with the original installed version.');
  const reconciled = read('original-format-six-still-requires-attribution');
  const pending = object(reconciled.board.publicationPending);
  assert.equal(reconciled.id, issued.id);
  assert.equal(pending.batchId, batchId);
  assert.equal(pending.state, 'recovery_required');
  assert.deepEqual(rows(reconciled.board.sealedBatches ?? []), []);
  assert.deepEqual(rows(reconciled.board.publications ?? []), []);
  const remaining = reconciled.publications.find(row => row.batchId === batchId);
  assert(remaining);
  const unresolved = json(remaining.payload);
  assert.equal(object(unresolved.recovery).witness, undefined);
  assert.deepEqual(unresolved.receipts, []);
  assert.match(string(object(unresolved.failure).reason), /lacks durable attribution or a complete move witness/);
  const unresolvedReceipt = reconciled.receipts.find(row => row.attemptId === attemptId && row.key === submission);
  assert(unresolvedReceipt);
  assert.equal(json(unresolvedReceipt.payload).state, 'pending');
  assert.deepEqual(f.gitState('original-recovery-did-not-touch-git'), gitAfterWrite);
  assert.deepEqual(physical(f, 'original-recovery-did-not-replay-the-write'), landed);
  record('candidate-refused-again-after-original-recovery', { refusal: await refuseUpgrade(f, 'retry-format-six-publication', refusal) });
  assert.deepEqual(read('still-unsettled-after-candidate-retry'), reconciled);
  assert.deepEqual(f.gitState('candidate-retry-did-not-touch-git'), gitAfterWrite);
  assert.deepEqual(physical(f, 'candidate-retry-did-not-replay-the-write'), landed);
}

function gitEffects(f: InstalledFixture, label: string) {
  const state = f.gitState(label);
  const dir = join(f.cwd, '.git');
  const log = (path: string) => {
    const bytes = readFileSync(join(dir, path), 'utf8');
    return { entries: bytes.trimEnd().split('\n').length, sha256: digest(bytes) };
  };
  const effects = { headLog: log('logs/HEAD'), targetLog: log(`logs/${string(state.ref)}`), indexIdentity: token(join(dir, 'index')) };
  f.evidence.snapshot('git', { label, ...effects });
  return { state, ...effects };
}

export async function pendingGitUpgrade(f: InstalledFixture, e: LiveEvidence, prior: PriorInstallation) {
  const { read, record } = evidence(f, e, prior, 5, 'verified-git-before-final-receipt');
  const message = 'Deliver the format-five pending fixture';
  const goal = fixturePrompt(message);
  const before = gitEffects(f, 'before-format-five-git');
  const marker = join(e.dir, 'git-effect-gap.json');
  const submission = 'format-five-seal';
  const finish = 'format-five-commit';
  let landed: ReturnType<typeof physical> | undefined;
  let authorTerminal: string | undefined;
  let authorDelivered = false;
  f.launcherOverride = prior.launcher;
  const restore = installNativeFaultPreload(f, join(import.meta.dir, 'autonomous-pending-git-fault.ts'));
  Object.assign(f.env, { CONDUCTOR_ACCEPTANCE_GIT_FAULT_MARKER: marker, CONDUCTOR_ACCEPTANCE_GIT_FAULT_MESSAGE: message });
  const initial: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { name: 'PriorGitLead', goal }, 'format-five-git-lead'));
      await finished(initial, 'Coordinator');
      yield* native(wait('wait-format-five-git'));
    },
    async *Coordinator() {
      yield* run(project('prepare', {}, 'format-five-git-prepare'));
      yield* run(project('revise', { revision: 0, goal: { text: goal, conditions: [] } }, 'format-five-git-goal'));
      yield* run(group('release'));
      const assigned = yield* run(ticket('GitAuthor', 'GitAuthor', 'release', {
        brief: 'P0Actor_GitAuthor: update the fixture request.', access: 'produce', resources: [x], criteria: ['Check the real fixture bytes.'],
      }));
      const launch = yield* run(call('task', { ids: [string(assigned.id)] }, 'format-five-git-dispatch'));
      const dispatched = object(rows(launch.dispatch)[0]);
      assert.equal(dispatched.status, 'accepted');
      const job = string(object(dispatched.job).id);
      authorTerminal = `<task-result id="${job}" agent="task" status="completed"`;
      await finished(initial, 'GitAuthor');
      // A collaboration message or an async completion can interrupt native wait.
      // Require the actual terminal envelope, from either delivery path.
      const replies: string[] = [];
      for (let i = 0; !authorDelivered && i < 5; i++) {
        const reply = yield* native(wait(`settle-format-five-author-${i}`));
        replies.push(reply);
        if (reply.includes(authorTerminal)) authorDelivered = true;
        else if (reply !== 'Wait interrupted by message.') break;
      }
      assert(authorDelivered, `Native author did not complete:\n${replies.join('\n')}`);
      const sealed = result(initial, submission);
      assert.equal(sealed.disposition, 'sealed');
      assertFiles(f, 'format-five-seal-not-yet-on-real-disk', f.cwd, { [x]: original });
      const applied = yield* snapshot(f, project('writeback', { batchIds: [string(sealed.batchId)] }, 'format-five-writeback'));
      assert.equal(applied.state, 'written_back');
      assert.deepEqual(applied.paths, [x]);
      landed = physical(f, 'format-five-real-file-before-git');
      const midpoint = gitEffects(f, 'format-five-writeback-did-not-commit');
      assert.equal(midpoint.state.head, before.state.head);
      assert.equal(midpoint.state.indexBytes, before.state.indexBytes);
      const response = yield project('finish', { commit: true, message }, finish);
      assert.fail(`The installed Git finish returned before interruption: ${response.text}`);
    },
    async *GitAuthor() {
      yield* inspectNative(x, 'format-five-author-reads-parent-bytes', original);
      yield* native(marked(write(x, publishedBytes), 'format-five-native-write'));
      yield* run(handoff(submission, 'submit', { paths: [x] }));
    },
  }, ({ actor, text }) => {
    if (actor === 'Coordinator' && !authorDelivered && authorTerminal && text.includes(authorTerminal)) {
      authorDelivered = true;
      e.note('format-five-author-native-async-completion', { terminal: authorTerminal });
    }
  });
  try { await assert.rejects(rpc(initial, goal), /\bOfficial launcher exited with code 87:/); }
  finally {
    initial.stop();
    restore();
    f.launcherOverride = undefined;
    delete f.env.CONDUCTOR_ACCEPTANCE_GIT_FAULT_MARKER;
    delete f.env.CONDUCTOR_ACCEPTANCE_GIT_FAULT_MESSAGE;
  }
  assert(landed);
  assert.equal(initial.get(finish), undefined);
  const fault = readJson(marker);
  assert.equal(fault.pid, readJson(`${marker}.loaded`).pid);
  assert.equal(fault.boundary, 'verified-git-before-final-receipt');
  record('installed-format-five-crash', fault);
  const issued = read('stopped-format-five-before-upgrade');
  assert.equal(issued.board.closed, false);
  const pending = object(issued.board.delivery);
  const journal = object(pending.journal);
  const key = string(fault.key);
  const commit = string(fault.commit);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.key, key);
  assert.equal(journal.stage, 'verified');
  assert.equal(journal.commit, commit);
  assert(!issued.receipts.some(row => row.attemptId === 'coordinator' && row.key === key));
  const effect = gitEffects(f, 'one-real-commit-without-a-final-receipt');
  assert.equal(effect.state.head, commit);
  assert.deepEqual(effect.state.ancestry, [`${commit} ${before.state.head}`, ...before.state.ancestry!]);
  assert.equal(effect.state.ref, before.state.ref);
  assert.equal(effect.headLog.entries, before.headLog.entries + 1);
  assert.equal(effect.targetLog.entries, before.targetLog.entries + 1);
  assert.equal(f.git('show', `${commit}:${x}`), publishedBytes);
  assert.equal(f.git('show', `:${x}`), publishedBytes);
  assert.equal(effect.state.staged, '');
  assert.equal(effect.state.unstaged, '');
  assert.deepEqual(physical(f, 'format-five-commit-did-not-rewrite-worktree'), landed);
  record('candidate-refused-pending-git', { refusal: await refuseUpgrade(f, 'deny-format-five-git',
    `Settle Git delivery ${key} with /reconcile under its original format 5`) });
  assert.deepEqual(read('same-durable-format-five-after-refusal'), issued);
  assert.deepEqual(gitEffects(f, 'candidate-refusal-did-not-replay-git'), effect);
  assert.deepEqual(physical(f, 'candidate-git-refusal-did-not-rewrite-worktree'), landed);

  await reconcileOriginal(f, prior, 'Settle the already verified Git journal under the original installed version.');
  const closed = read('original-format-five-settled-the-existing-commit');
  const delivery = object(closed.board.delivery);
  assert.equal(closed.id, issued.id);
  assert.equal(closed.board.closed, true);
  assert.equal(delivery.key, key);
  assert.equal(delivery.state, 'committed');
  assert.equal(delivery.commit, commit);
  assert.equal(delivery.parent, before.state.head);
  assert.equal(delivery.tree, f.git('rev-parse', `${commit}^{tree}`).trim());
  assert.equal(delivery.pushed, false);
  assert.equal(object(closed.board.workspace).coordinator, undefined);
  assert.equal(object(closed.board.workspace).provider, undefined);
  const finalReceipts = closed.receipts.filter(row => row.attemptId === 'coordinator' && row.key === key);
  assert.equal(finalReceipts.length, 1);
  const receipt = json(finalReceipts[0]!.payload);
  assert.equal(receipt.state, 'succeeded');
  assert.equal(object(receipt.result).commit, commit);
  assert.deepEqual(closed.publications, issued.publications);
  assert.deepEqual(gitEffects(f, 'old-recovery-kept-existing-index-ref-and-reflogs'), effect);
  assert.deepEqual(physical(f, 'old-git-recovery-did-not-rewrite-worktree'), landed);

  await reconcileOriginal(f, prior, 'Repeat original recovery without committing again.');
  assert.deepEqual(read('repeat-original-recovery-kept-one-final-receipt'), closed);
  assert.deepEqual(gitEffects(f, 'repeat-original-recovery-kept-one-git-effect'), effect);
  assert.deepEqual(physical(f, 'repeat-git-recovery-did-not-rewrite-worktree'), landed);

  const history = scripted(f, { async *Main() {} });
  const line = `#${closed.id} ${commit}`;
  try {
    await terminal(history, fixturePrompt('Inspect settled Git delivery in the current installation.'), false, async (send, painted) => {
      await painted('candidate Main ready to read closed format-five history', 'P0 finished Main');
      send('/team-history\r');
      await painted('candidate shows the original verified format-five commit', line, true);
    });
  } finally { history.stop(); }
  record('candidate-read-closed-format-five-history', { command: '/team-history', line });
  assert.deepEqual(read('candidate-history-did-not-adopt-or-rewrite-old-goal'), closed);
  assert.deepEqual(gitEffects(f, 'candidate-history-did-not-replay-git'), effect);
  assert.deepEqual(physical(f, 'candidate-history-did-not-rewrite-worktree'), landed);
}
