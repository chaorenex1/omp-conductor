import { type CardBlock, type Fields, fields, heading, line, list, pathText, revision, text } from './tool-card.ts';
import { evidenceBlocks, facts, fileBlocks, groupBlocks, planBlocks, roleBlocks, roleSourceLabel, ticketBlocks } from './tool-layouts.ts';
import { safeText } from './text.ts';

const proseFields: Readonly<Record<string, string>> = {
  summary: '摘要', evidence: '证据', evidencePreview: '证据摘要', task: '步骤', constraints: '全局约束',
  exclusions: '排除项', reason: '原因', text: '正文', nextStep: '下一步',
};
const detailNames: Readonly<Record<string, string>> = {
  ...proseFields,
  teams: '团队', executions: '实际执行', history: '历史', report: '原报告',
  groups: '分组', tickets: '工单', active: '当前尝试', handoffs: '交件', plans: '个人计划', plan: '个人计划', list: '阶段',
  tools: '声明工具', roles: '角色定义', goal: '当前目标', goalPlan: '目标计划', conditions: '成员条件', goalSource: '目标来源',
  userConditions: '用户条件', requiredChecks: '必需检查', paths: '路径', jobActivity: '原生作业', jobs: '原生作业',
  ompTasks: '工具活动', members: '团队成员', items: '条目', commitments: '旧版承诺', receipt: '操作回执', result: '结果',
  operations: '分支操作', operation: '分支操作', conflicts: '冲突', collaboration: '文件协作', draft: '草稿', delivery: '工作树交付',
  checks: '检查记录', workspace: '团队工作区', source: '来源', completion: '完成记录', blockers: '阻塞',
  restorationBlockers: '恢复阻塞', branches: '分支',
};
const goalSources: Readonly<Record<string, string>> = { startup: '启动要求', feedback: '用户反馈', legacy: '历史记录' };
const reportReasons: Readonly<Record<string, string>> = { interval: '定时汇报', blocker: '报告阻塞', milestone: '里程碑', manual: '手动汇报' };
const checkOutcomes: Readonly<Record<string, string>> = { passed: '通过', failed: '失败', skipped: '未运行', blocked: '受阻', cancelled: '取消' };
const handoffOutcomes: Readonly<Record<string, string>> = { ready: '中间交件', submit: '最终交件', blocked: '阻塞报告' };
const baselineExclusions: Readonly<Record<string, string>> = {
  'Nested Git repository': '嵌套 Git 仓库', 'Symlink, junction or special file': '符号链接、目录联接或特殊文件',
};

function translated(names: Readonly<Record<string, string>>, value: unknown) {
  const key = text(value);
  return Object.hasOwn(names, key) ? names[key]! : '';
}

function dateText(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : '';
}

function shortVersion(value: unknown) {
  const ref = text(value);
  return /^[\da-f]{32,}$/i.test(ref) ? `${ref.slice(0, 12)}…` : ref;
}

function section(blocks: CardBlock[], title: string, content: CardBlock[]) {
  if (content.length) blocks.push(heading(title), ...content);
}

function goalSource(value: unknown) {
  const source = fields(value);
  return [translated(goalSources, source.kind), source.feedbackId !== undefined ? `#${text(source.feedbackId)}` : ''].filter(Boolean).join(' ');
}

function pagePath(raw: unknown) {
  if (!Array.isArray(raw)) return '';
  if (!raw.length) return '完整查询结果';
  const parts = raw.map(value => typeof value === 'number' ? `第 ${value + 1} 项` : translated(detailNames, value));
  return parts.every(Boolean) ? parts.join(' › ') : '';
}

function pageBlocks(data: Fields, args: Fields, blocks: CardBlock[]) {
  const continuation = fields(fields(data.continuation).next);
  const detail = fields(data.reportDetail), restart = fields(data.restart), next = fields(data.next);
  const isPage = 'value' in data || data.format === 'json';
  const controls = data.restart ? restart : data.reportDetail ? detail : data.continuation ? continuation : next;
  const title = data.restart ? '从头读取' : data.reportDetail ? '读取原报告' : '分页读取';
  const reportSelector = controls.action === 'report' || list(controls.detailPath)[0] === 'report';
  const cursor = text(data.nextCursor);
  section(blocks, title, facts([
    ['读取范围', pagePath(controls.detailPath ?? (isPage ? args.detailPath : undefined))],
    ['本页偏移', isPage ? text(data.offset ?? args.detailOffset) : ''],
    [data.restart || data.reportDetail ? '起始偏移' : '下页偏移', text(controls.detailOffset)],
    ['读取版本', text(controls.detailVersion ?? (isPage ? data.version : undefined))],
    ['团队名称', reportSelector ? text(controls.teamName) : ''],
    ['执行选择器', reportSelector ? text(controls.executionId) : ''],
    ['尝试选择器', reportSelector ? text(controls.attemptId) : ''],
    ['交件批次', reportSelector ? text(controls.batchId) : ''],
    ['下页游标', cursor],
  ]));
}

// The wire page is a UTF-16 slice of a JSON document, not a result string. Only
// decode known report string positions. A continuation may end inside an escape;
// never substitute incomplete JSON or render its structure as report content.
function readableChunk(raw: unknown, offset: unknown, report: boolean): { summary?: string; evidence?: string[]; fragment?: string; outcome?: string } {
  if (typeof raw !== 'string') return {};
  const chunk = safeText(raw);
  const first = report ? /^\s*\{\s*"outcome"\s*:\s*"(submit|blocked)"\s*,\s*"summary"\s*:\s*"/.exec(chunk) : null;
  const prose = !report && offset === 0 ? /^(?:\[\s*)?"/.exec(chunk) : offset !== 0 ?
    /^(?:\s*,?\s*(?:"evidence"\s*:\s*)?\[\s*"|\s*,\s*")/.exec(chunk) : null;
  if (!first && !prose && (offset === 0 || /^\s*(?:\{|\[)/.test(chunk))) return {};
  const jsonText = /(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*/y;
  let cursor = (first ?? prose)?.[0].length ?? 0;
  const readString = () => {
    jsonText.lastIndex = cursor;
    const escaped = jsonText.exec(chunk)![0];
    cursor = jsonText.lastIndex;
    return JSON.parse(`"${escaped}"`) as string;
  };
  const firstText = readString();
  const result: { summary?: string; evidence?: string[]; fragment?: string; outcome?: string } = {};
  if (first) {
    result.outcome = first[1];
    result.summary = firstText;
  } else if (!/^[\s{}\[\],:]*$/.test(firstText) && (chunk[cursor] !== '"' || /^"\s*(?:[,}\]]|$)/.test(chunk.slice(cursor)))) {
    result.fragment = firstText;
  }
  const evidenceStart = /^(?:"\s*,\s*"evidence"\s*:\s*\[\s*"|"\s*,\s*")/.exec(chunk.slice(cursor));
  if (!evidenceStart) return result;
  cursor += evidenceStart[0].length;
  const evidence: string[] = [];
  const separator = /"\s*,\s*"/y;
  for (;;) {
    const entry = readString();
    if (entry) evidence.push(entry);
    separator.lastIndex = cursor;
    if (!separator.test(chunk)) break;
    cursor = separator.lastIndex;
  }
  result.evidence = evidence;
  return result;
}

function originalReport(data: Fields, blocks: CardBlock[], standalone = false) {
  const page = !('value' in data) && data.format === 'json' ? readableChunk(data.chunk, data.offset, true) : undefined;
  const report = page ?? fields(data.value);
  const content = facts([['类型', report.outcome === 'blocked' ? '阻塞报告' : report.outcome === 'submit' ? '交件报告' : '']]);
  if (page || standalone) {
    content.push(...evidenceBlocks(page ? '本页摘要' : '报告摘要', report.summary, true),
      ...evidenceBlocks('报告正文片段', page?.fragment, true),
      ...evidenceBlocks(page ? '本页证据（报告人陈述）' : '原报告证据（报告人陈述）', report.evidence, true));
  }
  if (page && !content.length) content.push(line('此页没有可独立展示的报告正文。'));
  blocks.push(...content);
}

function checkSnapshots(raw: unknown): CardBlock[] {
  return list(raw).flatMap(value => {
    const proof = fields(value), snapshot = shortVersion(proof.candidateTree);
    return snapshot ? [line(`${proof.historical === true ? '历史检查快照' : '已记录检查快照'}：${snapshot}`, 2)] : [];
  });
}

function checkBlocks(raw: unknown, blocks: CardBlock[], required = false) {
  if (!Array.isArray(raw)) return;
  if (!required && !raw.length) {
    blocks.push(line({ text: '未记录检查运行', style: 'dim' }));
    return;
  }
  const content: CardBlock[] = [];
  for (const value of raw) {
    const check = fields(value);
    const name = text(check.name);
    if (!name) continue;
    if (!required) {
      const outcome = translated(checkOutcomes, check.outcome ?? check.state);
      const rows = facts([['', outcome], ['检查快照', shortVersion(check.candidateTree)], ['原因', text(check.reason)]]);
      rows.push(...evidenceBlocks('检查证据', check.evidence, true));
      if (rows.length) content.push(heading(name), ...rows);
      continue;
    }
    const proofs = checkSnapshots(check.evidence);
    if (proofs.length) content.push(heading(name), ...proofs);
  }
  section(blocks, required ? '必需检查的快照证据' : '已记录的检查', content);
}

function conditionPins(raw: unknown) {
  return Object.entries(fields(raw)).flatMap(([id, rev]) => {
    const version = revision(rev);
    return version ? [`${text(id)} ${version}`] : [];
  }).join('、');
}

function executionHistory(data: Fields, blocks: CardBlock[]) {
  const content: CardBlock[] = [];
  for (const value of list(data.executions)) {
    const row = fields(value), name = text(row.name ?? fields(row.active).member);
    const attempts: CardBlock[] = [];
    for (const [index, value] of list(row.history).entries()) {
      const attempt = fields(value), report = fields(attempt.report), role = fields(attempt.roleSource);
      const evidence = evidenceBlocks(report.detail ? '报告证据摘要（原文可另行读取）' : '报告证据（专家陈述）', report.evidence, true);
      const reason = text(attempt.reason);
      const summary = text(report.summary);
      const rows = facts([['报告摘要', summary], ['原因', reason !== summary ? reason : '']]);
      if (!rows.length && !evidence.length && !attempt.reportDetail) continue;
      const kind = translated(handoffOutcomes, report.outcome);
      const roleName = role.kind === 'task' ? '临时专家' : role.kind === 'agent' ? text(role.name) : '';
      attempts.push(heading([`历史尝试 ${index + 1}`, kind, attempt.stale ? '已过期' : ''].filter(Boolean).join(' · ')),
        ...facts([['尝试目标', revision(attempt.goalRevision)], ['角色', [roleName, roleSourceLabel(role.source)].filter(Boolean).join(' · ')],
          ['所依据的条件', conditionPins(attempt.conditionRevisions)]]), ...rows, ...evidence);
      if (attempt.reportDetail) pageBlocks({ reportDetail: attempt.reportDetail }, {}, attempts);
    }
    if (attempts.length) content.push(heading(name || '未记录成员'), ...attempts);
    if (!attempts.length && (row.evidence || row.evidencePreview)) {
      content.push(...evidenceBlocks(`${name ? `${name} · ` : ''}${row.evidencePreview ? '最近尝试的证据摘要' : '最近尝试的证据（专家陈述）'}`,
        row.evidencePreview ?? row.evidence, true));
    }
  }
  section(blocks, '执行报告记录', content);
}

function handoffHistory(data: Fields, blocks: CardBlock[]) {
  const content: CardBlock[] = [];
  for (const value of list(data.handoffs)) {
    const batch = fields(value);
    const rows = facts([['所属分组', text(batch.groupId)], ['依据的目标', revision(batch.goalRevision)],
      ['工作树版本记录', shortVersion(batch.realRev)], ['历史虚拟共享版本', shortVersion(batch.sharedRev)]]);
    rows.push(...fileBlocks(list(batch.paths), 'accepted', '交件记录中的路径', true));
    if (batch.reportDetail) pageBlocks({ reportDetail: batch.reportDetail }, {}, rows);
    if (rows.length) content.push(heading([translated(handoffOutcomes, batch.outcome) || '交件记录',
      batch.issuerSuperseded || batch.historical ? '历史记录' : ''].filter(Boolean).join(' · ')), ...rows);
  }
  section(blocks, '交件记录', content);
}

function rangeText(raw: unknown) {
  return list(raw).flatMap(value => {
    const range = fields(value), from = text(range.start), to = text(range.end);
    if (!from || !to) return [];
    const outFrom = text(range.outputStart), outTo = text(range.outputEnd);
    return [`${from} 至 ${to}${outFrom && outTo ? ` → ${outFrom} 至 ${outTo}` : ''}${range.ambiguous ? '（位置不唯一）' : ''}`];
  }).join('、');
}

function fileDetails(raw: unknown, blocks: CardBlock[]) {
  const content: CardBlock[] = [];
  for (const value of list(raw)) {
    const item = fields(value), conflict = fields(item.conflict);
    if (Array.isArray(item.conflicts)) {
      fileDetails(item.conflicts, blocks);
      continue;
    }
    const path = pathText(item.path ?? conflict.path) || list(item.paths ?? conflict.paths).map(pathText).filter(Boolean).join('、');
    const ranges = rangeText(conflict.spans ?? item.spans);
    const participants = new Set(list(conflict.contributors ?? item.contributors).map(value => text(fields(value).member)).filter(Boolean));
    const coordinates = list(conflict.coordinates ?? item.coordinates);
    const factsForPath = facts([['字节范围', coordinates.length ? '' : ranges], ['涉及成员', [...participants].join('、')],
      ['输入版本', item.baseRev && item.targetRev ? `${shortVersion(item.baseRev)} → ${shortVersion(item.targetRev)}` : '']]);
    for (const value of coordinates) {
      const pair = fields(value);
      factsForPath.push(...facts([['本侧字节范围', rangeText([pair.ours])], ['另一侧字节范围', rangeText([pair.theirs])]]));
    }
    for (const result of list(item.ranges ?? item.diff)) {
      const range = fields(result), rangePath = pathText(range.path), spans = rangeText(range.spans);
      if (spans) factsForPath.push(...facts([[rangePath || '字节范围', spans]]));
    }
    if (factsForPath.length) content.push(heading(path || '文件记录'), ...factsForPath);
  }
  section(blocks, '文件依据', content);
}

function planContext(data: Fields, blocks: CardBlock[]) {
  const plans = data.plan ? [data.plan] : list(data.plans);
  const content: CardBlock[] = [];
  for (const value of plans) {
    const plan = fields(value);
    const extra = facts([['所属分组', text(plan.group)],
      ['关联工单', text(plan.ticket)], ['更新时间', dateText(plan.updatedAt)]]);
    if (extra.length) content.push(heading([text(plan.member) || '未记录成员', revision(plan.revision), plan.historical ? '历史计划' : ''].filter(Boolean).join(' · ')), ...extra);
  }
  section(blocks, '计划记录', content);
}

function selectedDetail(value: unknown, path: unknown[], blocks: CardBlock[]) {
  const field = text(path.findLast(step => typeof step === 'string'));
  if (field === 'evidence' && path[0] === 'requiredChecks') {
    blocks.push(...checkSnapshots(Array.isArray(value) ? value : [value]));
    return;
  }
  const prose = translated(proseFields, field);
  if (prose) {
    blocks.push(...evidenceBlocks(prose, value, true));
    return;
  }
  const record = fields(value);
  switch (field) {
    case 'report': originalReport({ value }, blocks, true); break;
    case 'history':
      if (path[0] === 'executions') executionHistory({ executions: [{ history: Array.isArray(value) ? value : [value] }] }, blocks);
      break;
    case 'active': {
      const role = fields(record.roleSource);
      section(blocks, record.stale ? '已过期的尝试' : '当前尝试', facts([['成员', text(record.member)],
        ['尝试目标', revision(record.goalRevision)], ['角色', role.kind === 'task' ? '临时专家' : text(role.name)],
        ['角色来源', roleSourceLabel(role.source)], ['所依据的条件', conditionPins(record.conditionRevisions)]]));
      break;
    }
    case 'executions':
      if (!Array.isArray(value)) executionHistory({ executions: [value] }, blocks);
      break;
    case 'plans': case 'plan':
      if (!Array.isArray(value)) blocks.push(...planBlocks([record], {}, true));
      break;
    case 'groups': if (!Array.isArray(value)) blocks.push(...groupBlocks(record)); break;
    case 'tickets': if (!Array.isArray(value)) blocks.push(...ticketBlocks(record)); break;
    case 'roles': if (!Array.isArray(value)) blocks.push(...roleBlocks([value], true)); break;
    case 'paths': blocks.push(...fileBlocks(list(value), 'pending', '记录中的路径', true)); break;
    case 'checks': checkBlocks(value, blocks); break;
    case 'requiredChecks': checkBlocks(Array.isArray(value) ? value : [value], blocks, true); break;
    default: break;
  }
}

function recoveryDetails(data: Fields, blocks: CardBlock[]) {
  const content: CardBlock[] = [];
  for (const value of list(data.branches ?? data.groups)) {
    const group = fields(value), resources = fields(group.resources);
    const progress = fields(group.pending ?? group.lastRestore ?? group.progress);
    const blocker = text(fields(group.blocker).reason ?? fields(progress.failure).reason);
    const rows = facts([['已核验对象', text(progress.verifiedObjects)], ['已核验路径', text(progress.verifiedPaths)],
      ['等待写入预留', text(resources.waitingWriteReservations)], ['持有写入预留', text(resources.heldWriteReservations)],
      ['尚未结清的操作', text(resources.unsettledOperations)], ['尚未核实的作业', text(resources.unverifiedJobs)],
      ['阻塞', blocker], ['最近记录时间', dateText(group.lastProgressAt)]]);
    rows.push(...evidenceBlocks('仍受保护的原因', group.protection, true));
    if (rows.length) content.push(heading(text(group.groupId) || '分组'), ...rows);
  }
  section(blocks, '分组恢复依据', content);
}

function resultDetails(name: string, args: Fields, data: Fields, blocks: CardBlock[]) {
  const action = args.action;
  if (name !== 'handoff') blocks.push(...evidenceBlocks('补充证据', data.evidence, true));
  if (name === 'board' || name === 'board_query' || name === 'supervise') {
    executionHistory(data, blocks);
    handoffHistory(data, blocks);
    checkBlocks(data.requiredChecks, blocks, true);
  }
  if (name === 'board' || name === 'board_query') {
    const report = fields(fields(data.supervision).current);
    blocks.push(...evidenceBlocks('最新进度报告证据（协调者陈述）', report.evidence, true));
  }
  if (name === 'board' || name === 'board_query' || name === 'team_todo') planContext(data, blocks);
  if (name === 'board' || name === 'board_query' || name === 'handoff' || name === 'project') {
    const receipt = fields(fields(data.receipt).result);
    const operation = fields(data.operation);
    const result = 'receipt' in data ? receipt : 'operation' in data ? operation : data;
    checkBlocks(result.checks, blocks);
    fileDetails(result.items, blocks);
    fileDetails(result.conflicts ?? fields(result.push).conflicts ?? data.branchConflicts, blocks);
    if (result !== data || name === 'handoff') {
      section(blocks, '交件依据', facts([['目标版本', revision(result.goalRevision)], ['所依据的条件', conditionPins(result.conditionRevisions)]]));
      blocks.push(...evidenceBlocks('受影响范围', result.affected, true));
    }
    const affected = fields(result.affected ?? data.evidence);
    const affectedPaths = Array.isArray(affected.paths) ? affected.paths : affected.path ? [affected.path] : [];
    if (affectedPaths.length) section(blocks, '受影响范围', fileBlocks(affectedPaths, 'unknown', '证据所列路径', true));
    const draft = fields(fields(data.draft).recorded);
    if (list(draft.paths).length) section(blocks, '已记录的草稿（非当前挂载快照）', fileBlocks(list(draft.paths), 'saved', '记录中的草稿', true));
  }
  if (name === 'ticket' || ((name === 'board' || name === 'board_query') && args.id && list(data.tickets).length === 1)) {
    const ticket = fields(data.ticket ?? list(data.tickets)[0]);
    section(blocks, '工单记录', facts([['记录人', text(ticket.recordBy)], ['历史记录说明', text(ticket.migrationWarning)]]));
  }
  if (name === 'project') {
    const initialization = fields(data.initialization);
    section(blocks, '启动基线', facts([['项目子目录', pathText(data.scope)], ['排除路径数', text(data.exclusionCount)],
      ['下页偏移', text(data.nextDetailOffset ?? initialization.nextDetailOffset)]]));
    const exclusions = list(data.exclusions ?? initialization.exclude);
    if (exclusions.length) {
      const rows = exclusions.flatMap(value => {
        const item = fields(value), path = pathText(item.path);
        return path ? [[{ text: path, icon: 'icon.file' }, translated(baselineExclusions, item.reason) || text(item.reason),
          item.review ? '需核对' : '']] : [];
      });
      if (rows.length) blocks.push(heading('启动基线排除路径'), {
        kind: 'table', columns: [['路径', 12], ['原因', 12], ['提示', 6]], rows,
      });
    }
    blocks.push(...facts([['完成登记时间', dateText(fields(data.completion).completedAt)]]));
    const history: CardBlock[] = [];
    for (const value of list(data.history)) {
      const record = fields(value), goal = fields(record.goalPlan);
      const rows = facts([['全局约束', list(goal.constraints).map(text).filter(Boolean).join('；')],
        ['排除项', list(goal.exclusions).map(text).filter(Boolean).join('；')],
        ['完成登记时间', dateText(fields(record.completion).completedAt)]]);
      if (rows.length) history.push(heading(revision(goal.revision) || '历史版本'), ...rows);
    }
    section(blocks, '历史目标要求', history);
  }
  if (name === 'supervise') {
    const report = fields(data.report);
    section(blocks, '报告记录', facts([['报告类型', translated(reportReasons, report.reason)], ['记录时间', dateText(report.at)],
      ['运行轮次', text(report.epoch)], ['报告依据的目标', revision(report.goalRevision)], ['该目标的来源', goalSource(data.reportGoalSource)],
      ['报告时的虚拟主线', shortVersion(report.mainRev ?? report.head)]]));
    const conditions = list(data.goalConditions).flatMap(value => {
      const condition = fields(value), requirement = text(condition.text);
      if (!requirement) return [];
      const members = Array.isArray(condition.memberNames) ? condition.memberNames.map(text).filter(Boolean).join('、') : '全体成员';
      return facts([[[members, revision(condition.revision)].filter(Boolean).join(' · '), requirement]]);
    });
    section(blocks, '检查时记录的用户条件', conditions);
  }
  if (name === 'board_query' && (action === 'recovery' || data.state === 'local_diagnostics')) recoveryDetails(data, blocks);
  if (name === 'board_query' && action === 'history') {
    for (const value of list(data.commitments)) {
      const item = fields(value);
      section(blocks, [text(item.groupId), text(item.output)].filter(Boolean).join(' · ') || '历史承诺', facts([
        ['使用分组', list(item.consumerGroupIds).map(text).filter(Boolean).join('、')], ['联络职责', text(item.contactDuty)],
        ['需要时间', text(item.neededAt)], ['验收要求', text(item.acceptance)],
      ]));
    }
  }
}

export function detailBlocks(name: string, args: Fields, data: Fields): CardBlock[] {
  const blocks: CardBlock[] = [];
  if (name === 'team_broadcast') return blocks;
  pageBlocks(data, args, blocks);
  if (name === 'board_query' && ('value' in data || data.format === 'json')) {
    const path = list(args.detailPath);
    const field = text(path.findLast(step => typeof step === 'string'));
    const isOriginal = args.action === 'report' || path[0] === 'report';
    if (isOriginal) originalReport(data, blocks);
    else if (data.format === 'json') {
      const prose = translated(proseFields, field);
      const piece = prose ? readableChunk(data.chunk, data.offset, false) : undefined;
      const excerpt = evidenceBlocks(`${prose}片段`, piece?.fragment, true);
      if (piece?.evidence?.length) excerpt.push(...evidenceBlocks('本页其余条目', piece.evidence, true));
      if (excerpt.length) blocks.push(...excerpt);
      else blocks.push(line('此页没有可独立展示的记录内容，可选择更具体的详情范围。'));
    } else if (path.length === 1) {
      if (['executions', 'requiredChecks', 'plans', 'plan', 'checks', 'items', 'conflicts', 'receipt',
        'handoffs', 'commitments', 'draft', 'operation'].includes(field)) resultDetails(name, args, { [field]: data.value }, blocks);
      else selectedDetail(data.value, path, blocks);
    } else if (path.length > 1) selectedDetail(data.value, path, blocks);
    else resultDetails(name, args, fields(data.value), blocks);
  } else resultDetails(name, args, data, blocks);
  return blocks;
}
