import type { Database } from 'bun:sqlite';
import { open } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { EditSession, EditStore, editInspect } from '@oh-my-pi/pi-natives';
import { buildPathTree, splitPathAndSel, walkPathTree } from '@oh-my-pi/pi-utils';
import type { AgentToolResult } from '@oh-my-pi/pi-agent-core';
import type { EditMode } from '@oh-my-pi/pi-coding-agent/tools/details/edit';
import type { ReadToolDetails } from '@oh-my-pi/pi-coding-agent/tools/details/read';
import type { GrepToolDetails } from '@oh-my-pi/pi-coding-agent/tools/details/grep';
import { directoryMode } from '../baseline/baseline-files.ts';
import { checkPath, isControl } from '../baseline/baseline-git.ts';
import { ContributionError, fragmentHistory, getCall, ledger, readLedger, unfinished, type LedgerTransaction } from './checkpoints.ts';
import { contributionObjects, describeDelta, pathKey as key, relatedPaths,
  type FileDelta, type Fragment, type Span, type Tree } from '../collaboration/contribution-replay.ts';
import { currentSyncConflicts, installedPathInputs } from '../collaboration/sync.ts';
import { revisionChanges } from './branch-state.ts';
import { mainlineSteps } from '../publication/external-input.ts';
import { externalLineage } from '../publication/external-lineage.ts';
import { incomingFileContributors, mergeTrees, type MergeConflict } from '../collaboration/merge.ts';
import type { Assignment } from '../planning/model.ts';
import { requireActiveAttempt } from '../planning/plan.ts';
import { readContentAsync, writeContent } from '../storage/content-objects.ts';
import { externalInputAt } from '../storage/input-history.ts';
import { workspaceBackend, WorkspaceError, type Workspace, type WorkspaceFileObservation } from './workspace.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

const maxProofBytes = 2 * 1024 * 1024;
const inspectBatch = 256;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
type File = WorkspaceFileObservation;
type ObservationWorkspace = Pick<Workspace, 'status' | 'inspect'>;
type ExecutionWindow = { callId: string; sid: string };
type Scope = { goal: string; attempt: string; group: string; epoch: number; generation: number; root: string; cwd: string;
  observer: string; window?: ExecutionWindow };
type ScopeValues = [goal: string, group: string, epoch: number, generation: number, root: string, attempt: string];
type Binding = Pick<File, 'fileId' | 'basename'>;
type ViewStamp = { instance: string; seq: number; writers: number };
type Range = [startLine: number, endLine: number]; // inclusive, as returned by OMP

type Evidence = { path: string; parents: Binding[]; call: string; head?: string; mainline?: string; realThrough?: string; target?: string } & (
  { file: File; strength: 'full' | 'range' | 'search'; ranges: Range[]; object?: string } |
  { file: null; strength: 'missing' }
);
type PresentEvidence = Evidence & { file: File; strength: 'full' | 'range' | 'search' };
export type ReadObservation = {
  scope: Scope;
  call: string;
  name: string;
  before: ViewStamp;
  opaqueWriter: boolean;
  head?: string;
  mainline?: string;
  realThrough?: string;
  target?: string;
  paths: string[];
  files: Map<string, File | null>;
  selected: boolean;
};

class ObservationError extends Error {
  constructor(readonly code: string, message: string,
    readonly evidence?: { observed?: Evidence; current: File | null; conflicts?: MergeConflict[] }) {
    super(`${code}: ${message}`);
  }
}

const parent = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : undefined;
const boundTo = (a: Binding, b: Binding) => a.fileId === b.fileId && a.basename === b.basename;
const fileVersion = (a: File, b: File) => boundTo(a, b) && a.revision === b.revision && a.size === b.size && a.mode === b.mode;
const values = (scope: Scope): ScopeValues => [scope.goal, scope.group, scope.epoch, scope.generation, scope.root, scope.observer];

function ancestors(files: Map<string, File | null>, path: string) {
  const result: Binding[] = [];
  for (let dir = parent(path); dir; dir = parent(dir)) {
    const file = files.get(dir);
    if (!file) break;
    result.push({ fileId: file.fileId, basename: file.basename });
  }
  return result;
}

function sameAncestors(a: Binding[], b: Binding[]) {
  return a.length === b.length && a.every((entry, i) => boundTo(entry, b[i]!));
}

function scoped(store: WorkspaceStore, attempt: Assignment, window?: ExecutionWindow) {
  const board = store.view();
  if (board.workspace?.recovery || board.delivery?.state === 'pending') {
    throw new ObservationError('STALE_WORKSPACE', 'This run cannot record new observations during recovery or delivery.');
  }
  const bound = requireActiveAttempt(board, attempt, attempt.sid ?? '');
  if (!board.workspace || !bound.cwd || !bound.rootIdentity || bound.generation === undefined) {
    throw new ObservationError('STALE_WORKSPACE', 'Read evidence requires a bound workspace attempt.');
  }
  // A different model session cannot reuse the expert's reads or another child's.
  const observer = window && window.sid !== bound.sid ? `${bound.attemptId}/${window.sid}` : bound.attemptId;
  return { goal: board.workspace.goalId, attempt: bound.attemptId, group: bound.group, epoch: bound.runEpoch,
    generation: bound.generation, root: bound.rootIdentity, cwd: bound.cwd, observer, window } satisfies Scope;
}

function schema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_read_observations (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, epoch INTEGER NOT NULL, generation INTEGER NOT NULL,
    root_id TEXT NOT NULL, attempt_id TEXT NOT NULL, call_id TEXT NOT NULL, path_key TEXT NOT NULL,
    seq INTEGER NOT NULL, payload TEXT NOT NULL,
    UNIQUE(goal_id,group_id,epoch,generation,root_id,attempt_id,call_id,path_key)
  ); CREATE INDEX IF NOT EXISTS workspace_read_observation_latest ON workspace_read_observations(
    goal_id,group_id,epoch,generation,root_id,attempt_id,path_key,seq DESC
  );`);
}

const scopedRows = `goal_id=? AND group_id=? AND epoch=? AND generation=? AND root_id=? AND attempt_id=?`;

function pathIn(cwd: string, path: string) {
  if (path.includes('://') || /^[A-Za-z]:(?![\\/])/.test(path) || /^[\\/]{2}/.test(path)) return;
  const local = relative(cwd, resolve(cwd, path));
  if (!local || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) return;
  const portable = local.replaceAll(sep, '/');
  try { checkPath(portable); } catch { return; }
  return isControl(portable) ? undefined : portable;
}

function metadataPaths(paths: readonly string[]) {
  const all = new Set(paths.filter(path => path !== '.'));
  for (const path of all) {
    const dir = parent(path);
    if (dir) all.add(dir);
  }
  return [...all];
}

async function metadata(workspace: ObservationWorkspace, scope: Scope, paths: readonly string[]) {
  const result = new Map<string, File | null>();
  for (let i = 0; i < paths.length; i += inspectBatch) {
    const batch = paths.slice(i, i + inspectBatch);
    const rows = await workspace.inspect(scope.group, batch);
    for (const [index, path] of batch.entries()) result.set(path, rows[index]!);
  }
  return result;
}

async function stamp(workspace: ObservationWorkspace, scope: Scope): Promise<ViewStamp> {
  const status = await workspace.status();
  const live = status.views[scope.group];
  if (status.backend !== workspaceBackend || status.epoch !== scope.epoch || !live || live.generation !== scope.generation ||
      live.rootIdentity !== scope.root || live.cwd !== scope.cwd) {
    throw new ObservationError('STALE_WORKSPACE', 'The provider no longer owns the observed workspace view.');
  }
  if (live.ioFault) throw new WorkspaceError('WORKSPACE_IO_FAULT', 'Workspace I/O is not verified; observation evidence cannot be used.');
  return { instance: status.instance, seq: live.seq, writers: live.writableHandles };
}

function opaqueWriter(tx: LedgerTransaction, scope: Scope) {
  return unfinished(tx).some(call => !call.paths && (call.phase !== 'terminal' || call.terminalSeq === undefined) &&
    !(call.attempt.attemptId === scope.attempt && call.callId === scope.window?.callId));
}

function requireReadWindow(observation: ReadObservation, active: boolean) {
  if (observation.opaqueWriter || active) {
    throw new ObservationError('UNSTABLE_READ', 'A branch-wide command is still in its write window; read again after it settles.');
  }
}

export async function beginReadObservation(store: WorkspaceStore, workspace: ObservationWorkspace, attempt: Assignment,
  call: string, name: string, input: Record<string, unknown>, paths: string[] | null, window?: ExecutionWindow): Promise<ReadObservation> {
  const scope = scoped(store, attempt, window);
  const { active, head, mainline, realThrough, target } = ledger(store, scope.group, tx => ({
    active: opaqueWriter(tx, scope), head: tx.group.head, mainline: tx.group.syncedRev, realThrough: tx.state.realThrough,
    target: tx.board.workspace!.head,
  }));
  const before = await stamp(workspace, scope);
  const requested = metadataPaths(paths ?? []);
  const files = active || before.writers ? new Map<string, File | null>() : await metadata(workspace, scope, requested);
  const selected = paths?.length === 1 && typeof input.path === 'string' && ![undefined, 'raw'].includes(splitPathAndSel(input.path).sel);
  return { scope, before, opaqueWriter: active, head, mainline, realThrough, target, call, name, paths: paths ?? [], files, selected };
}

function stable(before: ViewStamp, after: ViewStamp) {
  if (before.instance !== after.instance || before.seq !== after.seq || before.writers || after.writers) {
    throw new ObservationError('UNSTABLE_READ', 'The native result crossed a workspace mutation or writable handle; read again.');
  }
}

function rendered(text: string, body: readonly string[]) {
  return body.some(block => block === text || block.startsWith(`${text}\n`) || block.endsWith(`\n${text}`) || block.includes(`\n${text}\n`));
}

function displayRows(details: ReadToolDetails, body: readonly string[]) {
  const display = details.displayContent;
  if (!display || details.truncation?.firstLineExceedsLimit || details.meta?.truncation?.partialLine) return;
  const text = display.text.endsWith('\n') && details.raw ? display.text.slice(0, -1) : display.text;
  const lines = text.split('\n');
  const numbers = display.lineNumbers ?? lines.map((_, index) => display.startLine + index);
  if (lines.length !== numbers.length || !numbers.length) return;
  // TUI metadata can retain rows that the model output has spilled or shaped away.
  const visible = details.rowPrefixes
    ? [':', '|'].some(prefix => rendered(lines.map((line, index) => numbers[index] === null ? line : `${numbers[index]}${prefix}${line}`).join('\n'), body))
    : rendered(text, body);
  if (!visible) return;
  const cuts = details.meta?.limits?.columnTruncated;
  if (cuts && !cuts.lines) return;
  const ranges: Range[] = [];
  for (const [index, line] of numbers.entries()) {
    if (line === null || !Number.isSafeInteger(line) || line < 1 || (cuts?.lines && line >= cuts.lines.first && line <= cuts.lines.last) ||
        (details.truncation?.lastLinePartial && index === numbers.length - 1)) continue;
    const last = ranges.at(-1);
    if (last && last[1] + 1 === line) last[1] = line;
    else ranges.push([line, line]);
  }
  return { ranges, text };
}

async function bytesAt(path: string, size: number) {
  const fd = await open(path, 'r');
  try {
    const bytes = Buffer.allocUnsafe(size);
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await fd.read(bytes, offset, size - offset, offset);
      if (!bytesRead) throw new ObservationError('UNSTABLE_READ', 'The file became shorter while retaining its observed version.');
      offset += bytesRead;
    }
    return bytes;
  } finally { await fd.close(); }
}

function decode(bytes: Buffer) {
  if (bytes.includes(0)) return;
  try { return utf8.decode(bytes); } catch { return; }
}

function readParts(result: AgentToolResult): ReadToolDetails[] {
  const details = result.details as ReadToolDetails | undefined;
  if (!details) return [];
  if (!details.displayReadTargets) return [details];
  // OMP 19.8.14 keeps composite parts off the serialized details. Only use
  // those parts when their own rows are still present in the combined output.
  type List = { entries: ({ part: { result: AgentToolResult } } | { list: List } | { error: string })[] };
  const symbol = Object.getOwnPropertySymbols(details).find(symbol => symbol.description === 'read.list');
  if (!symbol) return [];
  const lists = [(details as Record<symbol, List>)[symbol]!];
  const parts: ReadToolDetails[] = [];
  while (lists.length) for (const entry of lists.pop()!.entries) {
    if ('list' in entry) lists.push(entry.list);
    else if ('part' in entry && !entry.part.result.isError && entry.part.result.details) parts.push(entry.part.result.details);
  }
  return parts;
}

async function directEvidence(store: WorkspaceStore, observation: ReadObservation, result: AgentToolResult,
  current: Map<string, File | null>, body: readonly string[]) {
  const rows: Evidence[] = [];
  const { scope, paths, files } = observation;
  const root = store.view().workspace!.root;
  const parts = readParts(result);
  for (const details of parts) {
    const source = details.meta?.source;
    const target = details.resolvedPath ?? (source?.type === 'path' ? source.value : undefined) ?? details.readTarget?.path;
    const actual = target && pathIn(scope.cwd, target);
    const path = actual && paths.find(path => key(path) === key(actual));
    if (!path || details.suffixResolution || details.isDirectory || details.kind === 'url') continue;
    const file = files.get(path);
    const after = current.get(path);
    const parents = ancestors(files, path);
    if (!file || !after || !fileVersion(file, after) || file.mode === directoryMode ||
        !sameAncestors(parents, ancestors(current, path)) ||
        (details.fileSize !== undefined && details.fileSize !== file.size)) continue;
    const display = displayRows(details, body);
    const ranges = display?.ranges ?? [];
    const sel = details.readTarget?.sel;
    const selected = observation.selected || (sel !== undefined && sel !== 'raw');
    const allLines = display && ranges.length === 1 && ranges[0]![0] === 1 && ranges[0]![1] === details.totalLines;
    const empty = file.size === 0 && body.some(block => block.includes('The file is empty.'));
    if (!selected && !details.summary && !details.truncation?.truncated && !details.meta?.truncation &&
        (allLines || empty) && file.size <= maxProofBytes) {
      const bytes = await bytesAt(join(scope.cwd, path), file.size);
      const text = decode(bytes)?.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\n$/, '');
      const shown = display?.text.replace(/\r\n/g, '\n').replace(/\r$/, '') ?? '';
      if (text === shown) {
        rows.push({ path, file, parents, call: observation.call, strength: 'full', ranges, object: writeContent(root, bytes) });
        continue;
      }
    }
    if (ranges.length) rows.push({ path, file, parents, call: observation.call, strength: 'range', ranges });
  }
  return rows;
}

function searchPaths(name: string, details: GrepToolDetails | undefined, cwd: string, body: readonly string[]) {
  if (!details?.files?.length || details.error) return [];
  // `files` is the list before the byte cap. Resolve only complete paths
  // actually present in the native model-facing body, never a hidden hit.
  const text = body[0]!;
  const limit = details.truncation;
  const lines = text.split('\n', limit?.truncated ? limit.outputLines : undefined);
  if (limit?.truncated && (limit.lastLinePartial || limit.firstLineExceedsLimit)) lines.pop();
  const files = new Set<string>();
  if (name === 'glob' || name === 'find') {
    const tree = buildPathTree(details.files.map(path => ({ path, isDir: path.endsWith('/') })));
    let i = 0;
    for (const event of walkPathTree(tree)) {
      const expected = event.kind === 'file' ? event.name : `${'#'.repeat(event.depth + 1)} ${event.name}/`;
      if (lines[i++] !== expected) break;
      if (event.kind === 'file') files.add(event.key);
    }
  } else {
    const candidates = new Set(details.files.map(path => path.replaceAll('\\', '/')));
    const dirs: string[] = [];
    let section: string | undefined;
    let headers = false;
    for (const line of lines) {
      const header = /^(#+) (.+)$/.exec(line);
      if (header) {
        headers = true;
        const depth = header[1]!.length - 1;
        const heading = header[2]!;
        dirs.length = Math.min(depth, dirs.length);
        section = undefined;
        if (depth !== dirs.length) continue;
        if (heading.endsWith('/')) dirs.push(heading.slice(0, -1));
        else {
          const label = [...dirs, heading].join('/');
          const untagged = label.replace(/#[0-9a-f]{4}$/i, '');
          const raw = candidates.has(label);
          const tagged = untagged !== label && candidates.has(untagged);
          if (raw !== tagged) section = raw ? label : untagged;
        }
      } else if (/^\*\d+[:|]/.test(line)) {
        if (section) files.add(section);
        else if (!headers && details.files.length === 1) files.add(details.files[0]!);
      }
    }
  }
  return [...new Set([...files].flatMap(path => pathIn(cwd, path) ?? []))];
}

export async function recordReadObservation(store: WorkspaceStore, workspace: ObservationWorkspace, attempt: Assignment,
  observation: ReadObservation, result?: AgentToolResult): Promise<void> {
  const scope = scoped(store, attempt, observation.scope.window);
  if (JSON.stringify(values(observation.scope)) !== JSON.stringify(values(scope)) || observation.scope.cwd !== scope.cwd) {
    throw new ObservationError('STALE_WORKSPACE', 'The read attempt no longer owns its observed view.');
  }
  requireReadWindow(observation, ledger(store, scope.group, tx => opaqueWriter(tx, scope)));
  const missing = !result || result.isError;
  let paths = observation.paths;
  if (missing && (observation.name !== 'read' || paths.length !== 1 || observation.files.get(paths[0]!) !== null)) return;
  const body = result?.content.flatMap(block => block.type === 'text' ? [block.text] : []) ?? [];
  if (!missing && !body.length) return;
  if (observation.name !== 'read') {
    if (!['grep', 'ast_grep', 'glob', 'find'].includes(observation.name)) return;
    paths = searchPaths(observation.name, result?.details as GrepToolDetails | undefined, scope.cwd, body);
  }
  if (!paths.length) return;
  const live = await metadata(workspace, scope, metadataPaths(paths));
  let rows: Evidence[];
  if (missing) {
    const path = paths[0]!;
    const parents = ancestors(live, path);
    rows = live.get(path) === null && sameAncestors(parents, ancestors(observation.files, path))
      ? [{ path, file: null, parents, call: observation.call, strength: 'missing' }] : [];
  } else if (observation.name === 'read') {
    stable(observation.before, await stamp(workspace, scope));
    rows = await directEvidence(store, observation, result, live, body);
  } else {
    rows = paths.flatMap(path => {
      const file = live.get(path);
      return file ? [{ path, file, parents: ancestors(live, path), call: observation.call, strength: 'search', ranges: [] }] : [];
    });
  }
  // This also encloses the post-read metadata for paths only discovered by a search.
  stable(observation.before, await stamp(workspace, scope));
  if (!rows.length) return;
  ledger(store, scope.group, tx => {
    requireActiveAttempt(tx.board, attempt, attempt.sid ?? '');
    requireReadWindow(observation, opaqueWriter(tx, scope));
    if (observation.head !== undefined && tx.group.head !== observation.head) {
      throw new ObservationError('UNSTABLE_READ', 'The branch base changed during the read.');
    }
    schema(tx.db);
    const insert = tx.db.query('INSERT INTO workspace_read_observations VALUES (?,?,?,?,?,?,?,?,?,?)');
    const byPath = new Map<string, Evidence>();
    for (const row of rows) {
      const previous = byPath.get(key(row.path));
      if (!previous || (row.strength === 'full' && previous.strength !== 'full')) byPath.set(key(row.path), row);
      else if (previous.strength === 'range' && row.strength === 'range') previous.ranges.push(...row.ranges);
    }
    for (const [path, row] of byPath) {
      if (row.strength === 'full' || row.strength === 'missing') {
        row.head = observation.head;
        row.mainline = observation.mainline;
        row.realThrough = observation.realThrough;
        row.target = observation.target;
      }
      insert.run(...values(scope), observation.call, path, observation.before.seq, JSON.stringify(row));
    }
  });
}

function latest(store: WorkspaceStore, scope: Scope, attempt: Assignment, paths: string[] | null): Map<string, Evidence> {
  return store.mutate((board, db) => {
    requireActiveAttempt(board, attempt, attempt.sid ?? '', true);
    schema(db);
    type Row = { path_key: string; payload: string };
    const fields = 'path_key, payload';
    if (!paths) {
      const rows = db.query<Row, ScopeValues>(`SELECT ${fields} FROM (
        SELECT ${fields}, ROW_NUMBER() OVER (PARTITION BY path_key ORDER BY seq DESC, rowid DESC) AS position
        FROM workspace_read_observations WHERE ${scopedRows}
      ) WHERE position=1`).all(...values(scope));
      return new Map(rows.map(row => [row.path_key, JSON.parse(row.payload) as Evidence]));
    }
    const query = db.query<Row, [...ScopeValues, string]>(`SELECT ${fields} FROM workspace_read_observations
      WHERE ${scopedRows} AND path_key=? ORDER BY seq DESC, rowid DESC LIMIT 1`);
    const full = db.query<Row, [...ScopeValues, string, string, string]>(`SELECT ${fields} FROM workspace_read_observations
      WHERE ${scopedRows} AND path_key=? AND json_extract(payload,'$.file.fileId')=?
      AND json_extract(payload,'$.file.revision')=? AND json_extract(payload,'$.strength')='full'
      ORDER BY seq DESC, rowid DESC LIMIT 1`);
    const result = new Map<string, Evidence>();
    for (const path of paths) {
      const pathKey = key(path);
      const row = query.get(...values(scope), pathKey);
      if (!row) continue;
      let evidence = JSON.parse(row.payload) as Evidence;
      if (evidence.file && evidence.strength !== 'full') {
        const fullRow = full.get(...values(scope), pathKey, evidence.file.fileId, evidence.file.revision);
        if (fullRow) evidence = JSON.parse(fullRow.payload) as Evidence;
      }
      result.set(pathKey, evidence);
    }
    return result;
  });
}

function fail(code: string, path: string, current: File | null, observed?: Evidence, conflicts?: MergeConflict[], verifiedExternal = false): never {
  const seen = observed?.file ? `${observed.file.fileId}@${observed.file.revision} (${observed.strength}, read ${observed.call})`
    : observed ? `missing (read ${observed.call})` : 'none';
  const live = current ? `${current.fileId}@${current.revision}` : 'missing';
  const detail = verifiedExternal ? ' A verified external change made the observation stale.' :
    conflicts?.length ? ` ${conflicts[0]!.reason}` : '';
  throw new ObservationError(code, `Write blocked for ${path}: observed ${seen}; current ${live}.${detail} Read the current file and retry.`,
    { observed, current, ...(conflicts?.length ? { conflicts } : {}) });
}

type Anchor = { find: string; replace: string; wholeLines: boolean };
function explicitAnchor(input: Record<string, unknown>, mode?: EditMode): Anchor | undefined {
  if (mode === 'replace' && typeof input.old_string === 'string' && typeof input.new_string === 'string' &&
      input.old_string && !input.replace_all && !('edits' in input)) {
    return { find: input.old_string, replace: input.new_string, wholeLines: false };
  }
  if (mode === 'sloppy' && typeof input.input === 'string') {
    const match = /^@@:open [^\n]+\n@@:find\n([\s\S]+?)\n@@:rep(?:\n([\s\S]*?))?\n?$/.exec(input.input);
    if (match && !/^@@:|^\\@@:|^…$/m.test(match[1]!) && !/^@@:|^\\@@:/m.test(match[2] ?? '')) {
      return { find: `${match[1]}\n`, replace: match[2] ? `${match[2]}\n` : '', wholeLines: true };
    }
  }
  if ((mode === 'apply_patch' || mode === 'sloppy') && typeof input.input === 'string') {
    const match = /^\*\*\* Begin Patch\n\*\*\* Update File: [^\n]+\n@@\n((?:[-+ ][^\n]*\n)+)\*\*\* End Patch\n?$/.exec(input.input);
    if (match) {
      const lines = match[1]!.slice(0, -1).split('\n');
      const find = lines.filter(line => line[0] !== '+');
      const replace = lines.filter(line => line[0] !== '-');
      if (find.some(line => line[0] === '-')) return { find: `${find.map(line => line.slice(1)).join('\n')}\n`,
        replace: replace.length ? `${replace.map(line => line.slice(1)).join('\n')}\n` : '', wholeLines: true };
    }
  }
}

function uniqueAnchor(text: string, anchor: Anchor) {
  const start = text.indexOf(anchor.find);
  return start < 0 || text.indexOf(anchor.find, start + 1) !== -1 ||
    (anchor.wholeLines && start && text[start - 1] !== '\n') ? -1 : start;
}

function textForAnchors(bytes: Buffer) {
  const value = decode(bytes);
  if (value === undefined || value.startsWith('\uFEFF')) return;
  if (!value.includes('\r')) return { text: value, crlf: false };
  if (/\r(?!\n)|(?<!\r)\n/.test(value)) return; // The native editor may normalize mixed line endings.
  return { text: value.replace(/\r\n/g, '\n'), crlf: true };
}

function staleHistory(tx: LedgerTransaction, seen: PresentEvidence, current: File) {
  const sameFile = (file: FileDelta) => file.after?.fileId === current.fileId;
  const afterRead = (fragment: Fragment) => {
    // Rebase changes the fragment's byte coordinates, and its carried tree can
    // lose provider revision metadata. Only the original settled write dates it.
    const call = fragment.attemptId && getCall(tx, fragment.attemptId, fragment.callId);
    const settled = call && call.phase === 'settled' && call.attempt.runEpoch === tx.epoch &&
      call.attempt.generation === tx.group.mountGeneration ?
      call.result?.changes.find(change => change.id === fragment.id) : undefined;
    return settled?.files.some(file => sameFile(file) && file.after?.revision !== undefined &&
      BigInt(file.after.revision) > BigInt(seen.file.revision) && BigInt(file.after.revision) <= BigInt(current.revision)) ?? false;
  };
  const fragments: Fragment[] = [];
  const authoredAfterRead = new Set<string>();
  const add = (fragment: Fragment, local: boolean) => {
    if (!local && !fragment.attemptId) {
      // The stale check already verified this path's provider binding and parents.
      // External lineage is bound by project path and verified images, not IDs
      // allocated by this mount. Give only same-path updates its current ID.
      const files = fragment.files.flatMap(file => {
        if (!file.before || !file.after || key(file.path) !== key(seen.path) ||
            key(file.before.path) !== key(file.path) || key(file.after.path) !== key(file.path) ||
            file.before.mode !== current.mode || file.after.mode !== current.mode) return [];
        return [{ ...file, before: { ...file.before, fileId: current.fileId }, after: { ...file.after, fileId: current.fileId } }];
      });
      if (!files.length) return;
      fragment = { ...fragment, files };
    }
    if (!fragment.files.some(sameFile)) return;
    // An already observed or undated local operation may still translate the
    // offsets of another origin in the current bytes. Filter only its credit.
    fragments.push(fragment);
    if (!local || afterRead(fragment)) authoredAfterRead.add(fragment.id);
  };
  // Foreign provider revisions do not compare to this mount's sequence. An
  // installed private root is not a mainline position; only its durable path
  // receipts can prove that a later shared step reached the file.
  if (seen.head && seen.head !== tx.group.head) {
    try {
      const mainline = seen.mainline ?? seen.head;
      const observed = installedPathInputs(tx, seen.head, seen.path);
      const installed = installedPathInputs(tx, tx.group.head, seen.path);
      const { syncedRev } = tx.group;
      const { realThrough } = tx.state;
      // The shared tip only orders proved partial receipts; reaching it is
      // not evidence that all its inputs were installed.
      const through = installed.size ? tx.board.workspace!.head! : realThrough ?? syncedRev;
      let syncedPrefix = mainline !== syncedRev;
      let realPrefix = !!realThrough && mainline !== realThrough;
      let seenRealPrefix = !!seen.realThrough && mainline !== seen.realThrough;
      for (const step of mainlineSteps(tx.db, tx.board, mainline, through)) {
        const publication = 'batchId' in step;
        const revision = publication ? step.publishedRev : step.revision;
        const physical = !publication && step.realRevision && !step.writeback;
        if ((syncedPrefix || installed.has(revision) || realPrefix && physical) &&
            !observed.has(revision) && !(seenRealPrefix && physical)) {
          if (publication) {
            for (const fragment of step.fragments) add(fragment, step.sourceGroup === tx.key.groupId);
          } else {
            for (const fragment of externalLineage(step)) add(fragment, !!fragment.attemptId && step.observedByGroup === tx.key.groupId);
          }
        }
        if (revision === syncedRev) syncedPrefix = false;
        if (revision === realThrough) realPrefix = false;
        if (revision === seen.realThrough) seenRealPrefix = false;
      }
    } catch (error) {
      if (!(error instanceof ContributionError && error.code === 'SYNC_GAP')) throw error;
    }
  }
  for (const fragment of fragmentHistory(tx)) add(fragment, true);
  return { fragments, authoredAfterRead };
}

function compareStale(store: WorkspaceStore, scope: Scope, root: string, path: string, current: File, seen: PresentEvidence,
  metadata: Map<string, File | null>, currentBytes: Buffer, proposal: Buffer, requested: Span) {
  if (!seen.object) return;
  const objects = contributionObjects(root);
  const entry = { ...seen.file, path, object: seen.object };
  const base: Tree = new Map();
  for (let p = parent(path); p; p = parent(p)) {
    const binding = metadata.get(p);
    if (!binding || binding.mode !== directoryMode) return;
    base.set(p, { ...binding, path: p, object: null });
  }
  base.set(path, entry);
  const proposed = { ...entry, size: proposal.length, object: objects.write(proposal) };
  const live = { ...current, path, object: objects.write(currentBytes) };
  const ours: Tree = new Map(base).set(path, proposed);
  const theirs: Tree = new Map(base).set(path, live);
  const history = ledger(store, scope.group, tx => staleHistory(tx, seen, current));
  const comparison = mergeTrees(base, ours, theirs, objects, { theirs: history.fragments, oursSpans: new Map([[path, [requested]]]) });
  for (const conflict of comparison.conflicts) {
    conflict.contributors = conflict.contributors.filter(author => author.side === 'ours' || history.authoredAfterRead.has(author.id));
  }
  return { comparison, objects, entry, proposed, live, history };
}

async function overwriteConflicts(store: WorkspaceStore, scope: Scope, root: string, path: string, current: File,
  seen: PresentEvidence, metadata: Map<string, File | null>, content: string): Promise<MergeConflict[] | undefined> {
  if (!seen.object || Math.max(seen.file.size, current.size, Buffer.byteLength(content)) > maxProofBytes) return;
  const currentBytes = await bytesAt(join(scope.cwd, path), current.size);
  const proposal = Buffer.from(content);
  if (proposal.equals(currentBytes)) return;
  const requested = { start: 0, end: seen.file.size, outputStart: 0, outputEnd: proposal.length };
  const proof = compareStale(store, scope, root, path, current, seen, metadata, currentBytes, proposal, requested);
  if (!proof || proof.entry.object === proof.live.object) return;
  if (proof.comparison.conflicts.length) return proof.comparison.conflicts;
  // A whole-file replacement also discards concurrent changes when its bytes
  // equal the old read, which is a no-op only in a three-way patch merge.
  const change = describeDelta({ path, before: proof.entry, after: proof.live }, proof.objects);
  const contributors = incomingFileContributors(proof.entry, proof.live, proof.history.fragments, proof.objects, change.spans)
    .filter(author => proof.history.authoredAfterRead.has(author.id));
  return [{ kind: 'overlap', path, paths: [path], fileId: current.fileId,
    reason: 'Replacing the whole file would discard edits made since it was read.',
    base: proof.entry, ours: proof.proposed, theirs: proof.live, contributors, spans: change.spans,
    coordinates: change.spans?.map(theirs => ({ theirs })) }];
}

async function provesEdit(store: WorkspaceStore, scope: Scope, root: string, path: string, current: File,
  seen: PresentEvidence, metadata: Map<string, File | null>, input: Record<string, unknown>, mode?: EditMode): Promise<boolean | MergeConflict[]> {
  const anchor = explicitAnchor(input, mode);
  if (!anchor || !mode || current.size > maxProofBytes || /[\r\u0000]/.test(anchor.find + anchor.replace)) return false;
  const fullPath = join(scope.cwd, path);
  const currentBytes = await bytesAt(fullPath, current.size);
  const source = textForAnchors(currentBytes);
  if (!source) return false;
  const live = source.text;
  const start = uniqueAnchor(live, anchor);
  const originalEol = (value: string) => source.crlf ? value.replace(/\n/g, '\r\n') : value;
  let expected: string;
  if (current.revision !== seen.file.revision) {
    if (seen.strength !== 'full' || !seen.object) return false;
    const objects = contributionObjects(root);
    const entry = { ...seen.file, path, object: seen.object };
    const before = textForAnchors(await readContentAsync(root, seen.object, entry.size));
    if (!before || before.crlf !== source.crlf) return false;
    const oldStart = uniqueAnchor(before.text, anchor);
    if (oldStart < 0) return false;
    const oldEnd = oldStart + anchor.find.length;
    const proposal = Buffer.from(originalEol(before.text.slice(0, oldStart) + anchor.replace + before.text.slice(oldEnd)));
    const byteStart = Buffer.byteLength(originalEol(before.text.slice(0, oldStart)));
    const proof = compareStale(store, scope, root, path, current, seen, metadata, currentBytes, proposal, {
      start: byteStart, end: byteStart + Buffer.byteLength(originalEol(anchor.find)), outputStart: byteStart,
      outputEnd: byteStart + Buffer.byteLength(originalEol(anchor.replace)),
    });
    if (!proof) return false;
    if (proof.comparison.conflicts.length) return proof.comparison.conflicts;
    if (start < 0) return false;
    expected = objects.read(proof.comparison.tree.get(path)!).toString('utf8');
  } else if (seen.strength === 'range' && start >= 0) {
    const first = live.slice(0, start).split('\n').length;
    const last = first + anchor.find.replace(/\n$/, '').split('\n').length - 1;
    if (!seen.ranges.some(([low, high]) => low <= first && high >= last)) return false;
    expected = originalEol(live.slice(0, start) + anchor.replace + live.slice(start + anchor.find.length));
  } else return false;

  // Match the original request's native dry run to the canonical result. This
  // does not change arguments or approval, and the staging writer never saves.
  const edits = new EditStore();
  const session = new EditSession(edits, { cwd: scope.cwd, mode, allowFuzzy: false, fuzzyThreshold: 1,
    enforceSeenLines: false, maxColumns: 0, blockAutoGenerated: false, planActive: false, urlSchemes: [],
    urlAliasSchemes: [], planWritableRoots: [], homeDir: scope.cwd, rawInput: false });
  try {
    session.setArgsJson(JSON.stringify(input));
    session.finish();
    let writes = 0;
    let matches = true;
    const result = await session.apply({ lspFlush: false }, async (error, request) => {
      writes++;
      matches &&= !error && request.op === 'update' && !request.moveTo && request.content === expected &&
        key(pathIn(scope.cwd, request.path) ?? '') === key(path);
      return { written: request.content ?? '' };
    });
    return !result.isError && matches && writes === 1;
  } finally { session.close(); edits.close(); }
}

function newFile(name: string | undefined, cwd: string, path: string, input: Record<string, unknown>, mode?: EditMode) {
  if (name === 'write') return true;
  if (name !== 'edit' || !mode) return false;
  const targets = editInspect(mode, JSON.stringify(input)).fileOps;
  if (targets.some(op => op.kind === 'move' && op.to && key(pathIn(cwd, op.to) ?? '') === key(path))) return true;
  if (mode === 'patch' && typeof input.path === 'string' && Array.isArray(input.edits) &&
      key(pathIn(cwd, input.path) ?? '') === key(path)) {
    return input.edits.length === 1 && input.edits[0]?.op === 'create';
  }
  if ((mode === 'sloppy' || mode === 'apply_patch') && typeof input.input === 'string') {
    // Only an unambiguous single-file creation may use a missing destination.
    const add = /^\*\*\* Begin Patch\n\*\*\* Add File: ([^\n]+)\n(?:\+[^\n]*\n)*\*\*\* End Patch\n?$/.exec(input.input);
    return !!add && key(pathIn(cwd, add[1]!) ?? '') === key(path);
  }
  return false;
}

function confirmedDeletions(store: WorkspaceStore, scope: Scope, paths: string[]) {
  return ledger(store, scope.group, tx => {
    const wanted = new Set(paths.map(key));
    const result = new Map<string, { fileId: string; revision?: string }>();
    const history = fragmentHistory(tx);
    for (let i = history.length - 1; i >= 0 && wanted.size; i--) {
      const fragment = history[i]!;
      for (const file of fragment.files) {
        const path = key(file.path);
        if (!wanted.delete(path) || file.after || !file.before?.fileId || fragment.attemptId !== scope.attempt ||
            (fragment.status !== 'eligible' && fragment.status !== 'generated')) continue;
        const call = getCall(tx, scope.attempt, fragment.callId);
        if (call?.phase === 'settled' && call.result?.status === 'succeeded' &&
            call.attempt.runEpoch === scope.epoch && call.attempt.generation === scope.generation) {
          result.set(path, { fileId: file.before.fileId, revision: file.before.revision });
        }
      }
    }
    return result;
  });
}

function assertCurrentBranchInput(store: WorkspaceStore, groupId: string, paths: readonly string[],
  observed: Map<string, Evidence>, live: Map<string, File | null>) {
  store.read((board, db) => {
    const workspace = board.workspace!;
    const group = board.groups?.find(item => item.groupId === groupId);
    const target = workspace.head!;
    if (!group || group.head === target) return;
    const { head } = group;
    const changes = revisionChanges(db, { tree: workspace.baselineId!, rootIdentity: workspace.rootIdentity },
      head, target, workspace.goalId, paths);
    if (!changes.length) return;
    const tx = readLedger(board, db, groupId);
    const conflicts = tx ? currentSyncConflicts(tx) : [];
    for (const path of paths) {
      if (!changes.some(change => relatedPaths(path, change.path))) continue;
      const pathKey = key(path);
      const seen = observed.get(pathKey);
      const file = live.get(path) ?? null;
      // A conflict can be verified without installing any of the incoming tree.
      if (seen?.head !== head || seen.target !== target ||
        (file ? seen.strength !== 'full' || !fileVersion(seen.file, file) : seen.strength !== 'missing') ||
        !conflicts.some(conflict => {
          if (!conflict.paths.some(affected => key(affected) === pathKey)) return false;
          const ours = conflict.oursRef;
          if (!file) return ours === null;
          return ours && key(ours.path) === pathKey && ours.mode === file.mode && ours.size === file.size &&
            (!ours.fileId || ours.fileId === file.fileId) &&
            (seen.strength !== 'full' || !seen.object || ours.object === seen.object);
        })) fail('STALE_WRITE', path, file, seen);
    }
  });
}

export async function assertWriteObservation(store: WorkspaceStore, workspace: ObservationWorkspace, attempt: Assignment,
  name: string | undefined, input: Record<string, unknown>, paths: string[] | null, mode?: EditMode, window?: ExecutionWindow): Promise<void> {
  const scope = scoped(store, attempt, window);
  const observed = latest(store, scope, attempt, paths);
  const targets = paths ?? [...observed.values()].map(row => row.path);
  if (!targets.length) return;
  const before = await stamp(workspace, scope);
  const wanted = metadataPaths(targets);
  const live = await metadata(workspace, scope, wanted);
  assertCurrentBranchInput(store, scope.group, targets, observed, live);
  const deleted = targets.filter(path => !live.get(path) && observed.get(key(path))?.file);
  const confirmed = deleted.length ? confirmedDeletions(store, scope, deleted) : undefined;
  const { root } = store.view().workspace!;
  let blocked: { path: string; current: File; seen: Evidence; conflicts: MergeConflict[] } | undefined;
  for (const path of targets) {
    const current = live.get(path) ?? null;
    const seen = observed.get(key(path));
    if (seen) {
      const removal = confirmed?.get(key(path));
      const namespaceMatches = sameAncestors(seen.parents, ancestors(live, path));
      const bindingMatches = seen.file && current
        ? boundTo(seen.file, current) && seen.file.mode === current.mode
        : seen.file === current || (!current && removal?.fileId === seen.file?.fileId &&
          (!removal?.revision || BigInt(removal.revision) >= BigInt(seen.file!.revision)));
      if (!namespaceMatches || !bindingMatches) fail('IDENTITY_CHANGED', path, current, seen);
    }
    if (!current) {
      if (paths && !newFile(name, scope.cwd, path, input, mode)) fail('READ_REQUIRED', path, current, seen);
      continue; // The operation window protects this name's proved absence.
    }
    if (!paths) {
      if (!seen?.file || !fileVersion(seen.file, current)) fail('STALE_WRITE', path, current, seen);
      continue;
    }
    if (seen?.strength === 'full' && fileVersion(seen.file, current)) continue;
    if (name === 'edit' && seen && seen.strength !== 'missing' && current.mode !== directoryMode) {
      const proof = await provesEdit(store, scope, root, path, current, seen, live, input, mode);
      if (proof === true) continue;
      if (Array.isArray(proof)) { blocked = { path, current, seen, conflicts: proof }; break; }
    }
    if (name === 'write' && typeof input.content === 'string' && seen?.strength === 'full' && current.mode !== directoryMode) {
      const conflicts = await overwriteConflicts(store, scope, root, path, current, seen, live, input.content);
      if (conflicts?.length) { blocked = { path, current, seen, conflicts }; break; }
    }
    fail(seen?.file && !fileVersion(seen.file, current) ? 'STALE_WRITE' : 'READ_REQUIRED', path, current, seen);
  }
  const final = await metadata(workspace, scope, wanted);
  const after = await stamp(workspace, scope);
  assertCurrentBranchInput(store, scope.group, targets, observed, final);
  if (before.instance !== after.instance || (!paths && (before.writers || after.writers || before.seq !== after.seq))) {
    throw new ObservationError('STALE_WORKSPACE', 'Workspace changed during the write precondition check.');
  }
  for (const path of targets) {
    const current = final.get(path) ?? null;
    const previous = live.get(path) ?? null;
    if ((previous && current ? !fileVersion(previous, current) : previous !== current) ||
        !sameAncestors(ancestors(live, path), ancestors(final, path))) {
      fail('STALE_WRITE', path, current, observed.get(key(path)));
    }
  }
  if (blocked) {
    const { path, current, seen, conflicts } = blocked;
    const verifiedExternal = store.read((board, db) => conflicts.some(conflict => conflict.contributors.some(source => {
      if (source.side !== 'theirs' || source.attemptId) return false;
      const input = externalInputAt(db, board, source.changeId);
      return !!input && !input.cutover;
    })));
    fail('STALE_WRITE', path, current, seen, conflicts, verifiedExternal);
  }
}
