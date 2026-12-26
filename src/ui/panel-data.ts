import guidance from '../../prompts/guidance.json';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { groupsProjection, inputStage } from '../planning/agreements.ts';
import { privatePath } from '../baseline/baseline-files.ts';
import { isControl } from '../baseline/baseline-git.ts';
import { ContributionError, fragmentHistory, readLedger, unfinished, type OperationRecord } from '../workspace/checkpoints.ts';
import { collaborationPage, collaborationUnread, type ChangeNotice, type Dispute } from '../collaboration/collaboration.ts';
import { clean, statusLabel } from './text.ts';
import { feedbackStatus, planProgress } from '../planning/control.ts';
import type { FileDelta, Fragment, Span } from '../collaboration/contribution-replay.ts';
import { freezeStatus } from '../delivery/freeze.ts';
import type { Assignment, Board, Ticket } from '../planning/model.ts';
import { teamMemberName, type LogicalGroup, type MilestoneRef, type PlanBlocker } from '../planning/plan.ts';
import type { PanelLink, PanelPage, PanelRow, Tone } from './types.ts';
import { publicationProgress, readPublicationPlan, type Publication, type PublicationPlan } from '../publication/publication-state.ts';

export const sharedPanelTabs = ['Overview', 'Groups', 'Members', 'Tickets', 'Outputs', 'Changes', 'Evidence', 'Delivery', 'Decisions'] as const;
const views = { overview: 0, group: 1, member: 2, ticket: 3, output: 4, change: 5, evidence: 6, delivery: 7, decision: 8 } as const;
const unknown = 'Not established';
const list = (values: readonly string[] | undefined, empty = 'None recorded') => values?.length ? values.join(', ') : empty;
const id = (...parts: (string | number)[]) => JSON.stringify(parts);
const unique = <T>(values: Iterable<T>) => [...new Set(values)];
const pathVisible = (path: string) => !isControl(path) && !path.split('/').some(privatePath);
const paths = (values?: readonly string[]) => list(values?.filter(pathVisible), values?.length ? 'Redacted' : 'None recorded');
const filePaths = (files: readonly FileDelta[]) => paths(unique(files.flatMap(file => [file.path, file.before?.path, file.after?.path].filter(p => p !== undefined))));
const input = (item: MilestoneRef) => `${item.ticketId}${item.output ? `/${item.output}` : ''}${item.generation === undefined ? '' : `@${item.generation}`}`;
const links = (items: readonly PanelLink[]) => [...new Map(items.map(item => [id(item.tab, item.key), item])).values()];
const groupLink = (groupId: string): PanelLink => ({ tab: views.group, key: groupId, label: `Group ${groupId}` });
const ticketLink = (ticketId: string): PanelLink => ({ tab: views.ticket, key: ticketId, label: `Ticket ${ticketId}` });
const memberLink = (attemptId: string, member: string): PanelLink => ({ tab: views.member, key: attemptId, label: `Member ${teamMemberName(member)}` });
const changeLink = (key: string, label: string): PanelLink => ({ tab: views.change, key, label });
const evidenceLink = (key: string, label: string): PanelLink => ({ tab: views.evidence, key, label });
const outputLink = (ticketId: string, name: string, generation?: number): PanelLink => ({ tab: views.output,
  key: id(ticketId, name, generation ?? 'planned'), label: `Output ${ticketId}/${name}${generation === undefined ? '' : `@${generation}`}` });

function row(key: string, title: string, subtitle: string | undefined, detail: () => string[], related?: () => PanelLink[], tone?: Tone): PanelRow {
  return { key, title: clean(title), subtitle: subtitle && clean(subtitle), detail, links: related, tone };
}

function blocks(blockers: readonly PlanBlocker[]) {
  return blockers.flatMap(block => [`Waiting on ${block.blockedBy} · ${block.reason}`, `Owner: ${block.owner} · Next: ${block.nextAction}`, `Wake: ${block.wakeOn}`]);
}

function todos(board: Board, matches: (plan: NonNullable<Board['todos']>[number]) => boolean) {
  return (board.todos ?? []).filter(matches).flatMap(plan => plan.list.flatMap(phase => phase.items.map(item =>
    `TODO (${plan.member}, ${phase.phase}) ${item.status}: ${item.task}${item.reason ? ` · ${item.reason}` : ''}`)));
}

function span({ start, end, outputStart, outputEnd }: Span) { return `[${start}, ${end}) → [${outputStart}, ${outputEnd})`; }
function disputeDetails(dispute: Dispute) {
  const ref = (ref: Dispute['baseRef']) => ref === undefined ? unknown : ref === null ? 'Absent' :
    !pathVisible(ref.path) ? 'Redacted' : `${ref.path} · ${ref.revision ?? ref.object ?? 'metadata only'}`;
  return [`Conflict ${dispute.operation}/${dispute.kind} · ${dispute.scope} · ${dispute.status}`, `Paths: ${paths(dispute.paths)}`,
    `Base (${dispute.baseRev}): ${ref(dispute.baseRef)}`, `Local work r${dispute.workRev}: ${ref(dispute.oursRef)}`,
    `Target (${dispute.targetRev}): ${ref(dispute.theirsRef)}`,
    ...(dispute.coordinates?.flatMap(item => [...(item.ours ? [`Local bytes: ${span(item.ours)}`] : []),
      ...(item.theirs ? [`Target bytes: ${span(item.theirs)}`] : [])]) ?? []),
    ...dispute.contributors.map(c => `${c.side ?? c.origin}: ${c.member} · ${c.groupId}/${c.ticketId} · ${c.revision}${c.contact ? ` · contact ${c.contact}` : ''}`),
    `Owner: ${dispute.owner ?? unknown}`, `Next: ${dispute.nextAction}`];
}

function attribution(fragment: Fragment) {
  return `${fragment.member ?? 'Unattributed'} · ${fragment.ticketId ?? unknown} · ${fragment.id} · r${fragment.revision}`;
}

interface GroupLedger {
  drafts: Fragment[];
  jobs: OperationRecord[];
  checkpoint?: string;
  checkpointSeq?: number;
  restoringCheckpoint?: string;
  auditIssue?: string;
  fenced: boolean;
  unavailable: boolean;
}
function readGroupLedger(board: Board, db: Database, group: LogicalGroup): GroupLedger {
  const empty = { drafts: [], jobs: [], fenced: false, unavailable: false };
  try {
    const tx = readLedger(board, db, group.groupId);
    if (!tx) return { ...empty, unavailable: group.workRev !== 0 || Boolean(group.checkpointId) };
    return { drafts: fragmentHistory(tx), jobs: unfinished(tx), checkpoint: tx.state.checkpoint?.id,
      checkpointSeq: tx.state.checkpoint?.seq, restoringCheckpoint: tx.state.restoreCheckpointId,
      auditIssue: tx.state.issue?.id, fenced: !!tx.state.fence, unavailable: false };
  } catch (error) {
    if (!(error instanceof ContributionError) || error.code !== 'AUDIT_UNKNOWN') throw error;
    return { ...empty, unavailable: true };
  }
}

function jobDetails(call: OperationRecord) {
  return [`Operation ${call.callId}: ${call.phase}`, `Paths: ${call.paths === null ? 'Unscoped until audited' : paths(call.paths)}`,
    `Native job IDs: ${list(call.job?.ids, unknown)}`, `Owner: ${call.job?.owner ?? call.attempt.member}`,
    `Operation checkpoint: ${call.start.id} (sequence ${call.start.seq})`,
    ...(call.job?.terminal?.map(job => `${job.id}: ${job.status}`) ?? [])];
}

function hasVerifiedBatch(batch: Publication, journal: PublicationPlan | undefined) {
  return !!journal && journal.state === 'published' && journal.verified === true && journal.inFlight === undefined &&
    journal.expectedMain === batch.previousRev && journal.treeRef === batch.publishedRev && batch.treeRef === batch.publishedRev &&
    batch.previousRev !== batch.publishedRev && journal.sourceGroup === batch.sourceGroup && !!batch.files?.length &&
    batch.files.length === journal.items.length && journal.items.length === journal.receipts.length &&
    isDeepStrictEqual(journal.attemptIds, batch.attemptIds) && isDeepStrictEqual(journal.receipts, batch.diskReceipts);
}

/** Historical verification and delivery receipts, not a fresh read of Git. */
export function sharedDelivery(board: Board, startingCommit?: string) {
  const freeze = freezeStatus(board);
  const status = 'id' in freeze ? freeze : undefined;
  const ws = board.workspace;
  const pending = board.publicationPending;
  const binding = status?.binding;
  const start = status?.startingCommit ?? startingCommit;
  const verified = !pending && status?.state === 'verified' && !!start && (!startingCommit || startingCommit === start) &&
    !!status.paths && !!binding?.tree && !!binding.parent && !!binding.targetRef;
  const git = board.delivery;
  const state = git?.state === 'pending' ? 'Git delivery requires recovery'
    : git && verified && board.closed && git.commit === status.commitId && binding.tree === git.tree && binding.parent === git.parent
      ? git.state === 'committed' ? 'Local Git commit verified; not pushed' : 'No team changes; existing Git commit verified'
    : pending?.state === 'recovery_required' ? 'Recovery required'
    : pending ? 'Publication not settled'
    : verified ? status.paths!.length ? 'Candidate verified; not delivered' : 'No team changes to commit; verified'
    : status?.state === 'verified' || (status?.state === 'stale' && !binding) ? 'Verification proof unavailable or no longer current'
    : status?.state === 'stale' ? 'Verification stale; rerun finish'
    : status?.state === 'blocked' ? 'Verification blocked'
    : status ? 'Verification pending' : 'Not verified';
  const layer = (values?: readonly string[]) => values === undefined ? unknown : `${verified ? 'Verified at check' : 'Observed at check'} · ${paths(values)}`;
  return { state, detail: [
    `Status: ${state}`, `Real Git branch: ${ws?.targetRef ?? binding?.targetRef ?? unknown}`, `Starting Git commit: ${start ?? unknown}`,
    `Actual Git parent at check: ${binding?.parent ?? unknown}`, `Candidate Git tree: ${binding?.tree ?? unknown}`,
    ...(git?.state === 'pending' ? [`Git stage: ${git.journal?.stage ?? 'pending'}`, `Candidate commit: ${git.journal?.commit ?? unknown}`,
      git.reason ?? guidance.reconcileWorktree] :
      [`Final Git commit: ${status?.commitId ?? 'Not verified'}`]),
    `Current virtual mainline: ${ws?.head ?? unknown}`,
    `Virtual mainline at verification: ${binding?.mainRev ?? unknown}`, `Team candidate paths: ${status?.paths ? paths(status.paths) : unknown}`,
    `User staged: ${layer(status?.stagedPaths)}`, `User unstaged: ${layer(status?.unstagedPaths)}`,
    `User untracked: ${layer(status?.untrackedPaths)}`, `Unverified user paths: ${status?.unverifiedUserPaths ? paths(status.unverifiedUserPaths) : unknown}`,
    ...(status?.message ? [`Proposed Git message: ${status.message}`] : []),
    ...(pending ? [`Unsettled batch: ${pending.batchId} · ${pending.state}`] : []),
    ...(status?.failure ? [`${status.failure.code}: ${status.failure.reason}`,
      ...(status.failure.path && pathVisible(status.failure.path) ? [`Blocking path: ${status.failure.path}`] : []),
      ...(status.failure.nextAction ? [`Next: ${status.failure.nextAction}`] : []),
      ...(status.failure.approval ? [`Overlap digest: ${status.failure.approval}`, `Ranges: ${JSON.stringify(status.failure.ranges)}`] : []),
      ...blocks(status.failure.blockers ?? [])] : []),
    ...(status?.review ? [`Review duty: ${status.review.ticketId} · ${status.review.result?.outcome ?? 'pending'}`] : []),
  ] };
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

export function createSharedPanelData(board: Board, db?: Database, startingCommit?: string) {
  const pages: PanelPage[] = sharedPanelTabs.map(() => ({ rows: [], empty: 'No evidence recorded for this view.' }));
  if (!board.workspace || !db) {
    pages[0].rows.push(row('uninitialized', 'No shared workspace goal', undefined, () => [guidance.startGoal]));
    return (tab: number) => pages[tab];
  }
  const ws = board.workspace;
  const progress = planProgress(board);
  const agreements = groupsProjection(board);
  const delivery = sharedDelivery(board, startingCommit);
  const events = allEvents(board, db).reverse();
  const unread = collaborationUnread(board, db);
  const byTicket = new Map(board.tickets.map(ticket => [ticket.id, ticket]));
  const registered = new Map((board.groups ?? []).map(group => [group.groupId, group]));
  const batches = new Map((board.publications ?? []).map(batch => [batch.batchId,
    { batch, verified: hasVerifiedBatch(batch, readPublicationPlan(db, ws.goalId, batch.batchId)) }]));
  const currentEvents = new Map<string, ChangeNotice[]>();
  for (const event of events) {
    if (event.kind !== 'pending' && event.dispute?.status !== 'open') continue;
    const entries = currentEvents.get(event.groupId) ?? [];
    entries.push(event);
    currentEvents.set(event.groupId, entries);
  }
  const ledgers = new Map((board.groups ?? []).map(group => [group.groupId, readGroupLedger(board, db, group)]));
  const waits = new Map(progress.groups.flatMap(group => group.tickets.map(ticket => [ticket.id, ticket.blockers] as const)));
  const forGroup = new Map<string, PanelLink[]>();
  const forTicket = new Map<string, PanelLink[]>();
  const associate = (link: PanelLink, groupId?: string, ticketId?: string) => {
    if (groupId) { const entries = forGroup.get(groupId) ?? []; entries.push(link); forGroup.set(groupId, entries); }
    if (ticketId) { const entries = forTicket.get(ticketId) ?? []; entries.push(link); forTicket.set(ticketId, entries); }
  };
  const add = (tab: number, item: PanelRow) => pages[tab].rows.push(item);
  const relatedTo = (ticket: Ticket) => {
    const references = [...(ticket.inputs ?? []), ...(ticket.active?.inputVersions ?? []),
      ...(ticket.edges?.filter(edge => edge.kind !== 'exclusive') ?? [])];
    return links([...(ticket.groupId ? [groupLink(ticket.groupId)] : []), ...(forTicket.get(ticket.id) ?? []),
      ...references.flatMap(ref => {
        if (!ref.output) return byTicket.has(ref.ticketId) ? [ticketLink(ref.ticketId)] : [];
        const stage = agreements.stages.findLast(stage => stage.ticketId === ref.ticketId && stage.output === ref.output &&
          (ref.generation === undefined || stage.generation === ref.generation));
        return [outputLink(ref.ticketId, ref.output, stage?.generation)];
      }),
      ...ticket.depends.filter(dep => byTicket.has(dep)).map(ticketLink), ...(waits.get(ticket.id) ?? []).flatMap(block => {
        const provider = block.blockedBy.split('/')[0];
        return [...(byTicket.has(provider) ? [ticketLink(provider)] : []), ...(block.reasonGroup && registered.has(block.reasonGroup) ? [groupLink(block.reasonGroup)] : [])];
      })]);
  };

  for (const ticket of board.tickets) {
    const attempts: Assignment[] = [...(ticket.active ? [ticket.active] : []), ...ticket.history.toReversed()];
    const keys = new Set<string>();
    for (const attempt of attempts) {
      const key = attempt.attemptId ?? id(ticket.id, attempt.member, attempt.version, attempt.phase);
      if (keys.has(key)) continue;
      keys.add(key);
      const live = attempt === ticket.active && !board.closed && attempt.runEpoch === ws.runEpoch && !!ws.coordinator;
      const counts = unread.get(key);
      const history = ticket.history.find(entry => entry === attempt);
      const groupId = attempt.group ?? ticket.groupId;
      const duty = groupId && registered.get(groupId)?.members.find(member => member.attemptId === attempt.attemptId);
      add(views.member, row(key, teamMemberName(attempt.member), `${ticket.id} · ${live ? attempt.state ?? 'registered' : 'historical'}`, () => [
        `Assignment: ${ticket.id} · v${attempt.version} · ${attempt.member}`, `Group: ${groupId ?? unknown}`,
        `Attempt: ${attempt.attemptId ?? unknown} · ${live ? attempt.state ?? 'registered' : 'historical (not live)'}`,
        ...(duty ? [`Joined at ${duty.joinedSeq}${duty.leftSeq === undefined ? '' : ` · Left at ${duty.leftSeq}`}`,
          ...(duty.successors?.map(item => `Successor: ${item.member} · ${item.ticketId}`) ?? [])] : []),
        `Inbox unread: ${counts?.unread ?? unknown} · Read cursor: ${counts?.readCursor ?? unknown}`,
        `Actual pinned inputs: ${list(attempt.inputVersions?.map(input))}`, ...todos(board, plan => live && plan.member === attempt.member && plan.ticket === ticket.id),
        ...(history?.report ? [`Recorded outcome: ${history.report.outcome}`, `Evidence: ${list(history.report.evidence)}`] : []),
      ], () => relatedTo(ticket).filter(link => link.tab !== views.member).concat(ticketLink(ticket.id))));
      associate(memberLink(key, attempt.member), groupId, ticket.id);
      const report = history?.report;
      if (report) {
        const proofKey = id('handoff', key);
        add(views.evidence, row(proofKey, `Handoff ${ticket.id} · ${teamMemberName(attempt.member)}`, report.outcome, () => [
          `Recorded report: ${report.outcome} · ${ticket.id} v${attempt.version}`, `Attempt: ${attempt.attemptId ?? unknown}`,
          `Pinned inputs: ${list(attempt.inputVersions?.map(input))}`, `Evidence: ${list(report.evidence, unknown)}`,
        ], () => [ticketLink(ticket.id), memberLink(key, attempt.member)]));
        associate(evidenceLink(proofKey, `Handoff ${ticket.id} · ${teamMemberName(attempt.member)}`), groupId, ticket.id);
      }
    }
    add(views.ticket, row(ticket.id, `${ticket.id} ${ticket.title}`, `${statusLabel[ticket.status]} · ${ticket.name}`, () => [
      `Status: ${ticket.status} · Version: ${ticket.version}${ticket.reason ? ` · ${ticket.reason}` : ''}`,
      ...(ticket.pendingCancellation ? [`Cancellation pending: ${ticket.pendingCancellation}`] : []),
      `Group: ${ticket.groupId ?? unknown} · Expert: ${ticket.name} · ${ticket.access}`, `Current step: ${ticket.active?.state ?? 'No active attempt'}`,
      `Conditions: ${list(ticket.covers)}`, `Criteria: ${list(ticket.criteria)}`, `Declared inputs: ${list(ticket.inputs?.map(input))}`,
      `Actual pinned inputs: ${list(ticket.active?.inputVersions?.map(input))}`, ...blocks(waits.get(ticket.id) ?? []),
      ...ticket.history.toReversed().flatMap(entry => [`${entry.member} v${entry.version} · ${entry.report?.outcome ?? entry.state ?? unknown}`,
        ...(entry.report?.evidence.length ? [`Evidence: ${list(entry.report.evidence)}`] : [])]),
    ], () => relatedTo(ticket)));
    associate(ticketLink(ticket.id), ticket.groupId);
  }
  if (ws.coordinatorMember) {
    const key = id('coord', ws.coordinatorMember);
    const member = ws.coordinatorMember;
    add(views.member, row(key, member, 'Coordinator', () => [`Authority: ${ws.coordinator ? 'Registered' : unknown}`, ...todos(board, plan => plan.member === member && !plan.ticket)]));
  }

  const stageHistory = Map.groupBy(agreements.stages, stage => stage.ticketId);
  for (const ticket of board.tickets) {
    const history = Map.groupBy(stageHistory.get(ticket.id) ?? [], stage => stage.output);
    const declared = new Map(ticket.outputs?.map(output => [output.name, output.allowedGroups]));
    for (const name of unique([...declared.keys(), ...history.keys()])) {
      const consumption = agreements.consumption.filter(item => item.providerTicketId === ticket.id && item.output === name);
      const consumers = unique([...(declared.get(name) ?? []), ...consumption.map(item => item.groupId), ...board.tickets.flatMap(other =>
        other.groupId && (other.inputs?.some(ref => ref.ticketId === ticket.id && ref.output === name) ||
          other.edges?.some(edge => edge.kind !== 'exclusive' && edge.ticketId === ticket.id && edge.output === name)) ? [other.groupId] : []),
        ...agreements.groups.flatMap(group => group.commitments.flatMap(promise => promise.providerTicketId === ticket.id && promise.output === name ? promise.consumerGroupIds : [])),
      ]).filter(group => group !== ticket.groupId && registered.has(group));
      const stages = history.get(name)?.reverse() ?? [undefined];
      for (const stage of stages) {
        const target = outputLink(ticket.id, name, stage?.generation);
        const artifact = ticket.planArtifacts?.[name];
        const publication = stage && batches.get(stage.batchId);
        const batch = publication && publication.batch;
        const journal = stage && !batch && readPublicationPlan(db, ws.goalId, stage.batchId);
        const proved = stage && (publication ? publication.verified && publication.batch.publishedRev === stage.mainRev && publication.batch.attemptIds.includes(stage.attemptId)
          : journal && journal.state === 'published' && journal.verified && journal.expectedMain === stage.mainRev &&
            journal.items.length === 0 && journal.attemptIds.includes(stage.attemptId));
        const state = !stage ? 'Not published' : stage.superseded ? 'Outdated' : !proved ? 'Publication proof unavailable' :
          artifact?.generation !== stage.generation || artifact.state !== 'available' ? 'Historical / not available' :
          batch ? 'Published output' : 'Verified output without team file changes';
        const source = stage?.groupId ?? ticket.groupId;
        add(views.output, row(target.key, `${name}${stage ? `@${stage.generation}` : ''}`, `${state} · ${source ?? unknown}`, () => [
          `Producer: ${source ?? unknown}/${ticket.id} · Contact: ${ticket.active?.member ?? ticket.id}`,
          `Consumer groups: ${list(consumers)}`, `Published version: ${stage?.mainRev ?? unknown}`, `Current mainline: ${ws.head ?? unknown}`,
          ...(stage?.superseded && 'reason' in stage.superseded ? [`Outdated: ${stage.superseded.reason}`] : []),
          ...(stage ? [`Tree: ${stage.tree}`, `Batch: ${stage.batchId}`, `Producer attempt: ${stage.attemptId}`, `Evidence: ${list(stage.evidence)}`] : []),
          ...consumers.map(groupId => {
            const consumed = stage && consumption.findLast(item => item.groupId === groupId && item.generation === stage.generation);
            const available = stage && proved && !board.publicationPending && inputStage(board, groupId, { ticketId: ticket.id, output: name, generation: stage.generation });
            return `${groupId}: ${consumed ? `Consumed @${consumed.generation} on ${consumed.syncedRev}${available ? '' : ' (historical)'}` : available ? 'Synchronized; consumption not recorded' : 'Waiting for a usable synchronized version'}`;
          }),
        ], () => links([...(source ? [groupLink(source)] : []), ...consumers.map(groupLink), ticketLink(ticket.id),
          ...(stage && pages[views.member].rows.some(member => member.key === stage.attemptId) ? [memberLink(stage.attemptId, ticket.history.find(entry => entry.attemptId === stage.attemptId)?.member ?? stage.attemptId)] : []),
          ...(batch ? [changeLink(id('batch', batch.batchId), `Batch ${batch.batchId}`)] : []),
        ])));
        associate(target, source, ticket.id);
        for (const consumer of consumers) associate(target, consumer);
      }
    }
  }

  for (const [groupId, ledger] of ledgers) {
    for (const fragment of ledger.drafts) {
      const key = id('draft', groupId, fragment.id);
      add(views.change, row(key, `Draft · ${fragment.member ?? 'Unattributed'}`, `${groupId} · ${fragment.status}`, () => [
        `Unpublished · ${attribution(fragment)}`, `Paths: ${filePaths(fragment.files)}`, `Operation: ${fragment.callId}`,
        `Prerequisite changes: ${list(fragment.prerequisites)}`, `Checkpoint: ${ledger.checkpoint ?? unknown}`,
      ], () => [groupLink(groupId), ...(fragment.ticketId && byTicket.has(fragment.ticketId) ? [ticketLink(fragment.ticketId)] : [])]));
      associate(changeLink(key, `Draft ${fragment.member ?? fragment.id}`), groupId, fragment.ticketId ?? undefined);
    }
    for (const job of ledger.jobs) {
      const key = id('job', groupId, job.callId);
      add(views.evidence, row(key, `Job · ${job.attempt.member}`, job.phase, () => jobDetails(job), () => [groupLink(groupId), ticketLink(job.attempt.id)]));
      associate(evidenceLink(key, `Job ${job.callId}`), groupId, job.attempt.id);
    }
  }
  for (const { batch, verified } of [...batches.values()].reverse()) {
    const key = id('batch', batch.batchId);
    const actors = unique((batch.fragments ?? []).flatMap(fragment => fragment.ticketId && byTicket.has(fragment.ticketId) ? [fragment.ticketId] : []));
    add(views.change, row(key, verified ? `Published batch ${batch.batchId}` : `Unverified batch ${batch.batchId}`, batch.sourceGroup, () => [
      `Publication: ${verified ? 'Recorded physical receipts (historical)' : 'Evidence missing'}`,
      `Previous mainline: ${batch.previousRev ?? unknown}`, `Published version: ${batch.publishedRev ?? unknown}`, `Current mainline: ${ws.head ?? unknown}`,
      `Paths: ${paths(batch.paths)}`, `Disk operation receipts: ${batch.diskReceipts?.length ?? unknown}`,
      ...(batch.fragments ?? []).map(attribution), 'A worktree publication is not a Git commit.',
    ], () => [groupLink(batch.sourceGroup), ...actors.map(ticketLink)], verified ? 'success' : 'warning'));
    associate(changeLink(key, `Batch ${batch.batchId}`), batch.sourceGroup);
    for (const actor of actors) associate(changeLink(key, `Batch ${batch.batchId}`), undefined, actor);
  }
  for (const event of events) {
    const key = id('event', event.eventId);
    const source = event.sourceGroup;
    const sourceLabel = event.kind === 'external' ? 'External worktree edit' : source ?? unknown;
    const authors = unique(event.contributors?.map(item => item.ticketId).filter(t => byTicket.has(t)) ?? []);
    add(views.change, row(key, `${event.kind} #${event.seq}`, `${event.groupId} · ${event.summary}`, () => [
      event.summary, `Source: ${sourceLabel} · Group: ${event.groupId}`, `Paths: ${paths(event.paths)}`,
      `From: ${event.baseRev ?? unknown} · Target: ${event.targetRev ?? unknown} · Work: ${event.workRev ?? unknown}`,
      ...(event.callId ? [`Operation: ${event.callId}`] : []), ...(event.wakeOn !== undefined ? [`Wake: ${event.wakeOn}`] : []),
      ...(event.ranges?.filter(item => pathVisible(item.path)).flatMap(item => [`${item.path}: ${item.spans?.map(span).join(', ') || 'byte alignment not proven'}`]) ?? []),
      ...(event.dispute ? disputeDetails(event.dispute) : (event.contributors ?? []).map(c => `${c.member} · ${c.ticketId} · ${c.revision}`)),
    ], () => links([groupLink(event.groupId),
      ...(source && source !== event.groupId && registered.has(source) ? [groupLink(source)] : []), ...authors.map(ticketLink)])));
    associate(changeLink(key, `${event.kind} #${event.seq}`), event.groupId);
    for (const author of authors) associate(changeLink(key, `${event.kind} #${event.seq}`), undefined, author);
  }

  const combination = new Map<string, { status: string; blockers: PlanBlocker[] }>();
  for (const entry of agreements.groups) {
    const group = registered.get(entry.groupId)!;
    const ledger = ledgers.get(group.groupId)!;
    const behind = !ws.head || group.syncedRev !== ws.head;
    const sync = behind ? 'Pending synchronization' : ledger.unavailable ? 'Synchronization proof unavailable' :
      board.publicationPending ? 'At last verified mainline; worktree unsettled' : 'Synchronized';
    const branchEvents = currentEvents.get(group.groupId) ?? [];
    const openDisputes = branchEvents.filter(event => event.dispute?.status === 'open');
    const pendingSync = branchEvents.find(event => event.kind === 'pending' && event.targetRev === ws.head &&
      event.baseRev === group.syncedRev && event.workRev === group.workRev);
    const status = ledger.unavailable ? 'Checkpoint proof unavailable' : ledger.auditIssue || openDisputes.length ? 'Blocked' :
      entry.phase === 'done' && board.publicationPending ? 'Worktree publication unsettled' :
      entry.phase === 'done' && (ledger.jobs.length || ledger.fenced || ledger.drafts.some(item => item.status !== 'generated')) ? 'Unsettled work' : entry.phase;
    const groupBlockers = entry.blockers.filter((block): block is PlanBlocker => 'blockedBy' in block);
    combination.set(group.groupId, { status, blockers: groupBlockers });
    const tickets = progress.groups.find(p => p.groupId === group.groupId)?.tickets ?? [];
    const owed = entry.commitments.filter(promise => !promise.artifact || promise.outstanding.length);
    const detail = () => [
      `Goal: ${group.purpose ?? unknown}`, `State: ${status}${group.reason ? ` · ${group.reason}` : ''} · Owner: ${group.integrationOwner ?? group.groupId}`,
      `Mainline: ${ws.head ?? unknown}`, `Branch head: ${group.head}`, `${sync}: ${group.syncedRev} → ${ws.head ?? unknown}`, `Shared work revision: ${group.workRev}`,
      ...(behind && pendingSync ? [`Wait: ${pendingSync.summary}`, `Wake: ${pendingSync.wakeOn ?? unknown}`] : []),
      `Checkpoint: ${ledger.checkpoint ?? unknown}${ledger.checkpointSeq === undefined ? '' : ` · sequence ${ledger.checkpointSeq}`}`,
      ...(ledger.restoringCheckpoint ? [`Restoration checkpoint: ${ledger.restoringCheckpoint}`] : []),
      ...(ledger.auditIssue ? [`Audit issue: ${ledger.auditIssue} · Next: ${guidance.recoverCheckpoint}`] : []),
      `Unpublished drafts: ${ledger.unavailable ? unknown : ledger.drafts.length} · Unsettled operations: ${ledger.unavailable ? unknown : ledger.jobs.length}`,
      `Open conflicts: ${openDisputes.length}`, `Conditions: ${list(group.covers)}`, `Milestones: ${list(group.milestones)}`,
      `Pending questions: ${list([...(group.openIssues ?? []), ...agreements.issues.filter(issue => issue.groupIds.includes(group.groupId) && !issue.decision).map(issue => issue.issueId)])}`,
      ...tickets.map(ticket => `${ticket.id}: ${ticket.status}${ticket.duty ? ` · ${ticket.member} (${ticket.duty})` : ''}`),
      ...(owed.length ? owed.map(promise => `Owes ${promise.output} → ${list(promise.outstanding.length ? promise.outstanding : promise.consumerGroupIds)} · Contact: ${promise.contact} · Needed: ${promise.neededAt}`) : ['No outstanding output commitment recorded']),
      ...blocks(groupBlockers), ...tickets.flatMap(ticket => blocks(ticket.blockers)),
    ];
    const groupLinks = () => links(forGroup.get(group.groupId) ?? []);
    const current = tickets.filter(ticket => ticket.duty).map(ticket => `${ticket.member}/${ticket.id}`);
    add(views.group, row(group.groupId, `${group.name} · ${status}`, `${list(current, 'No active duty')} · Owes ${owed.length}`, detail, groupLinks));
    add(views.overview, row(group.groupId, `${group.name} · ${status}`, `${list(current, 'No active duty')} · Owes ${owed.length}`, detail, () => [groupLink(group.groupId)]));
    for (const review of entry.reviews) {
      const key = id('review', review.snapshotId);
      add(views.evidence, row(key, `Review ${review.ticketId}`, `${review.verdict ?? 'pending'} · ${review.current ? 'current input' : 'outdated input'}`, () => [
        `Immutable snapshot: ${review.snapshotId}`, `Mainline: ${review.mainRev}`, `Tree: ${review.tree}`, `Criteria: ${list(review.criteria)}`,
        `Evaluator: ${review.evaluator ?? unknown}`, `Proof: ${list(review.evidence, unknown)}`,
      ], () => [groupLink(group.groupId), ticketLink(review.ticketId)]));
      associate(evidenceLink(key, `Review ${review.ticketId}`), group.groupId, review.ticketId);
    }
  }
  const outcomes = progress.coverage.map(condition => {
    const responsible = condition.tickets.filter(ticket => ticket.responsible);
    const blocked = condition.state === 'disputed' || responsible.some(ticket => ['blocked', 'escalated'].includes(ticket.status));
    const groupIds = new Set(condition.groups.filter(groupId => registered.get(groupId)?.required !== false));
    for (const ticket of responsible) if (ticket.groupId) groupIds.add(ticket.groupId);
    const unverifiedGroups: string[] = [];
    for (const groupId of groupIds) if (combination.get(groupId)?.status !== 'done') unverifiedGroups.push(groupId);
    const covered = condition.state === 'complete';
    const status = covered ? groupIds.size && !unverifiedGroups.length ? 'Verified' : 'Coverage complete; pending group verification'
      : blocked ? 'Blocked' : condition.state === 'uncovered' ? 'Uncovered' : 'Pending review';
    return row(id('condition', condition.id), `${condition.id} · ${status}`, condition.text, () => [
      `${condition.id} r${condition.revision} · ${status}`, condition.text, `Groups: ${list(condition.groups)}`,
      `Responsible duties: ${list(responsible.map(ticket => ticket.id))}`, ...responsible.flatMap(ticket => blocks(waits.get(ticket.id) ?? [])),
      ...(covered ? unverifiedGroups.flatMap(groupId => {
        const group = combination.get(groupId);
        return [`Group ${groupId}: ${group?.status ?? unknown}`, ...blocks(group?.blockers ?? [])];
      }) : []),
    ], () => [...condition.groups.map(groupLink), ...responsible.map(ticket => ticketLink(ticket.id))]);
  });
  pages[views.overview].rows.unshift(row('coverage', outcomes.length ? 'Goal outcomes' : 'Goal coverage not recorded', undefined,
    () => outcomes.length ? outcomes.map(item => `${item.title} · ${item.subtitle}`) : ['No verified user outcome can be inferred.'],
    () => outcomes.map(item => ({ tab: views.overview, key: item.key, label: item.title }))));
  pages[views.overview].rows.push(...outcomes);

  const final = freezeStatus(board);
  const review = 'id' in final ? final.review : undefined;
  if ('id' in final) {
    const reviewer = review && byTicket.get(review.ticketId);
    add(views.evidence, row('git', 'Git candidate evidence', final.state, () => [
      `Candidate tree: ${final.binding?.tree ?? unknown}`, `Mainline at check: ${final.binding?.mainRev ?? unknown}`,
      ...(final.checks?.map(check => `${check.name}: ${check.outcome} · tree ${check.candidateTree}`) ?? []),
      ...(review ? [`Duty: ${review.ticketId} · ${review.result?.outcome ?? 'pending'}`, `Evaluator: ${review.result?.evaluator ?? unknown}`,
        `Snapshot: ${review.snapshotId}`, `Criteria: ${list(review.criteria)}`, `Evidence: ${list(review.result?.evidence, unknown)}`] : []),
      ...(final.failure ? [`${final.failure.code}: ${final.failure.reason}`] : []),
    ], () => [{ tab: views.delivery, key: 'git', label: 'Git delivery' }, ...(reviewer ? [ticketLink(reviewer.id)] : [])]));
    associate(evidenceLink('git', 'Git candidate evidence'), reviewer?.groupId, reviewer?.id);
  }
  const pending = board.publicationPending;
  const pendingKey = id('publication', pending?.batchId ?? 'none');
  add(views.delivery, row('git', 'Git delivery', delivery.state, () => delivery.detail, () => [
    ...(pending ? [{ tab: views.delivery, key: pendingKey, label: `Unsettled publication ${pending.batchId}` }] : []),
    ...('id' in final ? [evidenceLink('git', 'Git candidate evidence')] : []),
    ...(review && byTicket.has(review.ticketId) ? [ticketLink(review.ticketId)] : []),
  ]));
  if (pending) {
    const journal = readPublicationPlan(db, ws.goalId, pending.batchId);
    const matching = journal && journal.state === pending.state && journal.expectedMain === pending.mainRev && journal.sourceGroup === pending.sourceGroup;
    const progress = matching ? publicationProgress(journal) : undefined;
    add(views.delivery, row(pendingKey, `Unsettled batch ${pending.batchId}`, pending.state, () => [
      `Source group: ${pending.sourceGroup}`, `Last established mainline: ${pending.mainRev}`, `Current mainline: ${ws.head ?? unknown}`,
      ...(progress ? [progress.reason ?? 'Publication does not have a settled worktree receipt.',
        ...progress.items.flatMap(item => pathVisible(item.path) ? [`${item.path} · ${item.operation} · ${item.state}`] : [])]
        : ['Durable per-path journal is unavailable; disk outcome is unknown.']),
      `Owner: ${registered.get(pending.sourceGroup)?.integrationOwner ?? 'Coordinator'}`,
      ...(pending.state === 'recovery_required' ? ['Recovery baseline: Not established', guidance.recoverJournal]
        : [guidance.waitWorktree]),
    ], () => registered.has(pending.sourceGroup) ? [groupLink(pending.sourceGroup)] : [], 'warning'));
  }
  const supervision = board.supervision;
  const ended = supervision?.final;
  if (ended) add(views.overview, row('final-report', `Run ended · ${ended.summary}`, ended.coordinator,
    () => [new Date(ended.at).toISOString(), ended.commit ?? 'No delivery recorded for this run.']));
  if (supervision?.current) {
    const { current, history } = supervision;
    for (const report of [current, ...history.toReversed()]) {
      const key = id('report', report.id);
      const title = `Report #${report.id} · ${report.status}`;
      const subtitle = `${new Date(report.at).toLocaleTimeString()} · ${report.coordinator}`;
      const feedback = report.feedback;
      const detail = () => [
        `${report.reason} · r${report.revision} · ${new Date(report.at).toISOString()}`,
        ...(report.replyTo ? [`Response to #${report.replyTo}`] : []),
        report.summary, ...report.evidence, `Next: ${report.next}`,
        ...(feedback ? [`Main · ${feedback.decision} · inspected r${feedback.inspectedRevision}`, feedback.summary, ...feedback.evidence]
          : [board.closed ? 'Unreviewed at closure' : 'Awaiting independent inspection by Main']),
      ];
      const tone = report.status === 'adjust' ? 'warning' : report.status === 'confirmed' ? 'success' : 'accent';
      add(views.decision, row(key, title, subtitle, detail, undefined, tone));
      if (report === current) pages[views.overview].rows.splice(1, 0, row(key, title, subtitle, detail,
        () => [{ tab: views.decision, key, label: 'Report history' }], tone));
    }
  }
  for (const item of feedbackStatus(board)) {
    const decision = item.decisions.at(-1);
    const targets = unique([...(decision?.tickets ?? []), ...(decision?.successors ?? [])]);
    add(views.decision, row(id('feedback', item.feedbackId), `Feedback #${item.feedbackId}`, item.disposition ?? 'Decision pending', () => [
      `Intent: ${item.intent} · Delivery to coordinator: ${item.delivered ? 'Recorded' : 'Not confirmed'}`, `Decision: ${item.disposition ?? unknown}`,
      ...(decision ? [`Reason: ${decision.reason}`, `Affected or successor duties: ${list(targets)}`] : []),
      `Execution verified: ${item.executed ? 'Yes' : 'No'}`, `Replies recorded: ${item.replies.length}`,
      `Reply confirming verified execution: ${item.replied ? 'Yes' : 'No'}`,
    ], () => targets.filter(target => byTicket.has(target)).map(ticketLink)));
  }
  for (const decision of board.control?.decisions ?? []) add(views.decision, row(id('decision', decision.id, decision.revision),
    `Decision ${decision.id}`, `Goal r${decision.goalRevision} · Control r${decision.revision}`, () => [decision.reason]));
  for (const choice of board.control?.alternatives ?? []) {
    const key = id('variant', choice.id);
    add(views.decision, row(key, `Alternatives ${choice.id}`, choice.choice ? `Selected ${choice.choice.groupId}` : 'Selection pending', () => [
      `Compared groups: ${list(choice.groups)}`, `Mainline: ${choice.head}`, `Criteria: ${list(choice.criteria)}`,
      ...(choice.choice ? [`Selected: ${choice.choice.groupId}`, `Reason: ${choice.choice.reason}`, `Evidence: ${list(choice.choice.evidence)}`,
        ...(choice.choice.feedbackId ? [`Feedback #${choice.choice.feedbackId}`] : [])] : [guidance.recordChoice]),
    ], () => choice.groups.filter(group => registered.has(group)).map(groupLink)));
    for (const groupId of choice.groups) associate({ tab: views.decision, key, label: `Alternatives ${choice.id}` }, groupId);
  }
  for (const issue of agreements.issues) {
    const key = id('issue', issue.issueId);
    add(views.decision, row(key, `${issue.kind} ${issue.issueId}`, issue.decision?.verdict ?? 'Awaiting decision', () => [
      `Groups: ${list(issue.groupIds)}`, `Opened by: ${issue.openedBy} · Contact: ${issue.contact ?? unknown}`, `Affected: ${list(issue.affectedRefs.map(input))}`,
      ...issue.proposals.map(p => `${p.participant}: ${p.proposal}`),
    ], () => issue.groupIds.filter(group => registered.has(group)).map(groupLink)));
    for (const groupId of issue.groupIds) associate({ tab: views.decision, key, label: `${issue.kind} ${issue.issueId}` }, groupId);
  }
  return (tab: number) => pages[tab];
}
