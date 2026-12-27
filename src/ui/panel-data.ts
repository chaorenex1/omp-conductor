import guidance from '../../prompts/guidance.json';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { checkPath, isWorktreeInternal } from '../baseline/baseline-git.ts';
import { collaborationPage, type ChangeNotice, type FileConflict } from '../collaboration/collaboration.ts';
import type { FileDelta, Fragment, Span } from '../collaboration/contribution-replay.ts';
import { publicRequiredChecks } from '../collaboration/submission-check.ts';
import { attemptSuperseded, feedbackStatus } from '../planning/control.ts';
import type { Assignment, Board } from '../planning/model.ts';
import { executionStatus, executions, teamMemberName } from '../planning/plan.ts';
import { publicPlans, type PublicTeamPlan } from '../planning/team-todo.ts';
import { publicationProgress, readPublicationPlan, sealedSourceIds, type Publication, type PublicationPlan } from '../publication/publication-state.ts';
import { latestGitReport, type OmpTaskActivity, type ProgressReport } from '../supervision/reports.ts';
import { ContributionError, fragmentHistory, readLedger, unfinished, type LedgerTransaction } from '../workspace/checkpoints.ts';
import { clean } from './text.ts';
import type { PanelLink, PanelPage, PanelRow, Tone } from './types.ts';

export const sharedPanelTabs = ['Overview', 'Groups', 'Members', 'Tickets', 'Executions', 'Changes', 'Evidence', 'Delivery', 'Reports'] as const;
const views = { overview: 0, group: 1, member: 2, ticket: 3, execution: 4, change: 5, evidence: 6, delivery: 7, report: 8 } as const;
const unknown = 'Not established';
const list = (values: readonly string[] | undefined, empty = 'None recorded') => values?.length ? values.join(', ') : empty;
const id = (...parts: (string | number)[]) => JSON.stringify(parts);
const unique = <T>(values: Iterable<T>) => [...new Set(values)];
const link = (tab: number, key: string, label: string): PanelLink => ({ tab, key, label });
const groupLink = (key: string) => link(views.group, key, `Group ${key}`);
const ticketLink = (key: string) => link(views.ticket, key, `Ticket ${key}`);
const executionLink = (key: string) => link(views.execution, key, `Execution ${key}`);
const batchLink = (key: string) => link(views.change, id('batch', key), `Batch ${key}`);
const reportLink = (key: number) => link(views.report, id('report', key), `Report #${key}`);
const gitLink = link(views.delivery, 'git', 'Git delivery report');

function row(key: string, title: string, subtitle: string | undefined, detail: () => string[], related?: () => PanelLink[], tone?: Tone): PanelRow {
  return { key, title: clean(title), subtitle: subtitle && clean(subtitle), detail, links: related, tone };
}

function pathVisible(path: string) {
  if (isWorktreeInternal(path)) return false;
  try { checkPath(path); return true; } catch { return false; }
}
const paths = (values?: readonly string[]) => list(values?.filter(pathVisible), values?.length ? 'Redacted' : 'None recorded');
const filePaths = (files: readonly FileDelta[]) => paths(unique(files.flatMap(file => [file.path, file.before?.path, file.after?.path].filter(p => p !== undefined))));

function planDetails(plans: readonly PublicTeamPlan[]) {
  if (!plans.length) return ['Plan: Not recorded'];
  return plans.flatMap(plan => [
    `Plan: ${plan.historical ? 'historical' : 'current'} r${plan.revision} · Epoch ${plan.runEpoch || unknown}${plan.legacy ? ' · Pre-upgrade record' : ''}`,
    ...(plan.list.some(phase => phase.items.length) ? plan.list.flatMap(phase => phase.items.length ?
      [`Phase: ${phase.phase}`, ...phase.items.map(item => `${item.status}: ${item.task}${item.reason ? ` · ${item.reason}` : ''}`)] : []) : ['Plan has no steps']),
  ]);
}

function admission(attempt: Assignment) {
  if (attempt.sid) return 'Expert admission confirmed';
  return attempt.nativeJob ? 'Native task accepted · Admission not confirmed' : 'Admission not confirmed';
}

function goalPin(revision?: number) {
  return revision === undefined ? unknown : revision === 0 ? 'Startup (unversioned)' : `r${revision}`;
}

function attemptDetails(attempt: Assignment, stale: boolean) {
  const source = attempt.roleSource;
  const origin = source?.kind === 'agent' ? `OMP Agent · ${source.name}` :
    source?.kind === 'task' ? 'Temporary task' : unknown;
  return [
    `Expert source: ${origin}${source?.source ? ` · ${source.source}` : ''}`,
    ...(source?.digest ? [`Role definition: ${source.digest}`] : []),
    `Attempt goal: ${goalPin(attempt.goalRevision)}`,
    ...conditionPins(attempt.conditionRevisions),
    ...(stale ? ['Superseded: not evidence for the current requirements.'] : []),
  ];
}

function conditionPins(pins?: Record<string, number>) {
  if (!pins) return [];
  return [`Condition revisions: ${list(Object.entries(pins).map(([key, rev]) => `${key} r${rev}`), 'None applicable')}`];
}

function ompState(task: Pick<OmpTaskActivity, 'status' | 'currentTool' | 'toolCount'>) {
  return `${task.status}${task.currentTool ? ` · ${task.currentTool}` : ''}` +
    `${task.toolCount === undefined ? '' : ` · ${task.toolCount} tool ${task.toolCount === 1 ? 'call' : 'calls'}`}`;
}

function span({ start, end, outputStart, outputEnd }: Span) { return `[${start}, ${end}) → [${outputStart}, ${outputEnd})`; }
function conflictDetails(conflict: FileConflict) {
  const ref = (file: FileConflict['baseRef']) => file === undefined ? unknown : file === null ? 'Absent' :
    pathVisible(file.path) ? `${file.path} · ${file.revision ?? 'metadata only'}` : 'Redacted';
  return [`Conflict ${conflict.operation}/${conflict.kind}: ${conflict.reason}`, `Paths: ${paths(conflict.paths)}`,
    `Base (${conflict.baseRev}): ${ref(conflict.baseRef)}`, `Local work r${conflict.workRev}: ${ref(conflict.oursRef)}`,
    `Target (${conflict.targetRev}): ${ref(conflict.theirsRef)}`,
    ...(conflict.coordinates?.flatMap(item => [...(item.ours ? [`Local bytes: ${span(item.ours)}`] : []),
      ...(item.theirs ? [`Target bytes: ${span(item.theirs)}`] : [])]) ?? []),
    ...conflict.contributors.map(c => `${c.side ?? c.origin}: ${c.member} · ${c.executionId} · ${c.revision}`),
    'Advisory technical evidence; inspect the current files and revisions before retrying.'];
}

function attribution(fragment: Fragment) {
  // Retained ledger wire IDs identify executions, not business records.
  return `Author: ${fragment.member ? teamMemberName(fragment.member) : 'Unattributed'} · Execution ${fragment.ticketId ?? unknown} · ${fragment.id} · r${fragment.revision}`;
}

function allEvents(board: Board, db: Database) {
  const events: ChangeNotice[] = [];
  for (let cursor = 0;;) {
    const page = collaborationPage(board, db, { cursor });
    events.push(...page.items);
    if (page.items.length < 50) return events;
    cursor = page.nextCursor;
  }
}

function hasVerifiedBatch(batch: Publication, journal?: PublicationPlan) {
  return !!journal && journal.state === 'published' && journal.verified === true && journal.inFlight === undefined &&
    (journal.settlementRev ?? journal.treeRef) === batch.publishedRev && batch.treeRef === batch.publishedRev &&
    batch.previousRev !== batch.publishedRev && journal.sourceGroup === batch.sourceGroup && !!batch.files?.length &&
    batch.files.length === journal.items.length && isDeepStrictEqual(journal.attemptIds, batch.attemptIds) &&
    journal.items.length === journal.receipts.length && isDeepStrictEqual(journal.receipts, batch.diskReceipts);
}

/** A coordinator's report or an archived receipt, not a fresh read of Git. */
export function sharedDelivery(board: Board, startingCommit?: string) {
  const report = latestGitReport(board);
  const archive = board.closed ? board.delivery : undefined;
  const state = report ? `Coordinator reports: ${report.git.state}` : archive && archive.state !== 'pending' ?
    `Archived Git delivery: ${archive.state}` : 'Git delivery not reported';
  return { state, detail: [
    `Status: ${state}`, `Startup branch: ${board.workspace?.targetRef ?? unknown}`, `Starting Git commit: ${startingCommit ?? unknown}`,
    ...(report ? [`Report #${report.id} · ${report.coordinator}${report.goalRevision === undefined ? '' : ` · Goal r${report.goalRevision}`}`,
      ...(report.goalRevision !== undefined && report.goalRevision !== board.goalPlan?.revision ? ['This report is for an earlier goal version.'] : []),
      ...(report.git.state === 'committed' ? [`Reported Git commit: ${report.git.commit}`] : []),
      report.summary, ...report.evidence, `Next: ${report.next}`] : []),
    ...(archive?.state === 'committed' || archive?.state === 'no_change' ?
      [`Archived Git commit: ${archive.commit}`, `Archived Git parent: ${archive.parent}`, `Archived Git tree: ${archive.tree}`] : []),
    'Conductor does not independently verify this Git report. Goal completion and worktree receipts are separate.',
  ] };
}

export function createSharedPanelData(board: Board, db?: Database, startingCommit?: string, ompTasks?: readonly OmpTaskActivity[]) {
  const pages: PanelPage[] = sharedPanelTabs.map(() => ({ rows: [], empty: 'No evidence recorded for this view.' }));
  const add = (tab: number, item: PanelRow) => pages[tab]!.rows.push(item);
  const ws = board.workspace;
  if (!ws || !db) {
    add(views.overview, row('uninitialized', 'No shared workspace goal', undefined, () => [guidance.startGoal]));
    return (tab: number) => pages[tab];
  }
  const records = board.tickets;
  const actual = executions(board);
  const groups = board.groups ?? [];
  const groupIds = new Set(groups.map(group => group.groupId));
  const actualIds = new Set(actual.map(execution => execution.id));
  const executionsByGroup = Map.groupBy(actual, execution => execution.groupId);
  const recordIds = new Set(records.map(record => record.id));
  const plans = publicPlans(board);
  const plansByAttempt = Map.groupBy(plans, plan => id(plan.executionId ?? plan.ticket ?? '', plan.runEpoch, plan.attemptId ?? ''));
  const observed = Map.groupBy(ompTasks ?? [], task => id(task.executionId, task.attemptId));
  const shownPlans = new Set<string>();
  const planLinks: PanelLink[] = [];
  const batches = board.sealedBatches ?? [];
  const batchIds = new Set([...batches.map(batch => batch.batchId), ...(board.publications ?? []).map(batch => batch.batchId)]);
  const groupLinks = new Map<string, PanelLink[]>();
  const forGroup = (group: string, target: PanelLink) => {
    const links = groupLinks.get(group);
    if (links) links.push(target);
    else groupLinks.set(group, [target]);
  };
  const toGroup = (group?: string) => group && groupIds.has(group) ? [groupLink(group)] : [];
  const toExecution = (key?: string | null) => key && actualIds.has(key) ? [executionLink(key)] : [];
  const memberLinks = new Map<string, PanelLink>();
  const staleAttempts = new Set<string>();
  const delivery = sharedDelivery(board, startingCommit);
  const gitReport = latestGitReport(board);
  const goal = board.goalPlan;
  const completion = board.goalCompletions?.find(item => item.revision === goal?.revision);
  const goalState = !goal ? 'Goal not yet recorded' : completion ? 'Complete' : 'Not marked complete';
  const goalKey = id('overview', 'goal');
  const goalVersions = board.goalHistory ?? [];
  const source = goalVersions.at(-1)?.source;
  add(views.overview, row(goalKey, 'Current goal', goal ? `r${goal.revision} · ${goalState}` : goalState, () => [
    goal?.text ?? board.goal, `Goal status: ${goalState}`, ...(completion ? [`Completed at: ${new Date(completion.completedAt).toISOString()}`] : []),
    ...(source ? [`Goal source: ${source.kind}${source.feedbackId === undefined ? '' : ` #${source.feedbackId}`}`,
      ...(source.text !== goal?.text ? [`Source text: ${source.text}`] : [])] : []),
    `Constraints: ${list(goal?.constraints)}`, `Exclusions: ${list(goal?.exclusions)}`,
    ...(goal?.conditions?.map(condition => `Condition ${condition.id} r${condition.revision} · ${list(condition.memberNames, 'All members')}: ${condition.text}`) ?? []),
    `Ticket records: ${records.length} · Actual executions: ${actual.length}`, `Git: ${delivery.state}`,
    ...(goal && goal.text !== board.goal ? [`Historical startup goal: ${board.goal}`] : []),
    ...goalVersions.toReversed().filter(version => version.goalPlan.revision !== goal?.revision).map(({ goalPlan, source }) =>
      `Historical goal source r${goalPlan.revision} · ${source.kind}${source.feedbackId === undefined ? '' : ` #${source.feedbackId}`}: ${source.text}`),
  ], () => [gitLink]));

  for (const execution of actual) {
    const target = executionLink(execution.id);
    const active = !board.closed && ws.coordinator && execution.active?.runEpoch === ws.runEpoch ? execution.active : undefined;
    const state = executionStatus(execution, board);
    const latest = execution.active ?? execution.history.at(-1);
    const attemptLinks: PanelLink[] = [];
    for (const attempt of [...(execution.active ? [execution.active] : []), ...execution.history.toReversed()]) {
      const key = attempt.attemptId ?? id(execution.id, attempt.member, attempt.version);
      if (memberLinks.has(key)) continue;
      const current = active === attempt;
      const stale = attemptSuperseded(board, execution, attempt);
      if (stale && attempt.attemptId) staleAttempts.add(attempt.attemptId);
      const summary = execution.history.find(item => item === attempt);
      const owned = plansByAttempt.get(id(execution.id, attempt.runEpoch ?? 0, key)) ?? [];
      const activity = current || attempt.runEpoch === ws.runEpoch ? observed.get(id(execution.id, key)) : undefined;
      const member = link(views.member, key, `Member ${teamMemberName(attempt.member)}`);
      memberLinks.set(key, member);
      attemptLinks.push(member);
      if (owned.length) {
        for (const plan of owned) shownPlans.add(plan.ownerKey);
        planLinks.push(member);
      }
      add(views.member, row(key, teamMemberName(attempt.member), `${execution.id} · ${current ? attempt.state : 'historical'}`, () => [
        `Member: ${attempt.member}`, `Execution: ${execution.id} · Attempt: ${key}`,
        `Group: ${execution.groupId} · ${current ? admission(attempt) : 'Historical attempt; not live'}`,
        ...attemptDetails(attempt, stale),
        ...(activity?.map(task => `OMP activity: ${ompState(task)}`) ?? []),
        ...(summary?.report ? [`Outcome: ${summary.report.outcome}`, summary.report.summary, ...summary.report.evidence] : []),
        ...planDetails(owned),
      ], () => [target, ...toGroup(execution.groupId), ...(summary?.batchId && batchIds.has(summary.batchId) ? [batchLink(summary.batchId)] : [])]));
      if (summary?.report) {
        add(views.evidence, row(id('handoff', key), `Handoff · ${teamMemberName(attempt.member)}`, summary.report.outcome, () => [
          `Execution: ${execution.id} · Attempt: ${key}`, summary.report!.summary, ...summary.report!.evidence,
          ...(summary.batchId ? [`Batch: ${summary.batchId}`] : []),
        ], () => [target, member, ...(summary.batchId && batchIds.has(summary.batchId) ? [batchLink(summary.batchId)] : [])]));
      }
    }
    add(views.execution, row(execution.id, `${execution.name} · ${state}`, execution.id, () => [
      `Execution status: ${state}`, `Group: ${execution.groupId}`, ...(active ? [admission(active)] : ['No live attempt']),
      ...(latest ? [...(!active ? ['Latest recorded attempt:'] : []), ...attemptDetails(latest, state === 'stale')] : []),
      ...(execution.reason ? [execution.reason] : []),
      ...execution.history.map(attempt => `${attempt.member} · ${attempt.report?.outcome ?? attempt.state ?? unknown}`),
    ], () => [...toGroup(execution.groupId), ...attemptLinks]));
    forGroup(execution.groupId, target);
  }
  for (const record of records) {
    const directExecutions = (record.executionIds ?? []).filter(key => actualIds.has(key));
    const linkedAttempts = (record.attemptIds ?? []).flatMap(key => memberLinks.get(key) ?? []);
    add(views.ticket, row(record.id, `${record.id} ${record.title}`, record.recordStatus ?? 'Status not recorded', () => [
      `Record status: ${record.recordStatus ?? unknown} · r${record.recordRev ?? 0}`, record.brief,
      `Assignee: ${record.assignee ?? unknown} · Group: ${record.groupId ?? unknown}`,
      ...(record.progress ? [`Recorded progress: ${record.progress}`] : []), ...(record.reason ? [record.reason] : []),
      `Dependencies (records only): ${list(record.depends)}`, `Execution references: ${list(record.executionIds)}`,
      `Attempt references: ${list(record.attemptIds)}`, `Handoff references: ${list(record.handoffIds)}`,
      'This record does not establish native activity, access, or delivery.',
    ], () => [...toGroup(record.groupId), ...record.depends.filter(key => recordIds.has(key)).map(ticketLink),
      ...directExecutions.map(executionLink), ...linkedAttempts, ...(record.handoffIds ?? []).filter(key => batchIds.has(key)).map(batchLink)]));
    if (record.groupId) forGroup(record.groupId, ticketLink(record.id));
  }
  if (ws.coordinatorMember) {
    const current = plans.filter(plan => plan.phase === 'coordinator' && !plan.historical);
    const key = id('coordinator', ws.runEpoch);
    for (const plan of current) shownPlans.add(plan.ownerKey);
    if (current.length) planLinks.push(link(views.member, key, `Coordinator plan · ${teamMemberName(ws.coordinatorMember)}`));
    add(views.member, row(key, teamMemberName(ws.coordinatorMember), 'Coordinator', () => [
      `Authority: ${!board.closed && ws.coordinator ? 'Registered' : unknown}`, ...planDetails(current),
    ]));
  }
  for (const plan of plans) {
    if (shownPlans.has(plan.ownerKey)) continue;
    const key = id('plan', plan.ownerKey);
    const title = `${plan.historical ? 'Historical plan' : 'Plan'} · ${plan.member}`;
    add(views.member, row(key, title, plan.executionId ?? plan.ticket, () => [`Owner: ${plan.member} · ${plan.phase}`, ...planDetails([plan])]));
    planLinks.push(link(views.member, key, title));
  }
  if (plans.length) add(views.overview, row(id('overview', 'plans'), 'Team plans', `${plans.length} recorded`,
    () => ['Plans are separate from OMP activity, ticket records and delivery evidence. Open Members for the steps.'], () => planLinks));
  if (ompTasks) add(views.overview, row(id('overview', 'omp'), 'OMP task activity', `${ompTasks.length} observed`,
    () => ompTasks.length ? ompTasks.map(task => `${teamMemberName(task.member)} · ${task.executionId} · ${ompState(task)}`) : ['No expert tasks observed by OMP.'],
    () => ompTasks.flatMap(task => memberLinks.get(task.attemptId) ?? [])));

  const events = allEvents(board, db).reverse();
  const pendingByGroup = Map.groupBy(events.filter(event => event.kind === 'pending'), event => event.groupId);
  for (const group of groups) {
    const related = () => groupLinks.get(group.groupId) ?? [];
    const active = !board.closed && ws.coordinator ? (executionsByGroup.get(group.groupId) ?? [])
      .filter(execution => execution.active?.runEpoch === ws.runEpoch) : [];
    let ledger: LedgerTransaction | undefined;
    try { ledger = readLedger(board, db, group.groupId); }
    catch (error) { if (!(error instanceof ContributionError) || error.code !== 'AUDIT_UNKNOWN') throw error; }
    const retained = sealedSourceIds(board, group.groupId);
    const drafts = ledger ? fragmentHistory(ledger).filter(fragment => !retained.has(fragment.id)) : [];
    const operations = ledger ? unfinished(ledger) : [];
    const behind = !!ws.head && (group.syncedRev !== ws.head || group.head !== ws.head);
    const pending = pendingByGroup.get(group.groupId)?.find(event => event.targetRev === ws.head && event.baseRev === group.syncedRev && event.workRev === group.workRev);
    const sync = !ws.head ? 'Synchronization target not established' : behind ? 'Pending synchronization' : 'Synchronization applied';
    add(views.group, row(group.groupId, `${group.name} · ${group.state}`, sync, () => [
      group.purpose ?? 'No purpose recorded', `Configured members: ${list(group.memberNames)}`,
      `Current attempts: ${list(active.map(execution => `${execution.name} (${executionStatus(execution)})`))}`,
      `State: ${group.state}${group.reason ? ` · ${group.reason}` : ''}`,
      `Applied view: ${group.head} · Synchronized through: ${group.syncedRev} · Target: ${ws.head ?? unknown}`,
      `Confirmed real input: ${ws.realRev ?? unknown} · Work revision: ${group.workRev}`,
      ...(behind && pending ? [pending.summary] : []),
      ...(ledger?.state.issue ? [`Audit issue: ${ledger.state.issue.id} · Next: ${guidance.recoverCheckpoint}`] : []),
      ...(ledger?.state.fence ? ['Technical blocker: A provider operation still holds the branch fence.'] : []),
      `Checkpoint: ${ledger?.state.checkpoint?.id ?? unknown}`,
      `Unsealed drafts: ${ledger ? drafts.length : unknown} · Unsettled operations: ${ledger ? operations.length : unknown}`,
    ], related));
    for (const fragment of drafts) {
      const key = id('draft', group.groupId, fragment.id);
      add(views.change, row(key, `Private draft · ${fragment.member ?? 'Unattributed'}`, group.groupId, () => [
        attribution(fragment), `Paths: ${filePaths(fragment.files)}`, `Operation: ${fragment.callId}`, `Prerequisites: ${list(fragment.prerequisites)}`,
      ], () => [groupLink(group.groupId), ...toExecution(fragment.ticketId)]));
      forGroup(group.groupId, link(views.change, key, `Draft ${fragment.id}`));
    }
    for (const operation of operations) {
      const key = id('operation', group.groupId, operation.callId);
      add(views.evidence, row(key, `Operation · ${operation.attempt.member}`, operation.phase, () => [
        `Operation ${operation.callId}: ${operation.phase}`, `Paths: ${operation.paths === null ? 'Unscoped until audited' : paths(operation.paths)}`,
        `Native job IDs: ${list(operation.job?.ids, unknown)}`, `Operation checkpoint: ${operation.start.id} (sequence ${operation.start.seq})`,
        ...(operation.job?.terminal?.map(job => `${job.id}: ${job.status}`) ?? []),
      ], () => [groupLink(group.groupId), ...toExecution(operation.attempt.id)]));
      forGroup(group.groupId, link(views.evidence, key, `Operation ${operation.callId}`));
    }
    add(views.overview, row(id('group', group.groupId), group.name, sync, () => [`Group state: ${group.state}`], () => [groupLink(group.groupId)]));
  }

  for (const [index, check] of publicRequiredChecks(board).entries()) {
    const status = { missing_definition: 'Missing bound definition', missing_evidence: 'No recorded evidence',
      historical_evidence_only: 'Only historical evidence recorded', evidence_recorded: 'Snapshot evidence recorded' }[check.status];
    const scope = check.scope === 'candidate' ? 'Final delivery input' : 'Development input';
    add(views.evidence, row(id('required-check', check.name, index), `Required check · ${check.name}`, status, () => [
      `Scope: ${scope}`, `Status: ${status}`,
      check.definitionDigest ? `Bound definition: ${check.definitionDigest}` : 'Supply the trusted definition with --checks-file at startup.',
      ...check.evidence.map(proof => `${proof.historical ? 'Historical batch' : 'Batch'} ${proof.batchId} · Checked tree ${proof.candidateTree}`),
      'Snapshot evidence does not establish that the check passed on the current final input.',
    ], () => check.evidence.filter(proof => batchIds.has(proof.batchId)).map(proof => batchLink(proof.batchId)),
    check.status === 'evidence_recorded' ? undefined : 'warning'));
  }

  const publications = new Map((board.publications ?? []).map(batch => [batch.batchId, batch]));
  for (const batch of batches.toReversed()) {
    const target = batchLink(batch.batchId);
    const publication = publications.get(batch.batchId);
    publications.delete(batch.batchId);
    const journal = readPublicationPlan(db, ws.goalId, batch.batchId);
    const verified = publication && hasVerifiedBatch(publication, journal);
    const historicalShare = !verified && (batch.historical || journal?.kind === 'seal' || !batch.realRev) &&
      journal?.kind !== 'handoff' && batch.sharedRev;
    const noWrite = journal?.kind === 'handoff' && journal.verified && !journal.items.length && !batch.paths.length;
    const state = verified ? (journal?.kind === 'handoff' ? 'Verified worktree handoff' : 'Historical worktree batch') :
      noWrite ? (batch.referencedBatchId ? 'Handoff references an earlier batch' : 'Handoff did not change worktree files') :
        historicalShare ? 'Historical virtual share' :
          publication || journal?.kind === 'handoff' ? 'Worktree evidence incomplete' : 'Retained historical batch';
    add(views.change, row(target.key, state, `${batch.sourceGroup} · ${batch.outcome}`, () => [
      `Batch: ${batch.batchId} · Execution: ${batch.ticketId}`, `Paths: ${paths(batch.paths)}`,
      ...(batch.goalRevision === undefined ? [] : [`Attempt goal: ${goalPin(batch.goalRevision)}`]),
      ...conditionPins(batch.conditionRevisions),
      ...(batch.issuerSuperseded || staleAttempts.has(batch.producerAttemptId) ? ['Superseded: not evidence for the current requirements.'] : []),
      ...(batch.referencedBatchId ? [`Referenced batch: ${batch.referencedBatchId}`,
        ...(noWrite ? ['This final receipt did not write worktree files.'] : [])] : []),
      ...(verified ? [`Worktree revision: ${publication.publishedRev}`, `Verified disk receipts: ${publication.diskReceipts.length}`] :
        historicalShare ? [`Virtual revision: ${historicalShare}`, `Paths shared: ${paths(batch.sharedPaths ?? batch.paths)}`,
          'The sharing receipt does not establish a worktree write.'] : []),
      ...batch.fragments.map(attribution), `Checks recorded for this batch: ${batch.checks.length}`, 'A worktree handoff is not a Git commit.',
    ], () => [...toGroup(batch.sourceGroup), ...toExecution(batch.ticketId),
      ...(batch.referencedBatchId && batchIds.has(batch.referencedBatchId) ? [batchLink(batch.referencedBatchId)] : [])], verified ? 'success' : undefined));
    forGroup(batch.sourceGroup, target);
    if (batch.checks.length) add(views.evidence, row(id('check', batch.batchId), `Handoff checks · ${batch.batchId}`, batch.sourceGroup,
      () => batch.checks.map(check => `${check.name}: ${check.outcome} · Checked tree ${check.candidateTree}`), () => [target]));
  }
  for (const batch of publications.values()) {
    if (!batch.diskReceipts?.length) continue;
    const verified = hasVerifiedBatch(batch, readPublicationPlan(db, ws.goalId, batch.batchId));
    const target = batchLink(batch.batchId);
    add(views.change, row(target.key, `Historical publication ${batch.batchId}`, verified ? 'Verified disk receipts' : 'Worktree evidence incomplete', () => [
      `Recorded revision: ${batch.publishedRev}`, `Paths: ${paths(batch.paths)}`, ...batch.fragments.map(attribution),
      'Historical worktree receipts are not a Git commit.',
    ], () => toGroup(batch.sourceGroup)));
    forGroup(batch.sourceGroup, target);
  }
  for (const write of (board.worktreeWritebacks ?? []).toReversed()) {
    add(views.change, row(id('archived-write', write.id), `Historical worktree write ${write.id}`, write.state, () => [
      `Real worktree: ${write.previousRealRev} → ${write.realRev}`, `Paths: ${filePaths(write.files)}`, `Disk receipts: ${write.receipts.length}`,
    ]));
  }
  const inputs = board.realInputs ?? [];
  for (const input of inputs.toReversed()) {
    if (input.writebackId !== undefined) continue;
    add(views.change, row(id('external', input.revision), 'External worktree change', 'User input', () => [
      `Paths: ${filePaths(input.files)}`, `Real worktree: ${input.previousRev} → ${input.revision}`,
    ]));
  }
  for (const event of events) {
    if (event.kind === 'external' && inputs.length) continue;
    const key = id('event', event.eventId);
    add(views.change, row(key, `${event.kind} #${event.seq}`, event.groupId || undefined, () => [
      event.summary, `Paths: ${paths(event.paths)}`, `From: ${event.baseRev ?? unknown} · Target: ${event.targetRev ?? unknown} · Work: ${event.workRev ?? unknown}`,
      ...(event.conflict ? conflictDetails(event.conflict) : (event.contributors ?? []).map(item => `${item.member} · ${item.executionId} · ${item.revision}`)),
    ], () => [...toGroup(event.groupId), ...(event.sourceGroup !== event.groupId ? toGroup(event.sourceGroup) : [])]));
    if (event.groupId) forGroup(event.groupId, link(views.change, key, `${event.kind} #${event.seq}`));
  }

  add(views.delivery, row('git', 'Git delivery report', delivery.state, () => delivery.detail, () => gitReport ? [reportLink(gitReport.id)] : [],
    gitReport?.git.state === 'blocked' ? 'warning' : undefined));
  add(views.delivery, row('worktree', 'Worktree delivery', ws.realRev ?? unknown, () => [
    `Real worktree: ${ws.root}`, `Confirmed worktree revision: ${ws.realRev ?? unknown}`,
    'Inspect Changes for disk evidence on each handoff and Evidence for recorded checks.',
  ], () => batches.map(batch => batchLink(batch.batchId))));
  const pending = board.publicationPending;
  if (pending) {
    const journal = readPublicationPlan(db, ws.goalId, pending.batchId);
    const progress = journal && journal.state === pending.state && journal.expectedMain === pending.mainRev &&
      journal.sourceGroup === pending.sourceGroup ? publicationProgress(journal) : undefined;
    add(views.delivery, row(id('pending', pending.batchId), `Unsettled worktree operation ${pending.batchId}`, pending.state, () => [
      `Source group: ${pending.sourceGroup}`, `Confirmed real input: ${ws.realRev ?? unknown}`,
      ...(progress ? [progress.reason ?? 'The operation does not have a settled worktree receipt.',
        ...progress.items.flatMap(item => pathVisible(item.path) ? [`${item.path} · ${item.operation} · ${item.state}`] : [])]
        : ['Durable per-path journal is unavailable; disk outcome is unknown.']),
      pending.state === 'recovery_required' ? guidance.recoverJournal : guidance.waitWorktree,
    ], () => toGroup(pending.sourceGroup), 'warning'));
  }

  const supervision = board.supervision;
  const ended = supervision?.final;
  if (ended) add(views.overview, row(id('overview', 'ended'), 'Coordinator run ended', ended.coordinator,
    () => [ended.summary, new Date(ended.at).toISOString(), 'Run termination does not verify delivery.']));
  const current = supervision?.current;
  const reports = supervision?.history.toReversed() ?? [];
  if (current) reports.unshift(current);
  for (const report of reports) {
    const key = id('report', report.id);
    const latest = report === current && !board.closed && !!ws.coordinator && report.epoch === ws.runEpoch;
    const title = `Report #${report.id} · ${latest ? 'Latest' : 'Historical'}`;
    const subtitle = `${new Date(report.at).toLocaleTimeString()} · ${report.coordinator}`;
    // Pre-upgrade archives can retain a singleton response and review status.
    const legacy = report as ProgressReport & { status?: string; replyTo?: number };
    const feedback = Array.isArray(report.feedback) ? report.feedback : report.feedback ? [report.feedback] : [];
    const detail = () => [
      `${report.reason} · r${report.revision} · ${new Date(report.at).toISOString()}`, report.summary, ...report.evidence, `Next: ${report.next}`,
      ...(report.git ? [`Reported Git: ${report.git.state}${report.git.state === 'committed' ? ` · ${report.git.commit}` : ''} (not independently verified by Conductor)`] : []),
      ...(report.ompTasks?.map(task => `OMP at report: ${teamMemberName(task.member)} · ${ompState(task)}`) ?? []),
      ...(report.ompTasksOmitted ? [`Additional OMP tasks not shown: ${report.ompTasksOmitted}`] : []),
      ...feedback.flatMap(item => [
        `${item.decision === 'adjust' ? 'Main advice (nonblocking)' : 'Main acknowledged receipt'} · ${new Date(item.at).toISOString()}`, item.summary, ...item.evidence,
      ]),
      ...(legacy.status ? [`Pre-upgrade report status: ${legacy.status}`] : []),
      ...(legacy.replyTo ? [`Pre-upgrade response to report #${legacy.replyTo}`] : []),
    ];
    add(views.report, row(key, title, subtitle, detail));
    if (latest) pages[views.overview]!.rows.splice(1, 0, row(key, title, subtitle, detail, () => [reportLink(report.id)]));
  }
  for (const item of feedbackStatus(board)) {
    const actor = item.intent === 'direction' ? 'User instruction' : 'User control';
    const state = item.disposition === 'supersede' ? 'Superseded' : item.executed ? 'Effect recorded' : 'Effect not confirmed';
    add(views.report, row(id('feedback', item.feedbackId), `${actor} #${item.feedbackId}`, state, () => [
      item.text, `Intent: ${item.intent} · Delivery to coordinator: ${item.delivered ? 'Recorded' : 'Not confirmed'}`,
      `State: ${state} · Replies recorded: ${item.replies.length}`, `Reply confirming observed effect: ${item.replied ? 'Yes' : 'No'}`,
    ]));
  }
  return (tab: number) => pages[tab];
}
