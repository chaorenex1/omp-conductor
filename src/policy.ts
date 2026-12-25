import { realpathSync } from 'node:fs';
import { editInspect } from '@oh-my-pi/pi-natives';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { resourcePath } from './store.ts';
import type { Assignment, Board, Ticket } from './model.ts';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { prompt, specialistPrompt } from './prompts.ts';
import { groupOf, membersOf } from './groups.ts';

export const management = ['project', 'group', 'ticket', 'board', 'task', 'write', 'team_todo', 'wait'];
export const reservedTools = ['project', 'group', 'ticket', 'handoff', 'team_todo'];

export function coordinator(board: Board, ctx: ExtensionContext) {
  const c = board.coordinator;
  const a = ctx.agent;
  return !!c && !board.closed && c.state === 'running' && a.kind === 'sub' && a.depth === 1 &&
    a.id === c.member && a.name === 'task' && a.parentId === c.parent && c.childSession === ctx.sessionManager.getSessionId();
}

export function assigned(board: Board, ctx: ExtensionContext) {
  const a = ctx.agent;
  const c = board.coordinator;
  if (board.closed || !c || c.state !== 'running' || a.kind !== 'sub') return;
  const ticket = active(board, a.id);
  const assignment = ticket?.active;
  if (!assignment || assignment.session !== c.childSession || assignment.role.toLowerCase() !== a.name) return;
  if (!board.native) return a.depth === 2 && a.parentId === c.member ? ticket : undefined;
  const lease = groupOf(board, assignment.group).lease;
  if (a.depth === 3 && lease?.state === 'active' && lease.member === a.parentId && lease.dispatched &&
      lease.generation === assignment.generation && assignment.sid === ctx.sessionManager.getSessionId() &&
      assignment.cwd && !relative(assignment.cwd, ctx.cwd)) return ticket;
}
const inspection = ['read', 'glob', 'grep', 'find', 'ast_grep', 'web_search', 'write', 'wait', 'handoff', 'yield'];
const noChild = ['project', 'group', 'ticket', 'board', 'task', 'ask', 'manage_skill', 'learn', 'new_context'];

export function workerTool(name: string, ticket: Ticket | undefined, native: boolean) {
  if (name === 'yield') return true;
  if (!ticket?.active || noChild.includes(name)) return false;
  if (name === 'team_todo') return true;
  if (native) {
    if (!ticket.active.revision || !ticket.active.sid) return false;
    if (inspection.includes(name) || name === 'lsp') return true;
    if (name === 'bash') return ticket.access === 'produce' && ticket.active.phase !== 'review';
    return ticket.active.phase === 'work' && ticket.access === 'produce' && ['edit', 'ast_edit'].includes(name);
  }
  return ticket.access === 'produce' && ticket.active.phase === 'work' || inspection.includes(name);
}

export function active(board: Board, member: string) {
  return board.tickets.find(t => t.active?.member === member);
}

export function peer(board: Board, session: string, target: string) {
  if (!target || !board.tickets.some(t => t.active?.session === session && t.active.member === target)) {
    throw new Error('只能联系本会话尚在执行的成员，不能广播、跨项目写入或唤醒已交件成员。');
  }
  return `agent://${target}`;
}

function inside(root: string, file: string) {
  const rel = relative(root, file);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// This confines direct edit/write requests. Production shells are trusted, not sandboxed.
export function checkWorkerPath(board: Board, ticket: Ticket, cwd: string, path: string, parent?: string) {
  const assignment = ticket.active!;
  if (path.startsWith('agent://')) {
    const member = path.slice(8).replace(/\?progress$/, '');
    if ((member === parent && parent) || (board.native && member === board.coordinator?.member)) return;
    if (member === assignment.member) throw new Error('不能向自己发送工作指令。');
    peer(board, assignment.session, member);
    return;
  }
  if (ticket.access !== 'produce' || assignment.phase !== 'work') throw new Error('此成员只读，write 仅限团队通信。');
  const root = realpathSync.native(cwd);
  const local = relative(cwd, resolve(cwd, path));
  const dest = resolve(root, resourcePath(root, local));
  if (!ticket.resources.some(resource => inside(resolve(root, resource), dest))) {
    throw new Error(`超出工单 ${ticket.id} 的可写范围：${path}`);
  }
}

// OMP's freeform edit variants have no top-level `path`. Inspect the actual
// script, including move destinations, rather than trusting a supplied path list.
export function editTargets(input: Record<string, unknown>) {
  const script = input.input;
  const mode = typeof script === 'string'
    ? /^\s*@@:open\s/.test(script) ? 'sloppy' : /^\s*\*\*\* Begin Patch/.test(script) ? 'apply_patch' : 'hashline'
    : 'old_string' in input ? 'replace' : 'patch';
  const inspection = editInspect(mode, JSON.stringify(input));
  const paths = new Set(inspection.paths);
  for (const op of inspection.fileOps) {
    paths.add(op.path);
    if (op.kind === 'move') {
      if (!op.to) throw new Error('缺少移动目标。');
      paths.add(op.to);
    }
  }
  if (!paths.size || [...paths].some(p => !p || p.includes('://'))) throw new Error('无法确定原生编辑范围。');
  return paths;
}

// Capture OMP's effective catalog before installing the same-name task wrapper.
export function catalog(description: string) {
  const lines = description.split('# Available Agents').at(-1) ?? '';
  return Object.fromEntries(Array.from(lines.matchAll(/^- `([\w.-]+)`(.*)$/gm), m => [m[1], m[2].trim()]));
}

export function batch(board: Board, assignments: Assignment[]) {
  return {
    context: JSON.stringify({ goal: board.goal, decisions: board.decisions, coordinator: board.coordinator?.member }),
    tasks: assignments.map(a => {
      const t = active(board, a.member)!;
      const review = a.phase !== 'work';
      const inputs = t.depends.map(id => {
        const dep = board.tickets.find(item => item.id === id)!;
        return { id, title: dep.title, reports: dep.history.filter(h => h.version === dep.version).map(h => h.report) };
      });
      const submission = t.history.findLast(h => h.version === a.version && h.report?.outcome === 'submit');
      const feedback = t.history.findLast(h => h.report?.outcome === 'reject');
      const group = t.group ? groupOf(board, t.group) : undefined;
      const collaborators = group && membersOf(board, group.name).map(item => {
        const work = item.history.findLast(h => h.version === item.version && h.report?.outcome === 'submit');
        return {
          id: item.id, title: item.title, resources: item.resources, member: work?.member ?? item.active?.member,
          ...(review ? { brief: item.brief, criteria: item.criteria, report: work?.report, commits: work?.commits } : {}),
        };
      });
      const contract = { title: t.title, brief: t.brief, criteria: t.criteria, resources: t.resources, inputs,
        group: group?.name, collaborators, groupFeedback: group?.reason,
        submission: review && !group ? submission?.report : undefined, feedback: feedback?.report,
        revision: a.revision, submittedRevision: review ? group?.frozen ?? submission?.revision : undefined,
        interruption: t.history.at(-1)?.reason,
        lastBlock: t.history.at(-1)?.report?.outcome === 'blocked' ? t.history.at(-1)?.report : undefined };
      return {
        name: a.member.slice(a.member.lastIndexOf('.') + 1), agent: a.role,
        solutionSpace: review ? prompt('templates/acceptance-purpose') : t.title,
        isolated: !!board.native && review,
        task: `${specialistPrompt(a.phase, t.access, !!board.native)}\n${JSON.stringify({
          ticket: t.id, version: a.version, member: a.member, phase: a.phase, ...contract,
        })}`,
      };
    }),
  };
}
