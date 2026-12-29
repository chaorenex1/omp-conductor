import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Baseline } from '../baseline/baseline.ts';
import { contributionObjects, describeDelta, treeDeltas, treeHash } from '../collaboration/contribution-replay.ts';
import type { CheckRequirement, SubmissionCheckProof } from '../collaboration/submission-check.ts';
import type { Assignment, Board, Execution, RecordEntry, Ticket, TicketRecord } from '../planning/model.ts';
import type { LogicalGroup, MilestoneRef, PinnedInput } from '../planning/plan.ts';
import { migrateTodos } from '../planning/team-todo.ts';
import { legacyCurrentRealTree, legacyInitialise, type LegacyInputBoard } from '../publication/legacy-input.ts';
import { readPublicationPlan, type SealedBatch } from '../publication/publication-state.ts';
import { legacyRevisionTree, saveLegacyRevision } from './version-legacy.ts';
import { firstFullWorkspaceFormat, type ControlGoal } from './control-db.ts';
import { archiveRetiredReceipts } from './goal-upgrade.ts';
import type { WorkspaceReceipt, WorkspaceState } from './workspace-store.ts';

export type LegacyAttempt = Omit<RecordEntry, 'phase' | 'report'> & {
  phase: Assignment['phase'] | 'review' | 'verify';
  review?: { snapshotId: string };
  report?: Omit<NonNullable<RecordEntry['report']>, 'outcome'> & { outcome: 'submit' | 'blocked' | 'pass' | 'reject' };
};
export type LegacyTicket = Omit<Ticket, 'history' | 'status' | 'planArtifacts'> & {
  status: Ticket['status'] | 'escalated' | 'approved' | 'reviewing' | 'verifying';
  history: LegacyAttempt[];
  phase?: LegacyAttempt['phase'];
  review?: { snapshotId: string };
  legacyStatus?: string;
  failures?: number;
  readySeq?: number;
  planArtifacts?: Record<string, { generation: number; state: 'available' | 'withdrawn' }>;
};
type HistoricalCheck = Pick<SubmissionCheckProof, 'name' | 'candidateTree' | 'outcome'>;
type ConfiguredCheck = { name: string; digest?: string };
type LegacyBinding = { ticketId: string; checks: { criterion?: string; check: string; digest?: string }[] };
type LegacyReview = { id: string; ticketId: string; ticketVersion: number; groupId: string; charterRev: number; mainRev: string;
  commands: Record<string, ConfiguredCheck>; criterionOwners?: Record<string, string[]>; providers?: Record<string, string>;
  supersededCriteria?: string[];
  result?: { outcome: string; proofRefs?: string[] } };
type LegacyAcceptance = { ticketId: string; attemptId: string; proofs: ({ criterion: string } &
  ({ kind: 'check'; batchId: string; check?: ConfiguredCheck } | { kind: 'review'; candidateId: string }))[] };
type LegacyBoard = Omit<Board, 'tickets' | 'freeze' | 'groups'> & {
  tickets: LegacyTicket[];
  groups?: (LogicalGroup & { required?: boolean; criteria?: string[]; promises?: unknown })[];
  stagedApproval?: unknown;
  groupChecks?: { candidates: LegacyReview[]; acceptances?: LegacyAcceptance[] };
  groupAgreements?: { production: { ticketId: string; attemptId: string; batchId: string }[] };
  freeze?: { requiredReview?: LegacyBinding; review?: { ticketId: string; commands: LegacyBinding['checks'] };
    binding?: { tree: string; mainRev: string; inputRevs?: { groupId: string; planRev: number }[] }; checks?: HistoricalCheck[] };
};

function declaredInputs(ticket: LegacyTicket): MilestoneRef[] {
  return [...ticket.depends.map(ticketId => ({ ticketId })), ...ticket.inputs ?? [],
    ...ticket.edges?.filter(edge => edge.kind !== 'exclusive') ?? []];
}

function declaredPins(pins: PinnedInput[] | undefined, refs: MilestoneRef[]) {
  return pins?.filter(pin => refs.some(ref => ref.ticketId === pin.ticketId && ref.output === pin.output &&
    (ref.generation === undefined || ref.generation === pin.generation)));
}

const checkDigest = /^[a-f0-9]{64}$/;

function addCheck(required: CheckRequirement[], name: string, digest: string | undefined, scope: CheckRequirement['scope'],
  ticketId?: string, ticketVersion?: number) {
  const definitionDigest = digest && checkDigest.test(digest) ? digest : undefined;
  if (!required.some(row => row.name === name && row.definitionDigest === definitionDigest && row.scope === scope &&
      row.ticketId === ticketId && row.ticketVersion === ticketVersion)) {
    required.push({ name, scope, ...(definitionDigest ? { definitionDigest } : { awaitingDefinition: true }), ticketId, ticketVersion });
  }
}

function addBinding(bindings: Map<string, Set<string>>, name: string, digest?: string) {
  if (!digest || !checkDigest.test(digest)) return;
  let matches = bindings.get(name);
  if (!matches) bindings.set(name, matches = new Set());
  matches.add(digest);
}

function singleBinding(bindings: Map<string, Set<string>>, name: string): string | undefined {
  const matches = bindings.get(name);
  return matches?.size === 1 ? matches.values().next().value : undefined;
}

function retainChecks(board: LegacyBoard, batches: ReadonlyMap<string, SealedBatch>, required: CheckRequirement[]) {
  const freeze = board.freeze;
  const declared = freeze?.requiredReview;
  const review = freeze?.review;
  const frozenBindings = new Map<string, Set<string>>();
  for (const check of declared?.checks ?? review?.commands ?? []) {
    let digest = check.digest;
    if (digest === undefined && check.criterion !== undefined && review && review.ticketId === declared?.ticketId) {
      const matches = review.commands.filter(run => run.check === check.check && run.criterion === check.criterion);
      if (matches.length === 1) digest = matches[0]!.digest;
    }
    addCheck(required, check.check, digest, 'candidate');
  }

  const candidates = board.groupChecks?.candidates ?? [];
  const excludedGroups = new Set(board.control?.alternatives.flatMap(alternative => alternative.choice
    ? alternative.groups.filter(groupId => groupId !== alternative.choice!.groupId) : []));
  const activeGroups = new Map(board.groups?.filter(group => group.state !== 'discarded' && !excludedGroups.has(group.groupId))
    .map(group => [group.groupId, group]));
  const frozenGroupPlans = new Map(freeze?.binding?.inputRevs?.map(row => [row.groupId, row.planRev]));
  for (const ticket of board.tickets) {
    if (ticket.submissionCheck && !checkDigest.test(ticket.submissionCheckDigest ?? '')) {
      delete ticket.submissionCheckDigest;
      addCheck(required, ticket.submissionCheck, undefined, 'development', ticket.id, ticket.version);
    }
    const group = activeGroups.get(ticket.groupId!);
    if (!group || group.planRev !== frozenGroupPlans.get(group.groupId) || ticket.status === 'cancelled' ||
        ticket.required === false || ticket.id === (declared?.ticketId ?? review?.ticketId)) continue;
    const attempt = ticket.history.at(-1);
    if (!attempt?.attemptId || attempt.state !== 'sealed' || attempt.version !== ticket.version) continue;
    const accepted = board.groupChecks?.acceptances?.findLast(row => row.ticketId === ticket.id && row.attemptId === attempt.attemptId);
    if (ticket.access === 'produce' && ticket.submissionCheck) addBinding(frozenBindings, ticket.submissionCheck, ticket.submissionCheckDigest);
    for (const proof of accepted?.proofs ?? []) {
      if (proof.kind === 'check' && proof.check) {
        const batch = batches.get(proof.batchId);
        const { name, digest } = proof.check;
        if (batch?.ticketId === ticket.id && batch.producerAttemptId === attempt.attemptId &&
            batch.checks.some(row => row.name === name && row.definitionDigest === digest)) addBinding(frozenBindings, name, digest);
      } else if (proof.kind === 'review') {
        const candidate = candidates.find(candidate => candidate.id === proof.candidateId);
        const binding = candidate?.commands[proof.criterion];
        if (binding && candidate?.groupId === group.groupId && candidate.charterRev === group.charterRev &&
            candidate.mainRev === freeze?.binding?.mainRev && candidate.providers?.[ticket.id] === attempt.attemptId &&
            candidate.criterionOwners?.[proof.criterion]?.includes(ticket.id) && candidate.result?.outcome === 'pass' &&
            candidate.result.proofRefs?.length && !candidate.supersededCriteria?.includes(proof.criterion)) {
          addBinding(frozenBindings, binding.name, binding.digest);
        }
      }
    }
  }
  for (const candidate of candidates) {
    const group = activeGroups.get(candidate.groupId);
    if (!group || candidate.charterRev !== group.charterRev ||
        !board.tickets.some(ticket => ticket.id === candidate.ticketId && ticket.version === candidate.ticketVersion)) continue;
    for (const [criterion, binding] of Object.entries(candidate.commands)) {
      // Supersession invalidates a review result, not an independently assigned duty.
      // Different checks with the same label or with different owners remain distinct.
      const owners = candidate.criterionOwners?.[criterion] ?? [];
      for (const owner of owners) {
        const ticket = board.tickets.find(ticket => ticket.id === owner);
        if (ticket && ticket.status !== 'cancelled') addCheck(required, binding.name, binding.digest, 'development', ticket.id, ticket.version);
      }
      if (!owners.length && group.required !== false && group.criteria?.includes(criterion)) {
        addCheck(required, binding.name, binding.digest, 'development');
      }
      if (group.required !== false && group.criteria?.includes(criterion) && candidate.mainRev === freeze?.binding?.mainRev &&
          candidate.result?.outcome === 'pass' && candidate.result.proofRefs?.length && !candidate.supersededCriteria?.includes(criterion)) {
        addBinding(frozenBindings, binding.name, binding.digest);
      }
    }
  }
  for (const proof of freeze?.checks ?? []) {
    const definition = proof.outcome === 'passed' && proof.candidateTree === freeze?.binding?.tree ?
      singleBinding(frozenBindings, proof.name) : undefined;
    addCheck(required, proof.name, definition, 'candidate');
  }
  if (required.length) board.requiredChecks = required;
}

function restoreBatch(board: Board, db: Database, baseline: Baseline, old: LegacyBoard, attempts: ReadonlyMap<string, LegacyAttempt>,
  required: CheckRequirement[], attempt: LegacyAttempt, batchId: string): SealedBatch | undefined {
  const goalId = board.workspace!.goalId;
  const plan = readPublicationPlan(db, goalId, batchId);
  if (!plan || plan.kind || plan.state !== 'published' || !plan.verified || plan.id !== batchId || !plan.recovery ||
      plan.intent.goalId !== goalId || plan.intent.kind !== 'contribution' || plan.sourceGroup !== attempt.group ||
      plan.intent.attemptId !== attempt.attemptId || plan.intent.actorSid !== attempt.sid || plan.intent.runEpoch !== attempt.runEpoch ||
      plan.intent.authRev !== attempt.authRev || plan.intent.mountGeneration !== attempt.generation ||
      plan.intent.rootIdentity !== attempt.rootIdentity || plan.inFlight !== undefined || plan.receipts.length !== plan.items.length) return;
  const row = db.query<{ payload: string }, [string, string, string]>(
    'SELECT payload FROM workspace_receipts WHERE goal_id=? AND attempt_id=? AND key=?').get(goalId, plan.intent.attemptId, plan.intent.opKey);
  if (!row) return;
  const receipt = JSON.parse(row.payload) as WorkspaceReceipt;
  const result = receipt.result as { batchId?: string; treeRef?: string; outcome?: string; sealed?: boolean; disposition?: string;
    checks?: unknown } | undefined;
  if (receipt.goalId !== goalId || receipt.kind !== 'contribution' || receipt.attemptId !== attempt.attemptId ||
      receipt.actorSid !== attempt.sid || receipt.runEpoch !== attempt.runEpoch || receipt.opKey !== plan.intent.opKey ||
      receipt.expectedRevision !== plan.intent.expectedRevision || receipt.state !== 'succeeded' ||
      (result?.disposition !== 'published' && result?.disposition !== 'no_change') || result.batchId !== batchId ||
      result.treeRef !== plan.treeRef || !isDeepStrictEqual(result.checks, plan.checks) ||
      (result.outcome !== 'ready' && result.outcome !== 'submit') ||
      (result.outcome === 'submit' && (!result.sealed || attempt.state !== 'sealed' || attempt.report?.outcome !== 'submit'))) return;
  const published = board.publications?.find(row => row.batchId === batchId);
  const files = plan.recovery.files;
  if (files.length && (!published || published.publishedRev !== plan.treeRef || published.previousRev !== plan.expectedMain ||
      published.sourceGroup !== plan.sourceGroup || !isDeepStrictEqual(published.attemptIds, plan.attemptIds) ||
      !isDeepStrictEqual(published.files, files) || !isDeepStrictEqual(published.diskReceipts, plan.receipts))) return;
  const checks: SubmissionCheckProof[] = [];
  if (plan.checks.length) {
    const authors = new Map([[plan.intent.attemptId, attempt]]);
    const authorities = plan.recovery.authorities ?? [];
    if (authorities.length > 1) for (const authority of authorities) {
      const author = attempts.get(authority.attemptId);
      if (author && author.authRev === authority.authRev && plan.attemptIds.includes(authority.attemptId)) authors.set(authority.attemptId, author);
    }
    const bindings = new Map<string, Set<string>>();
    for (const [attemptId, author] of authors) {
      const ticket = old.tickets.find(ticket => ticket.id === author.id);
      if (ticket?.version === author.version && ticket.submissionCheck) {
        addBinding(bindings, ticket.submissionCheck, ticket.submissionCheckDigest);
      }
      const accepted = old.groupChecks?.acceptances?.findLast(row => row.ticketId === author.id && row.attemptId === attemptId);
      for (const proof of accepted?.proofs ?? []) if (proof.kind === 'check' && proof.batchId === batchId && proof.check) {
        addBinding(bindings, proof.check.name, proof.check.digest);
      }
    }
    const candidateTree = treeHash(legacyRevisionTree(db, baseline, plan.treeRef));
    // R2 recorded passing names on the exact tree, not their definition digests.
    // Restore a proof only when durable and independently bound sources agree.
    for (const proof of plan.checks) {
      const definitionDigest = singleBinding(bindings, proof.name);
      if (definitionDigest && proof.outcome === 'passed' && proof.candidateTree === candidateTree) {
        checks.push({ name: proof.name, candidateTree, outcome: 'passed', definitionDigest });
      } else addCheck(required, proof.name, definitionDigest, 'development', attempt.id, attempt.version);
    }
  }
  return { historical: true, batchId, sourceGroup: plan.sourceGroup, previousRev: plan.expectedMain, baseRev: plan.expectedMain,
    treeRef: plan.treeRef, ...(published && { sharedRev: published.publishedRev }), paths: files.map(file => file.path), files,
    fragments: published?.fragments ?? plan.selected, attemptIds: plan.attemptIds, checks, outcome: result.outcome,
    producerAttemptId: plan.intent.attemptId, ticketId: attempt.id, ticketVersion: attempt.version, receiptKey: plan.intent.opKey };
}

export function archiveLegacyCollaboration(db: Database): void {
  const tableExists = db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  for (const name of ['cursors', 'reads', 'draft_notices', 'save_rechecks']) {
    const table = `workspace_collab_${name}`;
    if (tableExists.get(table)) db.exec(`ALTER TABLE ${table} RENAME TO workspace_legacy_collab_${name}`);
  }
}

export function migrateSharedWorkspace(board: Board, db: Database, original: ControlGoal, baseline?: Baseline): void {
  const old = board as unknown as LegacyBoard;
  // Keep both preimages when the installed older version already archived an earlier migration.
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_goal_migrations (
    goal_row_id INTEGER PRIMARY KEY, format INTEGER NOT NULL, snapshot TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workspace_legacy_workflow (
    goal_row_id INTEGER PRIMARY KEY, format INTEGER NOT NULL, snapshot TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workspace_legacy_group_runs (
    goal_id TEXT NOT NULL, attempt_id TEXT NOT NULL, evidence_ref TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,attempt_id,evidence_ref)
  );`);
  db.run('INSERT OR IGNORE INTO workspace_goal_migrations VALUES (?,?,?)', [original.id, original.format, original.snapshot]);
  if (original.format === 4) db.run(`INSERT INTO workspace_legacy_workflow
    SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM workspace_goal_migrations WHERE goal_row_id=? AND format<4)`,
  [original.id, original.format, original.snapshot, original.id]);
  if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_group_runs'").get()) {
    db.run('INSERT OR IGNORE INTO workspace_legacy_group_runs SELECT goal_id,attempt_id,evidence_ref,payload FROM workspace_group_runs WHERE goal_id=?',
      [board.workspace!.goalId]);
    db.run('DELETE FROM workspace_group_runs WHERE goal_id=?', [board.workspace!.goalId]);
  }

  const workspace = board.workspace as WorkspaceState & { phase?: string; p2?: boolean };
  if (baseline) {
    legacyInitialise(board as LegacyInputBoard, baseline);
    legacyRevisionTree(db, baseline, workspace.head!);
  }
  delete workspace.phase;
  delete workspace.p2;
  archiveLegacyCollaboration(db);
  db.exec('DROP TRIGGER IF EXISTS workspace_operation_queue_pause');

  const reviewTickets = new Set(old.groupChecks?.candidates.map(candidate => candidate.ticketId));
  const freezeReviewer = old.freeze?.requiredReview?.ticketId ?? old.freeze?.review?.ticketId;
  if (freezeReviewer) reviewTickets.add(freezeReviewer);
  const references = new Set(old.tickets.flatMap(ticket => [ticket.integrator, ticket.successorOf,
    ...declaredInputs(ticket).map(ref => ref.ticketId),
    ...(ticket.outputs ?? []).flatMap(output => output.prerequisites?.map(ref => ref.ticketId) ?? [])]).filter(Boolean));
  const facts = old.groupAgreements?.production ?? [];
  const productionAttempts = new Set(facts.map(fact => fact.attemptId));
  const batches = new Map<string, SealedBatch>();
  const finalBatches = new Map<string, string>();
  const required: CheckRequirement[] = [];
  for (const check of board.requiredChecks ?? []) {
    addCheck(required, check.name, check.definitionDigest, check.scope, check.ticketId, check.ticketVersion);
  }
  const attempts = new Map(old.tickets.flatMap(ticket => ticket.history.filter(attempt => attempt.attemptId)
    .map(attempt => [attempt.attemptId!, attempt] as const)));
  archiveRetiredReceipts(board, db, new Set([...attempts.entries()].filter(([, attempt]) =>
    attempt.phase !== 'work' || attempt.review).map(([id]) => id)));
  if (baseline) for (const fact of facts) {
    const attempt = attempts.get(fact.attemptId);
    if (!attempt || attempt.id !== fact.ticketId || attempt.phase !== 'work') continue;
    const batch = restoreBatch(board, db, baseline, old, attempts, required, attempt, fact.batchId);
    if (!batch) continue;
    batches.set(batch.batchId, batch);
    if (batch.outcome === 'submit') finalBatches.set(batch.producerAttemptId, batch.batchId);
  }
  if (batches.size) board.sealedBatches = [...batches.values()];

  for (const ticket of old.tickets) {
    const pinned = reviewTickets.has(ticket.id) || !!ticket.review || ticket.history.some(attempt => !!attempt.review);
    const reviewDuty = ticket.phase === 'review' || ticket.phase === 'verify' ||
      (pinned && ticket.history.every(attempt => attempt.phase !== 'work'));
    const explicitWork = ticket.required === true || references.has(ticket.id) || !!ticket.covers?.length ||
      !!ticket.resources?.length || !!ticket.outputs?.length || !!ticket.submissionCheck || !!ticket.decisionRefs?.length ||
      !!ticket.blockedByDecisions?.length || (!!ticket.criteria.length && (!pinned || ticket.required !== false));
    if (reviewDuty && ticket.status !== 'cancelled') {
      ticket.status = explicitWork ? 'pending' : 'cancelled';
      ticket.reason = explicitWork ? undefined : 'Former dedicated review had no independent work requirement.';
    } else if (ticket.status === 'reviewing' || ticket.status === 'approved' || ticket.status === 'verifying' || ticket.status === 'escalated') {
      ticket.status = ticket.history.at(-1)?.report?.outcome === 'submit' ? 'submitted' : 'rework';
      delete ticket.reason;
    }
    delete ticket.phase;
    delete ticket.review;
    delete ticket.legacyStatus;
    for (const attempt of ticket.history) {
      if (attempt.phase !== 'work' || attempt.review || attempt.report?.outcome === 'pass' || attempt.report?.outcome === 'reject') {
        attempt.phase = 'work';
        delete attempt.review;
        delete attempt.report;
        delete attempt.reason;
      }
      const batchId = attempt.attemptId && finalBatches.get(attempt.attemptId);
      if (batchId) attempt.batchId = batchId;
      else if (attempt.attemptId && productionAttempts.has(attempt.attemptId) && attempt.report?.outcome === 'submit') {
        // An unverifiable publication is not new technical evidence. The original report remains in the archive.
        delete attempt.report;
        if (ticket.history.at(-1) === attempt && ticket.status !== 'cancelled') {
          ticket.status = 'rework';
          ticket.reason = 'The old handoff could not be tied to a verified publication receipt. Verify the work in a new handoff.';
        }
      }
      if (attempt.inputVersions) attempt.inputVersions = declaredPins(attempt.inputVersions, declaredInputs(ticket));
      delete attempt.settledInputs;
    }
  }
  for (const group of old.groups ?? []) {
    delete group.promises;
    for (const member of group.members) member.phase = 'work';
  }
  if (board.todos) for (const plan of board.todos) {
    if (plan.phase !== 'coordinator' && plan.phase !== 'work') {
      plan.phase = 'work';
      if ('ownerKey' in plan) plan.legacy = true;
    }
  }
  retainChecks(old, batches, required);
  delete old.groupChecks;
  delete old.groupAgreements;
  delete old.freeze;
  delete old.stagedApproval;
}

const historicalRecordStatus: Record<Ticket['status'], NonNullable<TicketRecord['recordStatus']>> = {
  pending: 'pending', ready: 'pending', running: 'in_progress', blocked: 'blocked', submitted: 'in_progress',
  rework: 'pending', done: 'completed', cancelled: 'cancelled',
};

function archiveCutoverWorkflow(db: Database, original: ControlGoal) {
  // The previous trigger's format predicate does not include the new rows.
  db.exec('DROP TRIGGER IF EXISTS workspace_operation_queue_pause');
  if (original.format === firstFullWorkspaceFormat) {
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_legacy_cutover (
      goal_row_id INTEGER PRIMARY KEY, format INTEGER NOT NULL, snapshot TEXT NOT NULL
    )`);
    db.run('INSERT INTO workspace_legacy_cutover VALUES (?,?,?)', [original.id, original.format, original.snapshot]);
  }
  archiveLegacyCollaboration(db);
  const hasTable = db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  for (const table of ['workspace_collab_disputes', 'workspace_publication_retries', 'workspace_sync_disputes', 'workspace_sync_decisions']) {
    if (hasTable.get(table)) db.exec(`ALTER TABLE ${table} RENAME TO workspace_legacy_${table.slice('workspace_'.length)}`);
  }
}

export function migrateRecordExecutions(board: Board, db: Database, original: ControlGoal, baseline?: Baseline): void {
  archiveCutoverWorkflow(db, original);
  const workspace = board.workspace!;
  if (baseline && board.publications?.some(publication => !publication.diskReceipts.length)) {
    // Keep the old virtual trees as history and branch preimages. New merges
    // begin at physically verified input, never at an unapplied virtual result.
    const legacy = board as LegacyInputBoard;
    const real = legacyCurrentRealTree(legacy, baseline);
    const previousRev = workspace.head!;
    const main = legacyRevisionTree(db, baseline, previousRev);
    const revision = crypto.randomUUID();
    const objects = contributionObjects(baseline.root);
    const files = treeDeltas(main, real).map(file => describeDelta(file, objects));
    saveLegacyRevision(db, baseline, revision, real);
    (legacy.externalInputs ??= []).push({ previousRev, revision, files, identities: {}, cutover: true });
    workspace.head = revision;
  }
  const groups = new Map(board.groups?.map(group => [group.groupId, group]));
  const duties = new Map<string, { groupId: string; duty: NonNullable<Board['groups']>[number]['members'][number] }>();
  const duplicateDuties = new Set<string>();
  for (const [groupId, group] of groups) for (const duty of group.members) {
    if (duties.has(duty.attemptId)) duplicateDuties.add(duty.attemptId);
    else duties.set(duty.attemptId, { groupId, duty });
  }
  const tickets = board.tickets as (Ticket & { taskSummary?: string })[];
  const attemptCounts = new Map<string, number>();
  const sessionCounts = new Map<string, number>();
  for (const ticket of tickets) for (const { attemptId, sid } of ticket.history) {
    if (attemptId) attemptCounts.set(attemptId, (attemptCounts.get(attemptId) ?? 0) + 1);
    if (sid) sessionCounts.set(sid, (sessionCounts.get(sid) ?? 0) + 1);
  }
  const migrated: Execution[] = [];
  board.tickets = tickets.map(ticket => {
    const history = ticket.history.flatMap(attempt => {
      const { attemptId, sid, group, generation, runEpoch, authRev, rootIdentity, parentSid, cwd } = attempt;
      if (!attemptId || !sid || !group || !cwd || !rootIdentity || !parentSid || sid === parentSid ||
          sid === board.hostMainSid || attempt.id !== ticket.id || attempt.phase !== 'work' ||
          !Number.isSafeInteger(generation) || generation! < 1 || !Number.isSafeInteger(authRev) || authRev! < 1 ||
          !Number.isSafeInteger(runEpoch) || runEpoch! < 1 || runEpoch! > workspace.runEpoch ||
          attemptCounts.get(attemptId) !== 1 || sessionCounts.get(sid) !== 1 || duplicateDuties.has(attemptId)) return [];
      const duty = duties.get(attemptId);
      const recorded = groups.get(group);
      if (!duty || !recorded || duty.groupId !== group || duty.duty.ticketId !== ticket.id ||
          duty.duty.member !== attempt.member || duty.duty.leftSeq === undefined || generation! > recorded.mountGeneration) return [];
      const view = recorded.view;
      if (view && view.epoch === runEpoch && view.generation === generation &&
          (view.rootIdentity !== rootIdentity || view.cwd !== cwd)) return [];
      const formerOwner = workspace.recoveries?.find(recovered => recovered.epoch === runEpoch)?.coordinator;
      return formerOwner && formerOwner.session !== parentSid ? [] : [attempt];
    });
    const latest = history.at(-1);
    const executionId = latest ? ticket.id : undefined;
    // Before named dispatch, taskSummary was the ticket's short name.
    const name = ticket.name ?? ticket.taskSummary ?? ticket.id;
    if (latest && executionId) {
      migrated.push({ id: executionId, name, groupId: latest.group!, version: latest.version,
        status: latest.state === 'sealed' && latest.report?.outcome === 'submit' ? 'done' : 'blocked', history });
    }
    const attemptIds = new Set(history.map(attempt => attempt.attemptId!));
    const handoffIds = board.sealedBatches?.filter(batch => batch.ticketId === executionId && attemptIds.has(batch.producerAttemptId))
      .map(batch => batch.batchId);
    const { id, title, brief, groupId, group, depends, recordStatus, recordRev, recordBy, reason } = ticket;
    return { id, name, title, brief, groupId: groupId ?? group, depends, recordStatus: recordStatus ?? historicalRecordStatus[ticket.status],
      recordRev, recordBy, reason, ...(executionId && { executionIds: [executionId], attemptIds: [...attemptIds] }),
      ...(handoffIds?.length && { handoffIds }) };
  });
  if (migrated.length) board.executions = migrated;
  const required: CheckRequirement[] = [];
  for (const { ticketId: _ticketId, ticketVersion: _ticketVersion, ...check } of board.requiredChecks ?? []) {
    // A historical execution will not run again. Scope the obligation to
    // actual future work, retaining the exact old binding in the archive.
    if (!required.some(existing => isDeepStrictEqual(existing, check))) required.push(check);
  }
  for (const ticket of tickets) if (ticket.status !== 'cancelled' && ticket.submissionCheck) {
    addCheck(required, ticket.submissionCheck, ticket.submissionCheckDigest, 'development');
  }
  if (required.length) board.requiredChecks = required;
  migrateTodos(board);
  if (board.control) {
    board.control.decisions = [];
    board.control.alternatives = [];
    board.control.supersededAttempts = [];
  }
  // Only the preimage carries retired workflow decisions or delivery selectors;
  // the branch state and independently verified technical receipts stay intact.
  board.decisions = [];
  const retired = board as Partial<Record<'freeze' | 'stagedApproval' | 'delivery' | 'writebackResults' | 'publicationRepairs', unknown>>;
  delete retired.freeze;
  delete retired.stagedApproval;
  delete retired.delivery;
  delete retired.writebackResults;
  delete retired.publicationRepairs;
}
