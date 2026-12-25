import { createHash } from 'node:crypto';
import { leaseLabel, reviewReady } from './console-data.ts';
import type { Board, Status, Store, TeamPlan, TeamReport, Ticket, WorkGroup } from './model.ts';

const probeMin = 100;
const probeMax = 2_000;
const quietPeriod = 750;
const maxBatch = 2_500;
// Ordinary model steps often arrive several seconds apart. Do not turn every
// individual tool call into a full transcript card. Urgent transitions bypass this.
const minimumReportGap = 30_000;
const ticketStatus: Record<Status, string> = {
  pending: '等待依赖', ready: '可派发', running: '执行中', blocked: '阻塞', submitted: '待审',
  reviewing: '审阅中', approved: '待集成', verifying: '验证中', rework: '返工',
  escalated: '已升级', done: '已验收', cancelled: '已取消',
};
const groupStatus: Record<WorkGroup['status'], string> = {
  open: '开放', reviewing: '审阅中', approved: '待集成', verifying: '验证中',
  blocked: '阻塞', done: '已完成', discarded: '已淘汰',
};

interface PlanDigest {
  done: string[];
  current: string[];
  next: string[];
}

const modeLabel = { final: '已结束', paused: '已暂停', publishing: '待发布', running: '运行中' };
type ProgressMode = keyof typeof modeLabel;

interface ProgressSnapshot {
  key: string;
  priorityKey: string;
  mode: ProgressMode;
  text: string;
  signals: Map<string, string>;
}

function clip(value: string, limit = 72): string {
  const text = value
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c|$)/g, '')
    .replace(/(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x20-\x2f]*[\x40-\x7e]/g, '')
    .replace(/\s+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return text.length > limit ? `${text.slice(0, limit).toWellFormed()}…` : text.toWellFormed();
}

function sample(items: readonly string[], limit = 2, total = items.length): string {
  const shown = items.length > limit ? items.slice(0, limit) : items;
  return shown.join('；') + (total > shown.length ? `；另 ${total - shown.length} 项` : '');
}

function newPlan(): PlanDigest {
  return { done: [], current: [], next: [] };
}

function digestPlan(plan: TeamPlan, current: boolean, digest: PlanDigest, blockers: Set<string>, signals: Map<string, string>) {
  const member = clip(plan.member.slice(plan.member.lastIndexOf('.') + 1), 48);
  for (const phase of plan.list) {
    for (const item of phase.items) {
      const label = `${plan.phase === 'coordinator' ? '' : `${member}：`}${clip(item.task, 48)}`;
      if (item.status === 'completed') digest.done.push(label);
      else if (current && item.status === 'in_progress') digest.current.push(label);
      else if (current && item.status === 'pending') digest.next.push(label);
      else if (current && item.status === 'blocked') {
        const detail = item.reason ? `${label}（${clip(item.reason)}）` : label;
        blockers.add(detail);
        signals.set(`todo:${JSON.stringify([plan.member, phase.phase, item.task])}`, `TODO 阻塞：${detail}`);
      }
    }
  }
}

function describePlan(plan: PlanDigest): string {
  const parts: string[] = [];
  if (plan.done.length) parts.push(`TODO 已完成 ${plan.done.length} 项（${sample(plan.done)}）`);
  if (plan.current.length) parts.push(`在办：${sample(plan.current)}`);
  if (plan.next.length) parts.push(`待办：${sample(plan.next)}`);
  return parts.join('；') || '暂无进行中的计划或完成项';
}

function snapshot(board: Board): ProgressSnapshot {
  const goal = board.native;
  const mode = board.closed ? 'final' : board.paused ? 'paused' : goal?.publishing ? 'publishing' : 'running';
  const coordinator = board.coordinator;
  const lines = [`团队进度｜${modeLabel[mode]} · ${clip(board.goal, 96)}`];
  const blockers = new Set<string>();
  const signals = new Map<string, string>();
  const coordinatorPlan = newPlan();
  const groups = new Map<string | undefined, { group?: WorkGroup; tickets: Ticket[]; plan: PlanDigest }>();
  const active = new Set<string>();
  const delivered = new Set<string>();
  const next: string[] = [];
  for (const group of goal?.groups ?? []) groups.set(group.name, { group, tickets: [], plan: newPlan() });
  for (const ticket of board.tickets) {
    let group = groups.get(ticket.group);
    if (!group) {
      group = { tickets: [], plan: newPlan() };
      groups.set(ticket.group, group);
    }
    group.tickets.push(ticket);
    if (ticket.active) active.add(ticket.active.member);
    let failureFound = false;
    for (let i = ticket.history.length - 1; i >= 0; i--) {
      const entry = ticket.history[i];
      const result = entry.report;
      if (entry.version === ticket.version && (result?.outcome === 'submit' || result?.outcome === 'pass')) delivered.add(entry.member);
      if (!failureFound && (result?.outcome === 'reject' || result?.outcome === 'blocked')) {
        const label = result.outcome === 'reject' ? '验收拒绝' : '工单阻塞';
        // A member may hand off only once; keep the event visible if work was already re-dispatched.
        signals.set(`handoff:${entry.member}`, `${label} ${ticket.id}：${clip(result.summary)}`);
        failureFound = true;
      }
    }
    if (ticket.status === 'blocked' || ticket.status === 'rework' || ticket.status === 'escalated') {
      const detail = `${ticket.id} ${ticketStatus[ticket.status]}${ticket.reason ? `：${clip(ticket.reason)}` : ''}`;
      blockers.add(detail);
      signals.set(`ticket:${ticket.id}`, detail);
    } else if (ticket.status === 'done' && !ticket.group) {
      signals.set(`ticket:${ticket.id}`, `工单 ${ticket.id} 已验收：${clip(ticket.title, 48)}`);
    }
  }

  for (const plan of board.todos ?? []) {
    if (plan.phase === 'coordinator' && plan.member === coordinator?.member) {
      digestPlan(plan, !board.closed && coordinator.state !== 'stopped', coordinatorPlan, blockers, signals);
    } else if (active.has(plan.member) || delivered.has(plan.member)) {
      const group = groups.get(plan.group);
      if (group) digestPlan(plan, active.has(plan.member), group.plan, blockers, signals);
    }
  }
  if (coordinator) {
    const state = board.closed ? '（项目已结束）' : coordinator.state === 'stopped' ? '已停止' : coordinator.state === 'starting' ? '启动中' : '运行中';
    lines.push(`协调者 ${state} · ${clip(coordinator.member, 48)}：${describePlan(coordinatorPlan)}`);
    if (coordinator.state === 'stopped') signals.set('coordinator', '协调者已停止');
  } else lines.push('协调者：未启动');

  for (const [name, { group, tickets, plan }] of groups) {
    const label = name ? `任务组 ${clip(name, 48)}` : goal ? '未分组' : '本地团队';
    const accepted: string[] = [];
    const current: string[] = [];
    const statusCounts = new Map<Status, number>();
    let done = 0;
    let unfinished = 0;
    for (const ticket of tickets) {
      if (ticket.status === 'cancelled') continue;
      if (ticket.status === 'done') {
        if (++done <= 2) accepted.push(`${ticket.id} ${clip(ticket.title, 40)}`);
        continue;
      }
      if (++unfinished <= 2) {
        const member = ticket.active?.member;
        const owner = member ? ` · ${clip(group?.lease ? member.slice(member.lastIndexOf('.') + 1) : member, 48)}` : '';
        current.push(`${ticket.id} ${clip(ticket.title, 40)}（${ticketStatus[ticket.status]}${owner}）`);
      }
      statusCounts.set(ticket.status, (statusCounts.get(ticket.status) ?? 0) + 1);
      if (ticket.status === 'ready') next.push(`派发 ${ticket.id}`);
      else if (ticket.status === 'rework') next.push(`重新安排 ${ticket.id} 返工`);
    }
    const states = [...statusCounts].map(([status, count]) => `${ticketStatus[status]} ${count}`).join('，');
    lines.push(`${label}${group ? ` · ${groupStatus[group.status]}` : ''}：工单已验收 ${done}/${done + unfinished}` +
      `${done ? `（${sample(accepted, 2, done)}）` : ''}${unfinished ? `；${states}；${sample(current, 2, unfinished)}` : ''}`);
    if (group?.lease) lines.push(`  组租约 ${clip(group.lease.member, 100)}：${leaseLabel(group.lease)}`);
    if (plan.done.length || plan.current.length || plan.next.length) lines.push(`  ${describePlan(plan)}`);
    if (group?.status === 'done') signals.set(`group:${name}`, `${label} 已完成`);
    if (group?.status === 'blocked') {
      const detail = `${label} 阻塞${group.reason ? `：${clip(group.reason)}` : ''}`;
      blockers.add(detail);
      signals.set(`group:${name}`, detail);
    }
    if (group?.status === 'approved') next.push(`安排 ${label} 的集成验证`);
    if (group ? reviewReady(group, tickets) : statusCounts.has('submitted')) {
      next.push(`安排 ${label} 的独立审阅`);
    }
  }

  let feedback: string | undefined;
  let question: string | undefined;
  let feedbackIndex = -1;
  let questionIndex = -1;
  const messages = board.messages ?? [];
  for (let i = messages.length - 1; i >= 0 && (!feedback || !question); i--) {
    const message = messages[i];
    if (!feedback && message.kind === 'feedback') {
      feedback = clip(message.text, 120);
      if (message.to === coordinator?.member) feedbackIndex = i;
      signals.set(`feedback:${i}`, `收到用户意见：${feedback}`);
    } else if (!question && message.kind === 'question' && message.from === coordinator?.member && message.to === coordinator.parent) {
      question = clip(message.text, 120);
      questionIndex = i;
      signals.set(`question:${i}`, `协调者提问：${question}`);
    }
  }
  if (goal?.published) lines.push(`已发布：${clip(goal.published)}`);
  if (goal?.conflictingMain) lines.push(`发布冲突：未发布，已保留 ${clip(goal.branch)}@${clip(goal.head)}`);
  if (blockers.size) lines.push(`阻塞或返工：${sample([...blockers], 3)}`);
  if (feedback) lines.push(`最近用户意见：${feedback}`);
  if (question && !board.closed) {
    const label = feedbackIndex > questionIndex ? '最近提问（已有新意见，待核实是否解决）' : '用户待决（最近提问）';
    lines.push(`${label}：${question}`);
  }
  if (board.decisions.length) lines.push(`最新决策：${clip(board.decisions.at(-1)!, 120)}`);
  if (board.closed) lines.push('下一步：无，项目已结束。');
  else if (board.paused) lines.push('下一步：等待恢复；暂停期间不新增派工。');
  else if (coordinator?.state === 'stopped') lines.push('下一步：确认停止原因后再决定是否恢复团队。');
  else if (goal?.publishing) lines.push('下一步：确认发布结果。');
  else if (blockers.size) lines.push(`下一步：先处理阻塞或返工${next.length ? `；${sample(next)}` : ''}。`);
  else if (next.length) lines.push(`下一步：${sample(next)}。`);
  else if (coordinatorPlan.next.length) lines.push(`下一步：${sample(coordinatorPlan.next)}。`);
  else if (!board.tickets.length) lines.push('下一步：拆解目标并建立工单。');
  else if (board.tickets.every(ticket => ticket.status === 'done' || ticket.status === 'cancelled')) lines.push('下一步：确认交付并归档项目。');
  else lines.push('下一步：跟踪在途事项和工单依赖。');

  const text = lines.join('\n');
  // Neither the report log nor the clock fields participate in deduplication.
  const priorityKey = createHash('sha256').update(JSON.stringify([...signals])).digest('hex');
  const contentKey = createHash('sha256').update(JSON.stringify([coordinator?.member, text])).digest('hex');
  return { key: `${mode}:${priorityKey}:${contentKey}`, priorityKey, mode, text, signals };
}

function asReport(update: ProgressSnapshot, urgent: boolean, changes: readonly string[] = []): TeamReport {
  const text = changes.length ? `${update.text}\n关键变化：${sample(changes, 4)}` : update.text;
  return { key: update.key, text, urgent, at: Date.now() };
}

export function progressSummary(board: Board): TeamReport {
  const update = snapshot(board);
  return asReport(update, board.closed || board.paused || update.signals.size > 0);
}

export function watchProgress(store: Store, member: string, send: (report: TeamReport) => void): () => void {
  let revision: number | undefined;
  let previous: ProgressSnapshot | undefined;
  let sentKey: string | undefined;
  let nextOrdinary = 0;
  let pending: ProgressSnapshot | undefined;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let batchTimer: ReturnType<typeof setTimeout> | undefined;
  let delay = probeMin;
  let disposed = false;

  function clearBatch() {
    clearTimeout(quietTimer);
    clearTimeout(batchTimer);
    quietTimer = batchTimer = undefined;
    pending = undefined;
  }

  function dispose() {
    disposed = true;
    clearTimeout(probeTimer);
    clearBatch();
  }

  function deliver(report: TeamReport) {
    clearBatch();
    sentKey = report.key;
    nextOrdinary = report.at + minimumReportGap;
    if (store.addReport(report, member)) send(report);
  }

  function refresh(): boolean {
    const current = store.revision();
    if (current === revision) return false;
    revision = current;
    const board = store.view();
    if (!board.goal || board.coordinator?.member !== member) {
      dispose();
      return false;
    }
    if (board.closed) {
      dispose();
      deliver(progressSummary(board));
      return false;
    }
    const update = snapshot(board);
    const before = previous;
    previous = update;
    if (!before) {
      const last = board.reports?.findLast(report => !report.key.startsWith('native:'));
      sentKey = last?.key;
      if (last) nextOrdinary = last.at + minimumReportGap;
    }
    if (update.key === sentKey) {
      if (pending) clearBatch();
      if (board.coordinator.state === 'stopped') dispose();
      return false;
    }
    if (update.key === before?.key) return false;

    const changes: string[] = [];
    const [reportedMode, reportedPriority] = before || !sentKey ? [] : sentKey.split(':', 2);
    const previousMode = before?.mode ?? reportedMode;
    if (previousMode && update.mode !== previousMode) {
      changes.push(update.mode === 'running' && previousMode === 'paused' ? '团队已恢复' : `状态变更：${modeLabel[update.mode]}`);
    } else if (!previousMode && board.paused) changes.push('团队已暂停');
    if (update.priorityKey !== reportedPriority) {
      for (const [id, description] of update.signals) {
        if (before?.signals.get(id) !== description) changes.push(description);
      }
    }
    if (changes.length || board.coordinator.state === 'stopped') deliver(asReport(update, true, changes));
    else {
      pending = update;
      clearTimeout(quietTimer);
      const gap = Math.min(minimumReportGap, nextOrdinary - Date.now());
      quietTimer = setTimeout(flush, Math.max(quietPeriod, gap), false);
      quietTimer.unref();
      if (!batchTimer) {
        batchTimer = setTimeout(flush, Math.max(maxBatch, gap), true);
        batchTimer.unref();
      }
    }
    if (board.coordinator.state === 'stopped') dispose();
    return true;
  }

  function schedule(next: number) {
    if (disposed) return;
    clearTimeout(probeTimer);
    delay = next;
    probeTimer = setTimeout(poll, delay);
    probeTimer.unref();
  }

  function poll() {
    schedule(refresh() ? probeMin : Math.min(delay * 2, probeMax));
  }

  function flush(force: boolean) {
    // Catch writes since the last probe before publishing a possibly stale batch.
    const changed = refresh();
    if (changed) schedule(probeMin);
    if (pending && (force || !changed)) deliver(asReport(pending, false));
  }

  refresh();
  schedule(probeMin);
  return dispose;
}
