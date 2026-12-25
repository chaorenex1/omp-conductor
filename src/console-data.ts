import { existsSync } from 'node:fs';
import type { Assignment, Board, GroupLease, RecordEntry, Revision, Status, Ticket, WorkGroup } from './model.ts';

export const statusLabel: Record<Status, string> = {
  pending: '等待依赖', ready: '可派发', running: '执行中', blocked: '阻塞', submitted: '待审',
  reviewing: '审阅中', approved: '待集成', verifying: '集成验证中', rework: '返工', escalated: '已升级', done: '已完成', cancelled: '已取消',
};
export const groupLabel: Record<WorkGroup['status'], string> = {
  open: '开放', reviewing: '审阅中', approved: '待集成', verifying: '集成验证中',
  blocked: '阻塞', done: '已完成', discarded: '已淘汰',
};
export const outcomeLabel = { submit: '已提交', pass: '通过', reject: '退回', blocked: '阻塞' };
export const noGoal = '尚未设置团队目标。请主代理先初始化团队。';
export const assignmentPhaseLabel = { work: '执行', review: '审阅', verify: '集成验证', coordinator: '协调者' };

const leaseState = { granted: '待启动', active: '已登记', closed: '已关闭' };

export function leaseLabel(lease: GroupLease): string {
  const pending = lease.state === 'closed' && lease.cwd && existsSync(lease.cwd);
  return `第 ${lease.generation} 代 · ${assignmentPhaseLabel[lease.phase]} · ${leaseState[lease.state]}${pending ? ' · 工作区待回收' : ''}`;
}

export function safeText(value: string): string {
  return value
    // Terminal control strings (including an unfinished string), then CSI and escape codes.
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c|$)/g, '')
    .replace(/(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x20-\x2f]*[\x30-\x7e]/g, '')
    .replace(/\r\n?|[\x85\u2028\u2029]/g, '\n')
    .replace(/[\t\x0b\x0c]/g, ' ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .toWellFormed();
}

export function clean(value: string): string {
  return safeText(value).replace(/\s+/g, ' ').trim();
}

export function ticketStatus(ticket: Ticket): string {
  return ticket.group && ticket.status === 'submitted' ? '已提交' : statusLabel[ticket.status];
}

export function ticketsByGroup(groups: readonly WorkGroup[], tickets: readonly Ticket[]): Map<string, Ticket[]> {
  const grouped = new Map<string, Ticket[]>();
  for (const group of groups) grouped.set(group.name, []);
  for (const ticket of tickets) if (ticket.group) grouped.get(ticket.group)?.push(ticket);
  return grouped;
}

export function reviewReady(group: WorkGroup, tickets: readonly Ticket[]): boolean {
  if (group.status !== 'open' || !group.revision || (group.lease && group.lease.state !== 'closed')) return false;
  let submitted = false;
  for (const ticket of tickets) {
    if (ticket.status === 'cancelled') continue;
    if (ticket.active || ticket.status !== 'submitted') return false;
    submitted = true;
  }
  return submitted;
}

export type ReviewRow =
  | { ticket: Ticket }
  | { entry: RecordEntry; group?: string }
  | { group: string; status: 'submitted' | 'reviewing' | 'approved' | 'verifying'; active?: Assignment; frozen?: Revision };

export function* ticketReviews(ticket: Ticket): Generator<ReviewRow> {
  if (['submitted', 'reviewing', 'approved', 'verifying'].includes(ticket.status)) yield { ticket };
  for (let i = ticket.history.length - 1; i >= 0; i--) {
    const entry = ticket.history[i];
    if (entry.phase !== 'work') yield { entry };
  }
}

export function* groupReviews(group: WorkGroup, tickets: readonly Ticket[]): Generator<ReviewRow> {
  const status = reviewReady(group, tickets) ? 'submitted' : group.status;
  if (status === 'submitted' || status === 'reviewing' || status === 'approved' || status === 'verifying') {
    const phase = status === 'reviewing' ? 'review' : status === 'verifying' ? 'verify' : undefined;
    const active = phase ? tickets.find(ticket => ticket.active?.phase === phase)?.active : undefined;
    yield { group: group.name, status, active, frozen: group.frozen };
  }
  const seen = new Set<string>();
  for (const ticket of tickets) {
    for (let i = ticket.history.length - 1; i >= 0; i--) {
      const entry = ticket.history[i];
      // A member handle identifies one review or verification attempt across the group.
      if (entry.phase === 'work' || seen.has(entry.member)) continue;
      seen.add(entry.member);
      yield { entry, group: group.name };
    }
  }
}

export function* reviews(board: Board, grouped?: ReadonlyMap<string, Ticket[]>): Generator<ReviewRow> {
  const groups = board.native?.groups ?? [];
  grouped ??= ticketsByGroup(groups, board.tickets);
  for (const group of groups) yield* groupReviews(group, grouped.get(group.name)!);
  for (const ticket of board.tickets) {
    if (!ticket.group || !grouped.has(ticket.group)) yield* ticketReviews(ticket);
  }
}

interface JobIdentity {
  id: string;
  type: string;
  agentId?: string;
  ownerId?: string;
}

export function jobBelongsTo(job: JobIdentity, member: string): boolean {
  const name = member.toLowerCase();
  const owns = (key?: string) => {
    const id = key?.toLowerCase();
    return id === name || id?.startsWith(`${name}.`);
  };
  if (owns(job.agentId) || owns(job.ownerId) || owns(job.id)) return true;
  // Follow-up turns can use a numbered job ID rather than the bare agent ID.
  const prefix = `${name}-`;
  const id = job.id.toLowerCase();
  return !job.agentId && job.type === 'task' && id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length));
}
