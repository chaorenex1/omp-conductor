import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FileDelta, Fragment } from '../src/collaboration/contribution-replay.ts';
import type { Board } from '../src/planning/model.ts';
import type { ExternalInput, RealInput } from '../src/publication/external-input.ts';
import { posixProtection } from '../src/publication/posix-worktree.ts';
import {
  appendExternalInput, appendRealInput, confirmScannedInputs, discardInputScan, discardPreparedInputHistory, ensureInputHistory, externalInputAfter, externalInputAt,
  externalInputForRecovery, externalInputs, externalInputsForFragment, externalInputsForRealRevision, externalRealInputPathPage, externalRealInputs,
  hasExternalCutover, initializeInputHistory, prepareScannedInputs, realIdentities, realIdentitySequence, realInputCount, realInputs, registerInputScan,
  realInputsForWritebacks, realPathChanges, realPathsForIdentity, realRevisionsForWritebacks, sealInputHistory, stageExternalInput,
  stageRealIdentities, stageRealInput, updateRealIdentities, visitInputHistoryObjects,
} from '../src/storage/input-history.ts';

function goal(goalId = 'goal', rootIdentity = 'root'): Board {
  return { goal: 'work', paused: false, closed: false, decisions: [], tickets: [], workspace: {
    goalId, protocol: 1, mode: 'local', runEpoch: 1, goalRev: 1, root: 'worktree', rootIdentity, baselineId: 'base', head: 'base',
  } };
}

function change(path: string, object = 'a'.repeat(64)): FileDelta {
  return { path, before: null, after: { path, object, size: 8, mode: 0o100644, fileId: 'new' } };
}

function fragment(id: string, files: FileDelta[], member: string | null = null): Fragment {
  return { id, revision: 1, callId: 'call', attemptId: member ? `attempt-${member}` : null, ticketId: member ? 'execution' : null,
    member, specRev: member ? 3 : null, seq: 4, files, prerequisites: ['earlier-note'], status: 'eligible' };
}

test('ordered difference equality shares bytes while independent versions preserve provenance and exact encodings', () => {
  using db = new Database(':memory:', { strict: true });
  ensureInputHistory(db);
  const board = goal();
  initializeInputHistory(db, board);
  const files: FileDelta[] = [
    change('z/修改.ts'),
    { ...change('a/𝄞.ts'), spans: [{ start: 0, end: 2, outputStart: 1, outputEnd: 5, ambiguous: true }] },
  ];
  const nested = change('private-only.ts', 'b'.repeat(64));
  const fingerprint = 'f'.repeat(64);
  const first: RealInput = { previousRev: 'base', revision: 'real-one', files, writebackId: 'team', fragments: [fragment('fragment', [nested], 'worker')] };
  const external: ExternalInput = {
    previousRev: 'base', revision: 'shared-one', realRevision: first.revision, files: structuredClone(files),
    identities: { ['__proto__']: 'path-identity', 'z/修改.ts': 'path-identity' },
    observed: { head: 'git-head', index: null }, observedByGroup: 'observers',
    writeback: { id: 'team', fragments: [fragment('fragment', [nested]), fragment('second', [])] },
    recovery: { batchId: 'recovery', files: [files[0]], fragments: [fragment('fragment', [nested], 'worker')], attemptIds: ['attempt-worker'], diskReceipts: [{
      index: 0, operation: 'create', path: files[0].path, parentPath: 'z', parentIdentity: 'parent', beforeIdentity: null,
      afterIdentity: 'created', beforeFingerprint: null, afterFingerprint: fingerprint, temporary: null, movePeer: null,
      mechanism: posixProtection.create.mechanism, volumeSerial: 'volume',
    }] },
  };
  const reordered = { ...external, previousRev: external.revision, revision: 'shared-two', files: [...files].reverse(), cutover: true } satisfies ExternalInput;
  const altered: ExternalInput = { previousRev: reordered.revision, revision: 'shared-three', files: [{ ...files[0], spans: [] }, files[1]], identities: {} };
  const second: RealInput = { previousRev: first.revision, revision: 'real-two', files: [] };
  const third = JSON.parse('{"previousRev":"real-two","revision":"real-three","files":[],"fragments":null}') as RealInput;
  db.transaction(() => {
    appendRealInput(db, board, first);
    appendExternalInput(db, board, external);
    board.workspace!.head = external.revision;
    appendExternalInput(db, board, reordered);
    board.workspace!.head = reordered.revision;
    appendExternalInput(db, board, altered);
    appendRealInput(db, board, second);
    appendRealInput(db, board, third);
  }).immediate();

  expect(JSON.stringify(realInputs(db, board))).toBe(JSON.stringify([first, second, third]));
  expect(JSON.stringify(externalInputs(db, board))).toBe(JSON.stringify([external, reordered, altered]));
  expect(externalInputAfter(db, board, 'base')).toEqual(external);
  expect(externalInputAt(db, board, 'shared-two')).toEqual(reordered);
  expect(externalInputForRecovery(db, board, 'recovery')).toEqual(external);
  expect(externalInputsForFragment(db, board, 'fragment')).toEqual([external, reordered]);
  expect(externalInputsForRealRevision(db, board, 'real-one')).toEqual([external, reordered]);
  expect(hasExternalCutover(db, board)).toBe(true);
  expect(realInputsForWritebacks(db, board, ['no-match', 'team'])).toEqual([first]);
  expect(realRevisionsForWritebacks(db, board, ['team', 'team'])).toEqual(['real-one']);
  expect(externalRealInputs(db, board)).toEqual([second, third]);
  expect(Object.hasOwn(realInputs(db, board, 1)[0], 'fragments')).toBe(false);
  const refs = db.query<{ revision: string; set_id: string }, []>('SELECT revision,set_id FROM workspace_input_steps').all();
  const byRevision = new Map(refs.map(row => [row.revision, row.set_id]));
  expect(byRevision.get('real-one')).toBe(byRevision.get('shared-one'));
  expect(byRevision.get('real-one')).not.toBe(byRevision.get('shared-two'));
  expect(byRevision.get('real-one')).not.toBe(byRevision.get('shared-three'));
  const objects = new Set<string>();
  visitInputHistoryObjects(db, board, object => objects.add(object));
  expect(objects).toEqual(new Set(['a'.repeat(64), 'b'.repeat(64)]));
});

test('real path and identity lookups respect a pinned history, raw spellings, absence and tombstones', () => {
  using db = new Database(':memory:', { strict: true });
  ensureInputHistory(db);
  const board = goal();
  initializeInputHistory(db, board);
  const uppercase = change('Case.ts');
  const shared = change('Hardlink.ts');
  db.transaction(() => {
    appendRealInput(db, board, { previousRev: 'base', revision: 'first', files: [uppercase, shared] });
    updateRealIdentities(db, board, { 'Case.ts': 'inode', 'Hardlink.ts': 'inode', ['__proto__']: 'prototype-path' });
  }).immediate();
  const pinned = structuredClone(board);
  const remove = { path: uppercase.path, before: uppercase.after, after: null };
  const lowercase = change('case.ts');
  db.transaction(() => {
    appendRealInput(db, board, { previousRev: 'first', revision: 'second', files: [remove, lowercase] });
    updateRealIdentities(db, board, { 'Case.ts': null, 'case.ts': 'inode' });
  }).immediate();

  expect(realInputCount(pinned)).toBe(1);
  expect(realIdentitySequence(pinned)).toBe(1);
  expect(realIdentitySequence(board)).toBe(2);
  expect(realInputs(db, board, 1, 2).map(row => row.revision)).toEqual(['second']);
  expect(realInputs(db, pinned, 1)).toEqual([]);
  expect(() => realInputs(db, pinned, 0, 2)).toThrow('Invalid real input range');
  expect([...realPathChanges(db, pinned, ['case.ts', 'Case.ts'])]).toEqual([['Case.ts', uppercase]]);
  expect([...realPathChanges(db, board, ['Case.ts', 'not-here', 'case.ts'])]).toEqual([['Case.ts', remove], ['case.ts', lowercase]]);
  expect(realIdentities(db, board, ['missing', 'Case.ts', 'case.ts'])).toEqual({ 'Case.ts': null, 'case.ts': 'inode' });
  expect(Object.keys(realIdentities(db, board))).toEqual(['Case.ts', 'Hardlink.ts', '__proto__', 'case.ts']);
  expect(realIdentities(db, board).__proto__).toBe('prototype-path');
  expect(realPathsForIdentity(db, pinned, 'inode')).toEqual(['Case.ts', 'Hardlink.ts']);
  expect(realPathsForIdentity(db, board, 'inode')).toEqual(['Hardlink.ts', 'case.ts']);
  expect(() => db.transaction(() => updateRealIdentities(db, pinned, { 'Case.ts': 'obsolete' })).immediate()).toThrow('Stale');
});

test('does not trust a colliding digest or read an unrelated old payload for indexed or bounded lookups', () => {
  using db = new Database(':memory:', { strict: true });
  ensureInputHistory(db);
  const board = goal();
  initializeInputHistory(db, board);
  const files = [change('old')];
  const recent = change('recent');
  db.transaction(() => {
    appendRealInput(db, board, { previousRev: 'base', revision: 'old', files });
    appendRealInput(db, board, { previousRev: 'old', revision: 'latest', files: [recent] });
  }).immediate();
  const id = db.query<{ set_id: string }, []>("SELECT set_id FROM workspace_input_steps WHERE revision='old'").get()!.set_id;
  db.run("UPDATE workspace_input_delta_items SET payload=json_set(payload,'$.after.fileId','bad') WHERE set_id=?", [id]);
  expect(() => db.transaction(() => appendExternalInput(db, board, { previousRev: 'base', revision: 'untrusted', files, identities: {} })).immediate())
    .toThrow('does not match the canonical bytes');
  expect(externalInputs(db, board)).toEqual([]);
  expect(() => visitInputHistoryObjects(db, board, () => {})).toThrow('incomplete input delta set');
  db.run('DELETE FROM workspace_input_delta_items WHERE set_id=?', [id]);
  expect(realInputs(db, board, 1).map(step => step.files)).toEqual([[recent]]);
  expect(realPathChanges(db, board, ['recent']).get('recent')).toEqual(recent);
  expect(() => realPathChanges(db, board, ['old'])).toThrow('Invalid real path old');
  expect(() => realInputs(db, board)).toThrow('incomplete input delta set');
});

test('complete history reconstruction rejects a terminal delta whose file mode changed in storage', () => {
  using db = new Database(':memory:', { strict: true });
  ensureInputHistory(db);
  const board = goal();
  initializeInputHistory(db, board);
  const files = [change('terminal')];
  db.transaction(() => {
    appendRealInput(db, board, { previousRev: 'base', revision: 'real-terminal', files });
    appendExternalInput(db, board, { previousRev: 'base', revision: 'shared-terminal', files, identities: {} });
  }).immediate();

  db.run(`UPDATE workspace_input_delta_items SET payload=json_set(payload,'$.after.mode',?)
    WHERE set_id=(SELECT set_id FROM workspace_input_steps WHERE revision=?)`, [0o100755, 'real-terminal']);
  expect(() => realInputs(db, board)).toThrow('incomplete input delta set');
  expect(() => externalRealInputs(db, board)).toThrow('incomplete input delta set');
  expect(() => externalInputAt(db, board, 'shared-terminal')).toThrow('incomplete input delta set');
});

test('a filtered real input range rejects a missing external step but still excludes writebacks', () => {
  using db = new Database(':memory:', { strict: true });
  ensureInputHistory(db);
  const board = goal();
  initializeInputHistory(db, board);
  db.transaction(() => {
    appendRealInput(db, board, { previousRev: 'base', revision: 'first', files: [change('first')] });
    appendRealInput(db, board, { previousRev: 'first', revision: 'team', writebackId: 'team', files: [change('team')] });
    appendRealInput(db, board, { previousRev: 'team', revision: 'missing', files: [change('missing')] });
    appendRealInput(db, board, { previousRev: 'missing', revision: 'last', files: [change('last')] });
  }).immediate();
  expect(externalRealInputs(db, board, 1).map(step => step.revision)).toEqual(['missing', 'last']);

  db.run(`DELETE FROM workspace_input_steps WHERE batch=? AND chain='real' AND revision=?`,
    [board.workspace!.inputHistory!.batch, 'missing']);
  expect(() => externalRealInputs(db, board, 1)).toThrow('Incomplete real input range (1,4]');
  expect(externalRealInputs(db, board, 1, 2)).toEqual([]);
  expect(externalRealInputs(db, board, 3).map(step => step.revision)).toEqual(['last']);
});

test('staging spans chunks, remains outside the active reference, and survives close and atomic cutover', () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-input-history-'));
  const path = join(dir, 'control.db');
  try {
    const original = goal();
    const staged = goal();
    const files = Array.from({ length: 271 }, (_, i) => change(`dir/path-${i}`));
    const identities = Object.fromEntries(files.map(({ path }, i) => [path, i % 2 ? 'linked' : null]));
    const real = { previousRev: 'base', revision: 'real-staged', files } satisfies RealInput;
    const external = { previousRev: 'base', revision: 'shared-staged', files, identities: {}, realRevision: real.revision } satisfies ExternalInput;
    {
      using writer = new Database(path, { strict: true });
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      ensureInputHistory(writer);
      initializeInputHistory(writer, original);
      initializeInputHistory(writer, staged, 'staged', { staging: true });
      stageRealInput(writer, staged, real);
      stageExternalInput(writer, staged, external);
      stageRealIdentities(writer, staged, identities);
      expect(realInputs(writer, original)).toEqual([]);
      expect(realPathChanges(writer, original, [files[270].path]).has(files[270].path)).toBe(false);
      expect(() => writer.transaction(() => appendRealInput(writer, staged, { previousRev: real.revision,
        revision: 'too-early', files: [] })).immediate()).toThrow('Stale or incomplete');
      const foreign = structuredClone(staged);
      foreign.workspace!.goalId = 'different-goal';
      expect(() => realInputs(writer, foreign)).toThrow('does not belong');
      foreign.workspace!.goalId = staged.workspace!.goalId;
      foreign.workspace!.rootIdentity = 'different-root';
      expect(() => realIdentities(writer, foreign)).toThrow('does not belong');
      delete foreign.workspace!.inputHistory;
      expect(() => realInputs(writer, foreign)).toThrow('Invalid input history reference');
    }
    using reopened = new Database(path, { strict: true });
    expect(realInputs(reopened, staged)).toEqual([real]);
    expect(externalInputAt(reopened, staged, external.revision)).toEqual(external);
    expect(realIdentities(reopened, staged, [files[269].path, files[270].path])).toEqual({ [files[269].path]: 'linked', [files[270].path]: null });
    expect(() => reopened.transaction(() => {
      sealInputHistory(reopened, staged);
      throw new Error('cutover interrupted');
    }).immediate()).toThrow('cutover interrupted');
    expect(() => reopened.transaction(() => appendRealInput(reopened, staged, { previousRev: real.revision,
      revision: 'not-active', files: [] })).immediate()).toThrow('Stale or incomplete');
    reopened.transaction(() => {
      sealInputHistory(reopened, staged);
      appendRealInput(reopened, staged, { previousRev: real.revision, revision: 'active', files: [] });
    }).immediate();
    expect(realInputs(reopened, staged, 1).map(step => step.revision)).toEqual(['active']);
    expect(realInputs(reopened, original)).toEqual([]);
    expect(() => discardPreparedInputHistory(reopened, staged)).toThrow('Cannot discard active input history');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent sampled identities do not override the winning scan or a later writeback', () => {
  using db = new Database(':memory:', { strict: true });
  ensureInputHistory(db);
  const board = goal();
  initializeInputHistory(db, board);
  const prepare = (scan: string, identity: string) => {
    registerInputScan(db, board, scan, 'bound', 'owner');
    return prepareScannedInputs(db, board, scan, 'bound', { identities: { 'directory/file': identity } },
      new AbortController().signal, () => {});
  };
  const first = prepare('first', 'left');
  const second = prepare('second', 'right');
  expect(realIdentities(db, board)).toEqual({});
  expect(realPathsForIdentity(db, board, 'left')).toEqual([]);
  const pinned = structuredClone(board);

  db.transaction(() => confirmScannedInputs(db, board, 'first', 'bound', first)).immediate();
  expect(realIdentities(db, pinned)).toEqual({});
  expect(realIdentities(db, board)).toEqual({ 'directory/file': 'left' });
  expect(() => db.transaction(() => confirmScannedInputs(db, board, 'second', 'bound', second)).immediate())
    .toThrow('no longer extends the confirmed history');
  discardInputScan(db, 'second');
  const afterScan = structuredClone(board);
  db.transaction(() => updateRealIdentities(db, board, { 'directory/file': 'writeback' })).immediate();
  expect(realPathsForIdentity(db, board, 'left')).toEqual([]);
  expect(realPathsForIdentity(db, afterScan, 'left')).toEqual(['directory/file']);
  expect(realIdentities(db, board, ['directory/file'])).toEqual({ 'directory/file': 'writeback' });
});

test('real path notice pages cross step boundaries and skip writebacks without loading their file bodies', () => {
  using db = new Database(':memory:', { strict: true });
  ensureInputHistory(db);
  const board = goal();
  initializeInputHistory(db, board);
  db.transaction(() => {
    appendRealInput(db, board, { previousRev: 'base', revision: 'one', files: [change('a'), change('b'), change('c')] });
    appendRealInput(db, board, { previousRev: 'one', revision: 'two', files: [change('hidden')], writebackId: 'handoff' });
    appendRealInput(db, board, { previousRev: 'two', revision: 'three', files: [change('d')] });
  }).immediate();
  const first = externalRealInputPathPage(db, board, { ordinal: 0, position: -1 }, 3, 2);
  expect(first).toEqual([{ ordinal: 1, position: 0, path: 'a' }, { ordinal: 1, position: 1, path: 'b' }]);
  expect(externalRealInputPathPage(db, board, first[1], 3, 2)).toEqual([
    { ordinal: 1, position: 2, path: 'c' }, { ordinal: 3, position: 0, path: 'd' },
  ]);
});

test('a rolled-back runtime append leaves no steps, identity bindings, or path index entries', () => {
  using db = new Database(':memory:', { strict: true });
  ensureInputHistory(db);
  const active = goal();
  initializeInputHistory(db, active);
  const attempt = structuredClone(active);
  const files = [change('path')];
  const real = { previousRev: 'base', revision: 'real', files } satisfies RealInput;
  const external = { previousRev: 'base', revision: 'shared', files, identities: {} } satisfies ExternalInput;
  expect(() => db.transaction(() => {
    appendRealInput(db, attempt, real);
    appendExternalInput(db, attempt, external);
    updateRealIdentities(db, attempt, { path: null });
    throw new Error('transaction interrupted');
  }).immediate()).toThrow('transaction interrupted');

  expect(realInputs(db, active)).toEqual([]);
  expect(externalInputAt(db, active, 'shared')).toBeUndefined();
  expect(realPathChanges(db, active, ['path']).has('path')).toBe(false);
  expect(realIdentities(db, active)).toEqual({});
  expect(() => realInputs(db, attempt)).toThrow('Stale or incomplete');
  db.transaction(() => {
    appendRealInput(db, active, real);
    appendExternalInput(db, active, external);
    updateRealIdentities(db, active, { path: 'current' });
  }).immediate();
  expect(realInputs(db, active)).toEqual([real]);
  expect(externalInputAt(db, active, 'shared')).toEqual(external);
  expect(realIdentities(db, active)).toEqual({ path: 'current' });
});

test('an interrupted preparation leaves no readable step and discarding it preserves other object roots', () => {
  using db = new Database(':memory:', { strict: true });
  ensureInputHistory(db);
  const active = goal();
  const staged = goal();
  const files = [change('retained')];
  initializeInputHistory(db, active);
  initializeInputHistory(db, staged, 'partial', { staging: true });
  db.transaction(() => appendRealInput(db, active, { previousRev: 'base', revision: 'retained', files })).immediate();
  db.exec(`CREATE TRIGGER interrupt_input BEFORE INSERT ON workspace_input_sources WHEN new.batch='partial' AND new.position=270
    BEGIN SELECT RAISE(ABORT,'injected source interruption'); END;`);
  const identities = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`file-${i}`, `identity-${i}`]));
  expect(() => stageExternalInput(db, staged, { previousRev: 'base', revision: 'unfinished', files, identities }))
    .toThrow('injected source interruption');
  expect(externalInputAt(db, staged, 'unfinished')).toBeUndefined();
  expect(() => db.transaction(() => sealInputHistory(db, staged)).immediate()).toThrow('Stale or incomplete');
  expect(() => visitInputHistoryObjects(db, staged, () => {})).toThrow('Stale or incomplete');
  discardPreparedInputHistory(db, staged);
  expect(() => externalInputs(db, staged)).toThrow('does not belong');
  expect(realInputs(db, active).map(step => step.files)).toEqual([files]);
});
