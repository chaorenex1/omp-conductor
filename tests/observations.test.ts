import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { ReadTool } from '@oh-my-pi/pi-coding-agent/tools/read';
import { GrepTool } from '@oh-my-pi/pi-coding-agent/tools/grep';
import type { ToolSession } from '@oh-my-pi/pi-coding-agent/tools';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { advanceBranch, insertRevision, prepareRevision, revisionTree } from '../src/workspace/branch-state.ts';
import { ledger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { contributionObjects, describeDelta, overlayTree } from '../src/collaboration/contribution-replay.ts';
import { acquireBranchFence, beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import type { Assignment } from '../src/planning/model.ts';
import { assertWriteObservation, beginReadObservation, recordReadObservation } from '../src/workspace/observations.ts';
import { bindAttempt, createPlanGroup, startAttempt } from '../src/planning/plan.ts';
import { beginExecution } from './execution-fixture.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
import { appendExternalInput } from '../src/storage/input-history.ts';
import { advanceVersionRefs, readVersionRefs } from '../src/storage/version-refs.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { publishContribution } from '../src/publication/publication.ts';
import { syncGroup } from '../src/collaboration/sync.ts';

const live = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');
const source = 'shared.txt';
const initial = ['old top', ...Array.from({ length: 24 }, (_, i) => `separator ${i}`), 'old bottom', ''].join('\n');

async function withView(run: (fixture: {
  workspace: Workspace; store: WorkspaceStore; lease: WorkspaceLease; cwd: string; a: Assignment; b: Assignment; reader: ReadTool; grep: GrepTool;
}) => Promise<void>, content = initial) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-observation-'));
  let store: WorkspaceStore | undefined;
  let workspace: Workspace | undefined;
  try {
    writeFileSync(join(root, source), content);
    writeFileSync(join(root, 'peer.txt'), 'independent\n');
    git(root, ['init', '-q', '-b', 'fixture']).check();
    git(root, ['add', '--', source, 'peer.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture']).check();
    const baseline = prepareBaseline(root);
    store = openWorkspaceStore(root, 'isolated');
    store.start('Stable read evidence');
    const lease = store.claimCoordinator('coordinator');
    store.setBaseline(baseline, lease);
    const members = ['WriteTop', 'WriteBottom'];
    store.mutate(board => { createPlanGroup(board, 'workers', { memberNames: members }); }, lease);
    workspace = await mountWorkspace(baseline, lease.runEpoch);
    const mounted = await recoverGroup(store, workspace, 'workers');
    const { cwd, rootIdentity } = mounted;
    const [a, b] = store.mutate(board => members.map((name, index) => {
      const reservation = beginExecution(board, { name, parentSid: lease.session });
      return bindAttempt(board, startAttempt(board, reservation, cwd, rootIdentity), `session-${index}`);
    }), lease);
    const session: ToolSession = { cwd, settings: Settings.isolated(), hasUI: false, getSessionFile: () => null, getSessionSpawns: () => '*' };
    await run({ store, workspace, lease, cwd, a: a!, b: b!, reader: new ReadTool(session), grep: new GrepTool(session) });
  } finally {
    try { await workspace?.close(); }
    finally { store?.close(); }
    rmSync(root, { force: true, recursive: true });
  }
}

async function observe(store: WorkspaceStore, workspace: Workspace, actor: Assignment, reader: ReadTool, path: string, nativePath = source) {
  const id = crypto.randomUUID();
  const observation = await beginReadObservation(store, workspace, actor, id, 'read', { path }, [nativePath]);
  const result = await reader.execute(id, { path });
  await recordReadObservation(store, workspace, actor, observation, result);
  return result;
}

async function refuses(operation: Promise<unknown>, code: string) {
  const error = await operation.then(() => { throw new Error(`Expected ${code}, but the operation succeeded.`); }, (failure: unknown) => failure);
  expect(error).toMatchObject({ code });
}

for (const ending of ['LF', 'CRLF']) live(`stale overwrite and overlapping edit fail, but a proven disjoint edit preserves the other ${ending} save`, async () => {
  const original = ending === 'LF' ? initial : initial.replace(/\n/g, '\r\n');
  await withView(async ({ workspace, store, cwd, a, b, reader }) => {
    await observe(store, workspace, a, reader, source);
    await observe(store, workspace, b, reader, source);
    const path = join(cwd, source);
    const first = original.replace('old top', 'new top');
    await beginOperation(store, workspace, a, 'first', [source]);
    try {
      await assertWriteObservation(store, workspace, a, 'write', { path: source, content: first }, [source]);
      writeFileSync(path, first);
    } finally { await endOperation(store, workspace, a, 'first', true); }

    await beginOperation(store, workspace, b, 'second', [source]);
    try {
      await refuses(assertWriteObservation(store, workspace, b, 'write', { path: source, content: original }, [source]), 'STALE_WRITE');
      await refuses(assertWriteObservation(store, workspace, b, 'edit', { path: source, old_string: 'old top', new_string: 'B' }, [source], 'replace'), 'STALE_WRITE');
      const marker = '@@';
      await assertWriteObservation(store, workspace, b, 'edit', { input: `${marker}:open ${source}\n${marker}:find\nold bottom\n${marker}:rep\nnew bottom` }, [source], 'sloppy');
      expect(readFileSync(path, 'utf8')).toBe(first);
      writeFileSync(path, readFileSync(path, 'utf8').replace('old bottom', 'new bottom'));
    } finally { await endOperation(store, workspace, b, 'second', true); }
    expect(readFileSync(path, 'utf8')).toBe(original.replace('old top', 'new top').replace('old bottom', 'new bottom'));
  }, original);
}, 10_000);

for (const partial of [false, true]) live(`an unresolved cross-group path needs a fresh read ${partial ? 'after partial sync' : 'without partial sync'}`, async () => {
  await withView(async ({ workspace, store, lease, cwd, a, reader }) => {
    const local = initial.replace('old top', 'AAAA');
    const remote = initial.replace('old top', 'BBBB');
    await beginOperation(store, workspace, a, 'local-draft', [source]);
    writeFileSync(join(cwd, source), local);
    await endOperation(store, workspace, a, 'local-draft', true);
    await observe(store, workspace, a, reader, source);

    store.mutate(board => { createPlanGroup(board, 'other', { memberNames: ['Independent'] }); }, lease);
    const other = await recoverGroup(store, workspace, 'other');
    const publisher = store.mutate(board => {
      const reserved = beginExecution(board, { name: 'Independent', parentSid: lease.session });
      return bindAttempt(board, startAttempt(board, reserved, other.cwd, other.rootIdentity), 'other-session');
    }, lease);
    const { goalId, goalRev, runEpoch, root, baselineId } = store.view().workspace!;
    const head = baselineId!;
    const publishRemote = async (id: string, text: string, independent: boolean) => {
      await beginOperation(store, workspace, publisher, `draft-${id}`, independent ? [source, 'peer.txt'] : [source]);
      writeFileSync(join(other.cwd, source), text);
      if (independent) writeFileSync(join(other.cwd, 'peer.txt'), 'remote independent work\n');
      await endOperation(store, workspace, publisher, `draft-${id}`, true);
      const incoming = await publishContribution(store, workspace, publisher, {
        goalId, runEpoch, actorSid: publisher.sid!, attemptId: publisher.attemptId, opKey: id, expectedRevision: goalRev,
        kind: 'contribution', authRev: publisher.authRev, mountGeneration: publisher.generation, rootIdentity: publisher.rootIdentity,
      }, { outcome: 'ready', summary: 'Publish the incoming paths', evidence: ['Fixture content'] });
      expect(incoming).toMatchObject({ state: 'succeeded', result: { disposition: 'published' } });
      expect(readFileSync(join(root, source), 'utf8')).toBe(text);
    };
    await publishRemote('remote-first', remote, partial);
    const compared = await syncGroup(store, workspace, 'workers', { lease });
    expect(compared).toMatchObject({ status: 'conflict', conflicts: [{ paths: [source] }] });
    expect(readFileSync(join(cwd, 'peer.txt'), 'utf8')).toBe(partial ? 'remote independent work\n' : 'independent\n');
    if (!partial) expect(compared.appliedRev).toBe(head);
    expect(readFileSync(join(cwd, source), 'utf8')).toBe(local);

    const input = { path: source, old_string: 'AAAA', new_string: 'BBBB' };
    const edit = () => assertWriteObservation(store, workspace, a, 'edit', input, [source], 'replace');
    await refuses(edit(), 'STALE_WRITE');
    await observe(store, workspace, a, reader, source);
    let resolved = remote;
    if (!partial) {
      input.new_string = 'CCCC';
      resolved = initial.replace('old top', input.new_string);
      await publishRemote('remote-newer', resolved, false);
      expect(await syncGroup(store, workspace, 'workers', { lease })).toMatchObject({ status: 'conflict', appliedRev: head });
      await refuses(edit(), 'STALE_WRITE');
      await observe(store, workspace, a, reader, source);
    }
    await beginOperation(store, workspace, a, 'resolve', [source]);
    try {
      await edit();
      writeFileSync(join(cwd, source), resolved);
    } finally { await endOperation(store, workspace, a, 'resolve', true); }
    expect(readFileSync(join(cwd, source), 'utf8')).toBe(resolved);
    expect(readFileSync(join(root, source), 'utf8')).toBe(resolved);
  });
}, 15_000);

for (const { kind, content, current, overlap, independent } of [
  { kind: 'overlap', content: 'head=AAA\r\nmiddle=CCC\r\nend=EEE\r\n', current: 'head=BBB\r\nmiddle=CCC\r\nend=FFF\r\n',
    overlap: ['head=AAA', 'head=XXX'], independent: ['middle=CCC', 'middle=YYY'] },
  { kind: 'ambiguous', content: 'head=old\r\nmiddle=old\r\nend=old\r\n', current: 'head=new\r\nmiddle=old\r\nend=new\r\n',
    overlap: ['head=old', 'head=other'], independent: ['middle=old', 'middle=other'] },
] as const) live(`stale anchored edits preserve ${kind} evidence without blocking an independent edit`, async () => {
  const [middleBefore, middleAfter] = independent;
  const resolved = current.replace(middleBefore, middleAfter);
  await withView(async ({ workspace, store, cwd, a, b, reader }) => {
    await observe(store, workspace, a, reader, source);
    await observe(store, workspace, b, reader, source);
    const path = join(cwd, source);
    await beginOperation(store, workspace, a, 'outer-save', [source]);
    try {
      await assertWriteObservation(store, workspace, a, 'write', { path: source, content: current }, [source]);
      writeFileSync(path, current);
    } finally { await endOperation(store, workspace, a, 'outer-save', true); }

    await beginOperation(store, workspace, b, 'middle-save', [source]);
    try {
      const error = await assertWriteObservation(store, workspace, b, 'edit',
        { path: source, old_string: overlap[0], new_string: overlap[1] }, [source], 'replace').catch((error: unknown) => error);
      expect(error).toMatchObject({ code: 'STALE_WRITE', evidence: { conflicts: [{ kind, path: source,
        contributors: [{ side: 'theirs', callId: 'outer-save' }] }] } });
      await assertWriteObservation(store, workspace, b, 'edit',
        { path: source, old_string: middleBefore, new_string: middleAfter }, [source], 'replace');
      expect(readFileSync(path, 'utf8')).toBe(current);
      writeFileSync(path, resolved);
    } finally { await endOperation(store, workspace, b, 'middle-save', true); }
    expect(readFileSync(path, 'utf8')).toBe(resolved);
  }, content);
}, 10_000);

for (const cutover of [false, true]) live(`a stale overwrite distinguishes ${cutover ? 'neutral cutover input' : 'verified external input'}`, async () => {
  await withView(async ({ workspace, store, lease, cwd, a, reader }) => {
    await observe(store, workspace, a, reader, source);
    const baseline = store.baseline();
    const objects = contributionObjects(baseline.root);
    const [local] = await workspace.inspect('workers', [source]);
    const before = { ...baseline.entries.find(file => file.path === source)!, fileId: local!.fileId };
    const content = initial.replace('old top', 'reconciled content');
    const after = { ...before, object: objects.write(Buffer.from(content)), size: Buffer.byteLength(content), baseFileId: before.fileId };
    const fence = await acquireBranchFence(store, workspace, 'workers');
    try {
      const current = fence.checkpoint!;
      const next = await workspace.switchView!('workers', current.generation, current.seq, [after]);
      ledger(store, 'workers', tx => {
        const revision = 'input-revision';
        const refs = readVersionRefs(tx.db, tx.board);
        const parent = refs.shared.revision;
        const input = revisionTree(tx.db, baseline, parent, tx.key.goalId);
        insertRevision(tx.db, prepareRevision(baseline, revision, overlayTree(baseline.entries, [after], input),
          { goalId: tx.key.goalId, parent, before: input, source: { kind: cutover ? 'cutover' : 'external', id: revision } }));
        appendExternalInput(tx.db, tx.board, { previousRev: parent, revision, identities: {},
          files: [describeDelta({ path: source, before, after }, objects)], ...(cutover && { cutover: true as const }) });
        advanceVersionRefs(tx.db, tx.board, refs, { shared: revision });
        advanceBranch(tx, revision, next, [], []);
      }, lease);
    } finally { fence.release(); }

    const error = await assertWriteObservation(store, workspace, a, 'write', { path: source, content: initial }, [source])
      .catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: 'STALE_WRITE', evidence: {
      conflicts: [{ contributors: [{ side: 'theirs', changeId: 'input-revision' }] }],
    } });
    const message = (error as Error).message;
    if (cutover) expect(message).not.toContain('verified external change');
    else expect(message).toContain('verified external change');
    expect(readFileSync(join(cwd, source), 'utf8')).toBe(content);
  });
}, 10_000);

live('a range or match never authorizes an overwrite and only its actor can use the evidence', async () => {
  await withView(async ({ workspace, store, cwd, a, b, reader, grep }) => {
    const range = await observe(store, workspace, a, reader, `${source}:raw:1-1`);
    expect(range.content[0]).toMatchObject({ type: 'text', text: 'old top\n' });
    await refuses(assertWriteObservation(store, workspace, a, 'write', { path: source }, [source]), 'READ_REQUIRED');
    await refuses(assertWriteObservation(store, workspace, a, 'edit', { path: source, old_string: 'old bottom', new_string: 'B' }, [source], 'replace'), 'READ_REQUIRED');
    await assertWriteObservation(store, workspace, a, 'edit', { path: source, old_string: 'old top', new_string: 'A' }, [source], 'replace');
    await refuses(assertWriteObservation(store, workspace, b, 'edit', { path: source, old_string: 'old top', new_string: 'B' }, [source], 'replace'), 'READ_REQUIRED');

    const search = { path: '.', pattern: 'old bottom' };
    const read = await beginReadObservation(store, workspace, b, 'grep', 'grep', search, null);
    const matches = await grep.execute('grep', search);
    await recordReadObservation(store, workspace, b, read, matches);
    await refuses(assertWriteObservation(store, workspace, b, 'write', { path: source }, [source]), 'READ_REQUIRED');
    await assertWriteObservation(store, workspace, b, 'bash', { command: 'compile' }, null);
    writeFileSync(join(cwd, source), initial.replace('old bottom', 'latest bottom'));
    await refuses(assertWriteObservation(store, workspace, b, 'bash', { command: 'compile' }, null), 'STALE_WRITE');
  });
}, 10_000);

live('a zero-handle branch-wide command prevents a read from authorizing later writes', async () => {
  await withView(async ({ workspace, store, a, b, reader }) => {
    const input = { path: source };
    const before = await beginReadObservation(store, workspace, b, 'before-shell', 'read', input, [source]);
    const beforeResult = await reader.execute('before-shell', input);
    await beginOperation(store, workspace, a, 'shell', null);
    const during = await beginReadObservation(store, workspace, b, 'during-shell', 'read', input, [source]);
    const duringResult = await reader.execute('during-shell', input);
    try {
      await refuses(recordReadObservation(store, workspace, b, before, beforeResult), 'UNSTABLE_READ');
    } finally {
      await endOperation(store, workspace, a, 'shell', true);
    }
    await refuses(recordReadObservation(store, workspace, b, during, duringResult), 'UNSTABLE_READ');
    await refuses(assertWriteObservation(store, workspace, b, 'write', input, [source]), 'READ_REQUIRED');
    await observe(store, workspace, b, reader, source);
    await assertWriteObservation(store, workspace, b, 'write', input, [source]);
  });
}, 10_000);

live('a clipped grep page records shown matches without inventing evidence for hidden hits', async () => {
  await withView(async ({ workspace, store, cwd, a, grep }) => {
    const line = `match ${'content '.repeat(400)}\n`;
    for (let i = 0; i < 20; i++) writeFileSync(join(cwd, `hit-${i}.txt`), line.repeat(12));
    const search = { path: '.', pattern: '^match' };
    const pending = await beginReadObservation(store, workspace, a, 'page', 'grep', search, null);
    const page = await grep.execute('page', search);
    const text = page.content[0]?.type === 'text' ? page.content[0].text : '';
    const listed = page.details?.files ?? [];
    const shown = listed.find(path => text.includes(`# ${path}`));
    const hidden = listed.find(path => !text.includes(`# ${path}`));
    expect(page.details?.truncation?.truncated).toBe(true);
    expect(shown).toBeDefined();
    expect(hidden).toBeDefined();
    await recordReadObservation(store, workspace, a, pending, page);

    writeFileSync(join(cwd, hidden!), 'hidden output changed\n');
    await assertWriteObservation(store, workspace, a, 'bash', { command: 'compile' }, null);
    writeFileSync(join(cwd, shown!), 'shown output changed\n');
    await refuses(assertWriteObservation(store, workspace, a, 'bash', { command: 'compile' }, null), 'STALE_WRITE');
  });
}, 10_000);

live('same-byte replacement and case-only namespace changes invalidate handle evidence', async () => {
  await withView(async ({ workspace, store, cwd, a, reader }) => {
    await observe(store, workspace, a, reader, source);
    await assertWriteObservation(store, workspace, a, 'write', { path: 'SHARED.TXT' }, ['SHARED.TXT']);
    const pending = await beginReadObservation(store, workspace, a, 'concurrent', 'read', { path: source }, [source]);
    const result = await reader.execute('concurrent', { path: source });
    renameSync(join(cwd, source), join(cwd, 'SHARED.TXT'));
    await refuses(recordReadObservation(store, workspace, a, pending, result), 'UNSTABLE_READ');
    await refuses(assertWriteObservation(store, workspace, a, 'write', { path: source }, [source]), 'IDENTITY_CHANGED');

    await observe(store, workspace, a, reader, 'SHARED.TXT', 'SHARED.TXT');
    unlinkSync(join(cwd, 'SHARED.TXT'));
    writeFileSync(join(cwd, source), initial);
    await refuses(assertWriteObservation(store, workspace, a, 'write', { path: 'SHARED.TXT' }, ['SHARED.TXT']), 'IDENTITY_CHANGED');
    expect(readFileSync(join(cwd, source), 'utf8')).toBe(initial);
    await assertWriteObservation(store, workspace, a, 'write', { path: 'fresh.txt', content: '' }, ['fresh.txt']);
  });
}, 10_000);

live('confirmed own removal permits a later shell and recreation; a teammate must first confirm the absence', async () => {
  await withView(async ({ workspace, store, cwd, a, b, reader }) => {
    await observe(store, workspace, a, reader, source);
    await observe(store, workspace, b, reader, source);
    await beginOperation(store, workspace, a, 'delete', null);
    try {
      await assertWriteObservation(store, workspace, a, 'bash', { command: `del ${source}` }, null);
      unlinkSync(join(cwd, source));
    } finally {
      expect((await endOperation(store, workspace, a, 'delete', true)).status).toBe('succeeded');
    }
    await assertWriteObservation(store, workspace, a, 'bash', { command: 'compile' }, null);
    await assertWriteObservation(store, workspace, a, 'write', { path: source }, [source]);
    await refuses(assertWriteObservation(store, workspace, b, 'bash', { command: 'compile' }, null), 'IDENTITY_CHANGED');
    await refuses(assertWriteObservation(store, workspace, b, 'write', { path: source }, [source]), 'IDENTITY_CHANGED');

    const missing = await beginReadObservation(store, workspace, b, 'missing', 'read', { path: source }, [source]);
    const result = await reader.execute('missing', { path: source }).catch(() => undefined);
    expect(result === undefined || result.isError).toBe(true);
    await recordReadObservation(store, workspace, b, missing, result);
    await assertWriteObservation(store, workspace, b, 'write', { path: source }, [source]);

    writeFileSync(join(cwd, source), initial);
    await refuses(assertWriteObservation(store, workspace, b, 'write', { path: source }, [source]), 'IDENTITY_CHANGED');
  });
}, 10_000);
