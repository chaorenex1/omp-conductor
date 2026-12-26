import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { requestGroupReview, recordGroupRun, settleGroupReview, submitGroup } from '../src/planning/agreements.ts';
import { directoryIdentity, git, identity, stat } from '../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { revisionTree, saveRevision } from '../src/workspace/branch-state.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { contributionObjects, describeDelta, overlayTree, portableDelta, treeDeltas, type Tree } from '../src/collaboration/contribution-replay.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { buildGitCandidate, gitFreezeBinding, readGitFreezeInput } from '../src/delivery/freeze-git.ts';
import { finishWorkspace, freezeReviewContext, freezeReviewSnapshot, recordFreezeReviewCheck, reviewRepairOwners, settleFreezeReview, teamProof } from '../src/delivery/freeze.ts';
import type { Board, Ticket } from '../src/planning/model.ts';
import { bindAttempt, createPlanGroup, createPlanTicket, recordPlanArtifact, reservePlan, reviseGoalPlan, startAttempt } from '../src/planning/plan.ts';
import { publishContribution } from '../src/publication/publication.ts';
import { preparePublication, savePublicationPlan, type PublicationPlan } from '../src/publication/publication-state.ts';
import { ntfsProtection } from '../src/publication/worktree-capabilities.ts';
import { syncGroup } from '../src/collaboration/sync.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceStore } from '../src/storage/workspace-store.ts';

const source = 'first=0\nunchanged northern line\nsecond=0\nunchanged southern line\nthird=0\n';

test('an unrelated same-label check does not get rejection authority over a declared API input', () => {
  const produce = (id: string, groupId: string, criteria: string[]): Ticket => ({
    id, groupId, criteria, title: id, taskSummary: 'ProduceResult', reviewSummary: 'VerifyResult', brief: 'Produce a result',
    role: 'builder', reviewer: '', access: 'produce', resources: ['source.txt'], depends: [], version: 1, failures: 0, status: 'done',
    history: [{ id, member: `${id}-builder`, role: 'builder', session: 'coordinator', phase: 'work', group: groupId,
      version: 1, attemptId: `${id}-sealed`, state: 'sealed' }],
  });
  const api = produce('api', 'backend', ['units']);
  const display = produce('display', 'integration', ['shape']);
  const reviewer: Ticket = { ...produce('review', 'integration', ['shape']), access: 'inspect', phase: 'verify', status: 'pending',
    resources: [], history: [], depends: [api.id] };
  const board: Board = { goal: 'Verify API shape', paused: false, closed: false, decisions: [], tickets: [api, display, reviewer] };
  const commands = [{ criterion: 'shape', check: 'api-shape', digest: 'api-v1' }];
  const displayEvidence = { subjectId: display.id, criterion: 'shape', check: { name: 'shape', digest: 'display-v1' },
    owners: [{ ticketId: display.id, attemptId: 'display-sealed', version: 1 }] };
  const dependence = [{ ticketId: api.id }];
  const apiOwner = { ticketId: api.id, attemptId: 'api-sealed', version: 1 };
  expect(reviewRepairOwners(board, reviewer, commands, [displayEvidence], dependence)).toEqual({ shape: [apiOwner] });

  const pinned = { subjectId: api.id, criterion: 'shape', check: { name: 'api-shape', digest: 'api-v1' }, owners: [apiOwner] };
  expect(reviewRepairOwners(board, reviewer, commands, [displayEvidence, pinned], dependence)).toEqual({ shape: [apiOwner] });
  for (const check of [{ name: 'shape', digest: 'api-v1' }, { name: 'api-shape', digest: 'api-v2' }]) {
    expect(() => reviewRepairOwners(board, reviewer, commands, [displayEvidence, { ...pinned, check }], dependence))
      .toThrow('conflicts with the pinned evidence for api');
  }

  // A backend-only composition duty can still infer its sole producer without an extra production gate.
  const pagination = { ...reviewer, groupId: 'backend', depends: [], criteria: ['pageToken traverses without duplicates'] };
  expect(reviewRepairOwners(board, pagination, [{ criterion: pagination.criteria[0]!, check: 'pagination', digest: 'page-test' }], [], []))
    .toEqual({ 'pageToken traverses without duplicates': [apiOwner] });
});

function write(root: string, path: string, content: string) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function commit(root: string, paths?: string[]) {
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture',
    ...paths ? ['--', ...paths] : []]).check();
}

function fixture(check: (root: string) => void, extra: Record<string, string> = {}, path = 'source.txt') {
  const root = mkdtempSync(join(tmpdir(), 'omp-p1-freeze-'));
  try {
    git(root, ['init', '-b', 'fixture']).check();
    git(root, ['config', 'core.autocrlf', 'false']).check();
    const files = { [path]: source, ...extra };
    for (const [path, body] of Object.entries(files)) write(root, path, body);
    git(root, ['add', '--', ...Object.keys(files)]).check();
    commit(root);
    check(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function published(baseline: Baseline, changes: Record<string, string>): Tree {
  const objects = contributionObjects(baseline.root);
  return overlayTree(baseline.entries, Object.entries(changes).map(([path, content]) => {
    write(baseline.root, path, content);
    const bytes = Buffer.from(content);
    return { path, size: bytes.length, mode: 0o100644, object: objects.write(bytes) };
  }));
}

function prepareCandidate(baseline: Baseline, main: Tree) {
  const files = treeDeltas(overlayTree(baseline.entries, []), main);
  const input = readGitFreezeInput(baseline, files);
  const physical = new Map(files.map(file => [file.path, { afterIdentity: input.identities.get(file.path) ?? null,
    parentIdentity: directoryIdentity(dirname(join(baseline.root, file.path))) }]));
  return { input, candidate: () => buildGitCandidate(baseline, input, main, files, physical) };
}

function body(baseline: Baseline, checkout: Tree, path = 'source.txt') {
  return contributionObjects(baseline.root).read(checkout.get(path)!).toString();
}

test('freeze selects only the published hunk, leaving staged and unstaged user bytes and real Git untouched', () => fixture(root => {
  const staged = source.replace('first=0', 'first=1');
  const work = staged.replace('second=0', 'second=1');
  write(root, 'source.txt', staged);
  git(root, ['add', '--', 'source.txt']).check();
  write(root, 'source.txt', work);
  write(root, 'local.txt', 'not part of the candidate');
  write(root, 'other.txt', 'independent user edit');
  const baseline = prepareBaseline(root);
  const output = work.replace('third=0', 'third=2');
  const main = published(baseline, { 'source.txt': output });
  const indexBefore = readFileSync(baseline.repository.indexPath);
  const originalRefs = git(root, ['show-ref']).text();
  const { input, candidate } = prepareCandidate(baseline, main);
  const actual = candidate();
  expect(actual.paths).toEqual(['source.txt']);
  expect(actual.stagedPaths).toEqual(['source.txt']);
  expect(actual.unstagedPaths).toEqual(['other.txt', 'source.txt']);
  expect(actual.untrackedPaths).toEqual(['local.txt']);
  expect(body(baseline, actual.checkout)).toBe(source.replace('third=0', 'third=2'));
  expect(actual.checkout.has('local.txt')).toBe(false);
  expect(actual.equivalent).toBe(false);
  expect(git(root, ['cat-file', '-e', actual.tree]).code).not.toBe(0);
  const privateIndex = join(root, '.omp', 'conductor', 'fixture-index');
  const expectedContent = source.replace('third=0', 'third=2');
  const expectedBlob = git(root, ['hash-object', '-w', '--stdin'], { input: expectedContent }).text();
  git(root, ['read-tree', baseline.head], { index: privateIndex }).check();
  git(root, ['update-index', '--cacheinfo', `100644,${expectedBlob},source.txt`], { index: privateIndex }).check();
  expect(actual.tree).toBe(git(root, ['write-tree'], { index: privateIndex }).text());
  expect(readFileSync(baseline.repository.indexPath)).toEqual(indexBefore);
  expect(git(root, ['show-ref']).text()).toBe(originalRefs);
  expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe(output);
  expect(gitFreezeBinding(readGitFreezeInput(baseline, treeDeltas(overlayTree(baseline.entries, []), main)))).toEqual(gitFreezeBinding(input));
}, { 'other.txt': 'independent original' }));

test('actual candidate excludes the user-only dependency until the user commits it', () => fixture(root => {
  write(root, 'helper.js', 'export const helper = () => 42;\n');
  git(root, ['add', '--', 'helper.js']).check();
  const baseline = prepareBaseline(root);
  const main = published(baseline, { 'caller.js': 'import { helper } from "./helper.js";\nexport const result = helper();\n' });
  const first = prepareCandidate(baseline, main);
  const dirty = first.candidate();
  expect(dirty.equivalent).toBe(false);
  expect(dirty.checkout.has('caller.js')).toBe(true);
  expect(dirty.checkout.has('helper.js')).toBe(false);
  commit(root, ['helper.js']);
  const second = prepareCandidate(baseline, main);
  const clean = second.candidate();
  expect(second.input.parent).not.toBe(first.input.parent);
  expect(clean.tree).not.toBe(dirty.tree);
  expect(clean.paths).toEqual(['caller.js']);
  expect(body(baseline, clean.checkout, 'helper.js')).toBe('export const helper = () => 42;\n');
}));

test('real parent advance composes with disjoint edits and accounts for already committed team changes', () => fixture(root => {
  const baseline = prepareBaseline(root);
  const team = source.replace('third=0', 'third=2');
  const main = published(baseline, { 'source.txt': team });
  const user = source.replace('first=0', 'first=1');
  write(root, 'source.txt', user);
  commit(root, ['source.txt']);
  write(root, 'source.txt', user.replace('third=0', 'third=2'));
  const second = prepareCandidate(baseline, main);
  expect(body(baseline, second.candidate().checkout)).toBe(user.replace('third=0', 'third=2'));
  commit(root, ['source.txt']);
  const third = prepareCandidate(baseline, main);
  const actual = third.candidate();
  expect(actual.paths).toEqual([]);
  expect(actual.tree).toBe(third.input.parentTree);
}));

test('same-commit branch switch and staged team overlap are not mistaken for already committed work', () => fixture(root => {
  const baseline = prepareBaseline(root);
  const main = published(baseline, { 'source.txt': source.replace('third=0', 'third=2') });
  git(root, ['add', '--', 'source.txt']).check();
  expect(prepareCandidate(baseline, main).candidate).toThrow(/USER_LAYER_OVERLAP.*current user index/);
  git(root, ['switch', '-c', 'other']).check();
  expect(() => prepareCandidate(baseline, main)).toThrow(/STALE_GIT_INPUT.*target branch/);
}));

test('an external undo of a published edit or a rewritten parent blocks verification', () => fixture(root => {
  const baseline = prepareBaseline(root);
  const main = published(baseline, { 'source.txt': source.replace('third=0', 'third=2') });
  write(root, 'source.txt', source.replace('third=0', 'third=3'));
  expect(prepareCandidate(baseline, main).candidate).toThrow(/USER_LAYER_OVERLAP.*later changes/);
  const parent = git(root, ['rev-parse', 'HEAD^{tree}']).text();
  const rewrite = git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit-tree', parent, '-m', 'replacement']).text();
  git(root, ['update-ref', 'refs/heads/fixture', rewrite, baseline.head]).check();
  expect(() => prepareCandidate(baseline, main)).toThrow(/STALE_GIT_INPUT.*no longer descends/);
}));

const accumulatedSource = 'a=0;b=0;c=0\n';
test('freeze keeps two same-line external rounds out of the candidate while preserving both user layers', () => fixture(root => {
  const path = 'source.txt';
  const baseline = prepareBaseline(root);
  const diskPath = join(root, path);
  const physicalIdentity = identity(stat(diskPath)!);
  baseline.diskIdentities ??= { [path]: physicalIdentity };
  const original = overlayTree(baseline.entries, []);
  const objects = contributionObjects(root);
  const db = new Database(':memory:');
  const board: Board = { goal: 'Verify external edit provenance', paused: false, closed: false, decisions: [], tickets: [],
    workspace: { goalId: 'fixture', protocol: 1, mode: 'isolated', phase: 'P1', root, rootIdentity: baseline.rootIdentity,
      runEpoch: 1, goalRev: 0, head: baseline.tree } };
  let main = original;
  function advance(body: string, revision: string, author: 'user' | 'team') {
    const previousRev = board.workspace!.head!;
    const bytes = Buffer.from(body);
    const next = new Map(main);
    const fileId = 'native-baseline-id', bindsBaseline = !revisionTree(db, baseline, previousRev).get(path)?.fileId;
    next.set(path, { ...main.get(path)!, object: objects.write(bytes), size: bytes.length, fileId,
      ...(bindsBaseline ? { baseFileId: fileId } : {}) });
    const files = treeDeltas(main, next).map(file => describeDelta(file, objects));
    saveRevision(db, baseline, revision, next);
    const observed = { head: baseline.head, index: null };
    if (author === 'user') {
      (board.externalInputs ??= []).push({ previousRev, revision, files, identities: { [path]: physicalIdentity }, observed, observedByGroup: 'team' });
    } else {
      const { before, after } = files[0]!;
      const receipt = { index: 0, operation: 'replace', path, parentPath: '', parentIdentity: baseline.rootIdentity,
        beforeIdentity: physicalIdentity, afterIdentity: physicalIdentity, beforeFingerprint: `${before!.mode}:${before!.size}:${before!.object}`,
        afterFingerprint: `${after!.mode}:${after!.size}:${after!.object}`, temporary: null, movePeer: null,
        mechanism: ntfsProtection.replace, volumeSerial: 'fixture' } as const;
      const plan: PublicationPlan = { id: revision, intent: { attemptId: revision, actorSid: 'producer', runEpoch: 1, goalId: 'fixture',
        kind: 'contribution', opKey: revision, expectedRevision: 0 }, sourceGroup: 'team', executor: { pid: 1, providerInstance: 'fixture' },
        expectedMain: previousRev, workRev: 1, checkpointId: 'checkpoint', durableSeq: 2, fenceToken: 'fixture',
        attemptIds: [revision], selected: [], nextTree: portableDelta(original, next), treeRef: revision, remaining: [], checks: [],
        git: observed, items: [receipt], receipts: [receipt], state: 'applying' };
      preparePublication(board, db, plan);
      plan.state = 'published';
      plan.verified = true;
      savePublicationPlan(board, db, plan);
      (board.publications ??= []).push({ batchId: revision, publishedRev: revision, previousRev, sourceGroup: 'team', paths: [path],
        treeRef: revision, attemptIds: [revision], files, fragments: [], diskReceipts: [receipt] });
    }
    board.workspace!.head = revision;
    main = next;
  }
  try {
    const firstUser = accumulatedSource.replace('a=0', 'a=longer-user-v1');
    const firstTeam = firstUser.replace('b=0', 'b=team-v1');
    advance(firstUser, 'external-1', 'user');
    advance(firstTeam, 'publication-1', 'team');
    const staged = firstUser;
    write(root, path, staged);
    git(root, ['add', '--', path]).check();
    const unstaged = staged.replace('c=0', 'c=unstaged-user-v2');
    const final = unstaged.replace('b=0', 'b=team-v2');
    advance(unstaged.replace('b=0', 'b=team-v1'), 'external-2', 'user');
    advance(final, 'publication-2', 'team');
    write(root, path, final);
    const indexBefore = readFileSync(baseline.repository.indexPath);
    const provenance = teamProof(board, db, baseline);
    const input = readGitFreezeInput(baseline, provenance.files);
    const result = buildGitCandidate(baseline, input, provenance.main, provenance.files, provenance.physical, provenance.userImages);
    expect(body(baseline, result.checkout)).toBe(accumulatedSource.replace('b=0', 'b=team-v2'));
    expect(body(baseline, new Map([[path, provenance.userImages.get(path)!.entry]]))).toBe(unstaged);
    expect(provenance.externalPaths).toEqual([path]);
    expect(provenance.attempts).toEqual(['publication-1', 'publication-2']);
    expect(result.stagedPaths).toEqual([path]);
    expect(result.unstagedPaths).toEqual([path]);
    expect(result.equivalent).toBe(false);
    expect(readFileSync(diskPath, 'utf8')).toBe(final);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(indexBefore);
    expect(git(root, ['show', `:${path}`]).text()).toBe(staged.trimEnd());
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);

    // User unstages a without touching disk: unstaged a and c now surround the published b.
    git(root, ['read-tree', baseline.head]).check();
    const cleanIndex = readFileSync(baseline.repository.indexPath);
    const allUnstaged = buildGitCandidate(baseline, readGitFreezeInput(baseline, provenance.files),
      provenance.main, provenance.files, provenance.physical, provenance.userImages);
    expect(allUnstaged.tree).toBe(result.tree);
    expect(allUnstaged.stagedPaths).toEqual([]);
    expect(allUnstaged.unstagedPaths).toEqual([path]);
    expect(readFileSync(diskPath, 'utf8')).toBe(final);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(cleanIndex);

    const observation = board.externalInputs![1]!;
    const proof = observation.files[0]!;
    observation.files[0] = { ...proof, before: { ...proof.before!, fileId: 'a different virtual file' } };
    expect(() => teamProof(board, db, baseline)).toThrow('does not prove an edit to the original object');
    observation.files[0] = proof;
    observation.identities[path] = 'a replacement file';
    expect(() => teamProof(board, db, baseline)).toThrow('does not prove an edit to the original object');
    observation.identities[path] = physicalIdentity;

    advance(unstaged, 'publication-reverts-team', 'team');
    advance(accumulatedSource, 'external-restores-v0', 'user');
    expect(revisionTree(db, baseline, 'external-restores-v0').get(path)?.fileId).toBeUndefined();
    const restored = teamProof(board, db, baseline);
    expect(restored.files).toEqual([]);
    expect(restored.externalPaths).toEqual([]);
    const restore = board.externalInputs!.at(-1)!;
    restore.identities[path] = 'a replacement file with V0 bytes';
    expect(() => teamProof(board, db, baseline)).toThrow('does not prove an edit to the original object');
    restore.identities[path] = physicalIdentity;
    const rebound = accumulatedSource.replace('a=0', 'a=rebound-user');
    advance(rebound, 'external-rebinds-v0', 'user');
    const afterRebound = rebound.replace('b=0', 'b=team-v3');
    advance(afterRebound, 'publication-after-rebind', 'team');
    write(root, path, afterRebound);
    const reverified = teamProof(board, db, baseline);
    const reboundCandidate = buildGitCandidate(baseline, readGitFreezeInput(baseline, reverified.files),
      reverified.main, reverified.files, reverified.physical, reverified.userImages);
    expect(body(baseline, reboundCandidate.checkout)).toBe(accumulatedSource.replace('b=0', 'b=team-v3'));
    expect(readFileSync(diskPath, 'utf8')).toBe(afterRebound);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(cleanIndex);
    advance(rebound, 'external-overlap', 'user');
    expect(() => teamProof(board, db, baseline)).toThrow('touches previously published team content');
  } finally { db.close(); }
}, { 'source.txt': accumulatedSource }), 12_000);

test('candidate uses real Git blob normalization and preserves files outside the authorized scope', () => fixture(root => {
  const project = join(root, 'project');
  const baseline = prepareBaseline(project);
  const output = source.replace('third=0', 'third=2');
  const main = published(baseline, { 'source.txt': output.replaceAll('\n', '\r\n') });
  const actual = prepareCandidate(baseline, main).candidate();
  expect(body(baseline, actual.checkout)).toBe(output);
  expect(actual.paths).toEqual(['source.txt']);
  expect(actual.checkout.has('other.txt')).toBe(false);
  expect(git(root, ['show', 'HEAD:other.txt']).text()).toBe('outside the project');
}, { '.gitattributes': '*.txt text eol=crlf\n', 'other.txt': 'outside the project\n' }, 'project/source.txt'));

test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1')(
  'native freeze verifies a receipted batch on a clean candidate without committing it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-p1-freeze-native-'));
    const configured = process.env.OMP_CONDUCTOR_P0_CHECKS;
    let store: WorkspaceStore | undefined;
    let workspace: Workspace | undefined;
    try {
      git(root, ['init', '-b', 'fixture']).check();
      git(root, ['config', 'core.autocrlf', 'false']).check();
      write(root, 'source.txt', source);
      git(root, ['add', '--', 'source.txt']).check();
      commit(root);
      const check = [process.execPath, '-e',
        `const fs = require('node:fs'); if (!fs.readFileSync('source.txt','utf8').includes('third=2') || fs.existsSync('local.txt')) process.exit(9)`];
      process.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ fixture: check, unrelated: check });
      const baseline = prepareBaseline(root);
      const control = store = openWorkspaceStore(root, 'isolated');
      control.start('Verify the actual Git tree');
      const lease = control.claimCoordinator('fixture');
      control.setBaseline(baseline, lease);
      const provider = workspace = await new WorkspaceOwner(control, root, lease, 'Coordinator', 'Main').ensureProvider();
      const roles = { writer: 'Fixture writer', verifier: 'Independent verifier' };
      const [ticketId, reviewId] = control.mutate(board => {
        reviseGoalPlan(board, 0, { text: 'Verify the actual Git tree', conditions: [{ id: 'Result', text: 'Published result verified' }] });
        createPlanGroup(board, 'team', { covers: ['Result'], criteria: ['fixture'] });
        createPlanGroup(board, 'verification', { required: false });
        const producer = createPlanTicket(board, { group: 'team', title: 'Publish result', taskSummary: 'PublishResult', reviewSummary: 'CheckResult',
          brief: 'Change only the third value.', reviewer: '', role: 'writer', access: 'produce', criteria: ['fixture'],
          covers: ['Result'], resources: ['source.txt'], depends: [], submissionCheck: 'fixture',
          outputs: [{ name: 'Result', paths: ['source.txt'], allowedGroups: ['verification'] }] }, roles);
        const reviewer = createPlanTicket(board, { group: 'verification', title: 'Verify clean result', taskSummary: 'VerifyClean', reviewSummary: 'CheckClean',
          brief: 'Verify the actual Git tree in its clean native root.', reviewer: '', role: 'verifier', access: 'inspect', phase: 'verify',
          criteria: ['No user files'], resources: [], depends: [producer.id], required: false,
          inputs: [{ ticketId: producer.id, output: 'Result' }] }, roles);
        return [producer.id, reviewer.id] as const;
      }, lease);
      const view = await recoverGroup(control, provider, 'team');
      const attempt = control.mutate((board, db) => {
        const [reservation] = reservePlan(board, db, [ticketId], lease.session, roles);
        return bindAttempt(board, startAttempt(board, reservation!, view.cwd, view.rootIdentity), 'fixture-writer');
      }, lease);
      const saveId = crypto.randomUUID();
      await beginOperation(control, provider, attempt, saveId, ['source.txt']);
      const output = source.replace('third=0', 'third=2');
      writeFileSync(join(view.cwd, 'source.txt'), output);
      expect((await endOperation(control, provider, attempt, saveId, true)).status).toBe('succeeded');
      const intent: WorkspaceIntent = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: attempt.sid!,
        kind: 'contribution', expectedRevision: control.view().workspace!.goalRev, attemptId: attempt.attemptId,
        opKey: crypto.randomUUID(), authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity };
      const report = { outcome: 'submit' as const, summary: 'Third value changed', evidence: ['fixture'], outputs: ['Result'] };
      expect(await publishContribution(control, provider, attempt, intent, report)).toMatchObject({ state: 'succeeded' });
      expect(await syncGroup(control, provider, 'verification', { lease })).toMatchObject({ status: 'synced' });
      expect(control.mutate((board, db) => submitGroup(board, db, { groupId: 'team', planRev: board.groups![0]!.planRev }), lease))
        .toMatchObject({ state: 'done' });
      write(root, 'local.txt', 'keep this out of the clean candidate');
      const index = readFileSync(baseline.repository.indexPath);
      const request = { message: 'Verify third value', reviewTicketId: reviewId,
        reviewChecks: [{ criterion: 'No user files', check: 'fixture' }] };
      const pending = await finishWorkspace(control, provider, lease, request);
      expect(pending).toMatchObject({ state: 'verifying', review: { ticketId: reviewId, checks: [{ criterion: 'No user files', check: 'fixture' }] } });
      if (!('review' in pending) || !pending.review) throw new Error('No exact Git review candidate was pinned.');
      const snapshotId = pending.review.snapshotId;
      expect(freezeReviewSnapshot(control, snapshotId)?.tree).toBe(pending.binding?.tree);
      const snap = await provider.snapshotStatus!(snapshotId);
      const [slot] = control.mutate((board, db) => reservePlan(board, db, [reviewId], lease.session, roles), lease);
      expect(freezeReviewSnapshot(control, snapshotId)?.tree).toBe(pending.binding?.tree);
      const reviewer = control.mutate(board =>
        bindAttempt(board, startAttempt(board, slot!, snap.cwd, snap.rootIdentity), 'fixture-verifier'), lease);
      expect(freezeReviewSnapshot(control, snapshotId)?.tree).toBe(pending.binding?.tree);
      expect(freezeReviewContext(control.view(), snapshotId)?.repairOwners).toEqual({ 'No user files': [ticketId] });
      const observed = await Bun.spawn(check, { cwd: snap.cwd, stdout: 'ignore', stderr: 'ignore' }).exited;
      expect(observed).toBe(0);
      expect(() => control.mutate(board => recordFreezeReviewCheck(board, reviewer, {
        check: 'unrelated', action: 'unrelated', exitCode: observed, cwdIdentity: snap.rootIdentity,
      }), lease)).toThrow('prebound check');
      const runtime = control.mutate(board => recordFreezeReviewCheck(board, reviewer, {
        check: 'fixture', action: 'fixture', exitCode: observed, cwdIdentity: snap.rootIdentity,
      }), lease);
      control.mutate((board, db) => settleFreezeReview(board, reviewer, {
        outcome: 'pass', summary: 'Clean candidate passes', results: [{
          criterion: 'No user files', expected: 'exit:0', observed: `exit:${observed}`, evidence: [runtime.evidenceRef],
        }],
      }, db, baseline), lease);
      const result = await finishWorkspace(control, provider, lease, request);
      expect(result).toMatchObject({ state: 'verified', disposition: 'candidate_verified', delivered: false, paths: ['source.txt'],
        startingCommit: baseline.head, targetRef: baseline.targetRef, commitId: null,
        binding: { targetRef: baseline.targetRef, parent: baseline.head, mainRev: control.view().publications![0]!.publishedRev },
        checks: [{ name: 'fixture', outcome: 'passed' }], untrackedPaths: ['local.txt'] });
      expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
      expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
      expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe(output);
      expect(readFileSync(join(root, 'local.txt'), 'utf8')).toBe('keep this out of the clean candidate');

      write(root, 'user-history.txt', 'new committed prerequisite');
      git(root, ['add', '--', 'user-history.txt']).check();
      commit(root, ['user-history.txt']);
      const parent = git(root, ['rev-parse', 'HEAD']).text();
      const parentIndex = readFileSync(baseline.repository.indexPath);
      const stop = new AbortController();
      const realSnapshot = provider.snapshotRoot!.bind(provider);
      provider.snapshotRoot = async (...args) => {
        const root = await realSnapshot(...args);
        stop.abort(new Error('Cancelled after constructing the second Git candidate'));
        return root;
      };
      let cancelled;
      try { cancelled = await finishWorkspace(control, provider, lease, { ...request, signal: stop.signal }); }
      finally { provider.snapshotRoot = realSnapshot; }
      expect(cancelled).toMatchObject({ state: 'blocked', binding: { parent } });
      if ('review' in cancelled) expect(cancelled.review?.result).toBeUndefined();
      const reopened = await finishWorkspace(control, provider, lease, request);
      expect(reopened).toMatchObject({ state: 'verifying', binding: { parent }, paths: ['source.txt'] });
      if (!('review' in reopened) || !reopened.review) throw new Error('No review after the real parent changed.');
      expect(reopened.review.snapshotId).not.toBe(snapshotId);
      expect(readFileSync(baseline.repository.indexPath)).toEqual(parentIndex);
      control.mutate(board => recordPlanArtifact(board, { ticketId, output: 'Result' },
        { generation: 1, sourceHead: board.workspace!.head!, state: 'withdrawn', availableTo: [] }), lease);
      expect(() => freezeReviewSnapshot(control, reopened.review!.snapshotId)).toThrow(/required review input.*no longer current/i);
    } finally {
      if (configured === undefined) delete process.env.OMP_CONDUCTOR_P0_CHECKS;
      else process.env.OMP_CONDUCTOR_P0_CHECKS = configured;
      try { await workspace?.close(); }
      finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
    }
  }, 25_000,
);

test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1')(
  'candidate-only checks preserve user prerequisites and reopen only a proven failing producer', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-p1-candidate-only-'));
    const configured = process.env.OMP_CONDUCTOR_P0_CHECKS;
    let store: WorkspaceStore | undefined;
    let workspace: Workspace | undefined;
    try {
      git(root, ['init', '-b', 'fixture']).check();
      git(root, ['config', 'core.autocrlf', 'false']).check();
      write(root, 'source.txt', source);
      write(root, 'compat.txt', 'enabled');
      git(root, ['add', '--', 'source.txt', 'compat.txt']).check();
      commit(root);
      write(root, 'prerequisite.js', 'exports.helper = () => 42;\n');
      const units = [process.execPath, '-e', `if (!require('node:fs').readFileSync('source.txt','utf8').includes('third=2')) process.exit(1)`];
      const compile = [process.execPath, '-e', `const fs = require('node:fs');
        if (!fs.existsSync('prerequisite.js') || require('./prerequisite.js').helper() !== 42 ||
            fs.readFileSync('compat.txt','utf8') !== 'enabled') process.exit(2)`];
      process.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ units, compile });
      const baseline = prepareBaseline(root);
      const control = store = openWorkspaceStore(root, 'isolated');
      control.start('Check published result on Git input');
      const lease = control.claimCoordinator('fixture');
      const actor = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session };
      control.setBaseline(baseline, lease);
      const provider = workspace = await new WorkspaceOwner(control, root, lease, 'Coordinator', 'Main').ensureProvider();
      const roles = { writer: 'Fixture writer', verifier: 'Independent verifier' };
      const [producerId, reviewId] = control.mutate(board => {
        reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'Result', text: 'The composition compiles' }] });
        createPlanGroup(board, 'team', { covers: ['Result'], criteria: ['Composition compiles'] });
        const producer = createPlanTicket(board, { group: 'team', title: 'Publish result', taskSummary: 'PublishResult', reviewSummary: 'CheckResult',
          brief: 'Publish the candidate rather than copying user-owned prerequisites.', reviewer: '', role: 'writer', access: 'produce',
          criteria: ['units'], covers: ['Result'], resources: ['source.txt'], depends: [], submissionCheck: 'units' }, roles);
        const review = createPlanTicket(board, { group: 'team', title: 'Verify composition', taskSummary: 'VerifyComposition', reviewSummary: 'CheckComposition',
          brief: 'Verify composition on the published tree.', reviewer: '', role: 'verifier', access: 'inspect', phase: 'verify',
          criteria: ['Composition compiles'], resources: [], depends: [], required: false }, roles);
        return [producer.id, review.id] as const;
      }, lease);
      const view = await recoverGroup(control, provider, 'team');
      const start = (ticketId: string, cwd: string, rootIdentity: string) => control.mutate((board, db) => {
        const [slot] = reservePlan(board, db, [ticketId], lease.session, roles);
        return bindAttempt(board, startAttempt(board, slot!, cwd, rootIdentity), `fixture-${ticketId}`);
      }, lease);
      const producer = start(producerId, view.cwd, view.rootIdentity);
      const saveId = crypto.randomUUID();
      await beginOperation(control, provider, producer, saveId, ['source.txt']);
      const output = source.replace('third=0', 'third=2');
      writeFileSync(join(view.cwd, 'source.txt'), output);
      expect((await endOperation(control, provider, producer, saveId, true)).status).toBe('succeeded');
      const intent: WorkspaceIntent = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: producer.sid!,
        kind: 'contribution', expectedRevision: control.view().workspace!.goalRev, attemptId: producer.attemptId,
        opKey: crypto.randomUUID(), authRev: producer.authRev, mountGeneration: producer.generation, rootIdentity: producer.rootIdentity };
      expect(await publishContribution(control, provider, producer, intent,
        { outcome: 'submit', summary: 'Published result', evidence: ['units'] })).toMatchObject({ state: 'succeeded' });

      const planRev = () => control.view().groups![0]!.planRev;
      const review = requestGroupReview(control, actor, 'review-composition', { groupId: 'team', planRev: planRev(), ticketId: reviewId,
        criteria: ['Composition compiles'], producerTicketIds: [producerId], checks: [{ criterion: 'Composition compiles', check: 'compile' }] });
      const rootProof = await provider.snapshotRoot!(review.snapshotId, portableDelta(overlayTree(baseline.entries, []),
        control.read((board, db) => revisionTree(db, baseline, board.workspace!.head!))));
      const verifier = start(reviewId, rootProof.cwd, rootProof.rootIdentity);
      const exitCode = await Bun.spawn(compile, { cwd: rootProof.cwd, stdout: 'ignore', stderr: 'ignore' }).exited;
      expect(exitCode).toBe(0);
      const evidenceRef = control.mutate((board, db) => recordGroupRun(board, db, verifier,
        { tree: review.tree, command: 'compile', exitCode, rootIdentity: rootProof.rootIdentity, evidenceRef: 'compile-proof', output: '' }), lease);
      control.mutate((board, db) => settleGroupReview(board, db, verifier, { outcome: 'pass', summary: 'Published composition compiles',
        results: [{ criterion: 'Composition compiles', expected: 'exit:0', observed: 'exit:0', evidence: [evidenceRef] }] }), lease);
      expect(control.mutate((board, db) => submitGroup(board, db, { groupId: 'team', planRev: planRev() }), lease)).toMatchObject({ state: 'done' });

      const firstIndex = readFileSync(baseline.repository.indexPath);
      const request = { message: 'Verify published composition' };
      expect(await finishWorkspace(control, provider, lease, request)).toMatchObject({ state: 'blocked', failure: {
        check: { name: 'compile', exitCode: 2, finding: 'user-input', owners: [{ ticketId: producerId, attemptId: producer.attemptId }] },
      } });
      expect(control.view().tickets.find(ticket => ticket.id === producerId)).toMatchObject({ status: 'done', failures: 0 });
      expect(readFileSync(baseline.repository.indexPath)).toEqual(firstIndex);
      expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);

      git(root, ['add', '--', 'prerequisite.js']).check();
      commit(root, ['prerequisite.js']);
      expect(await finishWorkspace(control, provider, lease, request)).toMatchObject({ state: 'verified', checks: expect.arrayContaining([
        { name: 'units', outcome: 'passed', candidateTree: expect.any(String) },
        { name: 'compile', outcome: 'passed', candidateTree: expect.any(String) },
      ]) });
      write(root, 'compat.txt', 'disabled');
      git(root, ['add', '--', 'compat.txt']).check();
      commit(root, ['compat.txt']);
      const currentParent = git(root, ['rev-parse', 'HEAD']).text();
      expect(await finishWorkspace(control, provider, lease, request)).toMatchObject({ state: 'blocked',
        binding: { parent: currentParent }, failure: { check: { name: 'compile', exitCode: 2, finding: 'quality' } } });
      expect(control.view().control?.failures).toMatchObject([{ ticketId: producerId, attemptId: producer.attemptId, criterion: 'compile', count: 1 }]);
      const priorReview = control.view().tickets.find(ticket => ticket.id === reviewId);
      expect(priorReview?.failures).toBe(0);
      expect(priorReview?.history.at(-1)?.report?.outcome).toBe('submit');
      expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe(output);
      expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(currentParent);
    } finally {
      if (configured === undefined) delete process.env.OMP_CONDUCTOR_P0_CHECKS;
      else process.env.OMP_CONDUCTOR_P0_CHECKS = configured;
      try { await workspace?.close(); }
      finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
    }
  }, 25_000,
);
