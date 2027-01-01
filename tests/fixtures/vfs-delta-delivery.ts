import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, statfsSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { digest } from '../../src/baseline/baseline-git.ts';
import { WorkspaceOwner } from '../../src/host/dispatch.ts';
import { mainBranchId } from '../../src/planning/names.ts';
import type { DiskReceipt } from '../../src/publication/protected-disk.ts';
import { deliveryPaths } from '../../src/publication/team-delivery-images.ts';
import type { AcceptedImage } from '../../src/publication/team-delivery-plan.ts';
import { readTeamDelivery, type TeamDeliveryResult } from '../../src/publication/team-delivery.ts';
import { withContentReader } from '../../src/storage/content-objects.ts';
import { openWorkspaceStore } from '../../src/storage/workspace-store.ts';
import { registerProjectTool } from '../../src/tools/project.ts';
import type { BranchConflict, BranchPushResult, BranchSaveResult } from '../../src/workspace/branch-engine.ts';
import { workspaceBackend } from '../../src/workspace/workspace.ts';
import { bytes, commit, dispatch, file, git, gitStatus, gitText, indexImage, item, repository, sandbox, stopped,
  team, text, withMain, type Host } from './git-baseline.ts';
import { stateDb } from './git-baseline-storage.ts';
import { digestFile, writePatternFile } from './vfs-storage.ts';
import type { VfsCaseContext } from './vfs-evidence.ts';

const name = 'DeltaDeliveryTeam';
const groupId = 'DeliveryBranch';
const expertName = 'DeliveryWriterExpert';
const first = 'a-main-conflict.bin';
const second = 'b-draft-conflict.bin';
const retryExcluded = 'z-ignore-after-prefix.txt';
const prefixKey = 'interrupted-delta-delivery';
const prefixRequest = { action: 'deliver', opKey: prefixKey, paths: [first, second, retryExcluded] };
const crashCode = 71;
const large = 16 * 1024 * 1024;
const previewSize = 16 * 1024;
const windowSize = 256 * 1024;
const mainOnly = 'main-rule-only.txt';
const diskOnly = 'disk-rule-only.txt';
const mainRules = `/${mainOnly}\n`;
const diskRules = `/${diskOnly}\n`;
const retryRules = `${diskRules}/${retryExcluded}\n`;
const originalMerge = 'team=0\nseparator\nuser=0\n';
const userMerge = 'team=0\r\nseparator\r\nuser=9\r\n';
const mergedDisk = 'team=1\r\nseparator\r\nuser=9\r\n';
const stagedMerge = 'user staged a different image\n';
const realCollision = 'untracked user file; different identity and bytes\n';
const realOperator = 'unstaged operator bytes\n';
const originalOverlap = 'overlap=0\n';
const realOverlap = 'overlap=2\n';
const mainDraft = 'unselected coordinator draft\n';
const expertDraft = 'unselected expert draft\n';
const batch = {
  'merge.txt': originalMerge.replace('team=0', 'team=1'), 'overlap.txt': 'overlap=1\n',
  'collision.txt': 'independent expert creation\n', 'selected.txt': 'selected ordinary file\n', 'omitted.txt': 'saved, but not selected\n',
  [mainOnly]: 'in the saved mainline before the rule changed\n', [diskOnly]: 'allowed by mainline\n',
  [retryExcluded]: 'selected before the interruption, then ignored in the real worktree\n',
};
const pendingSmall = ['collision.txt', 'overlap.txt'];
const landedSmall = ['merge.txt', 'selected.txt'];

type Patch = { offset: number; bytes: Buffer };
type Body = { bytes: number; digest: string };
type Oracle = Body & { preview: Buffer };
type Handoff = { state: string; disposition: string; save: BranchSaveResult; push?: BranchPushResult };
type GitState = { head: string; ref: string; staged: string; index: Buffer; indexSha256: string };

function edits(byte: number): Patch[] {
  return [8 * 1024, large / 2 + 4096].map(offset => ({ offset, bytes: Buffer.alloc(4096, byte) }));
}

function readExact(fd: number, output: Buffer, offset: number) {
  let done = 0;
  while (done < output.length) {
    const count = readSync(fd, output, done, output.length - done, offset + done);
    assert(count > 0, `Unexpected end of fixture input at ${offset + done}`);
    done += count;
  }
}

// Derive the complete expected hashes and preview bytes outside the mounted provider in one physical pass.
function oracles(root: string, path: string, plans: readonly (readonly Patch[])[]): Oracle[] {
  const fd = openSync(join(root, path), 'r');
  try {
    const buffer = Buffer.allocUnsafe(windowSize);
    const states = plans.map(patches => ({ patches, hash: createHash('sha256'), preview: Buffer.allocUnsafe(previewSize) }));
    for (let offset = 0; offset < large; offset += buffer.length) {
      readExact(fd, buffer, offset);
      for (const { patches, hash, preview } of states) {
        if (offset === 0) buffer.copy(preview, 0, 0, preview.length);
        let from = 0;
        for (const patch of patches) {
          const start = patch.offset - offset;
          if (start < 0 || start >= buffer.length) continue;
          const end = start + patch.bytes.length;
          assert(from <= start && end <= buffer.length);
          hash.update(buffer.subarray(from, start)).update(patch.bytes);
          if (offset === 0 && start < preview.length) patch.bytes.copy(preview, start);
          from = end;
        }
        hash.update(buffer.subarray(from));
      }
    }
    return states.map(({ hash, preview }) => ({ digest: hash.digest('hex'), bytes: large, preview }));
  } finally { closeSync(fd); }
}

function apply(root: string, path: string, patches: readonly Patch[]) {
  const fd = openSync(join(root, path), 'r+');
  try {
    for (const patch of patches) {
      assert.equal(writeSync(fd, patch.bytes, 0, patch.bytes.length, patch.offset), patch.bytes.length, `Short fixture write at ${patch.offset}`);
    }
  } finally { closeSync(fd); }
}

function restore(root: string, cwd: string, path: string, patches: readonly Patch[]) {
  const fd = openSync(join(root, path), 'r');
  try {
    apply(cwd, path, patches.map(({ offset, bytes }) => {
      const original = Buffer.allocUnsafe(bytes.length);
      readExact(fd, original, offset);
      return { offset, bytes: original };
    }));
  } finally { closeSync(fd); }
}

async function checkBody(root: string, path: string, { digest, bytes }: Body) {
  const observed = await digestFile(join(root, path));
  assert.deepEqual(observed, { digest, bytes }, `Wrong complete image: ${join(root, path)}`);
  return observed;
}

function delta(root: string, { digest, bytes }: Body) {
  const location = withContentReader(root, reader => reader.locate(digest, bytes));
  assert.equal(location.kind, 'delta', `The mounted local edit did not produce D1: ${digest}`);
  assert.equal(location.size, bytes);
  return { digest, ...location };
}

function realGit(root: string): GitState {
  const head = gitText(root, 'rev-parse', 'HEAD');
  const ref = gitText(root, 'symbolic-ref', 'HEAD');
  const staged = git(root, 'ls-files', '--stage', '-z').toString();
  const index = indexImage(root);
  assert(index, 'Fixture did not have an index');
  return { head, ref, staged, index, indexSha256: digest(index) };
}

function gitReceipt({ index: _index, ...receipt }: GitState) { return receipt; }

function assertRealText(root: string, delivered: boolean, rules = diskRules) {
  assert.equal(text(root, '.gitignore'), rules);
  assert.equal(text(root, 'merge.txt'), delivered ? mergedDisk : userMerge);
  assert.equal(text(root, 'operator.txt'), realOperator);
  assert.equal(text(root, 'overlap.txt'), realOverlap);
  assert.equal(text(root, 'collision.txt'), realCollision);
  if (delivered) assert.equal(text(root, 'selected.txt'), batch['selected.txt']);
  for (const path of [mainOnly, diskOnly, retryExcluded, 'omitted.txt', 'main-draft.txt', 'expert-draft.txt',
    ...(!delivered ? ['selected.txt'] : [])]) {
    assert(!existsSync(join(root, path)), `Unexpected real worktree effect on ${path}`);
  }
}

function refs(root: string) {
  const board = team(root, name);
  const branch = board.groups?.find(row => row.groupId === groupId);
  assert(branch?.kind === 'branch' && branch.fork && board.workspace!.head);
  return { main: board.workspace!.head, fork: branch.fork, source: branch.head, pushed: branch.pushedHead ?? null };
}

async function mount(ctx: VfsCaseContext, label: string, root: string, host: Host) {
  const workspace = host.observeWorkspace?.();
  assert(workspace);
  const status = await workspace.status();
  const board = team(root, name);
  const provider = board.workspace!.provider;
  const view = status.views[mainBranchId(board)];
  assert(provider?.state === 'mounted' && view && view.cwd === host.ctx.cwd && view.cwd !== root);
  assert.equal(status.backend, workspaceBackend);
  assert.equal(status.instance, provider.instance);
  assert.equal(status.pid, provider.pid);
  assert.equal(status.rootIdentity, provider.rootIdentity);
  assert.equal(status.epoch, board.workspace!.runEpoch);
  ctx.record(label, { provider, status, view });
  return status;
}

function submit(opKey: string) {
  return { outcome: 'submit', kind: 'files', summary: 'Merge the saved delivery fixture batch', opKey, paths: [] };
}

function pushLedger(root: string, teamId: string) {
  using db = stateDb(root);
  return db.query<{ op_key: string; accepted_range: string | null }, [string, string]>(`
    SELECT op_key,accepted_range FROM workspace_branch_operations WHERE goal_id=? AND group_id=? AND kind='push' ORDER BY op_key`)
    .all(teamId, groupId).map(({ op_key, accepted_range }) => {
      const [, key] = JSON.parse(op_key) as [string, string];
      const range = accepted_range === null ? null : JSON.parse(accepted_range) as { base: string; head: string };
      return { key, range };
    });
}

async function save(host: Host, opKey: string, paths: string[]) {
  const result = await host.execute('project', { action: 'save', opKey, paths }) as BranchSaveResult;
  assert.equal(result.state, 'saved', JSON.stringify(result));
  assert.deepEqual(result.paths, paths);
  return result;
}

function conflict(receipt: Handoff, conflictScope: BranchConflict['scope'], path: string, head: string,
  expected: { [K in 'base' | 'ours' | 'theirs']: Oracle }) {
  assert.equal(receipt.state, 'aborted', JSON.stringify(receipt));
  assert.equal(receipt.disposition, 'conflict');
  const push = receipt.push;
  assert(push);
  assert.equal(push.head, head);
  assert.deepEqual(push.paths, [path]);
  const conflicts = push.conflicts;
  assert(conflicts?.length === 1);
  const row = conflicts[0]!;
  assert.deepEqual({ scope: row.scope, path: row.path, paths: row.paths }, { scope: conflictScope, path, paths: [path] });
  for (const side of ['base', 'ours', 'theirs'] as const) {
    const preview = row.content[side];
    const body = expected[side];
    assert(preview?.base64 && preview.text === undefined, `No binary inline preview for ${conflictScope}.${side}`);
    assert.deepEqual({ path: preview.path, object: preview.object, size: preview.size, truncated: preview.truncated, location: preview.location },
      { path, object: body.digest, size: body.bytes, truncated: true, location: undefined });
    assert.deepEqual(Buffer.from(preview.base64, 'base64'), body.preview);
  }
}

function report(result: TeamDeliveryResult, state: TeamDeliveryResult['state'], revision: string,
  accepted: readonly string[], remaining: readonly string[], conflicts: readonly string[] = []) {
  assert.equal(result.state, state, JSON.stringify(result));
  assert.equal(result.revision, revision);
  assert.deepEqual(result.written, accepted);
  assert.deepEqual(result.accepted, accepted);
  assert.deepEqual(result.remaining, remaining);
  assert.deepEqual(result.conflicts.map(row => row.path).sort(), conflicts);
}

function storedDelivery(root: string, teamId: string, key: string) {
  using db = stateDb(root);
  const receipt = readTeamDelivery(db, teamId, key);
  assert(receipt, `No persisted team delivery for ${key}`);
  const images = db.query<{ payload: string }, [string]>(`SELECT payload FROM ${deliveryPaths} WHERE goal_id=? ORDER BY path_key`)
    .all(teamId).map(row => JSON.parse(row.payload) as AcceptedImage);
  const steps = db.query<{ position: number; receipt: string | null }, [string, string]>(
    'SELECT position,receipt FROM workspace_team_delivery_steps WHERE goal_id=? AND id=? ORDER BY position')
    .all(teamId, receipt.id).map(row => ({ position: row.position, receipt: row.receipt ? JSON.parse(row.receipt) as DiskReceipt : null }));
  return { receipt, images, steps };
}

function stamp(root: string, path: string) {
  const stat = statSync(join(root, path), { bigint: true });
  return { inode: String(stat.ino), device: String(stat.dev), size: String(stat.size), modified: String(stat.mtimeNs), changed: String(stat.ctimeNs) };
}

async function crashAfterWitness(root: string, teamId: string) {
  const store = openWorkspaceStore(root, teamId);
  try {
    const board = store.view();
    assert.equal(board.workspace?.teamName, name);
    assert.equal(board.workspace?.coordinator, undefined);
    assert.equal(board.workspace?.provider, undefined);
    const lease = store.claimCoordinator(`delivery-fault-${crypto.randomUUID()}`);
    const owner = new WorkspaceOwner(store, root, lease, name, 'Main');
    const mutate = store.mutate.bind(store);
    store.mutate = (...args) => {
      const result = mutate(...args);
      // Match the existing interruption test: stop the executor after the first durable protected-disk witness.
      const witnessed = store.read((_board, db) => {
        if (!db.query('SELECT 1 FROM sqlite_schema WHERE name=?').get('workspace_team_delivery_steps')) return [];
        return db.query<{ position: number; receipt: string | null }, [string, string]>(`
          SELECT s.position,s.receipt FROM workspace_team_delivery_steps s JOIN workspace_team_deliveries d
          ON s.goal_id=d.goal_id AND s.id=d.id WHERE s.goal_id=? AND d.op_key=? ORDER BY s.position`).all(teamId, prefixKey);
      }, lease);
      const firstStep = witnessed[0];
      if (firstStep?.receipt) {
        assert.equal(witnessed.length, 1, 'A second effect was already issued');
        const { position } = firstStep;
        const actual = JSON.parse(firstStep.receipt) as DiskReceipt;
        assert.equal(position, 0);
        assert.equal(actual.path, first);
        writeSync(1, `${JSON.stringify({ point: 'durable-disk-witness', pid: process.pid, lease, position, receipt: actual })}\n`);
        process.exit(crashCode);
      }
      return result;
    };
    type Tool = { execute(call: string, args: unknown): Promise<{ details?: unknown }> };
    let tool: Tool | undefined;
    const pi = { zod, registerTool(value: Tool) { tool = value; } } as unknown as ExtensionAPI;
    registerProjectTool(pi, () => ({ root, store, lease, runTool: owner.runTool.bind(owner) }));
    assert(tool);
    const result = await tool.execute(prefixKey, prefixRequest);
    throw new Error(`Delivery returned without hitting its disk witness: ${JSON.stringify(result.details)}`);
  } finally { store.close(); }
}

export async function case17(ctx: VfsCaseContext) {
  const scratch = sandbox();
  const root = scratch.folder();
  const notices: { kind: string; message: string }[] = [];
  try {
    const fs = statfsSync(root);
    const available = fs.bavail * fs.bsize;
    const required = 24 * large;
    ctx.record('delivery-volume-and-capacity', { root, available, required, fileSystem: fs.type, binaryPaths: [first, second], bytesPerFile: large });
    assert(available >= required, `T-A17 needs ${required} available bytes on the disposable volume`);
    repository(root);
    const patches = { main: edits(0x4d), branch: edits(0x58), winner: edits(0x57), draft: edits(0x44),
      userAfter: { offset: large - 8192, bytes: Buffer.alloc(4096, 0x55) } };
    const inputA = await writePatternFile(join(root, first), large, 0x42c17fd1);
    const inputB = await writePatternFile(join(root, second), large, 0x1b0dd1f2);
    const [a0, aMain, aBranch, aUser] = oracles(root, first, [[], patches.main, patches.branch, [...patches.main, patches.userAfter]]) as
      [Oracle, Oracle, Oracle, Oracle];
    const [b0, bWinner, bDraft] = oracles(root, second, [[], patches.winner, patches.draft]) as [Oracle, Oracle, Oracle];
    assert.deepEqual({ bytes: a0.bytes, digest: a0.digest }, inputA);
    assert.deepEqual({ bytes: b0.bytes, digest: b0.digest }, inputB);
    assert(a0.preview.includes(0) && b0.preview.includes(0), 'Expected binary conflict samples');
    file(root, '.gitignore', '# no fixture paths ignored at dispatch\n');
    file(root, 'merge.txt', originalMerge);
    file(root, 'operator.txt', 'operator base\n');
    file(root, 'overlap.txt', originalOverlap);
    git(root, 'add', '--', '.gitignore', first, second, 'merge.txt', 'operator.txt', 'overlap.txt');
    commit(root);
    file(root, 'merge.txt', stagedMerge);
    file(root, 'operator.txt', 'staged operator bytes\n');
    git(root, 'add', '--', 'merge.txt', 'operator.txt');
    file(root, 'merge.txt', userMerge);
    file(root, 'operator.txt', realOperator);
    file(root, 'overlap.txt', realOverlap);
    file(root, 'collision.txt', realCollision);
    const gitBefore = realGit(root);
    ctx.record('real-inputs', { ...gitReceipt(gitBefore), inputA, inputB, stagedMerge: bytesForIndex(root, 'merge.txt'),
      diskMerge: text(root, 'merge.txt'), diskCollision: text(root, 'collision.txt'), overlap: text(root, 'overlap.txt') });
    let firstInstance = '';
    let savedHead = '';
    let teamId = '';
    await withMain(root, async main => {
      await dispatch(main, [item(name)], async coordinator => {
        const mounted = await mount(ctx, 'initial-delivery-mount', root, coordinator);
        firstInstance = mounted.instance;
        const cwd = coordinator.ctx.cwd;
        const board = team(root, name);
        teamId = board.workspace!.goalId;
        const group = await coordinator.execute('group', { action: 'create', name: groupId, memberNames: [expertName] }) as { state: string };
        assert.equal(group.state, 'accepted', JSON.stringify(group));
        const m0 = board.workspace!.head;
        await dispatch(coordinator, [item(expertName)], async expert => {
          const branch = expert.ctx.cwd;
          const workspace = coordinator.observeWorkspace?.();
          assert(workspace && branch !== cwd && branch !== root);
          const route = (await workspace.status()).views[groupId];
          assert(route && route.cwd === branch);
          assert.equal(refs(root).fork, m0);
          assert.equal(text(cwd, 'merge.txt'), originalMerge);
          assert(!existsSync(join(branch, 'collision.txt')));
          apply(cwd, first, patches.main);
          const mainSave = await save(coordinator, 'saved-main-overlap', [first]);
          apply(cwd, second, patches.draft);
          file(cwd, 'main-draft.txt', mainDraft);
          apply(branch, first, patches.branch);
          apply(branch, second, patches.winner);
          for (const [path, content] of Object.entries(batch)) file(branch, path, content);
          file(branch, 'expert-draft.txt', expertDraft);
          const paths = [first, second, ...Object.keys(batch)].sort();
          const ready = await expert.execute('handoff', { outcome: 'ready', summary: 'Save selected fixture paths', opKey: 'saved-expert', paths }) as Handoff;
          assert.equal(ready.state, 'succeeded', JSON.stringify(ready));
          assert.equal(ready.save.state, 'saved');
          assert.deepEqual(ready.save.paths, paths);
          const descriptions = [delta(root, aMain), delta(root, aBranch), delta(root, bWinner)];
          const beforeMain = refs(root);
          assert.equal(beforeMain.source, ready.save.head);
          assert.equal(beforeMain.main, mainSave.head);
          assert.equal(beforeMain.pushed, null);
          const request = submit('main-conflict');
          const refused = await expert.execute('handoff', request) as Handoff;
          conflict(refused, 'main', first, beforeMain.main, { base: a0, ours: aBranch, theirs: aMain });
          assert.deepEqual(await expert.execute('handoff', request), refused);
          assert.deepEqual(refs(root), beforeMain);
          assert.equal(text(branch, 'expert-draft.txt'), expertDraft);
          assert.equal(text(cwd, 'main-draft.txt'), mainDraft);
          assert(!existsSync(join(cwd, 'selected.txt')));
          await checkBody(branch, first, aBranch);
          await checkBody(cwd, first, aMain);
          await checkBody(cwd, second, bDraft);
          const mainLedger = pushLedger(root, teamId);
          assert.deepEqual(mainLedger, [{ key: request.opKey, range: null }]);
          ctx.record('saved-main-conflict', { route, before: beforeMain, after: refs(root), ready, refused, descriptions, ledger: mainLedger });

          // Resolve the saved conflict by choosing the saved mainline byte range, leaving the rest of the expert batch intact.
          apply(branch, first, patches.main);
          const repaired = await expert.execute('handoff', { outcome: 'ready', summary: 'Choose the saved mainline bytes for the overlap',
            opKey: 'repaired-source', paths: [first] }) as Handoff;
          assert.equal(repaired.state, 'succeeded', JSON.stringify(repaired));
          assert.equal(repaired.save.state, 'saved');
          const beforeDraft = refs(root);
          assert.equal(beforeDraft.source, repaired.save.head);
          assert.notEqual(beforeDraft.source, beforeMain.source);
          const draftFailure = await expert.execute('handoff', submit('draft-conflict')) as Handoff;
          conflict(draftFailure, 'draft', second, beforeDraft.main, { base: b0, ours: bWinner, theirs: bDraft });
          assert.deepEqual(refs(root), beforeDraft);
          await checkBody(branch, second, bWinner);
          await checkBody(cwd, second, bDraft);
          assert.equal(text(branch, 'expert-draft.txt'), expertDraft);
          assert.equal(text(cwd, 'main-draft.txt'), mainDraft);
          assert(!existsSync(join(cwd, 'selected.txt')));
          const draftLedger = pushLedger(root, teamId);
          assert.deepEqual(draftLedger, [{ key: 'draft-conflict', range: null }, ...mainLedger]);
          ctx.record('unsaved-main-draft-conflict', { before: beforeDraft, after: refs(root), repaired, draftFailure,
            draftD1: delta(root, bDraft), ledger: draftLedger });

          restore(root, cwd, second, patches.draft);
          const accepted = await expert.execute('handoff', submit('draft-repaired')) as Handoff;
          assert.equal(accepted.state, 'succeeded', JSON.stringify(accepted));
          assert.equal(accepted.disposition, 'merged');
          assert.deepEqual(accepted.push?.paths, paths.filter(path => path !== first));
          const after = refs(root);
          assert.equal(after.pushed, beforeDraft.source);
          assert.equal(after.source, beforeDraft.source);
          assert.equal(after.main, accepted.push?.head);
          assert.notEqual(after.main, beforeDraft.main);
          const mounted = { first: await checkBody(cwd, first, aMain), second: await checkBody(cwd, second, bWinner) };
          assert.equal(text(cwd, 'main-draft.txt'), mainDraft);
          assert(!existsSync(join(cwd, 'expert-draft.txt')));
          assert.equal(text(branch, 'expert-draft.txt'), expertDraft);
          assert.equal(text(cwd, 'selected.txt'), batch['selected.txt']);
          const ledger = pushLedger(root, teamId);
          assert.deepEqual(ledger, [{ key: 'draft-conflict', range: null },
            { key: 'draft-repaired', range: { base: beforeDraft.fork, head: beforeDraft.source } }, ...mainLedger]);
          ctx.record('accepted-repair', { accepted, after, mounted, ledger });
        })[0]!;

        file(cwd, '.gitignore', mainRules);
        const saved = await save(coordinator, 'saved-independent-mainline-rule', ['.gitignore']);
        savedHead = saved.head;
        assert.equal(text(cwd, mainOnly), batch[mainOnly]);
        assert.equal(text(cwd, diskOnly), batch[diskOnly]);
        file(root, '.gitignore', diskRules);
        assert.equal(gitStatus(root, 'check-ignore', '--no-index', '--quiet', '--', mainOnly), 1);
        assert.equal(gitStatus(root, 'check-ignore', '--no-index', '--quiet', '--', diskOnly), 0);
        assert.equal(text(cwd, '.gitignore'), mainRules);
        if (!team(root, name).goalPlan) await coordinator.execute('project', { action: 'create', source: 'startup', text: 'Exercise explicit selective delivery' });
        const revision = team(root, name).goalPlan!.revision;
        const completion = await coordinator.execute('project', { action: 'complete', revision }) as { state: string };
        assert.equal(completion.state, 'completed', JSON.stringify(completion));
        assert.equal(team(root, name).teamDelivery, undefined);
        assertRealText(root, false);
        const beforeDelivery = { first: await checkBody(root, first, a0), second: await checkBody(root, second, b0) };
        assert.deepEqual(realGit(root), gitBefore);
        ctx.record('completion-without-delivery', { saved, completion, beforeDelivery, git: gitReceipt(realGit(root)) });

        const deliver = async (opKey: string, paths: string[]) =>
          await coordinator.execute('project', { action: 'deliver', opKey, paths }) as TeamDeliveryResult;
        const mainFiltered = await deliver('filter-mainline-rule', [mainOnly]);
        const realFiltered = await deliver('filter-real-rule', [diskOnly]);
        for (const filtered of [mainFiltered, realFiltered]) report(filtered, 'no_change', savedHead, [], []);
        const selection = [...pendingSmall, ...landedSmall];
        const selected = await deliver('ordinary-selective-delivery', selection);
        report(selected, 'partial', savedHead, landedSmall, pendingSmall, pendingSmall);
        assert.deepEqual(selected.conflicts.map(({ path, kind }) => [path, kind]).sort(),
          [['collision.txt', 'occupied'], ['overlap.txt', 'overlap']]);
        assertRealText(root, true);
        const durable = storedDelivery(root, teamId, selected.opKey);
        assert.deepEqual(durable.receipt, selected);
        assert.deepEqual(durable.images.map(image => image.path), landedSmall);
        const merge = durable.images.find(image => image.path === 'merge.txt');
        assert.equal(merge?.disk?.object, digest(mergedDisk));
        assert.equal(merge?.team?.object, digest(batch['merge.txt']));
        assert.equal(merge?.checkoutStyle, 'crlf');
        assert.deepEqual(realGit(root), gitBefore);
        ctx.record('dual-rules-and-ordinary-delivery', { mainRules, diskRules, mainFiltered, realFiltered, selected, durable,
          disk: { merged: text(root, 'merge.txt'), collision: text(root, 'collision.txt'), overlap: text(root, 'overlap.txt') } });
      })[0]!;
      await stopped(root, name);
    }, (message, kind) => notices.push({ message, kind }));
    assertRealText(root, true);
    const stoppedBefore = { first: await checkBody(root, first, a0), second: await checkBody(root, second, b0) };
    const ignoreBeforeWitness = gitStatus(root, 'check-ignore', '--no-index', '--quiet', '--', retryExcluded);
    assert.equal(ignoreBeforeWitness, 1);
    assert.deepEqual(realGit(root), gitBefore);
    ctx.record('shutdown-without-delivery', { files: stoppedBefore, ignoreBeforeWitness, git: gitReceipt(realGit(root)) });

    const crash = await ctx.run('stopped-after-first-witness', [process.execPath, import.meta.path, root, teamId],
      { cwd: scratch.dir, timeoutMs: 120_000 });
    assert.equal(crash.exitCode, crashCode, crash.stderr.toString());
    const observed = JSON.parse(crash.stdout.toString()) as {
      point: string; pid: number; position: number; receipt: DiskReceipt;
      lease: { goalId: string; runEpoch: number; session: string };
    };
    assert.equal(observed.point, 'durable-disk-witness');
    assert.notEqual(observed.pid, process.pid);
    assert.equal(observed.position, 0);
    assert.equal(observed.receipt.path, first);
    assert.equal(observed.lease.goalId, teamId);
    const interruptedOwner = team(root, name).workspace!;
    assert.equal(interruptedOwner.runEpoch, observed.lease.runEpoch);
    assert.equal(interruptedOwner.coordinator?.pid, observed.pid);
    assert.equal(interruptedOwner.coordinator?.session, observed.lease.session);
    const original = storedDelivery(root, teamId, prefixKey);
    report(original.receipt, 'recovery_required', savedHead, [], prefixRequest.paths);
    assert.deepEqual(original.steps, [{ position: 0, receipt: observed.receipt }]);
    const acknowledged = original.images.find(image => image.path === first);
    assert(acknowledged?.disk && acknowledged.identity, 'First physical witness did not retain its accepted image');
    assert.equal(acknowledged.disk.object, aMain.digest);
    assert.equal(acknowledged.disk.size, aMain.bytes);
    assert.equal(acknowledged.identity, observed.receipt.afterIdentity);
    assert.equal(observed.receipt.afterFingerprint, `${acknowledged.disk.mode}:${aMain.bytes}:${aMain.digest}`);
    assert(!original.images.some(image => image.path === second));
    const prefix = { first: await checkBody(root, first, aMain), second: await checkBody(root, second, b0) };
    const prefixStamp = stamp(root, first);
    assertRealText(root, true);
    assert.deepEqual(realGit(root), gitBefore);
    ctx.record('interrupted-protected-prefix', { observed, original, prefix, prefixStamp });

    await withMain(root, async main => {
      await main.command('reconcile', `recover ${name}`);
      const partial = storedDelivery(root, teamId, prefixKey);
      report(partial.receipt, 'partial', savedHead, [first], [second, retryExcluded]);
      assert.equal(partial.receipt.id, original.receipt.id);
      assert.deepEqual(partial.steps, []);
      assert.deepEqual(partial.images.find(image => image.path === first), acknowledged);
      assert.deepEqual(stamp(root, first), prefixStamp);
      const afterRecover = await checkBody(root, second, b0);
      assertRealText(root, true);
      assert.deepEqual(realGit(root), gitBefore);
      ctx.record('recovery-classifies-without-writing', { partial, afterRecover, notices: [...notices], git: gitReceipt(realGit(root)) });

      // Change eligibility only after the first witness, and retain a separate eligible suffix.
      file(root, '.gitignore', retryRules);
      const ignoreAfterWitness = gitStatus(root, 'check-ignore', '--no-index', '--quiet', '--', retryExcluded);
      assert.equal(ignoreAfterWitness, 0);
      assert.equal(gitStatus(root, 'check-ignore', '--no-index', '--quiet', '--', second), 1);
      // The accepted path must not be attempted again, even if it has changed since the witness.
      apply(root, first, [patches.userAfter]);
      const userStamp = stamp(root, first);
      await dispatch(main, [item(name)], async coordinator => {
        const resumed = await mount(ctx, 'resumed-delivery-mount', root, coordinator);
        assert.notEqual(resumed.instance, firstInstance);
        assert(resumed.epoch > observed.lease.runEpoch);
        assert.equal(team(root, name).workspace!.head, savedHead);
        await checkBody(coordinator.ctx.cwd, first, aMain);
        await checkBody(coordinator.ctx.cwd, second, bWinner);
        assert.equal(text(coordinator.ctx.cwd, 'main-draft.txt'), mainDraft);
        assert.equal(text(coordinator.ctx.cwd, '.gitignore'), mainRules);
        assert.equal(text(coordinator.ctx.cwd, retryExcluded), batch[retryExcluded]);
        apply(coordinator.ctx.cwd, second, patches.draft);
        const newerMain = await save(coordinator, 'later-virtual-head', [second]);
        assert.notEqual(newerMain.head, savedHead);
        await checkBody(coordinator.ctx.cwd, second, bDraft);
        assert.deepEqual(storedDelivery(root, teamId, prefixKey), partial);
        const beforeExplicitRetry = { first: await checkBody(root, first, aUser), second: await checkBody(root, second, b0) };
        assertRealText(root, true, retryRules);
        assert.deepEqual(stamp(root, first), userStamp);
        const continued = await coordinator.execute('project', prefixRequest) as TeamDeliveryResult;
        report(continued, 'delivered', savedHead, [first, second], []);
        assert.equal(continued.opKey, prefixKey);
        assert.equal(continued.id, original.receipt.id);
        const after = { first: await checkBody(root, first, aUser), second: await checkBody(root, second, bWinner) };
        assert.deepEqual(stamp(root, first), userStamp);
        const suffixStamp = stamp(root, second);
        assert.deepEqual(await coordinator.execute('project', prefixRequest), continued);
        assert.deepEqual(stamp(root, first), userStamp);
        assert.deepEqual(stamp(root, second), suffixStamp);
        const durable = storedDelivery(root, teamId, prefixKey);
        assert.deepEqual(durable.receipt, continued);
        assert.deepEqual(durable.steps, []);
        assert.deepEqual(durable.images.find(image => image.path === first), acknowledged);
        assert.equal(durable.images.find(image => image.path === second)?.disk?.object, bWinner.digest);
        assert.deepEqual(durable.images.map(image => image.path), [first, second, ...landedSmall]);
        assertRealText(root, true, retryRules);
        assert.deepEqual(realGit(root), gitBefore);
        assert.equal(team(root, name).workspace!.head, newerMain.head);
        ctx.record('original-key-resume-and-replay', { beforeExplicitRetry, newerMain, continued, after, durable, userStamp, suffixStamp,
          refiltered: { path: retryExcluded, ignoreAfterWitness, realRules: text(root, '.gitignore'), exists: existsSync(join(root, retryExcluded)) },
          git: gitReceipt(realGit(root)) });
      })[0]!;
      await stopped(root, name);
    }, (message, kind) => notices.push({ message, kind }));
    assertRealText(root, true, retryRules);
    const final = { first: await checkBody(root, first, aUser), second: await checkBody(root, second, bWinner) };
    const gitAfter = realGit(root);
    assert.deepEqual(gitAfter, gitBefore);
    assert.equal(bytesForIndex(root, 'merge.txt'), stagedMerge);
    assert.equal(bytesForIndex(root, 'operator.txt'), 'staged operator bytes\n');
    ctx.record('final-real-worktree', { final, git: gitReceipt(gitAfter), stagedMerge: bytesForIndex(root, 'merge.txt'),
      merged: bytes(root, 'merge.txt').toString(), notices });
    scratch[Symbol.dispose]();
  } catch (error) {
    ctx.record('retained-delivery-fixture', { root, name, notices });
    throw error;
  }
}

function bytesForIndex(root: string, path: string) { return git(root, 'show', `:${path}`).toString(); }

if (import.meta.main) {
  const [root, teamId, ...rest] = process.argv.slice(2);
  assert(process.env.OMP_CONDUCTOR_LIVE === '1' && root && teamId && !rest.length, 'Expected an isolated delivery-fault child');
  await crashAfterWitness(root, teamId);
}
