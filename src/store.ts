import { Database } from 'bun:sqlite';
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { Assignment, Board, Coordinator, GroupLease, NativeGoal, RecordEntry, Report,
  Spec, Store, TeamPlan, Ticket, WorkGroup } from './model.ts';
import { addGroup, checkGroupDependencies, discardGroup, groupOf, membersOf, reviewTarget } from './groups.ts';

interface Snapshot {
  board: Board;
}

export interface ControlGoal {
  id: number;
  format: number;
  snapshot: string;
}

export function readControlBoard(row: ControlGoal): Board {
  const snapshot = JSON.parse(row.snapshot) as Partial<Snapshot> | null;
  const board = snapshot?.board;
  if (!board || typeof board.goal !== 'string' || typeof board.closed !== 'boolean'
    || typeof board.paused !== 'boolean' || !Array.isArray(board.decisions) || !Array.isArray(board.tickets)) {
    throw new Error('Invalid conductor goal snapshot.');
  }
  return board;
}

const FORMAT = 1;
const STATE_DIR = '.omp/conductor';
// Hyphenated entries from OMP's RESERVED_AGENT_IDS. The runtime only requires omp on PATH.
const reservedHandles: Record<string, true> = { 'btw-history': true, 'annotation-drafts': true, 'url-search': true };

function boardFor(goal: string): Board {
  return { goal, paused: false, closed: false, decisions: [], tickets: [] };
}

function required(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}不能为空。`);
  return value.trim();
}

function strings(values: string[], label: string): string[] {
  if (!Array.isArray(values)) throw new Error(`${label}必须是列表。`);
  return Array.from(values, value => required(value, label));
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function overlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

// Resolve aliases of existing ancestors even when the deliverable does not exist yet.
function canonicalRelative(root: string, path: string): string {
  let ancestor = path;
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
  const canonical = join(realpathSync.native(ancestor), relative(ancestor, path));
  const reldir = relative(root, canonical);
  if (!reldir || isAbsolute(reldir) || reldir === '..' || reldir.startsWith(`..${sep}`)) {
    throw new Error('资源必须位于工作区内，不能使用工作区根目录。');
  }
  return reldir.split(sep).join('/');
}

export function relativeResource(path: string): string {
  const parts = path.split(/[\\/]+/).filter(part => part && part !== '.');
  if (!parts.length || path.trim() !== path || /^[\\/]/.test(path) || parts.some(part =>
    part === '..' || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error(`资源必须是无歧义的工作区相对路径：${path}`);
  }
  const relativePath = parts.join('/');
  if (overlaps(pathKey(relativePath), STATE_DIR)) throw new Error(`不可占用协调器目录：${path}`);
  return relativePath;
}

export function resourcePath(root: string, path: string): string {
  const canonical = canonicalRelative(root, join(root, relativeResource(path)));
  if (overlaps(pathKey(canonical), STATE_DIR)) throw new Error(`不可占用协调器目录：${path}`);
  return canonical;
}

function summary(value: string, field: string): string {
  if (typeof value !== 'string' || !/^[A-Z][A-Za-z0-9]{0,23}$/.test(value)) {
    throw new Error(`${field} 必须是英文 PascalCase 短语，最多 24 个字母或数字。`);
  }
  return value;
}

export function memberBase(role: string, task: string): string {
  const prefix = role.replace(/(?:^|[^A-Za-z0-9]+)([A-Za-z0-9])/g, (_, c: string) => c.toUpperCase())
    .replace(/[^A-Za-z0-9]/g, '');
  const agent = /^[A-Za-z]/.test(prefix) ? prefix : `Agent${prefix}`;
  return `${agent.slice(0, 31 - task.length)}-${task}`;
}

function normalizeSpec(root: string, spec: Spec, native: boolean): Spec {
  if (spec.access !== 'inspect' && spec.access !== 'produce') throw new Error('工单权限必须是 inspect 或 produce。');
  if (!Array.isArray(spec.resources)) throw new Error('资源路径必须是列表。');
  const resources = new Map<string, string>();
  for (const path of spec.resources) {
    required(path, '资源路径');
    const normalized = native ? relativeResource(path) : resourcePath(root, path);
    if (native && normalized.split('/').some(part => part.toLowerCase() === '.git')) {
      throw new Error(`不可占用 Git 元数据目录：${path}`);
    }
    resources.set(pathKey(normalized), normalized);
  }
  if (spec.access === 'produce' && !resources.size) throw new Error('生产工单至少要声明一个写入资源。');
  const criteria = strings(spec.criteria, '验收标准');
  if (!criteria.length) throw new Error('至少需要一个验收标准。');
  if (!Array.isArray(spec.depends)) throw new Error('依赖工单必须是列表。');
  const depends = Array.from(spec.depends, id => {
    if (required(id, '依赖工单') !== id) throw new Error(`工单编号不明确：${id}`);
    return id;
  });
  if (new Set(depends).size !== depends.length) throw new Error('不能重复声明依赖工单。');
  return {
    ...(native ? { group: required(spec.group ?? '', '任务组 group') } : {}),
    title: required(spec.title, '工单标题'),
    taskSummary: summary(spec.taskSummary, 'taskSummary'),
    reviewSummary: summary(spec.reviewSummary, 'reviewSummary'),
    brief: required(spec.brief, '工单说明'),
    role: required(spec.role, '执行角色'),
    reviewer: required(spec.reviewer, '评审角色'),
    access: spec.access, criteria, resources: [...resources.values()], depends,
  };
}

function byId(board: Board): Map<string, Ticket> {
  return new Map(board.tickets.map(ticket => [ticket.id, ticket]));
}

function getTicket(board: Board, id: string): Ticket {
  const ticket = board.tickets.find(candidate => candidate.id === id);
  if (!ticket) throw new Error(`找不到工单：${id}`);
  return ticket;
}

// The existing graph is acyclic. Only paths from the proposed parents can introduce a cycle.
function validateDependencies(tickets: Map<string, Ticket>, id: string, depends: string[]): void {
  const remaining = [...depends];
  const seen = new Set<string>();
  while (remaining.length) {
    const parent = remaining.pop()!;
    if (parent === id) throw new Error(`工单 ${id} 的依赖构成循环。`);
    if (seen.has(parent)) continue;
    seen.add(parent);
    const ticket = tickets.get(parent);
    if (!ticket || ticket.status === 'cancelled') throw new Error(`不可依赖不存在或已取消的工单：${parent}`);
    for (const ancestor of ticket.depends) remaining.push(ancestor);
  }
}

function prerequisitesDone(tickets: Map<string, Ticket>, depends: string[], group?: string): boolean {
  return depends.every(id => {
    const parent = tickets.get(id);
    return parent?.status === 'done' || (!!group && parent?.group === group && parent.status === 'submitted');
  });
}

function refreshPending(board: Board) {
  const tickets = byId(board);
  for (const t of board.tickets) {
    if (t.status === 'pending' && prerequisitesDone(tickets, t.depends, t.group)) t.status = 'ready';
  }
}

function blockedReview(ticket: Ticket): boolean {
  return ticket.status === 'blocked' && ticket.history.at(-1)?.phase !== 'work';
}

export function feedbackFor(board: Board, id: number, action: 'decide' | 'progress') {
  const item = board.messages?.[id - 1];
  if (item?.kind !== 'feedback' || item.feedbackId !== id) throw new Error(`找不到当前项目的用户意见 #${id}。`);
  if (item.followUp !== undefined) throw new Error(`用户意见 #${id} 已有跟进汇报。`);
  if (action === 'progress' && item.decision === undefined) throw new Error(`请先记录用户意见 #${id} 的处理决定。`);
  return item;
}

function finishable(board: Board) {
  const pending = board.messages?.find(m => m.kind === 'feedback' && m.followUp === undefined);
  if (!board.native?.publishing && pending) {
    throw new Error(`用户意见 #${pending.feedbackId} 尚未闭环。请在 project decide 和发往 Main 的 progress 中指定 feedbackIds。`);
  }
  if (board.native?.groups?.some(g => g.status !== 'done' && g.status !== 'discarded')) {
    throw new Error('仍有未验收的任务组；不再采用的方案需要明确淘汰。');
  }
  if (board.tickets.some(ticket => ticket.active || (ticket.status !== 'done' && ticket.status !== 'cancelled'))) {
    throw new Error('仍有未验收或未取消的工单。');
  }
  if (!board.tickets.some(ticket => ticket.status === 'done')) throw new Error('没有已验收的交付，不能归档项目。');
}

function reject(ticket: Ticket, reason: string) {
  ticket.failures++;
  ticket.version++;
  ticket.status = ticket.failures >= 3 ? 'escalated' : 'rework';
  ticket.reason = reason;
}

function returnGroup(board: Board, name: string, reason: string, conflict = false) {
  const group = groupOf(board, name);
  group.status = 'open';
  group.reason = reason;
  delete group.frozen;
  delete group.candidate;
  if (conflict) {
    // Preserve the failed branch in history. Rework starts from the newly integrated tree.
    board.decisions.push(`${name} 集成冲突，原分支 ${group.revision!.branch}@${group.revision!.head}：${reason}`);
    delete group.revision;
    delete group.source;
    delete group.inputs;
  }
  for (const t of membersOf(board, name)) reject(t, reason);
}

function holdsWriteLock(ticket: Ticket): boolean {
  return ticket.access === 'produce' && (ticket.status === 'running' || ticket.status === 'submitted' ||
    ticket.status === 'reviewing' || blockedReview(ticket));
}

function activeTicket(board: Board, member: string): { ticket: Ticket; active: Assignment } {
  const ticket = board.tickets.find(candidate => candidate.active?.member === member);
  const active = ticket?.active;
  if (!ticket || !active || active.version !== ticket.version ||
      ticket.status !== (active.phase === 'work' ? 'running' : active.phase === 'verify' ? 'verifying' : 'reviewing')) {
    throw new Error(`成员 ${member} 没有当前版本的有效派工。`);
  }
  return { ticket, active };
}

function leaseFor(board: Board, member: string): { group: WorkGroup; lease: GroupLease } {
  const group = board.native?.groups?.find(g => g.lease?.member === member);
  const lease = group?.lease;
  const coordinator = board.coordinator;
  if (!group || !lease || lease.state === 'closed' || coordinator?.state !== 'running' ||
      coordinator.childSession !== lease.owner) {
    throw new Error(`组代理 ${member} 没有当前租约。`);
  }
  return { group, lease };
}

function assignmentLease(group: WorkGroup, active: Assignment): GroupLease {
  const lease = group.lease;
  if (!lease || lease.state === 'closed' || lease.generation !== active.generation ||
      lease.owner !== active.session || lease.phase !== active.phase) {
    throw new Error(`成员 ${active.member} 的组租约已失效。`);
  }
  return lease;
}

function requireExpert(group: WorkGroup, active: Assignment, sid?: string): void {
  if (assignmentLease(group, active).state !== 'active' || !sid || active.sid !== sid) {
    throw new Error(`成员 ${active.member} 的专家会话未获授权。`);
  }
}

function workspacePath(root: string, cwd: string): string {
  if (!isAbsolute(cwd)) throw new Error('执行目录必须是绝对路径。');
  const path = realpathSync.native(cwd);
  if (pathKey(path) === pathKey(root)) throw new Error('执行目录不能是原项目目录。');
  return path;
}

function sessionInUse(board: Board, sid: string): boolean {
  const c = board.coordinator;
  return sid === c?.session || sid === c?.childSession ||
    !!board.native?.groups?.some(g => g.lease?.sid === sid || g.previousLeases?.some(l => l.sid === sid)) ||
    board.tickets.some(t => t.active?.sid === sid || t.history.some(entry => entry.sid === sid));
}

function workspaceInUse(board: Board, path: string): boolean {
  const key = pathKey(path);
  const matches = (cwd?: string) => cwd !== undefined && pathKey(cwd) === key;
  return !!board.native?.groups?.some(g => matches(g.lease?.cwd) || g.previousLeases?.some(l => matches(l.cwd))) ||
    board.tickets.some(t => matches(t.active?.cwd) || t.history.some(entry => matches(entry.cwd)));
}

function nativeProgress(board: Board, active: Assignment, status: 'in_progress' | 'completed' | 'blocked', reason?: string) {
  const plans = board.todos ??= [];
  let plan = plans.find(p => p.member === active.member);
  if (!plan) {
    plan = { member: active.member, phase: active.phase, ticket: active.id, group: active.group, updatedAt: 0, list: [] };
    plans.push(plan);
  }
  const task = active.phase === 'work' ? '提交工单证据' : '提交独立验收结论';
  plan.list = [{ phase: active.phase, items: [{ task, status, reason }] }];
  plan.updatedAt = Date.now();
}

function settle(board: Board, ticket: Ticket, entry: RecordEntry): void {
  ticket.history.push(entry);
  delete ticket.active;
  delete ticket.reason;
  if (board.native) {
    const group = groupOf(board, entry.group);
    const lease = assignmentLease(group, entry);
    if (!board.tickets.some(t => t.group === group.name && t.active)) lease.state = 'closed';
    const report = entry.report;
    nativeProgress(board, entry, !report || report.outcome === 'blocked' ? 'blocked' : 'completed',
      entry.reason ?? (report?.outcome === 'blocked' ? report.summary : undefined));
  }
}

function legacyBoard(row: ControlGoal): Board {
  if (row.format !== FORMAT) throw new Error(`不支持的协调器状态格式：${row.format}`);
  const board = readControlBoard(row);
  if (board.workspace !== undefined) throw new Error('不支持的协调器工作区协议。');
  return board;
}

export function controlLocation(cwd: string) {
  const root = realpathSync.native(cwd);
  const directory = join(root, '.omp', 'conductor');
  if (pathKey(canonicalRelative(root, directory)) !== STATE_DIR) {
    throw new Error('协调器状态目录不能指向其他位置。');
  }
  const file = join(directory, 'state.db');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('协调器状态文件必须是普通文件。');
  }
  return { root, directory, file };
}

export function latestControlGoal(db: Database) {
  return db.query<ControlGoal, []>('SELECT id, format, snapshot FROM goals ORDER BY id DESC LIMIT 1');
}

function inspectControl(db: Database, check: (row: ControlGoal) => void): void {
  const schema = db.query<{ goals: number; nonempty: number }, []>(`
    SELECT count(*) FILTER (WHERE type = 'table' AND name = 'goals') AS goals, count(*) AS nonempty
    FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'
  `).get()!;
  if (!schema.goals) {
    if (schema.nonempty) throw new Error('Unknown conductor control database schema.');
    return;
  }
  const row = latestControlGoal(db).get();
  if (row) check(row);
}

export function inspectControlFile(file: string, check: (row: ControlGoal) => void): void {
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  const db = new Database(file, { readonly: true, strict: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    inspectControl(db, check);
  } finally {
    db.close();
  }
}

// The legacy launcher can sweep retained directories or seed a private Git
// parent before its extension starts. Classify existing data before either.
export function assertLegacyProtocol(cwd: string) {
  inspectControlFile(controlLocation(cwd).file, legacyBoard);
}

export function openControlDb(cwd: string, check: (row: ControlGoal) => void) {
  const { root, directory, file } = controlLocation(cwd);
  inspectControlFile(file, check);
  if (mkdirSync(directory, { recursive: true })) {
    writeFileSync(join(directory, '.gitignore'), '*\n', { flag: 'wx' });
  }
  const db = new Database(file, { create: true, strict: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.transaction(() => {
      inspectControl(db, check);
      db.exec(`CREATE TABLE IF NOT EXISTS goals (
        id INTEGER PRIMARY KEY,
        format INTEGER NOT NULL,
        snapshot TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS member_counts (
        base TEXT PRIMARY KEY COLLATE NOCASE,
        count INTEGER NOT NULL
      );`);
    }).immediate();
    db.exec('PRAGMA journal_mode = WAL');
    return { root, file, db };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openStore(cwd: string): Store {
  const { root, db } = openControlDb(cwd, legacyBoard);
  const latest = latestControlGoal(db);
  // SQLite's data_version observes other connections only. Count our own writes as well.
  const version = db.query<{ data_version: number }, []>('PRAGMA data_version');
  const writes = db.query<{ n: number }, []>('SELECT total_changes() AS n');
  const insert = db.query('INSERT INTO goals (format, snapshot) VALUES (?, ?)');
  const save = db.query('UPDATE goals SET snapshot = ? WHERE id = ?');
  const allocate = db.query<{ count: number }, [string]>(`
    INSERT INTO member_counts (base, count) VALUES (?, 1)
    ON CONFLICT(base) DO UPDATE SET count = count + 1 RETURNING count
  `);

  function decode(row: ControlGoal): Snapshot {
    const snapshot = { board: legacyBoard(row) };
    if ('layer' in snapshot.board && !snapshot.board.closed) {
      throw new Error('当前未归档项目使用已移除的 LayerFS。请使用仍支持 LayerFS 的版本处理该项目；原有数据未改动。');
    }
    // Existing tickets predate English summaries. Never rename their active or past members.
    for (const ticket of snapshot.board.tickets) {
      ticket.taskSummary ??= `${ticket.access === 'inspect' ? 'Inspect' : 'Produce'}${ticket.id}`;
      ticket.reviewSummary ??= `Review${ticket.id}`;
    }
    const native = snapshot.board.native;
    const isolation = native?.isolation;
    if (native && isolation && 'backend' in isolation && isolation.backend === 'rcopy') {
      native.isolation = {
        configuredBackend: isolation.backend, parent: isolation.parent,
        seedReason: isolation.parent === 'seed' && 'reason' in isolation && typeof isolation.reason === 'string'
          ? isolation.reason : undefined,
      };
    }
    // Old feedback had no explicit association. Never assume a blanket follow-up
    // resolved it in an unfinished goal; retain the original log for inspection.
    snapshot.board.messages?.forEach((message, index) => {
      if (message.kind !== 'feedback' || message.feedbackId !== undefined) return;
      message.feedbackId = index + 1;
      if (!snapshot.board.closed && !snapshot.board.native?.publishing) {
        delete message.decision;
        delete message.followUp;
      }
    });
    return snapshot;
  }

  const edit = db.transaction((change: (snapshot: Snapshot, id: number) => unknown, publication = false) => {
    const row = latest.get();
    if (!row) throw new Error('请先建立项目目标。');
    const snapshot = decode(row);
    if (snapshot.board.closed) throw new Error('项目已归档；请建立新的项目目标。');
    if (!publication && snapshot.board.native?.publishing) throw new Error('项目已冻结待发布，请继续 project finish。');
    const result = change(snapshot, row.id);
    save.run(JSON.stringify(snapshot), row.id);
    return result;
  });

  function mutate<Result>(change: (snapshot: Snapshot, id: number) => Result): Result {
    return edit.immediate(change) as Result;
  }

  function resourceKeys(ticket: Ticket): string[] {
    return ticket.resources.map(path => {
      const key = pathKey(path);
      if (key !== pathKey(resourcePath(root, path))) throw new Error(`资源路径已改变：${path}；请检查后重新规划。`);
      return key;
    });
  }

  function allocateMember(base: string): string {
    const { count } = allocate.get(base)!;
    const ordinal = Object.hasOwn(reservedHandles, base.toLowerCase()) ? count + 1 : count;
    return ordinal === 1 ? base : `${base}-${ordinal}`;
  }

  return {
    view() {
      const row = latest.get();
      const board = row ? decode(row).board : boardFor('');
      // Archived goals are still visible, but the removed backend is not part of the board API.
      if ('layer' in board) delete board.layer;
      return board;
    },
    revision() {
      return version.get()!.data_version + writes.get()!.n;
    },
    claimCoordinator(session, parent) {
      return edit.immediate(({ board }) => {
        if (board.coordinator && board.coordinator.state !== 'stopped') {
          throw new Error(`项目已有协调者 ${board.coordinator.member}，请直接联系，勿重复启动。`);
        }
        if (board.tickets.some(t => t.active)) throw new Error('仍有在途成员，请先核实其状态。');
        const coordinator: Coordinator = {
          member: `Task-Coordinate${crypto.randomUUID().slice(0, 8)}`,
          session: required(session, '主会话'), parent: required(parent, '父代理'), state: 'starting',
        };
        board.coordinator = coordinator;
        return coordinator;
      }, true) as Coordinator;
    },
    connectCoordinator(member, childSession) {
      edit.immediate(({ board }) => {
        const c = board.coordinator;
        if (!c || c.member !== member || c.state === 'stopped' || (c.childSession && c.childSession !== childSession)) {
          throw new Error('协调者授权失效或已绑定其他会话。');
        }
        c.childSession = required(childSession, '协调者会话');
        c.state = 'running';
      }, true);
    },
    stopCoordinator(member, reason) {
      edit.immediate(({ board }) => {
        const c = board.coordinator;
        if (!c || c.member !== member || c.state === 'stopped') throw new Error('该协调者不在运行中。');
        if (board.tickets.some(t => t.active)) throw new Error('请先核实并处理所有在途成员。');
        c.state = 'stopped';
        board.decisions.push(`${member} 已停止：${required(reason, '停止依据')}`);
      }, true);
    },
    updateTodo(member, change) {
      return mutate(({ board }) => {
        if (board.native) throw new Error('原生项目自动记录检查点，不能手动修改。');
        const coordinator = board.coordinator;
        const assignment = coordinator?.member === member && coordinator.state === 'running'
          ? undefined : activeTicket(board, member).active;
        const plans = board.todos ??= [];
        let plan = plans.find(p => p.member === member);
        if (!plan) {
          plan = { member, phase: assignment?.phase ?? 'coordinator', ticket: assignment?.id,
            updatedAt: Date.now(), list: [] } satisfies TeamPlan;
          plans.push(plan);
        }
        change(plan);
        plan.updatedAt = Date.now();
        return plan;
      });
    },
    message(message, feedbackIds) {
      edit.immediate(({ board }) => {
        const c = board.coordinator;
        if (!c || c.state === 'stopped') throw new Error('当前项目没有可联系的协调者。');
        const { from, to, kind, text, at } = message;
        if (kind === 'feedback' ? from !== c.parent || to !== c.member :
            kind === 'peer' ? from === to || ![from, to].every(id => id === c.member ||
              board.native?.groups?.some(g => g.lease?.member === id || g.previousLeases?.some(l => l.member === id)) ||
              board.tickets.some(t => t.active?.member === id || t.history.some(h => h.member === id))) :
            from !== c.member || to !== c.parent) throw new Error('消息不属于当前项目。');
        const messages = board.messages ??= [];
        if (feedbackIds?.length) {
          if (kind !== 'progress') throw new Error('只有发往主会话的进度汇报可以关联用户意见。');
          for (const id of feedbackIds) feedbackFor(board, id, 'progress').followUp = messages.length;
        }
        messages.push(kind === 'feedback' ? { from, to, text, at, kind, feedbackId: messages.length + 1 } : message);
        if (kind === 'question' || kind === 'progress') {
          (board.reports ??= []).push({ at, text, urgent: kind === 'question', key: `native:${from}:${at}` });
        }
      }, true);
    },
    addReport(report, member) {
      // The final notification can race with publication or the start of the next goal.
      return db.transaction(() => {
        const row = latest.get();
        if (!row) return false;
        const snapshot = decode(row);
        const board = snapshot.board;
        if ('layer' in board || board.coordinator?.member !== member || board.closed !== report.key.startsWith('final:')) return false;
        const reports = board.reports ??= [];
        if (reports.findLast(r => !r.key.startsWith('native:'))?.key === report.key) return false;
        reports.push(report);
        save.run(JSON.stringify(snapshot), row.id);
        return true;
      }).immediate();
    },
    start(goal, native) {
      db.transaction(() => {
        const row = latest.get();
        if (row && !decode(row).board.closed) throw new Error('已有未归档项目。');
        const snapshot: Snapshot = { board: boardFor(required(goal, '项目目标')) };
        if (native) {
          if (pathKey(realpathSync.native(native.root)) !== pathKey(root)) throw new Error('原生项目目录与控制库不匹配。');
          snapshot.board.native = { ...native, groups: [] };
        }
        insert.run(FORMAT, JSON.stringify(snapshot));
      }).immediate();
    },
    pause(paused) {
      mutate(({ board }) => { board.paused = paused; });
    },
    decide(note, feedbackIds) {
      mutate(({ board }) => {
        const index = board.decisions.push(required(note, '决策记录')) - 1;
        if (feedbackIds) for (const id of feedbackIds) feedbackFor(board, id, 'decide').decision = index;
      });
    },
    group(name, from, at) {
      mutate(({ board }) => {
        if (!board.native) throw new Error('任务组需要原生隔离模式。');
        addGroup(board.native, name, from, at);
      });
    },
    discard(name, reason) {
      mutate(({ board }) => discardGroup(board, name, required(reason, '淘汰理由')));
    },
    create(input) {
      return mutate(({ board }, goalId) => {
        const id = `G${goalId}T${board.tickets.length + 1}`;
        const spec = normalizeSpec(root, input, !!board.native);
        const tickets = byId(board);
        validateDependencies(tickets, id, spec.depends);
        if (spec.group) checkGroupDependencies(board, spec.group, spec.depends);
        board.tickets.push({ ...spec, id, status: prerequisitesDone(tickets, spec.depends, spec.group) ? 'ready' : 'pending',
          version: 1, failures: 0, history: [] });
        return id;
      });
    },
    revise(id, input) {
      mutate(({ board }) => {
        const ticket = getTicket(board, id);
        if (ticket.active || ticket.status === 'done' || ticket.status === 'cancelled' ||
            ticket.status === 'submitted' || ticket.status === 'approved' || blockedReview(ticket)) {
          throw new Error(`工单 ${id} 当前不可修订。`);
        }
        const mustReplan = ticket.status === 'escalated' || (ticket.status === 'rework' && ticket.failures >= 2);
        const spec = normalizeSpec(root, input, !!board.native);
        if (mustReplan && spec.brief.replace(/\s+/g, ' ') === ticket.brief.replace(/\s+/g, ' ')) {
          throw new Error(`工单 ${id} 必须在说明中写明失败诊断和调整后的方案。`);
        }
        const tickets = byId(board);
        validateDependencies(tickets, id, spec.depends);
        if (spec.group !== ticket.group) throw new Error('不能将已有工单迁移到其他任务组。');
        if (spec.group) checkGroupDependencies(board, spec.group, spec.depends);
        Object.assign(ticket, spec);
        ticket.version++;
        if (ticket.status !== 'blocked') {
          ticket.status = prerequisitesDone(tickets, ticket.depends, ticket.group) ? 'ready' : 'pending';
          delete ticket.reason;
        }
        if (mustReplan) board.decisions.push(`${id} v${ticket.version} 返工重排：${spec.brief}`);
      });
    },
    reserve(ids, session) {
      return mutate(({ board }) => {
        if (board.paused) throw new Error('项目已暂停派工。');
        if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) {
          throw new Error('请提供互不重复的工单编号。');
        }
        const owner = required(session, '会话编号');
        const c = board.coordinator;
        if ((board.native || c) && (c?.state !== 'running' || c.childSession !== owner)) {
          throw new Error('仅当前协调者会话可以派工。');
        }
        const tickets = byId(board);
        const locks = new Map<string | undefined, { id: string; keys: string[] }[]>();
        const starting = new Set<string>();
        const batch = new Map<string, GroupLease>();
        return ids.map(request => {
          const group = board.native?.groups?.find(g => g.name === request);
          const ticket = group ? reviewTarget(board, group) : tickets.get(request);
          if (!ticket) throw new Error(`找不到工单或任务组：${request}`);
          const id = ticket.id;
          if (ticket.group && !group) {
            const owner = groupOf(board, ticket.group);
            if (owner.status !== 'open' || owner.frozen || ticket.status === 'submitted') {
              throw new Error(`请用任务组 ${owner.name} 整体验收，不能单独签收 ${id}。`);
            }
            if (!owner.revision && !starting.has(owner.name)) {
              const peers = membersOf(board, owner.name);
              if (peers.some(t => t.active)) throw new Error('任务组分支正在创建，请等待本次派工完成。');
              if (peers.some(t => t.depends.some(key => {
                const parent = tickets.get(key)!;
                return parent.group !== owner.name &&
                  (parent.status !== 'done' || (owner.source && !owner.inputs?.includes(parent.group!)));
              }))) throw new Error('任务组基线仍有未集成的跨组依赖。');
              starting.add(owner.name);
            }
          }
          const phase = ticket.status === 'submitted' ? 'review' : ticket.status === 'approved' ? 'verify' : 'work';
          if (phase === 'verify' && board.tickets.some(t => t.status === 'verifying')) {
            throw new Error('一次只能验证一个集成候选版本。');
          }
          if (ticket.active || (phase === 'work' && !prerequisitesDone(tickets, ticket.depends, ticket.group)) ||
              (phase === 'work' && ticket.status !== 'ready' && !(ticket.status === 'rework' && ticket.failures === 1))) {
            throw new Error(`工单 ${id}（${ticket.status}）当前不能派发。`);
          }
          if (ticket.access === 'produce' && phase === 'work') {
            const keys = board.native ? ticket.resources.map(pathKey) : resourceKeys(ticket);
            let heldLocks = locks.get(ticket.group);
            if (!heldLocks) {
              heldLocks = [];
              for (const held of board.tickets) {
                if (held.group === ticket.group && holdsWriteLock(held)) {
                  heldLocks.push({ id: held.id, keys: board.native ? held.resources.map(pathKey) : resourceKeys(held) });
                }
              }
              locks.set(ticket.group, heldLocks);
            }
            for (const lock of heldLocks) {
              if (keys.some(key => lock.keys.some(held => overlaps(key, held)))) {
                throw new Error(`工单 ${id} 的写入资源与 ${lock.id} 冲突。`);
              }
            }
            heldLocks.push({ id, keys });
          }
          let lease: GroupLease | undefined;
          if (board.native) {
            const workGroup = group ?? groupOf(board, ticket.group);
            lease = batch.get(workGroup.name);
            if (!lease) {
              const old = workGroup.lease;
              if (old && old.state !== 'closed') throw new Error(`任务组 ${workGroup.name} 已有在途租约。`);
              if (old) (workGroup.previousLeases ??= []).push(old);
              const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
              const member = `${c!.member}.Task-Group${workGroup.name.slice(0, 4)}-${suffix}`;
              lease = { member, owner, generation: (old?.generation ?? 0) + 1, phase, state: 'granted' };
              workGroup.lease = lease;
              batch.set(workGroup.name, lease);
            }
          }
          const role = phase === 'work' ? ticket.role : ticket.reviewer;
          const name = allocateMember(memberBase(role, phase === 'work' ? ticket.taskSummary : ticket.reviewSummary));
          // OMP nests each child under its actual parent handle.
          const parent = lease?.member ?? c?.member;
          const active: Assignment = { id, member: parent ? `${parent}.${name}` : name, phase, session: owner, version: ticket.version, role };
          if (ticket.group) active.group = ticket.group;
          if (lease) active.generation = lease.generation;
          ticket.status = phase === 'work' ? 'running' : phase === 'review' ? 'reviewing' : 'verifying';
          delete ticket.reason;
          ticket.active = active;
          return active;
        });
      });
    },
    attachGroup(member, parent, sid, cwd, pid, isolation) {
      return mutate(({ board }) => {
        const { lease } = leaseFor(board, member);
        const session = required(sid, '任务组会话');
        if (lease.state !== 'granted' || parent !== lease.owner || sessionInUse(board, session)) {
          throw new Error(`组代理 ${member} 的父会话不匹配或租约已绑定。`);
        }
        const path = workspacePath(root, cwd);
        if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('组代理进程编号无效。');
        if (workspaceInUse(board, path)) throw new Error('任务组必须使用独立的执行目录。');
        Object.assign(lease, { sid: session, cwd: path, pid, state: 'active', isolation });
        return lease;
      });
    },
    startBatch(member, sid) {
      return mutate(({ board }) => {
        const { group, lease } = leaseFor(board, member);
        if (board.paused) throw new Error('项目已暂停派工。');
        if (lease.state !== 'active' || !sid || lease.sid !== sid || lease.dispatched) {
          throw new Error(`组代理 ${member} 未获授权或已开始派工。`);
        }
        const assignments = membersOf(board, group.name).flatMap(t => t.active ? [t.active] : []);
        for (const active of assignments) {
          if (assignmentLease(group, active) !== lease || !active.revision) {
            throw new Error('请先绑定本批派工的版本。');
          }
        }
        lease.dispatched = true;
        return assignments;
      });
    },
    bindExpert(member, parent, sid, cwd, isolation) {
      mutate(({ board }) => {
        const { ticket, active } = activeTicket(board, member);
        if (!board.native) throw new Error('仅原生任务组绑定专家会话。');
        const lease = assignmentLease(groupOf(board, ticket.group), active);
        const session = required(sid, '专家会话');
        if (lease.state !== 'active' || !lease.dispatched || lease.sid !== parent || active.sid || sessionInUse(board, session)) {
          throw new Error(`成员 ${member} 的父会话不匹配或专家会话已绑定。`);
        }
        const path = workspacePath(root, cwd);
        const sameWorkspace = pathKey(lease.cwd!) === pathKey(path);
        if (active.phase === 'work' ? !sameWorkspace : workspaceInUse(board, path)) {
          throw new Error('生产专家须继承本组目录，审阅和验证须使用独立的执行目录。');
        }
        active.sid = session;
        active.cwd = path;
        if (!sameWorkspace) active.isolation = isolation;
        nativeProgress(board, active, 'in_progress');
      });
    },
    bind(member, revision) {
      mutate(({ board }) => {
        const { active, ticket } = activeTicket(board, member);
        const native = board.native;
        if (!native || active.revision) throw new Error('无法绑定工作分支。');
        const group = groupOf(board, ticket.group);
        assignmentLease(group, active);
        if (active.phase === 'work') {
          if (!group.revision) {
            if (revision.base !== (group.source?.head ?? native.head) || revision.head !== revision.base) {
              throw new Error('分支起点已变化，请重新派工。');
            }
            group.revision = revision;
            if (!group.source) group.inputs = native.groups!.filter(g => g.status === 'done').map(g => g.name);
          }
          if (group.revision.branch !== revision.branch) throw new Error('不能为同组成员绑定其他分支。');
          if (group.revision.head !== revision.head || group.revision.base !== revision.base) {
            throw new Error('任务组当前版本已变化，请重新派工。');
          }
          active.revision = { ...group.revision };
          active.start = group.revision.head;
          return;
        }
        if (active.phase === 'review') {
          const frozen = group.frozen;
          if (!frozen || frozen.head !== revision.head || frozen.branch !== revision.branch || frozen.base !== revision.base) {
            throw new Error('复验版本与整组交付版本不匹配。');
          }
        } else {
          if (revision.base !== native.head) throw new Error('集成版本已变化，请重新派工。');
          group.candidate = revision;
        }
        active.revision = revision;
      });
    },
    checkpoint(member, sid, expected, head) {
      mutate(({ board }) => {
        const { ticket, active } = activeTicket(board, member);
        if (!board.native || active.phase !== 'work' || ticket.access !== 'produce') {
          throw new Error('仅原生生产派工可以保存检查点。');
        }
        const group = groupOf(board, ticket.group);
        requireExpert(group, active, sid);
        if (!active.revision || group.status !== 'open' || group.revision?.head !== expected) {
          throw new Error('任务组版本未绑定或已变化，不能保存检查点。');
        }
        const checkpoint = required(head, '检查点版本');
        if (checkpoint !== expected) {
          group.revision.head = checkpoint;
          (active.commits ??= []).push(checkpoint);
        }
        active.revision.head = checkpoint;
      });
    },
    report(member, result, expected, sid, finalHead) {
      mutate(({ board }) => {
        const { ticket, active } = activeTicket(board, member);
        const { outcome } = result;
        const native = board.native;
        const group = native ? groupOf(board, ticket.group) : undefined;
        const revision = active.revision;
        if (group) {
          requireExpert(group, active, sid);
          if (!revision || revision.head !== expected) throw new Error('工单版本未绑定或已变化。');
        }
        if (outcome !== 'blocked' && (active.phase === 'work' ? outcome !== 'submit' : outcome !== 'pass' && outcome !== 'reject')) {
          throw new Error(`成员 ${member} 的报告与派工阶段不符。`);
        }
        const summary = required(result.summary, '报告摘要');
        const evidence = strings(outcome === 'blocked' && result.evidence === undefined ? [] : result.evidence, '报告证据');
        if (outcome !== 'blocked' && !evidence.length) throw new Error('提交和验收结论必须附带可复核证据。');
        if (!native && ticket.access === 'produce' && (outcome === 'submit' || outcome === 'pass')) resourceKeys(ticket);
        if (group && outcome === 'submit' && !board.tickets.some(t => t !== ticket && t.group === group.name && t.active) &&
            finalHead !== group.revision!.head) throw new Error('最后交件的任务组版本未审计或已变化。');
        settle(board, ticket, { ...active, report: { outcome, summary, evidence } });
        switch (outcome) {
          case 'submit':
            ticket.status = 'submitted';
            if (group) {
              if (membersOf(board, group.name).every(t => t.status === 'submitted')) {
                group.frozen = { ...group.revision! };
              }
              refreshPending(board);
            }
            break;
          case 'blocked':
            ticket.status = 'blocked';
            ticket.reason = summary;
            if (group && active.phase !== 'work') {
              group.status = 'blocked';
              group.reason = summary;
            }
            break;
          case 'reject':
            if (group) returnGroup(board, group.name, summary);
            else reject(ticket, summary);
            break;
          case 'pass': {
            if (group && native && revision) {
              if (active.phase === 'review' && (revision.head !== revision.base || group.source && revision.head !== native.head)) {
                group.status = 'approved';
                ticket.status = 'approved';
                break;
              }
              if (active.phase === 'verify') {
                if (revision.base !== native.head) throw new Error('集成基线已变化，禁止签收旧版本。');
                native.head = revision.head;
                native.branch = revision.branch;
              }
              group.status = 'done';
              delete group.reason;
              for (const t of membersOf(board, group.name)) t.status = 'done';
            } else ticket.status = 'done';
            refreshPending(board);
            break;
          }
        }
      });
    },
    interrupt(member, message, conflict) {
      mutate(({ board }) => {
        const { ticket, active } = activeTicket(board, member);
        const reason = required(message, '停止依据');
        settle(board, ticket, { ...active, reason });
        if (ticket.group && active.phase !== 'work') {
          if (conflict && active.phase === 'verify') return returnGroup(board, ticket.group, reason, true);
          const group = groupOf(board, ticket.group);
          group.status = 'blocked';
          group.reason = reason;
        }
        ticket.status = 'blocked';
        ticket.reason = reason;
      });
    },
    unblock(id, message) {
      mutate(({ board }) => {
        const ticket = getTicket(board, id);
        if (ticket.status !== 'blocked') throw new Error(`工单 ${id} 不处于阻塞状态。`);
        const reason = required(message, '解除阻塞依据');
        const phase = ticket.history.at(-1)?.phase;
        ticket.status = phase === 'verify' ? 'approved' : phase === 'review' ? 'submitted'
          : prerequisitesDone(byId(board), ticket.depends, ticket.group) ? 'ready' : 'pending';
        if (ticket.group && phase !== 'work') {
          const group = groupOf(board, ticket.group);
          group.status = phase === 'verify' ? 'approved' : 'open';
          delete group.reason;
        }
        delete ticket.reason;
        board.decisions.push(`${id} 解除阻塞：${reason}`);
      });
    },
    cancel(id, message) {
      mutate(({ board }) => {
        const ticket = getTicket(board, id);
        if (ticket.active || ticket.status === 'done' || ticket.status === 'cancelled' ||
            ticket.history.some(entry => entry.report?.outcome === 'submit')) {
          throw new Error(`不能取消工单 ${id}：正在执行、已经提交或已经终结。`);
        }
        if (ticket.group) {
          const group = groupOf(board, ticket.group);
          if (group.status !== 'open' || group.frozen) throw new Error('任务组已冻结。');
        }
        const dependent = board.tickets.find(candidate => candidate.status !== 'cancelled' && candidate.depends.includes(id));
        if (dependent) throw new Error(`工单 ${dependent.id} 仍依赖 ${id}，不能取消。`);
        ticket.reason = required(message, '取消理由');
        ticket.status = 'cancelled';
      });
    },
    beginPublish() {
      return edit.immediate(({ board }) => {
        finishable(board);
        const native = board.native;
        if (!native) throw new Error('当前项目没有版本后端。');
        native.publishing = true;
        return native;
      }, true) as NativeGoal;
    },
    archiveConflict(firstTicket, currentMain, reason) {
      edit.immediate(({ board }) => {
        const native = board.native;
        // Ticket IDs include the goal ID, even if a later goal reuses a version backend.
        if (!native?.publishing || board.tickets[0]?.id !== firstTicket || !currentMain || currentMain === native.main) {
          throw new Error('项目已变更或不存在发布冲突，未归档。');
        }
        board.decisions.push(`发布冲突归档：${required(reason, '归档原因')}；main=${currentMain}；保留 ${native.branch}@${native.head}`);
        if (board.coordinator) board.coordinator.state = 'stopped';
        native.conflictingMain = currentMain;
        delete native.publishing;
        board.closed = true;
      }, true);
    },
    finish(published) {
      edit.immediate(({ board }) => {
        finishable(board);
        const native = board.native;
        if (native) {
          if (!native.publishing || published !== native.head) throw new Error('尚未确认发布结果。');
          native.published = published;
          delete native.publishing;
        } else if (published) throw new Error('当前项目没有版本后端。');
        if (board.coordinator) board.coordinator.state = 'stopped';
        board.closed = true;
      }, true);
    },
    close() { db.close(); },
  };
}
