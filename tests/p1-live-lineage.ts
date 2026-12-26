import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { call, edit, json, outside, read, rpc, shell, x, y, type Driver, type Fixture, type Json } from './p0-driver.ts';
import {
  arrived, assertFiles, board, branches, dispatch, duty, finished, group, handoff, ids, marked, native, object, project,
  prompt, publication, result, rows, run, scripted, snapshot, string, ticket, unchangedGit, wait, winfsp,
} from './p1-live-driver.ts';

const allowed = 'src/allowed.txt', allowedTo = 'vendor/allowed.txt', refusedTo = 'vendor/x.txt', keep = 'vendor/.keep';
const value = (n: number) => `decision=${n}\nkeep the same second line\n`;
const y0 = 'other\n', y1 = 'B retains y\n', y2 = 'P publishes y in the move batch\n', y3 = 'N retains y with the refused draft\n';
const direction = (n: number) => new RegExp(`decision=${n}\\b`);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const page = (label: string, view: string, groupId?: string, cursor = 0) => board(label, { view, groupId, cursor, limit: 5 });
const output = (name: string, path: string, consumer: string) => ({ name, paths: [path], allowedGroups: [consumer] });

function identity(root: string, path: string) {
  const stat = statSync(join(root, path), { bigint: true });
  assert.notEqual(stat.ino, 0n, `No file identity for ${path}`);
  return { volume: String(stat.dev), inode: String(stat.ino) };
}

function draft(d: Driver, label: string, path: string) {
  const save = d.need(label);
  const attached = /^.*(\{"conductorCollaboration":.*\})$/m.exec(save.text);
  assert(attached, `${label}: no call-correlated save notice: ${save.text}`);
  const notice = object(json(attached[1]!).conductorCollaboration);
  assert.equal(notice.callId, save.id);
  const change = object(rows(notice.events).find(row => row.kind === 'saved' && (row.paths as string[]).includes(path)));
  const [author] = rows(change.contributors);
  assert.equal(author?.ticketId, ids(d, save.actor)[0]);
  assert.equal(author?.origin, 'draft');
  return { change, author: object(author), id: string(author?.changeId) };
}

function* change(path: string, from: string, to: string, label: string) {
  yield* native(marked(read(path), `${label}-preimage`));
  yield* native(marked(edit(path, from, to), label));
}

function move(from: string, to: string, label: string) {
  return marked(shell(`node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' ${from} ${to}`), label);
}

// T-A122 uses real pinned-input dispatch as the synchronization barrier. T-A125
// uses normal renames into a baseline directory and binds both author batches by ID.
export async function lineage(f: Fixture) {
  mkdirSync(join(f.cwd, 'vendor'));
  for (const [path, contents] of [[x, value(0)], [allowed, value(0)], [keep, 'existing parent\n']] as const) {
    writeFileSync(join(f.cwd, path), contents);
  }
  const initialPaths = [x, allowed, keep];
  f.git('add', '--', ...initialPaths);
  f.git('commit', '-qm', 'lineage fixture baseline', '--only', '--', ...initialPaths);
  const git = f.gitState('lineage-before');
  assert(git.head && Array.isArray(git.untracked));
  const userFiles = { 'user.txt': 'user-unstaged\n', 'untracked.txt': 'user-untracked\n' };
  const roots = Promise.withResolvers<{ source: string; consumer: string }>();
  const begin = Promise.withResolvers<void>();
  const originalIdentity = { [x]: identity(f.cwd, x), [allowed]: identity(f.cwd, allowed), vendor: identity(f.cwd, 'vendor') };
  const inPlace = (xx: number, yy: string) => ({ [x]: value(xx), [y]: yy, [allowed]: value(0), [allowedTo]: null, [refusedTo]: null });
  const moved = (xx: number | null, yy: string, relocated: number, refused: number | null = null) => ({
    [x]: xx === null ? null : value(xx), [y]: yy, [allowed]: null, [allowedTo]: value(relocated),
    [refusedTo]: refused === null ? null : value(refused),
  });
  const observe = (label: string, root: string, expected: Record<string, string | null>) =>
    assertFiles(f, label, root, { [keep]: 'existing parent\n', [outside]: 'outside-unchanged\n', ...expected, ...(root === f.cwd ? userFiles : {}) });
  const assertIdentity = (label: string, from: typeof x | typeof allowed, to: string) => {
    const file = identity(f.cwd, to), parent = identity(f.cwd, 'vendor');
    f.evidence.snapshot('files', { label, root: f.cwd, from, to, file, parent, original: originalIdentity });
    assert.deepEqual(file, originalIdentity[from], `${from} was copied instead of moved to ${to}`);
    assert.deepEqual(parent, originalIdentity.vendor, 'The guarded destination parent changed identity');
  };
  const dependency = (actor: string, name: string) => ({ inputs: [{ ticketId: ids(d, actor)[0], output: name }] });
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { name: 'TraceDraftLineage', goal: 'Verify author-chain equivalence and scope of same-identity moves.' }, 'launch'));
      await finished(d, 'Coordinator');
    },
    async *Coordinator() {
      yield* run(project('prepare'));
      yield* run(group('source'));
      yield* run(group('consumer'));
      yield* run(ticket('A', 'DraftConsumerRequest', 'consumer', [x]));
      yield* run(ticket('B', 'PublishSharedResponse', 'consumer', [x, y], { outputs: [output('Y', y, 'source')] }));
      yield* run(ticket('S1', 'PublishEquivalentChange', 'source', [x], { outputs: [output('Equivalent', x, 'consumer')] }));
      yield* run(ticket('EqReader', 'ReadEquivalentChange', 'consumer', [], { access: 'inspect', ...dependency('S1', 'Equivalent') }));
      yield* run(ticket('P', 'PublishScopedRelocation', 'consumer', [allowed, allowedTo, y], { outputs: [output('Relocated', allowedTo, 'source')] }));
      yield* run(ticket('S2', 'MoveSourceFile', 'source', [allowed, allowedTo], { ...dependency('B', 'Y'), outputs: [output('Move', allowedTo, 'consumer')] }));
      yield* run(ticket('MoveReader', 'CheckMoveLineage', 'consumer', [], { access: 'inspect', ...dependency('S2', 'Move') }));
      yield* run(ticket('N', 'DraftAfterRelocation', 'consumer', [x, y], dependency('P', 'Relocated')));
      yield* run(ticket('S3', 'TryOutOfScopeMove', 'source', [x, refusedTo], dependency('P', 'Relocated')));
      yield* native(dispatch(d, 'dispatch-equivalence', 'A', 'B', 'S1', 'P'));
      await arrived(d, 'B-y');
      const status = winfsp(yield* snapshot(f, project('status', {}, 'lineage-provider')));
      const mounted = object(status.views);
      const source = string(object(mounted.source).cwd), consumer = string(object(mounted.consumer).cwd);
      assert.equal(new Set([f.cwd, source, consumer]).size, 3);
      roots.resolve({ source, consumer });
      observe('equivalence-drafts-only-consumer', consumer, inPlace(2, y1));
      observe('equivalence-before-source-view', source, inPlace(0, y0));
      observe('equivalence-before-original', f.cwd, inPlace(0, y0));
      unchangedGit(f, 'equivalence-before-publication', git);
      begin.resolve();
      await arrived(d, 'equivalent-y-readback');
      await arrived(d, 'equivalent-old-B');
      const settled = yield* snapshot(f, board('equivalence-settled'));
      const incoming = result(d, 'publish-equivalent');
      assert.equal(branches(settled, 'consumer').syncedRev, incoming.publishedRev);
      assert.equal(object(settled.workspace).head, incoming.publishedRev);
      const earlier = yield* snapshot(f, page('equivalence-saved-history', 'diff'));
      const notices = rows(earlier.items);
      const history = ['A-x', 'B-x'].map(label => draft(d, label, x));
      for (const [index, saved] of history.entries()) {
        const exact = object(notices.find(row => row.eventId === saved.change.eventId));
        assert.deepEqual(rows(exact.contributors), [saved.author]);
        const [diff] = rows(exact.diff);
        assert.equal(object(diff?.before).object, digest(value(index)));
        assert.equal(object(diff?.after).object, digest(value(index + 1)));
      }
      const xWrites = notices.filter(row => row.kind === 'published' && (row.paths as string[]).includes(x));
      assert.deepEqual(xWrites.map(row => row.batchId), [incoming.batchId]);
      const disputes = yield* snapshot(f, page('equivalence-no-disputes', 'disputes', 'consumer'));
      assert.deepEqual(disputes.items, []);
      observe('equivalence-after-reselection-consumer', consumer, inPlace(2, y1));
      observe('equivalence-after-reselection-source', source, inPlace(2, y0));
      observe('equivalence-after-reselection-original', f.cwd, inPlace(2, y0));
      const grants = yield* snapshot(f, board('move-scope-tickets', { groupId: 'consumer' }));
      assert.deepEqual([...(duty(grants, ids(d, 'P')[0]!).resources as string[])].sort(), [allowed, allowedTo, y].sort());
      assert.deepEqual([...(duty(grants, ids(d, 'N')[0]!).resources as string[])].sort(), [x, y].sort());
      await arrived(d, 'N-reports-real-scope-blocker');
      const remote = result(d, 'publish-refused-move');
      const sourceBoard = yield* snapshot(f, board('move-refusal-source-board', { groupId: 'source', id: ids(d, 'S3')[0] }));
      const consumerBoard = yield* snapshot(f, board('move-refusal-consumer-board', { groupId: 'consumer', id: ids(d, 'N')[0] }));
      assert.equal(object(sourceBoard.workspace).head, remote.publishedRev);
      assert.equal(branches(sourceBoard, 'source').syncedRev, remote.publishedRev);
      assert.equal(branches(consumerBoard, 'consumer').syncedRev, remote.previousRev);
      const refusal = object(rows(result(d, 'refused-both').conflicts).find(row => row.kind === 'authority'));
      const conflicts = yield* snapshot(f, page('move-refusal-durable', 'disputes', 'consumer'));
      assert(rows(conflicts.items).some(row => object(row.dispute).conflictId === refusal.conflictId));
      const batches = notices.filter(row => row.kind === 'published');
      let cursor = earlier.nextCursor as number;
      for (;;) {
        const later = yield* snapshot(f, page(`lineage-physical-write-history-${cursor}`, 'diff', undefined, cursor));
        const items = rows(later.items);
        batches.push(...items.filter(row => row.kind === 'published'));
        if (items.length < 5) break;
        assert(typeof later.nextCursor === 'number' && later.nextCursor > cursor);
        cursor = later.nextCursor;
      }
      const order = ['publish-equivalent', 'publish-y', 'publish-allowed-move', 'publish-relocated-both', 'publish-refused-move'];
      assert.deepEqual(batches.map(row => row.batchId), order.map(label => result(d, label).batchId));
      for (const [label, oldPath, newPath] of [['publish-allowed-move', allowed, allowedTo], ['publish-refused-move', x, refusedTo]] as const) {
        const batch = object(batches.find(row => row.batchId === result(d, label).batchId));
        const files = rows(batch.diff);
        const deleted = object(files.find(file => file.path === oldPath)), created = object(files.find(file => file.path === newPath));
        assert.equal(deleted.after, null);
        assert.equal(created.before, null);
        assert.equal(string(object(deleted.before).fileId), string(object(created.after).fileId));
      }
      yield* native(wait('lineage-native-jobs-terminal'));
    },
    async *A() {
      yield* change(x, 'decision=0', 'decision=1', 'A-x');
      await arrived(d, 'equivalent-y-readback');
      const old = yield* snapshot(f, handoff('equivalent-old-A', 'ready', { changeIds: [draft(d, 'A-x', x).id] }));
      assert.equal(old.state, 'aborted');
      assert.equal(old.code, 'INVALID_SELECTION');
      const empty = yield* snapshot(f, handoff('equivalent-empty-path-selection', 'submit', { paths: [x] }));
      assert.equal(empty.state, 'succeeded');
      assert.equal(empty.disposition, 'no_change');
      assert.equal(empty.publishedRev, result(d, 'publish-equivalent').publishedRev);
      assert.equal(empty.previousRev, empty.publishedRev);
      assert.deepEqual(empty.selectedIds, []);
    },
    async *B() {
      await arrived(d, 'A-x');
      const branch = yield* native(marked(read(x), 'B-reads-A-intermediate'));
      assert.match(branch, direction(1));
      yield* native(marked(edit(x, 'decision=1', 'decision=2'), 'B-x'));
      yield* change(y, y0.trimEnd(), y1.trimEnd(), 'B-y');
      await arrived(d, 'equivalent-empty-path-selection');
      const old = yield* snapshot(f, handoff('equivalent-old-B', 'ready', { changeIds: [draft(d, 'B-x', x).id] }));
      assert.equal(old.state, 'aborted');
      assert.equal(old.code, 'INVALID_SELECTION');
      await arrived(d, 'move-scope-tickets');
      const saved = draft(d, 'B-y', y);
      const pub = publication(yield* snapshot(f, handoff('publish-y', 'submit', { changeIds: [saved.id], outputs: ['Y'] })), [y], true);
      assert.deepEqual(pub.selectedIds, [saved.id]);
      assert.deepEqual(pub.attemptIds, [saved.author.attemptId]);
      assert.equal(pub.previousRev, result(d, 'publish-equivalent').publishedRev);
    },
    async *S1() {
      await begin.promise;
      yield* change(x, 'decision=0', 'decision=2', 'source-equivalent-x');
      publication(yield* snapshot(f, handoff('publish-equivalent', 'submit', { paths: [x], outputs: ['Equivalent'] })), [x], true);
    },
    async *EqReader() {
      assert.match(yield* native(marked(read(x), 'equivalent-x-readback')), direction(2));
      assert.match(yield* native(marked(read(y), 'equivalent-y-readback')), /B retains y/);
      yield* snapshot(f, handoff('equivalent-readback-completed', 'submit'));
    },
    async *P() {
      // Y is published by this group. Wait for its actual receipt without pinning
      // an input whose bytes this author is explicitly supposed to change.
      await arrived(d, 'publish-y');
      yield* change(allowed, 'decision=0', 'decision=3', 'P-edit');
      yield* change(y, y1.trimEnd(), y2.trimEnd(), 'P-y');
      await arrived(d, 'relocated-y-readback');
      const { source, consumer } = await roots.promise;
      observe('authorized-move-rebased-consumer-drafts', consumer, moved(2, y2, 3));
      observe('authorized-move-before-author-publishes-source', source, moved(2, y1, 0));
      observe('authorized-move-before-author-publishes-original', f.cwd, moved(2, y1, 0));
      assertIdentity('authorized-move-physical-identity', allowed, allowedTo);
      const moveRevision = result(d, 'publish-allowed-move').publishedRev;
      const rebased = yield* snapshot(f, board('authorized-move-rebased-head'));
      assert.equal(branches(rebased, 'consumer').syncedRev, moveRevision);
      const editDraft = draft(d, 'P-edit', allowed), yDraft = draft(d, 'P-y', y);
      assert.equal(yDraft.author.attemptId, editDraft.author.attemptId);
      const selected = [editDraft.id, yDraft.id];
      const pub = publication(yield* snapshot(f, handoff('publish-relocated-both', 'submit', { changeIds: selected, outputs: ['Relocated'] })), [allowedTo, y], true);
      assert.equal(pub.previousRev, moveRevision);
      assert.deepEqual([...(pub.selectedIds as string[])].sort(), selected.sort());
      assert.deepEqual(pub.attemptIds, [editDraft.author.attemptId]);
      observe('authorized-whole-batch-original', f.cwd, moved(2, y2, 3));
      assertIdentity('authorized-merged-physical-identity', allowed, allowedTo);
    },
    async *S2() {
      await arrived(d, 'P-y');
      yield* native(move(allowed, allowedTo, 'native-allowed-move'));
      publication(yield* snapshot(f, handoff('publish-allowed-move', 'submit', { paths: [allowed, allowedTo], outputs: ['Move'] })), [allowed, allowedTo], true);
    },
    async *MoveReader() {
      assert.match(yield* native(marked(read(allowedTo), 'relocated-x-readback')), direction(3));
      assert.match(yield* native(marked(read(y), 'relocated-y-readback')), /P publishes y/);
      yield* snapshot(f, handoff('relocated-readback-completed', 'submit'));
    },
    async *N() {
      yield* change(x, 'decision=2', 'decision=4', 'N-edit');
      yield* change(y, y2.trimEnd(), y3.trimEnd(), 'N-y');
      await arrived(d, 'publish-refused-move');
      const remote = result(d, 'publish-refused-move');
      const { source, consumer } = await roots.promise;
      const editDraft = draft(d, 'N-edit', x), yDraft = draft(d, 'N-y', y);
      assert.equal(yDraft.author.attemptId, editDraft.author.attemptId);
      const refused = yield* snapshot(f, handoff('refused-both', 'submit', { changeIds: [editDraft.id, yDraft.id] }));
      assert.equal(refused.state, 'aborted');
      assert.equal(refused.disposition, 'blocked');
      assert.equal(refused.code, 'NEEDS_SYNC');
      assert.equal(refused.mainRev, remote.publishedRev);
      const conflict = object(rows(refused.conflicts).find(row => row.kind === 'authority'));
      assert.equal(conflict.operation, 'sync');
      assert.equal(conflict.status, 'open');
      assert.equal(conflict.targetRev, remote.publishedRev);
      assert.deepEqual([...(conflict.paths as string[])].sort(), [x, refusedTo].sort());
      assert.match(string(conflict.reason), /cannot write the relocated path vendor\/x\.txt/);
      assert(rows(conflict.contributors).some(author => author.changeId === editDraft.id && author.attemptId === editDraft.author.attemptId));
      observe('refused-batch-original-no-partial-y', f.cwd, moved(null, y2, 3, 2));
      observe('refused-batch-source', source, moved(null, y2, 3, 2));
      observe('refused-batch-consumer-all-drafts', consumer, moved(4, y3, 3));
      assertIdentity('refused-move-physical-identity', x, refusedTo);
      yield* snapshot(f, handoff('N-reports-real-scope-blocker', 'blocked', { summary: string(conflict.reason) }));
    },
    async *S3() {
      await arrived(d, 'N-y');
      yield* native(move(x, refusedTo, 'native-refused-move'));
      publication(yield* snapshot(f, handoff('publish-refused-move', 'submit', { paths: [x, refusedTo] })), [x, refusedTo], true);
    },
  });
  try { await rpc(d, prompt); }
  finally { d.stop(); }
  observe('lineage-original-after-launch', f.cwd, moved(null, y2, 3, 2));
  unchangedGit(f, 'lineage-git-after', { ...git, untracked: [...git.untracked, allowedTo, refusedTo].sort() });
  assert.equal(f.git('diff', '--no-ext-diff', '--no-color', '--', 'user.txt'), git.unstaged);
}
