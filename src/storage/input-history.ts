import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { pathKey, type FileDelta, type Fragment } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import type { ExternalInput, RealInput } from '../publication/external-input.ts';
import type { DiskReceipt } from '../publication/protected-disk.ts';
import type { RevisionReference } from '../workspace/branch-state.ts';
import { realVersionId } from './version-refs.ts';

type InputHistory = { batch: string; realCount: number; externalCount: number; identitySequence: number };

declare module './workspace-store.ts' {
  interface WorkspaceState {
    inputHistory?: InputHistory;
  }
}

type Chain = 'real' | 'external';
const batchState = { active: 0, staging: 1, abandoned: 2, preparing: 3 } as const;
type WritableState = Exclude<keyof typeof batchState, 'abandoned'>;
type Input = RealInput | ExternalInput;
type StepRow = { ordinal: number; revision: string; previous_rev: string; set_id: string; source_count: number; payload: string };
type BatchRow = { goal_id: string; root_identity: string; staging: number; real_count: number; external_count: number; identity_sequence: number };
type SourceKind = 'real_fragment' | 'writeback_fragment' | 'recovery_fragment' | 'recovery_files' | 'recovery_receipt' | 'identity';
type SourceRow = { kind: SourceKind; position: number; set_id: string | null; payload: string };
type Source = { kind: SourceKind; position: number; fragment?: string; files?: readonly FileDelta[]; payload: unknown };
type IdentityRow = { path: string; identity: string | null };
type DeltaSet = { encoding: number; byte_length: number; entry_count: number; complete: number };
type DeltaRow = { position: number; path: string; payload: string };
type EncodedDelta = { id: string; bytes: number; entries: string[]; files: readonly FileDelta[] };
type Write = ((run: () => void, size?: number, bytes?: number) => void) & { flush?: () => void };

const deltaEncoding = 1;
const stagingChunk = 256;
export const inputHistoryTables = [
  'workspace_input_history', 'workspace_input_steps', 'workspace_input_delta_sets', 'workspace_input_delta_items',
  'workspace_input_paths', 'workspace_input_sources', 'workspace_input_identities',
  'workspace_input_scans', 'workspace_input_scan_identities', 'workspace_input_scan_paths',
] as const;

export function ensureInputHistory(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_input_history (
    batch TEXT PRIMARY KEY, goal_id TEXT NOT NULL, root_identity TEXT NOT NULL,
    staging INTEGER NOT NULL, real_count INTEGER NOT NULL DEFAULT 0, external_count INTEGER NOT NULL DEFAULT 0,
    identity_sequence INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workspace_input_steps (
    batch TEXT NOT NULL, chain TEXT NOT NULL, ordinal INTEGER NOT NULL, revision TEXT NOT NULL, previous_rev TEXT NOT NULL,
    set_id TEXT NOT NULL, source_count INTEGER NOT NULL, payload TEXT NOT NULL,
    writeback_id TEXT, recovery_id TEXT, real_revision TEXT, cutover INTEGER NOT NULL,
    PRIMARY KEY(batch,chain,ordinal), UNIQUE(batch,chain,revision), UNIQUE(batch,chain,previous_rev)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_input_writebacks ON workspace_input_steps(batch,chain,writeback_id,ordinal);
  CREATE INDEX IF NOT EXISTS workspace_input_recoveries ON workspace_input_steps(batch,chain,recovery_id,ordinal);
  CREATE INDEX IF NOT EXISTS workspace_input_real_revisions ON workspace_input_steps(batch,chain,real_revision,ordinal);
  CREATE INDEX IF NOT EXISTS workspace_input_cutovers ON workspace_input_steps(batch,chain,ordinal) WHERE cutover=1;
  CREATE TABLE IF NOT EXISTS workspace_input_delta_sets (
    set_id TEXT PRIMARY KEY, encoding INTEGER NOT NULL, byte_length INTEGER NOT NULL, entry_count INTEGER NOT NULL, complete INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workspace_input_delta_items (
    set_id TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(set_id,position)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workspace_input_paths (
    batch TEXT NOT NULL, path TEXT NOT NULL, ordinal INTEGER NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY(batch,path,ordinal,position)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workspace_input_sources (
    batch TEXT NOT NULL, chain TEXT NOT NULL, ordinal INTEGER NOT NULL, kind TEXT NOT NULL, position INTEGER NOT NULL,
    fragment TEXT, set_id TEXT, payload TEXT NOT NULL, PRIMARY KEY(batch,chain,ordinal,kind,position)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_input_fragments ON workspace_input_sources(batch,chain,fragment,ordinal) WHERE fragment IS NOT NULL;
  CREATE TABLE IF NOT EXISTS workspace_input_identities (
    batch TEXT NOT NULL, path TEXT NOT NULL, path_key TEXT NOT NULL, sequence INTEGER NOT NULL, closed_at INTEGER,
    first_sequence INTEGER NOT NULL, first_position INTEGER NOT NULL, identity TEXT, PRIMARY KEY(batch,path,sequence)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_input_identity_key ON workspace_input_identities(batch,path_key,sequence);
  CREATE INDEX IF NOT EXISTS workspace_input_identity_current ON workspace_input_identities(batch,first_sequence,first_position) WHERE closed_at IS NULL;
  CREATE INDEX IF NOT EXISTS workspace_input_identity_reverse ON workspace_input_identities(batch,identity,sequence);`);
}

export function ensureInputScans(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_input_scans (
    scan TEXT PRIMARY KEY, batch TEXT NOT NULL, authority TEXT NOT NULL, owner_pid INTEGER NOT NULL,
    owner_identity TEXT NOT NULL, state INTEGER NOT NULL, real_set TEXT, external_set TEXT, payload TEXT
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_input_scan_pending ON workspace_input_scans(state) WHERE state<2;
  CREATE TABLE IF NOT EXISTS workspace_input_scan_identities (
    batch TEXT NOT NULL, path TEXT NOT NULL, sequence INTEGER NOT NULL, scan TEXT NOT NULL,
    first_sequence INTEGER NOT NULL, first_position INTEGER NOT NULL, identity TEXT,
    PRIMARY KEY(batch,path,sequence,scan)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_input_scan_identity_owner ON workspace_input_scan_identities(scan,path);
  CREATE INDEX IF NOT EXISTS workspace_input_scan_identity_reverse ON workspace_input_scan_identities(batch,identity,sequence);
  CREATE TABLE IF NOT EXISTS workspace_input_scan_paths (
    batch TEXT NOT NULL, path TEXT NOT NULL, ordinal INTEGER NOT NULL, scan TEXT NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY(batch,path,ordinal,scan,position)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_input_scan_path_owner ON workspace_input_scan_paths(scan,path,position);
  CREATE INDEX IF NOT EXISTS workspace_input_scan_real_set ON workspace_input_scans(real_set) WHERE state IN (0,1);
  CREATE INDEX IF NOT EXISTS workspace_input_scan_external_set ON workspace_input_scans(external_set) WHERE state IN (0,1);`);
}

function history(board: Board): InputHistory {
  const ref = board.workspace?.inputHistory;
  if (!ref || typeof ref.batch !== 'string' || !ref.batch ||
      ![ref.realCount, ref.externalCount, ref.identitySequence].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error(`Invalid input history reference for goal ${board.workspace?.goalId ?? '(unbound)'}.`);
  }
  return ref;
}

function batchFor(db: Database, board: Board, ref: InputHistory): BatchRow {
  const batch = db.query<BatchRow, [string]>('SELECT * FROM workspace_input_history WHERE batch=?').get(ref.batch);
  if (!batch || batch.goal_id !== board.workspace!.goalId || batch.root_identity !== board.workspace!.rootIdentity) {
    throw new Error(`Input history batch ${ref.batch} does not belong to goal ${board.workspace!.goalId} and its root.`);
  }
  return batch;
}

function boundHistory(db: Database, board: Board, writing?: WritableState): InputHistory {
  const ref = history(board);
  const row = batchFor(db, board, ref);
  const invalid = writing ? row.staging !== batchState[writing] || row.real_count !== ref.realCount ||
    row.external_count !== ref.externalCount || row.identity_sequence !== ref.identitySequence
    : row.staging === batchState.abandoned || row.real_count < ref.realCount || row.external_count < ref.externalCount || row.identity_sequence < ref.identitySequence;
  if (invalid) throw new Error(`Stale or incomplete input history batch ${ref.batch} for goal ${row.goal_id}.`);
  return ref;
}

export function initializeInputHistory(db: Database, board: Board, batch: string = crypto.randomUUID(), options?: { staging: true }): void {
  const ws = board.workspace;
  if (!ws?.goalId || !ws.rootIdentity || ws.inputHistory || !batch) throw new Error('Cannot initialize input history for this workspace.');
  db.run('INSERT INTO workspace_input_history (batch,goal_id,root_identity,staging) VALUES (?,?,?,?)',
    [batch, ws.goalId, ws.rootIdentity, options?.staging ? batchState.staging : batchState.active]);
  ws.inputHistory = { batch, realCount: 0, externalCount: 0, identitySequence: 0 };
}

export function sealInputHistory(db: Database, board: Board): void {
  requireTransaction(db);
  const { batch } = boundHistory(db, board, 'staging');
  db.run('UPDATE workspace_input_history SET staging=? WHERE batch=?', [batchState.active, batch]);
}

export function discardPreparedInputHistory(db: Database, board: Board): void {
  const ref = history(board);
  if (db.inTransaction) throw new Error('Input preparation cleanup requires independent transactions.');
  const write = db.transaction((run: () => void) => run()).immediate;
  write(() => {
    if (batchFor(db, board, ref).staging === batchState.active) throw new Error('Cannot discard active input history.');
    // Seal must fail even if a crash interrupts deletion of this batch.
    db.run('UPDATE workspace_input_history SET staging=? WHERE batch=?', [batchState.abandoned, ref.batch]);
  });
  for (const [table, keys] of [
    ['workspace_input_paths', 'path,ordinal,position'], ['workspace_input_sources', 'chain,ordinal,kind,position'],
    ['workspace_input_steps', 'chain,ordinal'], ['workspace_input_identities', 'path,sequence'],
  ] as const) {
    let removed: number;
    do {
      removed = 0;
      write(() => {
        removed = db.run(`DELETE FROM ${table} WHERE batch=? AND (${keys}) IN (
          SELECT ${keys} FROM ${table} WHERE batch=? LIMIT ?
        )`, [ref.batch, ref.batch, stagingChunk]).changes;
      });
    } while (removed === stagingChunk);
  }
  write(() => db.run('DELETE FROM workspace_input_history WHERE batch=? AND staging=?', [ref.batch, batchState.abandoned]));
}

export function realInputCount(board: Board): number { return history(board).realCount; }
export function realIdentitySequence(board: Board): number { return history(board).identitySequence; }

const decode = <T,>(payload: string): T => JSON.parse(payload) as T;
// Index raw path spellings without letting SQLite's UTF-8 conversion conflate lone surrogates.
const encodePath = (path: string) => JSON.stringify(path);

function requireTransaction(db: Database): void {
  if (!db.inTransaction) throw new Error('Input history writes require a control transaction.');
}

function boundedWrites(db: Database, apply: (write: Write) => void, begin?: () => void, complete?: () => void): void {
  if (db.inTransaction) throw new Error('Input preparation requires independent staging transactions.');
  let rows = 0, bytes = 0;
  const write: Write = (run, size = 1, added = 0) => {
    if (rows + size > stagingChunk || bytes + added > 4 * 1024 * 1024) write.flush!();
    if (!rows) { db.exec('BEGIN IMMEDIATE'); begin?.(); }
    run();
    rows += size;
    bytes += added;
  };
  write.flush = () => {
    if (rows) {
      db.exec('COMMIT');
      rows = bytes = 0;
      complete?.();
    }
  };
  try {
    apply(write);
    write.flush();
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function stageWrites(db: Database, board: Board, apply: (write: Write) => void): void {
  boundedWrites(db, write => {
    write(() => {
      const { batch } = boundHistory(db, board, 'staging');
      db.run('UPDATE workspace_input_history SET staging=? WHERE batch=?', [batchState.preparing, batch]);
    });
    apply(write);
  });
}

function writeChunks(write: Write, count: number, run: (from: number, to: number) => void): void {
  for (let from = 0; from < count; from += stagingChunk) {
    const to = Math.min(count, from + stagingChunk);
    write(() => run(from, to), to - from);
  }
}

function encodeDeltas(files: readonly FileDelta[], signal?: AbortSignal): EncodedDelta {
  // Match exact persisted field encodings (including object key order), not tree equivalence.
  const start = `[${deltaEncoding},[`;
  const hash = createHash('sha256').update(start);
  let bytes = start.length + 2;
  const entries = files.map((file, position) => {
    signal?.throwIfAborted();
    const payload = JSON.stringify(file);
    if (position) hash.update(',');
    hash.update(payload);
    bytes += Buffer.byteLength(payload) + Number(position > 0);
    return payload;
  });
  return { id: hash.update(']]').digest('hex'), bytes, entries, files };
}

function saveDeltas(db: Database, { id, bytes, entries, files }: EncodedDelta, write: Write, signal?: AbortSignal): string {
  if (entries.length >= stagingChunk) write.flush?.();
  const find = db.query<DeltaSet, [string]>('SELECT * FROM workspace_input_delta_sets WHERE set_id=?');
  const items = db.query<DeltaRow, [string]>('SELECT position,path,payload FROM workspace_input_delta_items WHERE set_id=? ORDER BY position');
  const conflict = () => new Error(`Input delta set ${id} does not match the canonical bytes.`);
  const validate = (row: DeltaSet) => {
    if (row.encoding !== deltaEncoding || row.byte_length !== bytes || row.entry_count !== entries.length) throw conflict();
  };
  const existing = find.get(id);
  if (existing) {
    validate(existing);
    if (existing.complete) {
      let position = 0;
      for (const row of items.iterate(id)) {
        signal?.throwIfAborted();
        if (row.position !== position || row.payload !== entries[position] || row.path !== encodePath(files[position].path)) throw conflict();
        position++;
      }
      if (position !== entries.length) throw conflict();
      return id;
    }
  } else write(() => {
    db.run('INSERT INTO workspace_input_delta_sets VALUES (?,?,?,?,0) ON CONFLICT(set_id) DO NOTHING', [id, deltaEncoding, bytes, entries.length]);
    validate(find.get(id)!);
  });
  const insert = db.query(`INSERT INTO workspace_input_delta_items VALUES (?,?,?,?) ON CONFLICT(set_id,position) DO NOTHING`);
  const item = db.query<DeltaRow, [string, number]>('SELECT position,path,payload FROM workspace_input_delta_items WHERE set_id=? AND position=?');
  for (const [i, payload] of entries.entries()) {
    signal?.throwIfAborted();
    const path = encodePath(files[i].path);
    write(() => {
      if (!insert.run(id, i, path, payload).changes) {
        const row = item.get(id, i);
        if (!row || row.path !== path || row.payload !== payload) throw conflict();
      }
    }, 1, Buffer.byteLength(path) + Buffer.byteLength(payload));
  }
  write(() => {
    // Every expected position was just inserted or checked. Fence extra positions
    // using the two index ends rather than scanning the set under a write lock.
    const first = db.query<{ position: number }, [string]>(
      'SELECT position FROM workspace_input_delta_items WHERE set_id=? ORDER BY position LIMIT 1').get(id)?.position;
    const last = db.query<{ position: number }, [string]>(
      'SELECT position FROM workspace_input_delta_items WHERE set_id=? ORDER BY position DESC LIMIT 1').get(id)?.position;
    if (entries.length ? first !== 0 || last !== entries.length - 1 : first !== undefined) throw conflict();
    db.run('UPDATE workspace_input_delta_sets SET complete=1 WHERE set_id=?', [id]);
  });
  return id;
}

export function visitDeltas(db: Database, id: string, visit: (file: FileDelta) => void): void {
  const set = db.query<DeltaSet, [string]>('SELECT * FROM workspace_input_delta_sets WHERE set_id=?').get(id);
  const invalid = () => new Error(`Missing or incomplete input delta set ${id}.`);
  if (!set?.complete || set.encoding !== deltaEncoding) throw invalid();
  const prefix = `[${deltaEncoding},[`;
  const hash = createHash('sha256').update(prefix);
  let bytes = prefix.length + 2, next = 0;
  for (const row of db.query<DeltaRow, [string]>('SELECT position,path,payload FROM workspace_input_delta_items WHERE set_id=? ORDER BY position').iterate(id)) {
    const file = decode<FileDelta>(row.payload);
    if (row.position !== next++ || typeof file.path !== 'string' || encodePath(file.path) !== row.path ||
        !Object.hasOwn(file, 'before') || !Object.hasOwn(file, 'after')) throw invalid();
    if (row.position) hash.update(',');
    hash.update(row.payload);
    bytes += Buffer.byteLength(row.payload) + Number(row.position > 0);
    visit(file);
  }
  if (next !== set.entry_count || bytes !== set.byte_length || hash.update(']]').digest('hex') !== id) throw invalid();
}

function readDeltas(db: Database, id: string): FileDelta[] {
  const files: FileDelta[] = [];
  visitDeltas(db, id, file => files.push(file));
  return files;
}

function splitInput(step: Input, chain: Chain) {
  const row = { ...step, files: [] as FileDelta[] };
  const sources: Source[] = [];
  const fragments = (kind: SourceKind, values: readonly Fragment[]) => {
    for (const [position, fragment] of values.entries()) {
      sources.push({ kind, position, fragment: fragment.id, files: fragment.files, payload: { ...fragment, files: [] } });
    }
    return [];
  };
  if (chain === 'real') {
    const real = row as RealInput;
    if (Array.isArray(real.fragments)) real.fragments = fragments('real_fragment', real.fragments);
  } else {
    const ext = row as ExternalInput;
    if (ext.identities !== null && typeof ext.identities === 'object') {
      let position = 0;
      for (const [path, identity] of Object.entries(ext.identities)) sources.push({ kind: 'identity', position: position++, payload: [path, identity] });
      ext.identities = {};
    }
    if (ext.writeback) {
      ext.writeback = { ...ext.writeback };
      if (Array.isArray(ext.writeback.fragments)) ext.writeback.fragments = fragments('writeback_fragment', ext.writeback.fragments);
    }
    if (ext.recovery) {
      ext.recovery = { ...ext.recovery };
      if (Array.isArray(ext.recovery.files)) {
        sources.push({ kind: 'recovery_files', position: 0, files: ext.recovery.files, payload: null });
        ext.recovery.files = [];
      }
      if (Array.isArray(ext.recovery.fragments)) ext.recovery.fragments = fragments('recovery_fragment', ext.recovery.fragments);
      if (Array.isArray(ext.recovery.diskReceipts)) {
        for (const [position, receipt] of ext.recovery.diskReceipts.entries()) sources.push({ kind: 'recovery_receipt', position, payload: receipt });
        ext.recovery.diskReceipts = [];
      }
    }
  }
  return { payload: JSON.stringify(row), sources };
}

type SourceRef = Pick<StepRow, 'ordinal' | 'revision' | 'source_count'>;

function* inputSources(db: Database, batch: string, chain: Chain, row: SourceRef): IterableIterator<SourceRow> {
  const sources = db.query<SourceRow, [string, Chain, number]>(`SELECT kind,position,set_id,payload FROM workspace_input_sources
    WHERE batch=? AND chain=? AND ordinal=? ORDER BY kind,position`).iterate(batch, chain, row.ordinal);
  let kind: SourceKind | undefined, next = 0, count = 0;
  const invalid = () => new Error(`Invalid ${chain} source data for ${row.revision} in input batch ${batch} at ${kind ?? '(end)'}/${next}.`);
  for (const source of sources) {
    if (source.kind !== kind) { kind = source.kind; next = 0; }
    const hasDelta = source.kind === 'real_fragment' || source.kind === 'writeback_fragment' ||
      source.kind === 'recovery_fragment' || source.kind === 'recovery_files';
    if (source.position !== next || hasDelta !== (source.set_id !== null) ||
        (!hasDelta && source.kind !== 'recovery_receipt' && source.kind !== 'identity')) throw invalid();
    next++;
    count++;
    yield source;
  }
  if (row.source_count !== count) throw invalid();
}

function readInput<T extends Input>(db: Database, batch: string, chain: Chain, row: StepRow): T {
  const step = decode<T>(row.payload);
  if (step.revision !== row.revision || step.previousRev !== row.previous_rev) throw new Error(`Invalid ${chain} input ${row.revision} in batch ${batch}.`);
  step.files = readDeltas(db, row.set_id);
  const real = step as RealInput;
  const ext = step as ExternalInput;
  for (const source of inputSources(db, batch, chain, row)) {
    const fragment = () => {
      const value = decode<Fragment>(source.payload);
      if (source.set_id !== null) value.files = readDeltas(db, source.set_id);
      return value;
    };
    switch (source.kind) {
      case 'real_fragment': (real.fragments as Fragment[]).push(fragment()); break;
      case 'writeback_fragment': (ext.writeback!.fragments as Fragment[]).push(fragment()); break;
      case 'recovery_fragment': ext.recovery!.fragments.push(fragment()); break;
      case 'recovery_files': ext.recovery!.files = readDeltas(db, source.set_id!); break;
      case 'recovery_receipt': ext.recovery!.diskReceipts.push(decode<DiskReceipt>(source.payload)); break;
      case 'identity': {
        const [path, value] = decode<[string, string]>(source.payload);
        Object.defineProperty(ext.identities, path, { value, enumerable: true, writable: true, configurable: true });
        break;
      }
      default: throw new Error(`Unknown input source in batch ${batch}.`);
    }
  }
  return step;
}

function recordInput(db: Database, board: Board, step: Input, chain: Chain, stage: boolean): void {
  if (!stage) requireTransaction(db);
  const ref = boundHistory(db, board, stage ? 'staging' : 'active');
  const access = stage ? 'preparing' : 'active';
  const ordinal = (chain === 'real' ? ref.realCount : ref.externalCount) + 1;
  const ws = board.workspace!;
  const fail = (field: string) => new Error(`Invalid ${chain} input ${step.revision} for goal ${ws.goalId}: ${field}.`);
  if (!step.revision || !step.previousRev || step.previousRev === step.revision) throw fail('revision or predecessor');
  const predecessor = chain === 'real' && ordinal > 1 ? db.query<{ revision: string }, [string, number]>(
    `SELECT revision FROM workspace_input_steps WHERE batch=? AND chain='real' AND ordinal=?`).get(ref.batch, ordinal - 1)?.revision : ws.baselineId;
  if (chain === 'real' && (predecessor === undefined ? ordinal > 1 : predecessor !== step.previousRev)) throw fail('previousRev');
  const existing = db.query<{ revision: string; previous_rev: string }, [string, Chain, string, string]>(
    'SELECT revision,previous_rev FROM workspace_input_steps WHERE batch=? AND chain=? AND (revision=? OR previous_rev=?) LIMIT 1')
    .get(ref.batch, chain, step.revision, step.previousRev);
  if (existing) throw fail(existing.revision === step.revision ? 'duplicate revision' : 'duplicate previousRev');
  if (!stage && chain === 'external' && ws.head !== undefined && ws.head !== step.previousRev) throw fail('previousRev');
  const mainDelta = encodeDeltas(step.files);
  const { payload, sources } = splitInput(step, chain);
  const encodedSources = sources.map(source => ({
    ...source, delta: source.files === undefined ? undefined : encodeDeltas(source.files), body: JSON.stringify(source.payload),
  }));
  const persist = (write: Write) => {
    const setId = saveDeltas(db, mainDelta, write);
    const sourceSets = encodedSources.map(source => source.delta ? saveDeltas(db, source.delta, write) : null);
    const sourceInsert = db.query('INSERT INTO workspace_input_sources VALUES (?,?,?,?,?,?,?,?)');
    writeChunks(write, sources.length, (from, to) => {
      boundHistory(db, board, access);
      for (let i = from; i < to; i++) {
        const source = encodedSources[i];
        sourceInsert.run(ref.batch, chain, ordinal, source.kind, source.position, source.fragment ?? null, sourceSets[i], source.body);
      }
    });
    if (chain === 'real') {
      const index = db.query(`INSERT INTO workspace_input_paths
        SELECT ?,path,?,position FROM workspace_input_delta_items WHERE set_id=? AND position>=? AND position<?`);
      writeChunks(write, step.files.length, (from, to) => {
        boundHistory(db, board, access);
        index.run(ref.batch, ordinal, setId, from, to);
      });
    }
    const real = chain === 'real' ? step as RealInput : undefined;
    const ext = chain === 'external' ? step as ExternalInput : undefined;
    write(() => {
      boundHistory(db, board, access);
      db.run('INSERT INTO workspace_input_steps VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', [ref.batch, chain, ordinal, step.revision,
        step.previousRev, setId, sources.length, payload, real?.writebackId ?? ext?.writeback?.id ?? null,
        ext?.recovery?.batchId ?? null, ext?.realRevision ?? null, Number(ext?.cutover === true)]);
      db.run(`UPDATE workspace_input_history SET ${chain === 'real' ? 'real_count' : 'external_count'}=?,staging=? WHERE batch=?`,
        [ordinal, stage ? batchState.staging : batchState.active, ref.batch]);
    }, 2);
  };
  if (stage) stageWrites(db, board, persist);
  else persist(run => run());
  if (chain === 'real') ref.realCount = ordinal;
  else ref.externalCount = ordinal;
}

export function appendRealInput(db: Database, board: Board, step: RealInput): void { recordInput(db, board, step, 'real', false); }
export function appendExternalInput(db: Database, board: Board, step: ExternalInput): void { recordInput(db, board, step, 'external', false); }
export function stageRealInput(db: Database, board: Board, step: RealInput): void { recordInput(db, board, step, 'real', true); }
export function stageExternalInput(db: Database, board: Board, step: ExternalInput): void { recordInput(db, board, step, 'external', true); }

// Scan rows gate their path and identity indexes: -1 discarded, 0 writing, 1 ready, 2 committed.
type ScanPayload = { expected: InputHistory; realRevision?: string; realVersion?: RevisionReference; revision?: RevisionReference;
  identities: number; identityDigest: string };
type ScanRow = { batch: string; authority: string; real_set: string | null; external_set: string | null; payload: string | null; state: number };
// Pre-native scan authorities are JSON arrays. Keep the spool format in the durable
// admission even after the native child releases its separate spool row.
const nativeScanPrefix = 'native:';

function scanDigest(payload: string, real?: string | null, external?: string | null): string {
  return createHash('sha256').update(payload).update(real ?? '').update(external ?? '').digest('hex');
}

export function registerInputScan(db: Database, board: Board, scan: string, authority: string, ownerIdentity: string): void {
  ensureInputScans(db);
  db.run(`INSERT INTO workspace_input_scans (scan,batch,authority,owner_pid,owner_identity,state) VALUES (?,?,?,?,?,0)`,
    [scan, history(board).batch, nativeScanPrefix + authority, process.pid, ownerIdentity]);
}

export type OrphanedScan = {
  scan: string; owner_pid: number; owner_identity: string; state: number; goal_id: string | null; root_identity: string | null;
  legacy_spool: 0 | 1;
};

export function orphanedInputScans(db: Database, scan?: string, goalId?: string): OrphanedScan[] {
  if (!hasInputScans(db)) return [];
  return db.query<OrphanedScan, string[]>(`SELECT scan,owner_pid,owner_identity,state,history.goal_id,history.root_identity,
    substr(s.authority,1,1)='[' AS legacy_spool FROM workspace_input_scans s
    LEFT JOIN workspace_input_history history ON history.batch=s.batch WHERE state<2${scan === undefined ? '' : ' AND scan=?'}
    ${goalId === undefined ? '' : ' AND history.goal_id=?'}`)
    .all(...(scan === undefined ? [] : [scan]), ...(goalId === undefined ? [] : [goalId]));
}

function hasInputScans(db: Database): boolean {
  return !!db.query(`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_input_scans'`).get();
}

function loadScan(db: Database, scan: string): ScanRow | null {
  const row = db.query<ScanRow, [string]>(
    'SELECT batch,authority,real_set,external_set,payload,state FROM workspace_input_scans WHERE scan=?').get(scan);
  if (row?.authority.startsWith(nativeScanPrefix)) row.authority = row.authority.slice(nativeScanPrefix.length);
  return row;
}

export function prepareScannedInputs(db: Database, board: Board, scan: string, authority: string,
  input: { real?: RealInput; external?: ExternalInput; revision?: RevisionReference; realVersion?: RevisionReference;
    identities: Record<string, string | null> },
  signal: AbortSignal, batchComplete: () => void): string {
  const ref = history(board);
  const ws = board.workspace!;
  const { real, external, revision, realVersion } = input;
  if (real ? !external || !ws.baselineId || revision?.revision !== scan || external.revision !== scan ||
    realVersion?.revision !== realVersionId(ws.baselineId, real.revision) || external.realRevision !== real.revision ||
    real.previousRev !== ws.realRev || external.previousRev !== ws.head || real.writebackId || real.fragments ||
    external.writeback || external.recovery || external.cutover || Object.keys(external.identities).length :
    external || revision || realVersion) throw new Error('Invalid sampled input lineage.');
  const realDelta = real && encodeDeltas(real.files, signal);
  const externalDelta = external && (external.files === real?.files ? realDelta : encodeDeltas(external.files, signal));
  const identities = Object.entries(input.identities);
  const identityDigest = createHash('sha256');
  let payload = '';
  const guard = () => {
    signal.throwIfAborted();
    const row = loadScan(db, scan);
    if (!row || row.state !== 0 || row.authority !== authority || row.batch !== ref.batch) throw new Error('Lost input scan staging authority.');
  };
  boundedWrites(db, write => {
    write(() => db.run('UPDATE workspace_input_scans SET real_set=?,external_set=? WHERE scan=?',
      [realDelta?.id ?? null, externalDelta?.id ?? null, scan]));
    // Publish CAS claims before writing any set items. Another unfinished scan may use the same set.
    write.flush!();
    if (realDelta && externalDelta) {
      saveDeltas(db, realDelta, write, signal);
      if (realDelta.id !== externalDelta.id) saveDeltas(db, externalDelta, write, signal);
      const insert = db.query('INSERT INTO workspace_input_scan_paths VALUES (?,?,?,?,?)');
      for (const [i, { path }] of realDelta.files.entries()) {
        const encoded = encodePath(path);
        write(() => insert.run(ref.batch, encoded, ref.realCount + 1, scan, i), 1, Buffer.byteLength(encoded));
      }
    }
    const lookup = identityLookup(db, true);
    const insert = db.query('INSERT INTO workspace_input_scan_identities VALUES (?,?,?,?,?,?,?)');
    const sequence = ref.identitySequence + 1;
    for (const [i, [path, value]] of identities.entries()) {
      const encoded = encodePath(path);
      identityDigest.update(JSON.stringify([path, value])).update('\n');
      write(() => {
        const previous = lookup.get(ref.batch, encoded, ref.identitySequence);
        insert.run(ref.batch, encoded, sequence, scan, previous?.first_sequence ?? sequence, previous?.first_position ?? i, value);
      }, 1, Buffer.byteLength(encoded) + (value?.length ?? 0));
    }
    payload = JSON.stringify({ expected: ref, realRevision: real?.revision, realVersion, revision, identities: identities.length,
      identityDigest: identityDigest.digest('hex') } satisfies ScanPayload);
    write(() => db.run('UPDATE workspace_input_scans SET payload=?,state=1 WHERE scan=?', [payload, scan]));
  }, guard, batchComplete);
  return scanDigest(payload, realDelta?.id, externalDelta?.id);
}

export function confirmedScannedInputs(db: Database, scan: string, authority: string, digest: string): boolean {
  const row = hasInputScans(db) && loadScan(db, scan);
  return !!row && row.state === 2 && row.authority === authority && !!row.payload &&
    scanDigest(row.payload, row.real_set, row.external_set) === digest;
}

export function confirmScannedInputs(db: Database, board: Board, scan: string, authority: string, digest: string):
  { revision?: RevisionReference; realRevision?: RevisionReference; logicalRealRevision?: string } {
  requireTransaction(db);
  const ws = board.workspace!;
  const ref = boundHistory(db, board, 'active');
  const row = loadScan(db, scan);
  if (!row?.payload || row.state !== 1 || row.batch !== ref.batch || row.authority !== authority ||
      scanDigest(row.payload, row.real_set, row.external_set) !== digest) {
    throw new Error('The prepared input scan is missing or does not match the verified batch.');
  }
  const staged = decode<ScanPayload>(row.payload);
  if (staged.expected.batch !== ref.batch || staged.expected.realCount !== ref.realCount ||
      staged.expected.externalCount !== ref.externalCount || staged.expected.identitySequence !== ref.identitySequence) {
    throw new Error('The prepared input scan no longer extends the confirmed history.');
  }
  if (staged.revision || staged.realVersion || staged.realRevision || row.real_set || row.external_set) {
    if (!staged.revision || !staged.realVersion || !staged.realRevision || !row.real_set || !row.external_set ||
        !ws.baselineId || !ws.realRev || staged.revision.revision !== scan ||
        staged.realVersion.revision !== realVersionId(ws.baselineId, staged.realRevision)) {
      throw new Error('The prepared input scan has an incomplete version pair.');
    }
    const insert = db.query('INSERT INTO workspace_input_steps VALUES (?,?,?,?,?,?,0,?,NULL,NULL,?,0)');
    const real: RealInput = { previousRev: ws.realRev, revision: staged.realRevision, files: [] };
    const external: ExternalInput = { previousRev: ws.head!, revision: scan, realRevision: real.revision, files: [], identities: {} };
    insert.run(ref.batch, 'real', ++ref.realCount, real.revision, real.previousRev, row.real_set, JSON.stringify(real), null);
    insert.run(ref.batch, 'external', ++ref.externalCount, scan, external.previousRev, row.external_set, JSON.stringify(external), real.revision);
  }
  if (staged.identities) ref.identitySequence++;
  db.run('UPDATE workspace_input_history SET real_count=?,external_count=?,identity_sequence=? WHERE batch=?',
    [ref.realCount, ref.externalCount, ref.identitySequence, ref.batch]);
  db.run('UPDATE workspace_input_scans SET state=2 WHERE scan=?', [scan]);
  return { revision: staged.revision, realRevision: staged.realVersion, logicalRealRevision: staged.realRevision };
}

export function discardInputScan(db: Database, scan: string): void {
  if (!hasInputScans(db)) return;
  const row = loadScan(db, scan);
  if (!row || row.state === 2) return;
  const tx = db.transaction((remove: () => number) => remove()).immediate;
  if (!tx(() => db.run('UPDATE workspace_input_scans SET state=-1 WHERE scan=? AND state<2', [scan]).changes)) return;
  for (const [table, keys] of [
    ['workspace_input_scan_paths', 'batch,path,ordinal,scan,position'], ['workspace_input_scan_identities', 'batch,path,sequence,scan'],
  ]) {
    const remove = db.query(`DELETE FROM ${table} WHERE scan=? AND (${keys}) IN
      (SELECT ${keys} FROM ${table} WHERE scan=? LIMIT ?)`);
    while (tx(() => remove.run(scan, scan, stagingChunk).changes) === stagingChunk) { /* bounded cleanup */ }
  }
  // Finished immutable CAS sets may be shared. Remove only incomplete sets no producer can still finish.
  for (const set of new Set([row.real_set, row.external_set])) if (set !== null) {
    const unclaimed = `NOT EXISTS (SELECT 1 FROM workspace_input_scans WHERE state IN (0,1) AND (real_set=? OR external_set=?))`;
    const remove = db.query(`DELETE FROM workspace_input_delta_items WHERE set_id=? AND ${unclaimed} AND
      EXISTS (SELECT 1 FROM workspace_input_delta_sets WHERE set_id=? AND complete=0) AND position IN
      (SELECT position FROM workspace_input_delta_items WHERE set_id=? LIMIT ?)`);
    while (tx(() => remove.run(set, set, set, set, set, stagingChunk).changes) === stagingChunk) { /* bounded cleanup */ }
    tx(() => db.run(`DELETE FROM workspace_input_delta_sets WHERE set_id=? AND complete=0 AND ${unclaimed} AND
      NOT EXISTS (SELECT 1 FROM workspace_input_delta_items WHERE set_id=?)`, [set, set, set, set]).changes);
  }
  tx(() => db.run('DELETE FROM workspace_input_scans WHERE scan=? AND state=-1', [scan]).changes);
}

function realRange(db: Database, board: Board, after: number, through: number, externalOnly: boolean): RealInput[] {
  const ref = boundHistory(db, board);
  if (!Number.isSafeInteger(after) || !Number.isSafeInteger(through) || after < 0 || through < after || through > ref.realCount) {
    throw new Error(`Invalid real input range (${after},${through}] in batch ${ref.batch}.`);
  }
  if (through === after) return [];
  const range = "FROM workspace_input_steps WHERE batch=? AND chain='real' AND ordinal>? AND ordinal<=?";
  // A filtered-out writeback must not conceal a gap in the confirmed range.
  const incomplete = () => new Error(`Incomplete real input range (${after},${through}] in batch ${ref.batch}.`);
  if (externalOnly && db.query<{ n: number }, [string, number, number]>(`SELECT count(*) AS n ${range}`)
    .get(ref.batch, after, through)!.n !== through - after) throw incomplete();
  const rows = db.query<StepRow, [string, number, number]>(`SELECT * ${range}${externalOnly ? " AND (writeback_id IS NULL OR writeback_id='')" : ''}
    ORDER BY ordinal`).iterate(ref.batch, after, through);
  const result: RealInput[] = [];
  for (const row of rows) result.push(readInput<RealInput>(db, ref.batch, 'real', row));
  if (!externalOnly && result.length !== through - after) throw incomplete();
  return result;
}

export function realInputs(db: Database, board: Board, after = 0, through = realInputCount(board)): RealInput[] {
  return realRange(db, board, after, through, false);
}

/** Retrieve selected historical steps in the chain's original order, without reading unrelated deltas. */
export function realInputsAtRevisions(db: Database, board: Board, revisions: ReadonlySet<string>): RealInput[] {
  const { batch, realCount } = boundHistory(db, board);
  if (!revisions.size) return [];
  const find = db.query<StepRow, [string, string, number]>(`SELECT * FROM workspace_input_steps
    WHERE batch=? AND chain='real' AND revision=? AND ordinal BETWEEN 1 AND ?`);
  const rows: StepRow[] = [];
  for (const revision of revisions) {
    const row = find.get(batch, revision, realCount);
    if (!row) throw new Error(`Missing real input revision ${revision} in batch ${batch}.`);
    rows.push(row);
  }
  return rows.sort((a, b) => a.ordinal - b.ordinal).map(row => readInput<RealInput>(db, batch, 'real', row));
}

export function externalRealInputs(db: Database, board: Board, after = 0, through = realInputCount(board)): RealInput[] {
  return realRange(db, board, after, through, true);
}

export function externalRealInputPathPage(db: Database, board: Board, after: { ordinal: number; position: number }, through: number,
  limit: number): { ordinal: number; position: number; path: string }[] {
  const { batch, realCount } = boundHistory(db, board);
  if (!Number.isSafeInteger(through) || through < after.ordinal || through > realCount || !Number.isSafeInteger(limit) || limit < 1 || limit > 256) {
    throw new Error('Invalid external real path page.');
  }
  return db.query<{ ordinal: number; position: number; path: string }, [number, number, string, number, number, number]>(`
    SELECT step.ordinal,item.position,item.path FROM workspace_input_steps AS step
    JOIN workspace_input_delta_sets AS delta ON delta.set_id=step.set_id AND delta.complete=1 AND delta.encoding=${deltaEncoding}
    JOIN workspace_input_delta_items AS item ON item.set_id=delta.set_id AND item.position>CASE WHEN step.ordinal=? THEN ? ELSE -1 END
    WHERE step.batch=? AND step.chain='real' AND (step.writeback_id IS NULL OR step.writeback_id='') AND step.ordinal BETWEEN ? AND ?
    ORDER BY step.ordinal,item.position LIMIT ?
  `).all(after.ordinal, after.position, batch, after.ordinal, through, limit).map(row => ({ ...row, path: decode<string>(row.path) }));
}

export function externalInputs(db: Database, board: Board): ExternalInput[] {
  const ref = boundHistory(db, board);
  const rows = db.query<StepRow, [string, number]>(`SELECT * FROM workspace_input_steps
    WHERE batch=? AND chain='external' AND ordinal<=? ORDER BY ordinal`).all(ref.batch, ref.externalCount);
  if (rows.length !== ref.externalCount) throw new Error(`Incomplete external input chain in batch ${ref.batch}.`);
  return rows.map(row => readInput<ExternalInput>(db, ref.batch, 'external', row));
}

function externalLookup(db: Database, board: Board, field: 'previous_rev' | 'revision' | 'recovery_id', key: string): ExternalInput | undefined {
  const ref = boundHistory(db, board);
  const row = db.query<StepRow, [string, string, number]>(`SELECT * FROM workspace_input_steps
    WHERE batch=? AND chain='external' AND ${field}=? AND ordinal<=? ORDER BY ordinal LIMIT 1`).get(ref.batch, key, ref.externalCount);
  return row ? readInput<ExternalInput>(db, ref.batch, 'external', row) : undefined;
}

export function externalInputAfter(db: Database, board: Board, previousRev: string): ExternalInput | undefined {
  return externalLookup(db, board, 'previous_rev', previousRev);
}

export function externalInputAt(db: Database, board: Board, revision: string): ExternalInput | undefined {
  return externalLookup(db, board, 'revision', revision);
}

export function externalInputForRecovery(db: Database, board: Board, batchId: string): ExternalInput | undefined {
  return externalLookup(db, board, 'recovery_id', batchId);
}

export function externalInputsForRealRevision(db: Database, board: Board, realRevision: string): ExternalInput[] {
  const ref = boundHistory(db, board);
  return db.query<StepRow, [string, string, number]>(`SELECT * FROM workspace_input_steps
    WHERE batch=? AND chain='external' AND real_revision=? AND ordinal<=? ORDER BY ordinal`)
    .all(ref.batch, realRevision, ref.externalCount).map(row => readInput<ExternalInput>(db, ref.batch, 'external', row));
}

export function hasExternalCutover(db: Database, board: Board): boolean {
  const ref = boundHistory(db, board);
  return !!db.query(`SELECT 1 FROM workspace_input_steps WHERE batch=? AND chain='external' AND ordinal<=? AND cutover=1 LIMIT 1`)
    .get(ref.batch, ref.externalCount);
}

export function externalInputsForFragment(db: Database, board: Board, fragmentId: string): ExternalInput[] {
  const ref = boundHistory(db, board);
  return db.query<StepRow, [string, string, number]>(`SELECT step.* FROM (
    SELECT DISTINCT batch,chain,ordinal FROM workspace_input_sources WHERE batch=? AND chain='external' AND fragment=? AND ordinal<=?
  ) AS source JOIN workspace_input_steps AS step USING(batch,chain,ordinal) ORDER BY step.ordinal`)
    .all(ref.batch, fragmentId, ref.externalCount).map(row => readInput<ExternalInput>(db, ref.batch, 'external', row));
}

function realWritebacks<T extends { ordinal: number }>(db: Database, batch: string, through: number, batchIds: Iterable<string>, fields: 'ordinal, revision' | '*'): T[] {
  const query = db.query<T, [string, string, number]>(`SELECT ${fields} FROM workspace_input_steps
    WHERE batch=? AND chain='real' AND writeback_id=? AND ordinal<=? ORDER BY ordinal`);
  const rows: T[] = [];
  for (const id of new Set(batchIds)) for (const row of query.iterate(batch, id, through)) rows.push(row);
  return rows.sort((a, b) => a.ordinal - b.ordinal);
}

export function realInputsForWritebacks(db: Database, board: Board, batchIds: Iterable<string>): RealInput[] {
  const ref = boundHistory(db, board);
  return realWritebacks<StepRow>(db, ref.batch, ref.realCount, batchIds, '*').map(row => readInput<RealInput>(db, ref.batch, 'real', row));
}

export function realRevisionsForWritebacks(db: Database, board: Board, batchIds: Iterable<string>): string[] {
  const ref = boundHistory(db, board);
  return realWritebacks<{ ordinal: number; revision: string }>(db, ref.batch, ref.realCount, batchIds, 'ordinal, revision').map(row => row.revision);
}

export function realPathChanges(db: Database, board: Board, paths: Iterable<string>): Map<string, FileDelta> {
  const ref = boundHistory(db, board);
  const staged = hasInputScans(db) ? `UNION ALL SELECT path.batch,path.ordinal,path.position
    FROM workspace_input_scan_paths AS path JOIN workspace_input_scans AS scan USING(scan)
    WHERE path.batch=?1 AND path.path=?2 AND path.ordinal<=?3 AND scan.state=2` : '';
  const query = db.query<{ payload: string | null }, [string, string, number]>(`SELECT item.payload FROM (
    SELECT batch,ordinal,position FROM workspace_input_paths WHERE batch=?1 AND path=?2 AND ordinal<=?3
    ${staged}
    ORDER BY ordinal DESC,position DESC LIMIT 1
  ) AS latest_path LEFT JOIN workspace_input_steps AS step
    ON step.batch=latest_path.batch AND step.chain='real' AND step.ordinal=latest_path.ordinal
    LEFT JOIN workspace_input_delta_sets AS delta ON delta.set_id=step.set_id AND delta.complete=1 AND delta.encoding=${deltaEncoding}
    LEFT JOIN workspace_input_delta_items AS item ON item.set_id=delta.set_id AND item.position=latest_path.position`);
  const result = new Map<string, FileDelta>();
  for (const path of paths) {
    if (result.has(path)) continue;
    const row = query.get(ref.batch, encodePath(path), ref.realCount);
    if (!row) continue;
    const file = row.payload === null ? undefined : decode<FileDelta>(row.payload);
    if (file?.path !== path) throw new Error(`Invalid real path ${path} in input batch ${ref.batch}.`);
    result.set(path, file);
  }
  return result;
}

type IdentityLookup = { identity: string | null; first_sequence: number; first_position: number };

function identityLookup(db: Database, withScans: boolean) {
  const scanned = withScans ? `UNION ALL SELECT item.identity,item.first_sequence,item.first_position,item.sequence
    FROM workspace_input_scan_identities AS item JOIN workspace_input_scans AS scan USING(scan)
    WHERE item.batch=?1 AND item.path=?2 AND item.sequence<=?3 AND scan.state=2` : '';
  return db.query<IdentityLookup, [string, string, number]>(`SELECT identity,first_sequence,first_position,sequence
    FROM workspace_input_identities WHERE batch=?1 AND path=?2 AND sequence<=?3 ${scanned} ORDER BY sequence DESC LIMIT 1`);
}

function recordIdentities(db: Database, board: Board, changes: Readonly<Record<string, string | null>>, stage: boolean): void {
  if (!stage) requireTransaction(db);
  const ref = boundHistory(db, board, stage ? 'staging' : 'active');
  const access = stage ? 'preparing' : 'active';
  const entries = Object.entries(changes);
  if (!entries.length) return;
  const next = ref.identitySequence + 1;
  const find = identityLookup(db, !stage && hasInputScans(db));
  const close = db.query(`UPDATE workspace_input_identities SET closed_at=? WHERE batch=? AND path=? AND closed_at IS NULL`);
  const insert = db.query('INSERT INTO workspace_input_identities VALUES (?,?,?,?,NULL,?,?,?)');
  const persist = (write: Write) => {
    // Each path can close a previous row and insert its successor.
    const size = stagingChunk / 2;
    for (let from = 0; from < entries.length; from += size) {
      const to = Math.min(entries.length, from + size);
      write(() => {
        boundHistory(db, board, access);
        for (let i = from; i < to; i++) {
          const [path, identity] = entries[i];
          // A case-only rename can leave a tombstone and a live spelling at the same platform key.
          const raw = encodePath(path);
          const previous = find.get(ref.batch, raw, ref.identitySequence);
          if (previous) close.run(next, ref.batch, raw);
          insert.run(ref.batch, raw, encodePath(pathKey(path)), next, previous?.first_sequence ?? next, previous?.first_position ?? i, identity);
        }
      }, (to - from) * 2);
    }
    write(() => {
      boundHistory(db, board, access);
      db.run('UPDATE workspace_input_history SET identity_sequence=?,staging=? WHERE batch=?',
        [next, stage ? batchState.staging : batchState.active, ref.batch]);
    });
  };
  if (stage) stageWrites(db, board, persist);
  else persist(run => run());
  ref.identitySequence = next;
}

export function updateRealIdentities(db: Database, board: Board, changes: Readonly<Record<string, string | null>>): void {
  recordIdentities(db, board, changes, false);
}

export function stageRealIdentities(db: Database, board: Board, changes: Readonly<Record<string, string | null>>): void {
  recordIdentities(db, board, changes, true);
}

/** The confirmed identity journal includes both newer and retired raw bindings. */
export function inputIdentitiesDisjoint(db: Database, board: Board, batch: string, after: number,
  disjoint: (path: string, identity: string | null, previous: string | null) => boolean, signal: AbortSignal): boolean {
  const ref = boundHistory(db, board);
  if (ref.batch !== batch || after < 0 || after > ref.identitySequence) return false;
  if (after === ref.identitySequence) return true;
  const withScans = hasInputScans(db);
  const scanned = withScans ? `UNION ALL SELECT item.path,item.identity,item.sequence
    FROM workspace_input_scan_identities AS item JOIN workspace_input_scans AS scan USING(scan)
    WHERE item.batch=?1 AND item.sequence>?2 AND item.sequence<=?3 AND scan.state=2` : '';
  const rows = db.query<IdentityRow & { sequence: number }, [string, number, number]>(`SELECT path,identity,sequence
    FROM workspace_input_identities WHERE batch=?1 AND sequence>?2 AND sequence<=?3 ${scanned} ORDER BY sequence`);
  const prior = identityLookup(db, withScans);
  let sequence = after;
  for (const row of rows.iterate(batch, after, ref.identitySequence)) {
    signal.throwIfAborted();
    if (row.sequence > sequence + 1 ||
        !disjoint(decode<string>(row.path), row.identity, prior.get(batch, row.path, row.sequence - 1)?.identity ?? null)) return false;
    sequence = row.sequence;
  }
  return sequence === ref.identitySequence;
}

export function realIdentities(db: Database, board: Board, paths?: Iterable<string>): Record<string, string | null> {
  const ref = boundHistory(db, board);
  const result: Record<string, string | null> = Object.create(null);
  const withScans = hasInputScans(db);
  if (paths !== undefined) {
    const query = identityLookup(db, withScans);
    for (const path of paths) {
      if (Object.hasOwn(result, path)) continue;
      const row = query.get(ref.batch, encodePath(path), ref.identitySequence);
      if (row) result[path] = row.identity;
    }
  } else if (withScans) {
    const sql = `WITH available AS (
      SELECT path,identity,sequence,first_sequence,first_position FROM workspace_input_identities
      WHERE batch=?1 AND sequence<=?2 AND (closed_at IS NULL OR closed_at>?2)
      UNION ALL SELECT item.path,item.identity,item.sequence,item.first_sequence,item.first_position
      FROM workspace_input_scan_identities AS item JOIN workspace_input_scans AS scan USING(scan)
      WHERE item.batch=?1 AND item.sequence<=?2 AND scan.state=2
    ), latest AS (
      SELECT *,row_number() OVER (PARTITION BY path ORDER BY sequence DESC) AS rank FROM available
    ) SELECT path,identity FROM latest WHERE rank=1 ORDER BY first_sequence,first_position`;
    for (const row of db.query<IdentityRow, [string, number]>(sql).iterate(ref.batch, ref.identitySequence)) {
      result[decode<string>(row.path)] = row.identity;
    }
  } else {
    const latest = db.query('SELECT 1 FROM workspace_input_history WHERE batch=? AND identity_sequence=? AND staging=?')
      .get(ref.batch, ref.identitySequence, batchState.active);
    const sql = `SELECT path,identity FROM workspace_input_identities WHERE batch=? AND ${latest ? 'closed_at IS NULL'
      : 'sequence<=? AND (closed_at IS NULL OR closed_at>?)'} ORDER BY first_sequence,first_position`;
    const params = latest ? [ref.batch] : [ref.batch, ref.identitySequence, ref.identitySequence];
    for (const row of db.query<IdentityRow, (string | number)[]>(sql).iterate(...params)) result[decode<string>(row.path)] = row.identity;
  }
  return result;
}

export function realPathsForIdentity(db: Database, board: Board, identity: string): string[] {
  const ref = boundHistory(db, board);
  const withScans = hasInputScans(db);
  const scanned = withScans ? `UNION SELECT item.path FROM workspace_input_scan_identities AS item JOIN workspace_input_scans AS scan USING(scan)
    WHERE item.batch=?1 AND item.identity=?2 AND item.sequence<=?3 AND scan.state=2` : '';
  const rows = db.query<{ path: string }, [string, string, number]>(`SELECT path FROM workspace_input_identities
    WHERE batch=?1 AND identity=?2 AND sequence<=?3 AND (closed_at IS NULL OR closed_at>?3) ${scanned} ORDER BY path`)
    .all(ref.batch, identity, ref.identitySequence);
  const current = withScans ? identityLookup(db, true) : undefined;
  return rows.filter(({ path }) => !current || current.get(ref.batch, path, ref.identitySequence)?.identity === identity)
    .map(({ path }) => decode<string>(path));
}

export function visitInputHistoryObjects(db: Database, board: Board, visit: (object: string, size: number) => void): void {
  const ref = boundHistory(db, board, 'active');
  const seen = new Set<string>();
  const mark = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    visitDeltas(db, id, ({ before, after, path }) => {
      for (const entry of [before, after]) if (entry?.object != null) {
        if (!/^[a-f0-9]{64}$/.test(entry.object)) throw new Error(`Invalid object reference at ${path} in input batch ${ref.batch}.`);
        visit(entry.object, entry.size);
      }
    });
  };
  for (const chain of ['real', 'external'] as const) {
    const count = chain === 'real' ? ref.realCount : ref.externalCount;
    const rows = db.query<SourceRef & { set_id: string }, [string, Chain, number]>(`SELECT ordinal,revision,set_id,source_count
      FROM workspace_input_steps WHERE batch=? AND chain=? AND ordinal<=? ORDER BY ordinal`);
    let next = 1;
    for (const row of rows.iterate(ref.batch, chain, count)) {
      if (row.ordinal !== next++) throw new Error(`Missing ${chain} input ordinal in batch ${ref.batch}.`);
      mark(row.set_id);
      for (const source of inputSources(db, ref.batch, chain, row)) if (source.set_id !== null) mark(source.set_id);
    }
    if (next !== count + 1) throw new Error(`Incomplete ${chain} input chain in batch ${ref.batch}.`);
  }
}
