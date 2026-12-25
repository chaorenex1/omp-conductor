import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { registerFiles, type FileRoute } from './files.ts';
import { audit, candidate, client, commit, fork, Refusal, scope, unique, type Call } from './layerfs.ts';
import type { Assignment, Report, Revision, Store, Ticket } from './model.ts';
import { active } from './policy.ts';
import { groupOf, groupScope } from './groups.ts';
import { prompt } from './prompts.ts';

// Complete preparation before invoking OMP: no member may start on an unbound branch.
export async function prepare(store: Store, assignments: Assignment[]) {
  const board = store.view();
  if (!board.layer) return;
  const layer = board.layer;
  const call = client(layer.project);
  for (const a of assignments) {
    try {
      const t = active(board, a.member)!;
      const group = groupOf(board, t.group);
      let version: Revision;
      if (a.phase === 'work') {
        group.revision ??= await fork(call, group.source ?? layer, unique(group.name));
        version = group.revision;
      } else {
        const frozen = group.frozen!;
        const scope = groupScope(board, t);
        if (a.phase === 'review') {
          if (commit(await call(['branch', 'get', frozen.branch])) !== frozen.head) {
            throw new Error('分支存在未确认的修改，拒绝验收。');
          }
          await audit(call, scope, frozen);
          version = frozen;
        } else {
          version = group.candidate?.base === layer.head ? group.candidate : await candidate(call, layer, scope, frozen);
        }
      }
      store.bind(a.member, version);
      a.revision = version;
    } catch (err) {
      for (const other of assignments) {
        if (active(store.view(), other.member)) store.interrupt(other.member, `派工前准备失败 ${a.id}: ${String(err)}`,
          other === a && err instanceof Refusal && err.code === 'Conflict');
      }
      throw err;
    }
  }
}

// Serialize mutations with handoff; immutable reads need no lock. The DB checks the version again on settlement.
const busy = new WeakMap<Store, Set<string>>();
async function exclusive<T>(store: Store, member: string, run: () => Promise<T>): Promise<T> {
  let members = busy.get(store);
  if (!members) busy.set(store, members = new Set());
  if (members.has(member)) throw new Error('此成员仍在写入或交付，请等待完成。');
  members.add(member);
  try { return await run(); } finally { members.delete(member); }
}

function context(store: Store, member: string) {
  const board = store.view();
  const ticket = active(board, member);
  const a = ticket?.active;
  if (!board.layer || !ticket || !a?.revision) throw new Error('没有当前成员的 LayerFS 授权。');
  const revision = a.phase === 'work' ? groupOf(board, ticket.group).revision! : a.revision;
  return { ticket, phase: a.phase, revision, assignment: a, call: client(board.layer.project, member.toLowerCase()) };
}

function recordWrite(store: Store, member: string, answer: Record<string, unknown>) {
  const head = commit(answer);
  if (answer.overwritten_count || (Array.isArray(answer.overwritten) && answer.overwritten.length)) {
    throw new Refusal('Conflict', 'LayerFS 自动覆盖了并发变更，拒绝确认该分支。');
  }
  if (!answer.unchanged) store.advance(member, commit({ commit: answer.parent }), head);
  return head;
}

// A read of another file must not silently authorize replacing a concurrently changed file.
const observed = new WeakMap<Store, Map<string, Map<string, string>>>();
export function files(store: Store, member: string): FileRoute {
  const { ticket, phase, revision, assignment, call } = context(store, member);
  let members = observed.get(store);
  if (!members) observed.set(store, members = new Map());
  let seen = members.get(member);
  if (!seen) members.set(member, seen = new Map());
  return {
    branch: revision.branch, at: revision.head,
    writable(path) {
      if (phase !== 'work') throw new Error('审阅成员不可修改交付内容。');
      scope(ticket, path);
    },
    async call(args, input) {
      const [, op, branch, path] = args;
      if (args[0] !== 'file' || branch !== revision.branch) throw new Error('不可访问未授权的分支。');
      if (['read', 'list', 'stat', 'glob', 'grep'].includes(op)) {
        const value = await call(args, input);
        if (op === 'read' && phase === 'work') seen.set(path, revision.head);
        return value;
      }
      if (phase !== 'work' || ticket.access !== 'produce' || !['write', 'edit'].includes(op)) {
        throw new Error('当前成员仅可读取分支。');
      }
      return exclusive(store, member, async () => {
        const guard = seen.get(path) ?? assignment.start ?? assignment.revision!.head;
        const value = await call([...args, '--unchanged-since', guard, '--detail'], input);
        seen.set(path, recordWrite(store, member, value));
        return value;
      });
    },
  };
}

async function execute(call: Call, revision: Revision, command: string, worker?: Ticket, signal?: AbortSignal) {
  const name = unique('exec');
  const mount = await call(['workspace', 'mount', revision.branch, '--host', '--name', name, '--detail']);
  const ws = `host:${name}`;
  if (mount.workspace !== ws) throw new Error(`挂载结果未知：${ws}`);
  let discard = true;
  try {
    if (!worker && commit(mount) !== revision.head) throw new Error('集成候选已移动，未执行验证命令。');
    signal?.throwIfAborted();
    const cancel = () => { void call(['workspace', 'cancel', ws]).catch(() => { /* unmount still checks for active jobs */ }); };
    signal?.addEventListener('abort', cancel, { once: true });
    let result;
    try { result = await call(['workspace', 'exec', ws, 'bash -s', '--stdin'], command); }
    finally { signal?.removeEventListener('abort', cancel); }
    signal?.throwIfAborted();
    if (typeof result.exit_code !== 'number' || result.cancelled || result.output_held) {
      throw new Error(`命令未正常结束或仍有后台进程：${ws}`);
    }
    // Test output must never enter the snapshot that the validator is reviewing.
    if (!worker) return { result };
    // Reject out-of-scope writes while still private, before any teammate can see them.
    await audit(call, worker, revision, ws);
    signal?.throwIfAborted();
    discard = false;
    try {
      const receipt = await call(['workspace', 'commit', ws, '--detail', '-m', `Conductor ${worker.id}`]);
      return { result, receipt };
    } catch (err) {
      if (err instanceof Refusal && err.code === 'Conflict') discard = true;
      throw err;
    }
  } finally {
    // A refusal or lost reply during commit must not silently discard dirty data.
    await call(['workspace', 'unmount', ws, ...(discard ? ['--discard'] : [])]);
  }
}

export function shell(store: Store, member: string, command: string, signal?: AbortSignal) {
  return exclusive(store, member, async () => {
    const { ticket, phase, revision, call } = context(store, member);
    if (phase === 'review' || ticket.access !== 'produce') throw new Error('只读成员不可执行命令。');
    const { result, receipt } = await execute(call, revision, command, phase === 'work' ? ticket : undefined, signal);
    if (receipt) recordWrite(store, member, receipt);
    return result;
  });
}

export async function handoff(store: Store, member: string, report: Report) {
  if (!store.view().layer) return store.report(member, report);
  return exclusive(store, member, async () => {
    const { assignment } = context(store, member);
    // Personal evidence identifies the member's commits, not exclusive ownership of the shared tree.
    store.report(member, report, assignment.revision!.head);
    observed.get(store)?.delete(member);
    return assignment.revision;
  });
}

export function registerWorkspace(pi: ExtensionAPI, open: (cwd: string) => Store) {
  registerFiles(pi, (ctx: ExtensionContext) => files(open(ctx.cwd), ctx.agent.id));
  const z = pi.zod;
  const parameters = z.object({ command: z.string(), timeout: z.number().positive().nullable().optional() });
  pi.registerTool<typeof parameters>({
    name: 'bash', label: 'LayerFS Bash', approval: 'exec', loadMode: 'essential', parameters,
    description: prompt('tools/bash'),
    async execute(_id, { command, timeout }, signal, _update, ctx) {
      const cancel = timeout ? AbortSignal.timeout(Math.ceil(timeout * 1000)) : undefined;
      const result = await shell(open(ctx.cwd), ctx.agent.id, command, cancel && signal ? AbortSignal.any([cancel, signal]) : cancel ?? signal);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result, isError: result.exit_code !== 0 };
    },
  });
}
