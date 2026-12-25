import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { Database } from 'bun:sqlite';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { groupOf, groupScope, membersOf } from './groups.ts';
import type { Assignment, Board, NativeGoal, Report, Revision, Store } from './model.ts';
import { auditNative, candidateNative, captureNative, checkoutNative, NativeConflict } from './native-git.ts';
import { active, assigned } from './policy.ts';
import { takeIsolation } from './isolation.ts';

export function projectRoot(cwd: string) {
  return process.env.OMP_CONDUCTOR_ROOT || cwd;
}

export function groupSession(board: Board, ctx: ExtensionContext) {
  const c = board.coordinator;
  const a = ctx.agent;
  if (board.closed || !c || c.state !== 'running' || a.depth !== 2 || a.kind !== 'sub' ||
      a.name !== 'task' || a.parentId !== c.member) return;
  return board.native?.groups?.find(({ lease }) => lease?.member === a.id && lease.owner === c.childSession &&
    lease.state !== 'granted' && lease.sid === ctx.sessionManager.getSessionId() && lease.cwd && !relative(lease.cwd, ctx.cwd));
}

// Bind the entire batch before allowing OMP to start any isolated member.
export async function prepareNative(store: Store, assignments: Assignment[]) {
  const board = store.view();
  for (const a of assignments) {
    try {
      store.bind(a.member, await prepareRevision(board, a));
    } catch (error) {
      for (const other of assignments) {
        if (active(store.view(), other.member)) store.interrupt(other.member,
          `派工前准备失败 ${a.id}: ${String(error)}`, other === a && error instanceof NativeConflict);
      }
      throw error;
    }
  }
}

async function prepareRevision(board: Board, a: Assignment): Promise<Revision> {
  const goal = board.native!;
  const group = groupOf(board, a.group);
  if (a.phase === 'work') {
    const start = group.source?.head ?? goal.head;
    return group.revision ??= { branch: group.name, base: start, head: start };
  }
  const frozen = group.frozen!;
  const { resources } = groupScope(board, active(board, a.member)!);
  if (a.phase === 'review') {
    await auditNative(goal, frozen.base, frozen.head, resources);
    return frozen;
  }
  return group.candidate?.base === goal.head ? group.candidate : candidateNative(goal, frozen, resources);
}

// Only replace a checkout bearing OMP's live owner marker for this exact task.
// No path inferred from a ticket or a model parameter is a deletion authority.
function attest(ctx: ExtensionContext, goal: NativeGoal) {
  const cwd = realpathSync.native(ctx.cwd);
  const base = dirname(cwd);
  if (relative(ctx.cwd, cwd) || basename(cwd) !== 'm' || !/^t[0-9a-f]{9}$/.test(basename(base)) ||
      !relative(goal.root, cwd) || !relative(goal.repo, cwd)) throw new Error('没有可确认的 OMP 隔离工作区。');
  const owner = JSON.parse(readFileSync(join(base, '.omp-isolation-owner.json'), 'utf8'));
  if (owner.id !== ctx.agent.id || owner.pid !== process.pid) throw new Error('OMP 工作区所有者与当前任务不符。');
  const journal = process.env.OMP_CONDUCTOR_CLEANUP;
  if (journal) writeFileSync(join(journal, `${crypto.randomUUID()}.json`), JSON.stringify({ ...owner, cwd }), { flag: 'wx' });
  return takeIsolation(cwd, ctx.agent.id);
}

export async function enterNative(store: Store, board: Board, ctx: ExtensionContext) {
  const goal = board.native!;
  const a = ctx.agent;
  const sid = ctx.sessionManager.getSessionId();
  const c = board.coordinator;
  if (board.closed || c?.state !== 'running' || !c.childSession) throw new Error('没有活动的总协调者。');
  if (a.depth === 2 && a.parentId === c.member && a.name === 'task') {
    const group = goal.groups?.find(g => g.lease?.member === a.id);
    const version = group && membersOf(board, group.name).find(t => t.active)?.active?.revision;
    if (!group || group.lease?.state !== 'granted' || !version) throw new Error('没有待认领的任务组版本。');
    const receipt = attest(ctx, goal);
    store.attachGroup(a.id, c.childSession, sid, ctx.cwd, process.pid, receipt);
    await checkoutNative(goal, version.head, ctx.cwd);
    return 'group';
  }
  const assignment = active(board, a.id)?.active;
  const lease = assignment && groupOf(board, assignment.group).lease;
  if (a.depth !== 3 || !assignment?.revision || assignment.role.toLowerCase() !== a.name ||
      !lease?.sid || lease.member !== a.parentId || !lease.dispatched) throw new Error('没有匹配的组级派工授权。');
  let receipt;
  if (assignment.phase !== 'work') {
    receipt = attest(ctx, goal);
    if (lease.cwd === ctx.cwd) throw new Error('验收必须在独立工作区进行。');
    await checkoutNative(goal, assignment.revision.head, ctx.cwd);
  }
  store.bindExpert(a.id, lease.sid, sid, ctx.cwd, receipt);
  return 'expert';
}

// Independent OMP workers can run on different threads. SQLite releases this
// advisory lock on process death. Never hold the shared Board during Git I/O.
async function serialized<T>(goal: NativeGoal, group: string, run: () => Promise<T>) {
  const lock = new Database(join(dirname(goal.repo), `wave-${group}.lock`));
  const start = Date.now();
  try {
    lock.exec('PRAGMA busy_timeout=0');
    for (;;) {
      try { lock.exec('BEGIN IMMEDIATE'); break; }
      catch (err) {
        if (!(err instanceof Error) || !('code' in err) || err.code !== 'SQLITE_BUSY' || Date.now() - start > 60000) throw err;
        await Bun.sleep(30);
      }
    }
    return await run();
  } finally { lock.close(); }
}

// Save only this member's resources. Parallel changes remain private to the
// corresponding assignment until its own checkpoint or handoff.
export async function checkpointNative(store: Store, ctx: ExtensionContext) {
  return save(store, ctx);
}

export async function deliverNative(store: Store, ctx: ExtensionContext, report: Report) {
  return save(store, ctx, report);
}

async function save(store: Store, ctx: ExtensionContext, report?: Report) {
  const initial = store.view();
  const name = assigned(initial, ctx)?.group;
  if (!initial.native || !name) throw new Error('没有可用的组级租约。');
  return serialized(initial.native, name, async () => {
    const board = store.view();
    const ticket = assigned(board, ctx);
    const a = ticket?.active;
    const goal = board.native;
    if (!goal || !ticket || !a?.revision || !a.sid) throw new Error('交件会话或租约已失效。');
    const group = groupOf(board, name);
    const revision = { ...a.revision };
    let finalHead: string | undefined;
    if (a.phase === 'work') {
      let head = group.revision!.head;
      if (ticket.access === 'produce') {
        const snapshot = await captureNative(goal, ctx.cwd, head, ticket.resources);
        if (snapshot !== head) {
          store.checkpoint(a.member, a.sid, head, snapshot);
          revision.head = head = snapshot;
        }
      }
      if (report?.outcome === 'submit' && !membersOf(board, name).some(t => t.active && t.id !== ticket.id)) {
        if (await captureNative(goal, ctx.cwd, head) !== head) throw new Error('工作区仍有未认领的变更或已交件内容发生漂移，请核实完整差异。');
        await auditNative(goal, group.revision!.base, head, groupScope(board, ticket).resources);
        finalHead = head;
      }
    } else if (report?.outcome === 'pass' && await captureNative(goal, ctx.cwd, revision.head) !== revision.head) {
      throw new Error('独立验收目录已偏离指定版本，请还原后重新验证。');
    }
    if (report) store.report(a.member, report, revision.head, a.sid, finalHead);
    return revision;
  });
}
